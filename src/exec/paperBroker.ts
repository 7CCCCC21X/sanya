/**
 * 纸面经纪商：不签名、不下单，用真实行情模拟我方挂单的成交。
 *
 * 成交模型（我方挂单并不真实存在于订单簿中，所以是"反事实"估算）：
 * 1) 成交记录（/v1/orders/matches）：一笔撮合里被吃掉的 maker 若位于我方挂单的同侧，
 *    - 价格比我方差（吃穿了我方价位）→ 这部分量本应先成交我方；
 *    - 价格与我方相同 → 先消耗排在我方之前的队列（下单时该价位已有的挂单量），超出部分成交我方；
 *    - 价格比我方好 → 不影响我方。
 * 2) 订单簿穿价：对手方最优价已经穿过我方价位（例如有人挂出低于我方买价的卖单）→ 本应与我方成交。
 *    只在不使用成交记录时启用（useTrades=false）：两者同时启用会把同一笔流动性计两次。
 * 3) 撤单/下单有可配置的延迟；订单到过期时间自动失效。
 * 4) post-only：下单时、以及订单真正生效（下单延迟之后）时盘口若已穿过我方价位 → 拒单（与真实交易所一致）。
 * 5) 盘口只接受比已有快照更新的数据（乱序返回的旧盘口不会覆盖新盘口）；没有挂单的市场也保留最近盘口，
 *    保证新挂单的排队位置按真实盘口计算（而不是默认排在最前面）。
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
  /** 已过下单延迟、通过了生效时的 post-only 检查 */
  activated: boolean;
}

const EPS = 1e-9;
/** 成交记录时间超前本机时钟的容忍度（小的时钟偏差照常入账） */
const FUTURE_TOLERANCE_MS = 2000;

export class PaperBroker implements Broker {
  readonly mode = "paper" as const;
  private readonly orders = new Map<string, SimOrder>();
  private readonly books = new Map<number, YesBook>();
  /** 市场 → 最近一次喂入行情的时间（用于清理长期不活跃市场的缓存） */
  private readonly lastFeedAt = new Map<number, number>();
  private readonly seenTrades = new Map<number, Set<string>>();
  private readonly crossConsumed = new Map<string, number>();
  private seq = 0;
  private lastPrune = 0;

  constructor(
    private readonly opts: PaperOptions,
    private readonly clock: Clock,
  ) {}

  async place({ order, round, onSigned, shouldAbort }: PlaceRequest): Promise<PlaceResult> {
    const pre = shouldAbort?.();
    if (pre) return { ok: false, error: "aborted", message: pre, retryable: false };
    const N = ticksPerUnit(round.market.decimalPrecision);
    const book = this.books.get(round.market.id);
    const ask = bestAsk(book, order.side, N);
    if (ask !== null && order.priceTicks >= ask) {
      return { ok: false, error: "rejectedPostOnly", message: "价格会立即成交，post-only 拒绝", retryable: false };
    }
    if (order.expiresAt <= this.clock.now()) {
      return { ok: false, error: "create_order_expiry_too_soon", message: "过期时间已过", retryable: false };
    }
    const seq = ++this.seq;
    const hash = `0xpaper${seq.toString(16).padStart(8, "0")}`;
    try {
      onSigned?.(hash);
    } catch (e) {
      return { ok: false, error: "ledger_write_failed", message: (e as Error).message, retryable: false };
    }
    const { yesSide, yesTicks } = yesCoord(order.side, order.priceTicks, N);
    const queueAhead = this.opts.queue === "back" ? yesLevelSize(book, yesSide, yesTicks) : 0;
    const now = this.clock.now();
    const id = `paper-${seq}`;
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
      activated: this.opts.placeLatencyMs <= 0,
    });
    return { ok: true, orderId: id, hash };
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
    // 仍有订单、或最近 10 分钟喂过行情的市场保留缓存（盘口用于新挂单的排队位置与 post-only 检查）
    const live = new Set([...this.orders.values()].map((o) => o.marketId));
    for (const [m, at] of this.lastFeedAt) if (now - at <= 10 * 60_000) live.add(m);
    for (const m of [...this.lastFeedAt.keys()]) if (!live.has(m)) this.lastFeedAt.delete(m);
    for (const m of [...this.seenTrades.keys()]) if (!live.has(m)) this.seenTrades.delete(m);
    for (const m of [...this.books.keys()]) if (!live.has(m)) this.books.delete(m);
    for (const k of [...this.crossConsumed.keys()]) if (!live.has(Number(k.split(":")[0]))) this.crossConsumed.delete(k);
  }

  feed(market: MarketInfo, book: YesBook | null, trades: Trade[]): void {
    const now = this.clock.now();
    this.prune(now);
    this.lastFeedAt.set(market.id, now);
    if (book) {
      // 只接受更新的盘口
      const cur = this.books.get(market.id);
      if (!cur || book.fetchedAt >= cur.fetchedAt) this.books.set(market.id, book);
    }
    const current = this.books.get(market.id) ?? null;
    const N = ticksPerUnit(market.decimalPrecision);
    // 下单延迟结束、订单真正生效：此时盘口若已穿过我方价位，post-only 会被交易所拒绝
    for (const o of this.orders.values()) {
      if (o.marketId !== market.id || o.activated || o.status !== "OPEN" || now < o.activeFrom) continue;
      const ask = bestAsk(current, o.side, N);
      if (ask !== null && o.priceTicks >= ask) {
        o.status = "REJECTED";
        o.activeUntil = o.activeFrom;
        continue;
      }
      o.activated = true;
      if (this.opts.queue === "back") o.queueAhead = Math.max(o.queueAhead, yesLevelSize(current, o.yesSide, o.yesTicks));
    }
    const mine = [...this.orders.values()].filter((o) => o.marketId === market.id && o.filled < o.shares - EPS && o.status !== "REJECTED");
    if (mine.length === 0) return;

    if (this.opts.useTrades && trades.length > 0) {
      let seen = this.seenTrades.get(market.id);
      if (!seen) {
        seen = new Set();
        this.seenTrades.set(market.id, seen);
      }
      for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
        if (seen.has(t.id)) continue;
        if (t.ts > now + FUTURE_TOLERANCE_MS) continue; // 时间明显在"现在"之后（时钟偏差）：暂不入账，下次再处理
        seen.add(t.id);
        for (const yesSide of ["BID", "ASK"] as const) {
          const makers = t.makers.filter((m) => m.yesSide === yesSide);
          if (makers.length === 0) continue;
          const V = makers.reduce((a, m) => a + m.shares, 0);
          const ours = mine
            .filter(
              (o) =>
                o.yesSide === yesSide &&
                o.status !== "REJECTED" &&
                o.activeFrom < t.ts &&
                t.ts < o.activeUntil &&
                t.ts < o.expiresAt &&
                o.filled < o.shares - EPS,
            )
            .sort((a, b) => (yesSide === "BID" ? b.yesTicks - a.yesTicks : a.yesTicks - b.yesTicks));
          // 反事实撮合：taker 的量按价格优先依次到达各价位；同一价位上，按我方各模拟单前面的真实排队量
          // （queueAhead，从小到大）把真实队列与我方单交错排列，前面的真实队列先成交，同价多笔模拟单共享同一笔量。
          let allocated = 0;
          const levels = [...new Set(ours.map((o) => o.yesTicks))]; // ours 已按价格优先排序
          for (const lvl of levels) {
            const better = makers
              .filter((m) => (yesSide === "BID" ? m.yesTicks > lvl : m.yesTicks < lvl))
              .reduce((a, m) => a + m.shares, 0);
            // 到达本价位的量：总量 − 更优价位的真实成交 − 我方更优价位模拟单已吃掉的量
            let left = Math.max(0, V - better - allocated);
            let realConsumed = 0; // 本笔成交中，本价位队首被吃掉的真实挂单量
            const atLevel = ours.filter((o) => o.yesTicks === lvl).sort((a, b) => a.queueAhead - b.queueAhead);
            for (const o of atLevel) {
              const realAhead = Math.max(0, o.queueAhead - realConsumed);
              const eat = Math.min(realAhead, left);
              realConsumed += eat;
              left -= eat;
              o.queueAhead -= Math.min(o.queueAhead, realConsumed);
              if (realAhead - eat > EPS || left <= EPS) continue; // 前面还有真实排队，或量已用完
              const fill = Math.min(o.shares - o.filled, left);
              if (fill > EPS) {
                this.applyFill(o, fill);
                allocated += fill;
                left -= fill;
              }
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

    // 不用成交记录时才用盘口推断：穿价成交、前方队列随盘口缩小。
    // （与成交记录同时使用会重复计算：盘口变化本身就是那些成交造成的，晚到的成交记录会再扣一次队列）
    if (!this.opts.useTrades && book && book === current) {
      if (this.opts.useBookCross) this.applyBookCross(market.id, book, mine, now);
      for (const o of mine) {
        if (!o.activated || book.fetchedAt < o.activeFrom) continue;
        const lvl = yesLevelSize(book, o.yesSide, o.yesTicks);
        if (lvl < o.queueAhead) o.queueAhead = lvl;
      }
    }
  }

  private applyBookCross(marketId: number, book: YesBook, mine: SimOrder[], now: number): void {
    // 已用过的穿价量按价位累计，不因该价位在某次快照里短暂消失而清零（否则同一流动性会被重复计算）。
    // 只用订单生效之后抓取的盘口（早于生效的旧快照不能让我方成交）。
    const active = mine.filter(
      (o) => o.activated && o.activeFrom <= now && book.fetchedAt >= o.activeFrom && book.fetchedAt < o.activeUntil && now < o.expiresAt,
    );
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
    // 保守：同价位排在我方之前的量先成交
    const ahead = Math.min(o.queueAhead, avail);
    o.queueAhead -= ahead;
    const take = Math.min(o.shares - o.filled, avail - ahead);
    this.crossConsumed.set(key, consumed + ahead + Math.max(0, take));
    if (take > EPS) this.applyFill(o, take);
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
      if (now < o.activeUntil && now < o.expiresAt && o.status !== "EXPIRED" && o.status !== "REJECTED") n++;
    }
    return n;
  }

  async close(): Promise<void> {}
}
