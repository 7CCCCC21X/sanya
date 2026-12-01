/**
 * 本机订单账本（订单归属）：每笔订单在签好名、发送之前就同步写入 orders.jsonl。
 * - 开盘前兜底撤单、启动/退出清理只撤"本机签过的单"，不会误撤同一钱包里的手动单或其他程序的单；
 * - 下单结果不确定、程序崩溃重启后，仍能按哈希认出自己的单。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Side } from "../core/types.js";
import { safeJson } from "../util/log.js";

export interface LedgerEntry {
  hash: string;
  localId: string;
  slug: string;
  marketId: number;
  side: Side;
  price: number;
  shares: number;
  expiresAt: number;
  createdAt: number;
}

/** 过期多久之后不再需要在内存里记住（之后不可能再成交或挂在簿上） */
const KEEP_AFTER_EXPIRY_MS = 6 * 3600_000;
const COMPACT_BYTES = 10 * 1024 * 1024;

export class OrderLedger {
  private readonly owned = new Map<string, number>();
  readonly path: string;

  constructor(dir: string, now: number) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "orders.jsonl");
    this.load(now);
  }

  private load(now: number): void {
    if (!existsSync(this.path)) return;
    const keep: string[] = [];
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LedgerEntry;
        if (typeof e.hash !== "string" || !Number.isFinite(e.expiresAt)) continue;
        if (e.expiresAt > now - KEEP_AFTER_EXPIRY_MS) {
          this.owned.set(e.hash.toLowerCase(), e.expiresAt);
          keep.push(line);
        }
      } catch {
        // 跳过损坏的行
      }
    }
    // 文件太大时压缩：只保留仍可能相关的记录
    try {
      if (statSync(this.path).size > COMPACT_BYTES) {
        const tmp = `${this.path}.tmp`;
        writeFileSync(tmp, keep.length ? keep.join("\n") + "\n" : "");
        renameSync(tmp, this.path);
      }
    } catch {
      // 压缩失败不影响运行
    }
  }

  /** 发送前同步写入；写入失败会抛错（调用方必须因此放弃发送）。 */
  record(e: LedgerEntry): void {
    appendFileSync(this.path, safeJson(e) + "\n");
    this.owned.set(e.hash.toLowerCase(), e.expiresAt);
  }

  isOwned(hash: string): boolean {
    return this.owned.has(hash.toLowerCase());
  }

  get size(): number {
    return this.owned.size;
  }

  prune(now: number): void {
    for (const [h, exp] of this.owned) if (exp < now - KEEP_AFTER_EXPIRY_MS) this.owned.delete(h);
  }
}
