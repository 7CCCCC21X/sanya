/**
 * 盈亏拆解，口径与策略文档第 1 节一致：
 * - 仅一边成交：该边持有到结算的盈亏；
 * - 两边都成交：锁定价差 m×(1−涨均价−跌均价)，m = 两边较少的份数；
 *              残余失衡 = 多出来那部分份数的输赢。
 * maker 成交平台不收手续费；本程序只挂 post-only 单，因此手续费恒为 0。
 */
import type { Side, Winner } from "../core/types.js";

export interface SideFills {
  shares: number;
  cost: number;
  /** 价格(字符串，例如 "0.48") → 份数 */
  levels: Record<string, number>;
}

export interface PnlBreakdown {
  total: number;
  oneSided: number;
  locked: number;
  residual: number;
}

const EPS = 1e-9;

export function emptySideFills(): SideFills {
  return { shares: 0, cost: 0, levels: {} };
}

export function payoutOf(fills: Record<Side, SideFills>, winner: Winner): number {
  if (winner === "UP") return fills.UP.shares;
  if (winner === "DOWN") return fills.DOWN.shares;
  return 0.5 * (fills.UP.shares + fills.DOWN.shares);
}

export function computePnl(fills: Record<Side, SideFills>, winner: Winner): PnlBreakdown {
  const cost = fills.UP.cost + fills.DOWN.cost;
  const total = payoutOf(fills, winner) - cost;
  const both = fills.UP.shares > EPS && fills.DOWN.shares > EPS;
  if (!both) return { total, oneSided: total, locked: 0, residual: 0 };
  const m = Math.min(fills.UP.shares, fills.DOWN.shares);
  const avgU = fills.UP.cost / fills.UP.shares;
  const avgD = fills.DOWN.cost / fills.DOWN.shares;
  const locked = m * (1 - avgU - avgD);
  return { total, oneSided: 0, locked, residual: total - locked };
}

/** 估算 maker 返佣（taker 费的一部分返给 maker；仅估算，不计入盈亏）。 */
export function estimateRebate(fills: Record<Side, SideFills>, feeRateBps: number, makerRebateBps: number): number {
  if (feeRateBps <= 0 || makerRebateBps <= 0) return 0;
  let fee = 0;
  for (const s of ["UP", "DOWN"] as const) {
    for (const [px, sh] of Object.entries(fills[s].levels)) {
      const p = Number(px);
      fee += (feeRateBps / 10_000) * Math.min(p, 1 - p) * sh;
    }
  }
  return fee * (makerRebateBps / 10_000);
}

/** 最坏情况亏损 / 平均价等小工具 */
export const avgPrice = (f: SideFills): number => (f.shares > EPS ? f.cost / f.shares : 0);
