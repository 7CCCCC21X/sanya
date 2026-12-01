/**
 * 报表：按策略文档第 1 节（利润拆解）与 4.5 节（监控指标）输出。
 * - 盈亏、成本、ROI 只统计已结算的盘；未结算（超时/查不到结果）的盘单独列出；
 * - 双边成交率给出两种口径：宽松（两边都有成交）与严格（较少一边 ≥ 较多一边的 80%）；
 * - 配平覆盖率 = Σ较少一边份数 / Σ较多一边份数；裸露份数 = Σ|涨−跌|（承担方向风险的份数）。
 */
import type { Side } from "../core/types.js";
import type { RoundRecord } from "../store/journal.js";
import { tzParts } from "../util/time.js";
import { flaggedLevels, hitRateOf, levelStats } from "./levels.js";

export interface ReportOptions {
  tz: string;
  minSamples: number;
  margin: number;
}

export interface ReportSummary {
  rounds: number;
  quoted: number;
  withFills: number;
  /** 两边都有成交 */
  twoSided: number;
  /** 较少一边 ≥ 较多一边 80% */
  strictTwoSided: number;
  /** 已结算且有成交的盘（盈亏口径） */
  resolvedWithFills: number;
  /** 未结算（有成交但没有结果）的盘数与其成本 */
  unresolved: number;
  unresolvedCost: number;
  /** 已结算盘的买入成本 */
  cost: number;
  pnl: number;
  oneSided: number;
  locked: number;
  residual: number;
  rebateEst: number;
  pairedShares: number;
  nakedShares: number;
  bySide: Record<Side, number>;
}

const EPS = 1e-9;
const STRICT_RATIO = 0.8;

export function summarize(records: RoundRecord[]): ReportSummary {
  const s: ReportSummary = {
    rounds: records.length,
    quoted: 0,
    withFills: 0,
    twoSided: 0,
    strictTwoSided: 0,
    resolvedWithFills: 0,
    unresolved: 0,
    unresolvedCost: 0,
    cost: 0,
    pnl: 0,
    oneSided: 0,
    locked: 0,
    residual: 0,
    rebateEst: 0,
    pairedShares: 0,
    nakedShares: 0,
    bySide: { UP: 0, DOWN: 0 },
  };
  for (const r of records) {
    if (r.quoted) s.quoted++;
    const up = r.fills.UP.shares;
    const down = r.fills.DOWN.shares;
    const any = up > EPS || down > EPS;
    if (any) s.withFills++;
    if (up > EPS && down > EPS) s.twoSided++;
    if (any && Math.min(up, down) >= STRICT_RATIO * Math.max(up, down) - EPS) s.strictTwoSided++;
    s.pairedShares += Math.min(up, down);
    s.nakedShares += Math.abs(up - down);
    s.rebateEst += r.rebateEst ?? 0;
    const cost = r.fills.UP.cost + r.fills.DOWN.cost;
    if (!r.pnl || r.winner === "UNRESOLVED") {
      if (any) {
        s.unresolved++;
        s.unresolvedCost += cost;
      }
      continue;
    }
    if (any) s.resolvedWithFills++;
    s.cost += cost;
    s.pnl += r.pnl.total;
    s.oneSided += r.pnl.oneSided;
    s.locked += r.pnl.locked;
    s.residual += r.pnl.residual;
    for (const side of ["UP", "DOWN"] as const) {
      const f = r.fills[side];
      const pay = r.winner === side ? 1 : r.winner === "TIE" ? 0.5 : 0;
      s.bySide[side] += f.shares * pay - f.cost;
    }
  }
  return s;
}

const usd = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pad = (s: string, w: number) => {
  // 中文字符按 2 个宽度对齐
  const width = [...s].reduce((a, ch) => a + (/[一-鿿＀-￯]/.test(ch) ? 2 : 1), 0);
  return s + " ".repeat(Math.max(0, w - width));
};

export function buildReport(records: RoundRecord[], opts: ReportOptions, title = "BTC 5m 做市报表"): string {
  const lines: string[] = [];
  lines.push(`==================== ${title} ====================`);
  if (records.length === 0) {
    lines.push("暂无已结束的盘。先运行 npm run paper（纸面）或 npm run sim（离线模拟）。");
    return lines.join("\n");
  }
  const s = summarize(records);
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const r of records) {
    if (r.startsAt < first) first = r.startsAt;
    if (r.startsAt > last) last = r.startsAt;
  }
  const fmt = (ms: number) => {
    const p = tzParts(ms, opts.tz);
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  };
  lines.push(`区间：${fmt(first)} ~ ${fmt(last)}（${opts.tz}）`);
  lines.push(`盘数：记录 ${s.rounds}｜挂过单 ${s.quoted}｜有成交 ${s.withFills}｜两边都成交 ${s.twoSided}｜基本配平(≥80%) ${s.strictTwoSided}`);
  lines.push(`已结算有成交 ${s.resolvedWithFills} 盘：买入成本 $${s.cost.toFixed(2)}｜总盈亏 ${usd(s.pnl)}｜ROI ${s.cost > 0 ? pct(s.pnl / s.cost) : "-"}`);
  if (s.unresolved > 0) {
    lines.push(`⚠️ 未结算 ${s.unresolved} 盘（成本 $${s.unresolvedCost.toFixed(2)}，未计入盈亏与 ROI；请到 predict.fun 核对结果）`);
  }
  const twoRate = s.withFills > 0 ? s.twoSided / s.withFills : 0;
  const strictRate = s.withFills > 0 ? s.strictTwoSided / s.withFills : 0;
  lines.push(
    `双边成交率 ${pct(twoRate)}（两边都成交 / 有成交，目标 ≥ 40%）${s.withFills > 0 && twoRate < 0.4 ? "  ⚠️ 低于目标" : ""}｜严格口径 ${pct(strictRate)}`,
  );
  const coverage = s.pairedShares + s.nakedShares > EPS ? s.pairedShares / (s.pairedShares + s.nakedShares) : 0;
  lines.push(`配平覆盖率 ${pct(coverage)}（已配对份数 ${s.pairedShares.toFixed(2)}｜裸露份数 ${s.nakedShares.toFixed(2)}，裸露部分承担方向风险）`);
  lines.push("");
  lines.push("—— 利润拆解（文档第 1 节口径，仅已结算的盘）——");
  lines.push(`  仅一边成交            ${usd(s.oneSided)}`);
  lines.push(`  两边成交·锁定价差      ${usd(s.locked)}`);
  lines.push(`  两边成交·残余失衡      ${usd(s.residual)}`);
  lines.push(`  合计                  ${usd(s.pnl)}`);
  if (s.oneSided < 0) {
    const ok = s.locked > -s.oneSided;
    lines.push(`  锁定价差 vs 单边亏损：${usd(s.locked)} vs ${usd(s.oneSided)} → ${ok ? "✓ 锁定价差覆盖单边亏损" : "⚠️ 锁定价差未能覆盖单边亏损"}`);
  }
  lines.push(`  估算 maker 返佣（未计入盈亏）：$${s.rebateEst.toFixed(2)}`);
  lines.push("");

  lines.push("—— 各档位：单边成交押中率（按份数加权）vs 保本价（=挂价）——");
  lines.push(`  ${pad("价位", 8)}${pad("单边次数", 10)}${pad("押中率", 9)}${pad("保本", 8)}${pad("差值", 9)}${pad("单边盈亏", 12)}${pad("双边次数", 10)}`);
  const statMap = levelStats(records);
  const stats = [...statMap.values()].sort((a, b) => b.price - a.price);
  const flagged = new Set(flaggedLevels(statMap, opts.minSamples, opts.margin).map((f) => f.price));
  for (const st of stats) {
    const hit = hitRateOf(st);
    const diff = Number.isFinite(hit) ? hit - st.price : NaN;
    const note = flagged.has(st.price) ? "⚠️ 低于保本，降量/停挂" : st.oneSidedN < opts.minSamples ? `样本<${opts.minSamples}` : "";
    lines.push(
      `  ${pad(`${(st.price * 100).toFixed(1)}¢`, 8)}${pad(String(st.oneSidedN), 10)}${pad(Number.isFinite(hit) ? pct(hit) : "-", 9)}${pad(pct(st.price), 8)}${pad(Number.isFinite(diff) ? `${diff >= 0 ? "+" : ""}${(diff * 100).toFixed(1)}点` : "-", 9)}${pad(usd(st.oneSidedPnl), 12)}${pad(String(st.twoSidedN), 10)}${note}`,
    );
  }
  lines.push("");
  lines.push(`—— 按方向 ——  涨(UP) ${usd(s.bySide.UP)}｜跌(DOWN) ${usd(s.bySide.DOWN)}（方向差异多半是行情造成，不要据此偏向一边）`);
  lines.push("");

  // 按开盘小时（工作日/周末）
  const byHour = new Map<string, { n: number; pnl: number }>();
  for (const r of records) {
    if (!r.pnl || r.winner === "UNRESOLVED" || (r.fills.UP.shares <= EPS && r.fills.DOWN.shares <= EPS)) continue;
    const p = tzParts(r.startsAt, opts.tz);
    const weekend = p.weekday === 0 || p.weekday === 6;
    const key = `${weekend ? "周末" : "工作日"} ${String(p.hour).padStart(2, "0")}时`;
    const v = byHour.get(key) ?? { n: 0, pnl: 0 };
    v.n++;
    v.pnl += r.pnl.total;
    byHour.set(key, v);
  }
  if (byHour.size > 0) {
    lines.push(`—— 按开盘时段（${opts.tz}，已结算且有成交的盘）——`);
    const keys = [...byHour.keys()].sort();
    for (const k of keys) {
      const v = byHour.get(k)!;
      lines.push(`  ${pad(k, 14)} ${pad(String(v.n) + " 盘", 8)} ${usd(v.pnl)}`);
    }
  }
  return lines.join("\n");
}
