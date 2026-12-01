/**
 * 风控（策略文档 4.3 / 4.4）：
 * - 每盘成本上限、每盘最坏亏损上限（规划器内逐笔检查，引擎发送前再做一次最终检查）；
 * - 所有未结算盘的最坏亏损之和上限（全局敞口）；
 * - 累计亏损熔断：默认按自然日（log.tz 时区）统计，包含本数据目录里历史记录的当日已实现盈亏
 *   （重启不会清零）；触发后锁存到当日结束（session 口径则锁存到程序退出）。
 *   新增风险的额度 = 熔断额度 − 当日已亏 − 所有未结算盘的最坏亏损，保证"已亏 + 可能再亏"不超过上限；
 * - 暂停时段（默认周末北京时间 12 时、19 时）；
 * - STOP 文件：在数据目录下创建该文件即停止新开仓并撤掉梯子挂单；
 * - 故障锁：记录文件写不进去等情况下，禁止新增风险（无法持久化的盈亏会让熔断失效）。
 */
import { existsSync } from "node:fs";
import type { BotConfig } from "../config.js";
import type { RoundRecord } from "../store/journal.js";
import { tzParts, ymd } from "../util/time.js";

const DAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export interface RiskOptions {
  /** 按日统计亏损的时区 */
  tz: string;
  /** 历史已结算记录（同一模式的数据目录），用于恢复当日已实现盈亏 */
  history?: RoundRecord[];
}

export class RiskManager {
  private sessionRealized = 0;
  private settledCount = 0;
  /** 日期(YYYYMMDD) → 已实现盈亏 */
  private readonly byDay = new Map<string, number>();
  /** 熔断锁存：口径为 day 时记录触发的日期；session 时为 "session" */
  private latchedKey: string | null = null;
  private latchedReason = "";
  private readonly faults = new Map<string, string>();
  private readonly tz: string;

  constructor(
    private readonly cfg: BotConfig["risk"],
    readonly stopFilePath: string,
    opts: RiskOptions = { tz: "Asia/Shanghai" },
  ) {
    this.tz = opts.tz;
    for (const r of opts.history ?? []) {
      if (!r.pnl || !Number.isFinite(r.pnl.total)) continue;
      const key = ymd(r.settledAt || r.endsAt || r.startsAt, this.tz);
      this.byDay.set(key, (this.byDay.get(key) ?? 0) + r.pnl.total);
    }
  }

  private scopeKey(now: number): string {
    return this.cfg.lossLimitScope === "session" ? "session" : ymd(now, this.tz);
  }

  /** 熔断口径下的已实现盈亏（day：当日，含历史记录；session：本次运行）。 */
  realizedInScope(now: number): number {
    return this.cfg.lossLimitScope === "session" ? this.sessionRealized : (this.byDay.get(ymd(now, this.tz)) ?? 0);
  }

  /** 该盘（按开盘时间）是否落在暂停时段内；返回原因或 null。 */
  pauseReason(startsAt: number): string | null {
    for (const w of this.cfg.pauseWindows) {
      const p = tzParts(startsAt, w.tz);
      if (w.days.includes(p.weekday) && w.hours.includes(p.hour)) {
        return `暂停时段（${DAY_NAMES[p.weekday]} ${p.hour} 时，${w.tz}）`;
      }
    }
    return null;
  }

  /** 是否触发累计亏损熔断（锁存）。 */
  lossStopReason(now: number): string | null {
    const key = this.scopeKey(now);
    if (this.latchedKey === key) return this.latchedReason;
    const realized = this.realizedInScope(now);
    if (realized <= -this.cfg.sessionMaxLoss + 1e-9) {
      this.latchedKey = key;
      const scope = this.cfg.lossLimitScope === "session" ? "本次运行" : "今日";
      this.latchedReason = `${scope}累计亏损 ${realized.toFixed(2)} 已达上限 ${this.cfg.sessionMaxLoss}（熔断锁存${this.cfg.lossLimitScope === "session" ? "至程序退出" : "至当日结束"}）`;
      return this.latchedReason;
    }
    return null;
  }

  /** 兼容旧接口：同 lossStopReason(Date.now())。 */
  sessionStopReason(now = Date.now()): string | null {
    return this.lossStopReason(now);
  }

  stopFileActive(): boolean {
    return existsSync(this.stopFilePath);
  }

  /** 记录故障（禁止新增风险，直到清除）。 */
  setFault(key: string, reason: string): void {
    this.faults.set(key, reason);
  }

  clearFault(key: string): void {
    this.faults.delete(key);
  }

  /** 新增风险是否被禁止（返回原因）。 */
  newRiskBlockedReason(now = Date.now()): string | null {
    if (this.stopFileActive()) return `检测到 STOP 文件 ${this.stopFilePath}`;
    for (const r of this.faults.values()) return r;
    return this.lossStopReason(now);
  }

  addSettlement(pnl: number, settledAt = Date.now()): void {
    if (!Number.isFinite(pnl)) return;
    this.sessionRealized += pnl;
    this.settledCount++;
    const key = ymd(settledAt, this.tz);
    this.byDay.set(key, (this.byDay.get(key) ?? 0) + pnl);
  }

  /** 本次运行已实现盈亏 */
  get realizedPnl(): number {
    return this.sessionRealized;
  }

  /** 本次运行已结算盘数 */
  get settled(): number {
    return this.settledCount;
  }

  /**
   * 给某一盘的最坏亏损上限：
   *   min(每盘上限, 本盘当前最坏亏损 + min(全局敞口剩余额度, 熔断剩余额度))
   * 熔断剩余额度 = 上限 + 口径内已实现盈亏 − 所有未结算盘的最坏亏损之和。
   * @param thisWorst 本盘当前最坏亏损（含挂单）
   * @param totalWorst 所有未结算盘最坏亏损之和（各盘先取 max(0, ·)，含本盘）
   */
  maxWorstLossFor(thisWorst: number, totalWorst: number, now = Date.now()): number {
    const exposureRoom = this.cfg.maxOpenExposure - totalWorst;
    const lossRoom = this.cfg.sessionMaxLoss + Math.min(0, this.realizedInScope(now)) - totalWorst;
    const room = Math.min(exposureRoom, lossRoom);
    return Math.max(0, Math.min(this.cfg.maxWorstLossPerMarket, Math.max(0, thisWorst) + room));
  }
}
