/**
 * 审计问题回归测试（纯函数 / 单元级）。
 * 每个用例对应审计报告中的一条问题：在修复前的版本（b0d57d0）上失败，修复后通过。
 */
import { describe, expect, it } from "vitest";
import type { ApiCategory, ApiMarket } from "../src/api/types.js";
import { ConfigSchema, deepMerge, validateConfig } from "../src/config.js";
import { parseApiBook } from "../src/core/book.js";
import type { BotOrder, Side } from "../src/core/types.js";
import { parseMarket, parseRound } from "../src/data/marketData.js";
import { PaperBroker } from "../src/exec/paperBroker.js";
import { RiskManager } from "../src/risk/risk.js";
import { flaggedLevels, levelStats, priceKey } from "../src/stats/levels.js";
import { computePnl, emptySideFills, type SideFills } from "../src/stats/pnl.js";
import { summarize } from "../src/stats/report.js";
import type { RoundRecord } from "../src/store/journal.js";
import { type OpenOrderView, plan, type PlanAction, type PlanInput, type SideState } from "../src/strategy/planner.js";
import { VirtualClock } from "../src/util/time.js";
import { book, emptySide, params, round } from "./helpers.js";

const EPS = 1e-9;

function input(over: Partial<PlanInput> & { sides?: Partial<Record<Side, SideState>> } = {}): PlanInput {
  return {
    sides: { UP: emptySide(), DOWN: emptySide(), ...(over.sides ?? {}) },
    bestAsk: { UP: 52, DOWN: 52 },
    canPlace: true,
    allowNewRisk: true,
    cancelAll: false,
    maxCommittedCost: 1000,
    maxWorstLoss: 1000,
    fundsAvailable: Number.POSITIVE_INFINITY,
    ...over,
  } as PlanInput;
}

const places = (a: PlanAction[]) => a.filter((x): x is Extract<PlanAction, { kind: "place" }> => x.kind === "place");
const cancels = (a: PlanAction[]) => a.filter((x): x is Extract<PlanAction, { kind: "cancel" }> => x.kind === "cancel");
const ov = (localId: string, priceTicks: number, remaining: number): OpenOrderView => ({ localId, priceTicks, remaining, cancellable: true, purpose: "ladder" });

describe("【回归】规划器", () => {
  it("配平单为满足最小下单额向上取整时，超出量不得超过容差（否则成交后反向失衡、来回追单）", () => {
    const P = params({ balanceToleranceShares: 0.2 });
    const sides = { UP: { filledShares: 1.5, filledCost: 0.735, open: [] }, DOWN: emptySide() };
    const a = plan(input({ sides }), P);
    const down = places(a)
      .filter((p) => p.side === "DOWN")
      .reduce((s, p) => s + p.shares, 0);
    expect(down - 1.5).toBeLessThanOrEqual(0.2 + EPS);
  });

  it("梯子保留已有挂单时不超过目标量（旧版本保留到 53 份，突破单边 50 份上限）", () => {
    const P = params();
    const mk = (s: Side): SideState => ({ filledShares: 45, filledCost: 45 * 0.49, open: [ov(`${s}a`, 49, 4), ov(`${s}b`, 49, 4)] });
    const sides = { UP: mk("UP"), DOWN: mk("DOWN") };
    const a = plan(input({ sides }), P);
    const cancelled = new Set(cancels(a).map((c) => c.localId));
    for (const s of ["UP", "DOWN"] as const) {
      const kept = sides[s].open.filter((o) => !cancelled.has(o.localId)).reduce((x, o) => x + o.remaining, 0);
      const added = places(a)
        .filter((p) => p.side === s)
        .reduce((x, p) => x + p.shares, 0);
      expect(45 + kept + added).toBeLessThanOrEqual(P.maxSharesPerSide + EPS);
    }
  });

  it("配平单向上取整后不得突破单边份数上限（旧版本 48.5 + 2.1 = 50.6 > 50）", () => {
    const P = params();
    const sides = { UP: { filledShares: 50, filledCost: 24.5, open: [] }, DOWN: { filledShares: 48.5, filledCost: 23.765, open: [] } };
    const a = plan(input({ sides }), P);
    const down = places(a)
      .filter((p) => p.side === "DOWN")
      .reduce((x, p) => x + p.shares, 0);
    expect(48.5 + down).toBeLessThanOrEqual(P.maxSharesPerSide + EPS);
  });

  it("新配对的单价按尚未配对的成交中最贵的一笔计算（不拿早先的利润补贴新的亏损配对）", () => {
    const P = params({ chaseHysteresisTicks: 0 });
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 20, filledCost: 9.2, lots: [{ priceTicks: 43, shares: 10 }, { priceTicks: 49, shares: 10 }], open: [] },
      DOWN: { filledShares: 10, filledCost: 4.9, lots: [{ priceTicks: 49, shares: 10 }], open: [] },
    };
    const a = plan(input({ sides, bestAsk: { UP: 60, DOWN: 60 } }), P);
    const p = places(a).filter((x) => x.side === "DOWN");
    expect(p.length).toBeGreaterThan(0);
    // 最近一笔未配对的涨单是 0.49：新配对单价 ≤ 0.99 − 0.49 = 0.50
    for (const x of p) expect(x.priceTicks / 100 + 0.49).toBeLessThanOrEqual(P.chase.maxPairCost + EPS);
  });

  it("对手卖盘为空（没有价格参考）时不提价追单", () => {
    const P = params({ chaseHysteresisTicks: 0 });
    const sides = { UP: { filledShares: 10, filledCost: 4.9, open: [] }, DOWN: emptySide() };
    const a = plan(input({ sides, bestAsk: { UP: 52, DOWN: null } }), P);
    expect(places(a).some((x) => x.purpose === "chase")).toBe(false);
  });

  it("撤单后结算确认窗口内的剩余份数计入单边份数上限，但不参与配平（不会因此撤掉真正在簿上的配对单）", () => {
    const P = params();
    const reserved: OpenOrderView = { localId: "r1", priceTicks: 48, remaining: 40, cancellable: false, purpose: "ladder", reserved: true };
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 10, filledCost: 4.9, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [ov("d49a", 49, 5), ov("d49b", 49, 5), reserved] },
    };
    const a = plan(input({ sides }), P);
    // 真正在簿上的 49¢ 配对单保留
    expect(cancels(a).map((c) => c.localId)).not.toContain("d49a");
    expect(cancels(a).map((c) => c.localId)).not.toContain("d49b");
    // 窗口内的 40 份 + 已挂 10 份 = 50 份：不得再新增跌单
    expect(places(a).filter((x) => x.side === "DOWN")).toHaveLength(0);
  });
});

// —————————————————— 风控 ——————————————————

const rec = (pnl: number, settledAt: number, over: Partial<RoundRecord> = {}): RoundRecord => ({
  v: 1,
  mode: "live",
  series: "btc-updown-5m",
  slug: `r${settledAt}`,
  marketId: settledAt,
  startsAt: settledAt - 400_000,
  endsAt: settledAt - 100_000,
  settledAt,
  winner: "UP",
  quoted: true,
  orders: { placed: 1, cancelled: 0, rejected: 0 },
  fills: { UP: emptySideFills(), DOWN: emptySideFills() },
  pnl: { total: pnl, oneSided: pnl, locked: 0, residual: 0 },
  rebateEst: 0,
  feeRateBps: 200,
  makerRebateBps: 0,
  maxCommittedCost: 10,
  ...over,
});

describe("【回归】风控", () => {
  const cfg = ConfigSchema.parse({}).risk;
  const tz = "Asia/Shanghai";
  const now = Date.parse("2026-11-30T06:00:00Z"); // 北京 14:00
  const stop = "/nonexistent/__no_stop__";

  it("亏损熔断按自然日统计、包含历史记录：重启不会清零", () => {
    const rm = new RiskManager(cfg, stop, { tz, history: [rec(-150, now - 3600_000), rec(-60, now - 1800_000)] });
    expect(rm.newRiskBlockedReason(now)).toMatch(/亏损/);
    // 前一天的亏损不计入今天
    const rm2 = new RiskManager(cfg, stop, { tz, history: [rec(-250, now - 24 * 3600_000)] });
    expect(rm2.newRiskBlockedReason(now)).toBeNull();
  });

  it("熔断触发后锁存：之后的盈利不会解除", () => {
    const rm = new RiskManager(cfg, stop, { tz });
    rm.addSettlement(-210, now);
    expect(rm.newRiskBlockedReason(now)).toMatch(/亏损/);
    rm.addSettlement(50, now + 60_000);
    expect(rm.newRiskBlockedReason(now + 60_000)).toMatch(/亏损/);
  });

  it("新增风险额度 = 熔断额度 − 已亏 − 未结算敞口（已亏 180 + 敞口 10 → 只剩 10）", () => {
    const rm = new RiskManager(cfg, stop, { tz, history: [rec(-180, now - 60_000)] });
    expect(rm.maxWorstLossFor(0, 10, now)).toBeCloseTo(10);
  });
});

// —————————————————— 报表 / 档位 ——————————————————

const sf = (shares: number, price: number): SideFills => ({ shares, cost: shares * price, levels: { [String(price)]: shares } });

describe("【回归】报表与档位监控", () => {
  it("未结算的盘不计入成本/ROI，单独列出", () => {
    const resolved = rec(0, 1_000_000, { winner: "DOWN", fills: { UP: sf(10, 0.48), DOWN: emptySideFills() } });
    resolved.pnl = computePnl(resolved.fills, "DOWN");
    const unresolved = rec(0, 2_000_000, { winner: "UNRESOLVED", fills: { UP: sf(20, 0.5), DOWN: emptySideFills() }, pnl: null });
    const s = summarize([resolved, unresolved]);
    expect(s.cost).toBeCloseTo(4.8);
    expect(s.unresolved).toBe(1);
    expect(s.unresolvedCost).toBeCloseTo(10);
  });

  it("档位押中率按份数加权（小单押中、大单押错不能被算成 50%）", () => {
    const recs: RoundRecord[] = [];
    for (let i = 0; i < 30; i++) recs.push(rec(0, 1_000_000 + i, { winner: "UP", fills: { UP: sf(1, 0.48), DOWN: emptySideFills() } }));
    for (let i = 0; i < 30; i++) recs.push(rec(0, 2_000_000 + i, { winner: "DOWN", fills: { UP: sf(9, 0.48), DOWN: emptySideFills() } }));
    const flags = flaggedLevels(levelStats(recs), 50, 0.02);
    expect(flags.map((f) => f.price)).toEqual([0.48]);
    expect(flags[0]!.hitRate).toBeCloseTo(0.1);
  });
});

// —————————————————— 配置 ——————————————————

describe("【回归】配置", () => {
  it("拼错的配置项直接报错（不会被悄悄忽略、用默认值）", () => {
    expect(ConfigSchema.safeParse({ risk: { maxCostPerMarkt: 10 } }).success).toBe(false);
  });

  it("clipShares 至少 1 份", () => {
    expect(ConfigSchema.safeParse({ clipShares: 0.001 }).success).toBe(false);
  });

  it("deepMerge 忽略 __proto__（防原型污染）", () => {
    const merged = deepMerge({ a: 1 }, JSON.parse('{"__proto__": {"polluted": "yes"}, "b": 2}')) as Record<string, unknown>;
    expect(merged.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(merged.b).toBe(2);
  });

  it("无效时区、整个窗口内无法下单的时间参数报错", () => {
    const bad = (over: Record<string, unknown>, re: RegExp) =>
      expect(validateConfig(ConfigSchema.parse(over)).some((i) => i.level === "error" && re.test(i.msg))).toBe(true);
    bad({ log: { tz: "Mars/Base" } }, /时区/);
    bad({ timing: { quoteStartSec: 100 } }, /无法下单/);
    bad({ api: { baseUrl: "http://api.predict.fun" } }, /https/);
    bad({ live: { predictAccount: "0x123" } }, /predictAccount/);
  });
});

// —————————————————— 行情解析 ——————————————————

const apiMarket = (names: [string, string]): ApiMarket => ({
  id: 1,
  conditionId: "0x" + "11".repeat(32),
  decimalPrecision: 2,
  feeRateBps: 200,
  isNegRisk: false,
  isYieldBearing: false,
  status: "REGISTERED",
  tradingStatus: "OPEN",
  outcomes: [
    { indexSet: 1, name: names[0], onChainId: "111", status: null },
    { indexSet: 2, name: names[1], onChainId: "222", status: null },
  ],
});

const category = (startsAt: string, endsAt: string, seriesSlug = "btc-updown-5m"): ApiCategory => ({
  id: 7,
  slug: "btc-updown-5m-x",
  title: "x",
  startsAt,
  endsAt,
  status: "OPEN",
  seriesSlug,
  isNegRisk: false,
  isYieldBearing: false,
  markets: [apiMarket(["Up", "Down"])],
  tags: [{ id: "t", name: "t", makerRebateBps: "abc" as unknown as number }],
});

describe("【回归】行情解析", () => {
  it("订单簿：价格超出 (0,1) 的档位丢弃；四舍五入到同一 tick 的档位合并", () => {
    const b = parseApiBook({ bids: [[0, 5], [0.494, 3], [0.4901, 2], [1.2, 9]], asks: [[0.51, 4]] }, 100, 0);
    expect(b.bids).toEqual([{ ticks: 49, shares: 5 }]);
    expect(b.asks).toEqual([{ ticks: 51, shares: 4 }]);
  });

  it("结果名称与涨/跌方向相反时拒绝解析（防止配对变成同向加仓）", () => {
    expect(parseMarket(apiMarket(["Down", "Up"]))).toBeNull();
    expect(parseMarket(apiMarket(["Up", "Down"]))).not.toBeNull();
  });

  it("轮次：时长与系列不符、属于其他系列的拒绝；非数字的返佣标签忽略", () => {
    expect(parseRound(category("2026-12-01T10:00:00Z", "2026-12-01T10:10:00Z"), "btc-updown-5m")).toBeNull();
    expect(parseRound(category("2026-12-01T10:00:00Z", "2026-12-01T10:05:00Z", "eth-updown-5m"), "btc-updown-5m")).toBeNull();
    const ok = parseRound(category("2026-12-01T10:00:00Z", "2026-12-01T10:05:00Z"), "btc-updown-5m");
    expect(ok).not.toBeNull();
    expect(ok!.makerRebateBps).toBe(0);
  });
});

// —————————————————— 纸面成交模型 ——————————————————

function order(localId: string, side: Side, priceTicks: number, shares: number): BotOrder {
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
    expiresAt: 1e15,
  };
}

describe("【回归】纸面成交模型", () => {
  it("post-only 在订单真正生效时检查：下单延迟期间盘口穿过我方价位 → 拒单，而不是按穿价成交", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ queue: "back", useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 300 }, clock);
    const r = round();
    pb.feed(r.market, book([[47, 10]], [[51, 40]], clock.now()), []);
    const o = order("a", "UP", 49, 5);
    expect((await pb.place({ order: o, round: r })).ok).toBe(true);
    clock.t += 100;
    pb.feed(r.market, book([[47, 10]], [[49, 20]], clock.now()), []);
    clock.t += 300;
    pb.feed(r.market, book([[47, 10]], [[49, 20]], clock.now()), []);
    const u = (await pb.sync([o]))[0]!;
    expect(u.filledShares).toBe(0);
    expect(u.status).toBe("REJECTED");
  });

  it("乱序到达的旧盘口不覆盖新盘口", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ queue: "back", useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 0 }, clock);
    const r = round();
    pb.feed(r.market, book([[47, 10]], [[49, 20]], 2000), []); // 新
    pb.feed(r.market, book([[47, 10]], [[52, 20]], 1000), []); // 旧（晚到）
    const res = await pb.place({ order: order("b", "UP", 50, 5), round: r });
    expect(res.ok).toBe(false); // 按最新盘口：卖一 49 ≤ 50 → post-only 拒单
  });
});

describe("【回归】纸面成交模型：不重复计算同一笔流动性", () => {
  const trade = (id: string, ts: number, yesTicks: number, shares: number) => ({ id, marketId: 1, ts, makers: [{ yesSide: "BID" as const, yesTicks, shares }] });

  it("同时启用盘口穿价与成交记录时，同一笔对手量只计一次", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ queue: "back", useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 0 }, clock);
    const r = round();
    pb.feed(r.market, book([[47, 10]], [[51, 40]], clock.now()), []);
    const o = order("x", "UP", 49, 10);
    await pb.place({ order: o, round: r });
    clock.t += 1000;
    // 卖方以 48 卖出 5 份：成交记录里是吃掉 48 的买单；同一时刻的盘口快照里它表现为穿过我方 49 的卖价
    pb.feed(r.market, book([[47, 10]], [[48, 5]], clock.now()), [trade("t1", clock.now() - 10, 48, 5)]);
    expect((await pb.sync([o]))[0]!.filledShares).toBeLessThanOrEqual(5);
  });

  it("前方排队不会被盘口缩小和晚到的成交记录扣两次（前方 30 份、只成交 25 份 → 我方 0 成交）", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ queue: "back", useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 0 }, clock);
    const r = round();
    pb.feed(r.market, book([[49, 30]], [[51, 40]], clock.now()), []);
    const o = order("q", "UP", 49, 10);
    await pb.place({ order: o, round: r });
    const t0 = clock.now();
    clock.t += 1000;
    pb.feed(r.market, book([[49, 15]], [[51, 40]], clock.now()), []); // 盘口已反映 15 份成交
    clock.t += 1000;
    pb.feed(r.market, null, [trade("a", t0 + 500, 49, 15)]); // 晚到的同一笔成交记录
    clock.t += 1000;
    pb.feed(r.market, null, [trade("b", clock.now() - 10, 49, 10)]);
    expect((await pb.sync([o]))[0]!.filledShares).toBe(0);
  });

  it("同价位的多笔模拟单共享同一笔成交量：后一笔的前方队列只扣真正排在它前面被吃掉的量", async () => {
    const clock = new VirtualClock(1_000_000);
    const pb = new PaperBroker({ queue: "back", useBookCross: true, useTrades: true, cancelLatencyMs: 300, placeLatencyMs: 0 }, clock);
    const r = round();
    pb.feed(r.market, book([[48, 10]], [[51, 40]], clock.now()), []); // 49 上原本没人
    const a = order("a", "UP", 49, 5);
    await pb.place({ order: a, round: r }); // a 排第一
    clock.t += 100;
    pb.feed(r.market, book([[49, 10], [48, 10]], [[51, 40]], clock.now()), []); // 之后有 10 份真实买单排在 a 后面
    const b = order("b", "UP", 49, 5);
    await pb.place({ order: b, round: r }); // b 前面有 10 份真实排队
    clock.t += 1000;
    // 49 成交 10 份：a 吃 5，真实队列吃 5 → b 前面还剩 5 份
    pb.feed(r.market, null, [trade("t", clock.now() - 10, 49, 10)]);
    clock.t += 1000;
    // 再成交 5 份：正好吃掉 b 前面剩下的 5 份 → b 不成交
    pb.feed(r.market, null, [trade("u", clock.now() - 10, 49, 5)]);
    const [ua, ub] = await pb.sync([a, b]);
    expect(ua!.filledShares).toBe(5);
    expect(ub!.filledShares).toBe(0);
  });
});

describe("【回归】档位键精度", () => {
  it("4 位精度市场的相邻价位不会合并成同一档", () => {
    expect(priceKey(0.4851)).not.toBe(priceKey(0.4849));
    expect(priceKey(0.48)).toBe("0.48");
  });
});
