import type { BotOrder, MarketInfo, OrderStatus, RoundInfo, Trade, YesBook } from "../core/types.js";

export interface PlaceRequest {
  order: BotOrder;
  round: RoundInfo;
}

export type PlaceResult =
  | { ok: true; orderId: string; hash: string }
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
  /** 被移除的交易所订单号 */
  removedOrderIds: string[];
  /** 仍未能移除的挂单数 */
  remaining: number;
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
   * 实盘：直接从交易所列出该市场所有挂单并全部移除（不依赖本地记录），
   * 用于开盘前撤单的兜底，防止任何"本地没记录到"的挂单留到开盘后。
   */
  sweep?(marketId: number): Promise<SweepResult>;
  close(): Promise<void>;
}
