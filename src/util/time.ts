/** 时钟抽象：实盘/纸面用真实时钟，离线模拟用虚拟时钟（瞬间推进）。 */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export class RealClock implements Clock {
  now(): number {
    return Date.now();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }
}

/**
 * 以服务器时间为准的时钟：本机时间 + 服务器时钟偏差（来自 API 响应头 Date 的中位数）。
 * 所有与开盘时间、订单过期时间相关的判断都用它，避免本机时钟偏差导致撤单迟到或下单被拒。
 */
export class OffsetClock implements Clock {
  constructor(
    private readonly base: Clock,
    private readonly offsetMs: () => number | null,
  ) {}
  now(): number {
    return this.base.now() + (this.offsetMs() ?? 0);
  }
  sleep(ms: number): Promise<void> {
    return this.base.sleep(ms);
  }
}

export class VirtualClock implements Clock {
  constructor(public t: number) {}
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += Math.max(0, ms);
  }
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const partsFmtCache = new Map<string, Intl.DateTimeFormat>();

function partsFmt(tz: string): Intl.DateTimeFormat {
  let f = partsFmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFmtCache.set(tz, f);
  }
  return f;
}

export interface TzParts {
  year: number;
  month: number;
  day: number;
  weekday: number; // 0=周日 … 6=周六
  hour: number;
  minute: number;
  second: number;
}

/** 某时间戳在指定时区的年月日/星期/时分秒。 */
export function tzParts(ms: number, tz: string): TzParts {
  const out: Record<string, string> = {};
  for (const p of partsFmt(tz).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    weekday: WEEKDAYS[out.weekday ?? "Sun"] ?? 0,
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** 格式化为 MM-DD HH:mm:ss（默认北京时间）。 */
export function fmtTime(ms: number, tz = "Asia/Shanghai", withMs = false): string {
  const p = tzParts(ms, tz);
  const base = `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  return withMs ? `${base}.${pad(((ms % 1000) + 1000) % 1000, 3)}` : base;
}

/** 格式化为 HH:mm（默认北京时间），用于标识一个 5 分钟盘。 */
export function fmtHm(ms: number, tz = "Asia/Shanghai"): string {
  const p = tzParts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** 时区名是否有效（IANA，例如 Asia/Shanghai）。 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** YYYYMMDD（指定时区），用于按天切分日志文件。 */
export function ymd(ms: number, tz = "Asia/Shanghai"): string {
  const p = tzParts(ms, tz);
  return `${p.year}${pad(p.month)}${pad(p.day)}`;
}
