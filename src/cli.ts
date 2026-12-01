#!/usr/bin/env node
/**
 * 命令行入口。
 *   run --mode paper|live   运行机器人（默认纸面模拟；实盘需本人在终端确认）
 *   sim                     离线合成行情模拟（不联网）
 *   report                  报表（利润拆解、双边成交率、各档位押中率）
 *   check [--auth]          检查配置与连通性（--auth 会签名登录，需确认）
 *   approve                 设置交易所 USDT 授权（链上交易，需确认）
 *   redeem [--all]          赎回已结算的赢方份额（链上交易，需确认）
 *   cancel-all [--all] [--include-foreign]   撤销挂单（默认只撤本程序签发的挂单，见订单账本）
 */
import { resolve } from "node:path";
import type { PredictClient as PredictClientType } from "./api/client.js";
import { PredictClient } from "./api/client.js";
import { PredictApiError } from "./api/http.js";
import type { ApiOrderData, ApiPosition } from "./api/types.js";
import { type BotConfig, ConfigError, loadConfig, loadDotEnv, type NetworkInfo, networkInfo, validateConfig } from "./config.js";
import { bestAsk, bestBid, ticksPerUnit, weiToShares } from "./core/book.js";
import { indexSetOf, type RoundInfo, type Side } from "./core/types.js";
import { RestMarketData } from "./data/marketData.js";
import { Engine, type LiveHooks, type RestoredRound } from "./engine/engine.js";
import type { Broker } from "./exec/broker.js";
import { confirmYesNo, requireTypedConfirmation } from "./exec/confirm.js";
import { ethersCjs } from "./exec/ethersCjs.js";
import { DEFAULT_RPC, LiveBroker, short } from "./exec/liveBroker.js";
import { PaperBroker } from "./exec/paperBroker.js";
import { RiskManager } from "./risk/risk.js";
import { defaultSynthOptions, SyntheticMarket } from "./sim/synthetic.js";
import { buildReport } from "./stats/report.js";
import { Journal } from "./store/journal.js";
import { OrderLedger } from "./store/ledger.js";
import { type Flags, parseCli } from "./cliArgs.js";
import { acquireDirLock } from "./util/lock.js";
import { Logger, redact } from "./util/log.js";
import { type Clock, fmtHm, fmtTime, OffsetClock, RealClock, VirtualClock } from "./util/time.js";

function fatal(msg: string): never {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

function setup(flags: Flags, modeOverride?: "paper" | "live") {
  loadDotEnv();
  const overrides: Record<string, unknown> = {};
  if (modeOverride) overrides.mode = modeOverride;
  if (flags.network) overrides.network = flags.network;
  if (flags.series) overrides.seriesSlug = flags.series;
  let cfg: BotConfig;
  try {
    cfg = loadConfig({ configPath: flags.config, overrides });
  } catch (err) {
    if (err instanceof ConfigError) fatal(err.message);
    throw err;
  }
  const net = networkInfo(cfg);
  return { cfg, net };
}

function makeLogger(cfg: BotConfig, dataDir: string | undefined, clock: Clock = new RealClock(), level?: BotConfig["log"]["level"]) {
  return new Logger({
    level: level ?? cfg.log.level,
    tz: cfg.log.tz,
    dailyDir: dataDir && cfg.log.toFile ? dataDir : undefined,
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
  const issues = validateConfig(cfg);
  for (const i of issues) console.error(`${i.level === "error" ? "✖" : "⚠️"} 配置：${i.msg}`);
  if (issues.some((i) => i.level === "error")) process.exit(1);
}

/** live.predictAccount：为空返回 undefined；否则校验格式与 EIP-55 校验和，返回规范地址。 */
function resolvePredictAccount(cfg: BotConfig): string | undefined {
  const raw = cfg.live.predictAccount.trim();
  if (!raw) return undefined;
  try {
    return ethersCjs.getAddress(raw);
  } catch {
    fatal(`live.predictAccount 不是有效地址（格式或大小写校验和错误）：${raw}`);
  }
}

/** 所有签名/链上操作确认界面都显示的网络信息 */
function networkLines(cfg: BotConfig, net: NetworkInfo): string[] {
  const rpc = cfg.live.rpcUrl ?? process.env.BSC_RPC_URL ?? DEFAULT_RPC[net.chainId];
  return [
    `网络：${cfg.network === "mainnet" ? "BNB 主网" : "BNB 测试网"}（chainId ${net.chainId}）`,
    `API：${net.baseUrl}`,
    `RPC：${redact(rpc)}`,
  ];
}

function lockOrDie(dir: string): () => void {
  try {
    return acquireDirLock(dir);
  } catch (err) {
    fatal((err as Error).message);
  }
}

function ladderText(cfg: BotConfig): string {
  return cfg.ladder.map((l) => `${Math.round(l.price * 1000) / 10}¢×${l.shares}`).join(", ");
}

const DAY = ["日", "一", "二", "三", "四", "五", "六"];

function stopFilePath(cfg: BotConfig): string {
  return resolve(cfg.storage.dir, cfg.risk.stopFile);
}

function strategySummary(cfg: BotConfig): string[] {
  const t = cfg.timing;
  const r = cfg.risk;
  const pz = r.pauseWindows.map((w) => `周${w.days.map((d) => DAY[d]).join("/")} ${w.hours.join("、")} 时（${w.tz}）`).join("；");
  return [
    `系列：${cfg.seriesSlug}${cfg.seriesSlug === "btc-updown-5m" ? "（只做 BTC 5 分钟涨跌盘）" : "（注意：策略文档只针对 btc-updown-5m）"}`,
    `挂单时间：开盘前 ${t.quoteStartSec}s 开始；开盘前 ${Math.max(t.noNewOrdersWithinSec, t.cancelLeadSec)}s 起不再新下单；开盘前 ${t.cancelLeadSec}s 撤掉全部未成交挂单；开盘后绝不留单`,
    `订单签名过期时间：${t.requireExpiryBeforeOpen ? `开盘前 ${t.cancelLeadSec}s（程序崩溃也会自动失效）` : `至少 ${t.minExpirySec}s 后（可能晚于开盘，依赖主动撤单）`}`,
    `档位（涨跌两边对称，post-only 只做 maker）：${ladderText(cfg)}；每笔小单 ${cfg.clipShares} 份`,
    `配对：一边成交后${cfg.pairing.sameSideOnFill === "cancel" ? "撤掉" : "缩小"}同侧剩余挂单；另一侧配平，每对成本 ≤ ${cfg.pairing.maxPairCost}` +
      (cfg.pairing.chase.enabled ? `；允许提价配对（每对成本 ≤ ${cfg.pairing.chase.maxPairCost}，单价 ≤ ${cfg.pairing.chase.maxPrice}）` : ""),
    `风控：每盘成本 ≤ $${r.maxCostPerMarket}；每盘最坏亏损 ≤ $${r.maxWorstLossPerMarket}；单边 ≤ ${r.maxSharesPerSide} 份；全部未结算盘最坏亏损 ≤ $${r.maxOpenExposure}`,
    `熔断：${r.lossLimitScope === "day" ? `当日（${cfg.log.tz}）累计亏损` : "本次运行累计亏损"}达 $${r.sessionMaxLoss} 即停止新增风险（含历史记录，重启不清零${r.lossLimitScope === "session" ? "：session 口径除外" : ""}）`,
    `暂停：${pz || "无"}`,
    `不卖出，持有到结算${cfg.mode === "live" ? `；自动赎回：${cfg.live.autoRedeem ? "开启（会发送链上交易）" : "关闭（需手动 npm run redeem）"}` : ""}`,
  ];
}

// —————————————————— 挂单清理 ——————————————————

interface CancelOpts {
  /** 撤销账户全部挂单（不限系列、不限归属） */
  all: boolean;
  /** 也撤销本系列市场中不属于本程序（订单账本里没有）的挂单 */
  includeForeign: boolean;
  ledger?: OrderLedger;
}

/**
 * 撤销挂单：完整分页列出 → 过滤 → 分批撤销 → 复查（暂时撤不了的稍后重试，最多 4 轮）。返回仍未撤掉的数量。
 * - 默认：只撤本程序签发的挂单（订单账本里有的，任何市场）；
 * - includeForeign：另外撤本系列未结束轮次市场中的其他挂单（例如手动挂的单）；
 * - all：撤账户全部挂单。
 */
async function cancelOrders(client: PredictClientType, data: RestMarketData, cfg: BotConfig, log: Logger, o: CancelOpts): Promise<number> {
  const seriesMarkets = o.includeForeign && !o.all ? new Set((await data.getActiveRounds(cfg.seriesSlug)).map((r) => r.market.id)) : null;
  const isOwned = (x: ApiOrderData) => !!o.ledger && o.ledger.isOwned(x.order?.hash ?? "");
  const wanted = (x: ApiOrderData) => o.all || isOwned(x) || (!!seriesMarkets && seriesMarkets.has(Number(x.marketId)));
  let warned = false;
  for (let round = 0; round < 4; round++) {
    const list = await client.getAllOpenOrders({ priority: true });
    if (!list.complete) log.warn("挂单列表超过分页上限，只处理了读到的部分，稍后请再运行一次");
    const targets = list.items.filter(wanted);
    const others = list.items.length - targets.length;
    if (others > 0 && !warned) {
      warned = true;
      log.info(`账户里另有 ${others} 笔挂单不在撤销范围内（非本程序签发${o.includeForeign ? "、且不在本系列市场" : ""}），未动`);
    }
    if (targets.length === 0) {
      log.info(round === 0 ? (o.all ? "账户没有挂单" : "没有需要撤销的挂单") : "已全部撤销");
      return 0;
    }
    log.warn(`${round === 0 ? "撤销" : "重试撤销"} ${targets.length} 笔挂单…`);
    for (let i = 0; i < targets.length; i += 100) {
      const batch = targets.slice(i, i + 100);
      try {
        const r = await client.removeOrders(batch.map((x) => String(x.id)));
        if ((r.rejected ?? []).length > 0) log.warn(`${r.rejected!.length} 笔暂时无法撤销（removalLockedUntil 未到），稍后重试`);
      } catch (err) {
        log.warn(`按订单号撤单失败（${(err as Error).message}），改按哈希逐笔撤`);
        for (const x of batch) {
          try {
            await client.removeOrdersByHash([x.order.hash]);
          } catch (e) {
            log.warn(`撤单失败 ${x.order.hash}：${(e as Error).message}`);
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const left = (await client.getAllOpenOrders({ priority: true })).items.filter(wanted).length;
  if (left > 0) log.error(`仍有 ${left} 笔挂单未能撤销，请稍后再运行 npm run cancel-all`);
  return left;
}

// —————————————————— 仓位恢复与赎回 ——————————————————

function positionsBySide(ps: ApiPosition[]): Partial<Record<Side, { shares: number; avgPrice: number | null }>> {
  const out: Partial<Record<Side, { shares: number; avgPrice: number | null }>> = {};
  for (const p of ps) {
    const side: Side | null = p.outcome?.indexSet === 1 ? "UP" : p.outcome?.indexSet === 2 ? "DOWN" : null;
    if (!side) continue;
    const shares = weiToShares(p.amount || "0");
    if (!(shares > 0)) continue;
    const avg = Number(p.averageBuyPriceUsd);
    const prev = out[side];
    const known = Number.isFinite(avg) && avg > 0 && avg < 1 ? avg : null;
    if (prev) {
      const both = prev.avgPrice !== null && known !== null;
      out[side] = {
        shares: prev.shares + shares,
        avgPrice: both ? (prev.avgPrice! * prev.shares + known! * shares) / (prev.shares + shares) : null,
      };
    } else out[side] = { shares, avgPrice: known };
  }
  return out;
}

/** 赎回某盘某方向的全部份额（按交易所仓位的真实数量）。 */
async function redeemRound(client: PredictClientType, lb: LiveBroker, round: RoundInfo, side: Side): Promise<string> {
  const ps = await client.getPositionsForMarket(round.market.id);
  const p = ps.find((x) => Number(x.market?.id) === round.market.id && x.outcome?.indexSet === indexSetOf(side));
  const amount = p ? BigInt(p.amount || "0") : 0n;
  if (amount <= 0n) return "无可赎回份额（可能已赎回）";
  const r = await lb.redeem({
    conditionId: round.market.conditionId,
    indexSet: indexSetOf(side),
    isNegRisk: round.market.isNegRisk,
    isYieldBearing: round.market.isYieldBearing,
    amountWei: amount,
  });
  if (!r.success) throw r.cause ?? new Error("赎回交易失败");
  return `${weiToShares(amount.toString()).toFixed(2)} 份`;
}

// —————————————————— run ——————————————————

async function cmdRun(flags: Flags): Promise<void> {
  const { cfg, net } = setup(flags, flags.mode as "paper" | "live" | undefined);
  printValidation(cfg);
  const dataDir = resolve(cfg.storage.dir, cfg.mode);
  const release = lockOrDie(dataDir);
  const realClock = new RealClock();
  const log = makeLogger(cfg, dataDir, realClock);
  const client = makeClient(cfg, net, log);
  // 以服务器时间为准（API 响应头 Date 的中位数偏差）：开盘前撤单、订单过期时间都按交易所的时钟判断
  const clock = new OffsetClock(realClock, () => client.http.serverClockOffsetMs);
  const data = new RestMarketData(client, log, () => clock.now());
  const stopFile = stopFilePath(cfg);

  log.info(`模式：${cfg.mode === "live" ? "⚠️ 实盘" : "纸面模拟（不签名、不下单）"}｜网络：${cfg.network}｜API：${net.baseUrl}｜数据目录：${dataDir}`);
  let rounds: RoundInfo[];
  try {
    rounds = await data.getActiveRounds(cfg.seriesSlug);
  } catch (err) {
    fatal(`无法获取系列 ${cfg.seriesSlug} 的轮次：${(err as Error).message}`);
  }
  const skew = client.http.serverClockOffsetMs;
  if (skew !== null && Math.abs(skew) > 2000) {
    log.warn(`⚠️ 本机时钟与 predict.fun 服务器相差约 ${(skew / 1000).toFixed(1)} 秒：程序已按服务器时间判断开盘/撤单，但仍建议开启系统自动对时（NTP）`);
  }
  if (rounds.length === 0) log.warn(`系列 ${cfg.seriesSlug} 当前没有未结束的轮次（slug 是否正确？）`);
  else log.info(`系列 ${cfg.seriesSlug}：${rounds.length} 个未结束轮次，最近一盘 ${fmtTime(rounds[0]!.startsAt, cfg.log.tz)} 开盘（市场 ${rounds[0]!.market.id}）`);

  const history = Journal.readRoundsDetailed(dataDir);
  if (history.corrupt > 0) log.warn(`历史记录 rounds.jsonl 中有 ${history.corrupt} 行损坏，已跳过`);
  const risk = new RiskManager(cfg.risk, stopFile, { tz: cfg.log.tz, history: history.records });
  const ledger = cfg.mode === "live" ? new OrderLedger(dataDir, clock.now()) : undefined;

  let broker: Broker;
  let live: LiveHooks | undefined;
  let restored: RestoredRound[] | undefined;
  if (cfg.mode === "paper") {
    broker = new PaperBroker(cfg.paper, clock);
  } else {
    const pk = process.env.PREDICT_PRIVATE_KEY?.trim();
    if (!pk) fatal("实盘需要在 .env 中设置 PREDICT_PRIVATE_KEY");
    const predictAccount = resolvePredictAccount(cfg);
    const address = LiveBroker.deriveAddress(pk, predictAccount);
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
    await lb.init(); // 只建立 RPC 连接，不签名
    let balText = "查询失败";
    try {
      balText = `$${(await lb.usdtBalance()).toFixed(2)}`;
    } catch (err) {
      log.warn(`查询 USDT 余额失败：${(err as Error).message}`);
    }
    const todayPnl = risk.realizedInScope(clock.now());
    const ok = await requireTypedConfirmation(
      "⚠️ 实盘确认：predict.fun 真实下单",
      [
        `下单地址（maker/signer）：${address}${predictAccount ? `（Predict 账户；签名钱包 ${LiveBroker.deriveSignerEoa(pk)}）` : "（EOA 钱包）"}`,
        ...networkLines(cfg, net),
        `USDT 余额：${balText}｜保留不用：$${cfg.risk.minUsdtReserve}`,
        ...strategySummary(cfg),
        `${cfg.risk.lossLimitScope === "day" ? "今日" : "本次运行"}已实现盈亏（历史记录）：${todayPnl >= 0 ? "+" : ""}${todayPnl.toFixed(2)}`,
        `确认后：对平台登录消息签名 → 检查授权 → 撤销本系列市场中本程序遗留的挂单（订单账本 ${ledger!.size} 条）→ 恢复已有仓位 → 开始挂单。`,
        `兜底撤单范围：${cfg.live.sweepScope === "all" ? "该市场全部挂单（含手动单）" : "只撤本程序签发的挂单"}`,
        `停止：Ctrl+C（先撤单再退出）；或创建 STOP 文件：${stopFile}`,
        `日志与记录：${dataDir}`,
      ],
      address,
    );
    if (!ok) {
      await lb.close();
      release();
      process.exit(1);
    }
    await lb.login();
    // 授权：按当前所有轮次涉及的市场类型检查
    const kinds = [...new Map(rounds.map((r) => [`${r.market.isNegRisk}:${r.market.isYieldBearing}`, r.market])).values()];
    const checks = await lb.checkTradeApprovals(kinds.length > 0 ? kinds : [{ isNegRisk: false, isYieldBearing: false }]);
    const missing = checks.filter((c) => !c.satisfied);
    if (missing.length > 0) {
      fatal(`缺少交易授权：${missing.map((m) => m.step.label).join("、")}。请先运行 npm run approve`);
    }
    const bal = await lb.usdtBalance();
    log.info(`USDT 余额：$${bal.toFixed(2)}`);
    if (bal < cfg.risk.maxCostPerMarket) log.warn(`余额低于每盘成本上限 $${cfg.risk.maxCostPerMarket}，挂单会被资金约束截断`);
    const left = await cancelOrders(client, data, cfg, log, { all: false, includeForeign: cfg.live.sweepScope === "all", ledger });
    if (left > 0) fatal("启动前未能撤净遗留挂单，为安全起见不启动");

    // 恢复未结算的已有仓位：未结束轮次 + 最近结束（结算超时时间内）的轮次；已有结算记录的不恢复
    const recorded = new Set(history.records.map((h) => h.marketId));
    const since = clock.now() - cfg.timing.settlementTimeoutMin * 60_000;
    const candidates = [...rounds, ...(await data.getRecentEndedRounds(cfg.seriesSlug, since))].filter((r) => !recorded.has(r.market.id));
    const unique = [...new Map(candidates.map((r) => [r.market.id, r])).values()];
    const positions = await lb.positionsForMarkets(unique.map((r) => r.market.id));
    restored = [];
    for (const r of unique) {
      const ps = positions.filter((p) => Number(p.market?.id) === r.market.id);
      if (ps.length === 0) continue;
      restored.push({ round: r, positions: positionsBySide(ps) });
    }
    if (restored.length > 0) log.warn(`发现 ${restored.length} 个尚未结算的轮次中已有仓位，将计入配平与风控并持有到结算`);
    broker = lb;
    live = {
      usdtBalance: () => lb.usdtBalance(),
      initialBalance: bal,
      redeem: (round, side) => redeemRound(client, lb, round, side),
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
    risk,
    live,
    history: history.records,
    restored,
    ledger,
    backgroundClosingMs: 250,
  });
  let sig = 0;
  const onSig = () => {
    sig++;
    if (sig === 1) engine.requestStop("收到 Ctrl+C / 终止信号");
    else {
      log.error("再次收到终止信号，强制退出！可能仍有挂单，请运行 npm run cancel-all");
      release();
      process.exit(130);
    }
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  // 运行时长：命令行只能缩短配置里的实盘时长上限，不能取消或延长它
  const cliHours = flags.hours !== undefined ? Number(flags.hours) : 0;
  const cfgHours = cfg.mode === "live" ? cfg.live.maxRuntimeHours : 0;
  const hours = cliHours > 0 && cfgHours > 0 ? Math.min(cliHours, cfgHours) : cliHours > 0 ? cliHours : cfgHours;
  if (cliHours > 0 && cfgHours > 0 && cliHours > cfgHours) log.warn(`--hours ${cliHours} 超过配置的 live.maxRuntimeHours ${cfgHours}，按 ${cfgHours} 小时运行`);
  try {
    await engine.run({ until: hours > 0 ? clock.now() + hours * 3600_000 : undefined });
    if (cfg.mode === "live") {
      try {
        await cancelOrders(client, data, cfg, log, { all: false, includeForeign: cfg.live.sweepScope === "all", ledger });
      } catch (err) {
        log.error(`退出前的兜底撤单失败，请运行 npm run cancel-all：${(err as Error).message}`);
      }
    }
  } finally {
    await broker.close();
    release();
  }
  log.info(`已退出。查看报表：npm run report -- --mode ${cfg.mode}`);
}

// —————————————————— sim ——————————————————

async function cmdSim(flags: Flags): Promise<void> {
  const { cfg } = setup(flags, "paper");
  printValidation(cfg);
  const rounds = Number(flags.rounds ?? 100);
  const seed = Number(flags.seed ?? 1);
  const start = Date.parse(flags.start ?? "2026-11-30T01:00:00Z");
  const synthOpts = defaultSynthOptions(start, seed);
  if (flags.informed !== undefined) synthOpts.informedShare = Number(flags.informed);
  if (flags.rate !== undefined) synthOpts.takerRatePerSec = Number(flags.rate);
  const clock = new VirtualClock(start - 45 * 60_000);
  const dataDir = resolve(cfg.storage.dir, "sim");
  const release = lockOrDie(dataDir);
  const journal = new Journal(dataDir, cfg.log.tz, clock);
  journal.resetRounds();
  const log = makeLogger(cfg, undefined, clock, flags.verbose ? "info" : "warn");
  const synth = new SyntheticMarket(synthOpts, clock);
  const engine = new Engine({
    cfg,
    mode: "sim",
    data: synth,
    broker: new PaperBroker(cfg.paper, clock),
    clock,
    log,
    journal,
    risk: new RiskManager({ ...cfg.risk, lossLimitScope: "session" }, resolve(dataDir, "__no_stop_file_in_sim__"), { tz: cfg.log.tz }),
    history: [],
  });
  console.log(
    `离线模拟：${rounds} 盘，种子 ${seed}，知情 taker 占比 ${synthOpts.informedShare}，taker 到达率 ${synthOpts.takerRatePerSec}/s（合成数据，仅用于检验程序逻辑）`,
  );
  const t0 = Date.now();
  try {
    await engine.run({ maxSettled: rounds });
  } finally {
    release();
  }
  console.log(`模拟完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  console.log(buildReport(Journal.readRounds(dataDir), { tz: cfg.log.tz, minSamples: cfg.levelGuard.minSamples, margin: cfg.levelGuard.margin }, "离线模拟报表（合成数据）"));
}

// —————————————————— report ——————————————————

async function cmdReport(flags: Flags): Promise<void> {
  const { cfg } = setup(flags);
  const mode = flags.mode ?? cfg.mode;
  const dir = flags.dir ? resolve(flags.dir) : resolve(cfg.storage.dir, mode);
  const { records, corrupt, duplicates } = Journal.readRoundsDetailed(dir);
  if (corrupt > 0) console.error(`⚠️ ${dir}/rounds.jsonl 中有 ${corrupt} 行损坏，已跳过`);
  if (duplicates > 0) console.error(`ℹ️ 合并了 ${duplicates} 条重复的盘记录（同一市场只保留最后一条）`);
  console.log(buildReport(records, { tz: cfg.log.tz, minSamples: cfg.levelGuard.minSamples, margin: cfg.levelGuard.margin }, `BTC 5m 做市报表（${mode}）`));
}

// —————————————————— check ——————————————————

async function cmdCheck(flags: Flags): Promise<void> {
  const { cfg, net } = setup(flags);
  printValidation(cfg);
  const log = makeLogger(cfg, undefined);
  console.log("配置：");
  for (const l of strategySummary(cfg)) console.log("  " + l);
  console.log(`  STOP 文件：${stopFilePath(cfg)}`);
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
  const skew = client.http.serverClockOffsetMs;
  if (skew !== null) console.log(`本机与服务器时钟偏差：${(skew / 1000).toFixed(2)} 秒${Math.abs(skew) > 2000 ? "  ⚠️ 请开启系统自动对时（NTP）" : ""}`);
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
    const predictAccount = resolvePredictAccount(cfg);
    const address = LiveBroker.deriveAddress(pk, predictAccount);
    for (const l of networkLines(cfg, net)) console.log(l);
    if (!(await confirmYesNo(`将用 ${address} 对平台登录消息签名（不涉及资金），继续？`))) return;
    const lb = new LiveBroker(client, { chainId: net.chainId, privateKey: pk, predictAccount, rpcUrl: cfg.live.rpcUrl ?? process.env.BSC_RPC_URL, selfTradePrevention: cfg.live.selfTradePrevention }, log, new RealClock());
    try {
      await lb.init();
      await lb.login();
      console.log(`USDT 余额：$${(await lb.usdtBalance()).toFixed(2)}`);
      const kinds = [...new Map(rounds.map((r) => [`${r.market.isNegRisk}:${r.market.isYieldBearing}`, r.market])).values()];
      const checks = await lb.checkTradeApprovals(kinds.length > 0 ? kinds : [{ isNegRisk: false, isYieldBearing: false }]);
      for (const ch of checks) console.log(`  授权 ${ch.step.label}（${ch.step.id}）：${ch.satisfied ? "✓ 已设置" : "✖ 未设置（运行 npm run approve）"}`);
      const open = await client.getAllOpenOrders();
      console.log(`当前挂单：${open.items.length}${open.complete ? "" : "+"} 笔`);
    } finally {
      await lb.close();
    }
  }
  console.log("\n检查完成。");
}

// —————————————————— approve / redeem / cancel-all ——————————————————

async function initLive(flags: Flags, loginQuestion: string | null) {
  const { cfg, net } = setup(flags);
  printValidation(cfg);
  const dataDir = resolve(cfg.storage.dir, "live");
  const log = makeLogger(cfg, dataDir);
  const client = makeClient(cfg, net, log);
  const pk = process.env.PREDICT_PRIVATE_KEY?.trim();
  if (!pk) fatal("需要在 .env 中设置 PREDICT_PRIVATE_KEY");
  const predictAccount = resolvePredictAccount(cfg);
  const address = LiveBroker.deriveAddress(pk, predictAccount);
  console.log(`地址：${address}${predictAccount ? `（Predict 账户；签名钱包 ${LiveBroker.deriveSignerEoa(pk)}）` : "（EOA 钱包）"}`);
  for (const l of networkLines(cfg, net)) console.log(l);
  if (loginQuestion && !(await confirmYesNo(loginQuestion.replace("{address}", address)))) process.exit(1);
  const lb = new LiveBroker(client, { chainId: net.chainId, privateKey: pk, predictAccount, rpcUrl: cfg.live.rpcUrl ?? process.env.BSC_RPC_URL, selfTradePrevention: cfg.live.selfTradePrevention }, log, new RealClock());
  await lb.init();
  if (loginQuestion) await lb.login();
  return { cfg, net, log, client, lb, address, dataDir };
}

async function cmdApprove(flags: Flags): Promise<void> {
  const { cfg, net, client, lb, address, log } = await initLive(flags, null);
  try {
    const data = new RestMarketData(client, log);
    const rounds = await data.getActiveRounds(cfg.seriesSlug);
    const kinds = [...new Map(rounds.map((r) => [`${r.market.isNegRisk}:${r.market.isYieldBearing}`, r.market])).values()];
    const checks = await lb.checkTradeApprovals(kinds.length > 0 ? kinds : [{ isNegRisk: false, isYieldBearing: false }]);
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
        ...networkLines(cfg, net),
        ...missing.map((m) => `将发送交易：${m.step.label} → 授权合约 ${m.step.spender} 使用代币 ${m.step.token}`),
        "每笔交易消耗少量 BNB 作为 gas（Predict 账户由 Privy 钱包付 gas）。",
      ],
      address,
    );
    if (!ok) process.exit(1);
    const success = await lb.runApprovals(missing.map((m) => m.step));
    console.log(success ? "✓ 授权完成" : "✖ 授权失败，请查看日志");
  } finally {
    await lb.close();
  }
}

/** 平局（50/50）结算：两个结果都标记为 WON（或结算结果为空） */
function isTieMarket(p: ApiPosition): boolean {
  const outs = p.market?.outcomes ?? [];
  return outs.length >= 2 && outs.every((o) => o.status === "WON");
}

async function cmdRedeem(flags: Flags): Promise<void> {
  const { cfg, net, client, lb, address } = await initLive(flags, "将用 {address} 对平台登录消息签名（不涉及资金），继续？");
  try {
    const res = await client.getAllPositions();
    if (!res.complete) console.error("⚠️ 仓位列表超过分页上限，只处理了读到的部分");
    const all = !!flags.all;
    const candidates = res.items
      .filter(
        (p) =>
          p.market?.status === "RESOLVED" &&
          (p.outcome?.status === "WON" || isTieMarket(p)) &&
          BigInt(p.amount || "0") > 0n &&
          (all || p.market?.seriesSlug === cfg.seriesSlug),
      )
      .map((p) => ({ p, payout: isTieMarket(p) ? 0.5 : 1 }));
    if (candidates.length === 0) {
      console.log("没有可赎回的赢方（或平局）份额。");
      return;
    }
    const total = candidates.reduce((a, c) => a + weiToShares(c.p.amount) * c.payout, 0);
    const ok = await requireTypedConfirmation(
      "⚠️ 赎回确认（链上交易）",
      [
        `地址：${address}`,
        ...networkLines(cfg, net),
        `可赎回 ${candidates.length} 个仓位，预计共约 ${total.toFixed(2)} USDT：`,
        ...candidates
          .slice(0, 15)
          .map((c) => `  ${c.p.market.title ?? c.p.market.id}｜${c.p.outcome.name}｜${weiToShares(c.p.amount).toFixed(2)} 份${c.payout < 1 ? "（平局，每份 0.5）" : ""}`),
        ...(candidates.length > 15 ? [`  …… 另有 ${candidates.length - 15} 个`] : []),
        "每个仓位一笔交易，消耗少量 BNB gas。",
      ],
      address,
    );
    if (!ok) process.exit(1);
    let okCount = 0;
    for (const { p } of candidates) {
      try {
        const r = await lb.redeem({
          conditionId: p.market.conditionId,
          indexSet: p.outcome.indexSet === 2 ? 2 : 1,
          isNegRisk: !!p.market.isNegRisk,
          isYieldBearing: !!p.market.isYieldBearing,
          amountWei: BigInt(p.amount),
        });
        if (r.success) okCount++;
        else console.error(`  赎回失败 ${p.market.id}：${r.cause?.message ?? ""}`);
      } catch (err) {
        console.error(`  赎回失败 ${p.market.id}：${(err as Error).message}`);
      }
    }
    console.log(`赎回完成：${okCount}/${candidates.length}`);
  } finally {
    await lb.close();
  }
}

async function cmdCancelAll(flags: Flags): Promise<void> {
  const all = !!flags.all;
  const includeForeign = !!flags["include-foreign"];
  const scope = all ? "账户的全部挂单" : includeForeign ? "本程序签发的挂单，以及本系列未结束市场中的其他挂单" : "本程序签发的挂单（订单账本）";
  const { cfg, client, log, address, lb, dataDir } = await initLive(flags, `将用 {address} 签名登录并撤销${scope}，继续？`);
  try {
    const data = new RestMarketData(client, log);
    const ledger = new OrderLedger(dataDir, Date.now());
    const left = await cancelOrders(client, data, cfg, log, { all, includeForeign, ledger });
    if (left === 0) console.log(`✓ ${short(address)} 的目标挂单已撤销`);
    else process.exitCode = 1;
  } finally {
    await lb.close();
  }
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
  npm run redeem [-- --all]      赎回已结算的赢方份额（链上交易，需确认）
  npm run cancel-all [-- --include-foreign | --all]   撤销挂单（默认只撤本程序签发的挂单；--include-foreign 另撤本系列市场的其他挂单；--all 撤账户全部挂单）

通用参数：--config <文件>  --network mainnet|testnet  --series <系列slug>  --hours <运行小时数>`);
}

async function main(): Promise<void> {
  let parsed: { cmd: string; flags: Flags };
  try {
    parsed = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`✖ ${(err as Error).message}\n`);
    printHelp();
    process.exit(2);
  }
  const { cmd, flags } = parsed;
  if (flags.help) return printHelp();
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
    case "":
    case "help":
      return printHelp();
    default:
      console.error(`✖ 未知命令：${cmd}\n`);
      printHelp();
      process.exit(2);
  }
}

main().catch((err) => {
  if (err instanceof PredictApiError) console.error(`✖ API 错误（${err.status} ${err.code}）：${err.message}`);
  else console.error(err);
  process.exit(1);
});
