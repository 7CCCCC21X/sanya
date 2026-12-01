/**
 * 档位监控（策略文档 4.5）：每档价位的"单边成交押中率 vs 保本价（=挂价）"。
 * 低于保本 margin（默认 2 个点）且样本足够的档位 → 降量或停挂。
 */
import type { Side } from "../core/types.js";
import type { RoundRecord } from "../store/journal.js";

/** 档位键：最多保留 6 位小数（市场精度可到 4–6 位，3 位会让不同档位冲突） */
export const priceKey = (p: number): string => String(Math.round(p * 1e6) / 1e6);

export interface LevelStat {
  price: number;
  /** 仅一边成交的"盘×方向"次数（样本数） */
  oneSidedN: number;
  /** 其中押中（该方向赢）的次数；平局算 0.5 */
  oneSidedWins: number;
  /** 按份数加权：单边成交的份数、其中押中的份数（押中率按份数加权计算，与盈亏口径一致） */
  oneSidedShares: number;
  oneSidedWinShares: number;
  oneSidedPnl: number;
  /** 两边都成交的盘中，该档出现的次数 */
  twoSidedN: number;
}

/** 单边押中率（按份数加权）；没有样本时为 NaN。 */
export const hitRateOf = (s: LevelStat): number => (s.oneSidedShares > 1e-9 ? s.oneSidedWinShares / s.oneSidedShares : Number.NaN);

export function levelStats(records: RoundRecord[]): Map<string, LevelStat> {
  const m = new Map<string, LevelStat>();
  const get = (p: number) => {
    const k = priceKey(p);
    let s = m.get(k);
    if (!s) {
      s = { price: Number(k), oneSidedN: 0, oneSidedWins: 0, oneSidedShares: 0, oneSidedWinShares: 0, oneSidedPnl: 0, twoSidedN: 0 };
      m.set(k, s);
    }
    return s;
  };
  for (const r of records) {
    if (!r.pnl || r.winner === "UNRESOLVED") continue;
    const has: Record<Side, boolean> = { UP: r.fills.UP.shares > 1e-9, DOWN: r.fills.DOWN.shares > 1e-9 };
    const two = has.UP && has.DOWN;
    for (const s of ["UP", "DOWN"] as const) {
      if (!has[s]) continue;
      for (const [px, sh] of Object.entries(r.fills[s].levels)) {
        const st = get(Number(px));
        if (two) {
          st.twoSidedN++;
        } else {
          const win = r.winner === s ? 1 : r.winner === "TIE" ? 0.5 : 0;
          st.oneSidedN++;
          st.oneSidedWins += win;
          st.oneSidedShares += sh;
          st.oneSidedWinShares += sh * win;
          st.oneSidedPnl += sh * (win - Number(px));
        }
      }
    }
  }
  return m;
}

export interface LevelFlag {
  price: number;
  n: number;
  hitRate: number;
  breakeven: number;
}

/** 找出押中率低于保本价 margin 以上、且样本数足够的档位。 */
export function flaggedLevels(stats: Map<string, LevelStat>, minSamples: number, margin: number): LevelFlag[] {
  const out: LevelFlag[] = [];
  for (const s of stats.values()) {
    if (s.oneSidedN < minSamples) continue;
    const hit = hitRateOf(s);
    if (Number.isFinite(hit) && hit < s.price - margin) out.push({ price: s.price, n: s.oneSidedN, hitRate: hit, breakeven: s.price });
  }
  return out.sort((a, b) => b.price - a.price);
}
