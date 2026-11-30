import type { Logger } from "../util/log.js";
import type { ApiErrorBody } from "./types.js";

export class PredictApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly trace?: string,
  ) {
    super(`${status} ${code}: ${message}${trace ? ` (trace ${trace})` : ""}`);
    this.name = "PredictApiError";
  }

  /** 请求是否"可能已被处理"：网络错误/超时、5xx、返回体无法解析。下单遇到这类错误时结果不确定。 */
  get ambiguous(): boolean {
    return this.status === 0 || this.status >= 500 || this.code === "invalid_json";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

/** 固定 60 秒滑动窗口限速 + 根据响应头的 RateLimit-Remaining/Reset 主动退让。 */
export class WindowLimiter {
  private stamps: number[] = [];
  private blockedUntil = 0;
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  async acquire(): Promise<void> {
    for (;;) {
      const now = Date.now();
      if (now < this.blockedUntil) {
        await sleep(this.blockedUntil - now);
        continue;
      }
      while (this.stamps.length > 0 && now - this.stamps[0]! >= this.windowMs) this.stamps.shift();
      if (this.stamps.length < this.limit) {
        this.stamps.push(now);
        return;
      }
      await sleep(this.windowMs - (now - this.stamps[0]!) + 5);
    }
  }

  block(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + ms);
  }

  /** 记一次请求但不等待（高优先级请求用，保证计数准确）。 */
  note(): void {
    this.stamps.push(Date.now());
  }
}

export interface HttpOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  tradingPerMinute: number;
  otherPerMinute: number;
  log: Logger;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  auth?: boolean;
  /**
   * 非幂等请求（下单）：网络错误、超时、5xx 时不自动重试——请求可能已被处理，
   * 重发同一签名订单只会得到"重复订单"，并让调用方误以为下单失败。
   */
  noRetry?: boolean;
  /** 高优先级（撤单）：不排队等自限速，超时更短，429 时快速重试。 */
  priority?: boolean;
}

/** 交易类接口：/v1/orders 及其子路径、订单簿、报价。 */
function isTradingRoute(path: string): boolean {
  return (
    path.startsWith("/v1/orders") ||
    /^\/v1\/markets\/\d+\/(orderbook|quote)/.test(path) ||
    path.startsWith("/v1/markets/quotes") ||
    path.startsWith("/v1/markets/orderbooks")
  );
}

export class PredictHttp {
  private jwt: string | undefined;
  private readonly trading: WindowLimiter;
  private readonly other: WindowLimiter;
  /** 下单/撤单 POST 每秒上限（平台 40/s，这里取 20/s） */
  private readonly orderPosts = new WindowLimiter(20, 1000);
  /** 收到 401 时的回调（实盘用于自动重新登录），返回 true 表示已刷新 JWT，可重试一次 */
  onUnauthorized?: () => Promise<boolean>;
  /** 服务器时间 − 本机时间（毫秒，来自响应头 Date，精度约 1 秒）；尚无数据时为 null */
  serverClockOffsetMs: number | null = null;

  constructor(private readonly opts: HttpOptions) {
    this.trading = new WindowLimiter(opts.tradingPerMinute, 60_000);
    this.other = new WindowLimiter(opts.otherPerMinute, 60_000);
  }

  setJwt(jwt: string | undefined): void {
    this.jwt = jwt;
  }

  hasJwt(): boolean {
    return !!this.jwt;
  }

  get baseUrl(): string {
    return this.opts.baseUrl;
  }

  get<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, opts);
  }

  post<T>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, { ...opts, body });
  }

  private async request<T>(method: "GET" | "POST", path: string, opts: RequestOptions, attempt = 0, reauthed = false): Promise<T> {
    const trading = isTradingRoute(path);
    const limiter = trading ? this.trading : this.other;
    const isOrderPost = method === "POST" && path.startsWith("/v1/orders");
    if (opts.priority) {
      limiter.note();
      if (isOrderPost) this.orderPosts.note();
    } else {
      await limiter.acquire();
      if (isOrderPost) await this.orderPosts.acquire();
    }
    const timeoutMs = opts.priority ? Math.min(this.opts.timeoutMs, 5000) : this.opts.timeoutMs;
    const maxNetRetries = opts.noRetry ? 0 : opts.priority ? 1 : 2;

    const url = new URL(this.opts.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.opts.apiKey) headers["x-api-key"] = this.opts.apiKey;
    if (opts.auth) {
      if (!this.jwt) throw new PredictApiError(401, "no_jwt", "此接口需要登录(JWT)，但尚未登录");
      headers.Authorization = `Bearer ${this.jwt}`;
    }
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyText = JSON.stringify(opts.body);
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: bodyText,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt < maxNetRetries) {
        this.opts.log.debug(`网络错误，重试 ${method} ${path}: ${(err as Error).message}`);
        await sleep(400 * (attempt + 1));
        return this.request<T>(method, path, opts, attempt + 1, reauthed);
      }
      throw new PredictApiError(0, "network_error", `${method} ${path}: ${(err as Error).message}`);
    }

    const dateHeader = res.headers.get("date");
    if (dateHeader) {
      const serverMs = Date.parse(dateHeader);
      // Date 头只到秒：服务器真实时间落在 [serverMs, serverMs+1000)，取中点
      if (Number.isFinite(serverMs)) this.serverClockOffsetMs = serverMs + 500 - Date.now();
    }
    const remaining = Number(res.headers.get("ratelimit-remaining") ?? "NaN");
    const reset = Number(res.headers.get("ratelimit-reset") ?? "NaN");
    if (Number.isFinite(remaining) && remaining <= 1 && Number.isFinite(reset)) {
      limiter.block(reset * 1000 + 100);
    }

    const text = await res.text();
    let json: unknown = undefined;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }

    if (res.ok) {
      if (json === undefined) throw new PredictApiError(res.status, "invalid_json", `${method} ${path} 返回的不是 JSON`);
      return json as T;
    }

    const errBody = (json ?? {}) as ApiErrorBody;
    const code = errBody.error ?? `http_${res.status}`;
    const message = errBody.message ?? text.slice(0, 300);

    // 429：请求未被处理，任何请求都可以安全重试
    if (res.status === 429 && attempt < 3) {
      const fullWait = (Number.isFinite(reset) ? reset : 1) * 1000 + Math.random() * 1000;
      limiter.block(fullWait);
      const waitMs = opts.priority ? 1000 + Math.random() * 500 : fullWait;
      this.opts.log.warn(`触发限速 429，${(waitMs / 1000).toFixed(1)} 秒后重试 ${method} ${path}`);
      await sleep(waitMs);
      return this.request<T>(method, path, opts, attempt + 1, reauthed);
    }
    if (res.status >= 500 && !opts.noRetry && attempt < maxNetRetries) {
      await sleep(500 * (attempt + 1));
      return this.request<T>(method, path, opts, attempt + 1, reauthed);
    }
    if (res.status === 401 && opts.auth && !reauthed && this.onUnauthorized) {
      const ok = await this.onUnauthorized().catch(() => false);
      if (ok) return this.request<T>(method, path, opts, attempt, true);
    }
    throw new PredictApiError(res.status, code, message, errBody.trace);
  }
}
