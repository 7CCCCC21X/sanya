/**
 * 实盘经纪商：用官方 SDK 对订单做 EIP-712 签名，经 REST API 下单 / 撤单 / 查询。
 *
 * ⚠️ 只有在用户本人于启动时完成确认（见 confirm.ts）后才会被创建。
 * - 所有订单都是 post-only 限价买单（只做 maker，不吃单；平台对 maker 不收费）。
 * - 订单签名时带过期时间（默认早于开盘），即使程序崩溃也不会把单留到开盘后。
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
import type { ApiOrderData } from "../api/types.js";
import { sharesToWei, ticksToWei } from "../core/book.js";
import type { BotOrder, OrderStatus } from "../core/types.js";
import type { Logger } from "../util/log.js";
import type { Clock } from "../util/time.js";
import type { Broker, CancelResult, OrderUpdate, PlaceRequest, PlaceResult } from "./broker.js";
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

  /** USDT 余额（链上读取）。 */
  async usdtBalance(): Promise<number> {
    const wei = await this.builder.balanceOf("USDT");
    return Number(wei / 10n ** 12n) / 1e6;
  }

  /** 买单所需的授权步骤及是否已满足。 */
  async checkTradeApprovals(isYieldBearing: boolean): Promise<ApprovalCheck[]> {
    const steps = this.builder.getApprovalSteps({ operation: "TRADE", isNegRisk: false, isYieldBearing, side: SdkSide.BUY });
    return this.builder.checkApprovals(steps);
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

  async place({ order, round }: PlaceRequest): Promise<PlaceResult> {
    const m = round.market;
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
      const hash = this.builder.buildTypedDataHash(typed);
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
      return { ok: true, orderId: String(res.orderId), hash: res.orderHash || hash };
    } catch (err) {
      if (err instanceof PredictApiError) {
        return { ok: false, error: err.code, message: err.message, retryable: err.status === 0 || err.status === 429 || err.status >= 500 };
      }
      return { ok: false, error: "exception", message: (err as Error).message, retryable: false };
    }
  }

  async cancel(orders: BotOrder[]): Promise<CancelResult> {
    const res: CancelResult = { removed: [], noop: [], rejected: [], failed: [] };
    const withId = orders.filter((o) => o.orderId);
    for (const o of orders) if (!o.orderId) res.failed.push(o.localId);
    for (let i = 0; i < withId.length; i += 100) {
      const batch = withId.slice(i, i + 100);
      const idToLocal = new Map(batch.map((o) => [String(o.orderId), o.localId]));
      try {
        await this.ensureJwt();
        const r = await this.client.removeOrders([...idToLocal.keys()]);
        const seen = new Set<string>();
        for (const id of r.removed) if (idToLocal.has(String(id))) (res.removed.push(idToLocal.get(String(id))!), seen.add(String(id)));
        for (const id of r.noop) if (idToLocal.has(String(id))) (res.noop.push(idToLocal.get(String(id))!), seen.add(String(id)));
        for (const id of r.rejected ?? []) if (idToLocal.has(String(id))) (res.rejected.push(idToLocal.get(String(id))!), seen.add(String(id)));
        for (const [id, local] of idToLocal) if (!seen.has(id)) res.failed.push(local);
      } catch (err) {
        this.log.warn(`撤单请求失败：${(err as Error).message}`);
        res.failed.push(...idToLocal.values());
      }
    }
    return res;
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
          // 新单刚提交时可能短暂 404；其他错误下次再试
          if (!(err instanceof PredictApiError && err.status === 404)) this.log.debug(`查询订单 ${o.hash} 失败: ${(err as Error).message}`);
          continue;
        }
      }
      if (!api) continue;
      out.push({ localId: o.localId, filledShares: filledShares(o.shares, api), status: api.status as OrderStatus });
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
