import { describe, expect, it } from "vitest";
import type { BotOrder, Side, Trade } from "../src/core/types.js";
import { PaperBroker } from "../src/exec/paperBroker.js";
import { VirtualClock } from "../src/util/time.js";
import { book, round } from "./helpers.js";

const opts = { queue: "back" as const, useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 0 };

function order(localId: string, side: Side, priceTicks: number, shares: number, expiresAt = 1e15): BotOrder {
  return {
    localId,
    roundSlug: "r",
    marketId: 1,
    side,
    priceTicks,
    shares,
    filledShares: 0,
    status: "PENDING",
    purpose: "ladder",
    createdAt: 0,
    expiresAt,
  };
}

const trade = (id: string, ts: number, makers: Trade["makers"]): Trade => ({ id, marketId: 1, ts, makers });

async function setup(bids: [number, number][], asks: [number, number][]) {
  const clock = new VirtualClock(1_000_000);
  const pb = new PaperBroker(opts, clock);
  const r = round();
  pb.feed(r.market, book(bids, asks, clock.now()), []);
  return { clock, pb, r };
}

async function filled(pb: PaperBroker, o: BotOrder) {
  return (await pb.sync([o]))[0]!;
}

describe("纸面成交模型", () => {
  it("同价位排队：先消耗排在前面的量，超出部分才成交", async () => {
    const { clock, pb, r } = await setup([[49, 30]], [[51, 40]]);
    const o = order("a", "UP", 49, 10);
    expect((await pb.place({ order: o, round: r })).ok).toBe(true);
    clock.t += 2000;
    // 有人在 49 卖出 20 份：全部给了排在前面的 30 份 → 我方不成交
    pb.feed(r.market, null, [trade("t1", clock.now(), [{ yesSide: "BID", yesTicks: 49, shares: 20 }])]);
    expect((await filled(pb, o)).filledShares).toBe(0);
    // 再卖 15 份：前面只剩 10，超出的 5 份成交我方
    pb.feed(r.market, null, [trade("t2", clock.now() + 1, [{ yesSide: "BID", yesTicks: 49, shares: 15 }])]);
    expect((await filled(pb, o)).filledShares).toBe(5);
    // 重复的成交记录不重复计算
    pb.feed(r.market, null, [trade("t2", clock.now() + 1, [{ yesSide: "BID", yesTicks: 49, shares: 15 }])]);
    expect((await filled(pb, o)).filledShares).toBe(5);
  });

  it("吃穿我方价位的成交本应先成交我方", async () => {
    const { clock, pb, r } = await setup([[47, 30]], [[51, 40]]);
    const o = order("a", "UP", 49, 10);
    await pb.place({ order: o, round: r });
    clock.t += 2000;
    pb.feed(r.market, null, [trade("t1", clock.now(), [{ yesSide: "BID", yesTicks: 47, shares: 6 }])]);
    expect((await filled(pb, o)).filledShares).toBe(6);
  });

  it("买跌在 Yes 簿是卖单：被 Yes 买入方向的成交吃到", async () => {
    // 我方买跌 @48 = Yes 卖 @52；有人以 53 买入 Yes 吃掉 Yes 卖盘 → 吃穿我方价位
    const { clock, pb, r } = await setup([[49, 30]], [[53, 40]]);
    const o = order("d", "DOWN", 48, 10);
    await pb.place({ order: o, round: r });
    clock.t += 2000;
    pb.feed(r.market, null, [trade("t1", clock.now(), [{ yesSide: "ASK", yesTicks: 53, shares: 4 }])]);
    expect((await filled(pb, o)).filledShares).toBe(4);
    // 另一侧（Yes 买盘）的成交与我方无关
    pb.feed(r.market, null, [trade("t2", clock.now() + 5, [{ yesSide: "BID", yesTicks: 40, shares: 50 }])]);
    expect((await filled(pb, o)).filledShares).toBe(4);
  });

  it("同一笔成交按价格优先在我方多笔挂单间分配", async () => {
    const { clock, pb, r } = await setup([[47, 0.001]], [[51, 40]]);
    const hi = order("hi", "UP", 49, 5);
    const lo = order("lo", "UP", 48, 5);
    await pb.place({ order: hi, round: r });
    await pb.place({ order: lo, round: r });
    clock.t += 2000;
    pb.feed(r.market, null, [trade("t1", clock.now(), [{ yesSide: "BID", yesTicks: 47, shares: 7 }])]);
    expect((await filled(pb, hi)).filledShares).toBe(5);
    expect((await filled(pb, lo)).filledShares).toBe(2);
  });

  it("（不用成交记录时）对手价穿过我方价位视为成交，同一流动性不重复计算", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ ...opts, useTrades: false }, clock);
    const r = round();
    pb.feed(r.market, book([[47, 10]], [[51, 40]], clock.now()), []);
    const o = order("a", "UP", 49, 10);
    await pb.place({ order: o, round: r });
    clock.t += 1000;
    pb.feed(r.market, book([[47, 10]], [[49, 3], [50, 5]], clock.now()), []);
    expect((await filled(pb, o)).filledShares).toBe(3);
    clock.t += 1000;
    pb.feed(r.market, book([[47, 10]], [[49, 3]], clock.now()), []);
    expect((await filled(pb, o)).filledShares).toBe(3);
    clock.t += 1000;
    pb.feed(r.market, book([[47, 10]], [[49, 8]], clock.now()), []);
    expect((await filled(pb, o)).filledShares).toBe(8);
  });

  it("post-only：会立即成交的挂单被拒绝", async () => {
    const { pb, r } = await setup([[47, 10]], [[49, 40]]);
    const res = await pb.place({ order: order("a", "UP", 49, 5), round: r });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("rejectedPostOnly");
  });

  it("撤单后只计入撤单生效前发生的成交（含延迟到达的记录）", async () => {
    const { clock, pb, r } = await setup([[47, 0.001]], [[51, 40]]);
    const o = order("a", "UP", 49, 10);
    await pb.place({ order: o, round: r });
    clock.t += 5000;
    const cancelAt = clock.now();
    await pb.cancel([o]);
    // 撤单延迟 300ms 内发生的成交仍计入；之后的不计
    pb.feed(r.market, null, [
      trade("t1", cancelAt + 100, [{ yesSide: "BID", yesTicks: 47, shares: 2 }]),
      trade("t2", cancelAt + 1000, [{ yesSide: "BID", yesTicks: 47, shares: 2 }]),
    ]);
    const u = await filled(pb, o);
    expect(u.filledShares).toBe(2);
    expect(u.status).toBe("CANCELLED");
  });

  it("到过期时间自动失效", async () => {
    const { clock, pb, r } = await setup([[47, 10]], [[51, 40]]);
    const o = order("a", "UP", 49, 10, clock.now() + 5000);
    await pb.place({ order: o, round: r });
    clock.t += 6000;
    expect((await filled(pb, o)).status).toBe("EXPIRED");
    pb.feed(r.market, null, [trade("t1", clock.now(), [{ yesSide: "BID", yesTicks: 47, shares: 5 }])]);
    expect((await filled(pb, o)).filledShares).toBe(0);
  });
});
