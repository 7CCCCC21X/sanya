/**
 * 领域类型。
 *
 * 约定：
 * - UP = 涨 = outcome indexSet 1（API 中的 "Yes" 方向）；DOWN = 跌 = indexSet 2。
 * - 价格内部一律用整数 tick 表示：ticks = price × N，N = 10^decimalPrecision（2 位精度时 N=100，1 tick = 1¢）。
 * - 订单簿按 API 的口径存放（以 UP/Yes 计价）。买 DOWN @p 在簿中显示为 Yes 卖单 @ (N - p)。
 */

export type Side = "UP" | "DOWN";
export const SIDES: readonly Side[] = ["UP", "DOWN"] as const;
export const otherSide = (s: Side): Side => (s === "UP" ? "DOWN" : "UP");
export const indexSetOf = (s: Side): 1 | 2 => (s === "UP" ? 1 : 2);
export const sideName = (s: Side): string => (s === "UP" ? "涨" : "跌");

export type Winner = Side | "TIE";

export interface MarketInfo {
  id: number;
  conditionId: string;
  /** 价格小数位：2 → 0.01 步长；3 → 0.001 步长 */
  decimalPrecision: number;
  /** taker 费率（bps）。签名订单时必须带上（maker 实际不收费）。 */
  feeRateBps: number;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  /** REGISTERED / PRICE_PROPOSED / PRICE_DISPUTED / PAUSED / UNPAUSED / RESOLVED / REMOVED */
  status: string;
  /** OPEN / MATCHING_NOT_ENABLED / CANCEL_ONLY / CLOSED */
  tradingStatus: string;
  tokenIds: Record<Side, string>;
  outcomeNames: Record<Side, string>;
  /** 结算后：赢的一边；平局为 TIE；未结算为 null */
  winner: Winner | null;
  /** maker 费率（bps）。策略前提是 maker 不收费：不为 0 时不挂单 */
  makerFeeBps?: number;
  /** 市场启用了撤单锁（speed bump）：无法保证开盘前撤单，不挂单 */
  removalLocked?: boolean;
}

export interface RoundInfo {
  categoryId: number;
  slug: string;
  seriesSlug: string;
  title: string;
  /** 5 分钟价格窗口开始（= 文档中的"开盘"），毫秒时间戳 */
  startsAt: number;
  endsAt: number;
  status: string;
  /** maker 返佣比例（bps，来自分类标签，例如 2500 = taker 费的 25%），仅用于估算 */
  makerRebateBps: number;
  market: MarketInfo;
}

export interface Level {
  ticks: number;
  shares: number;
}

/** 以 UP(Yes) 计价的订单簿。bids 价格从高到低，asks 从低到高。 */
export interface YesBook {
  marketId: number;
  /** 订单簿最后变化时间（API updateTimestampMs），没有则为抓取时间 */
  updatedAt: number;
  fetchedAt: number;
  bids: Level[];
  asks: Level[];
}

/** 一笔成交中某个 maker 被吃掉的部分，换算到 Yes 订单簿坐标。 */
export interface MakerFill {
  /** 该 maker 挂单在 Yes 订单簿中的哪一侧 */
  yesSide: "BID" | "ASK";
  yesTicks: number;
  shares: number;
}

/** 一次撮合（一个 taker 对若干 maker）。 */
export interface Trade {
  id: string;
  marketId: number;
  ts: number;
  makers: MakerFill[];
}

export type OrderStatus =
  | "PENDING" // 已发出、尚未确认
  | "OPEN"
  | "FILLED"
  | "CANCELLED"
  | "EXPIRED"
  | "INVALIDATED"
  | "REJECTED";

export const isFinalStatus = (s: OrderStatus): boolean =>
  s === "FILLED" || s === "CANCELLED" || s === "EXPIRED" || s === "INVALIDATED" || s === "REJECTED";

export type OrderPurpose = "ladder" | "pair" | "chase";

export interface BotOrder {
  localId: string;
  roundSlug: string;
  marketId: number;
  side: Side;
  priceTicks: number;
  /** 下单份数 */
  shares: number;
  /** 已成交份数 */
  filledShares: number;
  status: OrderStatus;
  purpose: OrderPurpose;
  createdAt: number;
  expiresAt: number;
  orderId?: string;
  hash?: string;
  /** 已请求撤单的时间 */
  cancelRequestedAt?: number;
  /** 进入终态的时间 */
  finalAt?: number;
  /** 最近一次向交易所/模拟器同步该订单的时间 */
  lastCheckedAt?: number;
  /** 下单结果不确定（可能已在簿上）的时间；按 hash 追踪直到查明 */
  ambiguousSince?: number;
  /** 撤单被确认移除的时间 */
  removedAt?: number;
  /**
   * 撤单确认后的"结算确认窗口"截止时间：撤单前已撮合、尚未结算的部分可能稍后才计入成交，
   * 窗口内仍把剩余份数当作"可能成交"计入挂单占用与风控，避免在其上叠加替代单。
   */
  settleUntil?: number;
  /** 连续按哈希查询返回 404 的次数 */
  notFoundCount?: number;
  rejectReason?: string;
}

export interface FillEvent {
  localId: string;
  roundSlug: string;
  side: Side;
  priceTicks: number;
  shares: number;
  ts: number;
  /** 精确成交价（0-1）。为空时用 priceTicks/N；重启恢复的仓位用其真实均价 */
  price?: number;
}
