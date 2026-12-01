/**
 * 审计问题回归测试（引擎级，假交易所，不联网）。
 * 每个用例在修复前的版本（b0d57d0）上失败，修复后通过。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { BotOrder, MarketInfo, OrderStatus, RoundInfo } from "../src/core/types.js";
import type { MarketDataApi } from "../src/data/marketData.js";
import { Engine, type EngineOptions } from "../src/engine/engine.js";
import type { Broker, CancelResult, OrderUpdate, PlaceRequest, PlaceResult, SweepResult } from "../src/exec/broker.js";
import { PaperBroker } from "../src/exec/paperBroker.js";
import { RiskManager } from "../src/risk/risk.js";
import { defaultSynthOptions, SyntheticMarket } from "../src/sim/synthetic.js";
import { Journal, type RoundRecord } from "../src/store/journal.js";
import { VirtualClock } from "../src/util/time.js";
import { silentLog } from "./helpers.js";

const START = Date.parse("2026-11-30T01:00:00Z"); // 周一 09:00（北京），避开暂停时段
const LEN = 300_000;

interface ExOrder {
  o: BotOrder;
  marketId: number;
  status: OrderStatus;
  filled: number;
  id: string;
  hash: string;
  /** 交易所上真正出现（可被查询/撮合）的时间：模拟"请求超时但订单稍后才入簿" */
  visibleAt: number;
  cancelCalls: number;
}

interface ExOptions {
  sweep: boolean;
  /** 第一次撤单时谎报"已撤"（订单实际仍在簿上） */
  lieOnFirstCancel?: boolean;
  /** 下一笔下单结果不确定（超时），且订单 delayMs 之后才真正出现在簿上 */
  ambiguousDelayMs?: number;
}

/** 可配置的假交易所：订单到签名过期时间自动失效；按 visibleAt 模拟延迟入簿。 */
class Exchange implements Broker {
  readonly mode = "live" as const;
  readonly orders = new Map<string, ExOrder>();
  readonly placeCalls: { at: number; order: BotOrder; round: RoundInfo }[] = [];
  readonly fillOnSync = new Map<string, number>();
  /** 交易所侧迟到的成交：到 at 时刻后该订单的成交量变为 shares（即使已撤销） */
  readonly lateFill = new Map<string, { at: number; shares: number }>();
  sweep?: (marketId: number, isOwned?: (hash: string) => boolean) => Promise<SweepResult>;
  private seq = 0;
  private ambiguousPending: number | undefined;

  constructor(
    private readonly clock: VirtualClock,
    private readonly opts: ExOptions,
  ) {
    this.ambiguousPending = opts.ambiguousDelayMs;
    if (opts.sweep) this.sweep = (m) => this.doSweep(m);
  }

  private expire(): void {
    const now = this.clock.now();
    for (const e of this.orders.values()) if (e.status === "OPEN" && now >= e.o.expiresAt) e.status = "EXPIRED";
  }

  private byLocal(localId: string) {
    return [...this.orders.values()].find((x) => x.o.localId === localId);
  }

  private visible(e: ExOrder): boolean {
    return this.clock.now() >= e.visibleAt;
  }

  async place({ order, round, onSigned }: PlaceRequest): Promise<PlaceResult> {
    const id = String(++this.seq);
    const hash = "0x" + id.padStart(64, "0");
    onSigned?.(hash);
    const now = this.clock.now();
    this.placeCalls.push({ at: now, order: { ...order }, round });
    if (this.ambiguousPending !== undefined) {
      const delay = this.ambiguousPending;
      this.ambiguousPending = undefined;
      this.orders.set(hash, { o: { ...order }, marketId: round.market.id, status: "OPEN", filled: 0, id, hash, visibleAt: now + delay, cancelCalls: 0 });
      return { ok: false, error: "network_error", message: "timeout", retryable: false, hash, ambiguous: true };
    }
    this.orders.set(hash, { o: { ...order }, marketId: round.market.id, status: "OPEN", filled: 0, id, hash, visibleAt: now, cancelCalls: 0 });
    return { ok: true, orderId: id, hash };
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    this.expire();
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    for (const o of orders) {
      const e = this.byLocal(o.localId);
      if (!e || !this.visible(e)) {
        res.failed.push(o.localId); // 交易所还查不到这笔单
        continue;
      }
      e.cancelCalls++;
      if (e.status !== "OPEN") {
        res.noop.push(o.localId);
        continue;
      }
      if (this.opts.lieOnFirstCancel && e.cancelCalls === 1) {
        res.removed.push(o.localId); // 谎报：订单其实还在簿上
        continue;
      }
      e.status = "CANCELLED";
      res.removed.push(o.localId);
    }
    return res;
  }

  async sync(orders: BotOrder[]): Promise<OrderUpdate[]> {
    this.expire();
    const out: OrderUpdate[] = [];
    for (const o of orders) {
      const e = this.byLocal(o.localId);
      if (!e || !this.visible(e)) {
        out.push({ localId: o.localId, filledShares: o.filledShares, status: o.status, notFound: true });
        continue;
      }
      const fill = this.fillOnSync.get(o.localId);
      if (fill !== undefined && e.status === "OPEN") {
        e.filled = Math.max(e.filled, Math.min(fill, e.o.shares));
        if (e.filled >= e.o.shares) e.status = "FILLED";
      }
      const late = this.lateFill.get(o.localId);
      if (late && this.clock.now() >= late.at) e.filled = Math.max(e.filled, Math.min(late.shares, e.o.shares));
      out.push({ localId: o.localId, filledShares: e.filled, status: e.status, orderId: e.id });
    }
    return out;
  }

  private async doSweep(marketId: number): Promise<SweepResult> {
    this.expire();
    const removedOrderIds: string[] = [];
    const removedHashes: string[] = [];
    for (const e of this.orders.values()) {
      if (e.marketId === marketId && e.status === "OPEN" && this.visible(e)) {
        e.status = "CANCELLED";
        removedOrderIds.push(e.id);
        removedHashes.push(e.hash);
      }
    }
    // 兼容旧接口字段 remaining
    return { complete: true, removedOrderIds, removedHashes, remainingOwned: 0, foreign: 0, remaining: 0 } as SweepResult;
  }

  /** 某市场此刻在簿上（可被撮合）的挂单数 */
  openOn(marketId: number): number {
    this.expire();
    return [...this.orders.values()].filter((e) => e.marketId === marketId && e.status === "OPEN" && this.visible(e)).length;
  }

  async close(): Promise<void> {}
}

function makeEngine(
  cfgOver: Record<string, unknown>,
  ex: Broker,
  clock: VirtualClock,
  data: MarketDataApi,
  over: Partial<EngineOptions> = {},
) {
  const cfg = ConfigSchema.parse(cfgOver);
  const dir = mkdtempSync(join(tmpdir(), "reg-"));
  const engine = new Engine({
    cfg,
    mode: "live",
    data,
    broker: ex,
    clock,
    log: silentLog(),
    journal: new Journal(dir, "Asia/Shanghai", clock),
    risk: new RiskManager(cfg.risk, join(dir, "STOP"), { tz: "Asia/Shanghai" }),
    live: { usdtBalance: async () => 10_000, initialBalance: 10_000 },
    history: [],
    ...over,
  });
  return { cfg, engine, dir };
}

/** 驱动主循环；每步检查"开盘后交易所上仍有本盘挂单" */
async function drive(engine: Engine, ex: Exchange, clock: VirtualClock, untilMs: number, tickMs: number, rounds = 4, onTick?: (now: number) => void) {
  const violations: string[] = [];
  while (clock.now() < untilMs) {
    await engine.tick();
    const now = clock.now();
    onTick?.(now);
    for (let k = 0; k < rounds; k++) {
      const T = START + k * LEN;
      if (now >= T && now < T + LEN && ex.openOn(900_000 + k) > 0) violations.push(`第 ${k} 盘开盘后 ${now - T}ms 交易所仍有挂单`);
    }
    await clock.sleep(tickMs);
  }
  return violations;
}

describe("【回归】引擎：订单状态与开盘前撤净", () => {
  it("撤单被谎报成功、交易所仍显示在簿上 → 恢复追踪并重新撤单（不依赖兜底清理）", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const ex = new Exchange(clock, { sweep: false, lieOnFirstCancel: true });
    // 开盘前 60 秒才开始挂单 → 订单签名过期时间晚于开盘，只能靠撤单
    const { cfg, engine } = makeEngine({ timing: { requireExpiryBeforeOpen: false, quoteStartSec: 60 } }, ex, clock, synth);
    const violations = await drive(engine, ex, clock, START + LEN, cfg.timing.tickMs, 2);
    expect(ex.placeCalls.length).toBeGreaterThan(0);
    expect(ex.placeCalls.some((p) => p.order.expiresAt > p.round.startsAt)).toBe(true);
    expect(violations).toEqual([]);
  }, 60_000);

  it("下单结果不确定、订单 70 秒后才出现在簿上 → 一直追踪到签名过期，出现后照样撤掉", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const ex = new Exchange(clock, { sweep: false, ambiguousDelayMs: 70_000 });
    const { cfg, engine } = makeEngine({ timing: { requireExpiryBeforeOpen: false, quoteStartSec: 100 } }, ex, clock, synth);
    const violations = await drive(engine, ex, clock, START + LEN, cfg.timing.tickMs, 2);
    const first = ex.placeCalls[0]!;
    expect(first.order.expiresAt).toBeGreaterThan(START); // 这笔单的签名有效期跨过开盘
    expect(violations).toEqual([]);
  }, 60_000);

  it("挂单期间市场被暂停（PAUSED）→ 立即撤掉全部挂单，而不是等到开盘前", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const pauseAt = START - 300_000;
    const pause = (m: MarketInfo): MarketInfo => (m.id === 900_000 && clock.now() >= pauseAt ? { ...m, status: "PAUSED" } : m);
    const data: MarketDataApi = {
      getActiveRounds: async (s) => (await synth.getActiveRounds()).map((r) => ({ ...r, market: pause({ ...r.market }) })),
      getMarket: async (id) => pause(await synth.getMarket(id)),
      getBook: (m) => synth.getBook(m),
      getTrades: (m, a) => synth.getTrades(m, a),
    };
    const ex = new Exchange(clock, { sweep: true });
    const { cfg, engine } = makeEngine({}, ex, clock, data);
    let openBeforePause = 0;
    let openAfter = -1;
    await drive(engine, ex, clock, pauseAt + 20_000, cfg.timing.tickMs, 1, (now) => {
      if (now < pauseAt) openBeforePause = Math.max(openBeforePause, ex.openOn(900_000));
      else if (now >= pauseAt + 15_000 && openAfter < 0) openAfter = ex.openOn(900_000);
    });
    expect(openBeforePause).toBeGreaterThan(0);
    expect(openAfter).toBe(0);
  }, 60_000);
});

describe("【回归】引擎：资金、记录与退出", () => {
  it("余额刷新失败时不推进快照时间：快照之后的成交仍计入资金占用", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const ex = new Exchange(clock, { sweep: true });
    let fail = false;
    const { cfg, engine } = makeEngine({ timing: { cancelSettleMs: 0 } }, ex, clock, synth, {
      live: {
        usdtBalance: async () => {
          if (fail) throw new Error("rpc down");
          return 10_000;
        },
        initialBalance: 10_000,
      },
    });
    // 第一笔买涨 49¢ 在同步时全部成交
    let filled = false;
    while (!filled && clock.now() < START) {
      await engine.tick();
      const first = [...ex.orders.values()].find((x) => x.o.side === "UP" && x.o.priceTicks === 49);
      if (first && !ex.fillOnSync.has(first.o.localId)) ex.fillOnSync.set(first.o.localId, first.o.shares);
      filled = engine.snapshot().some((s) => s.up > 0);
      await clock.sleep(cfg.timing.tickMs);
    }
    expect(filled).toBe(true);
    const priv = engine as unknown as { fundsAvailable(n: number): number; balance: { at: number; value: number } | null };
    const before = priv.fundsAvailable(clock.now());
    const snapAt = priv.balance!.at;
    fail = true;
    clock.t += 25_000;
    priv.fundsAvailable(clock.now()); // 触发后台刷新（失败）
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    // 快照时间不变（旧版本把它推进到"现在"，导致此前的成交不再计入占用、可用资金被高估）
    expect(priv.balance!.at).toBe(snapAt);
    expect(priv.fundsAvailable(clock.now())).toBeLessThanOrEqual(before + 1e-9);
  }, 60_000);

  it("结算记录写入失败：亏损照样计入风控，并禁止新增风险", async () => {
    class BrokenJournal extends Journal {
      override round(_rec: RoundRecord): void {
        throw new Error("disk full");
      }
    }
    const cfg = ConfigSchema.parse({});
    const clock = new VirtualClock(START - 45 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 7), clock);
    const dir = mkdtempSync(join(tmpdir(), "regj-"));
    const risk = new RiskManager(cfg.risk, join(dir, "STOP"), { tz: "Asia/Shanghai" });
    const engine = new Engine({
      cfg,
      mode: "sim",
      data: synth,
      broker: new PaperBroker(cfg.paper, clock),
      clock,
      log: silentLog(),
      journal: new BrokenJournal(dir, "Asia/Shanghai", clock),
      risk,
      history: [],
    });
    while (clock.now() < START + 2 * LEN && risk.settled === 0) {
      await engine.tick();
      await clock.sleep(cfg.timing.tickMs);
    }
    expect(risk.settled).toBeGreaterThanOrEqual(1);
    expect(risk.newRiskBlockedReason(clock.now())).toMatch(/写入失败/);
  }, 60_000);

  it("退出时不留下 60 秒的等待计时器（不拖住进程退出）", async () => {
    const clock = new VirtualClock(START - 45 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 3), clock);
    const ex = new Exchange(clock, { sweep: true });
    const { engine } = makeEngine({}, ex, clock, synth);
    const timers = () => process.getActiveResourcesInfo().filter((x) => x === "Timeout").length;
    const before = timers();
    engine.requestStop("测试");
    await engine.run();
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it("重启时恢复已开盘轮次的仓位：持有到结算并记录盈亏（不被丢掉）", async () => {
    const cfg = ConfigSchema.parse({});
    const clock = new VirtualClock(START + 60_000); // 第 0 盘已开盘 1 分钟
    const synth = new SyntheticMarket(defaultSynthOptions(START, 5), clock);
    const r0 = (await synth.getActiveRounds()).find((r) => r.market.id === 900_000)!;
    const dir = mkdtempSync(join(tmpdir(), "regr-"));
    const engine = new Engine({
      cfg,
      mode: "sim",
      data: synth,
      broker: new PaperBroker(cfg.paper, clock),
      clock,
      log: silentLog(),
      journal: new Journal(dir, "Asia/Shanghai", clock),
      risk: new RiskManager(cfg.risk, join(dir, "STOP"), { tz: "Asia/Shanghai" }),
      history: [],
      restored: [{ round: r0, positions: { UP: { shares: 10, avgPrice: 0.48 } } }],
      // 旧版本的同类参数（只对未开盘的盘生效）
      initialPositions: new Map([[900_000, { UP: { shares: 10, avgPrice: 0.48 } }]]),
    } as EngineOptions);
    while (clock.now() < START + LEN + 120_000) {
      await engine.tick();
      await clock.sleep(cfg.timing.tickMs);
    }
    const recs = Journal.readRounds(dir).filter((x) => x.marketId === 900_000);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.fills.UP.shares).toBeCloseTo(10);
    expect(recs[0]!.fills.UP.cost).toBeCloseTo(4.8);
    expect(recs[0]!.pnl).not.toBeNull();
  }, 60_000);
});

describe("【回归】引擎：第二批审计问题", () => {
  it("主循环卡在慢请求里时，后台撤单循环照样按时撤单", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    let hang: Promise<void> | null = null;
    let release: () => void = () => {};
    const data: MarketDataApi = {
      getActiveRounds: () => synth.getActiveRounds(),
      getMarket: (id) => synth.getMarket(id),
      getTrades: (m, a) => synth.getTrades(m, a),
      async getBook(m) {
        if (hang) await hang;
        return synth.getBook(m);
      },
    };
    const ex = new Exchange(clock, { sweep: true });
    const { cfg, engine } = makeEngine({ timing: { requireExpiryBeforeOpen: false, quoteStartSec: 100 } }, ex, clock, data);
    while (clock.now() < START - 30_000) {
      await engine.tick();
      await clock.sleep(cfg.timing.tickMs);
    }
    expect(ex.openOn(900_000)).toBeGreaterThan(0);
    hang = new Promise<void>((r) => (release = r));
    const stuck = engine.tick(); // 卡在拉盘口
    await new Promise((r) => setTimeout(r, 20));
    clock.t = START - 5_000; // 已过开盘前 10 秒的撤单时点
    const stop = engine.startBackgroundClosing(10);
    await new Promise((r) => setTimeout(r, 200));
    const openWhileStuck = ex.openOn(900_000);
    release();
    await stuck;
    await stop();
    expect(openWhileStuck).toBe(0);
  }, 60_000);

  it("市场 maker 费率不为 0（策略前提不成立）时不挂单", async () => {
    const clock = new VirtualClock(START - 15 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const fee = (m: MarketInfo): MarketInfo => ({ ...m, makerFeeBps: 50 });
    const data: MarketDataApi = {
      getActiveRounds: async () => (await synth.getActiveRounds()).map((r) => ({ ...r, market: fee(r.market) })),
      getMarket: async (id) => fee(await synth.getMarket(id)),
      getBook: (m) => synth.getBook(m),
      getTrades: (m, a) => synth.getTrades(m, a),
    };
    const ex = new Exchange(clock, { sweep: true });
    const { cfg, engine } = makeEngine({}, ex, clock, data);
    await drive(engine, ex, clock, START, cfg.timing.tickMs, 1);
    expect(ex.placeCalls).toHaveLength(0);
  }, 60_000);

  it("平台把开盘时间提前：按新时间撤单，新开盘时刻交易所已无挂单", async () => {
    const clock = new VirtualClock(START - 15 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const newT = START - 60_000; // 提前 1 分钟
    const changeAt = newT - 120_000;
    const shift = (r: RoundInfo): RoundInfo =>
      r.market.id === 900_000 && clock.now() >= changeAt ? { ...r, startsAt: newT, endsAt: newT + LEN } : r;
    const data: MarketDataApi = {
      getActiveRounds: async () => (await synth.getActiveRounds()).map(shift),
      getMarket: (id) => synth.getMarket(id),
      getBook: (m) => synth.getBook(m),
      getTrades: (m, a) => synth.getTrades(m, a),
    };
    const ex = new Exchange(clock, { sweep: true });
    const { cfg, engine } = makeEngine({ timing: { requireExpiryBeforeOpen: false } }, ex, clock, data);
    let openAtNewT = -1;
    let openBefore = 0;
    await drive(engine, ex, clock, newT + 5_000, cfg.timing.tickMs, 1, (now) => {
      if (now < changeAt) openBefore = Math.max(openBefore, ex.openOn(900_000));
      if (now >= newT && openAtNewT < 0) openAtNewT = ex.openOn(900_000);
    });
    expect(openBefore).toBeGreaterThan(0);
    expect(openAtNewT).toBe(0);
  }, 60_000);

  it("撤单后宽限期最后几秒才结算的成交也会被记下（宽限期结束后再复查一次）", async () => {
    const clock = new VirtualClock(START - 10 * 60_000);
    const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
    const ex = new Exchange(clock, { sweep: true });
    const { cfg, engine, dir } = makeEngine({}, ex, clock, synth);
    const cancelAt = START - cfg.timing.cancelLeadSec * 1000;
    let scheduled = false;
    await drive(engine, ex, clock, START + LEN + 120_000, cfg.timing.tickMs, 1, (now) => {
      if (!scheduled && now >= cancelAt + 2000) {
        const victim = [...ex.orders.values()].find((e) => e.marketId === 900_000 && (e.status === "CANCELLED" || e.status === "EXPIRED") && e.filled === 0);
        if (victim) {
          ex.lateFill.set(victim.o.localId, { at: cancelAt + 57_000, shares: victim.o.shares });
          scheduled = true;
        }
      }
    });
    expect(scheduled).toBe(true);
    const rec = Journal.readRounds(dir).find((r) => r.marketId === 900_000);
    expect(rec).toBeDefined();
    expect(rec!.fills.UP.shares + rec!.fills.DOWN.shares).toBeGreaterThan(0);
  }, 60_000);
});
