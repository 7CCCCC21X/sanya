import type { Level, MakerFill, Side, YesBook } from "./types.js";

/** N = 10^decimalPrecision。2 位精度 → 100。 */
export const ticksPerUnit = (decimalPrecision: number): number => 10 ** decimalPrecision;

/** 价格(0-1) → tick，向下取整（买单绝不多付）。 */
export function priceToTicksFloor(price: number, N: number): number {
  return Math.floor(price * N + 1e-9);
}

/** 价格(0-1) → tick，四舍五入（解析 API 给出的价格）。 */
export function priceToTicksRound(price: number, N: number): number {
  return Math.round(price * N);
}

export const ticksToPrice = (ticks: number, N: number): number => ticks / N;

/** wei 字符串价格 → tick（四舍五入）。 */
export function weiPriceToTicks(priceWei: string, N: number): number {
  const p = BigInt(priceWei);
  const num = p * BigInt(N) + 500_000_000_000_000_000n; // + 0.5e18 实现四舍五入
  return Number(num / 1_000_000_000_000_000_000n);
}

/** wei 字符串数量 → 份数（浮点，精度足够用于统计）。 */
export function weiToShares(amountWei: string): number {
  const v = BigInt(amountWei);
  const whole = v / 1_000_000_000_000_000_000n;
  const frac = v % 1_000_000_000_000_000_000n;
  return Number(whole) + Number(frac) / 1e18;
}

/** tick → wei 价格（bigint）。 */
export function ticksToWei(ticks: number, decimalPrecision: number): bigint {
  if (!Number.isInteger(ticks) || ticks < 0) throw new Error(`价格 tick 必须是非负整数：${ticks}`);
  if (!Number.isInteger(decimalPrecision) || decimalPrecision < 0 || decimalPrecision > 18) {
    throw new Error(`价格精度必须是 0–18 的整数：${decimalPrecision}`);
  }
  return BigInt(ticks) * 10n ** BigInt(18 - decimalPrecision);
}

/** 份数 → wei（最多保留 6 位小数）。 */
export function sharesToWei(shares: number): bigint {
  const micro = BigInt(Math.round(shares * 1e6));
  return micro * 1_000_000_000_000n;
}

/**
 * 某一方向(UP/DOWN)看到的买卖盘。
 * UP：就是 Yes 簿本身。
 * DOWN：Yes 卖盘取补价成为 DOWN 买盘，Yes 买盘取补价成为 DOWN 卖盘。
 */
export function sideView(book: YesBook, side: Side, N: number): { bids: Level[]; asks: Level[] } {
  if (side === "UP") return { bids: book.bids, asks: book.asks };
  const flip = (l: Level): Level => ({ ticks: N - l.ticks, shares: l.shares });
  return { bids: book.asks.map(flip), asks: book.bids.map(flip) };
}

export function bestAsk(book: YesBook | null | undefined, side: Side, N: number): number | null {
  if (!book) return null;
  const v = sideView(book, side, N).asks[0];
  return v ? v.ticks : null;
}

export function bestBid(book: YesBook | null | undefined, side: Side, N: number): number | null {
  if (!book) return null;
  const v = sideView(book, side, N).bids[0];
  return v ? v.ticks : null;
}

/** 我方买 side @priceTicks 在 Yes 簿中的位置。 */
export function yesCoord(side: Side, priceTicks: number, N: number): { yesSide: "BID" | "ASK"; yesTicks: number } {
  return side === "UP" ? { yesSide: "BID", yesTicks: priceTicks } : { yesSide: "ASK", yesTicks: N - priceTicks };
}

/** Yes 簿某一侧某价位上的挂单量。 */
export function yesLevelSize(book: YesBook | null | undefined, yesSide: "BID" | "ASK", yesTicks: number): number {
  if (!book) return 0;
  const levels = yesSide === "BID" ? book.bids : book.asks;
  for (const l of levels) if (l.ticks === yesTicks) return l.shares;
  return 0;
}

/** 解析 API 的订单簿（价格为 0-1 浮点，[price, shares]）。 */
export function parseApiBook(
  raw: { marketId?: number; updateTimestampMs?: number; bids?: unknown; asks?: unknown },
  N: number,
  fetchedAt: number,
): YesBook {
  const conv = (arr: unknown): Level[] => {
    if (!Array.isArray(arr)) return [];
    // 价格必须在 (0,1) 内；四舍五入到同一 tick 的档位合并
    const merged = new Map<number, number>();
    for (const lvl of arr) {
      if (!Array.isArray(lvl) || lvl.length < 2) continue;
      const price = Number(lvl[0]);
      const shares = Number(lvl[1]);
      if (!Number.isFinite(price) || !Number.isFinite(shares) || shares <= 0) continue;
      if (!(price > 0 && price < 1)) continue;
      const ticks = priceToTicksRound(price, N);
      if (ticks < 1 || ticks > N - 1) continue;
      merged.set(ticks, (merged.get(ticks) ?? 0) + shares);
    }
    return [...merged.entries()].map(([ticks, shares]) => ({ ticks, shares }));
  };
  const bids = conv(raw.bids).sort((a, b) => b.ticks - a.ticks);
  const asks = conv(raw.asks).sort((a, b) => a.ticks - b.ticks);
  const updated = Number(raw.updateTimestampMs ?? 0);
  return {
    marketId: Number(raw.marketId ?? 0),
    updatedAt: updated > 0 ? updated : fetchedAt,
    fetchedAt,
    bids,
    asks,
  };
}

/**
 * 把一个 maker 的成交换算到 Yes 簿坐标。
 * - 买 Yes @q  → Yes 买盘 @q
 * - 卖 No  @r  → Yes 买盘 @(N-r)
 * - 卖 Yes @q  → Yes 卖盘 @q
 * - 买 No  @r  → Yes 卖盘 @(N-r)
 */
export function makerToYes(quoteType: string, indexSet: number, ownTicks: number, shares: number, N: number): MakerFill {
  const isBid = quoteType.toLowerCase() === "bid";
  const isYes = indexSet === 1;
  if (isYes) return { yesSide: isBid ? "BID" : "ASK", yesTicks: ownTicks, shares };
  return { yesSide: isBid ? "ASK" : "BID", yesTicks: N - ownTicks, shares };
}
