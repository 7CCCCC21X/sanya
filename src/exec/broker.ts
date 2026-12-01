import type { BotOrder, MarketInfo, OrderStatus, RoundInfo, Trade, YesBook } from "../core/types.js";

export interface PlaceRequest {
  order: BotOrder;
  round: RoundInfo;
  /**
   * 订单签好名、发送之前调用（参数为订单哈希）。引擎在这里把订单记入本机订单账本（归属）
   * 并保存哈希，保证即使请求结果不确定也能追查。
   */
  onSigned?: (hash: string) => void;
  /** 真正发送前检查；返回原因则放弃（确定未发出）。用于下单截止时间、停机。 */
  shouldAbort?: () => string | null;
}

export type PlaceResult =
  | {
      ok: true;
      orderId: string;
      hash: string;
      /** 交易所返回的撤单锁定截止时间（毫秒；post-only 单正常不会有） */
      removalLockedUntil?: number;
    }
  | {
      ok: false;
      error: string;
      message: string;
      retryable: boolean;
      /** 已签名订单的哈希（即使失败也返回，便于按哈希追查） */
      hash?: string;
      /**
       * 结果不确定：请求可能已被交易所接受（网络错误、超时、5xx、重复订单等）。
       * 引擎必须把这类订单当作"可能在簿上"继续追踪，而不是当作被拒。
       */
      ambiguous?: boolean;
    };

export interface CancelResult {
  /** 已撤（localId） */
  removed: string[];
  /** 无需撤：已成交/已撤/已过期 */
  noop: string[];
  /** 暂时撤不了（removalLockedUntil 未到），稍后重试 */
  rejected: string[];
  /** 请求失败，稍后重试 */
  failed: string[];
}

export interface OrderUpdate {
  localId: string;
  filledShares: number;
  status: OrderStatus;
  /** 交易所订单号（下单结果不确定、事后按哈希查到时返回） */
  orderId?: string;
  /** 交易所明确表示没有这笔订单（按哈希查询 404） */
  notFound?: boolean;
}

export interface SweepResult {
  /** 是否完整读完了交易所的挂单列表（分页未截断）。为 false 时不能据此认定"已撤净"。 */
  complete: boolean;
  /** 被移除（或已不在簿上）的本机订单：交易所订单号 */
  removedOrderIds: string[];
  /** 被移除（或已不在簿上）的本机订单：订单哈希（小写） */
  removedHashes: string[];
  /** 清理后复查，本机订单仍在簿上的数量 */
  remainingOwned: number;
  /** 该市场里不属于本机的挂单数量（未动） */
  foreign: number;
}

export interface Broker {
  readonly mode: "paper" | "live";
  place(req: PlaceRequest): Promise<PlaceResult>;
  cancel(orders: BotOrder[]): Promise<CancelResult>;
  /** 拉取这些订单的最新状态（成交量、状态） */
  sync(orders: BotOrder[]): Promise<OrderUpdate[]>;
  /** 纸面模式：喂入真实行情（订单簿、成交）用于模拟成交 */
  feed?(market: MarketInfo, book: YesBook | null, trades: Trade[]): void;
  /**
   * 实盘：直接从交易所列出该市场的挂单（完整分页），移除属于本机的（isOwned 判断归属；
   * 不传则视为全部属于本机），再复查一次。用于开盘前撤单的兜底，防止任何"本地没记录到"的本机挂单留到开盘后。
   */
  sweep?(marketId: number, isOwned?: (hash: string) => boolean): Promise<SweepResult>;
  close(): Promise<void>;
}
