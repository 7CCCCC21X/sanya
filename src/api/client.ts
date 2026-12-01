import type { Logger } from "../util/log.js";
import { PredictHttp, type RequestOptions } from "./http.js";
import type {
  ApiCategory,
  ApiCreateOrderResult,
  ApiEnvelope,
  ApiMarket,
  ApiMatch,
  ApiOrderbook,
  ApiOrderData,
  ApiPosition,
  ApiRemoveResult,
} from "./types.js";

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  tradingPerMinute: number;
  otherPerMinute: number;
  log: Logger;
}

/** predict.fun REST API 的薄封装（只包含本程序用到的接口）。 */
export class PredictClient {
  readonly http: PredictHttp;

  constructor(opts: ClientOptions) {
    this.http = new PredictHttp(opts);
  }

  // —— 公共数据 ——

  /** 系列的轮次（每轮 = 一个分类，含一个涨跌市场）。默认 ACTIVE：未结束的轮次，按开始时间排序。 */
  async getSeriesRounds(slug: string, opts: { status?: "ACTIVE" | "ENDED"; first?: number; after?: string } = {}) {
    return this.http.get<ApiEnvelope<ApiCategory[]>>(`/v1/series/${encodeURIComponent(slug)}/rounds`, {
      query: { status: opts.status, first: opts.first ?? 20, after: opts.after },
    });
  }

  /** 翻页读取系列轮次（最多 maxPages 页）；complete=false 表示还有更多未读。 */
  async getSeriesRoundsPaged(slug: string, status: "ACTIVE" | "ENDED", maxPages: number): Promise<Paged<ApiCategory>> {
    const items: ApiCategory[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getSeriesRounds(slug, { status, first: 100, after });
      items.push(...(page.data ?? []));
      if (!page.cursor || (page.data ?? []).length === 0) return { items, complete: true };
      after = page.cursor;
    }
    return { items, complete: false };
  }

  async getMarket(id: number): Promise<ApiMarket> {
    return (await this.http.get<ApiEnvelope<ApiMarket>>(`/v1/markets/${id}`)).data;
  }

  async getOrderbook(id: number): Promise<ApiOrderbook> {
    return (await this.http.get<ApiEnvelope<ApiOrderbook>>(`/v1/markets/${id}/orderbook`)).data;
  }

  /** 公开成交记录（按 executedAt 倒序）。executedAfter 为毫秒时间戳（不含）。 */
  async getMatches(q: { marketId?: number; executedAfter?: number; first?: number; after?: string; signerAddress?: string }) {
    return this.http.get<ApiEnvelope<ApiMatch[]>>("/v1/orders/matches", {
      query: {
        marketId: q.marketId,
        executedAfter: q.executedAfter,
        first: q.first ?? 150,
        after: q.after,
        signerAddress: q.signerAddress,
      },
    });
  }

  // —— 登录 ——

  async getAuthMessage(): Promise<string> {
    return (await this.http.get<ApiEnvelope<{ message: string }>>("/v1/auth/message")).data.message;
  }

  async login(signer: string, message: string, signature: string): Promise<string> {
    const res = await this.http.post<ApiEnvelope<{ token: string }>>("/v1/auth", { signer, message, signature });
    return res.data.token;
  }

  // —— 订单（需要 JWT） ——

  /**
   * 下单。非幂等：网络错误/超时/5xx/429 都不自动重发（结果不确定的由调用方按订单哈希追查）。
   * shouldAbort 在真正发送前检查（截止时间、停机），maxQueueMs 限制排队等限流的时间。
   */
  async createOrder(body: unknown, opts: Pick<RequestOptions, "shouldAbort" | "maxQueueMs"> = {}): Promise<ApiCreateOrderResult> {
    const res = await this.http.post<ApiEnvelope<ApiCreateOrderResult>>("/v1/orders", body, {
      auth: true,
      noRetry: true,
      shouldAbort: opts.shouldAbort,
      maxQueueMs: opts.maxQueueMs,
    });
    return res.data;
  }

  /**
   * 从订单簿移除订单（链下、免费、立即生效）。单次最多 100 个。
   * 注意：只要其中一个订单号不属于当前钱包（含不存在的），整个请求 401、一个都不撤。
   */
  async removeOrders(ids: string[]): Promise<ApiRemoveResult> {
    const res = await this.http.post<ApiRemoveResult & { data?: ApiRemoveResult }>(
      "/v1/orders/remove",
      { data: { ids } },
      { auth: true, priority: true, noReauth: true },
    );
    return normalizeRemove(res);
  }

  /** 按订单哈希移除（单次最多 100 个）。 */
  async removeOrdersByHash(hashes: string[]): Promise<ApiRemoveResult> {
    const res = await this.http.post<ApiRemoveResult & { data?: ApiRemoveResult }>(
      "/v1/orders/remove-by-hash",
      { data: { hashes } },
      { auth: true, priority: true, noReauth: true },
    );
    return normalizeRemove(res);
  }

  async getOrders(q: { status?: string; first?: number; after?: string; priority?: boolean } = {}) {
    return this.http.get<ApiEnvelope<ApiOrderData[]>>("/v1/orders", {
      query: { status: q.status ?? "OPEN", first: q.first ?? 150, after: q.after },
      auth: true,
      priority: q.priority,
    });
  }

  /**
   * 列出钱包全部挂单。complete=false 表示达到页数上限仍有未读页——调用方不得据此认定"已撤净"。
   * priority：撤单兜底时使用，不排队等自限速。
   */
  async getAllOpenOrders(opts: { maxPages?: number; priority?: boolean } = {}): Promise<Paged<ApiOrderData>> {
    const items: ApiOrderData[] = [];
    let after: string | undefined;
    const maxPages = opts.maxPages ?? 40;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getOrders({ status: "OPEN", first: 150, after, priority: opts.priority });
      items.push(...(page.data ?? []));
      if (!page.cursor || (page.data ?? []).length === 0) return { items, complete: true };
      after = page.cursor;
    }
    return { items, complete: false };
  }

  async getOrderByHash(hash: string): Promise<ApiOrderData> {
    return (await this.http.get<ApiEnvelope<ApiOrderData>>(`/v1/orders/${hash}`, { auth: true })).data;
  }

  async getPositions(q: { first?: number; after?: string; marketId?: number } = {}) {
    return this.http.get<ApiEnvelope<ApiPosition[]>>("/v1/positions", {
      query: { first: q.first ?? 100, after: q.after, marketId: q.marketId },
      auth: true,
    });
  }

  /** 列出全部仓位。complete=false 表示达到页数上限仍有未读页。 */
  async getAllPositions(maxPages = 100): Promise<Paged<ApiPosition>> {
    const items: ApiPosition[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getPositions({ first: 100, after });
      items.push(...(page.data ?? []));
      if (!page.cursor || (page.data ?? []).length === 0) return { items, complete: true };
      after = page.cursor;
    }
    return { items, complete: false };
  }

  /** 某个市场的仓位（按市场过滤查询，不受账户历史仓位数量影响）。 */
  async getPositionsForMarket(marketId: number): Promise<ApiPosition[]> {
    const items: ApiPosition[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.getPositions({ first: 100, after, marketId });
      items.push(...(page.data ?? []));
      if (!page.cursor || (page.data ?? []).length === 0) break;
      after = page.cursor;
    }
    return items;
  }
}

export interface Paged<T> {
  items: T[];
  /** 是否已读完全部分页 */
  complete: boolean;
}

/** 文档示例中 removed/noop/rejected 在顶层；兼容放在 data 里的情况。 */
function normalizeRemove(res: ApiRemoveResult & { data?: ApiRemoveResult }): ApiRemoveResult {
  const r = res.removed !== undefined ? res : (res.data ?? res);
  return {
    success: r.success ?? true,
    removed: (r.removed ?? []).map(String),
    noop: (r.noop ?? []).map(String),
    rejected: (r.rejected ?? []).map(String),
  };
}
