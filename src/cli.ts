#!/usr/bin/env node
/**
 * 命令行入口。
 *   run --mode paper|live   运行机器人（默认纸面模拟；实盘需本人在终端确认）
 *   sim                     离线合成行情模拟（不联网）
 *   report                  报表（利润拆解、双边成交率、各档位押中率）
 *   check [--auth]          检查配置与连通性（--auth 会签名登录，需确认）
 *   approve                 设置交易所 USDT 授权（链上交易，需确认）
 *   redeem                  赎回已结算的赢方份额（链上交易，需确认）
 *   cancel-all [--all]      撤销本系列市场中的全部挂单（--all：撤销账户全部挂单）
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { PredictClient } from "./api/client.js";
import { type BotConfig, loadConfig, loadDotEnv, type NetworkInfo, networkInfo, validateConfig } from "./config.js";
import { bestAsk, bestBid, ticksPerUnit, weiToShares } from "./core/book.js";
import { indexSetOf, type RoundInfo } from "./core/types.js";
import { parseRound, RestMarketData } from "./data/marketData.js";
import { Engine, type InitialPositions, type LiveHooks } from "./engine/engine.js";
import type { Broker } from "./exec/broker.js";
import { confirmYesNo, requireTypedConfirmation } from "./exec/confirm.js";
import { LiveBroker, short } from "./exec/liveBroker.js";
import { PaperBroker } from "./exec/paperBroker.js";
import { RiskManager } from "./risk/risk.js";
import { defaultSynthOptions, SyntheticMarket } from "./sim/synthetic.js";
import { buildReport } from "./stats/report.js";
import { Journal } from "./store/journal.js";
import { Logger } from "./util/log.js";
import { fmtHm, fmtTime, RealClock, VirtualClock, ymd } from "./util/time.js";

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { cmd: string; flags: Flags } {
  const flags: Flags = {};
  let cmd = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k!] = v;
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) flags[k!] = argv[++i]!;
      else flags[k!] = true;
    } else if (!cmd) cmd = a;
  }
  return { cmd, flags };
}

const str = (v: string | boolean | undefined): string | undefined => (typeof v === "string" ? v : undefined);

function fatal(msg: string): never {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

function setup(flags: Flags, modeOverride?: "paper" | "live") {
  loadDotEnv();
  const overrides: Record<string, unknown> = {};
  if (modeOverride) overrides.mode = modeOverride;
  if (str(flags.network)) overrides.network = str(flags.network);
  if (str(flags.series)) overrides.seriesSlug = str(flags.series);
  let cfg: BotConfig;
  try {
    cfg = loadConfig({ configPath: str(flags.config), overrides });
  } catch (err) {
    fatal((err as Error).message);
  }
  const net = networkInfo(cfg);
  return { cfg, net };
}

function makeLogger(cfg: BotConfig, dataDir: string | undefined, clock = new RealClock(), level?: BotConfig["log"]["level"]) {
  return new Logger({
    level: level ?? cfg.log.level,
    tz: cfg.log.tz,
    file: dataDir && cfg.log.toFile ? join(dataDir, `bot-${ymd(clock.now(), cfg.log.tz)}.log`) : undefined,
    clock,
  });
}

function makeClient(cfg: BotConfig, net: NetworkInfo, log: Logger): PredictClient {
  const apiKey = process.env.PREDICT_API_KEY?.trim() || undefined;
  if (cfg.network === "mainnet" && !apiKey) {
    fatal("主网所有接口都需要 API Key：请在 .env 中设置 PREDICT_API_KEY（申请：https://developers.predict.fun），或用 --network testnet 试跑测试网。");
  }
  return new PredictClient({
    baseUrl: net.baseUrl,
    apiKey,
    timeoutMs: cfg.api.timeoutMs,
    tradingPerMinute: cfg.api.tradingPerMinute,
    otherPerMinute: cfg.api.otherPerMinute,
    log,
  });
}

function printValidation(cfg: BotConfig): void {
  const errs = validateConfig(cfg);
  const fatalErrs = errs.filter((e) => /必须/.test(e));
  for (const e of errs) console.error(`${fatalErrs.includes(e) ? "✖" : "⚠️"} 配置：${e}`);
  if (fatalErrs.length > 0) process.exit(1);
}

function ladderText(cfg: BotConfig): string {
  return cfg.ladder.map((l) => `${Math.round(l.price * 1000) / 10}¢×${l.shares}`).join(", ");
}

const DAY = ["日", "一", "二", "三", "四", "五", "六"];

function strategySummary(cfg: BotConfig): string[] {
  const t = cfg.timing;
  const pz = cfg.risk.pauseWindows
    .map((w) => `周${w.days.map((d) => DAY[d]).join("/")} ${w.hours.join("、")} 时（${w.tz}）`)
    .join("；");
  return [
    `系列：${cfg.seriesSlug}${cfg.seriesSlug === "btc-updown-5m" ? "（只做 BTC 5 分钟涨跌盘）" : "（注意：策略文档只针对 btc-updown-5m）"}`,
    `挂单时间：开盘前 ${t.quoteStartSec}s 开始；开盘前 ${t.cancelLeadSec}s 撤掉全部未成交挂单；开盘后绝不留单`,
    `订单签名过期时间：${t.requireExpiryBeforeOpen ? `开盘前 ${t.cancelLeadSec}s（程序崩溃也会自动失效）` : `至少 ${t.minExpirySec}s 后（可能晚于开盘，依赖主动撤单）`}`,
    `档位（涨跌两边对称，post-only 只做 maker）：${ladderText(cfg)}`,
    `配对：一边成交后${cfg.pairing.sameSideOnFill === "cancel" ? "撤掉" : "缩小"}同侧剩余挂单；另一侧配平，一对成本 ≤ ${cfg.pairing.maxPairCost}` +
      (cfg.pairing.chase.enabled ? `；允许提价配对（一对成本 ≤ ${cfg.pairing.chase.maxPairCost}，单价 ≤ ${cfg.pairing.chase.maxPrice}）` : ""),
    `风控：每盘成本 ≤ $${cfg.risk.maxCostPerMarket}；每盘最坏亏损 ≤ $${cfg.risk.maxWorstLossPerMarket}；全部未结算盘最坏亏损 ≤ $${cfg.risk.maxOpenExposure}；本次运行亏损达 $${cfg.risk.sessionMaxLoss} 熔断`,
    `暂停：${pz || "无"}`,
    `不卖出，持有到结算${cfg.mode === "live" ? `；自动赎回：${cfg.live.autoRedeem ? "开启（会发送链上交易）" : "关闭（需手动 npm run redeem）"}` : ""}`,
  ];
}

// —————————————————— run ——————————————————

async function cmdRun(flags: Flags): Promise<void> {
  const mode = (str(flags.mode) as "paper" | "live" | undefined) ?? undefined;
  const { cfg, net } = setup(flags, mode);
  printValidation(cfg);
  const clock = new RealClock();
  const dataDir = join(cfg.storage.dir, cfg.mode);
  const log = makeLogger(cfg, dataDir, clock);
  const client = makeClient(cfg, net, log);
  const data = new RestMarketData(client, log, () => clock.now());

  log.info(`模式：${cfg.mode === "live" ? "⚠️ 实盘" : "纸面模拟（不签名、不下单）"}｜网络：${cfg.network}｜API：${net.baseUrl}`);
  let rounds: RoundInfo[];
  try {
    rounds = await data.getActiveRounds(cfg.seriesSlug);
  } catch (err) {
    fatal(`无法获取系列 ${cfg.seriesSlug} 的轮次：${(err as Error).message}`);
  }
  const skew = client.http.serverClockOffsetMs;
  if (skew !== null && Math.abs(skew) > 2000) {
    log.warn(`⚠️ 本机时钟与 predict.fun 服务器相差约 ${(skew / 1000).toFixed(1)} 秒，开盘前撤单依赖准确时间，请先同步系统时间（NTP）`);
  }
  if (rounds.length === 0) log.warn(`系列 ${cfg.seriesSlug} 当前没有未结束的轮次（slug 是否正确？）`);
  else log.info(`系列 ${cfg.seriesSlug}：${rounds.length} 个未结束轮次，最近一盘 ${fmtTime(rounds[0]!.startsAt, cfg.log.tz)} 开盘（市场 ${rounds[0]!.market.id}）`);

  let broker: Broker;
  let live: LiveHooks | undefined;
  let initialPositions: InitialPositions | undefined;
  if (cfg.mode === "paper") {
    broker = new PaperBroker(cfg.paper, clock);
  } else {
    const pk = process.env.PREDICT_PRIVATE_KEY?.trim();
    if (!pk) fatal("实盘需要在 .env 中设置 PREDICT_PRIVATE_KEY");
    const predictAccount = cfg.live.predictAccount.trim() || undefined;
    const address = LiveBroker.deriveAddress(pk, predictAccount);
    const ok = await requireTypedConfirmation(
      "⚠️ 实盘确认：predict.fun 真实下单",
      [
        `下单地址（maker/signer）：${address}${predictAccount ? "（Predict 账户）" : "（EOA 钱包）"}`,
        `网络：${cfg.network === "mainnet" ? "BNB 主网" : "BNB 测试网"}（chainId ${net.chainId}）｜API ${net.baseUrl}`,
        ...strategySummary(cfg),
        "启动后会先撤销本系列市场中遗留的挂单（例如上次异常退出留下的）。",
        "程序将使用你的私钥签名订单并提交到 predict.fun。随时可按 Ctrl+C 停止（会先撤单）。",
        `在数据目录创建 ${cfg.risk.stopFile} 文件可立即停止开新仓。`,
      ],
      address,
    );
    if (!ok) process.exit(1);
    const lb = new LiveBroker(
      client,
      {
        chainId: net.chainId,
        privateKey: pk,
        predictAccount,
        rpcUrl: cfg.live.rpcUrl ?? process.env.BSC_RPC_URL,
        selfTradePrevention: cfg.live.selfTradePrevention,
      },
      log,
      clock,
    );
    await lb.init();
    await lb.login();
    const isYB = rounds[0]?.market.isYieldBearing ?? false;
    const checks = await lb.checkTradeApprovals(isYB);
    const missing = checks.filter((c) => !c.satisfied);
    if (missing.length > 0) {
      fatal(`缺少交易授权：${missing.map((m) => m.step.label).join("、")}。请先运行 npm run approve`);
    }
    const bal = await lb.usdtBalance();
    log.info(`USDT 余额：$${bal.toFixed(2)}`);
    if (bal < cfg.risk.maxCostPerMarket) log.warn(`余额低于每盘成本上限 $${cfg.risk.maxCostPerMarket}，挂单会被资金约束截断`);
    await cancelSeriesOrders(client, cfg, log, false);
    // 恢复本系列未开盘轮次中已有的仓位（例如上次运行中途退出），计入配平与风控
    initialPositions = new Map();
    for (const p of await lb.positionsForMarkets(new Set(rounds.map((r) => r.market.id)))) {
      const side = p.outcome?.indexSet === 2 ? "DOWN" : "UP";
      const entry = initialPositions.get(Number(p.market.id)) ?? {};
      entry[side] = { shares: weiToShares(p.amount), avgPrice: Number(p.averageBuyPriceUsd ?? "") || 0.5 };
      initialPositions.set(Number(p.market.id), entry);
    }
    if (initialPositions.size > 0) log.warn(`发现 ${initialPositions.size} 个未开盘轮次中已有仓位，将计入配平与风控`);
    broker = lb;
    live = {
      usdtBalance: () => lb.usdtBalance(),
      initialBalance: bal,
      redeem: async (round, side) => {
        const r = await lb.redeem({
          conditionId: round.market.conditionId,
          indexSet: indexSetOf(side),
          isNegRisk: round.market.isNegRisk,
          isYieldBearing: round.market.isYieldBearing,
          amountWei: 0n,
        });
        if (!r.success) throw r.cause ?? new Error("赎回交易失败");
      },
    };
  }

  const engine = new Engine({
    cfg,
    mode: cfg.mode,
    data,
    broker,
    clock,
    log,
    journal: new Journal(dataDir, cfg.log.tz, clock),
    risk: new RiskManager(cfg.risk, join(cfg.storage.dir, cfg.risk.stopFile)),
    live,
    history: Journal.readRounds(dataDir),
    initialPositions,
  });
  let sig = 0;
  const onSig = () => {
    sig++;
    if (sig === 1) engine.requestStop("收到 Ctrl+C / 终止信号");
    else {
      log.error("再次收到终止信号，强制退出！可能仍有挂单，请运行 npm run cancel-all");
      process.exit(130);
    }
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  const hours = Number(str(flags.hours) ?? (cfg.mode === "live" ? cfg.live.maxRuntimeHours : 0));
  await engine.run({ until: hours > 0 ? clock.now() + hours * 3600_000 : undefined });
  if (cfg.mode === "live") {
    try {
      await cancelSeriesOrders(client, cfg, log, false);
    } catch (err) {
      log.error(`退出前的兜底撤单失败，请运行 npm run cancel-all：${(err as Error).message}`);
    }
  }
  log.info(`已退出。查看报表：npm run report -- --mode ${cfg.mode}`);
}

/** 撤销本系列市场（未结束 + 最近结束的轮次）中的挂单；all=true 时撤销账户全部挂单。 */
async function cancelSeriesOrders(client: PredictClient, cfg: BotConfig, log: Logger, all: boolean): Promise<number> {
  const open = await client.getAllOpenOrders();
  let targets = open;
  if (!all) {
    const ids = new Set<number>();
    for (const status of ["ACTIVE", "ENDED"] as const) {
      const res = await client.getSeriesRounds(cfg.seriesSlug, { status, first: 50 });
      for (const c of res.data ?? []) {
        const r = parseRound(c, cfg.seriesSlug);
        if (r) ids.add(r.market.id);
      }
    }
    targets = open.filter((o) => ids.has(Number(o.marketId)));
  }
  if (targets.length === 0) {
    log.info(all ? "账户没有挂单" : "本系列市场中没有遗留挂单");
    return 0;
  }
  log.warn(`撤销 ${targets.length} 笔挂单…`);
  let removed = 0;
  for (let i = 0; i < targets.length; i += 100) {
    const r = await client.removeOrders(targets.slice(i, i + 100).map((o) => String(o.id)));
    removed += r.removed.length + r.noop.length;
    if ((r.rejected ?? []).length > 0) log.warn(`${r.rejected!.length} 笔暂时无法撤销（removalLockedUntil 未到），请稍后再运行一次`);
  }
  log.info(`已处理 ${removed} 笔`);
  return removed;
}

// —————————————————— sim ——————————————————

async function cmdSim(flags: Flags): Promise<void> {
  const { cfg } = setup(flags, "paper");
  printValidation(cfg);
  const rounds = Number(str(flags.rounds) ?? 100);
  const seed = Number(str(flags.seed) ?? 1);
  const start = Date.parse(str(flags.start) ?? "2026-11-30T01:00:00Z");
  const synthOpts = defaultSynthOptions(start, seed);
  if (str(flags.informed)) synthOpts.informedShare = Number(str(flags.informed));
  if (str(flags.rate)) synthOpts.takerRatePerSec = Number(str(flags.rate));
  const clock = new VirtualClock(start - 45 * 60_000);
  const dataDir = join(cfg.storage.dir, "sim");
  rmSync(join(dataDir, "rounds.jsonl"), { force: true });
  const log = makeLogger(cfg, undefined, clock, flags.verbose ? "info" : "warn");
  const synth = new SyntheticMarket(synthOpts, clock);
  const engine = new Engine({
    cfg,
    mode: "sim",
    data: synth,
    broker: new PaperBroker(cfg.paper, clock),
    clock,
    log,
    journal: new Journal(dataDir, cfg.log.tz, clock),
    risk: new RiskManager(cfg.risk, join(cfg.storage.dir, "__no_stop_file_in_sim__")),
    history: [],
  });
  console.log(
    `离线模拟：${rounds} 盘，种子 ${seed}，知情 taker 占比 ${synthOpts.informedShare}，taker 到达率 ${synthOpts.takerRatePerSec}/s（合成数据，仅用于检验程序逻辑）`,
  );
  const t0 = Date.now();
  await engine.run({ maxSettled: rounds });
  console.log(`模拟完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  console.log(buildReport(Journal.readRounds(dataDir), { tz: cfg.log.tz, minSamples: cfg.levelGuard.minSamples, margin: cfg.levelGuard.margin }, "离线模拟报表（合成数据）"));
}

// —————————————————— report ——————————————————

async function cmdReport(flags: Flags): Promise<void> {
  const { cfg } = setup(flags);
  const mode = str(flags.mode) ?? cfg.mode;
  const dir = str(flags.dir) ?? join(cfg.storage.dir, mode);
  const records = Journal.readRounds(dir);
  console.log(buildReport(records, { tz: cfg.log.tz, minSamples: cfg.levelGuard.minSamples, margin: cfg.levelGuard.margin }, `BTC 5m 做市报表（${mode}）`));
}

// —————————————————— check ——————————————————

async function cmdCheck(flags: Flags): Promise<void> {
  const { cfg, net } = setup(flags);
  printValidation(cfg);
  const log = makeLogger(cfg, undefined);
  console.log("配置：");
  for (const l of strategySummary(cfg)) console.log("  " + l);
  const client = makeClient(cfg, net, log);
  const data = new RestMarketData(client, log);
  const rounds = await data.getActiveRounds(cfg.seriesSlug);
  console.log(`\n系列 ${cfg.seriesSlug}：${rounds.length} 个未结束轮次`);
  for (const r of rounds.slice(0, 6)) {
    const m = r.market;
    console.log(
      `  ${fmtTime(r.startsAt, cfg.log.tz)} 开盘｜市场 ${m.id}｜${m.status}/${m.tradingStatus}｜精度 ${m.decimalPrecision}｜taker 费 ${m.feeRateBps}bps｜返佣 ${r.makerRebateBps}bps｜${r.slug}`,
    );
  }
  const next = rounds.find((r) => r.startsAt > Date.now());
  if (next) {
    const N = ticksPerUnit(next.market.decimalPrecision);
    const book = await data.getBook(next.market);
    const c = (x: number | null) => (x === null ? "-" : `${((x / N) * 100).toFixed(1)}¢`);
    console.log(
      `\n下一盘（${fmtHm(next.startsAt, cfg.log.tz)}）盘口：涨 买${c(bestBid(book, "UP", N))}/卖${c(bestAsk(book, "UP", N))}｜跌 买${c(bestBid(book, "DOWN", N))}/卖${c(bestAsk(book, "DOWN", N))}｜买盘 ${book.bids.length} 档 卖盘 ${book.asks.length} 档`,
    );
    const trades = await data.getTrades(next.market, Date.now() - 3600_000);
    console.log(`最近 1 小时成交 ${trades.length} 笔（纸面模式依赖这些成交来模拟我方成交）`);
  }
  if (flags.auth) {
    const pk = process.env.PREDICT_PRIVATE_KEY?.trim();
    if (!pk) fatal("--auth 需要 PREDICT_PRIVATE_KEY");
    const predictAccount = cfg.live.predictAccount.trim() || undefined;
    const address = LiveBroker.deriveAddress(pk, predictAccount);
    if (!(await confirmYesNo(`将用 ${address} 对平台登录消息签名（不涉及资金），继续？`))) return;
    const lb = new LiveBroker(client, { chainId: net.chainId, privateKey: pk, predictAccount, rpcUrl: cfg.live.rpcUrl ?? process.env.BSC_RPC_URL, selfTradePrevention: cfg.live.selfTradePrevention }, log, new RealClock());
    await lb.init();
    await lb.login();
    console.log(`USDT 余额：$${(await lb.usdtBalance()).toFixed(2)}`);
    const checks = await lb.checkTradeApprovals(next?.market.isYieldBearing ?? false);
    for (const ch of checks) console.log(`  授权 ${ch.step.label}（${ch.step.id}）：${ch.satisfied ? "✓ 已设置" : "✖ 未设置（运行 npm run approve）"}`);
    const open = await client.getAllOpenOrders();
    console.log(`当前挂单：${open.length} 笔`);
  }
  console.log("\n检查完成。");
}

// —————————————————— approve / redeem / cancel-all ——————————————————

async function initLive(flags: Flags, needLogin: boolean) {
  const { cfg, net } = setup(flags);
  const log = makeLogger(cfg, join(cfg.storage.dir, "live"));
  const client = makeClient(cfg, net, log);
  const pk = process.env.PREDICT_PRIVATE_KEY?.trim();
  if (!pk) fatal("需要在 .env 中设置 PREDICT_PRIVATE_KEY");
  const predictAccount = cfg.live.predictAccount.trim() || undefined;
  const address = LiveBroker.deriveAddress(pk, predictAccount);
  if (needLogin && !(await confirmYesNo(`将用 ${address} 对平台登录消息签名（不涉及资金），继续？`))) process.exit(1);
  const lb = new LiveBroker(client, { chainId: net.chainId, privateKey: pk, predictAccount, rpcUrl: cfg.live.rpcUrl ?? process.env.BSC_RPC_URL, selfTradePrevention: cfg.live.selfTradePrevention }, log, new RealClock());
  await lb.init();
  if (needLogin) await lb.login();
  return { cfg, net, log, client, lb, address };
}

async function cmdApprove(flags: Flags): Promise<void> {
  const { cfg, client, lb, address, log } = await initLive(flags, false);
  const data = new RestMarketData(client, log);
  const rounds = await data.getActiveRounds(cfg.seriesSlug);
  const isYB = rounds[0]?.market.isYieldBearing ?? false;
  const checks = await lb.checkTradeApprovals(isYB);
  const missing = checks.filter((c) => !c.satisfied);
  for (const c of checks) console.log(`  ${c.step.label}（${c.step.id}）：${c.satisfied ? "✓ 已设置" : "✖ 未设置"}`);
  if (missing.length === 0) {
    console.log("所需授权均已设置。");
    return;
  }
  const ok = await requireTypedConfirmation(
    "⚠️ 链上授权确认",
    [
      `地址：${address}`,
      ...missing.map((m) => `将发送交易：${m.step.label} → 授权合约 ${m.step.spender} 使用代币 ${m.step.token}`),
      "每笔交易消耗少量 BNB 作为 gas（Predict 账户由 Privy 钱包付 gas）。",
    ],
    address,
  );
  if (!ok) process.exit(1);
  const success = await lb.runApprovals(missing.map((m) => m.step));
  console.log(success ? "✓ 授权完成" : "✖ 授权失败，请查看日志");
}

async function cmdRedeem(flags: Flags): Promise<void> {
  const { cfg, client, lb, address } = await initLive(flags, true);
  const positions = await client.getAllPositions();
  const all = !!flags.all;
  const candidates = positions.filter(
    (p) =>
      p.market?.status === "RESOLVED" &&
      p.outcome?.status === "WON" &&
      BigInt(p.amount || "0") > 0n &&
      (all || p.market?.seriesSlug === cfg.seriesSlug),
  );
  if (candidates.length === 0) {
    console.log("没有可赎回的赢方份额。");
    return;
  }
  const total = candidates.reduce((a, p) => a + weiToShares(p.amount), 0);
  const ok = await requireTypedConfirmation(
    "⚠️ 赎回确认（链上交易）",
    [
      `地址：${address}`,
      `可赎回 ${candidates.length} 个仓位，共约 ${total.toFixed(2)} USDT：`,
      ...candidates.slice(0, 15).map((p) => `  ${p.market.title ?? p.market.id}｜${p.outcome.name}｜${weiToShares(p.amount).toFixed(2)} 份`),
      ...(candidates.length > 15 ? [`  …… 另有 ${candidates.length - 15} 个`] : []),
      "每个仓位一笔交易，消耗少量 BNB gas。",
    ],
    address,
  );
  if (!ok) process.exit(1);
  let okCount = 0;
  for (const p of candidates) {
    const r = await lb.redeem({
      conditionId: p.market.conditionId,
      indexSet: p.outcome.indexSet === 2 ? 2 : 1,
      isNegRisk: !!p.market.isNegRisk,
      isYieldBearing: !!p.market.isYieldBearing,
      amountWei: BigInt(p.amount),
    });
    if (r.success) okCount++;
    else console.error(`  赎回失败 ${p.market.id}：${r.cause?.message ?? ""}`);
  }
  console.log(`赎回完成：${okCount}/${candidates.length}`);
}

async function cmdCancelAll(flags: Flags): Promise<void> {
  const { cfg, client, log, address } = await initLive(flags, true);
  const all = !!flags.all;
  if (!(await confirmYesNo(`将撤销 ${short(address)} ${all ? "账户的全部挂单" : `在 ${cfg.seriesSlug} 系列市场中的挂单`}，继续？`))) return;
  await cancelSeriesOrders(client, cfg, log, all);
}

function printHelp(): void {
  console.log(`predict.fun BTC 5m 双边挂单(maker)机器人

用法（npm 脚本）：
  npm run paper                  纸面模拟（真实行情，不签名、不下单；主网需 PREDICT_API_KEY）
  npm run sim -- --rounds 200    离线合成行情模拟（不联网，检验程序逻辑）
  npm run report [-- --mode paper|live|sim]   报表
  npm run check [-- --auth]      检查配置、连通性、盘口
  npm run live                   实盘（需 PREDICT_PRIVATE_KEY，启动时必须本人输入确认短语）
  npm run approve                设置 USDT 授权（链上交易，需确认）
  npm run redeem                 赎回已结算的赢方份额（链上交易，需确认）
  npm run cancel-all [-- --all]  撤销挂单

通用参数：--config <文件>  --network mainnet|testnet  --series <系列slug>  --hours <运行小时数>`);
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case "run":
      return cmdRun(flags);
    case "sim":
      return cmdSim(flags);
    case "report":
      return cmdReport(flags);
    case "check":
      return cmdCheck(flags);
    case "approve":
      return cmdApprove(flags);
    case "redeem":
      return cmdRedeem(flags);
    case "cancel-all":
      return cmdCancelAll(flags);
    default:
      printHelp();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
