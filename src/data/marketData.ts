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

export function parseMarket(m: ApiMarket): MarketInfo | null {
  const up = m.outcomes?.find((o) => o.indexSet === 1);
  const down = m.outcomes?.find((o) => o.indexSet === 2);
  if (!up || !down) return null;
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
  const tokenIds: Record<Side, string> = { UP: up.onChainId, DOWN: down.onChainId };
  return {
    id: m.id,
    conditionId: m.conditionId,
    decimalPrecision: m.decimalPrecision ?? 2,
    feeRateBps: m.feeRateBps ?? 0,
    isNegRisk: !!m.isNegRisk,
    isYieldBearing: !!m.isYieldBearing,
    status: m.status,
    tradingStatus: m.tradingStatus,
    tokenIds,
    outcomeNames: { UP: up.name, DOWN: down.name },
    winner,
  };
}

export function parseRound(c: ApiCategory, seriesSlug: string): RoundInfo | null {
  if (!c.markets || c.markets.length !== 1) return null;
  const market = parseMarket(c.markets[0]!);
  if (!market) return null;
  const startsAt = c.startsAt ? Date.parse(c.startsAt) : NaN;
  const endsAt = c.endsAt ? Date.parse(c.endsAt) : NaN;
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) return null;
  const makerRebateBps = Math.max(0, ...(c.tags ?? []).map((t) => Number(t.makerRebateBps ?? 0)));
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
  return {
    id: `${m.transactionHash}:${m.taker?.hash ?? ""}`,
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

  async getActiveRounds(seriesSlug: string): Promise<RoundInfo[]> {
    const res = await this.client.getSeriesRounds(seriesSlug, { status: "ACTIVE", first: 20 });
    const out: RoundInfo[] = [];
    for (const c of res.data ?? []) {
      const r = parseRound(c, seriesSlug);
      if (r) out.push(r);
      else this.log.debug(`跳过无法解析的轮次 ${c.slug}`);
    }
    return out.sort((a, b) => a.startsAt - b.startsAt);
  }

  async getMarket(marketId: number): Promise<MarketInfo> {
    const m = parseMarket(await this.client.getMarket(marketId));
    if (!m) throw new Error(`市场 ${marketId} 结构异常（缺少 indexSet 1/2 的结果）`);
    return m;
  }

  async getBook(market: MarketInfo): Promise<YesBook> {
    const raw = await this.client.getOrderbook(market.id);
    return parseApiBook(raw, ticksPerUnit(market.decimalPrecision), this.now());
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
