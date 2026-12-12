/**
 * 单实例锁（同一数据目录只允许一个 agent 进程）。
 *
 * 为什么需要：hub 侧对"同一 token 建两条连接"拒绝新连接（契约 §4.1），
 * 但同机双击两次 exe 是最常见的重复启动来源，本地先拦住能给出人话提示，
 * 而不是让用户看到一个只会在日志里重试的进程。
 *
 * 粒度按 stateDir：不同数据目录 = 不同成员身份，互不影响；跨机器由 hub 兜底。
 * 崩溃残留用"pid 存活 + 进程身份"双重探测判定，不依赖文件锁的生命周期（Windows 上更可靠）。
 *
 * 为什么不能只看 pid 存活：Windows 会复用 pid。崩溃残留的锁里那个 pid 很可能
 * 已经被别的程序占用，此时 process.kill(pid, 0) 成功并不代表我们的 agent 还活着，
 * 会把残留锁误判成"已有实例在运行"，把启动永久卡死。所以还要比对进程映像名。
 */
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";

const SELF_PID = process.pid;
const SELF_IMAGE = basename(process.execPath).toLowerCase();

/** 读锁文件；内容不合法当作无锁，避免手工编辑残留卡死启动。 */
function readLock(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Number.isInteger(parsed?.pid) ? parsed : null;
  } catch {
    return null;
  }
}

/** pid 是否还活着：ESRCH=不存在；EPERM=存在但无权信号（视为活着）。 */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === SELF_PID) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * pid 对应进程的可执行映像名（小写 basename）。
 * @returns {string|null|undefined} 名字；null=探测正常但进程已不在；undefined=探测本身不可用
 */
function processImageName(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      // 查不到时 tasklist 仍退出 0，只打印一行 INFO: No tasks are running…
      const row = out.split(/\r?\n/).find((line) => line.trim().startsWith('"'));
      if (!row) return null;
      const name = row.split('","')[0]?.replace(/^"/, "").trim();
      return name ? basename(name).toLowerCase() : null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      timeout: 5000,
    });
    const name = out.trim().split(/\r?\n/)[0]?.trim();
    return name ? basename(name).toLowerCase() : null;
  } catch (error) {
    // ps 找不到进程时以 1 退出；命令本身缺失才是"探测不可用"
    if (error?.status === 1) return null;
    return undefined;
  }
}

/**
 * 锁的持有者是否还在运行。
 * pid 活着只是必要条件：还要确认那个 pid 上跑的确实是写锁的同一个程序，
 * 否则 pid 复用会把残留锁误判成活实例。
 */
function holderAlive(holder, probe) {
  if (!holder) return false;
  if (holder.pid === SELF_PID) return true; // 同进程重复取锁：按占用处理
  if (!probe.isAlive(holder.pid)) return false;
  const live = probe.imageName(holder.pid);
  if (live === undefined) return true; // 探测不可用：保守当作活着，宁可拦住也不双开
  if (live === null) return false; // 两次探测之间进程已退出
  const expected = String(holder.image ?? SELF_IMAGE).toLowerCase();
  return live === expected;
}

function writeLock(file, agentId) {
  const fd = openSync(file, "wx");
  try {
    writeSync(
      fd,
      JSON.stringify({
        pid: SELF_PID,
        agentId,
        image: SELF_IMAGE,
        startedAt: new Date().toISOString(),
      }),
    );
  } finally {
    closeSync(fd);
  }
}

/**
 * 获取单实例锁。
 * @param {{stateDir: string, agentId: string, log?: object, probe?: {isAlive?: Function, imageName?: Function}}} options
 *   probe 仅供测试注入，生产用默认的系统探测。
 * @returns {{ok: true, file: string, release: () => void} | {ok: false, reason: string, file: string, pid?: number}}
 */
export function acquireInstanceLock({ stateDir, agentId, log = console, probe = {} } = {}) {
  const file = join(stateDir, `agent-${agentId}.lock`);
  const probes = {
    isAlive: probe.isAlive ?? isAlive,
    imageName: probe.imageName ?? processImageName,
  };
  try {
    writeLock(file, agentId);
  } catch (error) {
    if (error.code !== "EEXIST") {
      // 写不了锁文件（权限/只读盘）不该挡住启动：单实例是加固，不是前置条件
      log.error?.(`单实例锁不可用（${error.message}），跳过本地防重`);
      return { ok: true, file, release() {} };
    }
    const holder = readLock(file);
    if (holderAlive(holder, probes)) {
      return {
        ok: false,
        file,
        pid: holder.pid,
        reason: `已有实例在运行（pid ${holder.pid}，启动于 ${holder.startedAt ?? "未知"}）。如需重启，先退出那个实例；确认已崩溃可删除 ${file}`,
      };
    }
    // 上次进程崩溃留下的残留锁（或 pid 已被别的程序复用）：接管
    log.info?.(`单实例锁已失效（pid ${holder?.pid ?? "未知"} 不再是本 agent），接管 ${file}`);
    try {
      unlinkSync(file);
      writeLock(file, agentId);
    } catch (retryError) {
      return { ok: false, file, reason: `单实例锁接管失败：${retryError.message}` };
    }
  }

  let released = false;
  return {
    ok: true,
    file,
    release() {
      if (released) return;
      released = true;
      try {
        const current = readLock(file);
        if (current?.pid === SELF_PID) unlinkSync(file); // 只删自己的锁，避免误删接管者的
      } catch { /* 已删或无权删除都不影响退出 */ }
    },
  };
}
