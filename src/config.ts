import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { isValidTimeZone } from "./util/time.js";

const LadderLevel = z.strictObject({
  price: z.number().gt(0).lt(1),
  shares: z.number().positive(),
});

const PauseWindow = z.strictObject({
  tz: z.string().default("Asia/Shanghai"),
  /** 0=周日 … 6=周六 */
  days: z.array(z.number().int().min(0).max(6)).default([0, 1, 2, 3, 4, 5, 6]),
  hours: z.array(z.number().int().min(0).max(23)).min(1),
});

/** 所有对象都是严格模式：拼错的配置项会直接报错，而不是被悄悄忽略、用了默认值。 */
export const ConfigSchema = z.strictObject({
  mode: z.enum(["paper", "live"]).default("paper"),
  network: z.enum(["mainnet", "testnet"]).default("mainnet"),
  seriesSlug: z.string().min(1).default("btc-updown-5m"),

  api: z
    .strictObject({
      baseUrl: z.string().optional(),
      /** 交易类接口（/v1/orders*、订单簿）每分钟自限额，平台默认 500 */
      tradingPerMinute: z.number().int().positive().max(500).default(420),
      /** 其他接口每分钟自限额，平台默认 250 */
      otherPerMinute: z.number().int().positive().max(250).default(200),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .prefault({}),

  timing: z
    .strictObject({
      quoteStartSec: z.number().positive().default(600),
      cancelLeadSec: z.number().min(5).default(10),
      noNewOrdersWithinSec: z.number().min(0).default(20),
      requireExpiryBeforeOpen: z.boolean().default(true),
      minExpirySec: z.number().min(120).default(130),
      discoveryIntervalSec: z.number().positive().default(30),
      /** 挂单期间多久确认一次市场状态（暂停/下架会立即撤单） */
      marketPollSec: z.number().positive().default(10),
      tickMs: z.number().int().positive().default(500),
      bookPollMs: z.number().int().positive().default(1000),
      ordersPollMs: z.number().int().positive().default(1500),
      tradesPollMs: z.number().int().positive().default(2000),
      maxBookAgeMs: z.number().int().positive().default(5000),
      /** 撤单确认后，剩余份数仍按"可能成交"计入风控与资金占用的时长（撤单前已撮合的部分可能稍后才计入） */
      cancelSettleMs: z.number().int().min(0).default(5000),
      /** 结果不确定的订单：过了签名过期时间多久仍查不到，才视为没有下成功 */
      expiryGraceMs: z.number().int().min(0).default(5000),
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
  /** 每笔小单的份数（≥1，避免拆出大量碎单） */
  clipShares: z.number().min(1).default(5),
  /** 平台规定买单最小 1 USDT，这里留一点余量 */
  minOrderValueUsd: z.number().min(1).default(1.05),

  pairing: z
    .strictObject({
      maxPairCost: z.number().gt(0).lte(1).default(0.98),
      sameSideOnFill: z.enum(["cancel", "shrink"]).default("cancel"),
      shrinkKeepLevels: z.number().int().min(0).default(2),
      trimOppositeToImbalance: z.boolean().default(true),
      balanceToleranceShares: z.number().min(0).default(1),
      requoteAfterBalanced: z.boolean().default(true),
      chase: z
        .strictObject({
          enabled: z.boolean().default(true),
          maxPairCost: z.number().gt(0).lte(1).default(0.99),
          maxPrice: z.number().gt(0).lt(1).default(0.55),
          hysteresisTicks: z.number().int().min(0).default(1),
        })
        .prefault({}),
    })
    .prefault({}),

  risk: z
    .strictObject({
      maxCostPerMarket: z.number().positive().default(50),
      maxWorstLossPerMarket: z.number().positive().default(50),
      maxSharesPerSide: z.number().positive().default(50),
      maxOpenExposure: z.number().positive().default(150),
      /** 累计亏损熔断额度（口径见 lossLimitScope） */
      sessionMaxLoss: z.number().positive().default(200),
      /** day：按自然日（log.tz）统计，含本数据目录的历史记录，重启不清零；session：仅本次运行 */
      lossLimitScope: z.enum(["day", "session"]).default("day"),
      pauseWindows: z.array(PauseWindow).default([{ tz: "Asia/Shanghai", days: [6, 0], hours: [12, 19] }]),
      minUsdtReserve: z.number().min(0).default(5),
      stopFile: z.string().min(1).default("STOP"),
    })
    .prefault({}),

  levelGuard: z
    .strictObject({
      mode: z.enum(["off", "warn", "auto"]).default("warn"),
      minSamples: z.number().int().positive().default(50),
      margin: z.number().min(0).default(0.02),
      action: z.enum(["disable", "halve"]).default("disable"),
    })
    .prefault({}),

  paper: z
    .strictObject({
      /** back：排在同价位已有挂单之后（保守）；front：排最前（乐观） */
      queue: z.enum(["back", "front"]).default("back"),
      useBookCross: z.boolean().default(true),
      useTrades: z.boolean().default(true),
      cancelLatencyMs: z.number().int().min(0).default(300),
      placeLatencyMs: z.number().int().min(0).default(300),
    })
    .prefault({}),

  live: z
    .strictObject({
      predictAccount: z.string().default(""),
      selfTradePrevention: z.enum(["CANCEL_TAKER", "CANCEL_MAKER", "CANCEL_BOTH", "NONE"]).default("CANCEL_TAKER"),
      autoRedeem: z.boolean().default(false),
      rpcUrl: z.string().optional(),
      maxRuntimeHours: z.number().min(0).default(0),
      /** 开盘前兜底清理 / 启动与退出时撤单的范围：bot 只撤本程序签过的单（订单账本）；all 撤该市场全部挂单 */
      sweepScope: z.enum(["bot", "all"]).default("bot"),
    })
    .prefault({}),

  storage: z.strictObject({ dir: z.string().min(1).default("./data") }).prefault({}),
  log: z
    .strictObject({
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

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 深合并：对象递归合并，数组/标量整体覆盖。忽略 __proto__ 等危险键（防止原型污染）。 */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(base)) if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
  for (const [k, v] of Object.entries(over)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = Object.prototype.hasOwnProperty.call(out, k) ? deepMerge(out[k], v) : v;
  }
  return { ...out };
}

export function readYamlFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  let doc: unknown;
  try {
    doc = parseYaml(text) ?? {};
  } catch (err) {
    throw new ConfigError(`配置文件 ${path} 不是合法的 YAML：${(err as Error).message}`, []);
  }
  if (!isPlainObject(doc)) throw new ConfigError(`配置文件 ${path} 顶层必须是键值对象`, []);
  return doc;
}

export interface ConfigIssue {
  /** error：不能启动；warn：可以启动但需要注意 */
  level: "error" | "warn";
  msg: string;
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const isLocalHttp = (u: URL) => u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/** 校验配置中的业务规则（zod 之外的组合约束）。 */
export function validateConfig(cfg: BotConfig): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  const err = (msg: string) => out.push({ level: "error", msg });
  const warn = (msg: string) => out.push({ level: "warn", msg });

  const prices = cfg.ladder.map((l) => l.price);
  for (let i = 1; i < prices.length; i++) {
    if (!(prices[i]! < prices[i - 1]!)) err(`ladder 价格必须从高到低严格递减（第 ${i + 1} 档）`);
  }
  const top = prices[0] ?? 0;
  if (top * 2 > cfg.pairing.maxPairCost + 1e-9) {
    err(`对称挂单最高档 ${top} ×2 = ${(top * 2).toFixed(3)} 超过 pairing.maxPairCost ${cfg.pairing.maxPairCost}（涨挂价+跌挂价必须 < 1）`);
  }
  if (cfg.pairing.maxPairCost >= 1) err("pairing.maxPairCost 必须 < 1，否则配对没有锁定价差");
  if (cfg.pairing.chase.maxPairCost >= 1) err("pairing.chase.maxPairCost 必须 < 1");
  for (const l of cfg.ladder) {
    const clip = Math.min(cfg.clipShares, l.shares);
    if (clip * l.price < cfg.minOrderValueUsd - 1e-9 && l.shares * l.price < cfg.minOrderValueUsd - 1e-9) {
      warn(`档位 ${l.price}×${l.shares} 的单笔金额低于最小下单额 ${cfg.minOrderValueUsd} USDT（该档会被跳过）`);
    }
  }
  const ticks2 = cfg.ladder.map((l) => Math.floor(l.price * 100 + 1e-9));
  for (let i = 0; i < cfg.ladder.length; i++) {
    const l = cfg.ladder[i]!;
    if (Math.abs(l.price * 100 - Math.round(l.price * 100)) > 1e-6) {
      warn(`档位价格 ${l.price} 不是整数美分：在 2 位精度的市场会向下取整到 ${(ticks2[i]! / 100).toFixed(2)}`);
    }
    if (i > 0 && ticks2[i] === ticks2[i - 1]) warn(`档位 ${cfg.ladder[i - 1]!.price} 与 ${l.price} 在 2 位精度下是同一价位，份数会合并`);
  }
  const perSide = cfg.ladder.reduce((a, l) => a + l.shares, 0);
  if (perSide > cfg.risk.maxSharesPerSide) {
    warn(`ladder 单边总份数 ${perSide} 超过 risk.maxSharesPerSide ${cfg.risk.maxSharesPerSide}（深档会被截断）`);
  }
  const costBoth = 2 * cfg.ladder.reduce((a, l) => a + l.shares * l.price, 0);
  if (costBoth > cfg.risk.maxCostPerMarket + 1e-9) {
    warn(`两边满挂成本 ${costBoth.toFixed(2)} 超过 risk.maxCostPerMarket ${cfg.risk.maxCostPerMarket}（会被风控截断，建议调小 ladder）`);
  }

  const t = cfg.timing;
  if (t.cancelLeadSec < 10) warn("timing.cancelLeadSec 建议 ≥ 10 秒（文档建议开盘前 ≥10 秒撤单）");
  if (t.quoteStartSec <= t.cancelLeadSec) err("timing.quoteStartSec 必须大于 cancelLeadSec");
  if (t.noNewOrdersWithinSec < t.cancelLeadSec) warn("timing.noNewOrdersWithinSec 小于 cancelLeadSec：按 cancelLeadSec 处理");
  if (t.requireExpiryBeforeOpen && t.quoteStartSec < t.cancelLeadSec + t.minExpirySec + 5) {
    err(
      `timing.quoteStartSec（${t.quoteStartSec}s）必须大于 cancelLeadSec + minExpirySec（${t.cancelLeadSec + t.minExpirySec}s）：` +
        "订单过期时间要早于开盘且至少 2 分钟后，否则整个挂单窗口内都无法下单",
    );
  }
  if (t.maxBookAgeMs < t.bookPollMs) warn("timing.maxBookAgeMs 小于 bookPollMs：盘口经常被判为过期，会频繁停止下单");

  for (const [name, tz] of [["log.tz", cfg.log.tz], ...cfg.risk.pauseWindows.map((w, i) => [`risk.pauseWindows[${i}].tz`, w.tz])] as [string, string][]) {
    if (!isValidTimeZone(tz)) err(`${name} 不是有效的时区：${tz}（例如 Asia/Shanghai）`);
  }

  if (cfg.api.baseUrl) {
    try {
      const u = new URL(cfg.api.baseUrl);
      if (u.protocol !== "https:" && !isLocalHttp(u)) err(`api.baseUrl 必须使用 https：${cfg.api.baseUrl}`);
      else if (!isLocalHttp(u) && !/(^|\.)predict\.fun$/i.test(u.hostname)) {
        warn(`api.baseUrl 不是 predict.fun 的域名（${u.hostname}）：API Key 与登录凭据会发送到该地址，请确认可信`);
      }
    } catch {
      err(`api.baseUrl 不是有效的网址：${cfg.api.baseUrl}`);
    }
  }
  if (cfg.live.rpcUrl) {
    try {
      const u = new URL(cfg.live.rpcUrl);
      if (u.protocol !== "https:" && !isLocalHttp(u)) warn(`live.rpcUrl 建议使用 https：${cfg.live.rpcUrl}`);
    } catch {
      err(`live.rpcUrl 不是有效的网址：${cfg.live.rpcUrl}`);
    }
  }
  const acct = cfg.live.predictAccount.trim();
  if (acct && !/^0x[0-9a-fA-F]{40}$/.test(acct)) err(`live.predictAccount 必须是 0x 开头的 40 位十六进制地址：${acct}`);
  if (cfg.risk.sessionMaxLoss < cfg.risk.maxWorstLossPerMarket) {
    warn("risk.sessionMaxLoss 小于每盘最坏亏损上限：单盘亏损就可能触发熔断");
  }
  if (cfg.seriesSlug !== "btc-updown-5m") warn(`seriesSlug=${cfg.seriesSlug}：策略文档只针对 btc-updown-5m`);
  return out;
}

export interface LoadOptions {
  configPath?: string;
  overrides?: Record<string, unknown>;
  cwd?: string;
}

/**
 * 加载配置：config/default.yaml ← config/local.yaml（若存在）← --config 指定文件 ← 命令行覆盖。
 * 格式错误抛出 ConfigError（issues 为逐条错误）。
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
    if (!existsSync(p)) throw new ConfigError(`配置文件不存在: ${p}`, []);
    raw = deepMerge(raw, readYamlFile(p));
  }
  if (opts.overrides) raw = deepMerge(raw, opts.overrides);
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.length ? i.path.join(".") : "(根)"}: ${i.message}`);
    throw new ConfigError("配置格式错误:\n" + z.prettifyError(parsed.error), issues);
  }
  return parsed.data;
}

/** 解析一行 KEY=VALUE（支持 export 前缀、引号、行尾注释、CRLF）。 */
export function parseEnvLine(line: string): [string, string] | null {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line.replace(/\r$/, ""));
  if (!m || line.trimStart().startsWith("#")) return null;
  let val = m[2] ?? "";
  const q = val[0];
  if ((q === '"' || q === "'") && val.length >= 2) {
    const end = val.indexOf(q, 1);
    val = end > 0 ? val.slice(1, end) : val.slice(1);
  } else {
    val = val.replace(/\s+#.*$/, "").trim();
  }
  return [m[1]!, val];
}

/** 读取 .env（Node ≥ 20.12 内置 process.loadEnvFile；已存在的环境变量不会被覆盖）。 */
export function loadDotEnv(cwd = process.cwd()): void {
  const p = resolve(cwd, ".env");
  if (!existsSync(p)) return;
  try {
    if (process.platform !== "win32" && (statSync(p).mode & 0o077) !== 0) {
      console.error(`⚠️ ${p} 对其他用户可读（含私钥/API Key），建议执行：chmod 600 .env`);
    }
  } catch {
    // 忽略
  }
  const fn = (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof fn === "function") {
    fn(p);
    return;
  }
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const kv = parseEnvLine(line);
    if (kv && process.env[kv[0]] === undefined) process.env[kv[0]] = kv[1];
  }
}
