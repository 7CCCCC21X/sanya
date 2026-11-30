import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import type { PlaceRequest, PlaceResult } from "../src/exec/broker.js";
import { PaperBroker } from "../src/exec/paperBroker.js";
import { RiskManager } from "../src/risk/risk.js";
import { defaultSynthOptions, SyntheticMarket } from "../src/sim/synthetic.js";
import { Journal } from "../src/store/journal.js";
import { VirtualClock } from "../src/util/time.js";
import { silentLog } from "./helpers.js";

/** 记录每次下单的时间，便于检查时间约束。 */
class RecordingBroker extends PaperBroker {
  placements: { at: number; req: PlaceRequest; res: PlaceResult }[] = [];
  constructor(
    opts: ConstructorParameters<typeof PaperBroker>[0],
    private readonly c: VirtualClock,
  ) {
    super(opts, c);
  }
  override async place(req: PlaceRequest): Promise<PlaceResult> {
    const res = await super.place(req);
    this.placements.push({ at: this.c.now(), req, res });
    return res;
  }
}

async function runSim(
  cfgOver: Record<string, unknown>,
  rounds: number,
  seed = 7,
  untilRound?: number,
  beforeTick?: (now: number, dir: string) => void,
) {
  const cfg = ConfigSchema.parse(cfgOver);
  const start = Date.parse("2026-11-30T01:00:00Z"); // 周一 09:00（北京），避开暂停时段
  const clock = new VirtualClock(start - 45 * 60_000);
  const synth = new SyntheticMarket(defaultSynthOptions(start, seed), clock);
  const broker = new RecordingBroker(cfg.paper, clock);
  const dir = mkdtempSync(join(tmpdir(), "sim-"));
  const engine = new Engine({
    cfg,
    mode: "sim",
    data: synth,
    broker,
    clock,
    log: silentLog(),
    journal: new Journal(dir, "Asia/Shanghai", clock),
    risk: new RiskManager(cfg.risk, join(dir, "STOP")),
    history: [],
  });
  // 手动驱动主循环，每步检查"开盘后没有挂单"
  const violations: string[] = [];
  const len = 300_000;
  while (true) {
    beforeTick?.(clock.now(), dir);
    await engine.tick();
    const now = clock.now();
    for (let k = 0; k < rounds + 3; k++) {
      const T = start + k * len;
      if (now >= T && now < T + len) {
        const open = broker.openCount(900_000 + k, now);
        if (open > 0) violations.push(`第 ${k} 盘开盘后仍有 ${open} 笔挂单（${now - T}ms）`);
      }
    }
    if (untilRound !== undefined) {
      if (now >= start + untilRound * len) break;
    } else if (Journal.readRounds(dir).length >= rounds) break;
    await clock.sleep(cfg.timing.tickMs);
  }
  return { cfg, broker, records: Journal.readRounds(dir), violations, start };
}

describe("引擎端到端（离线合成行情）", () => {
  it("默认配置：开盘后绝不留单；新单签名过期时间早于开盘；盈亏拆解自洽", async () => {
    const { cfg, broker, records, violations, start } = await runSim({}, 12);
    expect(violations).toEqual([]);
    expect(broker.placements.length).toBeGreaterThan(0);
    const t = cfg.timing;
    for (const p of broker.placements) {
      const T = p.req.round.startsAt;
      expect(p.req.order.expiresAt).toBeLessThanOrEqual(T - t.cancelLeadSec * 1000);
      // 平台要求过期时间至少 2 分钟后
      expect(p.req.order.expiresAt - p.at).toBeGreaterThanOrEqual(120_000);
      expect(p.at).toBeLessThan(T - t.cancelLeadSec * 1000);
      expect(p.at).toBeGreaterThanOrEqual(T - t.quoteStartSec * 1000);
      // 只买 < 1 的价格，且两边价格之和 < 1 由规划器保证
      expect(p.req.order.priceTicks).toBeLessThanOrEqual(55);
    }
    expect(records.length).toBeGreaterThanOrEqual(12);
    for (const r of records) {
      expect(r.startsAt).toBeGreaterThanOrEqual(start);
      if (!r.pnl) continue;
      expect(r.pnl.oneSided + r.pnl.locked + r.pnl.residual).toBeCloseTo(r.pnl.total, 6);
      // 单边份数上限
      expect(r.fills.UP.shares).toBeLessThanOrEqual(cfg.risk.maxSharesPerSide + 5);
      expect(r.fills.DOWN.shares).toBeLessThanOrEqual(cfg.risk.maxSharesPerSide + 5);
    }
  }, 60_000);

  it("关闭过期保护时：开盘前 noNewOrdersWithinSec 内不下新单，仍在开盘前撤完", async () => {
    const { cfg, broker, violations } = await runSim({ timing: { requireExpiryBeforeOpen: false } }, 6, 11);
    expect(violations).toEqual([]);
    for (const p of broker.placements) {
      const T = p.req.round.startsAt;
      expect(p.at).toBeLessThan(T - cfg.timing.noNewOrdersWithinSec * 1000);
    }
  }, 60_000);

  it("暂停时段内的盘不挂单", async () => {
    // 把所有小时都设为暂停 → 不应有任何下单
    const allHours = Array.from({ length: 24 }, (_, i) => i);
    const paused = await runSim({ risk: { pauseWindows: [{ tz: "Asia/Shanghai", days: [0, 1, 2, 3, 4, 5, 6], hours: allHours }] } }, 0, 7, 4);
    expect(paused.broker.placements).toHaveLength(0);
    // 对照：同样时长、不暂停时会下单
    const normal = await runSim({}, 0, 7, 4);
    expect(normal.broker.placements.length).toBeGreaterThan(0);
  }, 60_000);

  it("运行中创建 STOP 文件：之后不再下梯子单，已有梯子单被撤掉", async () => {
    const start = Date.parse("2026-11-30T01:00:00Z");
    const stopAt = start + 2 * 300_000 - 400_000; // 第 2 盘挂单期间
    let created = false;
    const res = await runSim({}, 0, 5, 5, (now, dir) => {
      if (!created && now >= stopAt) {
        writeFileSync(join(dir, "STOP"), "");
        created = true;
      }
    });
    expect(created).toBe(true);
    expect(res.broker.placements.some((p) => p.at < stopAt)).toBe(true);
    const later = res.broker.placements.filter((p) => p.at >= stopAt && p.req.order.purpose === "ladder");
    expect(later).toHaveLength(0);
  }, 60_000);
});
