/**
 * 挂单规划器（纯函数）：根据当前成交/挂单/盘口，算出应该撤哪些单、补哪些单。
 *
 * 对应策略文档第 4 节：
 * - 4.2 开盘前涨跌两边对称挂买单，每边份数相同，保证"涨挂价 + 跌挂价 < 100¢"（maxPairCost）。
 * - 4.3.1 一边成交后，立即撤掉（或缩小）同一侧剩余档位；保留另一侧挂单等待配对。
 *         另一侧挂单量不超过配平所需份数；可选"提价配对"（chase），仍只做 maker（post-only）。
 * - 4.3.2 撤单时点由引擎控制（cancelAll）。
 * - 两边配平后（可选）恢复对称挂单，直到单边份数上限。
 */
import type { OrderPurpose, Side } from "../core/types.js";
import { otherSide, SIDES } from "../core/types.js";

export interface PlannerParams {
  /** N = 10^decimalPrecision */
  N: number;
  /** 价格从高到低，tick 计价 */
  ladder: { priceTicks: number; shares: number }[];
  clipShares: number;
  minOrderValueUsd: number;
  maxPairCost: number;
  sameSideOnFill: "cancel" | "shrink";
  shrinkKeepLevels: number;
  trimOppositeToImbalance: boolean;
  balanceToleranceShares: number;
  requoteAfterBalanced: boolean;
  chase: { enabled: boolean; maxPairCost: number; maxPriceTicks: number };
  /** 已有配对单价格与目标价相差不超过该 tick 数时不重挂 */
  chaseHysteresisTicks: number;
  maxSharesPerSide: number;
}

export interface OpenOrderView {
  localId: string;
  priceTicks: number;
  remaining: number;
  /** 已确认、可撤（尚未拿到交易所订单号的单不可撤） */
  cancellable: boolean;
  purpose: OrderPurpose;
}

export interface SideState {
  filledShares: number;
  filledCost: number;
  open: OpenOrderView[];
}

export interface PlanInput {
  sides: Record<Side, SideState>;
  /** 每个方向当前最优卖价（tick）；用于保证只挂 maker 单（不吃单） */
  bestAsk: Record<Side, number | null>;
  /** 是否允许新下单（时间窗口、过期时间约束、盘口新鲜度等） */
  canPlace: boolean;
  /** 是否允许新增风险（暂停时段、亏损熔断、STOP 文件 → false：只保留/新增配对单） */
  allowNewRisk: boolean;
  /** 必须撤掉全部挂单（开盘前 cancelLeadSec 秒、市场停止交易等） */
  cancelAll: boolean;
  /** 本盘 成交成本+挂单成本 上限（配对单不受此限制，因为它降低风险） */
  maxCommittedCost: number;
  /** 本盘最坏情况亏损上限（含挂单全部成交的情形） */
  maxWorstLoss: number;
  /** 账户可用于新挂单的资金（实盘 = USDT 余额 − 所有挂单占用 − 预留；纸面为无穷大）。对所有新单生效。 */
  fundsAvailable: number;
}

export type PlanAction =
  | { kind: "cancel"; localId: string; side: Side; reason: string }
  | { kind: "place"; side: Side; priceTicks: number; shares: number; purpose: OrderPurpose; reason: string };

interface Desired {
  priceTicks: number;
  shares: number;
  purpose: OrderPurpose;
  /** 只保留已有挂单，不新增 */
  keepOnly?: boolean;
  /** 明确要保留的已有挂单（按 localId） */
  keepIds?: string[];
  /** 精确模式：该价位除 keepIds 外的已有挂单一律撤掉（配平单要求份数精确，不能因为保留大单而超买） */
  exact?: boolean;
}

const EPS = 1e-9;

/** 某价格下满足最小下单金额的最少份数（保留 2 位小数，向上取）。 */
export function minSharesAt(priceTicks: number, N: number, minValue: number): number {
  const price = priceTicks / N;
  return Math.ceil((minValue / price) * 100 - EPS) / 100;
}

/** 把 total 份拆成若干不超过 clip 的小单，且每单金额不低于最小下单额（不足的尾巴并入前一单）。 */
export function splitClips(total: number, clip: number, minShares: number): number[] {
  if (total < minShares - EPS) return [];
  const out: number[] = [];
  let left = round2(total);
  while (left > EPS) {
    const take = Math.min(clip, left);
    out.push(round2(take));
    left = round2(left - take);
  }
  // 尾单太小 → 并入前一单
  while (out.length > 1 && out[out.length - 1]! < minShares - EPS) {
    const tail = out.pop()!;
    out[out.length - 1] = round2(out[out.length - 1]! + tail);
  }
  return out;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * 最坏情况亏损：两边挂单各自"全部成交/完全不成交"四种组合 × 涨/跌两种结果，取最大亏损。
 * （部分成交是这些极端情形的线性插值，最大值一定出现在端点。）
 */
export function worstCaseLoss(
  up: { filled: number; cost: number; openShares: number; openCost: number },
  down: { filled: number; cost: number; openShares: number; openCost: number },
): number {
  let worst = -Infinity;
  for (const xu of [0, 1]) {
    for (const xd of [0, 1]) {
      const su = up.filled + xu * up.openShares;
      const sd = down.filled + xd * down.openShares;
      const cost = up.cost + xu * up.openCost + down.cost + xd * down.openCost;
      worst = Math.max(worst, cost - su, cost - sd);
    }
  }
  return worst;
}

export function plan(input: PlanInput, p: PlannerParams): PlanAction[] {
  const actions: PlanAction[] = [];
  const { sides } = input;

  if (input.cancelAll) {
    for (const s of SIDES) {
      for (const o of sides[s].open) if (o.cancellable) actions.push({ kind: "cancel", localId: o.localId, side: s, reason: "close" });
    }
    return actions;
  }

  const FU = sides.UP.filledShares;
  const FD = sides.DOWN.filledShares;
  const D = FU - FD;
  const desired: Record<Side, Desired[]> = { UP: [], DOWN: [] };

  if (Math.abs(D) <= p.balanceToleranceShares + EPS) {
    // —— 两边平衡（含尚无成交）：对称梯子 ——
    const anyFill = FU > EPS || FD > EPS;
    if (input.allowNewRisk && (!anyFill || p.requoteAfterBalanced)) {
      let capLeft = p.maxSharesPerSide - Math.max(FU, FD);
      for (const lvl of p.ladder) {
        if (capLeft <= EPS) break;
        const sh = round2(Math.min(lvl.shares, capLeft));
        capLeft -= sh;
        for (const s of SIDES) desired[s].push({ priceTicks: lvl.priceTicks, shares: sh, purpose: "ladder" });
      }
    }
  } else {
    // —— 不平衡：重的一边停止加仓，轻的一边负责配平 ——
    const H: Side = D > 0 ? "UP" : "DOWN";
    const L = otherSide(H);
    const need = Math.abs(D);
    const FH = sides[H].filledShares;
    const CH = sides[H].filledCost;
    const CL = sides[L].filledCost;

    if (p.sameSideOnFill === "shrink" && p.shrinkKeepLevels > 0 && input.allowNewRisk) {
      const idx = Math.max(0, p.ladder.length - p.shrinkKeepLevels);
      const threshold = p.ladder[idx]?.priceTicks ?? 0;
      // 只保留最深的若干档已有挂单（不新增）
      const byPrice = groupByPrice(sides[H].open);
      for (const [price, orders] of byPrice) {
        if (price <= threshold) {
          desired[H].push({
            priceTicks: price,
            shares: sum(orders.map((o) => o.remaining)),
            purpose: "ladder",
            keepOnly: true,
            keepIds: orders.map((o) => o.localId),
          });
        }
      }
    }

    // 配平所需价格上限：保证配平后整体平均"一对成本" ≤ maxPairCost
    const budgetTicks = (maxPair: number) => Math.floor(((FH * maxPair - CH - CL) / need) * p.N + EPS);
    const postOnlyCap = input.bestAsk[L] !== null ? input.bestAsk[L]! - 1 : Number.POSITIVE_INFINITY;
    // 不能和自己另一侧的挂单交叉（自成交）
    const hPrices = [
      ...desired[H].map((d) => d.priceTicks),
      ...sides[H].open.filter((o) => !o.cancellable).map((o) => o.priceTicks),
    ];
    const selfCap = hPrices.length > 0 ? p.N - 1 - Math.max(...hPrices) : Number.POSITIVE_INFINITY;
    const baseCap = Math.min(budgetTicks(p.maxPairCost), postOnlyCap, selfCap);
    const chaseCap = p.chase.enabled
      ? Math.min(budgetTicks(p.chase.maxPairCost), p.chase.maxPriceTicks, postOnlyCap, selfCap)
      : Number.NEGATIVE_INFINITY;
    const capShares = Math.max(0, p.maxSharesPerSide - sides[L].filledShares);
    /** 本轮要主动去配平的份数 */
    const pairTarget = Math.min(need, capShares);
    /** 轻的一侧最多保留多少已有挂单（trim=false 时保留整条梯子） */
    const keepTarget = p.trimOppositeToImbalance ? pairTarget : capShares;

    const baseLevels = p.ladder.filter((l) => l.priceTicks <= baseCap);
    const bestBase = baseLevels[0]?.priceTicks ?? Number.NEGATIVE_INFINITY;
    let preferred: { price: number; purpose: OrderPurpose } | null = null;
    if (p.chase.enabled && chaseCap > bestBase && chaseCap > 0) preferred = { price: chaseCap, purpose: "chase" };
    else if (baseLevels.length > 0) preferred = { price: bestBase, purpose: "pair" };

    // 不可撤的挂单（未确认 / 撤单中 / 下单结果不确定）无论如何都还在，先计入已有配平量
    const fixed = sides[L].open.filter((o) => !o.cancellable);
    let have = 0;
    for (const o of fixed) {
      desired[L].push({ priceTicks: o.priceTicks, shares: o.remaining, purpose: o.purpose, keepOnly: true, keepIds: [o.localId] });
      have += o.remaining;
    }
    // 可撤的已有挂单中，价格仍满足配对成本约束的 → 候选保留
    const capAny = Math.max(baseCap, chaseCap);
    const acceptable = sides[L].open
      .filter((o) => o.cancellable && o.priceTicks <= capAny)
      .sort((a, b) => b.priceTicks - a.priceTicks || a.remaining - b.remaining);
    const tol = p.balanceToleranceShares;
    /**
     * 选出要保留的挂单：strict=true（还能下新单）时，保留后若全部成交、超出需要量不得超过容差，
     * 超出的大单撤掉、改挂精确份数；strict=false（不能再下新单）时，只要成交后失衡变小就保留。
     */
    const keepSelect = (list: OpenOrderView[], target: number, strict: boolean): number => {
      let kept = 0;
      for (const o of list) {
        const short = target - kept;
        if (short <= EPS) break;
        const overshoot = o.remaining - short;
        const ok = overshoot <= tol + EPS || (!strict && overshoot < short - EPS);
        if (!ok) continue;
        desired[L].push({ priceTicks: o.priceTicks, shares: o.remaining, purpose: o.purpose, keepOnly: true, keepIds: [o.localId] });
        kept += o.remaining;
      }
      return kept;
    };
    const keepRest = (list: OpenOrderView[], limit: number) => {
      let kept = 0;
      for (const o of list) {
        if (kept >= limit - EPS) break;
        desired[L].push({ priceTicks: o.priceTicks, shares: o.remaining, purpose: o.purpose, keepOnly: true, keepIds: [o.localId] });
        kept += o.remaining;
      }
    };

    if (pairTarget > EPS) {
      if (!input.canPlace || preferred === null) {
        have += keepSelect(acceptable, pairTarget - have, false);
        if (!p.trimOppositeToImbalance) {
          const chosen = new Set(desired[L].flatMap((d) => d.keepIds ?? []));
          keepRest(acceptable.filter((o) => !chosen.has(o.localId)), Math.max(0, keepTarget - have));
        }
      } else {
        // 已有挂单价格足够接近目标价（迟滞，避免反复撤挂）→ 不重挂
        const goodEnough = acceptable.filter((o) => o.priceTicks >= preferred.price - p.chaseHysteresisTicks);
        have += keepSelect(goodEnough, pairTarget - have, true);
        const shortfall = pairTarget - have;
        if (shortfall > tol + EPS) {
          desired[L].push({ priceTicks: preferred.price, shares: round2(shortfall), purpose: preferred.purpose, exact: true });
        }
        if (!p.trimOppositeToImbalance) {
          // 不裁剪时，其余满足价格约束的已有挂单也继续保留
          const chosen = new Set(desired[L].flatMap((d) => d.keepIds ?? []));
          keepRest(acceptable.filter((o) => !chosen.has(o.localId)), Math.max(0, keepTarget - pairTarget));
        }
      }
    }
  }

  // —— 与现有挂单做差 ——
  const cancels: PlanAction[] = [];
  const places: { side: Side; d: Desired; shares: number }[] = [];
  for (const s of SIDES) {
    const byPrice = groupByPrice(sides[s].open);
    const want = new Map<number, Desired>();
    for (const d of desired[s]) {
      const prev = want.get(d.priceTicks);
      if (prev) {
        prev.shares += d.shares;
        prev.keepOnly = !!prev.keepOnly && !!d.keepOnly;
        prev.exact = !!prev.exact || !!d.exact;
        prev.keepIds = [...(prev.keepIds ?? []), ...(d.keepIds ?? [])];
        if (!d.keepOnly) prev.purpose = d.purpose;
      } else want.set(d.priceTicks, { ...d, keepIds: [...(d.keepIds ?? [])] });
    }
    for (const [price, orders] of byPrice) {
      const d = want.get(price);
      const target = d ? d.shares : 0;
      const explicit = new Set(d?.keepIds ?? []);
      let kept = 0;
      // 1) 明确保留的、以及不可撤的
      const rest: OpenOrderView[] = [];
      for (const o of orders) {
        if (explicit.has(o.localId) || !o.cancellable) kept += o.remaining;
        else rest.push(o);
      }
      // 2) 其余：非精确模式下按剩余量从大到小保留到目标量；精确模式下全部撤掉
      for (const o of [...rest].sort((a, b) => b.remaining - a.remaining)) {
        if (d && !d.exact && kept < target - EPS) kept += o.remaining;
        else cancels.push({ kind: "cancel", localId: o.localId, side: s, reason: d ? "trim" : "not-wanted" });
      }
      if (d) d.shares = Math.max(0, d.shares - kept);
    }
    for (const d of want.values()) {
      if (d.keepOnly || d.shares <= EPS) continue;
      places.push({ side: s, d, shares: d.shares });
    }
  }
  actions.push(...cancels);
  if (!input.canPlace) return actions;

  // —— 风控：逐笔检查新增挂单 ——
  const cancelled = new Set(cancels.map((c) => (c.kind === "cancel" ? c.localId : "")));
  const st = {
    UP: { filled: sides.UP.filledShares, cost: sides.UP.filledCost, openShares: 0, openCost: 0 },
    DOWN: { filled: sides.DOWN.filledShares, cost: sides.DOWN.filledCost, openShares: 0, openCost: 0 },
  };
  for (const s of SIDES) {
    for (const o of sides[s].open) {
      if (cancelled.has(o.localId)) continue;
      st[s].openShares += o.remaining;
      st[s].openCost += (o.remaining * o.priceTicks) / p.N;
    }
  }
  const committed = () => st.UP.cost + st.UP.openCost + st.DOWN.cost + st.DOWN.openCost;

  // 优先级：配对/追价单 → 梯子（由高价到低价，两边交替）
  const prio = (x: { side: Side; d: Desired }) => (x.d.purpose === "ladder" ? 1 : 0);
  places.sort((a, b) => prio(a) - prio(b) || b.d.priceTicks - a.d.priceTicks || (a.side === "UP" ? -1 : 1));

  let newCost = 0;
  for (const pl of places) {
    const { side, d } = pl;
    const ask = input.bestAsk[side];
    if (ask !== null && d.priceTicks >= ask) continue; // 会吃单 → 跳过（post-only 也会被拒）
    if (d.purpose === "ladder" && !input.allowNewRisk) continue;
    const minSh = minSharesAt(d.priceTicks, p.N, p.minOrderValueUsd);
    let shares = pl.shares;
    if (shares < minSh - EPS) {
      if (d.purpose === "ladder") continue; // 梯子的零头不补
      shares = minSh; // 配对单不足最小金额时向上取整
    }
    for (const clip of splitClips(shares, p.clipShares, minSh)) {
      const addCost = (clip * d.priceTicks) / p.N;
      if (newCost + addCost > input.fundsAvailable + EPS) break;
      if (d.purpose === "ladder") {
        if (committed() + addCost > input.maxCommittedCost + EPS) break;
        const trial = { ...st[side], openShares: st[side].openShares + clip, openCost: st[side].openCost + addCost };
        const wl = worstCaseLoss(side === "UP" ? trial : st.UP, side === "DOWN" ? trial : st.DOWN);
        if (wl > input.maxWorstLoss + EPS) break;
      }
      st[side].openShares += clip;
      st[side].openCost += addCost;
      newCost += addCost;
      actions.push({ kind: "place", side, priceTicks: d.priceTicks, shares: clip, purpose: d.purpose, reason: d.purpose });
    }
  }
  return actions;
}

function groupByPrice(orders: OpenOrderView[]): Map<number, OpenOrderView[]> {
  const m = new Map<number, OpenOrderView[]>();
  for (const o of orders) {
    const arr = m.get(o.priceTicks);
    if (arr) arr.push(o);
    else m.set(o.priceTicks, [o]);
  }
  return m;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
