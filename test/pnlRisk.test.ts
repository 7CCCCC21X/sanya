import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema, deepMerge, validateConfig } from "../src/config.js";
import { RiskManager } from "../src/risk/risk.js";
import { flaggedLevels, levelStats } from "../src/stats/levels.js";
import { computePnl, emptySideFills, estimateRebate, type SideFills } from "../src/stats/pnl.js";
import { buildReport, summarize } from "../src/stats/report.js";
import type { RoundRecord } from "../src/store/journal.js";

const sf = (shares: number, price: number): SideFills => ({ shares, cost: shares * price, levels: { [String(price)]: shares } });

describe("盈亏拆解（文档第 1 节口径）", () => {
  it("仅一边成交", () => {
    const p = computePnl({ UP: sf(10, 0.48), DOWN: emptySideFills() }, "DOWN");
    expect(p.total).toBeCloseTo(-4.8);
    expect(p.oneSided).toBeCloseTo(-4.8);
    expect(p.locked).toBe(0);
  });

  it("两边成交：锁定价差 + 残余失衡 = 合计", () => {
    const fills = { UP: sf(15, 0.47), DOWN: sf(10, 0.49) };
    for (const w of ["UP", "DOWN", "TIE"] as const) {
      const p = computePnl(fills, w);
      expect(p.locked).toBeCloseTo(10 * (1 - 0.47 - 0.49));
      expect(p.locked + p.residual).toBeCloseTo(p.total);
      expect(p.oneSided).toBe(0);
    }
    expect(computePnl(fills, "UP").residual).toBeCloseTo(5 * (1 - 0.47));
    expect(computePnl(fills, "DOWN").residual).toBeCloseTo(-5 * 0.47);
  });

  it("maker 返佣估算", () => {
    // 费率 200bps，价格 0.48 → taker 每份费 0.02×0.48；返佣 25%
    expect(estimateRebate({ UP: sf(10, 0.48), DOWN: emptySideFills() }, 200, 2500)).toBeCloseTo(10 * 0.02 * 0.48 * 0.25);
  });
});

describe("风控", () => {
  const cfg = ConfigSchema.parse({}).risk;
  const dir = mkdtempSync(join(tmpdir(), "risk-"));

  it("周末北京时间 12 时、19 时暂停", () => {
    const rm = new RiskManager(cfg, join(dir, "STOP"));
    // 2026-11-28 是周六。北京 12:05 = UTC 04:05
    expect(rm.pauseReason(Date.parse("2026-11-28T04:05:00Z"))).toMatch(/周六 12 时/);
    expect(rm.pauseReason(Date.parse("2026-11-29T11:30:00Z"))).toMatch(/周日 19 时/);
    expect(rm.pauseReason(Date.parse("2026-11-28T05:05:00Z"))).toBeNull(); // 13 时
    expect(rm.pauseReason(Date.parse("2026-11-30T04:05:00Z"))).toBeNull(); // 周一 12 时
  });

  it("累计亏损熔断与 STOP 文件", () => {
    const stop = join(dir, "STOP2");
    const rm = new RiskManager(cfg, stop);
    expect(rm.newRiskBlockedReason()).toBeNull();
    rm.addSettlement(-150);
    expect(rm.newRiskBlockedReason()).toBeNull();
    rm.addSettlement(-60);
    expect(rm.newRiskBlockedReason()).toMatch(/累计亏损/);
    const rm2 = new RiskManager(cfg, stop);
    writeFileSync(stop, "");
    expect(rm2.newRiskBlockedReason()).toMatch(/STOP/);
  });

  it("全局敞口：每盘最坏亏损上限随剩余额度收缩", () => {
    const rm = new RiskManager(cfg, join(dir, "x"));
    expect(rm.maxWorstLossFor(0, 0)).toBe(50);
    expect(rm.maxWorstLossFor(10, 140)).toBe(20); // 150-140 = 10 剩余 + 本盘已占 10
    expect(rm.maxWorstLossFor(0, 200)).toBe(0);
  });
});

describe("配置", () => {
  it("默认配置合法", () => {
    expect(validateConfig(ConfigSchema.parse({}))).toEqual([]);
  });

  it("涨挂价 + 跌挂价必须 < 1", () => {
    const cfg = ConfigSchema.parse({ ladder: [{ price: 0.5, shares: 10 }] });
    expect(validateConfig(cfg).filter((i) => i.level === "error").map((i) => i.msg).join()).toMatch(/maxPairCost/);
  });

  it("梯子价格必须递减", () => {
    const cfg = ConfigSchema.parse({ ladder: [{ price: 0.47, shares: 5 }, { price: 0.48, shares: 5 }] });
    expect(validateConfig(cfg).filter((i) => i.level === "error").map((i) => i.msg).join()).toMatch(/递减/);
  });

  it("deepMerge：对象递归合并，数组整体覆盖", () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { b: 3 }, l: [9] })).toEqual({ a: { b: 3, c: 2 }, l: [9] });
  });
});

describe("报表与档位监控", () => {
  const rec = (winner: "UP" | "DOWN", up: SideFills, down: SideFills, startsAt = Date.parse("2026-11-30T04:00:00Z")): RoundRecord => {
    const fills = { UP: up, DOWN: down };
    return {
      v: 1,
      mode: "paper",
      series: "btc-updown-5m",
      slug: `r${Math.random()}`,
      marketId: 1,
      startsAt,
      endsAt: startsAt + 300_000,
      settledAt: startsAt + 400_000,
      winner,
      quoted: true,
      orders: { placed: 1, cancelled: 0, rejected: 0 },
      fills,
      pnl: computePnl(fills, winner),
      rebateEst: 0,
      feeRateBps: 200,
      makerRebateBps: 0,
      maxCommittedCost: 10,
    };
  };

  it("单边押中率低于保本价 margin 以上的档位被标记", () => {
    const recs: RoundRecord[] = [];
    for (let i = 0; i < 60; i++) recs.push(rec(i < 24 ? "UP" : "DOWN", sf(5, 0.48), emptySideFills())); // 押中率 40% < 48%-2
    for (let i = 0; i < 60; i++) recs.push(rec(i < 30 ? "UP" : "DOWN", sf(5, 0.46), emptySideFills())); // 50% ≥ 46%
    const stats = levelStats(recs);
    expect(stats.get("0.48")!.oneSidedN).toBe(60);
    const flags = flaggedLevels(stats, 50, 0.02);
    expect(flags.map((f) => f.price)).toEqual([0.48]);
  });

  it("汇总：双边成交率与拆解", () => {
    const recs = [rec("UP", sf(10, 0.48), sf(10, 0.49)), rec("DOWN", sf(5, 0.48), emptySideFills())];
    const s = summarize(recs);
    expect(s.withFills).toBe(2);
    expect(s.twoSided).toBe(1);
    expect(s.locked).toBeCloseTo(0.3);
    expect(s.oneSided).toBeCloseTo(-2.4);
    const text = buildReport(recs, { tz: "Asia/Shanghai", minSamples: 50, margin: 0.02 });
    expect(text).toContain("双边成交率 50.0%");
    expect(text).toContain("锁定价差");
  });
});
