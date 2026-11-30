import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Clock, fmtTime, RealClock } from "./time.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level: LogLevel;
  tz: string;
  /** 日志文件路径（可选）。 */
  file?: string;
  clock?: Clock;
  /** 为 true 时不输出到控制台（测试用）。 */
  silent?: boolean;
}

export class Logger {
  private readonly clock: Clock;
  constructor(
    private readonly opts: LoggerOptions,
    private readonly prefix = "",
  ) {
    this.clock = opts.clock ?? new RealClock();
    if (opts.file) mkdirSync(dirname(opts.file), { recursive: true });
  }

  child(prefix: string): Logger {
    return new Logger(this.opts, this.prefix ? `${this.prefix} ${prefix}` : prefix);
  }

  debug(msg: string, extra?: unknown): void {
    this.write("debug", msg, extra);
  }
  info(msg: string, extra?: unknown): void {
    this.write("info", msg, extra);
  }
  warn(msg: string, extra?: unknown): void {
    this.write("warn", msg, extra);
  }
  error(msg: string, extra?: unknown): void {
    this.write("error", msg, extra);
  }

  private write(level: LogLevel, msg: string, extra?: unknown): void {
    if (ORDER[level] < ORDER[this.opts.level]) return;
    const ts = fmtTime(this.clock.now(), this.opts.tz, true);
    const tag = level.toUpperCase().padEnd(5);
    let line = `[${ts}] ${tag} ${this.prefix ? `[${this.prefix}] ` : ""}${msg}`;
    if (extra !== undefined) {
      line += " " + (extra instanceof Error ? (extra.stack ?? extra.message) : safeJson(extra));
    }
    if (!this.opts.silent) {
      if (level === "error" || level === "warn") console.error(line);
      else console.log(line);
    }
    if (this.opts.file) {
      try {
        appendFileSync(this.opts.file, line + "\n");
      } catch {
        // 日志写入失败不影响运行
      }
    }
  }
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
  } catch {
    return String(v);
  }
}
