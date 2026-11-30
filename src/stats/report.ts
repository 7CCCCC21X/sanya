/**
 * 报表：按策略文档第 1 节（利润拆解）与 4.5 节（监控指标）输出。
 */
import type { Side } from "../core/types.js";
import type { RoundRecord } from "../store/journal.js";
import { tzParts } from "../util/time.js";
import { flaggedLevels, levelStats } from "./levels.js";

export interface ReportOptions {
  tz: string;
  minSamples: number;
  margin: number;
}

export interface ReportSummary {
  rounds: number;
  quoted: number;
  withFills: number;
  twoSided: number;
  cost: number;
  pnl: number;
  oneSided: number;
  locked: number;
  residual: number;
  rebateEst: number;
  bySide: Record<Side, number>;
}

const EPS = 1e-9;

export function summarize(records: RoundRecord[]): ReportSummary {
  const s: ReportSummary = {
    rounds: records.length,
    quoted: 0,
    withFills: 0,
    twoSided: 0,
    cost: 0,
    pnl: 0,
    oneSided: 0,
    locked: 0,
    residual: 0,
    rebateEst: 0,
    bySide: { UP: 0, DOWN: 0 },
  };
  for (const r of records) {
    if (r.quoted) s.quoted++;
    const up = r.fills.UP.shares > EPS;
    const down = r.fills.DOWN.shares > EPS;
    if (up || down) s.withFills++;
    if (up && down) s.twoSided++;
    s.cost += r.fills.UP.cost + r.fills.DOWN.cost;
    s.rebateEst += r.rebateEst ?? 0;
    if (!r.pnl) continue;
    s.pnl += r.pnl.total;
    s.oneSided += r.pnl.oneSided;
    s.locked += r.pnl.locked;
    s.residual += r.pnl.residual;
    if (r.winner !== "UNRESOLVED") {
      for (const side of ["UP", "DOWN"] as const) {
        const f = r.fills[side];
        const pay = r.winner === side ? 1 : r.winner === "TIE" ? 0.5 : 0;
        s.bySide[side] += f.shares * pay - f.cost;
      }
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
  const s = summarize(records);
  lines.push(`==================== ${title} ====================`);
  if (records.length === 0) {
    lines.push("暂无已结束的盘。先运行 npm run paper（纸面）或 npm run sim（离线模拟）。");
    return lines.join("\n");
  }
  const first = Math.min(...records.map((r) => r.startsAt));
  const last = Math.max(...records.map((r) => r.startsAt));
  const fmt = (ms: number) => {
    const p = tzParts(ms, opts.tz);
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  };
  lines.push(`区间：${fmt(first)} ~ ${fmt(last)}（${opts.tz}）`);
  lines.push(`盘数：记录 ${s.rounds}｜挂过单 ${s.quoted}｜有成交 ${s.withFills}｜两边都成交 ${s.twoSided}`);
  lines.push(`买入总成本 $${s.cost.toFixed(2)}｜总盈亏 ${usd(s.pnl)}｜ROI ${s.cost > 0 ? pct(s.pnl / s.cost) : "-"}`);
  const twoRate = s.withFills > 0 ? s.twoSided / s.withFills : 0;
  lines.push(`双边成交率 ${pct(twoRate)}（两边都成交 / 有成交，目标 ≥ 40%）${s.withFills > 0 && twoRate < 0.4 ? "  ⚠️ 低于目标" : ""}`);
  lines.push("");
  lines.push("—— 利润拆解（文档第 1 节口径）——");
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

  lines.push("—— 各档位：单边成交押中率 vs 保本价（=挂价）——");
  lines.push(`  ${pad("价位", 8)}${pad("单边次数", 10)}${pad("押中率", 9)}${pad("保本", 8)}${pad("差值", 9)}${pad("单边盈亏", 12)}${pad("双边次数", 10)}`);
  const stats = [...levelStats(records).values()].sort((a, b) => b.price - a.price);
  const flagged = new Set(flaggedLevels(levelStats(records), opts.minSamples, opts.margin).map((f) => f.price));
  for (const st of stats) {
    const hit = st.oneSidedN > 0 ? st.oneSidedWins / st.oneSidedN : NaN;
    const diff = Number.isFinite(hit) ? hit - st.price : NaN;
    const note = flagged.has(st.price)
      ? "⚠️ 低于保本，降量/停挂"
      : st.oneSidedN < opts.minSamples
        ? `样本<${opts.minSamples}`
        : "";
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
    if (!r.pnl || (r.fills.UP.shares <= EPS && r.fills.DOWN.shares <= EPS)) continue;
    const p = tzParts(r.startsAt, opts.tz);
    const weekend = p.weekday === 0 || p.weekday === 6;
    const key = `${weekend ? "周末" : "工作日"} ${String(p.hour).padStart(2, "0")}时`;
    const v = byHour.get(key) ?? { n: 0, pnl: 0 };
    v.n++;
    v.pnl += r.pnl.total;
    byHour.set(key, v);
  }
  if (byHour.size > 0) {
    lines.push(`—— 按开盘时段（${opts.tz}，有成交的盘）——`);
    const keys = [...byHour.keys()].sort();
    for (const k of keys) {
      const v = byHour.get(k)!;
      lines.push(`  ${pad(k, 14)} ${pad(String(v.n) + " 盘", 8)} ${usd(v.pnl)}`);
    }
  }
  return lines.join("\n");
}
