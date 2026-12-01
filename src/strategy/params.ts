import type { BotConfig } from "../config.js";
import { priceToTicksFloor, ticksPerUnit } from "../core/book.js";
import { priceKey } from "../stats/levels.js";
import { minSharesAt, type PlannerParams } from "./planner.js";

/**
 * 由配置 + 市场价格精度生成规划器参数。
 * @param levelMultipliers 档位倍数（档位监控 auto 模式：0 = 停挂，0.5 = 减半），键为 priceKey(price)
 */
export function buildPlannerParams(
  cfg: BotConfig,
  decimalPrecision: number,
  levelMultipliers?: Map<string, number>,
): PlannerParams {
  const N = ticksPerUnit(decimalPrecision);
  const ladder: PlannerParams["ladder"] = [];
  for (const l of cfg.ladder) {
    const priceTicks = priceToTicksFloor(l.price, N);
    const mult = levelMultipliers?.get(priceKey(priceTicks / N)) ?? 1;
    const shares = Math.round(l.shares * mult * 100) / 100;
    if (shares <= 0) continue;
    if (shares < minSharesAt(priceTicks, N, cfg.minOrderValueUsd)) continue;
    const prev = ladder[ladder.length - 1];
    if (prev && prev.priceTicks === priceTicks) {
      // 两个配置价位按市场精度取整后落在同一 tick：合并份数（配置校验会提示）
      prev.shares = Math.round((prev.shares + shares) * 100) / 100;
      continue;
    }
    ladder.push({ priceTicks, shares });
  }
  return {
    N,
    ladder,
    clipShares: cfg.clipShares,
    minOrderValueUsd: cfg.minOrderValueUsd,
    maxPairCost: cfg.pairing.maxPairCost,
    sameSideOnFill: cfg.pairing.sameSideOnFill,
    shrinkKeepLevels: cfg.pairing.shrinkKeepLevels,
    trimOppositeToImbalance: cfg.pairing.trimOppositeToImbalance,
    balanceToleranceShares: cfg.pairing.balanceToleranceShares,
    requoteAfterBalanced: cfg.pairing.requoteAfterBalanced,
    chase: {
      enabled: cfg.pairing.chase.enabled,
      maxPairCost: cfg.pairing.chase.maxPairCost,
      maxPriceTicks: priceToTicksFloor(cfg.pairing.chase.maxPrice, N),
    },
    chaseHysteresisTicks: cfg.pairing.chase.hysteresisTicks,
    maxSharesPerSide: cfg.risk.maxSharesPerSide,
  };
}
