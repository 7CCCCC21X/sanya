import type { Logger } from "../util/log.js";
import { PredictHttp } from "./http.js";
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

  /** 下单。非幂等：网络错误/超时/5xx 时不自动重试（结果不确定，由调用方按订单哈希追查）。 */
  async createOrder(body: unknown): Promise<ApiCreateOrderResult> {
    return (await this.http.post<ApiEnvelope<ApiCreateOrderResult>>("/v1/orders", body, { auth: true, noRetry: true })).data;
  }

  /**
   * 从订单簿移除订单（链下、免费、立即生效）。单次最多 100 个。
   * 注意：只要其中一个订单号不属于当前钱包（含不存在的），整个请求 401、一个都不撤。
   */
  async removeOrders(ids: string[]): Promise<ApiRemoveResult> {
    const res = await this.http.post<ApiRemoveResult & { data?: ApiRemoveResult }>(
      "/v1/orders/remove",
      { data: { ids } },
      { auth: true, priority: true },
    );
    return normalizeRemove(res);
  }

  /** 按订单哈希移除（单次最多 100 个）。 */
  async removeOrdersByHash(hashes: string[]): Promise<ApiRemoveResult> {
    const res = await this.http.post<ApiRemoveResult & { data?: ApiRemoveResult }>(
      "/v1/orders/remove-by-hash",
      { data: { hashes } },
      { auth: true, priority: true },
    );
    return normalizeRemove(res);
  }

  async getOrders(q: { status?: string; first?: number; after?: string } = {}) {
    return this.http.get<ApiEnvelope<ApiOrderData[]>>("/v1/orders", {
      query: { status: q.status ?? "OPEN", first: q.first ?? 150, after: q.after },
      auth: true,
    });
  }

  async getAllOpenOrders(maxPages = 10): Promise<ApiOrderData[]> {
    const out: ApiOrderData[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getOrders({ status: "OPEN", first: 150, after });
      out.push(...page.data);
      if (!page.cursor || page.data.length === 0) break;
      after = page.cursor;
    }
    return out;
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

  async getAllPositions(maxPages = 20): Promise<ApiPosition[]> {
    const out: ApiPosition[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getPositions({ first: 100, after });
      out.push(...page.data);
      if (!page.cursor || page.data.length === 0) break;
      after = page.cursor;
    }
    return out;
  }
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
