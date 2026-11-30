/**
 * 实盘经纪商：用官方 SDK 对订单做 EIP-712 签名，经 REST API 下单 / 撤单 / 查询。
 *
 * ⚠️ 只有在用户本人于启动时完成确认（见 confirm.ts）后才会被创建。
 * - 所有订单都是 post-only 限价买单（只做 maker，不吃单；平台对 maker 不收费）。
 * - 订单签名时带过期时间（默认早于开盘），即使程序崩溃也不会把单留到开盘后。
 * - 下单结果不确定（网络错误、超时、5xx、重复订单）时，返回已签名订单的哈希，
 *   由引擎按哈希继续追踪；开盘前撤单时还会直接从交易所列出该市场所有挂单全部移除（sweep）。
 */
import {
  type ApprovalCheck,
  type ApprovalStep,
  ChainId,
  OrderBuilder,
  Side as SdkSide,
  type SignerLike,
} from "@predictdotfun/sdk";
import type { Wallet } from "ethers";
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

const DEFAULT_RPC: Record<56 | 97, string> = {
  56: "https://bsc-dataseed.bnbchain.org/",
  97: "https://bsc-testnet-dataseed.bnbchain.org/",
};

const JWT_REFRESH_MS = 12 * 3600_000; // JWT 有效期 24 小时，12 小时刷新一次
/** JWT 刚拿到不久又收到 401：多半不是过期（例如撤单列表里有不属于本钱包的订单号），不再重复登录 */
const RELOGIN_COOLDOWN_MS = 60_000;
const RPC_TIMEOUT_MS = 8000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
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

export class LiveBroker implements Broker {
  readonly mode = "live" as const;
  private builder!: OrderBuilder;
  private wallet!: Wallet;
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

  /** 只推导地址，不联网、不签名（用于确认界面展示）。 */
  static deriveAddress(privateKey: string, predictAccount?: string): string {
    if (predictAccount) return predictAccount;
    return new ethersCjs.Wallet(privateKey).address;
  }

  async init(): Promise<void> {
    const provider = new ethersCjs.JsonRpcProvider(this.opts.rpcUrl || DEFAULT_RPC[this.opts.chainId]);
    provider.pollingInterval = 300;
    this.wallet = new ethersCjs.Wallet(this.opts.privateKey, provider);
    const chain = this.opts.chainId === 56 ? ChainId.BnbMainnet : ChainId.BnbTestnet;
    const signer = this.wallet as unknown as SignerLike;
    this.builder = this.opts.predictAccount
      ? await OrderBuilder.make(chain, signer, { predictAccount: this.opts.predictAccount })
      : await OrderBuilder.make(chain, signer);
    this.signerAddress = this.opts.predictAccount || this.wallet.address;
    this.client.http.onUnauthorized = async () => {
      if (this.clock.now() - this.jwtAt < RELOGIN_COOLDOWN_MS) return false;
      await this.login();
      return true;
    };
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

  async ensureJwt(): Promise<void> {
    if (!this.client.http.hasJwt() || this.clock.now() - this.jwtAt > JWT_REFRESH_MS) await this.login();
  }

  /** USDT 余额（链上读取，带超时）。 */
  async usdtBalance(): Promise<number> {
    const wei = await withTimeout(this.builder.balanceOf("USDT"), RPC_TIMEOUT_MS, "查询 USDT 余额");
    return Number(wei / 10n ** 12n) / 1e6;
  }

  /** 买单所需的授权步骤及是否已满足。 */
  async checkTradeApprovals(isYieldBearing: boolean): Promise<ApprovalCheck[]> {
    const steps = this.builder.getApprovalSteps({ operation: "TRADE", isNegRisk: false, isYieldBearing, side: SdkSide.BUY });
    return withTimeout(this.builder.checkApprovals(steps), 20_000, "查询授权");
  }

  async runApprovals(steps: ApprovalStep[]): Promise<boolean> {
    const report = await this.builder.runApprovals(steps, {
      onProgress: ({ step, status }) => this.log.info(`授权 ${step.label} (${step.id}): ${status}`),
    });
    return report.success;
  }

  async redeem(p: { conditionId: string; indexSet: 1 | 2; isNegRisk: boolean; isYieldBearing: boolean; amountWei: bigint }) {
    return this.builder.redeemPositions({
      conditionId: p.conditionId,
      indexSet: p.indexSet,
      isNegRisk: p.isNegRisk,
      isYieldBearing: p.isYieldBearing,
      amount: p.amountWei,
    });
  }

  /** 当前账户在指定市场的仓位（重启时恢复用）。 */
  async positionsForMarkets(marketIds: Set<number>): Promise<ApiPosition[]> {
    await this.ensureJwt();
    const all = await this.client.getAllPositions();
    return all.filter((p) => marketIds.has(Number(p.market?.id)) && BigInt(p.amount || "0") > 0n);
  }

  async place({ order, round }: PlaceRequest): Promise<PlaceResult> {
    const m = round.market;
    let hash: string | undefined;
    try {
      await this.ensureJwt();
      const amounts = this.builder.getLimitOrderAmounts({
        side: SdkSide.BUY,
        pricePerShareWei: ticksToWei(order.priceTicks, m.decimalPrecision),
        quantityWei: sharesToWei(order.shares),
      });
      if (amounts.pricePerShare !== ticksToWei(order.priceTicks, m.decimalPrecision)) {
        return { ok: false, error: "price_truncated", message: "SDK 截断了价格精度，放弃下单", retryable: false };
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
      hash = this.builder.buildTypedDataHash(typed);
      const body: Record<string, unknown> = {
        data: {
          order: { ...signed, hash },
          pricePerShare: amounts.pricePerShare.toString(),
          strategy: "LIMIT",
          isPostOnly: true,
          ...(this.opts.selfTradePrevention !== "NONE" ? { selfTradePrevention: this.opts.selfTradePrevention } : {}),
        },
      };
      const res = await this.client.createOrder(body);
      const orderId = res?.orderId !== undefined && res?.orderId !== null ? String(res.orderId) : "";
      if (!orderId || orderId === "undefined") {
        // 201 但没有订单号：订单可能已在簿上 → 按哈希追踪
        return { ok: false, error: "missing_order_id", message: "下单响应缺少 orderId", retryable: false, hash: res?.orderHash || hash, ambiguous: true };
      }
      return { ok: true, orderId, hash: res.orderHash || hash };
    } catch (err) {
      if (err instanceof PredictApiError) {
        const ambiguous = err.ambiguous || err.code === "create_order_duplicate_order";
        return { ok: false, error: err.code, message: err.message, retryable: err.status === 429, hash, ambiguous: ambiguous && !!hash };
      }
      // 签名前的本地异常不会有订单发出；签名后才出现的异常结果不确定
      return { ok: false, error: "exception", message: (err as Error).message, retryable: false, hash, ambiguous: !!hash };
    }
  }

  /** 按订单号撤单；整批 401（含不属于本钱包/不存在的订单号）时改按哈希撤，再不行逐个撤以隔离问题订单。 */
  private async removeBatch(batch: BotOrder[]): Promise<{ result: ApiRemoveResult; byHash: boolean } | null> {
    const ids = batch.filter((o) => o.orderId).map((o) => String(o.orderId));
    const hashes = batch.filter((o) => !o.orderId && o.hash).map((o) => o.hash!);
    const merged: ApiRemoveResult = { success: true, removed: [], noop: [], rejected: [] };
    let usedHash = false;
    const add = (r: ApiRemoveResult) => {
      merged.removed.push(...r.removed);
      merged.noop.push(...r.noop);
      merged.rejected!.push(...(r.rejected ?? []));
    };
    if (ids.length > 0) {
      try {
        add(await this.client.removeOrders(ids));
      } catch (err) {
        if (!(err instanceof PredictApiError && err.status === 401)) throw err;
        this.log.warn("按订单号撤单整批被拒（401），改为按订单哈希撤单");
        const withHash = batch.filter((o) => o.orderId && o.hash);
        try {
          add(await this.client.removeOrdersByHash(withHash.map((o) => o.hash!)));
          usedHash = true;
        } catch {
          // 逐个撤，隔离出问题的订单
          for (const o of withHash) {
            try {
              add(await this.client.removeOrdersByHash([o.hash!]));
              usedHash = true;
            } catch (e) {
              this.log.warn(`撤单失败 ${o.localId}：${(e as Error).message}`);
            }
          }
        }
      }
    }
    if (hashes.length > 0) {
      add(await this.client.removeOrdersByHash(hashes));
      usedHash = true;
    }
    return { result: merged, byHash: usedHash };
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    const usable = orders.filter((o) => o.orderId || o.hash);
    for (const o of orders) if (!o.orderId && !o.hash) res.failed.push(o.localId);
    for (let i = 0; i < usable.length; i += 100) {
      const batch = usable.slice(i, i + 100);
      try {
        await this.ensureJwt();
        const out = await this.removeBatch(batch);
        if (!out) {
          res.failed.push(...batch.map((o) => o.localId));
          continue;
        }
        const keyOf = (o: BotOrder) => new Set([String(o.orderId ?? ""), (o.hash ?? "").toLowerCase()].filter(Boolean));
        const match = (list: string[], o: BotOrder) => {
          const keys = keyOf(o);
          return list.some((x) => keys.has(String(x)) || keys.has(String(x).toLowerCase()));
        };
        for (const o of batch) {
          if (match(out.result.removed, o)) res.removed.push(o.localId);
          else if (match(out.result.noop, o)) res.noop.push(o.localId);
          else if (match(out.result.rejected ?? [], o)) res.rejected.push(o.localId);
          else res.failed.push(o.localId);
        }
      } catch (err) {
        this.log.warn(`撤单请求失败：${(err as Error).message}`);
        res.failed.push(...batch.map((o) => o.localId));
      }
    }
    return res;
  }

  /** 列出交易所上该市场的全部挂单并移除（不依赖本地记录）。 */
  async sweep(marketId: number): Promise<SweepResult> {
    await this.ensureJwt();
    const open = (await this.client.getAllOpenOrders()).filter((o) => Number(o.marketId) === marketId);
    if (open.length === 0) return { removedOrderIds: [], remaining: 0 };
    const removedOrderIds: string[] = [];
    let remaining = 0;
    for (let i = 0; i < open.length; i += 100) {
      const batch = open.slice(i, i + 100);
      try {
        const r = await this.client.removeOrders(batch.map((o) => String(o.id)));
        removedOrderIds.push(...r.removed, ...r.noop);
        remaining += batch.length - r.removed.length - r.noop.length;
      } catch (err) {
        this.log.warn(`兜底撤单失败（市场 ${marketId}）：${(err as Error).message}`);
        // 改按哈希
        try {
          const r = await this.client.removeOrdersByHash(batch.map((o) => o.order.hash));
          const removedHashes = new Set([...r.removed, ...r.noop].map((h) => h.toLowerCase()));
          for (const o of batch) if (removedHashes.has(o.order.hash.toLowerCase())) removedOrderIds.push(String(o.id));
          remaining += batch.length - removedHashes.size;
        } catch {
          remaining += batch.length;
        }
      }
    }
    return { removedOrderIds, remaining };
  }

  async sync(orders: BotOrder[]): Promise<OrderUpdate[]> {
    if (orders.length === 0) return [];
    await this.ensureJwt();
    const open = await this.client.getAllOpenOrders();
    const byId = new Map<string, ApiOrderData>();
    const byHash = new Map<string, ApiOrderData>();
    for (const o of open) {
      byId.set(String(o.id), o);
      if (o.order?.hash) byHash.set(o.order.hash.toLowerCase(), o);
    }
    const out: OrderUpdate[] = [];
    for (const o of orders) {
      let api = (o.orderId && byId.get(String(o.orderId))) || (o.hash && byHash.get(o.hash.toLowerCase())) || undefined;
      if (!api && o.hash) {
        try {
          api = await this.client.getOrderByHash(o.hash);
        } catch (err) {
          if (err instanceof PredictApiError && err.status === 404) {
            out.push({ localId: o.localId, filledShares: o.filledShares, status: o.status, notFound: true });
          } else {
            this.log.debug(`查询订单 ${o.hash} 失败: ${(err as Error).message}`);
          }
          continue;
        }
      }
      if (!api) continue;
      const status = api.status as OrderStatus;
      out.push({
        localId: o.localId,
        // 交易所报告"完全成交"即视为全部成交
        filledShares: status === "FILLED" ? o.shares : filledShares(o.shares, api),
        status,
        orderId: api.id !== undefined && api.id !== null ? String(api.id) : undefined,
      });
    }
    return out;
  }

  async close(): Promise<void> {}
}

/** 已成交份数 = 下单份数 × amountFilled / amount（与单位无关）。 */
export function filledShares(orderShares: number, api: Pick<ApiOrderData, "amount" | "amountFilled">): number {
  try {
    const amount = BigInt(api.amount);
    const filled = BigInt(api.amountFilled);
    if (amount <= 0n) return 0;
    const ratioMicro = (filled * 1_000_000n) / amount;
    return Math.min(orderShares, (orderShares * Number(ratioMicro)) / 1e6);
  } catch {
    return 0;
  }
}

export const short = (addr: string) => (addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr);
