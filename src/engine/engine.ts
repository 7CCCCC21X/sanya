/**
 * 引擎：发现 BTC 5m 轮次 → 每个轮次一个状态机：
 *   WAITING（等待到开盘前 quoteStartSec）
 *   → QUOTING（开盘前双边挂单 + 成交后配平）
 *   → CLOSING（开盘前 cancelLeadSec 秒撤掉全部挂单，开盘后绝不留单）
 *   → HOLDING（持有到结算，不卖出）
 *   → DONE（记录盈亏拆解）
 */
import type { BotConfig } from "../config.js";
import { bestAsk, ticksPerUnit } from "../core/book.js";
import type { BotOrder, FillEvent, MarketInfo, RoundInfo, Side, Winner, YesBook } from "../core/types.js";
import { isFinalStatus, SIDES, sideName } from "../core/types.js";
import type { MarketDataApi } from "../data/marketData.js";
import type { Broker, CancelResult, PlaceResult } from "../exec/broker.js";
import type { RiskManager } from "../risk/risk.js";
import { flaggedLevels, levelStats, priceKey } from "../stats/levels.js";
import { computePnl, emptySideFills, estimateRebate, type SideFills } from "../stats/pnl.js";
import type { Journal, RoundRecord } from "../store/journal.js";
import { buildPlannerParams } from "../strategy/params.js";
import { plan, type PlanAction, type PlannerParams, type SideState, worstCaseLoss } from "../strategy/planner.js";
import type { Logger } from "../util/log.js";
import { type Clock, fmtHm, fmtTime } from "../util/time.js";

export type EngineMode = "paper" | "live" | "sim";
type Phase = "WAITING" | "QUOTING" | "CLOSING" | "HOLDING" | "DONE" | "SKIPPED";

export interface LiveHooks {
  usdtBalance(): Promise<number>;
  /** 启动时已查询到的余额（避免启动后第一盘因为余额尚未刷新而不下单） */
  initialBalance?: number;
  redeem?(round: RoundInfo, side: Side): Promise<void>;
}

/** 重启时恢复的已有仓位：市场 → 各方向份数与均价 */
export type InitialPositions = Map<number, Partial<Record<Side, { shares: number; avgPrice: number }>>>;

export interface EngineOptions {
  cfg: BotConfig;
  mode: EngineMode;
  data: MarketDataApi;
  broker: Broker;
  clock: Clock;
  log: Logger;
  journal: Journal;
  risk: RiskManager;
  live?: LiveHooks;
  /** 历史盘记录（档位监控用） */
  history?: RoundRecord[];
  /** 实盘重启时账户里已有的仓位（计入配平与风控） */
  initialPositions?: InitialPositions;
}

interface RoundState {
  round: RoundInfo;
  phase: Phase;
  orders: Map<string, BotOrder>;
  fills: FillEvent[];
  book: YesBook | null;
  lastBookFetch: number;
  lastTradesFetch: number;
  tradesAfter: number;
  lastMarketCheck: number;
  params: PlannerParams | null;
  placeBlockedUntil: number;
  counters: { placed: number; cancelled: number; rejected: number };
  maxCommitted: number;
  quoted: boolean;
  log: Logger;
  closingWarned: boolean;
  holdingSince: number;
  settleDeadline: number;
  doneAt: number;
  /** 实盘：最近一次直接从交易所列出并清理该市场挂单的时间 / 结果 */
  lastSweepAt: number;
  sweepClean: boolean;
}

const EPS = 1e-9;
const FINAL_GRACE_MS = 60_000;
const PURPOSE_NAME: Record<string, string> = { ladder: "梯子", pair: "配对", chase: "提价配对" };
const CANCEL_REASON: Record<string, string> = { close: "开盘前撤单", stop: "程序停止", trim: "缩量/配平", "not-wanted": "不再需要" };

export class Engine {
  private readonly rounds = new Map<string, RoundState>();
  private readonly orderIndex = new Map<string, { rs: RoundState; order: BotOrder }>();
  private lastDiscovery = Number.NEGATIVE_INFINITY;
  private lastSync = Number.NEGATIVE_INFINITY;
  private lastStatusLog = 0;
  private stopRequested = false;
  private seq = 0;
  private readonly levelMult = new Map<string, number>();
  private globalPlaceBlockedUntil = 0;
  private balance: { at: number; value: number } | null = null;
  private balanceRefreshing = false;
  private redeemQueue: Promise<void> = Promise.resolve();
  private readonly history: RoundRecord[];
  private lastGuardAt = 0;
  private sessionStopLogged = false;

  constructor(private readonly o: EngineOptions) {
    this.history = [...(o.history ?? [])];
    if (o.live?.initialBalance !== undefined) this.balance = { at: o.clock.now(), value: o.live.initialBalance };
    this.applyLevelGuard();
  }

  get cfg(): BotConfig {
    return this.o.cfg;
  }

  requestStop(reason: string): void {
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.o.log.warn(`停止：${reason} → 撤掉所有挂单后退出`);
    this.o.journal.event("stop_requested", { reason });
  }

  get isStopping(): boolean {
    return this.stopRequested;
  }

  /** 运行主循环，直到收到停止请求且没有需要撤单的盘。 */
  async run(opts: { until?: number; maxSettled?: number } = {}): Promise<void> {
    this.o.journal.event("engine_start", { mode: this.o.mode, series: this.cfg.seriesSlug });
    for (;;) {
      const now = this.o.clock.now();
      if (opts.until !== undefined && now >= opts.until) this.requestStop("到达设定运行时长");
      if (opts.maxSettled !== undefined && this.o.risk.settled >= opts.maxSettled) this.requestStop("达到设定盘数");
      try {
        await this.tick();
      } catch (err) {
        this.o.log.error("主循环异常", err);
      }
      if (this.stopRequested && this.canExit()) break;
      await this.o.clock.sleep(this.cfg.timing.tickMs);
    }
    if (this.o.mode === "live") {
      // 等待尚未完成的自动赎回（最多 60 秒）
      await Promise.race([this.redeemQueue, new Promise((r) => setTimeout(r, 60_000))]);
    }
    this.o.journal.event("engine_stop", { realized: this.o.risk.realizedPnl, settled: this.o.risk.settled });
  }

  private canExit(): boolean {
    for (const rs of this.rounds.values()) {
      if (rs.phase === "QUOTING" || rs.phase === "CLOSING") return false;
      if (this.o.mode === "sim" && rs.phase === "HOLDING") return false;
    }
    return true;
  }

  /** 当前所有盘的摘要（状态日志用）。 */
  snapshot(): { slug: string; phase: Phase; up: number; down: number; open: number }[] {
    return [...this.rounds.values()]
      .sort((a, b) => a.round.startsAt - b.round.startsAt)
      .map((rs) => {
        const st = this.sideStates(rs);
        return {
          slug: rs.round.slug,
          phase: rs.phase,
          up: st.UP.filledShares,
          down: st.DOWN.filledShares,
          open: [...rs.orders.values()].filter((o) => !isFinalStatus(o.status)).length,
        };
      });
  }

  async tick(): Promise<void> {
    // 0) 最优先：到点的盘先撤单（任何可能阻塞的请求都排在它后面）
    await this.closingPass();

    const now = this.o.clock.now();
    if (!this.stopRequested && now - this.lastDiscovery >= this.cfg.timing.discoveryIntervalSec * 1000) {
      this.lastDiscovery = now;
      await this.discover(now);
    }
    const blocked = this.stopRequested ? "程序停止中" : this.o.risk.newRiskBlockedReason();
    if (blocked && !this.stopRequested && !this.sessionStopLogged && this.o.risk.sessionStopReason()) {
      this.sessionStopLogged = true;
      this.o.log.error(`⛔ 熔断：${blocked}。不再开新盘，已有挂单只保留配对单。`);
      this.o.journal.event("risk_stop", { reason: blocked });
    }

    await this.syncOrders(this.o.clock.now());

    const list = [...this.rounds.values()].sort((a, b) => a.round.startsAt - b.round.startsAt);
    for (const rs of list) {
      try {
        // 每个盘都用当时的时间（前面的请求可能耗时较长）
        await this.stepRound(rs, this.o.clock.now(), blocked);
      } catch (err) {
        rs.log.error("处理出错", err);
      }
    }

    for (const [slug, rs] of this.rounds) {
      if ((rs.phase === "DONE" || rs.phase === "SKIPPED") && now - rs.doneAt > 10 * 60_000) {
        for (const id of rs.orders.keys()) this.orderIndex.delete(id);
        this.rounds.delete(slug);
      }
    }

    if (this.o.mode !== "sim" && now - this.lastStatusLog >= 60_000) {
      this.lastStatusLog = now;
      this.logStatus();
    }
  }

  // —————————————————— 发现轮次 ——————————————————

  private async discover(now: number): Promise<void> {
    let list: RoundInfo[];
    try {
      list = await this.o.data.getActiveRounds(this.cfg.seriesSlug);
    } catch (err) {
      this.o.log.warn(`获取轮次失败：${(err as Error).message}`);
      return;
    }
    for (const r of list) {
      const rs = this.rounds.get(r.slug);
      if (rs) {
        if (rs.phase === "WAITING" || rs.phase === "QUOTING") {
          rs.round.market.status = r.market.status;
          rs.round.market.tradingStatus = r.market.tradingStatus;
        }
        continue;
      }
      if (r.endsAt <= now) continue;
      if (now >= r.startsAt - this.cfg.timing.cancelLeadSec * 1000) continue; // 已开盘或即将开盘：绝不在开盘后交易
      const log = this.o.log.child(`盘${fmtHm(r.startsAt, this.cfg.log.tz)}`);
      this.rounds.set(r.slug, {
        round: r,
        phase: "WAITING",
        orders: new Map(),
        fills: [],
        book: null,
        lastBookFetch: Number.NEGATIVE_INFINITY,
        lastTradesFetch: Number.NEGATIVE_INFINITY,
        tradesAfter: now,
        lastMarketCheck: Number.NEGATIVE_INFINITY,
        params: null,
        placeBlockedUntil: 0,
        counters: { placed: 0, cancelled: 0, rejected: 0 },
        maxCommitted: 0,
        quoted: false,
        log,
        closingWarned: false,
        holdingSince: 0,
        settleDeadline: 0,
        doneAt: 0,
        lastSweepAt: Number.NEGATIVE_INFINITY,
        sweepClean: false,
      });
      const restored = this.o.initialPositions?.get(r.market.id);
      if (restored) {
        const rs = this.rounds.get(r.slug)!;
        const N = ticksPerUnit(r.market.decimalPrecision);
        for (const side of SIDES) {
          const pos = restored[side];
          if (!pos || pos.shares <= EPS) continue;
          rs.fills.push({ localId: `restored-${side}`, roundSlug: r.slug, side, priceTicks: Math.round(pos.avgPrice * N), shares: pos.shares, ts: now });
          rs.quoted = true;
        }
        log.warn(`恢复已有仓位：涨 ${fmtSh(restored.UP?.shares ?? 0)} / 跌 ${fmtSh(restored.DOWN?.shares ?? 0)}（计入配平与风控）`);
      }
      log.debug(`发现轮次 ${r.slug}（市场 ${r.market.id}）`);
      this.o.journal.event("round_discovered", { slug: r.slug, marketId: r.market.id, startsAt: r.startsAt });
    }
  }

  // —————————————————— 订单同步 ——————————————————

  private async syncOrders(now: number): Promise<void> {
    const interval = this.o.mode === "live" ? this.cfg.timing.ordersPollMs : 0;
    if (now - this.lastSync < interval) return;
    const list: BotOrder[] = [];
    // 已进入终态的单（撤单/过期）可能还有在途结算：宽限期内实盘每 10 秒复查一次，完全成交的不再复查
    const recheckMs = this.o.mode === "live" ? 10_000 : 0;
    for (const rs of this.rounds.values()) {
      for (const o of rs.orders.values()) {
        if (o.status === "REJECTED" || (!o.orderId && !o.hash)) continue;
        if (o.status === "PENDING" && o.ambiguousSince === undefined) continue; // 正在发送中
        if (!isFinalStatus(o.status)) {
          list.push(o);
          continue;
        }
        if (o.status === "FILLED" || o.filledShares >= o.shares - EPS) continue;
        if (o.finalAt === undefined || now - o.finalAt >= FINAL_GRACE_MS) continue;
        if (o.lastCheckedAt !== undefined && now - o.lastCheckedAt < recheckMs) continue;
        list.push(o);
      }
    }
    if (list.length === 0) return;
    this.lastSync = now;
    for (const o of list) o.lastCheckedAt = now;
    let updates;
    try {
      updates = await this.o.broker.sync(list);
    } catch (err) {
      this.o.log.warn(`同步订单失败：${(err as Error).message}`);
      return;
    }
    for (const u of updates) {
      const hit = this.orderIndex.get(u.localId);
      if (!hit) continue;
      const { rs, order } = hit;
      if (u.orderId && !order.orderId) order.orderId = u.orderId;
      if (u.notFound) {
        // 结果不确定的单：交易所持续查不到 → 视为没有下成功
        if (order.status === "PENDING" && order.ambiguousSince !== undefined && now - order.ambiguousSince > 60_000) {
          order.status = "REJECTED";
          order.rejectReason = "not_found";
          order.finalAt = now;
          rs.log.info(`结果不确定的订单 ${order.localId} 在交易所查不到，视为未下单`);
        }
        continue;
      }
      if (order.ambiguousSince !== undefined && order.status === "PENDING") {
        order.ambiguousSince = undefined;
        rs.log.info(`结果不确定的订单 ${order.localId} 已在交易所查到（${u.status}），继续正常追踪`);
      }
      if (u.filledShares > order.filledShares + EPS) {
        const delta = u.filledShares - order.filledShares;
        order.filledShares = u.filledShares;
        rs.fills.push({ localId: order.localId, roundSlug: rs.round.slug, side: order.side, priceTicks: order.priceTicks, shares: delta, ts: now });
        const N = ticksPerUnit(rs.round.market.decimalPrecision);
        const st = this.sideStates(rs);
        rs.log.info(
          `✅ 成交 买${sideName(order.side)} ${cents(order.priceTicks, N)} × ${fmtSh(delta)}（${PURPOSE_NAME[order.purpose] ?? order.purpose}）` +
            ` → 持仓 涨 ${fmtSh(st.UP.filledShares)} / 跌 ${fmtSh(st.DOWN.filledShares)}`,
        );
        this.o.journal.event("fill", {
          slug: rs.round.slug,
          localId: order.localId,
          side: order.side,
          price: order.priceTicks / N,
          shares: delta,
          purpose: order.purpose,
        });
      }
      if (isFinalStatus(u.status)) {
        if (!isFinalStatus(order.status) || (order.status === "CANCELLED" && u.status === "FILLED")) {
          order.status = u.status;
          order.finalAt = order.finalAt ?? now;
        }
      } else if (u.status === "OPEN" && order.status === "PENDING") {
        order.status = "OPEN";
      }
    }
  }

  // —————————————————— 单个轮次 ——————————————————

  private skip(rs: RoundState, reason: string, now: number): void {
    rs.phase = "SKIPPED";
    rs.doneAt = now;
    rs.log.info(`跳过本盘：${reason}`);
    this.o.journal.event("round_skipped", { slug: rs.round.slug, reason });
  }

  private async stepRound(rs: RoundState, now: number, blocked: string | null): Promise<void> {
    const t = this.cfg.timing;
    const T = rs.round.startsAt;
    const cancelAt = T - t.cancelLeadSec * 1000;

    if (rs.phase === "WAITING") {
      if (this.stopRequested) return this.skip(rs, "程序停止", now);
      if (now < T - t.quoteStartSec * 1000) return;
      if (now >= cancelAt) return this.skip(rs, "已过挂单时间", now);
      const pause = this.o.risk.pauseReason(T);
      if (pause) return this.skip(rs, pause, now);
      if (blocked) return this.skip(rs, blocked, now);
      const m = rs.round.market;
      if (mustCancel(m)) return this.skip(rs, `市场不可交易（${m.status}/${m.tradingStatus}）`, now);
      if (!isTradeable(m)) return; // 等待状态变化
      rs.params = buildPlannerParams(this.cfg, m.decimalPrecision, this.levelMult);
      rs.phase = "QUOTING";
      rs.tradesAfter = now;
      rs.log.info(
        `开始挂单（开盘 ${fmtTime(T, this.cfg.log.tz)}，开盘前 ${t.cancelLeadSec}s 撤单；市场 ${m.id}，精度 ${m.decimalPrecision} 位，taker 费 ${m.feeRateBps}bps）`,
      );
      this.o.journal.event("round_quoting", { slug: rs.round.slug, marketId: m.id });
    }

    if (rs.phase === "QUOTING") {
      if (this.mustClose(rs, now)) {
        this.enterClosing(rs);
        return; // 撤单在下一轮 closingPass 中最优先处理
      }
      await this.refreshBook(rs, now);
      if (this.o.mode !== "live") await this.feedTrades(rs, now);
      await this.planAndExecute(rs, blocked);
      return;
    }

    if (rs.phase === "CLOSING") return; // 由 closingPass 处理

    if (rs.phase === "HOLDING") {
      if (this.o.mode !== "live" && now - rs.holdingSince < FINAL_GRACE_MS) await this.feedTrades(rs, now);
      const st = this.sideStates(rs);
      const noFills = st.UP.filledShares <= EPS && st.DOWN.filledShares <= EPS;
      if (noFills && now - rs.holdingSince >= FINAL_GRACE_MS) return this.settle(rs, "UNRESOLVED", now);
      if (noFills) return;
      if (now < rs.round.endsAt + 5000) return;
      if (now - rs.lastMarketCheck < t.settlementPollSec * 1000) return;
      rs.lastMarketCheck = now;
      try {
        const m = await this.o.data.getMarket(rs.round.market.id);
        rs.round.market.status = m.status;
        rs.round.market.tradingStatus = m.tradingStatus;
        if (m.winner) return this.settle(rs, m.winner, now);
      } catch (err) {
        rs.log.debug(`查询结算结果失败：${(err as Error).message}`);
      }
      if (now > rs.settleDeadline) {
        rs.log.warn("等待结算超时，记为未结算");
        return this.settle(rs, "UNRESOLVED", now);
      }
    }
  }

  private mustClose(rs: RoundState, now: number): boolean {
    const cancelAt = rs.round.startsAt - this.cfg.timing.cancelLeadSec * 1000;
    return now >= cancelAt || this.stopRequested || mustCancel(rs.round.market);
  }

  private enterClosing(rs: RoundState): void {
    if (rs.phase !== "QUOTING") return;
    rs.phase = "CLOSING";
    rs.log.info(this.stopRequested ? "停止中：撤掉本盘全部挂单" : `开盘前 ${this.cfg.timing.cancelLeadSec}s：撤掉全部未成交挂单`);
  }

  /** 每个 tick 最先执行：到点的盘立即进入撤单，并推进所有撤单中的盘。 */
  private async closingPass(): Promise<void> {
    const list = [...this.rounds.values()].sort((a, b) => a.round.startsAt - b.round.startsAt);
    for (const rs of list) {
      const now = this.o.clock.now();
      if (rs.phase === "QUOTING" && this.mustClose(rs, now)) this.enterClosing(rs);
      if (rs.phase !== "CLOSING") continue;
      try {
        await this.stepClosing(rs, this.o.clock.now());
      } catch (err) {
        rs.log.error("撤单处理出错", err);
      }
    }
  }

  private async stepClosing(rs: RoundState, now: number): Promise<void> {
    const t = this.cfg.timing;
    const T = rs.round.startsAt;
    if (this.o.mode !== "live") {
      await this.refreshBook(rs, now);
      await this.feedTrades(rs, now);
    }
    const open = [...rs.orders.values()].filter((o) => !isFinalStatus(o.status));
    const toCancel = open.filter(
      (o) => (o.orderId || o.hash) && (o.cancelRequestedAt === undefined || now - o.cancelRequestedAt > 1000),
    );
    if (toCancel.length > 0) await this.executeCancels(rs, toCancel, this.stopRequested ? "stop" : "close", now);

    // 实盘兜底：直接列出交易所上该市场的全部挂单并移除（含本地没记录到/结果不确定的单）
    if (this.o.broker.sweep && now - rs.lastSweepAt >= 1000) {
      rs.lastSweepAt = now;
      try {
        const sw = await this.o.broker.sweep(rs.round.market.id);
        const removed = new Set(sw.removedOrderIds.map(String));
        let untracked = removed.size;
        for (const o of rs.orders.values()) {
          if (o.orderId && removed.has(String(o.orderId))) {
            untracked--;
            if (!isFinalStatus(o.status)) {
              o.status = "CANCELLED";
              o.finalAt = now;
              o.lastCheckedAt = undefined;
            }
          }
        }
        if (untracked > 0) rs.log.warn(`兜底撤单：移除了 ${untracked} 笔本地未追踪的挂单`);
        rs.sweepClean = sw.remaining === 0;
        if (rs.sweepClean) {
          // 交易所上该市场已无挂单：本地仍未终态的单（含结果不确定的）都不在簿上了；
          // 标记为已撤，宽限期内的同步仍会按哈希补记可能的成交
          for (const o of rs.orders.values()) {
            if (!isFinalStatus(o.status)) {
              o.status = "CANCELLED";
              o.finalAt = now;
              o.lastCheckedAt = undefined;
            }
          }
        }
      } catch (err) {
        rs.sweepClean = false;
        rs.log.warn(`兜底撤单失败：${(err as Error).message}`);
      }
    }

    const stillOpen = [...rs.orders.values()].filter((o) => !isFinalStatus(o.status));
    const exchangeClean = this.o.broker.sweep ? rs.sweepClean : true;
    if (stillOpen.length === 0 && exchangeClean) {
      rs.phase = "HOLDING";
      rs.holdingSince = now;
      rs.settleDeadline = rs.round.endsAt + t.settlementTimeoutMin * 60_000;
      const st = this.sideStates(rs);
      rs.log.info(
        `挂单已全部撤完 → 持有到结算：涨 ${fmtSh(st.UP.filledShares)} 份 / 跌 ${fmtSh(st.DOWN.filledShares)} 份，成本 $${(st.UP.filledCost + st.DOWN.filledCost).toFixed(2)}`,
      );
    } else if (now >= T && !rs.closingWarned) {
      rs.closingWarned = true;
      rs.log.error(`⚠️ 已开盘但仍有 ${stillOpen.length} 笔挂单未确认撤销，继续重试（订单签名过期时间会兜底）`);
      this.o.journal.event("close_late", { slug: rs.round.slug, open: stillOpen.map((o) => o.localId) });
    }
  }

  private async refreshBook(rs: RoundState, now: number): Promise<void> {
    if (now - rs.lastBookFetch < this.cfg.timing.bookPollMs) return;
    rs.lastBookFetch = now;
    try {
      rs.book = await this.o.data.getBook(rs.round.market);
    } catch (err) {
      rs.log.debug(`获取订单簿失败：${(err as Error).message}`);
    }
  }

  /** 纸面/模拟：拉取真实（或合成）成交，喂给纸面经纪商估算我方成交。 */
  private async feedTrades(rs: RoundState, now: number): Promise<void> {
    const feed = this.o.broker.feed?.bind(this.o.broker);
    if (!feed) return;
    if (rs.orders.size === 0) {
      feed(rs.round.market, rs.book, []);
      return;
    }
    if (!this.cfg.paper.useTrades || now - rs.lastTradesFetch < this.cfg.timing.tradesPollMs) {
      feed(rs.round.market, rs.book, []);
      return;
    }
    rs.lastTradesFetch = now;
    try {
      const trades = await this.o.data.getTrades(rs.round.market, rs.tradesAfter - 15_000);
      feed(rs.round.market, rs.book, trades);
      for (const tr of trades) if (tr.ts > rs.tradesAfter) rs.tradesAfter = tr.ts;
    } catch (err) {
      rs.log.debug(`获取成交记录失败：${(err as Error).message}`);
      feed(rs.round.market, rs.book, []);
    }
  }

  private sideStates(rs: RoundState): Record<Side, SideState> {
    const out: Record<Side, SideState> = {
      UP: { filledShares: 0, filledCost: 0, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [] },
    };
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    for (const f of rs.fills) {
      out[f.side].filledShares += f.shares;
      out[f.side].filledCost += (f.shares * f.priceTicks) / N;
    }
    for (const o of rs.orders.values()) {
      if (isFinalStatus(o.status)) continue;
      const remaining = Math.max(0, o.shares - o.filledShares);
      if (remaining <= EPS) continue;
      out[o.side].open.push({
        localId: o.localId,
        priceTicks: o.priceTicks,
        remaining,
        cancellable: o.status === "OPEN" && !!o.orderId && o.cancelRequestedAt === undefined,
        purpose: o.purpose,
      });
    }
    return out;
  }

  private worstOf(rs: RoundState): number {
    const st = this.sideStates(rs);
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    const agg = (s: SideState) => ({
      filled: s.filledShares,
      cost: s.filledCost,
      openShares: s.open.reduce((a, o) => a + o.remaining, 0),
      openCost: s.open.reduce((a, o) => a + (o.remaining * o.priceTicks) / N, 0),
    });
    return worstCaseLoss(agg(st.UP), agg(st.DOWN));
  }

  /** 新订单的签名过期时间；返回 null 表示现在不能再下新单。 */
  private orderExpiry(T: number, now: number): number | null {
    const t = this.cfg.timing;
    const target = T - t.cancelLeadSec * 1000;
    const minExp = now + t.minExpirySec * 1000;
    if (now >= T - Math.max(t.noNewOrdersWithinSec, t.cancelLeadSec) * 1000) return null;
    if (t.requireExpiryBeforeOpen) return target >= minExp ? target : null;
    return Math.max(target, minExp);
  }

  /** 可用于新挂单的资金。余额在后台刷新（带超时），不阻塞主循环。 */
  private fundsAvailable(now: number): number {
    if (this.o.mode !== "live" || !this.o.live) return Number.POSITIVE_INFINITY;
    const live = this.o.live;
    if (!this.balanceRefreshing && (!this.balance || now - this.balance.at > 20_000)) {
      this.balanceRefreshing = true;
      const startedAt = now;
      live
        .usdtBalance()
        .then((v) => {
          this.balance = { at: startedAt, value: v };
        })
        .catch((err: Error) => {
          this.o.log.warn(`查询 USDT 余额失败：${err.message}`);
          this.balance = { at: this.o.clock.now(), value: this.balance?.value ?? 0 };
        })
        .finally(() => {
          this.balanceRefreshing = false;
        });
    }
    if (!this.balance) return 0;
    let reserved = 0;
    for (const rs of this.rounds.values()) {
      const N = ticksPerUnit(rs.round.market.decimalPrecision);
      for (const o of rs.orders.values()) {
        if (!isFinalStatus(o.status)) reserved += ((o.shares - o.filledShares) * o.priceTicks) / N;
      }
      // 余额快照之后才记录的成交，其花费可能尚未反映在余额里
      for (const f of rs.fills) if (f.ts > this.balance.at) reserved += (f.shares * f.priceTicks) / N;
    }
    return Math.max(0, this.balance.value - this.cfg.risk.minUsdtReserve - reserved);
  }

  private async planAndExecute(rs: RoundState, blocked: string | null): Promise<void> {
    const now = this.o.clock.now(); // 拉取盘口之后的时间
    const p = rs.params!;
    const m = rs.round.market;
    const bookFresh = !!rs.book && now - rs.book.fetchedAt <= this.cfg.timing.maxBookAgeMs;
    const expiresAt = this.orderExpiry(rs.round.startsAt, now);
    const canPlace =
      bookFresh &&
      isTradeable(m) &&
      expiresAt !== null &&
      now >= rs.placeBlockedUntil &&
      now >= this.globalPlaceBlockedUntil &&
      !this.stopRequested;

    let totalWorst = 0;
    for (const other of this.rounds.values()) {
      if (other.phase === "QUOTING" || other.phase === "CLOSING" || other.phase === "HOLDING") {
        totalWorst += Math.max(0, this.worstOf(other));
      }
    }
    const thisWorst = this.worstOf(rs);
    const sides = this.sideStates(rs);
    const input = {
      sides,
      bestAsk: {
        UP: bookFresh ? bestAsk(rs.book, "UP", p.N) : null,
        DOWN: bookFresh ? bestAsk(rs.book, "DOWN", p.N) : null,
      },
      canPlace,
      allowNewRisk: !blocked,
      cancelAll: false,
      maxCommittedCost: this.cfg.risk.maxCostPerMarket,
      maxWorstLoss: this.o.risk.maxWorstLossFor(thisWorst, totalWorst),
      fundsAvailable: canPlace ? this.fundsAvailable(now) : 0,
    };
    const actions = plan(input, p);
    if (actions.length === 0) return;

    const cancels = actions.filter((a): a is Extract<PlanAction, { kind: "cancel" }> => a.kind === "cancel");
    let places = actions.filter((a): a is Extract<PlanAction, { kind: "place" }> => a.kind === "place");
    if (cancels.length > 0) {
      const orders = cancels.map((c) => rs.orders.get(c.localId)).filter((o): o is BotOrder => !!o);
      const res = await this.executeCancels(rs, orders, cancels[0]!.reason, now);
      // 规划假设这些撤单都成功；凡有未确认移除的（失败/暂不能撤/已成交或已撤）一侧，本轮不补新单，等下一轮按最新状态重新规划
      const unconfirmed = new Set<Side>();
      for (const o of orders) if (!res || !res.removed.includes(o.localId)) unconfirmed.add(o.side);
      if (unconfirmed.size > 0) places = places.filter((a) => !unconfirmed.has(a.side));
    }
    if (places.length > 0 && expiresAt !== null) {
      await mapLimit(places, 4, (a) => this.executePlace(rs, a));
    }
    const committed = (() => {
      const st = this.sideStates(rs);
      let c = st.UP.filledCost + st.DOWN.filledCost;
      for (const s of SIDES) for (const o of st[s].open) c += (o.remaining * o.priceTicks) / p.N;
      return c;
    })();
    rs.maxCommitted = Math.max(rs.maxCommitted, committed);
  }

  private async executeCancels(rs: RoundState, orders: BotOrder[], reason: string, now: number): Promise<CancelResult | null> {
    if (orders.length === 0) return null;
    for (const o of orders) o.cancelRequestedAt = now;
    let res: CancelResult;
    try {
      res = await this.o.broker.cancel(orders);
    } catch (err) {
      rs.log.warn(`撤单失败：${(err as Error).message}`);
      for (const o of orders) o.cancelRequestedAt = undefined;
      return null;
    }
    for (const id of res.removed) {
      const o = rs.orders.get(id);
      if (!o || isFinalStatus(o.status)) continue;
      o.status = "CANCELLED";
      o.finalAt = now;
      o.lastCheckedAt = undefined; // 下一次同步立即复查（撤单前可能已有成交在结算中）
      rs.counters.cancelled++;
    }
    for (const id of [...res.rejected, ...res.failed]) {
      const o = rs.orders.get(id);
      if (o) o.cancelRequestedAt = undefined;
    }
    if (res.removed.length > 0) {
      rs.log.info(`撤单 ${res.removed.length} 笔（${CANCEL_REASON[reason] ?? reason}）`);
    }
    if (res.rejected.length + res.failed.length > 0) {
      rs.log.warn(`撤单未成功 ${res.rejected.length + res.failed.length} 笔，稍后重试`);
    }
    this.o.journal.event("cancel", {
      slug: rs.round.slug,
      reason,
      removed: res.removed,
      noop: res.noop,
      rejected: res.rejected,
      failed: res.failed,
    });
    return res;
  }

  private async executePlace(rs: RoundState, a: Extract<PlanAction, { kind: "place" }>): Promise<void> {
    // 发送前用当前时间重新检查时间窗口与过期时间
    const now = this.o.clock.now();
    if (now < this.globalPlaceBlockedUntil || now < rs.placeBlockedUntil || this.stopRequested) return;
    if (this.mustClose(rs, now)) return;
    const expiresAt = this.orderExpiry(rs.round.startsAt, now);
    if (expiresAt === null) return;
    const order: BotOrder = {
      localId: `o${++this.seq}`,
      roundSlug: rs.round.slug,
      marketId: rs.round.market.id,
      side: a.side,
      priceTicks: a.priceTicks,
      shares: a.shares,
      filledShares: 0,
      status: "PENDING",
      purpose: a.purpose,
      createdAt: now,
      expiresAt,
    };
    rs.orders.set(order.localId, order);
    this.orderIndex.set(order.localId, { rs, order });
    let r: PlaceResult;
    try {
      r = await this.o.broker.place({ order, round: rs.round });
    } catch (err) {
      r = { ok: false, error: "exception", message: (err as Error).message, retryable: false };
    }
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    if (r.ok) {
      order.status = "OPEN";
      order.orderId = r.orderId;
      order.hash = r.hash;
      rs.counters.placed++;
      rs.quoted = true;
      rs.log.info(`挂单 买${sideName(a.side)} ${cents(a.priceTicks, N)} × ${fmtSh(a.shares)}（${PURPOSE_NAME[a.purpose] ?? a.purpose}）`);
      this.o.journal.event("place", {
        slug: rs.round.slug,
        localId: order.localId,
        orderId: r.orderId,
        side: a.side,
        price: a.priceTicks / N,
        shares: a.shares,
        purpose: a.purpose,
        expiresAt,
      });
      return;
    }
    if (r.ambiguous && r.hash) {
      // 结果不确定：订单可能已在簿上。按哈希继续追踪（计入挂单与风控，不会重复下同样的单），
      // 由同步查明；开盘前的兜底撤单也会把它从交易所移除。
      order.hash = r.hash;
      order.ambiguousSince = now;
      rs.quoted = true;
      rs.placeBlockedUntil = Math.max(rs.placeBlockedUntil, now + 3000);
      rs.log.warn(`下单结果不确定（${r.error}），按订单哈希追踪：买${sideName(a.side)} ${cents(a.priceTicks, N)} × ${fmtSh(a.shares)}`);
      this.o.journal.event("place_ambiguous", { slug: rs.round.slug, localId: order.localId, hash: r.hash, error: r.error, message: r.message });
      return;
    }
    order.status = "REJECTED";
    order.rejectReason = r.error;
    order.finalAt = now;
    rs.counters.rejected++;
    const code = r.error;
    if (code === "rejectedPostOnly") {
      rs.log.debug(`post-only 拒单（盘口已变化）：买${sideName(a.side)} ${cents(a.priceTicks, N)}`);
    } else if (code.includes("insufficient_collateral") || code.includes("not_approved") || code.includes("allowance")) {
      this.globalPlaceBlockedUntil = now + 60_000;
      rs.log.error(`下单失败：余额或授权不足（${code}）。60 秒内暂停下单。可运行 npm run approve / npm run redeem`);
    } else if (code === "create_order_market_not_trading" || code === "create_order_trading_disabled") {
      rs.placeBlockedUntil = now + 10_000;
      rs.log.warn(`市场暂不接受下单（${code}）`);
    } else if (code === "create_order_expiry_too_soon") {
      rs.placeBlockedUntil = rs.round.startsAt;
      rs.log.warn("订单过期时间太近，本盘不再下新单");
    } else if (code === "create_order_max_orders_per_market_exceeded") {
      rs.placeBlockedUntil = now + 30_000;
      rs.log.warn("本市场挂单数已达上限");
    } else if (code === "unauthorized" || code === "forbidden" || code === "no_jwt") {
      this.globalPlaceBlockedUntil = now + 60_000;
      rs.log.error(`下单被拒（${code}）：${r.message}`);
    } else {
      rs.placeBlockedUntil = now + 3000;
      rs.log.warn(`下单失败（${code}）：${r.message}`);
    }
    this.o.journal.event("place_rejected", { slug: rs.round.slug, side: a.side, price: a.priceTicks / N, shares: a.shares, error: code, message: r.message });
  }

  // —————————————————— 结算 ——————————————————

  private sideFills(rs: RoundState): Record<Side, SideFills> {
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    const out: Record<Side, SideFills> = { UP: emptySideFills(), DOWN: emptySideFills() };
    for (const f of rs.fills) {
      const px = f.priceTicks / N;
      const s = out[f.side];
      s.shares += f.shares;
      s.cost += f.shares * px;
      const k = priceKey(px);
      s.levels[k] = (s.levels[k] ?? 0) + f.shares;
    }
    return out;
  }

  private async settle(rs: RoundState, winner: Winner | "UNRESOLVED", now: number): Promise<void> {
    const fills = this.sideFills(rs);
    const m = rs.round.market;
    const hasFills = fills.UP.shares > EPS || fills.DOWN.shares > EPS;
    const pnl = winner === "UNRESOLVED" ? (hasFills ? null : { total: 0, oneSided: 0, locked: 0, residual: 0 }) : computePnl(fills, winner);
    const rec: RoundRecord = {
      v: 1,
      mode: this.o.mode,
      series: rs.round.seriesSlug,
      slug: rs.round.slug,
      marketId: m.id,
      startsAt: rs.round.startsAt,
      endsAt: rs.round.endsAt,
      settledAt: now,
      winner,
      quoted: rs.quoted,
      orders: { ...rs.counters },
      fills,
      pnl,
      rebateEst: estimateRebate(fills, m.feeRateBps, rs.round.makerRebateBps),
      feeRateBps: m.feeRateBps,
      makerRebateBps: rs.round.makerRebateBps,
      maxCommittedCost: rs.maxCommitted,
    };
    this.o.journal.round(rec);
    this.history.push(rec);
    if (pnl) this.o.risk.addSettlement(pnl.total);
    rs.phase = "DONE";
    rs.doneAt = now;

    if (hasFills) {
      const w = winner === "UNRESOLVED" ? "未结算" : winner === "TIE" ? "平局" : `${sideName(winner)}赢`;
      const avg = (f: SideFills) => (f.shares > EPS ? (f.cost / f.shares).toFixed(3) : "-");
      rs.log.info(
        `结算：${w}｜涨 ${fmtSh(fills.UP.shares)}@${avg(fills.UP)} 跌 ${fmtSh(fills.DOWN.shares)}@${avg(fills.DOWN)}` +
          (pnl
            ? `｜盈亏 ${signed(pnl.total)}（锁定价差 ${signed(pnl.locked)}，单边 ${signed(pnl.oneSided)}，失衡 ${signed(pnl.residual)}）`
            : "") +
          `｜累计 ${signed(this.o.risk.realizedPnl)}`,
      );
      if (this.o.mode === "live" && this.cfg.live.autoRedeem && this.o.live?.redeem && winner !== "UNRESOLVED") {
        const sidesToRedeem: Side[] = winner === "TIE" ? ["UP", "DOWN"] : [winner];
        const redeem = this.o.live.redeem.bind(this.o.live);
        for (const s of sidesToRedeem) {
          if (fills[s].shares <= EPS) continue;
          // 链上交易可能要等一会儿：放到后台队列依次执行，不阻塞主循环
          this.redeemQueue = this.redeemQueue.then(async () => {
            try {
              await redeem(rs.round, s);
              rs.log.info(`已赎回 ${sideName(s)} 份额`);
            } catch (err) {
              rs.log.warn(`自动赎回失败（可稍后运行 npm run redeem）：${(err as Error).message}`);
            }
          });
        }
      }
    } else {
      rs.log.debug("本盘无成交");
    }

    if (this.history.length - this.lastGuardAt >= 50) this.applyLevelGuard();
  }

  // —————————————————— 档位监控 ——————————————————

  private applyLevelGuard(): void {
    const g = this.cfg.levelGuard;
    this.lastGuardAt = this.history.length;
    if (g.mode === "off") return;
    const flags = flaggedLevels(levelStats(this.history), g.minSamples, g.margin);
    if (g.mode === "auto") this.levelMult.clear();
    for (const f of flags) {
      const msg = `档位 ${(f.price * 100).toFixed(1)}¢：单边押中率 ${(f.hitRate * 100).toFixed(1)}% < 保本 ${(f.breakeven * 100).toFixed(1)}% − ${(g.margin * 100).toFixed(0)} 点（样本 ${f.n}）`;
      if (g.mode === "auto") {
        this.levelMult.set(priceKey(f.price), g.action === "disable" ? 0 : 0.5);
        this.o.log.warn(`${msg} → ${g.action === "disable" ? "停挂" : "减半"}`);
      } else {
        this.o.log.warn(`${msg} → 建议降量或停挂（levelGuard.mode=auto 可自动执行）`);
      }
    }
  }

  private logStatus(): void {
    const parts: string[] = [];
    for (const s of this.snapshot()) {
      if (s.phase === "DONE" || s.phase === "SKIPPED") continue;
      const rs = this.rounds.get(s.slug)!;
      const ph = { WAITING: "等待", QUOTING: "挂单中", CLOSING: "撤单中", HOLDING: "持有", DONE: "完成", SKIPPED: "跳过" }[s.phase];
      parts.push(`${fmtHm(rs.round.startsAt, this.cfg.log.tz)} ${ph}${s.up + s.down > 0 ? ` 涨${fmtSh(s.up)}/跌${fmtSh(s.down)}` : ""}${s.open ? ` 挂${s.open}` : ""}`);
    }
    this.o.log.info(`状态｜${parts.length ? parts.join("｜") : "暂无活跃盘"}｜已结算 ${this.o.risk.settled} 盘，累计 ${signed(this.o.risk.realizedPnl)}`);
  }
}

// —————————————————— 工具 ——————————————————

export function isTradeable(m: MarketInfo): boolean {
  return (
    (m.tradingStatus === "OPEN" || m.tradingStatus === "MATCHING_NOT_ENABLED") &&
    !["PAUSED", "RESOLVED", "REMOVED"].includes(m.status)
  );
}

export function mustCancel(m: MarketInfo): boolean {
  return m.tradingStatus === "CANCEL_ONLY" || m.tradingStatus === "CLOSED" || m.status === "RESOLVED" || m.status === "REMOVED";
}

const cents = (ticks: number, N: number) => `${((ticks / N) * 100).toFixed(N > 100 ? 1 : 0)}¢`;
const fmtSh = (x: number) => (Math.abs(x - Math.round(x)) < 1e-6 ? String(Math.round(x)) : x.toFixed(2));
const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}`;

async function mapLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}
