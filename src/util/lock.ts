/**
 * 数据目录独占锁：同一个数据目录（同一模式）只允许一个机器人进程运行，
 * 防止双开导致风控额度翻倍、互相撤单、账本交叉写坏。
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 获取锁；返回释放函数。已被另一个存活进程持有时抛错；持有者已退出（残留锁）时接管。 */
export function acquireDirLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ".lock");
  const create = () => {
    const fd = openSync(path, "wx");
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } finally {
      closeSync(fd);
    }
  };
  try {
    create();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let pid = 0;
    try {
      pid = Number((JSON.parse(readFileSync(path, "utf8")) as { pid?: number }).pid ?? 0);
    } catch {
      pid = 0;
    }
    if (pid > 0 && pid !== process.pid && isAlive(pid)) {
      throw new Error(`数据目录 ${dir} 正被另一个机器人进程（PID ${pid}）使用：同一数据目录只能运行一个实例`);
    }
    unlinkSync(path);
    create();
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
      if (cur.pid === process.pid) unlinkSync(path);
    } catch {
      // 忽略
    }
  };
  process.once("exit", release);
  return release;
}
