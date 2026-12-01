/**
 * 审计问题回归测试（基础设施）：命令行严格解析、日志脱敏、进程锁、记录去重、订单账本、服务器时钟、限速头解析。
 * 在修复前的版本（b0d57d0）上失败（相关功能不存在或行为不同），修复后通过。
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_BACKOFF_MS, parseResetMs, WindowLimiter } from "../src/api/http.js";
import { parseCli } from "../src/cliArgs.js";
import { emptySideFills } from "../src/stats/pnl.js";
import { Journal, type RoundRecord } from "../src/store/journal.js";
import { OrderLedger } from "../src/store/ledger.js";
import { acquireDirLock } from "../src/util/lock.js";
import { redact, safeJson } from "../src/util/log.js";
import { OffsetClock, VirtualClock } from "../src/util/time.js";
import { readdirSync } from "node:fs";

describe("【回归】命令行参数严格解析", () => {
  it("拼错的参数、非法取值、命令不支持的参数直接报错（不会静默按默认值运行）", () => {
    expect(() => parseCli(["run", "--mod", "live"])).toThrow();
    expect(() => parseCli(["run", "--mode", "liv"])).toThrow();
    expect(() => parseCli(["report", "--auth"])).toThrow();
    expect(() => parseCli(["run", "--hours", "abc"])).toThrow();
    expect(parseCli(["run", "--mode", "paper", "--hours", "2"])).toEqual({ cmd: "run", flags: { mode: "paper", hours: "2" } });
  });
});

describe("【回归】日志脱敏", () => {
  it("遮蔽 Bearer 令牌、URL 中的密钥参数与长令牌路径；保留订单哈希；不吞掉 URL 后面的普通文字", () => {
    expect(redact("Authorization: Bearer eyJhbGciOi.abc.def")).toBe("Authorization: Bearer [REDACTED]");
    expect(redact("GET https://api.predict.fun/v1/x?apiKey=SECRET&first=1")).toContain("apiKey=[REDACTED]");
    expect(redact("rpc https://rpc.example.com/v2/abcdefghijklmnopqrstuvwxyz0123 ok")).toBe("rpc https://rpc.example.com/[REDACTED] ok");
    const h = "0x" + "ab".repeat(32);
    expect(redact(`order ${h}`)).toBe(`order ${h}`);
    expect(redact("API：https://api.predict.fun｜目录：/data/c4f2f058-5918-58b9-8c3f-8077fed928f8")).toContain("目录：/data/c4f2f058");
  });

  it("safeJson 对无法序列化的值也输出合法 JSON", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => JSON.parse(safeJson(cyc))).not.toThrow();
    expect(safeJson(undefined)).toBe("null");
    expect(safeJson({ n: 10n })).toBe('{"n":"10"}');
  });
});

describe("【回归】数据目录进程锁", () => {
  it("另一个存活进程持有锁时拒绝启动；持有者已退出（残留锁）时接管", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: process.ppid, startedAt: "x" }));
    expect(() => acquireDirLock(dir)).toThrow(/另一个机器人进程/);
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "x" }));
    const release = acquireDirLock(dir);
    expect(JSON.parse(readFileSync(join(dir, ".lock"), "utf8")).pid).toBe(process.pid);
    release();
  });
});

describe("【回归】记录与账本", () => {
  const rec = (marketId: number, total: number): RoundRecord => ({
    v: 1,
    mode: "live",
    series: "btc-updown-5m",
    slug: `s${marketId}`,
    marketId,
    startsAt: 1,
    endsAt: 2,
    settledAt: 3,
    winner: "UP",
    quoted: true,
    orders: { placed: 0, cancelled: 0, rejected: 0 },
    fills: { UP: emptySideFills(), DOWN: emptySideFills() },
    pnl: { total, oneSided: total, locked: 0, residual: 0 },
    rebateEst: 0,
    feeRateBps: 0,
    makerRebateBps: 0,
    maxCommittedCost: 0,
  });

  it("rounds.jsonl：同一市场重复写入只保留最后一条；截断/损坏的行跳过并计数", () => {
    const dir = mkdtempSync(join(tmpdir(), "journal-"));
    const lines = [JSON.stringify(rec(1, -5)), JSON.stringify(rec(2, 3)), '{"v":1,"slug":', JSON.stringify(rec(1, -4)), JSON.stringify({ v: 1, slug: "x" })];
    writeFileSync(join(dir, "rounds.jsonl"), lines.join("\n") + "\n");
    const r = Journal.readRoundsDetailed(dir);
    expect(r.records.map((x) => [x.marketId, x.pnl!.total])).toEqual([
      [2, 3],
      [1, -4],
    ]);
    expect(r.duplicates).toBe(1);
    expect(r.corrupt).toBe(2);
  });

  it("订单账本：发送前写入，重启后仍能认出本机订单；早已过期的不再保留", () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const now = 1_800_000_000_000;
    const l1 = new OrderLedger(dir, now);
    const e = { localId: "o1", slug: "s", marketId: 1, side: "UP" as const, price: 0.49, shares: 5, createdAt: now };
    l1.record({ ...e, hash: "0xAAAA", expiresAt: now + 60_000 });
    l1.record({ ...e, hash: "0xBBBB", expiresAt: now - 7 * 3600_000 });
    const l2 = new OrderLedger(dir, now);
    expect(l2.isOwned("0xaaaa")).toBe(true);
    expect(l2.isOwned("0xbbbb")).toBe(false);
    expect(l2.isOwned("0xcccc")).toBe(false);
  });
});

describe("【回归】时钟与限速", () => {
  it("以服务器时间为准的时钟：本机时间 + 偏差", () => {
    const base = new VirtualClock(1000);
    let offset: number | null = null;
    const c = new OffsetClock(base, () => offset);
    expect(c.now()).toBe(1000);
    offset = 2500;
    expect(c.now()).toBe(3500);
  });

  it("RateLimit-Reset / Retry-After 解析：相对秒、Unix 秒、HTTP 日期；异常值有上限，负数/空值忽略", () => {
    const now = 1_800_000_000_000;
    expect(parseResetMs("30", now)).toBe(30_000);
    expect(parseResetMs("999999", now)).toBe(MAX_BACKOFF_MS);
    expect(parseResetMs(String(Math.floor(now / 1000) + 5), now)).toBe(5000);
    expect(parseResetMs(new Date(now + 7000).toUTCString(), now)).toBe(7000);
    expect(parseResetMs("-3", now)).toBeNull();
    expect(parseResetMs("", now)).toBeNull();
    expect(parseResetMs(null, now)).toBeNull();
  });

  it("限流器排队有上限、可中止（不会把下单请求拖到截止时间之后再发）", async () => {
    let t = 0;
    const lim = new WindowLimiter(1, 60_000, () => t);
    expect(await lim.acquire({})).toBe(true);
    expect(await lim.acquire({ maxWaitMs: 0 })).toBe(false);
    expect(await lim.acquire({ shouldStop: () => true })).toBe(false);
    t += 60_000;
    expect(await lim.acquire({ maxWaitMs: 0 })).toBe(true);
  });
});

describe("【回归】事件日志脱敏", () => {
  it("事件里的远端错误信息与日志一样脱敏", () => {
    const dir = mkdtempSync(join(tmpdir(), "events-"));
    const j = new Journal(dir, "Asia/Shanghai", new VirtualClock(1_800_000_000_000));
    j.event("place_rejected", { message: "upstream said Authorization: Bearer abc.def.ghi" });
    const f = readdirSync(dir).find((x) => x.startsWith("events-"))!;
    const text = readFileSync(join(dir, f), "utf8");
    expect(text).not.toContain("abc.def.ghi");
    expect(text).toContain("[REDACTED]");
  });
});
