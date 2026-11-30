import type { BotOrder, MarketInfo, OrderStatus, RoundInfo, Trade, YesBook } from "../core/types.js";

export interface PlaceRequest {
  order: BotOrder;
  round: RoundInfo;
}

export type PlaceResult =
  | { ok: true; orderId: string; hash: string }
  | { ok: false; error: string; message: string; retryable: boolean };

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
}

export interface Broker {
  readonly mode: "paper" | "live";
  place(req: PlaceRequest): Promise<PlaceResult>;
  cancel(orders: BotOrder[]): Promise<CancelResult>;
  /** 拉取这些订单的最新状态（成交量、状态） */
  sync(orders: BotOrder[]): Promise<OrderUpdate[]>;
  /** 纸面模式：喂入真实行情（订单簿、成交）用于模拟成交 */
  feed?(market: MarketInfo, book: YesBook | null, trades: Trade[]): void;
  close(): Promise<void>;
}
