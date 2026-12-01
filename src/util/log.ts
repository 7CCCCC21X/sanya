import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Clock, fmtTime, RealClock, ymd } from "./time.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level: LogLevel;
  tz: string;
  /** 固定日志文件路径（可选） */
  file?: string;
  /** 按天切分的日志目录（可选）：写入 <dir>/bot-YYYYMMDD.log，日期按 tz 计算，跨零点自动换文件 */
  dailyDir?: string;
  clock?: Clock;
  /** 为 true 时不输出到控制台（测试用）。 */
  silent?: boolean;
}

const madeDirs = new Set<string>();
function ensureDir(dir: string): void {
  if (madeDirs.has(dir)) return;
  mkdirSync(dir, { recursive: true });
  madeDirs.add(dir);
}

/**
 * 日志脱敏：遮蔽 Bearer 令牌、apiKey=…/token=… 之类的参数、URL 路径与查询里可能是密钥的长片段
 * （例如付费 RPC 节点把 key 放在路径里）。订单/交易哈希保留，便于对账。
 * 程序本身从不记录私钥、API key 或 JWT。
 */
export function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [REDACTED]")
    .replace(/((?:api[-_]?key|apikey|token|secret|key)=)[^&\s"']+/gi, "$1[REDACTED]")
    // URL 只按合法的 URL 字符匹配（遇到中文/全角标点即结束，不会吞掉后面的普通文字）
    .replace(/(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)([A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]*)/g, (_m, host: string, rest: string) =>
      /[A-Za-z0-9_-]{20,}/.test(rest) ? `${host}/[REDACTED]` : host + rest,
    );
}

export class Logger {
  private readonly clock: Clock;
  constructor(
    private readonly opts: LoggerOptions,
    private readonly prefix = "",
  ) {
    this.clock = opts.clock ?? new RealClock();
    if (opts.file) ensureDir(dirname(opts.file));
    if (opts.dailyDir) ensureDir(opts.dailyDir);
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
    const now = this.clock.now();
    const ts = fmtTime(now, this.opts.tz, true);
    const tag = level.toUpperCase().padEnd(5);
    let line = `[${ts}] ${tag} ${this.prefix ? `[${this.prefix}] ` : ""}${msg}`;
    if (extra !== undefined) {
      line += " " + (extra instanceof Error ? (extra.stack ?? extra.message) : safeJson(extra));
    }
    line = redact(line);
    if (!this.opts.silent) {
      if (level === "error" || level === "warn") console.error(line);
      else console.log(line);
    }
    const file = this.opts.file ?? (this.opts.dailyDir ? join(this.opts.dailyDir, `bot-${ymd(now, this.opts.tz)}.log`) : undefined);
    if (file) {
      try {
        appendFileSync(file, line + "\n");
      } catch {
        // 日志写入失败不影响运行
      }
    }
  }
}

/** 序列化为 JSON；无法序列化时也返回合法 JSON（保证 JSONL 每行可解析）。 */
export function safeJson(v: unknown): string {
  try {
    const s = JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
    return s === undefined ? "null" : s;
  } catch (err) {
    return JSON.stringify({ unserializable: String((err as Error).message ?? err) });
  }
}
