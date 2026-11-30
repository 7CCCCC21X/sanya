/**
 * 纸面经纪商：不签名、不下单，用真实行情模拟我方挂单的成交。
 *
 * 成交模型（我方挂单并不真实存在于订单簿中，所以是"反事实"估算）：
 * 1) 成交记录（/v1/orders/matches）：一笔撮合里被吃掉的 maker 若位于我方挂单的同侧，
 *    - 价格比我方差（吃穿了我方价位）→ 这部分量本应先成交我方；
 *    - 价格与我方相同 → 先消耗排在我方之前的队列（下单时该价位已有的挂单量），超出部分成交我方；
 *    - 价格比我方好 → 不影响我方。
 * 2) 订单簿穿价：对手方最优价已经穿过我方价位（例如有人挂出低于我方买价的卖单）→ 本应与我方成交。
 * 3) 撤单/下单有可配置的延迟；订单到过期时间自动失效。
 *
 * 这是近似模型：真实情况下我方挂单本身会改变他人的行为。结果仅用于验证程序逻辑和粗略评估。
 */
import { bestAsk, ticksPerUnit, yesCoord, yesLevelSize } from "../core/book.js";
import type { BotOrder, MarketInfo, OrderStatus, Side, Trade, YesBook } from "../core/types.js";
import { isFinalStatus } from "../core/types.js";
import type { Clock } from "../util/time.js";
import type { Broker, CancelResult, OrderUpdate, PlaceRequest, PlaceResult } from "./broker.js";

export interface PaperOptions {
  queue: "back" | "front";
  useBookCross: boolean;
  useTrades: boolean;
  cancelLatencyMs: number;
  placeLatencyMs: number;
}

interface SimOrder {
  localId: string;
  marketId: number;
  side: Side;
  priceTicks: number;
  shares: number;
  filled: number;
  status: OrderStatus;
  activeFrom: number;
  activeUntil: number;
  expiresAt: number;
  queueAhead: number;
  yesSide: "BID" | "ASK";
  yesTicks: number;
}

const EPS = 1e-9;

export class PaperBroker implements Broker {
  readonly mode = "paper" as const;
  private readonly orders = new Map<string, SimOrder>();
  private readonly books = new Map<number, YesBook>();
  private readonly seenTrades = new Map<number, Set<string>>();
  private readonly crossConsumed = new Map<string, number>();
  private seq = 0;
  private lastPrune = 0;

  constructor(
    private readonly opts: PaperOptions,
    private readonly clock: Clock,
  ) {}

  async place({ order, round }: PlaceRequest): Promise<PlaceResult> {
    const N = ticksPerUnit(round.market.decimalPrecision);
    const book = this.books.get(round.market.id);
    const ask = bestAsk(book, order.side, N);
    if (ask !== null && order.priceTicks >= ask) {
      return { ok: false, error: "rejectedPostOnly", message: "价格会立即成交，post-only 拒绝", retryable: false };
    }
    if (order.expiresAt <= this.clock.now()) {
      return { ok: false, error: "create_order_expiry_too_soon", message: "过期时间已过", retryable: false };
    }
    const { yesSide, yesTicks } = yesCoord(order.side, order.priceTicks, N);
    const queueAhead = this.opts.queue === "back" ? yesLevelSize(book, yesSide, yesTicks) : 0;
    const now = this.clock.now();
    const id = `paper-${++this.seq}`;
    this.orders.set(order.localId, {
      localId: order.localId,
      marketId: round.market.id,
      side: order.side,
      priceTicks: order.priceTicks,
      shares: order.shares,
      filled: 0,
      status: "OPEN",
      activeFrom: now + this.opts.placeLatencyMs,
      activeUntil: Number.POSITIVE_INFINITY,
      expiresAt: order.expiresAt,
      queueAhead,
      yesSide,
      yesTicks,
    });
    return { ok: true, orderId: id, hash: `0xpaper${this.seq.toString(16).padStart(8, "0")}` };
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    const now = this.clock.now();
    for (const o of orders) {
      const sim = this.orders.get(o.localId);
      if (!sim || isFinalStatus(sim.status)) {
        res.noop.push(o.localId);
        continue;
      }
      sim.activeUntil = Math.min(sim.activeUntil, now + this.opts.cancelLatencyMs);
      sim.status = "CANCELLED";
      res.removed.push(o.localId);
    }
    return res;
  }

  async sync(orders: BotOrder[]): Promise<OrderUpdate[]> {
    const out: OrderUpdate[] = [];
    const now = this.clock.now();
    for (const o of orders) {
      const sim = this.orders.get(o.localId);
      if (!sim) continue;
      if (sim.status === "OPEN" && now >= sim.expiresAt) {
        sim.status = "EXPIRED";
        sim.activeUntil = Math.min(sim.activeUntil, sim.expiresAt);
      }
      out.push({ localId: o.localId, filledShares: sim.filled, status: sim.status });
    }
    return out;
  }

  /** 清理早已结束的模拟订单及其市场的缓存，避免长时间运行后越来越慢。 */
  private prune(now: number): void {
    if (now - this.lastPrune < 60_000) return;
    this.lastPrune = now;
    for (const [id, o] of this.orders) {
      const done = o.filled >= o.shares - EPS || o.status !== "OPEN";
      const deadline = Math.min(o.activeUntil, o.expiresAt);
      if (done && now - deadline > 10 * 60_000) this.orders.delete(id);
    }
    const live = new Set([...this.orders.values()].map((o) => o.marketId));
    for (const m of [...this.seenTrades.keys()]) if (!live.has(m)) this.seenTrades.delete(m);
    for (const m of [...this.books.keys()]) if (!live.has(m)) this.books.delete(m);
    for (const k of [...this.crossConsumed.keys()]) if (!live.has(Number(k.split(":")[0]))) this.crossConsumed.delete(k);
  }

  feed(market: MarketInfo, book: YesBook | null, trades: Trade[]): void {
    const now = this.clock.now();
    this.prune(now);
    if (book) this.books.set(market.id, book);
    const mine = [...this.orders.values()].filter((o) => o.marketId === market.id && o.filled < o.shares - EPS);
    if (mine.length === 0) return;

    if (this.opts.useTrades && trades.length > 0) {
      let seen = this.seenTrades.get(market.id);
      if (!seen) {
        seen = new Set();
        this.seenTrades.set(market.id, seen);
      }
      for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        for (const yesSide of ["BID", "ASK"] as const) {
          const makers = t.makers.filter((m) => m.yesSide === yesSide);
          if (makers.length === 0) continue;
          const V = makers.reduce((a, m) => a + m.shares, 0);
          const ours = mine
            .filter(
              (o) =>
                o.yesSide === yesSide &&
                o.activeFrom < t.ts &&
                t.ts < o.activeUntil &&
                t.ts < o.expiresAt &&
                o.filled < o.shares - EPS,
            )
            .sort((a, b) => (yesSide === "BID" ? b.yesTicks - a.yesTicks : a.yesTicks - b.yesTicks));
          let allocated = 0;
          for (const o of ours) {
            const better = makers
              .filter((m) => (yesSide === "BID" ? m.yesTicks > o.yesTicks : m.yesTicks < o.yesTicks))
              .reduce((a, m) => a + m.shares, 0);
            const at = makers.filter((m) => m.yesTicks === o.yesTicks).reduce((a, m) => a + m.shares, 0);
            const sameAhead = Math.min(o.queueAhead, at);
            o.queueAhead -= sameAhead;
            const avail = V - better - allocated - sameAhead;
            if (avail > EPS) {
              const fill = Math.min(o.shares - o.filled, avail);
              this.applyFill(o, fill);
              allocated += fill;
            }
          }
        }
        if (seen.size > 5000) {
          // 防止内存无限增长：只保留最近的
          const keep = [...seen].slice(-2000);
          seen.clear();
          for (const k of keep) seen.add(k);
        }
      }
    }

    if (this.opts.useBookCross && book) {
      this.applyBookCross(market.id, book, mine, now);
    }

    // 盘口里同价位的量比我方记录的"排在前面的量"还少 → 前面的人已经撤单/成交了
    if (book) {
      for (const o of mine) {
        const lvl = yesLevelSize(book, o.yesSide, o.yesTicks);
        if (lvl < o.queueAhead) o.queueAhead = lvl;
      }
    }
  }

  private applyBookCross(marketId: number, book: YesBook, mine: SimOrder[], now: number): void {
    // 清理已经不存在的穿价档位记录
    for (const key of [...this.crossConsumed.keys()]) {
      if (!key.startsWith(`${marketId}:`)) continue;
      const [, side, ticksStr] = key.split(":");
      const levels = side === "ASK" ? book.asks : book.bids;
      if (!levels.some((l) => l.ticks === Number(ticksStr))) this.crossConsumed.delete(key);
    }
    // 与成交记录路径一致：撤单生效（activeUntil）之前、过期之前的挂单都算在簿上
    const active = mine.filter((o) => o.activeFrom <= now && now < o.activeUntil && now < o.expiresAt);
    // 我方 Yes 买单（买涨）：被 Yes 卖盘中价格 ≤ 我方的量穿过
    const bids = active.filter((o) => o.yesSide === "BID").sort((a, b) => b.yesTicks - a.yesTicks);
    for (const o of bids) {
      for (const lvl of book.asks) {
        if (lvl.ticks > o.yesTicks) break;
        this.consumeCross(marketId, "ASK", lvl.ticks, lvl.shares, o);
        if (o.filled >= o.shares - EPS) break;
      }
    }
    // 我方 Yes 卖单（= 买跌）：被 Yes 买盘中价格 ≥ 我方的量穿过
    const asks = active.filter((o) => o.yesSide === "ASK").sort((a, b) => a.yesTicks - b.yesTicks);
    for (const o of asks) {
      for (const lvl of book.bids) {
        if (lvl.ticks < o.yesTicks) break;
        this.consumeCross(marketId, "BID", lvl.ticks, lvl.shares, o);
        if (o.filled >= o.shares - EPS) break;
      }
    }
  }

  private consumeCross(marketId: number, side: "ASK" | "BID", ticks: number, size: number, o: SimOrder): void {
    const key = `${marketId}:${side}:${ticks}`;
    const consumed = Math.min(this.crossConsumed.get(key) ?? 0, size);
    const avail = size - consumed;
    if (avail <= EPS) {
      this.crossConsumed.set(key, consumed);
      return;
    }
    const take = Math.min(o.shares - o.filled, avail);
    this.crossConsumed.set(key, consumed + take);
    this.applyFill(o, take);
  }

  private applyFill(o: SimOrder, shares: number): void {
    o.filled = Math.min(o.shares, o.filled + shares);
    if (o.filled >= o.shares - EPS) {
      o.filled = o.shares;
      o.status = "FILLED";
    }
  }

  /** 诊断/测试用：某市场在 now 时刻仍在簿上（可能被成交）的模拟挂单数。 */
  openCount(marketId: number, now: number): number {
    let n = 0;
    for (const o of this.orders.values()) {
      if (o.marketId !== marketId) continue;
      if (o.filled >= o.shares - EPS) continue;
      if (now < o.activeUntil && now < o.expiresAt && o.status !== "EXPIRED") n++;
    }
    return n;
  }

  async close(): Promise<void> {}
}
