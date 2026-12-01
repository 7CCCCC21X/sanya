import { performance } from "node:perf_hooks";
import type { Logger } from "../util/log.js";
import type { ApiErrorBody } from "./types.js";

export class PredictApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly trace?: string,
    /** 确定没有发出（发送前被中止、限流排队超时、429 未受理） */
    readonly notSent = false,
  ) {
    super(`${status} ${code}: ${message}${trace ? ` (trace ${trace})` : ""}`);
    this.name = "PredictApiError";
  }

  /** 请求是否"可能已被处理"：网络错误/超时、5xx、返回体无法解析。下单遇到这类错误时结果不确定。 */
  get ambiguous(): boolean {
    if (this.notSent) return false;
    return this.status === 0 || this.status >= 500 || this.code === "invalid_json";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** 限流退让的上限：无论响应头写什么，最多等 60 秒（防止异常/时间戳格式的值把请求冻结） */
export const MAX_BACKOFF_MS = 60_000;

/**
 * 解析 RateLimit-Reset / Retry-After 为"还需等待的毫秒数"，统一钳位到 [0, 60s]。
 * 兼容：相对秒数（平台文档的格式）、Unix 秒/毫秒时间戳、HTTP 日期；空值、负数、非法值返回 null。
 */
export function parseResetMs(raw: string | null | undefined, nowMs = Date.now()): number | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (s.length === 0) return null;
  const v = Number(s);
  if (!Number.isFinite(v)) {
    const d = Date.parse(s);
    return Number.isFinite(d) ? clamp(d - nowMs, 0, MAX_BACKOFF_MS) : null;
  }
  if (v < 0) return null;
  let ms: number;
  if (v > 1e12) ms = v - nowMs; // Unix 毫秒
  else if (v > 1e9) ms = v * 1000 - nowMs; // Unix 秒
  else ms = v * 1000; // 相对秒数
  return clamp(ms, 0, MAX_BACKOFF_MS);
}

/** 固定窗口内的请求计数（单调时钟，不受系统校时影响）+ 根据响应头主动退让。 */
export class WindowLimiter {
  private stamps: number[] = [];
  private head = 0;
  private blockedUntil = 0;
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly nowFn: () => number = () => performance.now(),
  ) {}

  private prune(now: number): void {
    while (this.head < this.stamps.length && now - this.stamps[this.head]! >= this.windowMs) this.head++;
    if (this.head > 256 && this.head * 2 > this.stamps.length) {
      this.stamps = this.stamps.slice(this.head);
      this.head = 0;
    }
  }

  get inWindow(): number {
    this.prune(this.nowFn());
    return this.stamps.length - this.head;
  }

  /**
   * 等待一个额度。需要等待的总时间超过 maxWaitMs，或 shouldStop() 为真时放弃并返回 false。
   * 每次最多睡 1 秒，以便及时响应 shouldStop。
   */
  async acquire(opts: { maxWaitMs?: number; shouldStop?: () => boolean } = {}): Promise<boolean> {
    const start = this.nowFn();
    for (;;) {
      if (opts.shouldStop?.()) return false;
      const now = this.nowFn();
      this.prune(now);
      let waitMs = 0;
      if (now < this.blockedUntil) waitMs = this.blockedUntil - now;
      else if (this.stamps.length - this.head >= this.limit) waitMs = this.windowMs - (now - this.stamps[this.head]!) + 5;
      else {
        this.stamps.push(now);
        return true;
      }
      if (opts.maxWaitMs !== undefined && now - start + waitMs > opts.maxWaitMs) return false;
      await sleep(Math.min(waitMs, 1000));
    }
  }

  block(ms: number): void {
    const d = clamp(ms, 0, MAX_BACKOFF_MS);
    this.blockedUntil = Math.max(this.blockedUntil, this.nowFn() + d);
  }

  /** 记一次请求但不等待（高优先级请求用，保证计数准确）。 */
  note(): void {
    const now = this.nowFn();
    this.prune(now);
    this.stamps.push(now);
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
   * 非幂等请求（下单）：一旦可能已发出（网络错误、超时、5xx），绝不自动重发；
   * 429 也不重发（交回调用方按最新状态重新决定）。
   */
  noRetry?: boolean;
  /** 高优先级（撤单）：不排队等自限速，超时更短，429 时快速重试。 */
  priority?: boolean;
  /** 收到 401 时不触发重新登录（由调用方自己降级处理，例如撤单改按哈希） */
  noReauth?: boolean;
  /** 排队等限流额度最多等多久；超过则放弃（确定未发出） */
  maxQueueMs?: number;
  /** 每次真正发送前检查；返回原因字符串则放弃（确定未发出）。用于截止时间、停机。 */
  shouldAbort?: () => string | null;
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

function headerNumber(v: string | null): number | null {
  if (v === null || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class PredictHttp {
  private jwt: string | undefined;
  private readonly trading: WindowLimiter;
  private readonly other: WindowLimiter;
  /** 下单/撤单 POST 每秒上限（平台 40/s，这里取 20/s） */
  private readonly orderPosts = new WindowLimiter(20, 1000);
  private readonly clockSamples: number[] = [];
  /**
   * 收到 401 时的回调（实盘用于自动重新登录）。参数是这次请求所用的 JWT，
   * 便于判断是否已被别的并发请求刷新过。返回 true 表示可用新 JWT 重试一次。
   */
  onUnauthorized?: (failedJwt: string) => Promise<boolean>;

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

  get currentJwt(): string | undefined {
    return this.jwt;
  }

  get baseUrl(): string {
    return this.opts.baseUrl;
  }

  /** 服务器时间 − 本机时间（毫秒），取最近若干个响应头 Date 样本的中位数；尚无数据为 null。 */
  get serverClockOffsetMs(): number | null {
    if (this.clockSamples.length === 0) return null;
    const s = [...this.clockSamples].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)]!;
  }

  private recordDate(dateHeader: string | null, receivedAt: number): void {
    if (!dateHeader) return;
    const serverMs = Date.parse(dateHeader);
    if (!Number.isFinite(serverMs)) return;
    // Date 头只到秒：服务器真实时间落在 [serverMs, serverMs+1000)，取中点
    this.clockSamples.push(serverMs + 500 - receivedAt);
    if (this.clockSamples.length > 21) this.clockSamples.shift();
  }

  get<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, opts);
  }

  post<T>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, { ...opts, body });
  }

  private notSent(code: string, message: string): PredictApiError {
    return new PredictApiError(0, code, message, undefined, true);
  }

  private async request<T>(method: "GET" | "POST", path: string, opts: RequestOptions, attempt = 0, reauthed = false): Promise<T> {
    const trading = isTradingRoute(path);
    const limiter = trading ? this.trading : this.other;
    const isOrderPost = method === "POST" && path.startsWith("/v1/orders");
    const abortReason = () => opts.shouldAbort?.() ?? null;
    if (opts.priority) {
      limiter.note();
      if (isOrderPost) this.orderPosts.note();
    } else {
      const shouldStop = () => abortReason() !== null;
      if (!(await limiter.acquire({ maxWaitMs: opts.maxQueueMs, shouldStop }))) {
        throw this.notSent(abortReason() ? "aborted" : "queue_timeout", `${method} ${path}: ${abortReason() ?? "限流排队超时"}`);
      }
      if (isOrderPost && !(await this.orderPosts.acquire({ maxWaitMs: opts.maxQueueMs, shouldStop }))) {
        throw this.notSent(abortReason() ? "aborted" : "queue_timeout", `${method} ${path}: ${abortReason() ?? "限流排队超时"}`);
      }
    }
    const reason = abortReason();
    if (reason) throw this.notSent("aborted", `${method} ${path}: ${reason}`);

    const timeoutMs = opts.priority ? Math.min(this.opts.timeoutMs, 5000) : this.opts.timeoutMs;
    const maxNetRetries = opts.noRetry ? 0 : opts.priority ? 1 : 2;
    const url = new URL(this.opts.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.opts.apiKey) headers["x-api-key"] = this.opts.apiKey;
    const usedJwt = this.jwt;
    if (opts.auth) {
      if (!usedJwt) throw new PredictApiError(401, "no_jwt", "此接口需要登录(JWT)，但尚未登录", undefined, true);
      headers.Authorization = `Bearer ${usedJwt}`;
    }
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyText = JSON.stringify(opts.body);
    }

    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: bodyText,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      // 读取响应体也可能超时/断流：与请求本身一起处理
      text = await res.text();
    } catch (err) {
      if (attempt < maxNetRetries) {
        this.opts.log.debug(`网络错误，重试 ${method} ${path}: ${(err as Error).message}`);
        await sleep(400 * (attempt + 1));
        return this.request<T>(method, path, opts, attempt + 1, reauthed);
      }
      throw new PredictApiError(0, "network_error", `${method} ${path}: ${(err as Error).message}`);
    }
    this.recordDate(res.headers.get("date"), Date.now());

    const resetMs = parseResetMs(res.headers.get("ratelimit-reset"));
    const remaining = headerNumber(res.headers.get("ratelimit-remaining"));
    if (remaining !== null && remaining <= 1 && resetMs !== null) limiter.block(resetMs + 100);

    let json: unknown = undefined;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    const obj = (json && typeof json === "object" ? json : {}) as ApiErrorBody & Record<string, unknown>;

    if (res.ok) {
      if (json === undefined) throw new PredictApiError(res.status, "invalid_json", `${method} ${path} 返回的不是 JSON`);
      if (obj.success === false) {
        throw new PredictApiError(res.status, String(obj.error ?? "api_failure"), String(obj.message ?? "success=false"), obj.trace);
      }
      return json as T;
    }

    const code = obj.error ?? `http_${res.status}`;
    const message = obj.message ?? text.slice(0, 300);

    if (res.status === 429) {
      // 429：请求未被处理
      const waitMs = (parseResetMs(res.headers.get("retry-after")) ?? resetMs ?? 1000) + Math.random() * 500;
      limiter.block(waitMs);
      if (opts.noRetry || attempt >= 3) throw new PredictApiError(429, code, message, obj.trace, true);
      const pause = opts.priority ? 1000 + Math.random() * 500 : 0; // 普通请求下一次 acquire 会等到退让结束
      this.opts.log.warn(`触发限速 429，${((opts.priority ? pause : waitMs) / 1000).toFixed(1)} 秒后重试 ${method} ${path}`);
      if (pause > 0) await sleep(pause);
      return this.request<T>(method, path, opts, attempt + 1, reauthed);
    }
    if (res.status >= 500 && attempt < maxNetRetries) {
      await sleep(500 * (attempt + 1));
      return this.request<T>(method, path, opts, attempt + 1, reauthed);
    }
    if (res.status === 401 && opts.auth && !reauthed && !opts.noReauth && this.onUnauthorized) {
      const ok = await this.onUnauthorized(usedJwt ?? "").catch(() => false);
      if (ok) return this.request<T>(method, path, opts, attempt, true);
    }
    throw new PredictApiError(res.status, code, message, obj.trace);
  }
}
