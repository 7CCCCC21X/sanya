/**
 * 离线合成行情：模拟 BTC 5m 涨跌盘的盘前订单簿与成交流，用于在没有 API 的情况下
 * 端到端测试引擎（发现轮次 → 挂单 → 成交 → 配平 → 撤单 → 结算 → 报表）。
 *
 * 模型很粗糙，只用于检验程序逻辑，**不能**用来评估真实盈利能力：
 * - 公允价 fv 在 50¢ 附近随机游走，并以很小的速度向最终赢家漂移；
 * - taker 以泊松流到达，一部分是"知情"的（买入最终赢家），其余随机方向——这制造了逆向选择；
 * - 每笔 taker 从最优价往深处吃单（最多若干档），被吃掉的 maker 量就是成交记录。
 */
import type { MakerFill, MarketInfo, RoundInfo, Side, Trade, YesBook } from "../core/types.js";
import type { MarketDataApi } from "../data/marketData.js";
import type { Clock } from "../util/time.js";

export interface SynthOptions {
  seed: number;
  startMs: number;
  roundSec: number;
  /** 提前多久列出轮次 */
  listLeadSec: number;
  decimalPrecision: number;
  /** 盘前平均每秒到达的 taker 数 */
  takerRatePerSec: number;
  meanTakerShares: number;
  /** 知情 taker 占比（逆向选择强度） */
  informedShare: number;
  /** 盘前公允价向最终赢家漂移的速度（tick/秒），0 表示盘前完全无信息 */
  preOpenDriftTicksPerSec: number;
  halfSpreadTicks: number;
  meanDepth: number;
  resolveDelaySec: number;
  feeRateBps: number;
  makerRebateBps: number;
}

export const defaultSynthOptions = (startMs: number, seed = 1): SynthOptions => ({
  seed,
  startMs,
  roundSec: 300,
  listLeadSec: 1800,
  decimalPrecision: 2,
  takerRatePerSec: 0.35,
  meanTakerShares: 20,
  informedShare: 0.12,
  preOpenDriftTicksPerSec: 0.002,
  halfSpreadTicks: 1,
  meanDepth: 60,
  resolveDelaySec: 30,
  feeRateBps: 200,
  makerRebateBps: 2500,
});

/** mulberry32 伪随机数（可复现）。 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SynthRound {
  idx: number;
  startsAt: number;
  endsAt: number;
  marketId: number;
  winner: Side;
  fv: number;
  stepAt: number;
  rand: () => number;
  bids: Map<number, number>;
  asks: Map<number, number>;
  trades: Trade[];
  seq: number;
}

export class SyntheticMarket implements MarketDataApi {
  private readonly rounds = new Map<number, SynthRound>();
  private readonly N: number;

  constructor(
    private readonly o: SynthOptions,
    private readonly clock: Clock,
  ) {
    this.N = 10 ** o.decimalPrecision;
  }

  private roundAt(idx: number): SynthRound {
    let r = this.rounds.get(idx);
    if (r) return r;
    const rand = rng(this.o.seed * 1_000_003 + idx * 7919 + 17);
    const startsAt = this.o.startMs + idx * this.o.roundSec * 1000;
    r = {
      idx,
      startsAt,
      endsAt: startsAt + this.o.roundSec * 1000,
      marketId: 900_000 + idx,
      winner: rand() < 0.5 ? "UP" : "DOWN",
      fv: this.N / 2,
      stepAt: startsAt - this.o.listLeadSec * 1000,
      rand,
      bids: new Map(),
      asks: new Map(),
      trades: [],
      seq: 0,
    };
    this.rounds.set(idx, r);
    return r;
  }

  private gauss(rand: () => number): number {
    const u = Math.max(rand(), 1e-12);
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** 以 1 秒步长把某轮推进到 now（与调用频率无关，结果可复现）。 */
  private advance(r: SynthRound, now: number): void {
    const N = this.N;
    while (r.stepAt + 1000 <= now) {
      r.stepAt += 1000;
      const t = r.stepAt;
      const dir = r.winner === "UP" ? 1 : -1;
      if (t < r.startsAt) {
        // 盘前：5 分钟窗口还没开始，结果没有信息 → 公允价围绕 50¢ 均值回复，只有微弱的知情漂移
        r.fv += -0.02 * (r.fv - N / 2) + 0.15 * this.gauss(r.rand) + this.o.preOpenDriftTicksPerSec * dir;
        r.fv = Math.min(N * 0.56, Math.max(N * 0.44, r.fv));
      } else {
        const remain = Math.max(1, (r.endsAt - t) / 1000);
        const target = dir > 0 ? N * 0.97 : N * 0.03;
        r.fv += (target - r.fv) / remain + 0.6 * this.gauss(r.rand);
        r.fv = Math.min(N - 1, Math.max(1, r.fv));
      }
      // 订单簿：最优买 = round(fv) - halfSpread，最优卖 = round(fv) + halfSpread，各 5 档
      const mid = Math.round(r.fv);
      const bb = mid - this.o.halfSpreadTicks;
      const ba = mid + this.o.halfSpreadTicks;
      const refresh = (side: Map<number, number>, from: number, step: number) => {
        const keep = new Set<number>();
        for (let k = 0; k < 5; k++) {
          const px = from + step * k;
          if (px <= 0 || px >= N) continue;
          keep.add(px);
          const cur = side.get(px);
          const base = this.o.meanDepth * (1 + k * 0.5);
          if (cur === undefined) side.set(px, Math.round(base * (0.5 + r.rand())));
          else if (cur < base) side.set(px, cur + Math.round(base * 0.05 * r.rand()));
        }
        for (const px of [...side.keys()]) if (!keep.has(px)) side.delete(px);
      };
      refresh(r.bids, bb, -1);
      refresh(r.asks, ba, 1);

      if (t >= r.endsAt) continue;
      // taker 到达（泊松近似）
      const lambda = t < r.startsAt ? this.o.takerRatePerSec : this.o.takerRatePerSec * 3;
      let k = 0;
      let p = Math.exp(-lambda);
      let cum = p;
      const u = r.rand();
      while (u > cum && k < 10) {
        k++;
        p *= lambda / k;
        cum += p;
      }
      for (let i = 0; i < k; i++) {
        const informed = r.rand() < this.o.informedShare;
        const buyYes = informed ? r.winner === "UP" : r.rand() < 0.5;
        let size = -Math.log(Math.max(r.rand(), 1e-9)) * this.o.meanTakerShares;
        const makers: MakerFill[] = [];
        const book = buyYes ? r.asks : r.bids;
        const prices = [...book.keys()].sort((a, b) => (buyYes ? a - b : b - a)).slice(0, 3);
        for (const px of prices) {
          if (size <= 0) break;
          const avail = book.get(px) ?? 0;
          const take = Math.min(avail, size);
          if (take <= 0) continue;
          makers.push({ yesSide: buyYes ? "ASK" : "BID", yesTicks: px, shares: take });
          book.set(px, avail - take);
          size -= take;
        }
        if (makers.length > 0) {
          r.trades.push({ id: `syn-${r.idx}-${++r.seq}`, marketId: r.marketId, ts: t, makers });
        }
      }
      if (r.trades.length > 4000) r.trades.splice(0, r.trades.length - 4000);
    }
  }

  private marketInfo(r: SynthRound, now: number): MarketInfo {
    const resolved = now >= r.endsAt + this.o.resolveDelaySec * 1000;
    return {
      id: r.marketId,
      conditionId: `0x${r.idx.toString(16).padStart(64, "0")}`,
      decimalPrecision: this.o.decimalPrecision,
      feeRateBps: this.o.feeRateBps,
      isNegRisk: false,
      isYieldBearing: false,
      status: resolved ? "RESOLVED" : "REGISTERED",
      tradingStatus: resolved ? "CLOSED" : "OPEN",
      tokenIds: { UP: `${r.idx}1`, DOWN: `${r.idx}2` },
      outcomeNames: { UP: "Up", DOWN: "Down" },
      winner: resolved ? r.winner : null,
    };
  }

  private roundInfo(r: SynthRound, now: number): RoundInfo {
    return {
      categoryId: 800_000 + r.idx,
      slug: `sim-btc-updown-5m-${r.idx}`,
      seriesSlug: "sim-btc-updown-5m",
      title: `SIM BTC Up or Down #${r.idx}`,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
      status: now >= r.endsAt + this.o.resolveDelaySec * 1000 ? "RESOLVED" : "OPEN",
      makerRebateBps: this.o.makerRebateBps,
      market: this.marketInfo(r, now),
    };
  }

  /** 清理早已结束的轮次（长时间模拟时避免内存持续增长；需要时会按种子重新生成，结果一致）。 */
  private gc(now: number): void {
    for (const [idx, r] of this.rounds) if (r.endsAt < now - 2 * 3600_000) this.rounds.delete(idx);
  }

  async getActiveRounds(): Promise<RoundInfo[]> {
    const now = this.clock.now();
    this.gc(now);
    const out: RoundInfo[] = [];
    const len = this.o.roundSec * 1000;
    const first = Math.max(0, Math.floor((now - this.o.startMs) / len));
    for (let idx = first; ; idx++) {
      const startsAt = this.o.startMs + idx * len;
      if (startsAt - this.o.listLeadSec * 1000 > now) break;
      if (startsAt + len <= now) continue;
      out.push(this.roundInfo(this.roundAt(idx), now));
    }
    return out;
  }

  private byMarket(marketId: number): SynthRound {
    const idx = marketId - 900_000;
    if (idx < 0) throw new Error(`未知市场 ${marketId}`);
    return this.roundAt(idx);
  }

  async getMarket(marketId: number): Promise<MarketInfo> {
    const r = this.byMarket(marketId);
    return this.marketInfo(r, this.clock.now());
  }

  async getBook(market: MarketInfo): Promise<YesBook> {
    const now = this.clock.now();
    const r = this.byMarket(market.id);
    this.advance(r, now);
    const bids = [...r.bids.entries()].filter(([, s]) => s > 0).map(([ticks, shares]) => ({ ticks, shares })).sort((a, b) => b.ticks - a.ticks);
    const asks = [...r.asks.entries()].filter(([, s]) => s > 0).map(([ticks, shares]) => ({ ticks, shares })).sort((a, b) => a.ticks - b.ticks);
    return { marketId: market.id, updatedAt: r.stepAt, fetchedAt: now, bids, asks };
  }

  async getTrades(market: MarketInfo, afterMs: number): Promise<Trade[]> {
    const r = this.byMarket(market.id);
    this.advance(r, this.clock.now());
    return r.trades.filter((t) => t.ts > afterMs);
  }

  /** 测试用：某市场的真实赢家 */
  winnerOf(marketId: number): Side {
    return this.byMarket(marketId).winner;
  }
}
