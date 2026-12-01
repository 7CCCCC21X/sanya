/**
 * 实盘路径的引擎测试（假交易所，不联网）：
 * - 下单结果不确定 → 不重复下单、按哈希追踪，开盘前兜底清理交易所挂单；
 * - 撤单未确认 → 不补新单；
 * - 慢请求后用最新时间检查下单截止时间。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { BotOrder, MarketInfo, OrderStatus, RoundInfo, YesBook } from "../src/core/types.js";
import type { MarketDataApi } from "../src/data/marketData.js";
import { Engine } from "../src/engine/engine.js";
import type { Broker, CancelResult, OrderUpdate, PlaceRequest, PlaceResult, SweepResult } from "../src/exec/broker.js";
import { RiskManager } from "../src/risk/risk.js";
import { defaultSynthOptions, SyntheticMarket } from "../src/sim/synthetic.js";
import { Journal } from "../src/store/journal.js";
import { VirtualClock } from "../src/util/time.js";
import { silentLog } from "./helpers.js";

interface ExOrder {
  o: BotOrder;
  marketId: number;
  status: OrderStatus;
  filled: number;
  id: string;
  hash: string;
}

class FakeExchange implements Broker {
  readonly mode = "live" as const;
  readonly orders = new Map<string, ExOrder>();
  readonly placeCalls: { at: number; order: BotOrder; round: RoundInfo }[] = [];
  ambiguousNext = 0;
  failCancels = false;
  resolveAmbiguous = true;
  /** localId → 同步时报告的成交份数 */
  readonly fillOnSync = new Map<string, number>();
  private seq = 0;
  constructor(private readonly clock: VirtualClock) {}

  private byLocal(localId: string) {
    return [...this.orders.values()].find((x) => x.o.localId === localId);
  }

  async place({ order, round }: PlaceRequest): Promise<PlaceResult> {
    const id = String(++this.seq);
    const hash = "0x" + id.padStart(64, "0");
    this.orders.set(hash, { o: order, marketId: round.market.id, status: "OPEN", filled: 0, id, hash });
    this.placeCalls.push({ at: this.clock.now(), order: { ...order }, round });
    if (this.ambiguousNext > 0) {
      this.ambiguousNext--;
      return { ok: false, error: "network_error", message: "timeout", retryable: false, hash, ambiguous: true };
    }
    return { ok: true, orderId: id, hash };
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    for (const o of orders) {
      if (this.failCancels) {
        res.failed.push(o.localId);
        continue;
      }
      const e = this.byLocal(o.localId);
      if (e && e.status === "OPEN") {
        e.status = "CANCELLED";
        res.removed.push(o.localId);
      } else res.noop.push(o.localId);
    }
    return res;
  }

  async sync(orders: BotOrder[]): Promise<OrderUpdate[]> {
    const out: OrderUpdate[] = [];
    for (const o of orders) {
      const e = this.byLocal(o.localId);
      if (!e) continue;
      if (!o.orderId && !this.resolveAmbiguous) continue; // 按哈希查不到（模拟查询失败）
      const fill = this.fillOnSync.get(o.localId);
      if (fill !== undefined && e.status === "OPEN") {
        e.filled = Math.max(e.filled, Math.min(fill, e.o.shares));
        if (e.filled >= e.o.shares) e.status = "FILLED";
      }
      out.push({ localId: o.localId, filledShares: e.filled, status: e.status, orderId: e.id });
    }
    return out;
  }

  async sweep(marketId: number): Promise<SweepResult> {
    const removedOrderIds: string[] = [];
    const removedHashes: string[] = [];
    for (const e of this.orders.values()) {
      if (e.marketId === marketId && e.status === "OPEN") {
        e.status = "CANCELLED";
        removedOrderIds.push(e.id);
        removedHashes.push(e.hash);
      }
    }
    return { complete: true, removedOrderIds, removedHashes, remainingOwned: 0, foreign: 0 };
  }

  openOn(marketId: number): number {
    return [...this.orders.values()].filter((e) => e.marketId === marketId && e.status === "OPEN").length;
  }

  async close(): Promise<void> {}
}

const START = Date.parse("2026-11-30T01:00:00Z");
const LEN = 300_000;

async function runLive(
  cfgOver: Record<string, unknown>,
  setup: (ex: FakeExchange, clock: VirtualClock) => void,
  untilMs: number,
  wrapData?: (d: MarketDataApi, clock: VirtualClock) => MarketDataApi,
  onTick?: (ex: FakeExchange, now: number) => void,
) {
  const cfg = ConfigSchema.parse(cfgOver);
  const clock = new VirtualClock(START - 45 * 60_000);
  const synth = new SyntheticMarket(defaultSynthOptions(START, 9), clock);
  const data = wrapData ? wrapData(synth, clock) : synth;
  const ex = new FakeExchange(clock);
  setup(ex, clock);
  const dir = mkdtempSync(join(tmpdir(), "live-"));
  const engine = new Engine({
    cfg,
    mode: "live",
    data,
    broker: ex,
    clock,
    log: silentLog(),
    journal: new Journal(dir, "Asia/Shanghai", clock),
    risk: new RiskManager(cfg.risk, join(dir, "STOP")),
    live: { usdtBalance: async () => 10_000, initialBalance: 10_000 },
    history: [],
  });
  const violations: string[] = [];
  while (clock.now() < untilMs) {
    await engine.tick();
    const now = clock.now();
    onTick?.(ex, now);
    for (let k = 0; k < 6; k++) {
      const T = START + k * LEN;
      if (now >= T && now < T + LEN && ex.openOn(900_000 + k) > 0) violations.push(`第 ${k} 盘开盘后交易所仍有挂单`);
    }
    await clock.sleep(cfg.timing.tickMs);
  }
  return { cfg, ex, violations };
}

describe("引擎实盘路径（假交易所）", () => {
  it("下单结果不确定：不重复下同一档；查不到也会在开盘前被兜底清理", async () => {
    const { ex, violations } = await runLive(
      {},
      (e) => {
        e.ambiguousNext = 1;
        e.resolveAmbiguous = false;
      },
      START + 2 * LEN,
    );
    expect(violations).toEqual([]);
    const r0 = ex.placeCalls.filter((p) => p.round.market.id === 900_000);
    expect(r0.length).toBeGreaterThan(0);
    // 每个（方向, 价位）下单总份数不超过该档梯子份数 → 没有因为"不确定"而重复下单
    const per = new Map<string, number>();
    for (const p of r0) per.set(`${p.order.side}${p.order.priceTicks}`, (per.get(`${p.order.side}${p.order.priceTicks}`) ?? 0) + p.order.shares);
    expect(per.get("UP49") ?? per.get("DOWN49")).toBeLessThanOrEqual(10);
    for (const v of per.values()) expect(v).toBeLessThanOrEqual(10);
    expect(ex.openOn(900_000)).toBe(0);
  }, 60_000);

  it("撤单失败时，被撤一侧本轮不补新单（不会因假设撤单成功而超挂）", async () => {
    const fillFirstUp = (e: FakeExchange) => {
      // 第一笔买涨 49¢ 在同步时全部成交
      const first = [...e.orders.values()].find((x) => x.o.side === "UP" && x.o.priceTicks === 49 && x.marketId === 900_000);
      if (first && !e.fillOnSync.has(first.o.localId)) e.fillOnSync.set(first.o.localId, first.o.shares);
    };
    const cfgOver = { pairing: { chase: { hysteresisTicks: 0 } } };
    // 对照组：撤单正常 → 会出现提价配对单
    const ok = await runLive(cfgOver, () => {}, START + LEN, undefined, (e) => fillFirstUp(e));
    expect(ok.ex.placeCalls.some((p) => p.order.purpose === "chase")).toBe(true);
    // 撤单一直失败 → 不应补提价配对单
    const bad = await runLive(cfgOver, (e) => (e.failCancels = true), START + LEN, undefined, (e) => fillFirstUp(e));
    expect(bad.ex.placeCalls.some((p) => p.order.purpose === "chase")).toBe(false);
    expect(bad.violations).toEqual([]); // 撤单失败时开盘前的兜底清理仍然生效
  }, 60_000);

  it("慢请求之后用最新时间判断：截止时间之后不发新单", async () => {
    const slow = (d: MarketDataApi, clock: VirtualClock): MarketDataApi => ({
      getActiveRounds: (s) => d.getActiveRounds(s),
      getMarket: (id) => d.getMarket(id),
      getTrades: (m, a) => d.getTrades(m, a),
      async getBook(m: MarketInfo): Promise<YesBook> {
        const b = await d.getBook(m);
        const T = START + (m.id - 900_000) * LEN;
        const now = clock.now();
        if (now >= T - 25_000 && now < T - 20_000) clock.t += 15_000; // 这次请求"花了" 15 秒
        return { ...b, fetchedAt: clock.now() };
      },
    });
    // 开盘前 25 秒才开始挂单：第一次挂单前的盘口请求恰好"很慢"
    const cfgOver = { timing: { requireExpiryBeforeOpen: false, quoteStartSec: 25 } };
    // 对照组：请求不慢时，T-25s ~ T-20s 之间会下单
    const control = await runLive(cfgOver, () => {}, START + 2 * LEN);
    expect(control.ex.placeCalls.length).toBeGreaterThan(0);
    const { ex, cfg, violations } = await runLive(cfgOver, () => {}, START + 2 * LEN, slow);
    expect(violations).toEqual([]);
    for (const p of ex.placeCalls) {
      const T = p.round.startsAt;
      expect(p.at).toBeLessThan(T - cfg.timing.noNewOrdersWithinSec * 1000);
    }
  }, 60_000);
});
