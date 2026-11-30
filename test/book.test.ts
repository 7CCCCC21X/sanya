import { describe, expect, it } from "vitest";
import {
  bestAsk,
  bestBid,
  makerToYes,
  parseApiBook,
  priceToTicksFloor,
  sharesToWei,
  sideView,
  ticksToWei,
  weiPriceToTicks,
  weiToShares,
  yesCoord,
} from "../src/core/book.js";
import { book } from "./helpers.js";

describe("价格/数量换算", () => {
  it("价格 → tick 向下取整，避免浮点误差", () => {
    expect(priceToTicksFloor(0.49, 100)).toBe(49);
    expect(priceToTicksFloor(0.485, 100)).toBe(48);
    expect(priceToTicksFloor(0.29, 100)).toBe(29); // 0.29*100 = 28.999999999999996
    expect(priceToTicksFloor(0.485, 1000)).toBe(485);
  });

  it("wei 换算", () => {
    expect(ticksToWei(48, 2)).toBe(480_000_000_000_000_000n);
    expect(ticksToWei(485, 3)).toBe(485_000_000_000_000_000n);
    expect(weiPriceToTicks("600000000000000000", 100)).toBe(60);
    expect(weiPriceToTicks("330000000000000000", 100)).toBe(33);
    expect(sharesToWei(10)).toBe(10_000_000_000_000_000_000n);
    expect(sharesToWei(3.65)).toBe(3_650_000_000_000_000_000n);
    expect(weiToShares("2940000000000000000")).toBeCloseTo(2.94, 12);
  });
});

describe("订单簿视角", () => {
  // Yes 簿：买 49/48，卖 51/52
  const b = book(
    [
      [49, 100],
      [48, 50],
    ],
    [
      [51, 80],
      [52, 30],
    ],
  );

  it("UP 就是 Yes 簿；DOWN 是补价翻转", () => {
    expect(bestBid(b, "UP", 100)).toBe(49);
    expect(bestAsk(b, "UP", 100)).toBe(51);
    // DOWN 买盘来自 Yes 卖盘：100-51=49；DOWN 卖盘来自 Yes 买盘：100-49=51
    expect(bestBid(b, "DOWN", 100)).toBe(49);
    expect(bestAsk(b, "DOWN", 100)).toBe(51);
    const dv = sideView(b, "DOWN", 100);
    expect(dv.bids.map((l) => l.ticks)).toEqual([49, 48]);
    expect(dv.asks.map((l) => l.ticks)).toEqual([51, 52]);
  });

  it("我方买 DOWN @48 在 Yes 簿中是卖单 @52", () => {
    expect(yesCoord("DOWN", 48, 100)).toEqual({ yesSide: "ASK", yesTicks: 52 });
    expect(yesCoord("UP", 48, 100)).toEqual({ yesSide: "BID", yesTicks: 48 });
  });

  it("maker 成交换算到 Yes 簿", () => {
    expect(makerToYes("Bid", 1, 33, 5, 100)).toEqual({ yesSide: "BID", yesTicks: 33, shares: 5 });
    expect(makerToYes("Ask", 1, 60, 5, 100)).toEqual({ yesSide: "ASK", yesTicks: 60, shares: 5 });
    // 买 No @40 → Yes 卖 @60
    expect(makerToYes("Bid", 2, 40, 5, 100)).toEqual({ yesSide: "ASK", yesTicks: 60, shares: 5 });
    // 卖 No @40 → Yes 买 @60
    expect(makerToYes("Ask", 2, 40, 5, 100)).toEqual({ yesSide: "BID", yesTicks: 60, shares: 5 });
  });

  it("解析 API 订单簿（排序、过滤无效档位）", () => {
    const parsed = parseApiBook(
      { marketId: 7, updateTimestampMs: 0, bids: [[0.48, 10], [0.49, 5], [0.3, 0]], asks: [[0.52, 1], [0.51, 2]] },
      100,
      123,
    );
    expect(parsed.bids).toEqual([
      { ticks: 49, shares: 5 },
      { ticks: 48, shares: 10 },
    ]);
    expect(parsed.asks[0]).toEqual({ ticks: 51, shares: 2 });
    expect(parsed.updatedAt).toBe(123);
  });
});
