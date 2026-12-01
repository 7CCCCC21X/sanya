import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Side, Winner } from "../core/types.js";
import type { PnlBreakdown, SideFills } from "../stats/pnl.js";
import { redact, safeJson } from "../util/log.js";
import { type Clock, ymd } from "../util/time.js";

/** 一个已结束（已结算或超时）的盘的完整记录，用于报表与档位监控。 */
export interface RoundRecord {
  v: 1;
  mode: "paper" | "live" | "sim";
  series: string;
  slug: string;
  marketId: number;
  startsAt: number;
  endsAt: number;
  settledAt: number;
  winner: Winner | "UNRESOLVED";
  /** 是否在该盘挂过单 */
  quoted: boolean;
  orders: { placed: number; cancelled: number; rejected: number };
  fills: Record<Side, SideFills>;
  pnl: PnlBreakdown | null;
  rebateEst: number;
  feeRateBps: number;
  makerRebateBps: number;
  /** 本盘成交成本+挂单成本 的最高值 */
  maxCommittedCost: number;
}

/** 追加写入的 JSONL 日志：events-YYYYMMDD.jsonl（全部事件）与 rounds.jsonl（每盘一行）。 */
export class Journal {
  constructor(
    readonly dir: string,
    private readonly tz: string,
    private readonly clock: Clock,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  event(type: string, data: Record<string, unknown> = {}): void {
    const ts = this.clock.now();
    // 事件里可能带有远端错误信息：与日志一样脱敏
    const line = redact(safeJson({ ts, type, ...data }));
    try {
      appendFileSync(join(this.dir, `events-${ymd(ts, this.tz)}.jsonl`), line + "\n");
    } catch {
      // 忽略写入失败
    }
  }

  /** 追加一盘的记录。写入失败会抛错（调用方据此禁止新增风险）。 */
  round(rec: RoundRecord): void {
    appendFileSync(join(this.dir, "rounds.jsonl"), safeJson(rec) + "\n");
  }

  /** 清空每盘记录（离线模拟每次重新开始）。 */
  resetRounds(): void {
    rmSync(join(this.dir, "rounds.jsonl"), { force: true });
  }

  static readRounds(dir: string): RoundRecord[] {
    return Journal.readRoundsDetailed(dir).records;
  }

  /**
   * 读取每盘记录：同一市场重复写入的只保留最后一条（幂等），结构不合法/截断的行计入 corrupt。
   */
  static readRoundsDetailed(dir: string): { records: RoundRecord[]; corrupt: number; duplicates: number } {
    const p = join(dir, "rounds.jsonl");
    if (!existsSync(p)) return { records: [], corrupt: 0, duplicates: 0 };
    const byKey = new Map<string, RoundRecord>();
    let corrupt = 0;
    let duplicates = 0;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let rec: RoundRecord;
      try {
        rec = JSON.parse(line) as RoundRecord;
      } catch {
        corrupt++;
        continue;
      }
      if (!isRoundRecord(rec)) {
        corrupt++;
        continue;
      }
      const key = `${rec.mode}:${rec.marketId}:${rec.slug}`;
      if (byKey.has(key)) {
        duplicates++;
        byKey.delete(key); // 保持"最后写入"的顺序
      }
      byKey.set(key, rec);
    }
    return { records: [...byKey.values()], corrupt, duplicates };
  }

  static listEventFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.startsWith("events-") && f.endsWith(".jsonl"))
      .sort()
      .map((f) => join(dir, f));
  }
}

function isNum(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

function isSideFills(x: unknown): boolean {
  const f = x as SideFills | null;
  return !!f && typeof f === "object" && isNum(f.shares) && isNum(f.cost) && typeof f.levels === "object" && f.levels !== null;
}

/** 结构校验：字段缺失或类型不对的记录不参与报表。 */
export function isRoundRecord(x: unknown): x is RoundRecord {
  const r = x as RoundRecord | null;
  if (!r || typeof r !== "object") return false;
  if (typeof r.slug !== "string" || !isNum(r.marketId) || !isNum(r.startsAt)) return false;
  if (!r.fills || !isSideFills(r.fills.UP) || !isSideFills(r.fills.DOWN)) return false;
  if (r.pnl !== null && (typeof r.pnl !== "object" || !isNum(r.pnl.total))) return false;
  return true;
}
