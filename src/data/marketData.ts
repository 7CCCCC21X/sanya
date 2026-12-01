import type { PredictClient } from "../api/client.js";
import type { ApiCategory, ApiMarket, ApiMatch } from "../api/types.js";
import { makerToYes, parseApiBook, ticksPerUnit, weiPriceToTicks, weiToShares } from "../core/book.js";
import type { MarketInfo, RoundInfo, Side, Trade, Winner, YesBook } from "../core/types.js";
import type { Logger } from "../util/log.js";

/** 引擎所需的行情数据接口。真实实现走 REST；离线模拟用合成数据实现同一接口。 */
export interface MarketDataApi {
  /** 系列中尚未结束的轮次（按开始时间排序） */
  getActiveRounds(seriesSlug: string): Promise<RoundInfo[]>;
  getMarket(marketId: number): Promise<MarketInfo>;
  getBook(market: MarketInfo): Promise<YesBook>;
  /** 某市场在 afterMs（不含）之后的成交 */
  getTrades(market: MarketInfo, afterMs: number): Promise<Trade[]>;
}

const UP_NAME = /\b(up|higher|above)\b|涨/i;
const DOWN_NAME = /\b(down|lower|below)\b|跌/i;

/**
 * 解析市场。UP = indexSet 1，DOWN = indexSet 2。
 * 若结果名称明显与此相反（indexSet 1 叫 "Down" 或 indexSet 2 叫 "Up"），拒绝解析——方向弄反会让配对变成同向加仓。
 */
export function parseMarket(m: ApiMarket): MarketInfo | null {
  const up = m.outcomes?.find((o) => o.indexSet === 1);
  const down = m.outcomes?.find((o) => o.indexSet === 2);
  if (!up || !down) return null;
  if ((DOWN_NAME.test(up.name ?? "") && !UP_NAME.test(up.name ?? "")) || (UP_NAME.test(down.name ?? "") && !DOWN_NAME.test(down.name ?? ""))) {
    return null;
  }
  if (!up.onChainId || !down.onChainId || up.onChainId === down.onChainId) return null;
  let winner: Winner | null = null;
  if (m.status === "RESOLVED") {
    const upWon = up.status === "WON";
    const downWon = down.status === "WON";
    if (upWon && !downWon) winner = "UP";
    else if (downWon && !upWon) winner = "DOWN";
    else if (upWon && downWon) winner = "TIE"; // 50/50
    else if (m.resolution?.indexSet === 1) winner = "UP";
    else if (m.resolution?.indexSet === 2) winner = "DOWN";
    // 其余情况（状态已是 RESOLVED 但结果字段尚未写入）：先不判定，稍后再查，避免误记为平局
  }
  const precision = Number(m.decimalPrecision ?? 2);
  const fee = Number(m.feeRateBps ?? 0);
  const makerFee = Number(m.makerFeeBps ?? 0);
  if (!Number.isInteger(precision) || precision < 1 || precision > 6) return null;
  const tokenIds: Record<Side, string> = { UP: up.onChainId, DOWN: down.onChainId };
  return {
    id: m.id,
    conditionId: m.conditionId,
    decimalPrecision: precision,
    feeRateBps: Number.isFinite(fee) && fee >= 0 ? fee : 0,
    isNegRisk: !!m.isNegRisk,
    isYieldBearing: !!m.isYieldBearing,
    status: m.status,
    tradingStatus: m.tradingStatus,
    tokenIds,
    outcomeNames: { UP: up.name, DOWN: down.name },
    winner,
    // 无法解析的 maker 费率按"不为 0"处理（保守：不挂单）
    makerFeeBps: Number.isFinite(makerFee) ? makerFee : 1,
    removalLocked: !!m.speedBump?.isRemovalLocked,
  };
}

/** 系列 slug 末尾的时长（例如 btc-updown-5m → 5 分钟），用于校验轮次时长。 */
export function seriesDurationMs(seriesSlug: string): number | null {
  const m = /-(\d+)(m|h)$/.exec(seriesSlug);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "h" ? 3600_000 : 60_000);
}

/**
 * 解析一个轮次（分类）。校验：只含一个市场、开始/结束时间有效、属于指定系列、时长与系列一致。
 */
export function parseRound(c: ApiCategory, seriesSlug: string): RoundInfo | null {
  if (!c.markets || c.markets.length !== 1) return null;
  if (c.seriesSlug && c.seriesSlug !== seriesSlug) return null;
  const market = parseMarket(c.markets[0]!);
  if (!market) return null;
  const startsAt = c.startsAt ? Date.parse(c.startsAt) : NaN;
  const endsAt = c.endsAt ? Date.parse(c.endsAt) : NaN;
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) return null;
  const expected = seriesDurationMs(seriesSlug);
  if (expected !== null && Math.abs(endsAt - startsAt - expected) > 1000) return null;
  const rebates = (c.tags ?? []).map((t) => Number(t.makerRebateBps ?? 0)).filter((x) => Number.isFinite(x) && x >= 0);
  const makerRebateBps = Math.min(10_000, Math.max(0, ...rebates));
  return {
    categoryId: c.id,
    slug: c.slug,
    seriesSlug: c.seriesSlug ?? seriesSlug,
    title: c.title,
    startsAt,
    endsAt,
    status: c.status,
    makerRebateBps,
    market,
  };
}

export function parseMatch(m: ApiMatch, N: number): Trade {
  const ts = Date.parse(m.executedAt);
  // 撮合的唯一标识：交易哈希 + taker 订单哈希 + 时间 + 数量（交易哈希可能缺失，单用它会把不同撮合误判为重复）
  const id = [m.transactionHash ?? "", m.taker?.hash ?? "", m.executedAt ?? "", m.amountFilled ?? "", m.priceExecuted ?? ""].join(":");
  return {
    id,
    marketId: m.market?.id ?? 0,
    ts: Number.isFinite(ts) ? ts : 0,
    makers: (m.makers ?? []).map((mk) =>
      makerToYes(mk.quoteType, mk.outcome?.indexSet ?? 1, weiPriceToTicks(mk.price, N), weiToShares(mk.amount), N),
    ),
  };
}

export class RestMarketData implements MarketDataApi {
  constructor(
    private readonly client: PredictClient,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  private parseList(list: ApiCategory[], seriesSlug: string): RoundInfo[] {
    const out: RoundInfo[] = [];
    for (const c of list) {
      const r = parseRound(c, seriesSlug);
      if (r) out.push(r);
      else this.log.debug(`跳过无法解析/不符合系列的轮次 ${c.slug}`);
    }
    return out.sort((a, b) => a.startsAt - b.startsAt);
  }

  async getActiveRounds(seriesSlug: string): Promise<RoundInfo[]> {
    const res = await this.client.getSeriesRoundsPaged(seriesSlug, "ACTIVE", 5);
    if (!res.complete) this.log.warn(`系列 ${seriesSlug} 的未结束轮次超过 500 个，只读取了前 500 个`);
    return this.parseList(res.items, seriesSlug);
  }

  /** 最近结束的轮次（用于重启时恢复尚未结算的仓位）：只返回 endsAt 晚于 sinceMs 的。 */
  async getRecentEndedRounds(seriesSlug: string, sinceMs: number, maxPages = 3): Promise<RoundInfo[]> {
    const res = await this.client.getSeriesRoundsPaged(seriesSlug, "ENDED", maxPages);
    return this.parseList(res.items, seriesSlug).filter((r) => r.endsAt > sinceMs);
  }

  async getMarket(marketId: number): Promise<MarketInfo> {
    const m = parseMarket(await this.client.getMarket(marketId));
    if (!m) throw new Error(`市场 ${marketId} 结构异常（缺少 indexSet 1/2 的结果，或结果名称与涨/跌方向不符）`);
    return m;
  }

  async getBook(market: MarketInfo): Promise<YesBook> {
    // 以请求发出的时间作为盘口时间（保守：网络延迟计入盘口年龄）
    const requestedAt = this.now();
    const raw = await this.client.getOrderbook(market.id);
    return parseApiBook(raw, ticksPerUnit(market.decimalPrecision), requestedAt);
  }

  async getTrades(market: MarketInfo, afterMs: number): Promise<Trade[]> {
    const N = ticksPerUnit(market.decimalPrecision);
    const out: Trade[] = [];
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await this.client.getMatches({ marketId: market.id, executedAfter: Math.max(0, Math.floor(afterMs)), first: 150, after });
      for (const m of res.data ?? []) out.push(parseMatch(m, N));
      if (!res.cursor || (res.data ?? []).length < 150) break;
      after = res.cursor;
    }
    return out.sort((a, b) => a.ts - b.ts);
  }
}
