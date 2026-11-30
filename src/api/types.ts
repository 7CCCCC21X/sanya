/** predict.fun REST API 原始返回结构（只列出本程序用到的字段）。 */

export interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  cursor?: string | null;
}

export interface ApiErrorBody {
  success: false;
  code?: number;
  error?: string;
  message?: string;
  trace?: string;
}

export interface ApiOutcome {
  indexSet: number;
  name: string;
  onChainId: string;
  status: "WON" | "LOST" | null;
}

export interface ApiMarket {
  id: number;
  conditionId: string;
  decimalPrecision: number;
  feeRateBps: number;
  makerFeeBps?: number;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  status: string;
  tradingStatus: string;
  outcomes: ApiOutcome[];
  seriesSlug?: string | null;
  categorySlug?: string;
  title?: string;
  question?: string;
  speedBump?: { delayMs: number | null; isRemovalLocked: boolean } | null;
  resolution?: ApiOutcome | null;
}

export interface ApiTag {
  id: string;
  name: string;
  makerRebateBps?: number;
}

export interface ApiCategory {
  id: number;
  slug: string;
  title: string;
  startsAt?: string | null;
  endsAt?: string | null;
  status: string;
  seriesSlug?: string | null;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  marketVariant?: string;
  markets: ApiMarket[];
  tags?: ApiTag[];
}

export interface ApiOrderbook {
  marketId: number;
  updateTimestampMs: number;
  asks: [number, number][];
  bids: [number, number][];
}

export interface ApiOrderFill {
  quoteType: "Ask" | "Bid" | string;
  amount: string;
  price: string;
  outcome: { indexSet: number; name?: string; status?: string | null };
  signer: string;
  hash: string;
}

export interface ApiMatch {
  market: { id: number; decimalPrecision?: number };
  taker: ApiOrderFill;
  amountFilled: string;
  priceExecuted: string;
  makers: ApiOrderFill[];
  transactionHash: string;
  executedAt: string;
}

export interface ApiContractOrder {
  hash: string;
  salt: string;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  expiration: string | number;
  nonce: string;
  feeRateBps: string;
  side: number;
  signatureType: number;
  signature: string;
}

export interface ApiOrderData {
  id: string;
  marketId: number;
  currency: string;
  amount: string;
  amountFilled: string;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  strategy: string;
  status: "OPEN" | "FILLED" | "EXPIRED" | "CANCELLED" | "INVALIDATED";
  order: ApiContractOrder;
}

export interface ApiCreateOrderResult {
  code: string;
  orderId: string;
  orderHash: string;
  removalLockedUntil?: string | null;
}

export interface ApiRemoveResult {
  success: boolean;
  removed: string[];
  noop: string[];
  rejected?: string[];
}

export interface ApiPosition {
  id: string;
  market: ApiMarket;
  outcome: ApiOutcome;
  amount: string;
  valueUsd: string;
  averageBuyPriceUsd?: string;
  pnlUsd?: string;
}
