import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Side, Winner } from "../core/types.js";
import type { PnlBreakdown, SideFills } from "../stats/pnl.js";
import { safeJson } from "../util/log.js";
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
    const line = safeJson({ ts, type, ...data });
    try {
      appendFileSync(join(this.dir, `events-${ymd(ts, this.tz)}.jsonl`), line + "\n");
    } catch {
      // 忽略写入失败
    }
  }

  round(rec: RoundRecord): void {
    appendFileSync(join(this.dir, "rounds.jsonl"), safeJson(rec) + "\n");
  }

  static readRounds(dir: string): RoundRecord[] {
    const p = join(dir, "rounds.jsonl");
    if (!existsSync(p)) return [];
    const out: RoundRecord[] = [];
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as RoundRecord);
      } catch {
        // 跳过损坏的行
      }
    }
    return out;
  }

  static listEventFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.startsWith("events-") && f.endsWith(".jsonl"))
      .sort()
      .map((f) => join(dir, f));
  }
}
