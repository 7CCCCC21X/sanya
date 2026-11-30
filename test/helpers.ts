import type { BotConfig } from "../src/config.js";
import { ConfigSchema } from "../src/config.js";
import type { MarketInfo, RoundInfo, YesBook } from "../src/core/types.js";
import { buildPlannerParams } from "../src/strategy/params.js";
import type { PlannerParams, SideState } from "../src/strategy/planner.js";
import { Logger } from "../src/util/log.js";

export function testConfig(over: Record<string, unknown> = {}): BotConfig {
  return ConfigSchema.parse({ ...over });
}

export function params(over: Partial<PlannerParams> = {}, cfgOver: Record<string, unknown> = {}): PlannerParams {
  return { ...buildPlannerParams(testConfig(cfgOver), 2), ...over };
}

export function emptySide(): SideState {
  return { filledShares: 0, filledCost: 0, open: [] };
}

export function market(over: Partial<MarketInfo> = {}): MarketInfo {
  return {
    id: 1,
    conditionId: "0x" + "11".repeat(32),
    decimalPrecision: 2,
    feeRateBps: 200,
    isNegRisk: false,
    isYieldBearing: false,
    status: "REGISTERED",
    tradingStatus: "OPEN",
    tokenIds: { UP: "111", DOWN: "222" },
    outcomeNames: { UP: "Up", DOWN: "Down" },
    winner: null,
    ...over,
  };
}

export function round(over: Partial<RoundInfo> = {}, m: Partial<MarketInfo> = {}): RoundInfo {
  return {
    categoryId: 10,
    slug: "btc-updown-test",
    seriesSlug: "btc-updown-5m",
    title: "test",
    startsAt: 1_800_000_000_000,
    endsAt: 1_800_000_300_000,
    status: "OPEN",
    makerRebateBps: 0,
    market: market(m),
    ...over,
  };
}

export function book(bids: [number, number][], asks: [number, number][], at = 0): YesBook {
  return {
    marketId: 1,
    updatedAt: at,
    fetchedAt: at,
    bids: bids.map(([ticks, shares]) => ({ ticks, shares })),
    asks: asks.map(([ticks, shares]) => ({ ticks, shares })),
  };
}

export const silentLog = () => new Logger({ level: "error", tz: "Asia/Shanghai", silent: true });
