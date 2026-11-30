import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const LadderLevel = z.object({
  price: z.number().gt(0).lt(1),
  shares: z.number().positive(),
});

const PauseWindow = z.object({
  tz: z.string().default("Asia/Shanghai"),
  /** 0=周日 … 6=周六 */
  days: z.array(z.number().int().min(0).max(6)).default([0, 1, 2, 3, 4, 5, 6]),
  hours: z.array(z.number().int().min(0).max(23)).min(1),
});

export const ConfigSchema = z.object({
  mode: z.enum(["paper", "live"]).default("paper"),
  network: z.enum(["mainnet", "testnet"]).default("mainnet"),
  seriesSlug: z.string().min(1).default("btc-updown-5m"),

  api: z
    .object({
      baseUrl: z.string().optional(),
      /** 交易类接口（/v1/orders*、订单簿）每分钟自限额，平台默认 500 */
      tradingPerMinute: z.number().int().positive().default(420),
      /** 其他接口每分钟自限额，平台默认 250 */
      otherPerMinute: z.number().int().positive().default(200),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .prefault({}),

  timing: z
    .object({
      quoteStartSec: z.number().positive().default(600),
      cancelLeadSec: z.number().min(5).default(10),
      noNewOrdersWithinSec: z.number().min(0).default(20),
      requireExpiryBeforeOpen: z.boolean().default(true),
      minExpirySec: z.number().min(120).default(130),
      discoveryIntervalSec: z.number().positive().default(30),
      tickMs: z.number().int().positive().default(500),
      bookPollMs: z.number().int().positive().default(1000),
      ordersPollMs: z.number().int().positive().default(1500),
      tradesPollMs: z.number().int().positive().default(2000),
      maxBookAgeMs: z.number().int().positive().default(5000),
      settlementPollSec: z.number().positive().default(20),
      settlementTimeoutMin: z.number().positive().default(180),
    })
    .prefault({}),

  ladder: z
    .array(LadderLevel)
    .min(1)
    .default([
      { price: 0.49, shares: 10 },
      { price: 0.48, shares: 10 },
      { price: 0.47, shares: 10 },
      { price: 0.46, shares: 5 },
      { price: 0.45, shares: 5 },
      { price: 0.44, shares: 5 },
      { price: 0.43, shares: 5 },
    ]),
  clipShares: z.number().positive().default(5),
  /** 平台规定买单最小 1 USDT，这里留一点余量 */
  minOrderValueUsd: z.number().min(1).default(1.05),

  pairing: z
    .object({
      maxPairCost: z.number().gt(0).lte(1).default(0.98),
      sameSideOnFill: z.enum(["cancel", "shrink"]).default("cancel"),
      shrinkKeepLevels: z.number().int().min(0).default(2),
      trimOppositeToImbalance: z.boolean().default(true),
      balanceToleranceShares: z.number().min(0).default(1),
      requoteAfterBalanced: z.boolean().default(true),
      chase: z
        .object({
          enabled: z.boolean().default(true),
          maxPairCost: z.number().gt(0).lte(1).default(0.99),
          maxPrice: z.number().gt(0).lt(1).default(0.55),
          hysteresisTicks: z.number().int().min(0).default(1),
        })
        .prefault({}),
    })
    .prefault({}),

  risk: z
    .object({
      maxCostPerMarket: z.number().positive().default(50),
      maxWorstLossPerMarket: z.number().positive().default(50),
      maxSharesPerSide: z.number().positive().default(50),
      maxOpenExposure: z.number().positive().default(150),
      sessionMaxLoss: z.number().positive().default(200),
      pauseWindows: z.array(PauseWindow).default([{ tz: "Asia/Shanghai", days: [6, 0], hours: [12, 19] }]),
      minUsdtReserve: z.number().min(0).default(5),
      stopFile: z.string().default("STOP"),
    })
    .prefault({}),

  levelGuard: z
    .object({
      mode: z.enum(["off", "warn", "auto"]).default("warn"),
      minSamples: z.number().int().positive().default(50),
      margin: z.number().min(0).default(0.02),
      action: z.enum(["disable", "halve"]).default("disable"),
    })
    .prefault({}),

  paper: z
    .object({
      /** back：排在同价位已有挂单之后（保守）；front：排最前（乐观） */
      queue: z.enum(["back", "front"]).default("back"),
      useBookCross: z.boolean().default(true),
      useTrades: z.boolean().default(true),
      cancelLatencyMs: z.number().int().min(0).default(300),
      placeLatencyMs: z.number().int().min(0).default(300),
    })
    .prefault({}),

  live: z
    .object({
      predictAccount: z.string().default(""),
      selfTradePrevention: z.enum(["CANCEL_TAKER", "CANCEL_MAKER", "CANCEL_BOTH", "NONE"]).default("CANCEL_TAKER"),
      autoRedeem: z.boolean().default(false),
      rpcUrl: z.string().optional(),
      maxRuntimeHours: z.number().min(0).default(0),
    })
    .prefault({}),

  storage: z.object({ dir: z.string().default("./data") }).prefault({}),
  log: z
    .object({
      level: z.enum(["debug", "info", "warn", "error"]).default("info"),
      tz: z.string().default("Asia/Shanghai"),
      toFile: z.boolean().default(true),
    })
    .prefault({}),
});

export type BotConfig = z.infer<typeof ConfigSchema>;

export interface NetworkInfo {
  baseUrl: string;
  chainId: 56 | 97;
}

export function networkInfo(cfg: BotConfig): NetworkInfo {
  const base =
    cfg.api.baseUrl && cfg.api.baseUrl.length > 0
      ? cfg.api.baseUrl.replace(/\/+$/, "")
      : cfg.network === "mainnet"
        ? "https://api.predict.fun"
        : "https://api-testnet.predict.fun";
  return { baseUrl: base, chainId: cfg.network === "mainnet" ? 56 : 97 };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 深合并：对象递归合并，数组/标量整体覆盖。 */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? deepMerge(base[k], v) : v;
  return out;
}

export function readYamlFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  return parseYaml(text) ?? {};
}

/** 校验配置中的业务规则（zod 之外的组合约束）。返回错误列表。 */
export function validateConfig(cfg: BotConfig): string[] {
  const errs: string[] = [];
  const prices = cfg.ladder.map((l) => l.price);
  for (let i = 1; i < prices.length; i++) {
    if (!(prices[i]! < prices[i - 1]!)) errs.push(`ladder 价格必须从高到低严格递减（第 ${i + 1} 档）`);
  }
  const top = prices[0] ?? 0;
  if (top * 2 > cfg.pairing.maxPairCost + 1e-9) {
    errs.push(`对称挂单最高档 ${top} ×2 = ${(top * 2).toFixed(3)} 超过 pairing.maxPairCost ${cfg.pairing.maxPairCost}（涨挂价+跌挂价必须 < 1）`);
  }
  if (cfg.pairing.maxPairCost >= 1) errs.push("pairing.maxPairCost 必须 < 1，否则配对没有锁定价差");
  if (cfg.pairing.chase.maxPairCost >= 1) errs.push("pairing.chase.maxPairCost 必须 < 1");
  for (const l of cfg.ladder) {
    const clip = Math.min(cfg.clipShares, l.shares);
    if (clip * l.price < cfg.minOrderValueUsd - 1e-9 && l.shares * l.price < cfg.minOrderValueUsd - 1e-9) {
      errs.push(`档位 ${l.price}×${l.shares} 的单笔金额低于最小下单额 ${cfg.minOrderValueUsd} USDT`);
    }
  }
  const perSide = cfg.ladder.reduce((a, l) => a + l.shares, 0);
  if (perSide > cfg.risk.maxSharesPerSide) {
    errs.push(`ladder 单边总份数 ${perSide} 超过 risk.maxSharesPerSide ${cfg.risk.maxSharesPerSide}`);
  }
  const costBoth = 2 * cfg.ladder.reduce((a, l) => a + l.shares * l.price, 0);
  if (costBoth > cfg.risk.maxCostPerMarket + 1e-9) {
    errs.push(
      `两边满挂成本 ${costBoth.toFixed(2)} 超过 risk.maxCostPerMarket ${cfg.risk.maxCostPerMarket}（会被风控截断，建议调小 ladder）`,
    );
  }
  if (cfg.timing.cancelLeadSec < 10) errs.push("timing.cancelLeadSec 建议 ≥ 10 秒（文档建议开盘前 ≥10 秒撤单）");
  if (cfg.timing.quoteStartSec <= cfg.timing.cancelLeadSec) errs.push("timing.quoteStartSec 必须大于 cancelLeadSec");
  return errs;
}

export interface LoadOptions {
  configPath?: string;
  overrides?: Record<string, unknown>;
  cwd?: string;
}

/**
 * 加载配置：config/default.yaml ← config/local.yaml（若存在）← --config 指定文件 ← 命令行覆盖。
 */
export function loadConfig(opts: LoadOptions = {}): BotConfig {
  const cwd = opts.cwd ?? process.cwd();
  let raw: unknown = {};
  const defPath = resolve(cwd, "config/default.yaml");
  if (existsSync(defPath)) raw = deepMerge(raw, readYamlFile(defPath));
  const localPath = resolve(cwd, "config/local.yaml");
  if (existsSync(localPath)) raw = deepMerge(raw, readYamlFile(localPath));
  if (opts.configPath) {
    const p = resolve(cwd, opts.configPath);
    if (!existsSync(p)) throw new Error(`配置文件不存在: ${p}`);
    raw = deepMerge(raw, readYamlFile(p));
  }
  if (opts.overrides) raw = deepMerge(raw, opts.overrides);
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error("配置格式错误:\n" + z.prettifyError(parsed.error));
  return parsed.data;
}

/** 读取 .env（Node ≥ 20.12 内置 process.loadEnvFile）。 */
export function loadDotEnv(cwd = process.cwd()): void {
  const p = resolve(cwd, ".env");
  if (!existsSync(p)) return;
  const fn = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof fn === "function") {
    fn(p);
    return;
  }
  // 兜底：简单解析 KEY=VALUE
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    const key = m[1]!;
    let val = m[2] ?? "";
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
