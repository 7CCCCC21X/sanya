/**
 * 实盘经纪商：用官方 SDK 对订单做 EIP-712 签名，经 REST API 下单 / 撤单 / 查询。
 *
 * ⚠️ 只有在用户本人于启动时完成确认（见 confirm.ts）后才会被创建。
 * - 所有订单都是 post-only 限价买单（只做 maker，不吃单；平台对 maker 不收费）。
 * - 订单签名时带过期时间（默认早于开盘），即使程序崩溃也不会把单留到开盘后。
 * - 签名后、发送前先回调 onSigned（引擎据此登记订单归属与哈希）；结果不确定（网络错误、超时、5xx、
 *   重复订单）时返回 ambiguous，由引擎按哈希继续追踪；确定未发出（发送前中止、限流排队超时、429）
 *   时返回 notSent 语义（ambiguous=false）。
 * - 开盘前兜底（sweep）：完整分页列出交易所上该市场的挂单，只移除属于本机的，再复查一次。
 */
import {
  type ApprovalCheck,
  type ApprovalStep,
  ChainId,
  OrderBuilder,
  Side as SdkSide,
  type SignerLike,
} from "@predictdotfun/sdk";
import type { JsonRpcProvider, Wallet } from "ethers";
import type { PredictClient } from "../api/client.js";
import { PredictApiError } from "../api/http.js";
import type { ApiOrderData, ApiPosition, ApiRemoveResult } from "../api/types.js";
import { sharesToWei, ticksToWei } from "../core/book.js";
import type { BotOrder, OrderStatus } from "../core/types.js";
import type { Logger } from "../util/log.js";
import type { Clock } from "../util/time.js";
import type { Broker, CancelResult, OrderUpdate, PlaceRequest, PlaceResult, SweepResult } from "./broker.js";
import { ethersCjs } from "./ethersCjs.js";

export interface LiveOptions {
  chainId: 56 | 97;
  privateKey: string;
  /** 网页端 Predict 账户（智能钱包）地址；为空则用私钥对应的 EOA */
  predictAccount?: string;
  rpcUrl?: string;
  selfTradePrevention: "CANCEL_TAKER" | "CANCEL_MAKER" | "CANCEL_BOTH" | "NONE";
}

export const DEFAULT_RPC: Record<56 | 97, string> = {
  56: "https://bsc-dataseed.bnbchain.org/",
  97: "https://bsc-testnet-dataseed.bnbchain.org/",
};

const JWT_REFRESH_MS = 12 * 3600_000; // JWT 有效期 24 小时：12 小时后在非关键路径后台刷新
const JWT_HARD_MS = 23 * 3600_000; // 23 小时后无论如何先刷新
/** JWT 刚拿到不久又收到 401：多半不是过期（例如撤单列表里有不属于本钱包的订单号），不再重复登录 */
const RELOGIN_COOLDOWN_MS = 60_000;
const RPC_TIMEOUT_MS = 8000;
const REDEEM_TIMEOUT_MS = 120_000;
const SYNC_LOOKUP_CONCURRENCY = 6;
const SYNC_LOOKUP_BUDGET_MS = 3000;
const KNOWN_STATUS = new Set<OrderStatus>(["OPEN", "FILLED", "CANCELLED", "EXPIRED", "INVALIDATED"]);

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} 超时（${ms / 1000}s）`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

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

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const lc = (h: string | undefined | null) => (h ?? "").toLowerCase();

export class LiveBroker implements Broker {
  readonly mode = "live" as const;
  private builder!: OrderBuilder;
  private wallet!: Wallet;
  private provider: JsonRpcProvider | null = null;
  /** 下单的 maker/signer 地址（Predict 账户或 EOA） */
  signerAddress = "";
  private jwtAt = 0;
  private loggingIn: Promise<void> | null = null;

  constructor(
    private readonly client: PredictClient,
    private readonly opts: LiveOptions,
    private readonly log: Logger,
    private readonly clock: Clock,
  ) {}

  /** 只推导地址，不联网、不签名（用于确认界面展示）：下单地址（Predict 账户或 EOA）。 */
  static deriveAddress(privateKey: string, predictAccount?: string): string {
    if (predictAccount) return predictAccount;
    return new ethersCjs.Wallet(privateKey).address;
  }

  /** 私钥对应的签名钱包地址（使用 Predict 账户时即 Privy 钱包）。 */
  static deriveSignerEoa(privateKey: string): string {
    return new ethersCjs.Wallet(privateKey).address;
  }

  async init(): Promise<void> {
    const provider = new ethersCjs.JsonRpcProvider(this.opts.rpcUrl || DEFAULT_RPC[this.opts.chainId]);
    provider.pollingInterval = 300;
    this.provider = provider;
    this.wallet = new ethersCjs.Wallet(this.opts.privateKey, provider);
    const chain = this.opts.chainId === 56 ? ChainId.BnbMainnet : ChainId.BnbTestnet;
    const signer = this.wallet as unknown as SignerLike;
    this.builder = this.opts.predictAccount
      ? await OrderBuilder.make(chain, signer, { predictAccount: this.opts.predictAccount })
      : await OrderBuilder.make(chain, signer);
    this.signerAddress = this.opts.predictAccount || this.wallet.address;
    this.client.http.onUnauthorized = (failedJwt) => this.handleUnauthorized(failedJwt);
  }

  /**
   * 401 处理：若别的并发请求已经换了新 JWT，直接用新的重试；若正在登录，等它完成；
   * JWT 很新（冷却期内）说明不是过期问题，不重复登录。
   */
  private async handleUnauthorized(failedJwt: string): Promise<boolean> {
    const cur = this.client.http.currentJwt;
    if (cur && cur !== failedJwt) return true;
    if (this.loggingIn) {
      await this.loggingIn.catch(() => undefined);
      return this.client.http.currentJwt !== failedJwt;
    }
    if (this.clock.now() - this.jwtAt < RELOGIN_COOLDOWN_MS) return false;
    await this.login();
    return true;
  }

  /** 登录拿 JWT（对平台给的登录消息签名，不涉及资金）。 */
  async login(): Promise<void> {
    if (this.loggingIn) return this.loggingIn;
    this.loggingIn = (async () => {
      const message = await this.client.getAuthMessage();
      const signature = this.opts.predictAccount
        ? await this.builder.signPredictAccountMessage(message)
        : await this.wallet.signMessage(message);
      const token = await this.client.login(this.signerAddress, message, signature);
      this.client.http.setJwt(token);
      this.jwtAt = this.clock.now();
      this.log.info(`已登录 predict.fun（${short(this.signerAddress)}）`);
    })().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
  }

  /**
   * critical=true（撤单/兜底路径）：除非还没有 JWT 或已接近过期，否则不在这里登录，避免拖慢撤单。
   * 非关键路径：超过 12 小时在后台刷新（旧 JWT 仍有效，不阻塞当前请求）。
   */
  async ensureJwt(critical = false): Promise<void> {
    const age = this.clock.now() - this.jwtAt;
    if (!this.client.http.hasJwt() || age > JWT_HARD_MS) {
      await this.login();
      return;
    }
    if (!critical && age > JWT_REFRESH_MS && !this.loggingIn) {
      void this.login().catch((err: Error) => this.log.warn(`后台刷新 JWT 失败：${err.message}`));
    }
  }

  /** USDT 余额（链上读取，带超时）。 */
  async usdtBalance(): Promise<number> {
    const wei = await withTimeout(this.builder.balanceOf("USDT"), RPC_TIMEOUT_MS, "查询 USDT 余额");
    return Number(wei / 10n ** 12n) / 1e6;
  }

  /** 买单所需的授权步骤（按市场类型组合去重）及是否已满足。 */
  async checkTradeApprovals(kinds: { isNegRisk: boolean; isYieldBearing: boolean }[]): Promise<ApprovalCheck[]> {
    const seen = new Set<string>();
    const steps: ApprovalStep[] = [];
    for (const k of kinds) {
      for (const st of this.builder.getApprovalSteps({ operation: "TRADE", isNegRisk: k.isNegRisk, isYieldBearing: k.isYieldBearing, side: SdkSide.BUY })) {
        if (seen.has(st.id)) continue;
        seen.add(st.id);
        steps.push(st);
      }
    }
    return withTimeout(this.builder.checkApprovals(steps), 20_000, "查询授权");
  }

  async runApprovals(steps: ApprovalStep[]): Promise<boolean> {
    const report = await this.builder.runApprovals(steps, {
      onProgress: ({ step, status }) => this.log.info(`授权 ${step.label} (${step.id}): ${status}`),
    });
    return report.success;
  }

  /** 赎回（链上交易）。等待最多 2 分钟；超时只是不再等待，交易可能仍会上链。 */
  async redeem(p: { conditionId: string; indexSet: 1 | 2; isNegRisk: boolean; isYieldBearing: boolean; amountWei: bigint }) {
    return withTimeout(
      this.builder.redeemPositions({
        conditionId: p.conditionId,
        indexSet: p.indexSet,
        isNegRisk: p.isNegRisk,
        isYieldBearing: p.isYieldBearing,
        amount: p.amountWei,
      }),
      REDEEM_TIMEOUT_MS,
      "赎回交易",
    );
  }

  /** 当前账户在指定市场的仓位（逐个市场查询，不受账户历史仓位数量影响）。 */
  async positionsForMarkets(marketIds: Iterable<number>): Promise<ApiPosition[]> {
    await this.ensureJwt();
    const out: ApiPosition[] = [];
    await mapLimit([...new Set(marketIds)], 4, async (id) => {
      const ps = await this.client.getPositionsForMarket(id);
      for (const p of ps) if (Number(p.market?.id) === id && BigInt(p.amount || "0") > 0n) out.push(p);
    });
    return out;
  }

  async place({ order, round, onSigned, shouldAbort }: PlaceRequest): Promise<PlaceResult> {
    const m = round.market;
    let hash: string | undefined;
    try {
      const pre = shouldAbort?.();
      if (pre) return { ok: false, error: "aborted", message: pre, retryable: false };
      await this.ensureJwt();
      const priceWei = ticksToWei(order.priceTicks, m.decimalPrecision);
      const qtyWei = sharesToWei(order.shares);
      const amounts = this.builder.getLimitOrderAmounts({ side: SdkSide.BUY, pricePerShareWei: priceWei, quantityWei: qtyWei });
      if (amounts.pricePerShare !== priceWei) {
        return { ok: false, error: "price_truncated", message: "SDK 截断了价格精度，放弃下单", retryable: false };
      }
      if (amounts.takerAmount !== qtyWei) {
        return { ok: false, error: "quantity_truncated", message: "SDK 截断了下单份数（有效数字过多），放弃下单", retryable: false };
      }
      const built = this.builder.buildOrder("LIMIT", {
        side: SdkSide.BUY,
        tokenId: m.tokenIds[order.side],
        makerAmount: amounts.makerAmount,
        takerAmount: amounts.takerAmount,
        feeRateBps: m.feeRateBps,
        expiresAt: new Date(order.expiresAt),
      });
      const typed = this.builder.buildTypedData(built, { isNegRisk: m.isNegRisk, isYieldBearing: m.isYieldBearing });
      const signed = await this.builder.signTypedDataOrder(typed);
      const signedHash = this.builder.buildTypedDataHash(typed);
      try {
        onSigned?.(signedHash);
      } catch (e) {
        // 无法登记订单归属（例如磁盘写入失败）：不发送
        return { ok: false, error: "ledger_write_failed", message: (e as Error).message, retryable: false };
      }
      hash = signedHash;
      const body: Record<string, unknown> = {
        data: {
          order: { ...signed, hash },
          pricePerShare: amounts.pricePerShare.toString(),
          strategy: "LIMIT",
          isPostOnly: true,
          ...(this.opts.selfTradePrevention !== "NONE" ? { selfTradePrevention: this.opts.selfTradePrevention } : {}),
        },
      };
      const res = await this.client.createOrder(body, { shouldAbort, maxQueueMs: 3000 });
      const orderId = res?.orderId !== undefined && res?.orderId !== null ? String(res.orderId) : "";
      if (!orderId || orderId === "undefined") {
        // 201 但没有订单号：订单可能已在簿上 → 按哈希追踪
        return { ok: false, error: "missing_order_id", message: "下单响应缺少 orderId", retryable: false, hash, ambiguous: true };
      }
      if (res.orderHash && lc(res.orderHash) !== lc(hash)) {
        this.log.warn(`下单响应的订单哈希与本地签名不一致（本地 ${hash}，响应 ${res.orderHash}），以本地签名为准追踪`);
      }
      const lockedUntil = res.removalLockedUntil ? Date.parse(res.removalLockedUntil) : NaN;
      return { ok: true, orderId, hash, removalLockedUntil: Number.isFinite(lockedUntil) ? lockedUntil : undefined };
    } catch (err) {
      if (err instanceof PredictApiError) {
        if (err.notSent) {
          return { ok: false, error: err.code, message: err.message, retryable: err.status === 429 || err.code === "queue_timeout", hash, ambiguous: false };
        }
        const ambiguous = err.ambiguous || err.code === "create_order_duplicate_order";
        return { ok: false, error: err.code, message: err.message, retryable: false, hash, ambiguous: ambiguous && !!hash };
      }
      // 签名前的本地异常不会有订单发出；签名后才出现的异常结果不确定
      return { ok: false, error: "exception", message: (err as Error).message, retryable: false, hash, ambiguous: !!hash };
    }
  }

  private classify(batch: BotOrder[], r: ApiRemoveResult, res: CancelResult): void {
    const has = (list: string[], o: BotOrder) => {
      const keys = new Set([String(o.orderId ?? ""), lc(o.hash)].filter(Boolean));
      return list.some((x) => keys.has(String(x)) || keys.has(lc(String(x))));
    };
    for (const o of batch) {
      if (has(r.removed, o)) res.removed.push(o.localId);
      else if (has(r.noop, o)) res.noop.push(o.localId);
      else if (has(r.rejected ?? [], o)) res.rejected.push(o.localId);
      else res.failed.push(o.localId);
    }
  }

  /** 按哈希撤；整批 401 时逐个撤以隔离问题订单（单个 401 时若 JWT 已不新，尝试重新登录后重试一次）。 */
  private async removeByHash(batch: BotOrder[], res: CancelResult, isolate = true): Promise<void> {
    if (batch.length === 0) return;
    try {
      this.classify(batch, await this.client.removeOrdersByHash(batch.map((o) => o.hash!)), res);
    } catch (err) {
      const is401 = err instanceof PredictApiError && err.status === 401;
      if (is401 && isolate && batch.length > 1) {
        for (const o of batch) await this.removeByHash([o], res, false);
        return;
      }
      if (is401 && batch.length === 1) {
        const used = this.client.http.currentJwt ?? "";
        if (await this.handleUnauthorized(used).catch(() => false)) {
          try {
            this.classify(batch, await this.client.removeOrdersByHash([batch[0]!.hash!]), res);
            return;
          } catch {
            // 落到下面记为失败
          }
        }
      }
      this.log.warn(`按哈希撤单失败（${batch.length} 笔）：${(err as Error).message}`);
      for (const o of batch) res.failed.push(o.localId);
    }
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    try {
      await this.ensureJwt(true);
    } catch (err) {
      this.log.warn(`撤单前登录失败：${(err as Error).message}`);
      for (const o of orders) res.failed.push(o.localId);
      return res;
    }
    const withId = orders.filter((o) => o.orderId);
    const hashOnly = orders.filter((o) => !o.orderId && o.hash);
    for (const o of orders) if (!o.orderId && !o.hash) res.failed.push(o.localId);
    for (const batch of chunks(withId, 100)) {
      try {
        this.classify(batch, await this.client.removeOrders(batch.map((o) => String(o.orderId))), res);
      } catch (err) {
        if (err instanceof PredictApiError && err.status === 401) {
          // 整批被拒（可能含不属于本钱包/不存在的订单号，或 JWT 失效）→ 改按哈希，逐个隔离
          this.log.warn("按订单号撤单整批被拒（401），改为按订单哈希撤单");
          await this.removeByHash(batch.filter((o) => o.hash), res);
          for (const o of batch) if (!o.hash) res.failed.push(o.localId);
        } else {
          this.log.warn(`撤单请求失败：${(err as Error).message}`);
          for (const o of batch) res.failed.push(o.localId);
        }
      }
    }
    for (const batch of chunks(hashOnly, 100)) await this.removeByHash(batch, res);
    return res;
  }

  /** 列出交易所上该市场的挂单（完整分页），移除属于本机的，再复查。 */
  async sweep(marketId: number, isOwned?: (hash: string) => boolean): Promise<SweepResult> {
    await this.ensureJwt(true);
    const owns = (o: ApiOrderData) => !isOwned || isOwned(lc(o.order?.hash));
    const list1 = await this.client.getAllOpenOrders({ priority: true });
    const inMarket = list1.items.filter((o) => Number(o.marketId) === marketId);
    const owned = inMarket.filter(owns);
    const foreign = inMarket.length - owned.length;
    if (owned.length === 0) {
      return { complete: list1.complete, removedOrderIds: [], removedHashes: [], remainingOwned: 0, foreign };
    }
    for (const batch of chunks(owned, 100)) {
      try {
        await this.client.removeOrders(batch.map((o) => String(o.id)));
      } catch (err) {
        this.log.warn(`兜底撤单失败（市场 ${marketId}）：${(err as Error).message}，改按哈希`);
        for (const o of batch) {
          try {
            await this.client.removeOrdersByHash([o.order.hash]);
          } catch (e) {
            this.log.warn(`兜底按哈希撤单失败 ${o.order.hash}：${(e as Error).message}`);
          }
        }
      }
    }
    // 复查：仍在簿上的本机挂单
    const list2 = await this.client.getAllOpenOrders({ priority: true });
    const still = list2.items.filter((o) => Number(o.marketId) === marketId && owns(o));
    const stillIds = new Set(still.map((o) => String(o.id)));
    const gone = owned.filter((o) => !stillIds.has(String(o.id)));
    return {
      complete: list1.complete && list2.complete,
      removedOrderIds: gone.map((o) => String(o.id)),
      removedHashes: gone.map((o) => lc(o.order?.hash)),
      remainingOwned: still.length,
      foreign,
    };
  }

  /** 交易所订单记录 → 本地更新。身份（市场、哈希）对不上或数量无法解析时返回 null（本次不更新，视为未知）。 */
  private toUpdate(o: BotOrder, api: ApiOrderData): OrderUpdate | null {
    const status = api.status as OrderStatus;
    if (!KNOWN_STATUS.has(status)) {
      this.log.debug(`订单 ${o.localId} 返回未知状态 ${String(api.status)}，忽略本次`);
      return null;
    }
    if (api.marketId !== undefined && api.marketId !== null && Number(api.marketId) !== o.marketId) {
      this.log.warn(`订单 ${o.localId} 的交易所记录市场不符（本地 ${o.marketId}，返回 ${String(api.marketId)}），忽略本次`);
      return null;
    }
    if (o.hash && api.order?.hash && lc(api.order.hash) !== lc(o.hash)) {
      this.log.warn(`订单 ${o.localId} 的交易所记录哈希不符，忽略本次`);
      return null;
    }
    const filled = status === "FILLED" ? o.shares : filledShares(o.shares, api);
    if (filled === null) {
      this.log.warn(`订单 ${o.localId} 的成交数量无法解析（amount=${String(api.amount)}, amountFilled=${String(api.amountFilled)}），忽略本次`);
      return null;
    }
    return {
      localId: o.localId,
      // 交易所报告"完全成交"即视为全部成交
      filledShares: filled,
      status,
      orderId: api.id !== undefined && api.id !== null ? String(api.id) : undefined,
    };
  }

  async sync(orders: BotOrder[]): Promise<OrderUpdate[]> {
    if (orders.length === 0) return [];
    await this.ensureJwt();
    const open = await this.client.getAllOpenOrders();
    const byId = new Map<string, ApiOrderData>();
    const byHash = new Map<string, ApiOrderData>();
    for (const o of open.items) {
      byId.set(String(o.id), o);
      if (o.order?.hash) byHash.set(lc(o.order.hash), o);
    }
    const out: OrderUpdate[] = [];
    const missing: BotOrder[] = [];
    for (const o of orders) {
      const api = (o.orderId && byId.get(String(o.orderId))) || (o.hash && byHash.get(lc(o.hash))) || undefined;
      if (api) {
        const u = this.toUpdate(o, api);
        if (u) out.push(u);
      } else if (o.hash) missing.push(o);
    }
    // 不在挂单列表中的：并发按哈希查询（总时间预算内，查不完的下次再查）
    const deadline = Date.now() + SYNC_LOOKUP_BUDGET_MS;
    await mapLimit(missing, SYNC_LOOKUP_CONCURRENCY, async (o) => {
      if (Date.now() > deadline) return;
      try {
        const u = this.toUpdate(o, await this.client.getOrderByHash(o.hash!));
        if (u) out.push(u);
      } catch (err) {
        if (err instanceof PredictApiError && err.status === 404) {
          out.push({ localId: o.localId, filledShares: o.filledShares, status: o.status, notFound: true });
        } else {
          this.log.debug(`查询订单 ${o.hash} 失败: ${(err as Error).message}`);
        }
      }
    });
    return out;
  }

  async close(): Promise<void> {
    try {
      this.provider?.destroy();
    } catch {
      // 忽略
    }
    this.provider = null;
  }
}

/**
 * 已成交份数 = 下单份数 × amountFilled / amount（与单位无关）。
 * 数量缺失/非整数/为负/成交量大于下单量时返回 null（无法解释的数据不能当作"0 成交"）。
 */
export function filledShares(orderShares: number, api: Pick<ApiOrderData, "amount" | "amountFilled">): number | null {
  try {
    const amount = BigInt(api.amount);
    const filled = BigInt(api.amountFilled);
    if (amount <= 0n || filled < 0n || filled > amount) return null;
    const ratioMicro = (filled * 1_000_000n) / amount;
    return Math.min(orderShares, (orderShares * Number(ratioMicro)) / 1e6);
  } catch {
    return null;
  }
}

export const short = (addr: string) => (addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr);
