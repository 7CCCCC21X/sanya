/**
 * 挂单规划器（纯函数）：根据当前成交/挂单/盘口，算出应该撤哪些单、补哪些单。
 *
 * 对应策略文档第 4 节：
 * - 4.2 开盘前涨跌两边对称挂买单，每边份数相同，保证"涨挂价 + 跌挂价 < 100¢"（maxPairCost）。
 * - 4.3.1 一边成交后，立即撤掉（或缩小）同一侧剩余档位；保留另一侧挂单等待配对。
 *         另一侧挂单量不超过配平所需份数；可选"提价配对"（chase），仍只做 maker（post-only）。
 * - 4.3.2 撤单时点由引擎控制（cancelAll）。
 * - 两边配平后（可选）恢复对称挂单，直到单边份数上限。
 *
 * 硬约束（对每一笔新单逐笔检查，配对单也不例外）：
 * - 单边份数：已成交 + 可能成交的挂单 + 新单 ≤ maxSharesPerSide；
 * - 资金：新单总额 ≤ fundsAvailable；
 * - 梯子单：本盘承诺成本 ≤ maxCommittedCost，最坏亏损 ≤ maxWorstLoss；
 * - 配对单：最坏亏损不得超过 max(当前最坏亏损, maxWorstLoss)；禁止新增风险时不得增加最坏亏损；
 * - 每一对新配对的成本 ≤ 对应的 maxPairCost（按尚未配对的成交中最贵的一笔计算，不拿旧利润补贴新亏损）。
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
  /** 可撤（已确认在簿上、未在撤单中）。不可撤的单（未确认、撤单中、结果不确定）一律视为仍在簿上、可能成交 */
  cancellable: boolean;
  purpose: OrderPurpose;
  /**
   * 已确认撤销、但仍在"撤单后结算确认窗口"内的剩余份数：不在簿上，不参与配平与挂单对比；
   * 但撤单前已撮合的部分可能稍后才计入成交，所以仍计入单边份数、最坏亏损与资金占用（风控按可能成交计）。
   */
  reserved?: boolean;
}

/** 一笔成交（按时间先后排列） */
export interface FillLot {
  priceTicks: number;
  shares: number;
  /** 精确价格（0-1）；为空用 priceTicks/N */
  price?: number;
}

export interface SideState {
  filledShares: number;
  filledCost: number;
  /** 成交明细（按时间先后）；用于计算"尚未配对的那部分成交"的成本 */
  lots?: FillLot[];
  open: OpenOrderView[];
}

export interface PlanInput {
  sides: Record<Side, SideState>;
  /** 每个方向当前最优卖价（tick）；null 表示该方向卖盘为空 */
  bestAsk: Record<Side, number | null>;
  /** 是否允许新下单（时间窗口、过期时间约束、盘口新鲜度等） */
  canPlace: boolean;
  /** 是否允许新增风险（暂停时段、亏损熔断、STOP 文件 → false：只保留/新增不增加风险的配对单） */
  allowNewRisk: boolean;
  /** 必须撤掉全部挂单（开盘前 cancelLeadSec 秒、市场停止交易等） */
  cancelAll: boolean;
  /** 本盘 成交成本+挂单成本 上限（梯子单） */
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

interface Exposure {
  filled: number;
  cost: number;
  openShares: number;
  openCost: number;
}

const EPS = 1e-9;
const round2 = (x: number) => Math.round(x * 100) / 100;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** 某价格下满足最小下单金额的最少份数（保留 2 位小数，向上取）。 */
export function minSharesAt(priceTicks: number, N: number, minValue: number): number {
  const price = priceTicks / N;
  return Math.ceil((minValue / price) * 100 - EPS) / 100;
}

/**
 * 把 total 份拆成若干小单：每单不超过 max(clip, minShares)，且每单金额不低于最小下单额
 * （不足的尾巴并入前一单）。保证每次循环都在减少，不会死循环。
 */
export function splitClips(total: number, clip: number, minShares: number): number[] {
  if (!(total > 0) || total < minShares - EPS) return [];
  const step = Math.max(round2(clip), round2(minShares), 0.01);
  const out: number[] = [];
  let left = round2(total);
  let guard = 0;
  while (left > EPS && guard++ < 10_000) {
    const take = round2(Math.min(step, left));
    if (take <= 0) break;
    out.push(take);
    left = round2(left - take);
  }
  // 尾单太小 → 并入前一单
  while (out.length > 1 && out[out.length - 1]! < minShares - EPS) {
    const tail = out.pop()!;
    out[out.length - 1] = round2(out[out.length - 1]! + tail);
  }
  return out;
}

/**
 * 最坏情况亏损：两边挂单各自"全部成交/完全不成交"四种组合 × 涨/跌两种结果，取最大亏损。
 * （部分成交是这些极端情形的线性插值，最大值一定出现在端点。）
 */
export function worstCaseLoss(up: Exposure, down: Exposure): number {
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

/**
 * 重的一侧"尚未配对"那部分成交（按后进先出取最近的 need 份）中最贵的价格。
 * 用它给新配对单定价上限：每一对新配对的成本都 ≤ maxPairCost，不会拿早先的利润补贴新的亏损配对。
 */
export function maxUnpairedPrice(side: SideState, need: number, N: number): number {
  const lots = side.lots ?? [];
  if (lots.length === 0) return side.filledShares > EPS ? side.filledCost / side.filledShares : 0;
  let left = need;
  let maxP = 0;
  for (let i = lots.length - 1; i >= 0 && left > EPS; i--) {
    const lot = lots[i]!;
    if (lot.shares <= EPS) continue;
    maxP = Math.max(maxP, lot.price ?? lot.priceTicks / N);
    left -= lot.shares;
  }
  return maxP;
}

export function plan(input: PlanInput, p: PlannerParams): PlanAction[] {
  const actions: PlanAction[] = [];
  const { sides } = input;

  if (input.cancelAll) {
    for (const s of SIDES) {
      for (const o of sides[s].open) {
        if (o.cancellable && !o.reserved) actions.push({ kind: "cancel", localId: o.localId, side: s, reason: "close" });
      }
    }
    return actions;
  }

  const FU = sides.UP.filledShares;
  const FD = sides.DOWN.filledShares;
  const D = FU - FD;
  const tol = p.balanceToleranceShares;
  const desired: Record<Side, Desired[]> = { UP: [], DOWN: [] };

  if (Math.abs(D) <= tol + EPS) {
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

    if (p.sameSideOnFill === "shrink" && p.shrinkKeepLevels > 0 && input.allowNewRisk) {
      const idx = Math.max(0, p.ladder.length - p.shrinkKeepLevels);
      const threshold = p.ladder[idx]?.priceTicks ?? 0;
      // 只保留最深的若干档已有挂单（不新增），且保留后单边份数、最坏亏损不超上限
      const hExp = exposureOf(sides[H], p.N, (o) => !o.cancellable);
      const lExp = exposureOf(sides[L], p.N, (o) => !o.cancellable);
      for (const [price, orders] of [...groupByPrice(sides[H].open.filter((o) => !o.reserved && o.cancellable))].sort((a, b) => a[0] - b[0])) {
        if (price > threshold) continue;
        const ids: string[] = [];
        let sh = 0;
        for (const o of orders) {
          const trial = { ...hExp, openShares: hExp.openShares + o.remaining, openCost: hExp.openCost + (o.remaining * o.priceTicks) / p.N };
          if (trial.filled + trial.openShares > p.maxSharesPerSide + EPS) continue;
          if (worstCaseLoss(trial, lExp) > input.maxWorstLoss + EPS) continue;
          hExp.openShares = trial.openShares;
          hExp.openCost = trial.openCost;
          ids.push(o.localId);
          sh += o.remaining;
        }
        if (ids.length > 0) desired[H].push({ priceTicks: price, shares: sh, purpose: "ladder", keepOnly: true, keepIds: ids });
      }
    }

    // 每一对新配对的成本上限：maxPair − 未配对成交中最贵的价格
    const unpairedMax = maxUnpairedPrice(sides[H], need, p.N);
    const budgetTicks = (maxPair: number) => Math.floor((maxPair - unpairedMax) * p.N + EPS);
    // 不能和自己另一侧的挂单交叉（自成交）
    const hPrices = [
      ...desired[H].map((d) => d.priceTicks),
      ...sides[H].open.filter((o) => !o.cancellable && !o.reserved).map((o) => o.priceTicks),
    ];
    const selfCap = hPrices.length > 0 ? p.N - 1 - Math.max(...hPrices) : Number.POSITIVE_INFINITY;
    const askL = input.bestAsk[L];
    const postOnlyCap = askL !== null ? askL - 1 : Number.POSITIVE_INFINITY;
    // "保留已有挂单"的价格上限：只看成本与自成交（已有挂单碰到对手价是好事，不因此撤掉）
    const holdBase = Math.min(budgetTicks(p.maxPairCost), selfCap);
    const holdChase = p.chase.enabled
      ? Math.min(budgetTicks(p.chase.maxPairCost), p.chase.maxPriceTicks, selfCap)
      : Number.NEGATIVE_INFINITY;
    // "新挂单"的价格上限：再加上 post-only（不能吃单）；卖盘为空时不追价
    const placeBase = Math.min(holdBase, postOnlyCap);
    const placeChase = askL === null ? Number.NEGATIVE_INFINITY : Math.min(holdChase, postOnlyCap);

    const capShares = Math.max(0, p.maxSharesPerSide - sides[L].filledShares);
    /** 本轮要主动去配平的份数 */
    const pairTarget = Math.min(need, capShares);
    /** 不裁剪且允许新增风险时，轻的一侧保留整条梯子；否则只保留配平所需 */
    const trim = p.trimOppositeToImbalance || !input.allowNewRisk;
    const keepTarget = trim ? pairTarget : capShares;

    const baseLevels = p.ladder.filter((l) => l.priceTicks <= placeBase);
    const bestBase = baseLevels[0]?.priceTicks ?? Number.NEGATIVE_INFINITY;
    let preferred: { price: number; purpose: OrderPurpose } | null = null;
    if (p.chase.enabled && placeChase > bestBase && placeChase > 0) preferred = { price: placeChase, purpose: "chase" };
    else if (baseLevels.length > 0) preferred = { price: bestBase, purpose: "pair" };

    // 不可撤的挂单无论如何都还在（可能成交），先计入已有配平量
    let have = 0;
    for (const o of sides[L].open.filter((x) => !x.cancellable && !x.reserved)) {
      desired[L].push({ priceTicks: o.priceTicks, shares: o.remaining, purpose: o.purpose, keepOnly: true, keepIds: [o.localId] });
      have += o.remaining;
    }
    const holdAny = Math.max(holdBase, holdChase);
    const acceptable = sides[L].open
      .filter((o) => o.cancellable && o.priceTicks <= holdAny)
      .sort((a, b) => b.priceTicks - a.priceTicks || a.remaining - b.remaining);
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
    /** trimOppositeToImbalance=false：轻的一侧多保留的梯子挂单，份数不超过 limit，且保留后最坏亏损不超上限 */
    const keepRest = (list: OpenOrderView[], limit: number) => {
      let kept = 0;
      const chosen = new Set(desired[L].flatMap((d) => d.keepIds ?? []));
      const hExp = exposureOf(sides[H], p.N, () => true);
      const lExp = exposureOf(sides[L], p.N, (o) => !o.cancellable || chosen.has(o.localId));
      for (const o of list) {
        if (kept + o.remaining > limit + EPS) continue;
        const trial = { ...lExp, openShares: lExp.openShares + o.remaining, openCost: lExp.openCost + (o.remaining * o.priceTicks) / p.N };
        if (worstCaseLoss(hExp, trial) > input.maxWorstLoss + EPS) continue;
        lExp.openShares = trial.openShares;
        lExp.openCost = trial.openCost;
        desired[L].push({ priceTicks: o.priceTicks, shares: o.remaining, purpose: o.purpose, keepOnly: true, keepIds: [o.localId] });
        kept += o.remaining;
      }
    };

    if (pairTarget > EPS) {
      if (!input.canPlace || preferred === null) {
        have += keepSelect(acceptable, pairTarget - have, false);
        if (!trim) {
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
        if (!trim) {
          const chosen = new Set(desired[L].flatMap((d) => d.keepIds ?? []));
          keepRest(acceptable.filter((o) => !chosen.has(o.localId)), Math.max(0, keepTarget - pairTarget));
        }
      }
    }
  }

  // —— 与现有挂单做差 ——
  const cancels: Extract<PlanAction, { kind: "cancel" }>[] = [];
  const places: { side: Side; d: Desired; shares: number }[] = [];
  for (const s of SIDES) {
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
    for (const [price, orders] of groupByPrice(sides[s].open.filter((o) => !o.reserved))) {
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
      // 2) 其余：非精确模式下保留到不超过目标量；精确模式下全部撤掉
      for (const o of [...rest].sort((a, b) => b.remaining - a.remaining)) {
        if (d && !d.exact && kept + o.remaining <= target + EPS) kept += o.remaining;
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
  const cancelled = new Set(cancels.map((c) => c.localId));
  const st: Record<Side, Exposure> = {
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
  const sideTotal = (s: Side) => st[s].filled + st[s].openShares;
  const withAdd = (adds: { side: Side; shares: number; cost: number }[]) => {
    const t: Record<Side, Exposure> = { UP: { ...st.UP }, DOWN: { ...st.DOWN } };
    for (const a of adds) {
      t[a.side].openShares += a.shares;
      t[a.side].openCost += a.cost;
    }
    return t;
  };
  let newCost = 0;
  const commit = (side: Side, priceTicks: number, shares: number, cost: number, purpose: OrderPurpose) => {
    st[side].openShares += shares;
    st[side].openCost += cost;
    newCost += cost;
    actions.push({ kind: "place", side, priceTicks, shares, purpose, reason: purpose });
  };
  const crosses = (side: Side, priceTicks: number) => {
    const ask = input.bestAsk[side];
    return ask !== null && priceTicks >= ask; // 会吃单 → 跳过（post-only 也会被拒）
  };

  // 1) 配对 / 追价单：不得突破单边份数；不得让最坏亏损超过 max(当前, 预算)；禁止新增风险时不得增加最坏亏损
  for (const pl of places.filter((x) => x.d.purpose !== "ladder").sort((a, b) => b.d.priceTicks - a.d.priceTicks)) {
    const { side, d } = pl;
    if (crosses(side, d.priceTicks)) continue;
    const minSh = minSharesAt(d.priceTicks, p.N, p.minOrderValueUsd);
    let shares = pl.shares;
    if (shares < minSh - EPS) {
      // 为满足最小下单额而向上取整：只在超出部分不超过容差时才允许（否则成交后会反向失衡、来回追单）
      if (minSh - shares > tol + EPS) continue;
      shares = minSh;
    }
    for (const clip of splitClips(shares, p.clipShares, minSh)) {
      const addCost = (clip * d.priceTicks) / p.N;
      if (newCost + addCost > input.fundsAvailable + EPS) break;
      if (sideTotal(side) + clip > p.maxSharesPerSide + EPS) break;
      const before = worstCaseLoss(st.UP, st.DOWN);
      const t = withAdd([{ side, shares: clip, cost: addCost }]);
      const after = worstCaseLoss(t.UP, t.DOWN);
      const limit = input.allowNewRisk ? Math.max(before, input.maxWorstLoss) : before;
      if (after > limit + EPS) break;
      commit(side, d.priceTicks, clip, addCost, d.purpose);
    }
  }

  // 2) 梯子单：同一价位涨跌成对下单（资金/额度不够一对就停），由高价到低价
  if (input.allowNewRisk) {
    const ladderPlaces = places.filter((x) => x.d.purpose === "ladder");
    const prices = [...new Set(ladderPlaces.map((x) => x.d.priceTicks))].sort((a, b) => b - a);
    ladder: for (const price of prices) {
      const minSh = minSharesAt(price, p.N, p.minOrderValueUsd);
      const clipsOf = (side: Side): number[] => {
        const pl = ladderPlaces.find((x) => x.side === side && x.d.priceTicks === price);
        if (!pl || crosses(side, price) || pl.shares < minSh - EPS) return []; // 会吃单或零头不补
        return splitClips(pl.shares, p.clipShares, minSh);
      };
      const up = clipsOf("UP");
      const down = clipsOf("DOWN");
      for (let i = 0; i < Math.max(up.length, down.length); i++) {
        const adds: { side: Side; shares: number; cost: number }[] = [];
        if (up[i] !== undefined) adds.push({ side: "UP", shares: up[i]!, cost: (up[i]! * price) / p.N });
        if (down[i] !== undefined) adds.push({ side: "DOWN", shares: down[i]!, cost: (down[i]! * price) / p.N });
        const addCost = sum(adds.map((a) => a.cost));
        if (newCost + addCost > input.fundsAvailable + EPS) break ladder;
        if (committed() + addCost > input.maxCommittedCost + EPS) break ladder;
        if (adds.some((a) => sideTotal(a.side) + a.shares > p.maxSharesPerSide + EPS)) break ladder;
        const t = withAdd(adds);
        if (worstCaseLoss(t.UP, t.DOWN) > input.maxWorstLoss + EPS) break ladder;
        for (const a of adds) commit(a.side, price, a.shares, a.cost, "ladder");
      }
    }
  }
  return actions;
}

/** 一侧的敞口：已成交 + 满足条件的挂单（含结算确认窗口内的剩余份数） */
function exposureOf(side: SideState, N: number, include: (o: OpenOrderView) => boolean): Exposure {
  const e: Exposure = { filled: side.filledShares, cost: side.filledCost, openShares: 0, openCost: 0 };
  for (const o of side.open) {
    if (!o.reserved && !include(o)) continue;
    e.openShares += o.remaining;
    e.openCost += (o.remaining * o.priceTicks) / N;
  }
  return e;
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
