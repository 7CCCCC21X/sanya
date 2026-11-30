/**
 * 风控（策略文档 4.3 / 4.4）：
 * - 每盘成本上限、每盘最坏亏损上限（规划器内逐笔检查）；
 * - 所有未结算盘的最坏亏损之和上限（全局敞口）；
 * - 本次运行累计亏损熔断；
 * - 暂停时段（默认周末北京时间 12 时、19 时）；
 * - STOP 文件：在数据目录下创建该文件即停止新开仓并撤掉梯子挂单。
 */
import { existsSync } from "node:fs";
import type { BotConfig } from "../config.js";
import { tzParts } from "../util/time.js";

const DAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export class RiskManager {
  private realized = 0;
  private settledCount = 0;

  constructor(
    private readonly cfg: BotConfig["risk"],
    private readonly stopFilePath: string,
  ) {}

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

  /** 是否触发累计亏损熔断。 */
  sessionStopReason(): string | null {
    if (this.realized <= -this.cfg.sessionMaxLoss) {
      return `本次运行累计亏损 ${this.realized.toFixed(2)} 已达上限 ${this.cfg.sessionMaxLoss}`;
    }
    return null;
  }

  stopFileActive(): boolean {
    return existsSync(this.stopFilePath);
  }

  /** 新增风险是否被禁止（返回原因）。 */
  newRiskBlockedReason(): string | null {
    if (this.stopFileActive()) return `检测到 STOP 文件 ${this.stopFilePath}`;
    return this.sessionStopReason();
  }

  addSettlement(pnl: number): void {
    this.realized += pnl;
    this.settledCount++;
  }

  get realizedPnl(): number {
    return this.realized;
  }

  get settled(): number {
    return this.settledCount;
  }

  /**
   * 给某一盘的最坏亏损上限：min(每盘上限, 本盘当前最坏亏损 + 全局剩余额度)。
   * @param thisWorst 本盘当前最坏亏损（含挂单）
   * @param totalWorst 所有未结算盘最坏亏损之和（各盘先取 max(0, ·)）
   */
  maxWorstLossFor(thisWorst: number, totalWorst: number): number {
    const room = this.cfg.maxOpenExposure - totalWorst;
    return Math.max(0, Math.min(this.cfg.maxWorstLossPerMarket, Math.max(0, thisWorst) + room));
  }
}
