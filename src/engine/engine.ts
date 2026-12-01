/**
 * 引擎：发现 BTC 5m 轮次 → 每个轮次一个状态机：
 *   WAITING（等待到开盘前 quoteStartSec）
 *   → QUOTING（开盘前双边挂单 + 成交后配平）
 *   → CLOSING（开盘前 cancelLeadSec 秒撤掉全部挂单，开盘后绝不留单）
 *   → HOLDING（持有到结算，不卖出）
 *   → DONE（记录盈亏拆解）
 *
 * 订单状态的几条硬规则：
 * - 下单结果不确定（超时/5xx 等）的单按"可能在簿上"处理：计入挂单与风控、按哈希追查，
 *   直到查明，或过了签名过期时间 + 宽限仍查不到；
 * - 撤单确认后，剩余份数在"结算确认窗口"（cancelSettleMs）内仍按可能成交计入风控与资金占用；
 * - 本地已标记撤销/失效、交易所却仍显示在簿上的单 → 恢复追踪并重新撤单（持有阶段会退回撤单阶段）；
 * - 进入持有阶段的条件：本地订单全部终态，且（实盘）一次完整的交易所挂单清单证明本机在该市场已无挂单，
 *   且清单开始之后没有新的下单结果/状态复活；
 * - 每一笔新单发送前都做最终风控检查（单边份数、最坏亏损、每盘成本、可用资金、post-only）。
 */
import type { BotConfig } from "../config.js";
import { bestAsk, ticksPerUnit } from "../core/book.js";
import type { BotOrder, FillEvent, MarketInfo, RoundInfo, Side, Winner, YesBook } from "../core/types.js";
import { isFinalStatus, SIDES, sideName } from "../core/types.js";
import type { MarketDataApi } from "../data/marketData.js";
import type { Broker, CancelResult, OrderUpdate, PlaceResult } from "../exec/broker.js";
import type { RiskManager } from "../risk/risk.js";
import { flaggedLevels, levelStats, priceKey } from "../stats/levels.js";
import { computePnl, emptySideFills, estimateRebate, type SideFills } from "../stats/pnl.js";
import type { Journal, RoundRecord } from "../store/journal.js";
import type { OrderLedger } from "../store/ledger.js";
import { buildPlannerParams } from "../strategy/params.js";
import { plan, type PlanAction, type PlanInput, type PlannerParams, type SideState, worstCaseLoss } from "../strategy/planner.js";
import type { Logger } from "../util/log.js";
import { type Clock, fmtHm, fmtTime } from "../util/time.js";

export type EngineMode = "paper" | "live" | "sim";
type Phase = "WAITING" | "QUOTING" | "CLOSING" | "HOLDING" | "DONE" | "SKIPPED";
type PlaceAction = Extract<PlanAction, { kind: "place" }>;

export interface LiveHooks {
  usdtBalance(): Promise<number>;
  /** 启动时已查询到的余额（避免启动后第一盘因为余额尚未刷新而不下单） */
  initialBalance?: number;
  /** 赎回某盘某方向的份额（链上交易；在后台队列中执行，不阻塞主循环）。返回可选的说明文字。 */
  redeem?(round: RoundInfo, side: Side): Promise<string | void>;
}

/** 重启时恢复的已有仓位 */
export interface RestoredPosition {
  shares: number;
  /** 平均买入价（0-1）；未知时为 null（按 0.5 估算并告警） */
  avgPrice: number | null;
}

export interface RestoredRound {
  round: RoundInfo;
  positions: Partial<Record<Side, RestoredPosition>>;
}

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
  /** 历史盘记录（档位监控用；已有结算记录的盘不会被重复恢复） */
  history?: RoundRecord[];
  /** 实盘重启时账户里已有、尚未结算的仓位（未开盘的计入配平与风控；已开盘/已收盘的持有到结算并记录盈亏） */
  restored?: RestoredRound[];
  /** 本机订单账本：签名后、发送前登记订单归属；兜底撤单只撤本机订单 */
  ledger?: OrderLedger;
  /**
   * 后台撤单循环的间隔（毫秒，真实时间）。>0 时 run() 期间另起一个独立循环推进撤单，
   * 主循环被慢请求卡住时也能按时撤单。离线模拟（虚拟时钟）不要开启。
   */
  backgroundClosingMs?: number;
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
  /** 持有阶段：上次查询结算结果的时间 */
  lastMarketCheck: number;
  /** 最近一次确认市场状态的时间（轮次列表或市场详情） */
  marketSeenAt: number;
  lastMarketRefresh: number;
  params: PlannerParams | null;
  placeBlockedUntil: number;
  counters: { placed: number; cancelled: number; rejected: number };
  maxCommitted: number;
  quoted: boolean;
  restored: boolean;
  log: Logger;
  closingWarned: boolean;
  closingSince: number;
  holdingSince: number;
  settleDeadline: number;
  doneAt: number;
  /** 实盘兜底清理：上次清理时间；每次可能让订单出现在簿上的事件 dirtySeq+1；最近一次"干净"清理开始时的 dirtySeq */
  lastSweepAt: number;
  dirtySeq: number;
  cleanSeq: number;
  sweepWarned: boolean;
  foreignWarned: boolean;
  /** 撤单阶段正在处理中（主循环与后台撤单循环互斥） */
  closingBusy: boolean;
  /** 挂单期间平台调整了开盘时间 */
  timeChanged: boolean;
}

interface Exposure {
  filled: number;
  cost: number;
  openShares: number;
  openCost: number;
}

const EPS = 1e-9;
/** 订单进入终态（撤单/过期）后继续复查成交的时长 */
const FINAL_GRACE_MS = 60_000;
/** 撤单请求发出后多久仍未确认，则视为可以再次撤单 */
const CANCEL_RETRY_MS = 3000;
/** 余额快照超过这么久没刷新成功 → 不再下新单 */
const BALANCE_MAX_AGE_MS = 120_000;
/** 余额快照之前这么久内检测到的成交，其花费可能尚未在链上结算，仍计入占用 */
const BALANCE_SETTLE_LAG_MS = 30_000;
/** 档位监控保留的历史盘数上限（长期运行不无限增长） */
const HISTORY_CAP = 50_000;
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
  private balanceRetryAt = 0;
  private redeemQueue: Promise<void> = Promise.resolve();
  private readonly history: RoundRecord[];
  private lastGuardAt = 0;
  private blockedLogged: string | null = null;
  private lastLedgerPrune = 0;
  private closingInFlight: Promise<void> | null = null;

  constructor(private readonly o: EngineOptions) {
    this.history = [...(o.history ?? [])];
    const now = o.clock.now();
    if (o.live?.initialBalance !== undefined) this.balance = { at: now, value: o.live.initialBalance };
    this.applyLevelGuard();
    for (const rr of o.restored ?? []) this.restoreRound(rr, now);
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

  /** 运行主循环，直到收到停止请求且没有需要撤单/确认的盘。 */
  async run(opts: { until?: number; maxSettled?: number } = {}): Promise<void> {
    this.o.journal.event("engine_start", { mode: this.o.mode, series: this.cfg.seriesSlug });
    const stopBackground = this.o.backgroundClosingMs ? this.startBackgroundClosing(this.o.backgroundClosingMs) : null;
    try {
      await this.mainLoop(opts);
    } finally {
      await stopBackground?.();
    }
    if (this.o.mode === "live") {
      // 等待尚未完成的自动赎回（最多 60 秒；计时器用完即清除，不拖住进程退出）
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.redeemQueue, new Promise<void>((r) => (timer = setTimeout(r, 60_000)))]);
      if (timer) clearTimeout(timer);
    }
    this.o.journal.event("engine_stop", { realized: this.o.risk.realizedPnl, settled: this.o.risk.settled });
  }

  /**
   * 独立的后台撤单循环（真实时间）：主循环卡在慢请求（盘口、同步、下单排队……）里时，
   * 到点的盘照样进入撤单并推进。返回停止函数（等待循环结束，不留计时器）。
   */
  startBackgroundClosing(intervalMs: number): () => Promise<void> {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, intervalMs);
          wake = () => {
            clearTimeout(t);
            r();
          };
        });
        wake = null;
        if (stopped) break;
        try {
          await this.closingPass();
        } catch (err) {
          this.o.log.error("后台撤单循环异常", err);
        }
      }
    })();
    return async () => {
      stopped = true;
      (wake as (() => void) | null)?.();
      await loop;
    };
  }

  private async mainLoop(opts: { until?: number; maxSettled?: number }): Promise<void> {
    for (;;) {
      const now = this.o.clock.now();
      if (opts.until !== undefined && now >= opts.until) this.requestStop("到达设定运行时长");
      if (opts.maxSettled !== undefined && this.o.risk.settled >= opts.maxSettled) this.requestStop("达到设定盘数");
      try {
        await this.tick();
      } catch (err) {
        this.o.log.error("主循环异常", err);
      }
      if (this.stopRequested && this.canExit(this.o.clock.now())) break;
      await this.o.clock.sleep(this.cfg.timing.tickMs);
    }
  }

  private canExit(now: number): boolean {
    for (const rs of this.rounds.values()) {
      if (rs.phase === "QUOTING" || rs.phase === "CLOSING") return false;
      if (this.o.mode === "sim" && rs.phase === "HOLDING") return false;
      for (const o of rs.orders.values()) {
        if (!isFinalStatus(o.status) && (o.orderId || o.hash)) return false;
        if (o.settleUntil !== undefined && now < o.settleUntil) return false; // 等撤单后的成交确认完
      }
    }
    return true;
  }

  /** 已终态但还没做完"宽限期结束后的最后一次复查"的订单（撤单前已撮合的部分可能稍后才计入）。 */
  private pendingFinalChecks(rs: RoundState): boolean {
    for (const o of rs.orders.values()) {
      if (!isFinalStatus(o.status) || o.status === "FILLED" || o.status === "REJECTED") continue;
      if (!o.orderId && !o.hash) continue;
      if (o.filledShares >= o.shares - EPS || o.finalAt === undefined) continue;
      if (o.lastCheckedAt === undefined || o.lastCheckedAt < o.finalAt + FINAL_GRACE_MS) return true;
    }
    return false;
  }

  /** 当前所有盘的摘要（状态日志用）。 */
  snapshot(): { slug: string; phase: Phase; up: number; down: number; open: number }[] {
    const now = this.o.clock.now();
    return [...this.rounds.values()]
      .sort((a, b) => a.round.startsAt - b.round.startsAt)
      .map((rs) => {
        const st = this.sideStates(rs, now);
        return {
          slug: rs.round.slug,
          phase: rs.phase,
          up: st.UP.filledShares,
          down: st.DOWN.filledShares,
          open: [...rs.orders.values()].filter((o) => !isFinalStatus(o.status)).length,
        };
      });
  }

  private blockedReason(now: number): string | null {
    return this.stopRequested ? "程序停止中" : this.o.risk.newRiskBlockedReason(now);
  }

  async tick(): Promise<void> {
    // 0) 最优先：到点的盘先撤单（任何可能阻塞的请求都排在它后面）
    await this.closingPass();

    let now = this.o.clock.now();
    if (!this.stopRequested && now - this.lastDiscovery >= this.cfg.timing.discoveryIntervalSec * 1000) {
      this.lastDiscovery = now;
      await this.discover(now);
    }
    now = this.o.clock.now();
    const blocked = this.blockedReason(now);
    if (blocked && !this.stopRequested) {
      if (this.blockedLogged !== blocked) {
        this.blockedLogged = blocked;
        this.o.log.error(`⛔ 禁止新增风险：${blocked}。不再开新盘，已有挂单只保留配对单。`);
        this.o.journal.event("risk_stop", { reason: blocked });
      }
    } else if (!blocked && this.blockedLogged) {
      this.o.log.info(`新增风险限制已解除（${this.blockedLogged}）`);
      this.blockedLogged = null;
    }

    await this.syncOrders(this.o.clock.now());

    const list = [...this.rounds.values()].sort((a, b) => a.round.startsAt - b.round.startsAt);
    for (const rs of list) {
      // 前面的盘可能耗时较长：每处理一个盘之前先处理到点的撤单
      await this.closingPass();
      try {
        await this.stepRound(rs, this.o.clock.now());
      } catch (err) {
        rs.log.error("处理出错", err);
      }
    }

    now = this.o.clock.now();
    for (const [slug, rs] of this.rounds) {
      if ((rs.phase === "DONE" || rs.phase === "SKIPPED") && now - Math.max(rs.doneAt, rs.round.endsAt) > 10 * 60_000) {
        for (const id of rs.orders.keys()) this.orderIndex.delete(id);
        this.rounds.delete(slug);
      }
    }
    if (this.o.ledger && now - this.lastLedgerPrune > 10 * 60_000) {
      this.lastLedgerPrune = now;
      this.o.ledger.prune(now);
    }

    if (this.o.mode !== "sim" && now - this.lastStatusLog >= 60_000) {
      this.lastStatusLog = now;
      this.logStatus();
    }
  }

  // —————————————————— 轮次 ——————————————————

  private newRoundState(r: RoundInfo, now: number): RoundState {
    return {
      round: r,
      phase: "WAITING",
      orders: new Map(),
      fills: [],
      book: null,
      lastBookFetch: Number.NEGATIVE_INFINITY,
      lastTradesFetch: Number.NEGATIVE_INFINITY,
      tradesAfter: now,
      lastMarketCheck: Number.NEGATIVE_INFINITY,
      marketSeenAt: now,
      lastMarketRefresh: Number.NEGATIVE_INFINITY,
      params: null,
      placeBlockedUntil: 0,
      counters: { placed: 0, cancelled: 0, rejected: 0 },
      maxCommitted: 0,
      quoted: false,
      restored: false,
      log: this.o.log.child(`盘${fmtHm(r.startsAt, this.cfg.log.tz)}`),
      closingWarned: false,
      closingSince: 0,
      holdingSince: 0,
      settleDeadline: 0,
      doneAt: 0,
      lastSweepAt: Number.NEGATIVE_INFINITY,
      dirtySeq: 0,
      cleanSeq: -1,
      sweepWarned: false,
      foreignWarned: false,
      closingBusy: false,
      timeChanged: false,
    };
  }

  /** 恢复重启前已有的仓位。 */
  private restoreRound(rr: RestoredRound, now: number): void {
    const r = rr.round;
    if (this.rounds.has(r.slug)) return;
    if (this.history.some((h) => h.marketId === r.market.id && h.slug === r.slug)) return; // 已经记录过结算
    if (!SIDES.some((s) => (rr.positions[s]?.shares ?? 0) > EPS)) return;
    const rs = this.newRoundState(r, now);
    const N = ticksPerUnit(r.market.decimalPrecision);
    const unknown: Side[] = [];
    for (const side of SIDES) {
      const pos = rr.positions[side];
      if (!pos || !(pos.shares > EPS)) continue;
      const known = pos.avgPrice !== null && Number.isFinite(pos.avgPrice) && pos.avgPrice > 0 && pos.avgPrice < 1;
      if (!known) unknown.push(side);
      const price = known ? pos.avgPrice! : 0.5;
      // ts=0：历史成交，花费早已反映在余额里
      rs.fills.push({ localId: `restored-${side}`, roundSlug: r.slug, side, priceTicks: Math.round(price * N), price, shares: pos.shares, ts: 0 });
    }
    rs.quoted = true;
    rs.restored = true;
    const cancelAt = r.startsAt - this.cfg.timing.cancelLeadSec * 1000;
    if (now >= cancelAt) this.enterHolding(rs, now);
    this.rounds.set(r.slug, rs);
    const up = rr.positions.UP?.shares ?? 0;
    const down = rr.positions.DOWN?.shares ?? 0;
    rs.log.warn(
      `恢复已有仓位：涨 ${fmtSh(up)} / 跌 ${fmtSh(down)}（${now < cancelAt ? "计入配平与风控" : "已过挂单时间，持有到结算并记录盈亏"}）` +
        (unknown.length > 0 ? `；${unknown.map(sideName).join("、")}方向均价未知，按 0.5 估算` : ""),
    );
    this.o.journal.event("round_restored", { slug: r.slug, marketId: r.market.id, up, down, phase: rs.phase });
  }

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
        if (rs.round.market.id !== r.market.id) {
          rs.log.warn(`轮次 ${r.slug} 的市场编号变化（${rs.round.market.id} → ${r.market.id}），忽略`);
          continue;
        }
        if (r.startsAt !== rs.round.startsAt || r.endsAt !== rs.round.endsAt) {
          // 开盘/收盘时间被平台调整：按新时间执行；正在挂单的盘为安全起见立即撤单（已签名订单的过期时间按旧时间算）
          rs.log.warn(`轮次时间变化：开盘 ${fmtTime(rs.round.startsAt, this.cfg.log.tz)} → ${fmtTime(r.startsAt, this.cfg.log.tz)}`);
          this.o.journal.event("round_time_changed", { slug: r.slug, from: rs.round.startsAt, to: r.startsAt, endsAt: r.endsAt });
          rs.round.startsAt = r.startsAt;
          rs.round.endsAt = r.endsAt;
          if (rs.phase === "QUOTING") {
            rs.timeChanged = true;
            this.enterClosing(rs);
          }
        }
        if (rs.phase === "WAITING" || rs.phase === "QUOTING" || rs.phase === "CLOSING") this.updateMarket(rs, r.market, now);
        continue;
      }
      if (r.endsAt <= now) continue;
      if (now >= r.startsAt - this.cfg.timing.cancelLeadSec * 1000) continue; // 已开盘或即将开盘：绝不在开盘后交易
      const fresh = this.newRoundState(r, now);
      this.rounds.set(r.slug, fresh);
      fresh.log.debug(`发现轮次 ${r.slug}（市场 ${r.market.id}）`);
      this.o.journal.event("round_discovered", { slug: r.slug, marketId: r.market.id, startsAt: r.startsAt });
    }
  }

  private updateMarket(rs: RoundState, m: MarketInfo, seenAt: number): void {
    const cur = rs.round.market;
    const before = `${cur.status}/${cur.tradingStatus}`;
    cur.status = m.status;
    cur.tradingStatus = m.tradingStatus;
    if (Number.isFinite(m.feeRateBps)) cur.feeRateBps = m.feeRateBps;
    if (m.makerFeeBps !== undefined) cur.makerFeeBps = m.makerFeeBps;
    if (m.removalLocked !== undefined) cur.removalLocked = m.removalLocked;
    rs.marketSeenAt = Math.max(rs.marketSeenAt, seenAt);
    const after = `${cur.status}/${cur.tradingStatus}`;
    if (before !== after) {
      rs.log.info(`市场状态 ${before} → ${after}`);
      this.o.journal.event("market_status", { slug: rs.round.slug, from: before, to: after });
    }
  }

  /** 挂单阶段：若市场状态有一阵子没确认过（例如轮次从列表里消失），直接查询市场详情。 */
  private async refreshMarket(rs: RoundState, now: number): Promise<void> {
    const pollMs = this.cfg.timing.marketPollSec * 1000;
    if (now - rs.marketSeenAt < pollMs || now - rs.lastMarketRefresh < Math.min(pollMs, 5000)) return;
    rs.lastMarketRefresh = now;
    try {
      const m = await this.o.data.getMarket(rs.round.market.id);
      this.updateMarket(rs, m, now); // 以请求开始时间为准（保守）
    } catch (err) {
      rs.log.debug(`查询市场状态失败：${(err as Error).message}`);
    }
  }

  private marketMaxAgeMs(): number {
    return Math.max(this.cfg.timing.marketPollSec * 3000, 30_000);
  }

  // —————————————————— 订单同步 ——————————————————

  private async syncOrders(now: number): Promise<void> {
    const live = this.o.mode === "live";
    const interval = live ? this.cfg.timing.ordersPollMs : 0;
    if (now - this.lastSync < interval) return;
    const list: BotOrder[] = [];
    for (const rs of this.rounds.values()) {
      for (const o of rs.orders.values()) {
        if (!o.orderId && !o.hash) continue;
        if (o.status === "REJECTED") continue;
        if (o.status === "PENDING" && o.ambiguousSince === undefined) continue; // 正在发送中
        if (!isFinalStatus(o.status)) {
          list.push(o);
          continue;
        }
        // 已终态（撤单/过期）但未完全成交：宽限期内复查（撤单前已撮合的部分可能稍后才计入），
        // 并保证宽限期结束之后再做最后一次复查（不漏掉最后几秒才结算的成交）
        if (o.status === "FILLED" || o.filledShares >= o.shares - EPS) continue;
        if (o.finalAt === undefined) continue;
        const graceEnd = o.finalAt + FINAL_GRACE_MS;
        if (o.lastCheckedAt !== undefined && o.lastCheckedAt >= graceEnd) continue;
        const inSettle = o.settleUntil !== undefined && now < o.settleUntil;
        const recheckMs = !live ? 0 : inSettle ? 2000 : 10_000;
        const due = o.lastCheckedAt === undefined || now - o.lastCheckedAt >= recheckMs || now >= graceEnd;
        if (!due) continue;
        list.push(o);
      }
    }
    if (list.length === 0) return;
    this.lastSync = now;
    for (const o of list) o.lastCheckedAt = now;
    let updates: OrderUpdate[];
    try {
      updates = await this.o.broker.sync(list);
    } catch (err) {
      this.o.log.warn(`同步订单失败：${(err as Error).message}`);
      return;
    }
    const at = this.o.clock.now();
    for (const u of updates) this.applyUpdate(u, at, now);
  }

  /**
   * @param at 收到结果的时间
   * @param startedAt 本次查询开始的时间：查询期间本地刚确认撤销的单，交易所返回的 OPEN 是旧状态，不能据此"复活"
   */
  private applyUpdate(u: OrderUpdate, at: number, startedAt = at): void {
    const hit = this.orderIndex.get(u.localId);
    if (!hit) return;
    const { rs, order } = hit;
    if (u.orderId && !order.orderId) order.orderId = u.orderId;
    if (u.notFound) {
      // 交易所查不到：签名过期 + 宽限之后仍查不到才下结论（之前可能只是还没入簿/索引延迟）
      order.notFoundCount = (order.notFoundCount ?? 0) + 1;
      if (!isFinalStatus(order.status) && at > order.expiresAt + this.cfg.timing.expiryGraceMs) {
        order.status = order.status === "PENDING" ? "REJECTED" : "EXPIRED";
        order.rejectReason = "not_found";
        order.finalAt = at;
        rs.log.info(`订单 ${order.localId} 在交易所一直查不到，且已过签名过期时间，视为${order.status === "REJECTED" ? "未下单" : "已失效"}`);
        this.o.journal.event("order_not_found", { slug: rs.round.slug, localId: order.localId, hash: order.hash });
      }
      return;
    }
    order.notFoundCount = 0;
    if (order.ambiguousSince !== undefined && order.status === "PENDING") {
      order.ambiguousSince = undefined;
      rs.log.info(`结果不确定的订单 ${order.localId} 已在交易所查到（${u.status}），继续正常追踪`);
    }
    if (u.filledShares > order.filledShares + EPS) {
      const delta = u.filledShares - order.filledShares;
      order.filledShares = u.filledShares;
      const N = ticksPerUnit(rs.round.market.decimalPrecision);
      rs.fills.push({
        localId: order.localId,
        roundSlug: rs.round.slug,
        side: order.side,
        priceTicks: order.priceTicks,
        price: order.priceTicks / N,
        shares: delta,
        ts: at,
      });
      if (rs.phase === "DONE") rs.log.error(`⚠️ 本盘已记录结算，又收到迟到的成交 ${fmtSh(delta)} 份：报表中的本盘盈亏不含这部分，请到 predict.fun 核对`);
      const st = this.sideStates(rs, at);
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
    if (u.status === "OPEN") {
      if (order.status === "PENDING") {
        order.status = "OPEN";
      } else if (order.status !== "OPEN" && order.status !== "FILLED" && (order.finalAt ?? 0) < startedAt) {
        // 本地以为已撤/已失效，交易所却显示仍在簿上 → 恢复追踪并重新撤单
        const prev = order.status;
        order.status = "OPEN";
        order.finalAt = undefined;
        order.removedAt = undefined;
        order.settleUntil = undefined;
        order.cancelRequestedAt = undefined;
        rs.dirtySeq++;
        if (rs.phase === "HOLDING") rs.phase = "CLOSING";
        rs.log.error(`⚠️ 订单 ${order.localId} 本地已标记为 ${prev}，但交易所显示仍在簿上 → 恢复追踪${rs.phase === "CLOSING" ? "并重新撤单" : ""}`);
        this.o.journal.event("order_resurrected", { slug: rs.round.slug, localId: order.localId, prev });
      }
    } else if (isFinalStatus(u.status)) {
      if (!isFinalStatus(order.status)) {
        order.status = u.status;
        order.finalAt = at;
        if (u.status !== "FILLED" && u.status !== "REJECTED" && order.shares - order.filledShares > EPS) {
          order.settleUntil = Math.max(order.settleUntil ?? 0, at + this.cfg.timing.cancelSettleMs);
        }
      } else if (u.status === "FILLED" && order.status !== "FILLED") {
        order.status = "FILLED";
      }
    }
  }

  // —————————————————— 单个轮次 ——————————————————

  private skip(rs: RoundState, reason: string, now: number): void {
    if (rs.fills.some((f) => f.shares > EPS)) {
      // 有恢复的仓位：不挂单，但持有到结算并记录盈亏
      this.enterHolding(rs, now);
      rs.log.info(`本盘不挂单（${reason}），已有仓位持有到结算`);
      this.o.journal.event("round_skipped", { slug: rs.round.slug, reason, holding: true });
      return;
    }
    rs.phase = "SKIPPED";
    rs.doneAt = now;
    rs.log.info(`跳过本盘：${reason}`);
    this.o.journal.event("round_skipped", { slug: rs.round.slug, reason });
  }

  private enterHolding(rs: RoundState, now: number): void {
    rs.phase = "HOLDING";
    rs.holdingSince = now;
    rs.settleDeadline = Math.max(rs.round.endsAt, now) + this.cfg.timing.settlementTimeoutMin * 60_000;
  }

  private async stepRound(rs: RoundState, now: number): Promise<void> {
    const t = this.cfg.timing;
    const T = rs.round.startsAt;
    const cancelAt = T - t.cancelLeadSec * 1000;

    if (rs.phase === "WAITING") {
      if (this.stopRequested) return this.skip(rs, "程序停止", now);
      if (now >= cancelAt) return this.skip(rs, "已过挂单时间", now);
      if (now < T - t.quoteStartSec * 1000) return;
      const pause = this.o.risk.pauseReason(T);
      if (pause) return this.skip(rs, pause, now);
      const blocked = this.blockedReason(now);
      if (blocked) return this.skip(rs, blocked, now);
      const m = rs.round.market;
      if (isDead(m)) return this.skip(rs, `市场不可交易（${m.status}/${m.tradingStatus}）`, now);
      const why = strategyBlock(m);
      if (why) return this.skip(rs, why, now);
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
      if (await this.closeIfDue(rs)) return;
      await this.refreshMarket(rs, this.o.clock.now());
      if (await this.closeIfDue(rs)) return;
      await this.refreshBook(rs, this.o.clock.now());
      if (this.o.mode !== "live") await this.feedTrades(rs, this.o.clock.now());
      if (await this.closeIfDue(rs)) return;
      await this.planAndExecute(rs);
      return;
    }

    if (rs.phase === "CLOSING") return; // 由 closingPass 处理

    if (rs.phase === "HOLDING") {
      if (this.o.mode !== "live" && now - rs.holdingSince < FINAL_GRACE_MS) await this.feedTrades(rs, now);
      const st = this.sideStates(rs, now);
      const noFills = st.UP.filledShares <= EPS && st.DOWN.filledShares <= EPS;
      const settling = [...rs.orders.values()].some((o) => o.settleUntil !== undefined && now < o.settleUntil) || this.pendingFinalChecks(rs);
      if (noFills) {
        if (now - rs.holdingSince >= FINAL_GRACE_MS && !settling) return this.settle(rs, "UNRESOLVED", now);
        return;
      }
      if (now < rs.round.endsAt + 5000) return;
      if (now - rs.lastMarketCheck < t.settlementPollSec * 1000) return;
      rs.lastMarketCheck = now;
      try {
        const m = await this.o.data.getMarket(rs.round.market.id);
        rs.round.market.status = m.status;
        rs.round.market.tradingStatus = m.tradingStatus;
        if (m.winner) return this.settle(rs, m.winner, this.o.clock.now());
      } catch (err) {
        rs.log.debug(`查询结算结果失败：${(err as Error).message}`);
      }
      if (now > rs.settleDeadline) {
        rs.log.warn("等待结算超时，记为未结算");
        return this.settle(rs, "UNRESOLVED", now);
      }
    }
  }

  /** 挂单阶段到了必须撤单的时候：立即进入撤单并执行（不等下一个循环）。 */
  private async closeIfDue(rs: RoundState): Promise<boolean> {
    if (rs.phase !== "QUOTING") return true;
    if (!this.mustClose(rs, this.o.clock.now())) return false;
    this.enterClosing(rs);
    await this.stepClosing(rs, this.o.clock.now());
    return true;
  }

  private mustClose(rs: RoundState, now: number): boolean {
    const cancelAt = rs.round.startsAt - this.cfg.timing.cancelLeadSec * 1000;
    return now >= cancelAt || this.stopRequested || rs.timeChanged || mustCancel(rs.round.market) || strategyBlock(rs.round.market) !== null;
  }

  private enterClosing(rs: RoundState): void {
    if (rs.phase !== "QUOTING") return;
    rs.phase = "CLOSING";
    rs.closingSince = this.o.clock.now();
    const m = rs.round.market;
    const why = strategyBlock(m);
    rs.log.info(
      this.stopRequested
        ? "停止中：撤掉本盘全部挂单"
        : rs.timeChanged
          ? "开盘时间被调整：撤掉本盘全部挂单"
          : mustCancel(m)
            ? `市场不可交易（${m.status}/${m.tradingStatus}）：撤掉本盘全部挂单`
            : why
              ? `${why}：撤掉本盘全部挂单`
              : `开盘前 ${this.cfg.timing.cancelLeadSec}s：撤掉全部未成交挂单`,
    );
  }

  /**
   * 每个 tick 最先执行（并在处理每个盘之前再执行；后台撤单循环也会调用）：到点的盘立即进入撤单，并推进所有撤单中的盘。
   * 同一时刻只运行一份：已有一份在运行时，等待它完成。
   */
  private closingPass(): Promise<void> {
    if (this.closingInFlight) return this.closingInFlight;
    const p = this.closingPassInner().finally(() => {
      this.closingInFlight = null;
    });
    this.closingInFlight = p;
    return p;
  }

  private async closingPassInner(): Promise<void> {
    const list = [...this.rounds.values()].sort((a, b) => a.round.startsAt - b.round.startsAt);
    for (const rs of list) {
      if (rs.phase === "QUOTING" && this.mustClose(rs, this.o.clock.now())) this.enterClosing(rs);
      try {
        if (rs.phase === "CLOSING") {
          await this.stepClosing(rs, this.o.clock.now());
        } else if (rs.phase === "DONE" || rs.phase === "SKIPPED") {
          // 已结算的盘里又"复活"的订单（交易所显示仍在簿上）：直接撤掉，不改变阶段（盈亏已记录）
          const now = this.o.clock.now();
          const orphans = [...rs.orders.values()].filter(
            (o) => !isFinalStatus(o.status) && (o.orderId || o.hash) && (o.cancelRequestedAt === undefined || now - o.cancelRequestedAt > 1000),
          );
          if (orphans.length > 0) await this.executeCancels(rs, orphans, "close", now);
        }
      } catch (err) {
        rs.log.error("撤单处理出错", err);
      }
    }
  }

  private async stepClosing(rs: RoundState, now: number): Promise<void> {
    if (rs.closingBusy || rs.phase !== "CLOSING") return;
    rs.closingBusy = true;
    try {
      await this.stepClosingInner(rs, now);
    } finally {
      rs.closingBusy = false;
    }
  }

  private async stepClosingInner(rs: RoundState, now: number): Promise<void> {
    const T = rs.round.startsAt;
    if (this.o.mode !== "live") {
      await this.refreshBook(rs, now);
      await this.feedTrades(rs, now);
      now = this.o.clock.now();
    }
    const toCancel = [...rs.orders.values()].filter(
      (o) => !isFinalStatus(o.status) && (o.orderId || o.hash) && (o.cancelRequestedAt === undefined || now - o.cancelRequestedAt > 1000),
    );
    if (toCancel.length > 0) await this.executeCancels(rs, toCancel, this.stopRequested ? "stop" : "close", now);

    // 实盘兜底：直接列出交易所上该市场的挂单（完整分页）并移除本机的（含本地没记录到/结果不确定的单）
    if (this.o.broker.sweep) {
      now = this.o.clock.now();
      const interval = now < T ? 1000 : 3000;
      if (now - rs.lastSweepAt >= interval) await this.sweepRound(rs, now);
    }

    now = this.o.clock.now();
    const stillOpen = [...rs.orders.values()].filter((o) => !isFinalStatus(o.status));
    const exchangeClean = this.o.broker.sweep ? rs.cleanSeq === rs.dirtySeq : true;
    if (stillOpen.length === 0 && exchangeClean) {
      this.enterHolding(rs, now);
      const st = this.sideStates(rs, now);
      rs.log.info(
        `挂单已全部撤完 → 持有到结算：涨 ${fmtSh(st.UP.filledShares)} 份 / 跌 ${fmtSh(st.DOWN.filledShares)} 份，成本 $${(st.UP.filledCost + st.DOWN.filledCost).toFixed(2)}`,
      );
    } else if (now >= T && !rs.closingWarned) {
      rs.closingWarned = true;
      rs.log.error(
        `⚠️ 已开盘但仍未确认撤净（本地未终态 ${stillOpen.length} 笔${this.o.broker.sweep && !exchangeClean ? "，交易所清单未确认干净" : ""}），继续重试（订单签名过期时间会兜底）`,
      );
      this.o.journal.event("close_late", { slug: rs.round.slug, open: stillOpen.map((o) => o.localId) });
    }
  }

  private sweepOwnedFn(): ((hash: string) => boolean) | undefined {
    if (this.cfg.live.sweepScope === "all" || !this.o.ledger) return undefined;
    const ledger = this.o.ledger;
    return (h) => ledger.isOwned(h);
  }

  private async sweepRound(rs: RoundState, now: number): Promise<void> {
    rs.lastSweepAt = now;
    const startedSeq = rs.dirtySeq;
    try {
      const sw = await this.o.broker.sweep!(rs.round.market.id, this.sweepOwnedFn());
      const at = this.o.clock.now();
      const ids = new Set(sw.removedOrderIds.map(String));
      const hashes = new Set(sw.removedHashes.map((h) => h.toLowerCase()));
      let matched = 0;
      for (const o of rs.orders.values()) {
        const hit = (o.orderId !== undefined && ids.has(String(o.orderId))) || (o.hash !== undefined && hashes.has(o.hash.toLowerCase()));
        if (!hit) continue;
        matched++;
        if (!isFinalStatus(o.status)) this.markRemoved(rs, o, at);
      }
      const untracked = Math.max(0, Math.max(ids.size, hashes.size) - matched);
      if (untracked > 0) rs.log.warn(`兜底撤单：移除了 ${untracked} 笔本轮未追踪的本机挂单`);
      if (sw.foreign > 0 && !rs.foreignWarned) {
        rs.foreignWarned = true;
        rs.log.warn(`该市场有 ${sw.foreign} 笔不属于本程序的挂单（未处理；如需一并撤销请设 live.sweepScope: all 或手动撤单）`);
      }
      if (sw.complete && sw.remainingOwned === 0) {
        rs.cleanSeq = startedSeq;
      } else {
        rs.cleanSeq = -1;
        if (!rs.sweepWarned) {
          rs.sweepWarned = true;
          rs.log.warn(sw.complete ? `兜底撤单后仍有 ${sw.remainingOwned} 笔本机挂单在簿上，继续重试` : "交易所挂单清单未读完（分页截断），无法确认已撤净，继续重试");
        }
      }
    } catch (err) {
      rs.cleanSeq = -1;
      rs.log.warn(`兜底撤单失败：${(err as Error).message}`);
    }
  }

  private markRemoved(rs: RoundState, o: BotOrder, at: number): void {
    o.status = "CANCELLED";
    o.finalAt = at;
    o.removedAt = at;
    o.lastCheckedAt = undefined; // 下一次同步立即复查（撤单前可能已有成交在结算中）
    if (o.shares - o.filledShares > EPS) o.settleUntil = at + this.cfg.timing.cancelSettleMs;
    rs.counters.cancelled++;
  }

  private async refreshBook(rs: RoundState, now: number): Promise<void> {
    if (now - rs.lastBookFetch < this.cfg.timing.bookPollMs) return;
    rs.lastBookFetch = now;
    try {
      const b = await this.o.data.getBook(rs.round.market);
      if (b.marketId && b.marketId !== rs.round.market.id) {
        rs.log.warn(`订单簿市场编号不符（请求 ${rs.round.market.id}，返回 ${b.marketId}），丢弃`);
        return;
      }
      // 只接受更新的盘口（并发/慢请求可能先返回旧数据）
      if (!rs.book || b.fetchedAt >= rs.book.fetchedAt) rs.book = b;
    } catch (err) {
      rs.log.debug(`获取订单簿失败：${(err as Error).message}`);
    }
  }

  /** 纸面/模拟：拉取真实（或合成）成交，喂给纸面经纪商估算我方成交。 */
  private async feedTrades(rs: RoundState, now: number): Promise<void> {
    const feed = this.o.broker.feed?.bind(this.o.broker);
    if (!feed) return;
    if (rs.orders.size === 0 || !this.cfg.paper.useTrades || now - rs.lastTradesFetch < this.cfg.timing.tradesPollMs) {
      feed(rs.round.market, rs.book, []);
      return;
    }
    rs.lastTradesFetch = now;
    try {
      const trades = await this.o.data.getTrades(rs.round.market, rs.tradesAfter - 15_000);
      feed(rs.round.market, rs.book, trades);
      // 游标不越过"现在"（时间在未来的记录下次再处理）
      const cap = this.o.clock.now();
      for (const tr of trades) if (tr.ts > rs.tradesAfter) rs.tradesAfter = Math.min(tr.ts, cap);
    } catch (err) {
      rs.log.debug(`获取成交记录失败：${(err as Error).message}`);
      feed(rs.round.market, rs.book, []);
    }
  }

  // —————————————————— 敞口 ——————————————————

  private sideStates(rs: RoundState, now: number): Record<Side, SideState> {
    const out: Record<Side, SideState> = {
      UP: { filledShares: 0, filledCost: 0, lots: [], open: [] },
      DOWN: { filledShares: 0, filledCost: 0, lots: [], open: [] },
    };
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    for (const f of rs.fills) {
      const px = f.price ?? f.priceTicks / N;
      out[f.side].filledShares += f.shares;
      out[f.side].filledCost += f.shares * px;
      out[f.side].lots!.push({ priceTicks: f.priceTicks, shares: f.shares, price: px });
    }
    for (const o of rs.orders.values()) {
      const remaining = Math.max(0, o.shares - o.filledShares);
      if (remaining <= EPS) continue;
      if (!isFinalStatus(o.status)) {
        out[o.side].open.push({
          localId: o.localId,
          priceTicks: o.priceTicks,
          remaining,
          cancellable:
            o.status === "OPEN" &&
            !!o.orderId &&
            o.ambiguousSince === undefined &&
            (o.cancelRequestedAt === undefined || now - o.cancelRequestedAt > CANCEL_RETRY_MS),
          purpose: o.purpose,
        });
      } else if (o.status !== "FILLED" && o.status !== "REJECTED" && o.settleUntil !== undefined && now < o.settleUntil) {
        // 撤单后的结算确认窗口：按可能成交计入风控
        out[o.side].open.push({ localId: o.localId, priceTicks: o.priceTicks, remaining, cancellable: false, purpose: o.purpose, reserved: true });
      }
    }
    return out;
  }

  private exposure(st: SideState, N: number): Exposure {
    return {
      filled: st.filledShares,
      cost: st.filledCost,
      openShares: st.open.reduce((a, o) => a + o.remaining, 0),
      openCost: st.open.reduce((a, o) => a + (o.remaining * o.priceTicks) / N, 0),
    };
  }

  private worstOf(rs: RoundState, now: number): number {
    const st = this.sideStates(rs, now);
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    return worstCaseLoss(this.exposure(st.UP, N), this.exposure(st.DOWN, N));
  }

  /** 所有尚未结算的盘（含恢复的仓位）最坏亏损之和（各盘先取 max(0, ·)）。 */
  private totalWorst(now: number): number {
    let total = 0;
    for (const rs of this.rounds.values()) {
      if (rs.phase === "DONE" || rs.phase === "SKIPPED") continue;
      if (rs.phase === "WAITING" && rs.fills.length === 0) continue;
      total += Math.max(0, this.worstOf(rs, now));
    }
    return total;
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

  private maybeRefreshBalance(now: number): void {
    const live = this.o.live;
    if (!live || this.balanceRefreshing) return;
    const due = !this.balance || now - this.balance.at > 20_000;
    if (!due || now < this.balanceRetryAt) return;
    this.balanceRefreshing = true;
    const startedAt = now;
    live
      .usdtBalance()
      .then((v) => {
        if (Number.isFinite(v) && v >= 0) this.balance = { at: startedAt, value: v };
        else throw new Error(`余额数值异常：${String(v)}`);
      })
      .catch((err: Error) => {
        // 失败时保留旧快照（不推进快照时间，快照之后的成交继续计入占用），10 秒后再试
        this.o.log.warn(`查询 USDT 余额失败：${err.message}`);
        this.balanceRetryAt = this.o.clock.now() + 10_000;
      })
      .finally(() => {
        this.balanceRefreshing = false;
      });
  }

  /** 可用于新挂单的资金。余额在后台刷新（带超时），不阻塞主循环；快照太旧时为 0。 */
  private fundsAvailable(now: number): number {
    if (this.o.mode !== "live" || !this.o.live) return Number.POSITIVE_INFINITY;
    this.maybeRefreshBalance(now);
    const bal = this.balance;
    if (!bal || now - bal.at > BALANCE_MAX_AGE_MS) return 0;
    let reserved = 0;
    for (const rs of this.rounds.values()) {
      const N = ticksPerUnit(rs.round.market.decimalPrecision);
      for (const o of rs.orders.values()) {
        const rem = Math.max(0, o.shares - o.filledShares);
        if (rem <= EPS) continue;
        const live = !isFinalStatus(o.status);
        const settling = o.status !== "FILLED" && o.status !== "REJECTED" && o.settleUntil !== undefined && now < o.settleUntil;
        if (live || settling) reserved += (rem * o.priceTicks) / N;
      }
      // 快照前后不久的成交，其花费可能尚未反映在链上余额里
      for (const f of rs.fills) if (f.ts > bal.at - BALANCE_SETTLE_LAG_MS) reserved += f.shares * (f.price ?? f.priceTicks / N);
    }
    return Math.max(0, bal.value - this.cfg.risk.minUsdtReserve - reserved);
  }

  // —————————————————— 规划与执行 ——————————————————

  private async planAndExecute(rs: RoundState): Promise<void> {
    const now = this.o.clock.now(); // 拉取盘口之后的时间
    const p = rs.params!;
    const m = rs.round.market;
    const blocked = this.blockedReason(now);
    const bookFresh = !!rs.book && now - rs.book.fetchedAt <= this.cfg.timing.maxBookAgeMs;
    const marketFresh = now - rs.marketSeenAt <= this.marketMaxAgeMs();
    const expiresAt = this.orderExpiry(rs.round.startsAt, now);
    // 有撤单尚未确认（例如交易所回复"无需撤"、等待同步确认最终状态）时，不下任何新单
    const cancelPending = [...rs.orders.values()].some(
      (o) => !isFinalStatus(o.status) && o.cancelRequestedAt !== undefined && now - o.cancelRequestedAt <= CANCEL_RETRY_MS,
    );
    const canPlace =
      bookFresh &&
      marketFresh &&
      isTradeable(m) &&
      expiresAt !== null &&
      now >= rs.placeBlockedUntil &&
      now >= this.globalPlaceBlockedUntil &&
      !this.stopRequested &&
      !cancelPending;

    const sides = this.sideStates(rs, now);
    const thisWorst = worstCaseLoss(this.exposure(sides.UP, p.N), this.exposure(sides.DOWN, p.N));
    const totalWorst = this.totalWorst(now);
    const input: PlanInput = {
      sides,
      bestAsk: {
        UP: bookFresh ? bestAsk(rs.book, "UP", p.N) : null,
        DOWN: bookFresh ? bestAsk(rs.book, "DOWN", p.N) : null,
      },
      canPlace,
      allowNewRisk: !blocked,
      cancelAll: false,
      maxCommittedCost: this.cfg.risk.maxCostPerMarket,
      maxWorstLoss: this.o.risk.maxWorstLossFor(thisWorst, totalWorst, now),
      fundsAvailable: canPlace ? this.fundsAvailable(now) : 0,
    };
    const actions = plan(input, p);
    if (actions.length === 0) return;

    const cancels = actions.filter((a): a is Extract<PlanAction, { kind: "cancel" }> => a.kind === "cancel");
    let places = actions.filter((a): a is PlaceAction => a.kind === "place");
    if (cancels.length > 0) {
      const orders = cancels.map((c) => rs.orders.get(c.localId)).filter((o): o is BotOrder => !!o);
      const res = await this.executeCancels(rs, orders, cancels[0]!.reason, now);
      // 规划假设这些撤单都成功；只要有一笔没确认移除（失败/暂不能撤/已成交或已撤），本轮不下任何新单，
      // 下一轮按最新状态重新规划。确认移除的单在结算确认窗口内仍计入风控（发送前的最终检查会看到）。
      const confirmed = !!res && orders.every((o) => res.removed.includes(o.localId));
      if (!confirmed) places = [];
    }
    if (places.length > 0) await mapLimit(places, 4, (a) => this.executePlace(rs, a));

    const after = this.sideStates(rs, this.o.clock.now());
    let committed = after.UP.filledCost + after.DOWN.filledCost;
    for (const s of SIDES) for (const o of after[s].open) committed += (o.remaining * o.priceTicks) / p.N;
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
    const at = this.o.clock.now();
    let removed = 0;
    for (const id of res.removed) {
      const o = rs.orders.get(id);
      if (!o || isFinalStatus(o.status)) continue;
      this.markRemoved(rs, o, at);
      removed++;
    }
    if (res.noop.length > 0) {
      // 已成交/已撤/已过期：尽快同步确认最终状态（之前一直视为可能成交，不可撤）
      for (const id of res.noop) {
        const o = rs.orders.get(id);
        if (o) o.lastCheckedAt = undefined;
      }
      this.lastSync = Number.NEGATIVE_INFINITY;
    }
    for (const id of [...res.rejected, ...res.failed]) {
      const o = rs.orders.get(id);
      if (o && !isFinalStatus(o.status)) o.cancelRequestedAt = undefined;
    }
    if (removed > 0) rs.log.info(`撤单 ${removed} 笔（${CANCEL_REASON[reason] ?? reason}）`);
    if (res.rejected.length + res.failed.length > 0) rs.log.warn(`撤单未成功 ${res.rejected.length + res.failed.length} 笔，稍后重试`);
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

  /** 发送前的最终风控检查（与规划器相同口径，按最新状态逐笔复核）。返回拒绝原因或 null。 */
  private finalCheck(rs: RoundState, a: PlaceAction, now: number): string | null {
    const p = rs.params!;
    const N = p.N;
    const r = this.cfg.risk;
    if (!Number.isInteger(a.priceTicks) || a.priceTicks < 1 || a.priceTicks > N - 1) return "价格越界";
    if (!(a.shares > 0) || a.shares > r.maxSharesPerSide + EPS) return "份数越界";
    const cost = (a.shares * a.priceTicks) / N;
    if (cost > Math.max(r.maxCostPerMarket, r.maxWorstLossPerMarket) + EPS) return "单笔金额超过上限";
    if (cost < this.cfg.minOrderValueUsd - 1e-6) return "低于最小下单额";
    const ask = rs.book ? bestAsk(rs.book, a.side, N) : null;
    if (ask !== null && a.priceTicks >= ask) return "会立即成交（post-only）";
    const st = this.sideStates(rs, now);
    const ex: Record<Side, Exposure> = { UP: this.exposure(st.UP, N), DOWN: this.exposure(st.DOWN, N) };
    if (ex[a.side].filled + ex[a.side].openShares + a.shares > r.maxSharesPerSide + EPS) return "超过单边份数上限";
    const before = worstCaseLoss(ex.UP, ex.DOWN);
    const t: Record<Side, Exposure> = { UP: { ...ex.UP }, DOWN: { ...ex.DOWN } };
    t[a.side].openShares += a.shares;
    t[a.side].openCost += cost;
    const after = worstCaseLoss(t.UP, t.DOWN);
    const cap = this.o.risk.maxWorstLossFor(before, this.totalWorst(now), now);
    const blocked = this.blockedReason(now);
    if (a.purpose === "ladder") {
      if (blocked) return `禁止新增风险（${blocked}）`;
      if (after > cap + EPS) return "超过最坏亏损上限";
      const committed = ex.UP.cost + ex.UP.openCost + ex.DOWN.cost + ex.DOWN.openCost;
      if (committed + cost > r.maxCostPerMarket + EPS) return "超过每盘成本上限";
    } else if (after > (blocked ? before : Math.max(before, cap)) + EPS) {
      return "配对单会增加最坏亏损";
    }
    if (this.o.mode === "live" && cost > this.fundsAvailable(now) + EPS) return "可用资金不足";
    return null;
  }

  private placeAbortReason(rs: RoundState, order: BotOrder): string | null {
    const now = this.o.clock.now();
    if (this.stopRequested) return "程序停止中";
    if (rs.phase !== "QUOTING" || this.mustClose(rs, now)) return "已到撤单时间";
    if (this.orderExpiry(rs.round.startsAt, now) === null) return "已过下单截止时间";
    if (order.expiresAt - now < 120_000) return "订单过期时间已不足 2 分钟";
    return null;
  }

  private async executePlace(rs: RoundState, a: PlaceAction): Promise<void> {
    // 发送前用当前时间重新检查时间窗口与过期时间
    const now = this.o.clock.now();
    if (now < this.globalPlaceBlockedUntil || now < rs.placeBlockedUntil || this.stopRequested) return;
    if (rs.phase !== "QUOTING" || this.mustClose(rs, now)) return;
    const expiresAt = this.orderExpiry(rs.round.startsAt, now);
    if (expiresAt === null) return;
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    const veto = this.finalCheck(rs, a, now);
    if (veto) {
      rs.log.debug(`放弃下单 买${sideName(a.side)} ${cents(a.priceTicks, N)} × ${fmtSh(a.shares)}：${veto}`);
      this.o.journal.event("place_blocked", { slug: rs.round.slug, side: a.side, price: a.priceTicks / N, shares: a.shares, purpose: a.purpose, reason: veto });
      return;
    }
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
      r = await this.o.broker.place({
        order,
        round: rs.round,
        onSigned: (hash) => {
          // 签名后、发送前：登记订单归属（写入失败会抛错 → 不发送）
          order.hash = hash;
          this.o.ledger?.record({
            hash,
            localId: order.localId,
            slug: rs.round.slug,
            marketId: rs.round.market.id,
            side: order.side,
            price: order.priceTicks / N,
            shares: order.shares,
            expiresAt: order.expiresAt,
            createdAt: now,
          });
        },
        shouldAbort: () => this.placeAbortReason(rs, order),
      });
    } catch (err) {
      r = { ok: false, error: "exception", message: (err as Error).message, retryable: false, hash: order.hash, ambiguous: !!order.hash };
    }
    const done = this.o.clock.now();
    rs.dirtySeq++; // 订单可能已出现在簿上：之前的"已撤净"证明作废
    if (r.ok) {
      order.status = "OPEN";
      order.orderId = r.orderId;
      order.hash = r.hash;
      rs.counters.placed++;
      rs.quoted = true;
      rs.log.info(`挂单 买${sideName(a.side)} ${cents(a.priceTicks, N)} × ${fmtSh(a.shares)}（${PURPOSE_NAME[a.purpose] ?? a.purpose}）`);
      const cancelAt = rs.round.startsAt - this.cfg.timing.cancelLeadSec * 1000;
      if (r.removalLockedUntil !== undefined && r.removalLockedUntil > done) {
        const late = r.removalLockedUntil > cancelAt;
        (late ? rs.log.error : rs.log.warn).call(
          rs.log,
          `订单 ${order.localId} 被交易所加了撤单锁，至 ${fmtTime(r.removalLockedUntil, this.cfg.log.tz)}${late ? "（晚于开盘前撤单时间！）" : ""}`,
        );
        if (late) rs.placeBlockedUntil = rs.round.startsAt; // 不再往这盘加单
      }
      this.o.journal.event("place", {
        slug: rs.round.slug,
        localId: order.localId,
        orderId: r.orderId,
        hash: r.hash,
        side: a.side,
        price: a.priceTicks / N,
        shares: a.shares,
        purpose: a.purpose,
        expiresAt,
      });
      return;
    }
    const hash = r.hash ?? order.hash;
    if (r.ambiguous && hash) {
      // 结果不确定：订单可能已在簿上。按哈希继续追踪（计入挂单与风控，不会重复下同样的单），
      // 由同步查明；撤单阶段也会按哈希撤、并由兜底清理把它从交易所移除。
      order.hash = hash;
      order.ambiguousSince = done;
      rs.quoted = true;
      rs.placeBlockedUntil = Math.max(rs.placeBlockedUntil, done + 3000);
      this.lastSync = Number.NEGATIVE_INFINITY;
      rs.log.warn(`下单结果不确定（${r.error}），按订单哈希追踪：买${sideName(a.side)} ${cents(a.priceTicks, N)} × ${fmtSh(a.shares)}`);
      this.o.journal.event("place_ambiguous", { slug: rs.round.slug, localId: order.localId, hash, error: r.error, message: r.message });
      return;
    }
    order.status = "REJECTED";
    order.rejectReason = r.error;
    order.finalAt = done;
    rs.counters.rejected++;
    const code = r.error;
    if (code === "rejectedPostOnly") {
      rs.log.debug(`post-only 拒单（盘口已变化）：买${sideName(a.side)} ${cents(a.priceTicks, N)}`);
    } else if (code === "aborted" || code === "queue_timeout") {
      rs.log.debug(`未发送（${r.message}）：买${sideName(a.side)} ${cents(a.priceTicks, N)}`);
    } else if (code === "ledger_write_failed") {
      this.globalPlaceBlockedUntil = done + 60_000;
      this.o.risk.setFault("ledger", `订单账本写入失败（${r.message}）`);
      rs.log.error(`订单账本写入失败，未发送订单并停止新增风险：${r.message}`);
    } else if (code.includes("insufficient_collateral") || code.includes("not_approved") || code.includes("allowance")) {
      this.globalPlaceBlockedUntil = done + 60_000;
      rs.log.error(`下单失败：余额或授权不足（${code}）。60 秒内暂停下单。可运行 npm run approve / npm run redeem`);
    } else if (code === "create_order_market_not_trading" || code === "create_order_trading_disabled") {
      rs.placeBlockedUntil = done + 10_000;
      rs.log.warn(`市场暂不接受下单（${code}）`);
    } else if (code === "create_order_expiry_too_soon") {
      rs.placeBlockedUntil = rs.round.startsAt;
      rs.log.warn("订单过期时间太近，本盘不再下新单");
    } else if (code === "create_order_max_orders_per_market_exceeded") {
      rs.placeBlockedUntil = done + 30_000;
      rs.log.warn("本市场挂单数已达上限");
    } else if (code === "unauthorized" || code === "forbidden" || code === "no_jwt") {
      this.globalPlaceBlockedUntil = done + 60_000;
      rs.log.error(`下单被拒（${code}）：${r.message}`);
    } else {
      rs.placeBlockedUntil = done + 3000;
      rs.log.warn(`下单失败（${code}）：${r.message}`);
    }
    this.o.journal.event("place_rejected", { slug: rs.round.slug, side: a.side, price: a.priceTicks / N, shares: a.shares, error: code, message: r.message });
  }

  // —————————————————— 结算 ——————————————————

  private sideFills(rs: RoundState): Record<Side, SideFills> {
    const N = ticksPerUnit(rs.round.market.decimalPrecision);
    const out: Record<Side, SideFills> = { UP: emptySideFills(), DOWN: emptySideFills() };
    for (const f of rs.fills) {
      const px = f.price ?? f.priceTicks / N;
      const s = out[f.side];
      s.shares += f.shares;
      s.cost += f.shares * px;
      const k = priceKey(px);
      s.levels[k] = (s.levels[k] ?? 0) + f.shares;
    }
    return out;
  }

  private settle(rs: RoundState, winner: Winner | "UNRESOLVED", now: number): void {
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
    // 先计入风控（内存），再落盘；落盘失败不影响熔断计算，但会禁止新增风险
    if (pnl) this.o.risk.addSettlement(pnl.total, now);
    rs.phase = "DONE";
    rs.doneAt = now;
    this.history.push(rec);
    if (this.history.length > HISTORY_CAP) {
      this.history.splice(0, this.history.length - HISTORY_CAP);
      this.lastGuardAt = Math.min(this.lastGuardAt, this.history.length);
    }
    try {
      this.o.journal.round(rec);
    } catch (err) {
      this.o.risk.setFault("journal", `结算记录写入失败（${(err as Error).message}）`);
      rs.log.error(`⚠️ 结算记录写入失败，停止新增风险（重启后当日亏损统计会不完整）：${(err as Error).message}`);
    }

    if (hasFills) {
      const w = winner === "UNRESOLVED" ? "未结算" : winner === "TIE" ? "平局" : `${sideName(winner)}赢`;
      const avg = (f: SideFills) => (f.shares > EPS ? (f.cost / f.shares).toFixed(3) : "-");
      rs.log.info(
        `结算：${w}｜涨 ${fmtSh(fills.UP.shares)}@${avg(fills.UP)} 跌 ${fmtSh(fills.DOWN.shares)}@${avg(fills.DOWN)}` +
          (pnl
            ? `｜盈亏 ${signed(pnl.total)}（锁定价差 ${signed(pnl.locked)}，单边 ${signed(pnl.oneSided)}，失衡 ${signed(pnl.residual)}）`
            : "") +
          `｜本次运行累计 ${signed(this.o.risk.realizedPnl)}`,
      );
      if (this.o.mode === "live" && this.cfg.live.autoRedeem && this.o.live?.redeem && winner !== "UNRESOLVED") {
        const sidesToRedeem: Side[] = winner === "TIE" ? ["UP", "DOWN"] : [winner];
        const redeem = this.o.live.redeem.bind(this.o.live);
        for (const s of sidesToRedeem) {
          if (fills[s].shares <= EPS) continue;
          // 链上交易可能要等一会儿：放到后台队列依次执行，不阻塞主循环
          this.redeemQueue = this.redeemQueue.then(async () => {
            try {
              const note = await redeem(rs.round, s);
              rs.log.info(`已赎回 ${sideName(s)} 份额${note ? `（${note}）` : ""}`);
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
    this.o.log.info(`状态｜${parts.length ? parts.join("｜") : "暂无活跃盘"}｜本次运行已结算 ${this.o.risk.settled} 盘，累计 ${signed(this.o.risk.realizedPnl)}`);
  }
}

// —————————————————— 工具 ——————————————————

/** 市场已结束/永久不可交易（不会再变回可交易） */
const DEAD_STATUS = new Set(["RESOLVED", "REMOVED", "PRICE_PROPOSED", "PRICE_DISPUTED"]);

export function isTradeable(m: MarketInfo): boolean {
  return (m.tradingStatus === "OPEN" || m.tradingStatus === "MATCHING_NOT_ENABLED") && m.status !== "PAUSED" && !DEAD_STATUS.has(m.status);
}

/** 挂单期间市场进入任何不可交易状态（暂停、只能撤单、关闭、结算中、下架……）→ 撤掉全部挂单。 */
export function mustCancel(m: MarketInfo): boolean {
  return !isTradeable(m);
}

export function isDead(m: MarketInfo): boolean {
  return m.tradingStatus === "CLOSED" || DEAD_STATUS.has(m.status);
}

/** 策略前提不成立的市场：maker 收费（锁定价差会被吃掉）、撤单锁（无法保证开盘前撤单）。返回原因或 null。 */
export function strategyBlock(m: MarketInfo): string | null {
  if ((m.makerFeeBps ?? 0) > 0) return `maker 费率不为 0（${m.makerFeeBps}bps），策略的锁定价差前提不成立`;
  if (m.removalLocked) return "市场启用了撤单锁（speed bump），无法保证开盘前撤单";
  return null;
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
