import { describe, expect, it } from "vitest";
import type { Side } from "../src/core/types.js";
import {
  minSharesAt,
  type OpenOrderView,
  plan,
  type PlanAction,
  type PlanInput,
  type SideState,
  splitClips,
  worstCaseLoss,
} from "../src/strategy/planner.js";
import { emptySide, params } from "./helpers.js";

const P = params();

/** 用默认梯子构造"已挂满"的一侧（每档按 5 份拆单）。 */
function fullLadder(side: Side, skipAbove = 100): OpenOrderView[] {
  const out: OpenOrderView[] = [];
  let i = 0;
  for (const l of P.ladder) {
    if (l.priceTicks > skipAbove) continue;
    for (const clip of splitClips(l.shares, 5, 2.2)) {
      out.push({ localId: `${side}-${l.priceTicks}-${i++}`, priceTicks: l.priceTicks, remaining: clip, cancellable: true, purpose: "ladder" });
    }
  }
  return out;
}

function input(over: Partial<PlanInput> & { sides?: Partial<Record<Side, SideState>> } = {}): PlanInput {
  return {
    sides: { UP: emptySide(), DOWN: emptySide(), ...(over.sides ?? {}) },
    bestAsk: { UP: 52, DOWN: 52 },
    canPlace: true,
    allowNewRisk: true,
    cancelAll: false,
    maxCommittedCost: 1000,
    maxWorstLoss: 1000,
    fundsAvailable: Number.POSITIVE_INFINITY,
    ...over,
  } as PlanInput;
}

const places = (a: PlanAction[]) => a.filter((x): x is Extract<PlanAction, { kind: "place" }> => x.kind === "place");
const cancels = (a: PlanAction[]) => a.filter((x): x is Extract<PlanAction, { kind: "cancel" }> => x.kind === "cancel");
const sharesAt = (a: PlanAction[], side: Side, price: number) =>
  places(a)
    .filter((p) => p.side === side && p.priceTicks === price)
    .reduce((s, p) => s + p.shares, 0);

describe("工具函数", () => {
  it("splitClips：尾单不足最小金额时并入前一单", () => {
    expect(splitClips(12, 5, 2.2)).toEqual([5, 7]);
    expect(splitClips(10, 5, 2.2)).toEqual([5, 5]);
    expect(splitClips(4, 5, 2.2)).toEqual([4]);
    expect(splitClips(2, 5, 2.2)).toEqual([]);
  });

  it("minSharesAt：满足 1.05 USDT 的最少份数", () => {
    expect(minSharesAt(50, 100, 1.05)).toBe(2.1);
    expect(minSharesAt(43, 100, 1.05)).toBe(2.45);
  });

  it("worstCaseLoss：考虑挂单全部成交/不成交的极端情形", () => {
    // 已买涨 10@0.49，跌侧挂 10@0.49 未成交 → 最坏：跌不成交且跌赢，亏 4.9
    expect(worstCaseLoss({ filled: 10, cost: 4.9, openShares: 0, openCost: 0 }, { filled: 0, cost: 0, openShares: 10, openCost: 4.9 })).toBeCloseTo(4.9);
    // 两边各 10@0.49 已成交 → 锁定 +0.2，最坏亏损为 -0.2
    expect(worstCaseLoss({ filled: 10, cost: 4.9, openShares: 0, openCost: 0 }, { filled: 10, cost: 4.9, openShares: 0, openCost: 0 })).toBeCloseTo(-0.2);
  });
});

describe("规划器：对称梯子（文档 4.2）", () => {
  it("无成交时两边对称挂满梯子，每档拆成 5 份小单", () => {
    const a = plan(input(), P);
    expect(cancels(a)).toHaveLength(0);
    for (const s of ["UP", "DOWN"] as const) {
      expect(sharesAt(a, s, 49)).toBe(10);
      expect(sharesAt(a, s, 48)).toBe(10);
      expect(sharesAt(a, s, 47)).toBe(10);
      expect(sharesAt(a, s, 43)).toBe(5);
    }
    expect(places(a)).toHaveLength(20);
    expect(places(a).every((p) => p.shares <= 5 && p.purpose === "ladder")).toBe(true);
    // 每一对（涨+跌最高档）成本 ≤ 0.98
    expect(Math.max(...places(a).map((p) => p.priceTicks)) * 2).toBeLessThanOrEqual(98);
  });

  it("会立即成交（吃单）的档位跳过（post-only）", () => {
    const a = plan(input({ bestAsk: { UP: 48, DOWN: 52 } }), P);
    expect(sharesAt(a, "UP", 49)).toBe(0);
    expect(sharesAt(a, "UP", 48)).toBe(0);
    expect(sharesAt(a, "UP", 47)).toBe(10);
    expect(sharesAt(a, "DOWN", 49)).toBe(10);
  });

  it("每盘成本上限截断梯子，两边仍对称", () => {
    const a = plan(input({ maxCommittedCost: 10 }), P);
    expect(places(a)).toHaveLength(4);
    expect(sharesAt(a, "UP", 49)).toBe(10);
    expect(sharesAt(a, "DOWN", 49)).toBe(10);
  });

  it("最坏亏损上限截断梯子（同一价位涨跌成对下单）", () => {
    const a = plan(input({ maxWorstLoss: 5 }), P);
    expect(places(a).map((p) => `${p.side}${p.priceTicks}`)).toEqual(["UP49", "DOWN49", "UP49", "DOWN49"]);
  });

  it("资金不足时新单总额不超过可用资金", () => {
    const a = plan(input({ fundsAvailable: 5 }), P);
    const cost = places(a).reduce((s, p) => s + (p.shares * p.priceTicks) / 100, 0);
    expect(cost).toBeLessThanOrEqual(5);
  });

  it("canPlace=false 时不下新单", () => {
    expect(places(plan(input({ canPlace: false }), P))).toHaveLength(0);
  });

  it("配平后按剩余额度重新对称挂单", () => {
    const filled = { filledShares: 10, filledCost: 4.9, open: [] };
    const a = plan(input({ sides: { UP: { ...filled }, DOWN: { ...filled } } }), P);
    // 单边上限 50，已有 10 → 剩余 40：49/48/47 各 10，46/45 各 5
    expect(sharesAt(a, "UP", 46)).toBe(5);
    expect(sharesAt(a, "UP", 45)).toBe(5);
    expect(sharesAt(a, "UP", 44)).toBe(0);
    expect(sharesAt(a, "DOWN", 49)).toBe(10);
  });

  it("allowNewRisk=false 且平衡 → 撤掉梯子挂单", () => {
    const a = plan(input({ allowNewRisk: false, sides: { UP: { ...emptySide(), open: fullLadder("UP") }, DOWN: { ...emptySide(), open: fullLadder("DOWN") } } }), P);
    expect(places(a)).toHaveLength(0);
    expect(cancels(a)).toHaveLength(20);
  });
});

describe("规划器：一边成交后（文档 4.3.1）", () => {
  const afterUpFill = (): Record<Side, SideState> => ({
    UP: { filledShares: 10, filledCost: 4.9, open: fullLadder("UP", 48) }, // 49¢ 两单已成交
    DOWN: { filledShares: 0, filledCost: 0, open: fullLadder("DOWN") },
  });

  it("撤掉同侧剩余档位；另一侧只保留配平所需（价格足够接近时不重挂）", () => {
    const a = plan(input({ sides: afterUpFill() }), P);
    const c = cancels(a);
    expect(c.filter((x) => x.side === "UP")).toHaveLength(8); // 涨侧剩余全撤
    // 跌侧：保留 49¢ 两单（10 份 = 需要配平的量），其余撤掉
    expect(c.filter((x) => x.side === "DOWN")).toHaveLength(8);
    expect(c.some((x) => x.localId.startsWith("DOWN-49"))).toBe(false);
    expect(places(a)).toHaveLength(0);
  });

  it("提价配对：价格上限 = min(配对预算, chase.maxPrice, 对手卖价-1tick)", () => {
    const a = plan(input({ sides: afterUpFill() }), params({ chaseHysteresisTicks: 0 }));
    const p = places(a);
    // 预算：(10×0.99 − 4.9)/10 = 0.50；卖价 52 → 51；取 50
    expect(p.every((x) => x.side === "DOWN" && x.priceTicks === 50 && x.purpose === "chase")).toBe(true);
    expect(p.reduce((s, x) => s + x.shares, 0)).toBe(10);
    // 旧的跌侧挂单全部撤掉
    expect(cancels(a).filter((x) => x.side === "DOWN")).toHaveLength(10);
  });

  it("提价受对手卖价约束（保持 maker）", () => {
    const a = plan(input({ sides: afterUpFill(), bestAsk: { UP: 52, DOWN: 50 } }), params({ chaseHysteresisTicks: 0 }));
    // 卖价 50 → 最多挂 49，与已有 49 相同 → 保留已有、无新单
    expect(places(a)).toHaveLength(0);
    expect(cancels(a).some((x) => x.localId.startsWith("DOWN-49"))).toBe(false);
  });

  it("不提价时只用梯子价位配平", () => {
    const a = plan(input({ sides: afterUpFill() }), params({ chase: { enabled: false, maxPairCost: 0.99, maxPriceTicks: 55 } }));
    expect(places(a)).toHaveLength(0);
    expect(cancels(a).filter((x) => x.side === "DOWN")).toHaveLength(8);
  });

  it("已不能下新单时，保留价格合格的已有挂单用于配平", () => {
    const a = plan(input({ sides: afterUpFill(), canPlace: false }), params({ chaseHysteresisTicks: 0 }));
    expect(places(a)).toHaveLength(0);
    const downCancels = cancels(a).filter((x) => x.side === "DOWN");
    expect(downCancels).toHaveLength(8);
    expect(downCancels.some((x) => x.localId.startsWith("DOWN-49"))).toBe(false);
  });

  it("配平量不足最小下单额时向上取整", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 2, filledCost: 0.98, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [] },
    };
    const a = plan(input({ sides }), P);
    const p = places(a);
    expect(p).toHaveLength(1);
    expect(p[0]!.side).toBe("DOWN");
    expect(p[0]!.priceTicks).toBe(50);
    expect(p[0]!.shares).toBe(2.1);
  });

  it("配对单不受梯子成本上限限制（它降低风险）", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 10, filledCost: 4.9, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [] },
    };
    const a = plan(input({ sides, maxCommittedCost: 5, maxWorstLoss: 4.9 }), P);
    expect(places(a).reduce((s, x) => s + x.shares, 0)).toBe(10);
  });

  it("shrink 模式：同侧只保留最深的两档，且配对价不与之交叉", () => {
    const a = plan(input({ sides: afterUpFill() }), params({ sameSideOnFill: "shrink", shrinkKeepLevels: 2 }));
    const upCancels = cancels(a).filter((x) => x.side === "UP");
    // 涨侧剩余：48×2, 47×2, 46, 45, 44, 43 → 保留 44、43，撤 6 单
    expect(upCancels).toHaveLength(6);
    expect(upCancels.some((x) => x.localId.startsWith("UP-44") || x.localId.startsWith("UP-43"))).toBe(false);
  });

  it("两边相差不超过容差视为平衡", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 10.5, filledCost: 5.1, open: [] },
      DOWN: { filledShares: 10, filledCost: 4.9, open: [] },
    };
    const a = plan(input({ sides }), P);
    expect(places(a).every((x) => x.purpose === "ladder")).toBe(true);
  });

  it("cancelAll：撤掉全部可撤挂单", () => {
    const a = plan(input({ cancelAll: true, sides: afterUpFill() }), P);
    expect(places(a)).toHaveLength(0);
    expect(cancels(a)).toHaveLength(8 + 10);
  });

  it("不可撤（未确认）的挂单不发撤单", () => {
    const sides = afterUpFill();
    sides.UP.open = sides.UP.open.map((o) => ({ ...o, cancellable: false }));
    const a = plan(input({ cancelAll: true, sides }), P);
    expect(cancels(a).filter((x) => x.side === "UP")).toHaveLength(0);
  });
});

describe("规划器：配平量精确（不超买）", () => {
  const ov = (localId: string, priceTicks: number, remaining: number, cancellable = true): OpenOrderView => ({
    localId,
    priceTicks,
    remaining,
    cancellable,
    purpose: "ladder",
  });

  it("还能下新单时：已有大单会超出需要量 → 撤掉，改挂精确份数", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 2, filledCost: 0.98, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [ov("big", 49, 5)] },
    };
    const a = plan(input({ sides }), P);
    expect(cancels(a).map((c) => c.localId)).toEqual(["big"]);
    const p = places(a);
    expect(p).toHaveLength(1);
    expect(p[0]!.side).toBe("DOWN");
    expect(p[0]!.shares).toBe(2.1); // 需要 2 份，最小下单额要求 2.1 份 → 超出 0.1 ≤ 容差
  });

  it("不能下新单时：只保留成交后能让失衡变小的挂单", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 2, filledCost: 0.98, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [ov("big", 49, 5), ov("ok", 48, 3)] },
    };
    const a = plan(input({ sides, canPlace: false }), P);
    // 5 份：成交后反向失衡 3 > 2 → 撤；3 份：反向失衡 1 ≤ 容差 → 保留
    expect(cancels(a).map((c) => c.localId)).toEqual(["big"]);
    expect(places(a)).toHaveLength(0);
  });

  it("不可撤（撤单中/结果不确定）的挂单先计入配平量，不会再补单", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 10, filledCost: 4.9, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [ov("pending", 47, 10, false), ov("x", 49, 5)] },
    };
    const a = plan(input({ sides }), P);
    expect(places(a)).toHaveLength(0);
    expect(cancels(a).map((c) => c.localId)).toEqual(["x"]);
  });

  it("同一价位有多笔挂单时，按明确选中的订单保留，而不是按大小", () => {
    const sides: Record<Side, SideState> = {
      UP: { filledShares: 3, filledCost: 1.47, open: [] },
      DOWN: { filledShares: 0, filledCost: 0, open: [ov("a5", 49, 5), ov("b3", 49, 3)] },
    };
    const a = plan(input({ sides }), params({ chase: { enabled: false, maxPairCost: 0.99, maxPriceTicks: 55 } }));
    // 需要 3 份：保留恰好 3 份的那笔，撤掉 5 份的
    expect(cancels(a).map((c) => c.localId)).toEqual(["a5"]);
    expect(places(a)).toHaveLength(0);
  });
});
