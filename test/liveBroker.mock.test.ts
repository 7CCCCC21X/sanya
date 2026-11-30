/**
 * 用本地模拟的 predict.fun API 测试实盘经纪商：
 * 登录签名、下单请求体与 EIP-712 签名、结果不确定的下单（不重发、按哈希追踪）、撤单（含 401 改按哈希）、
 * 成交同步、兜底清理市场挂单、401 自动重新登录及其冷却。
 * 全程不连接真实网络，私钥为随机生成。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AddressesByChainId, ORDER_STRUCTURE, PROTOCOL_NAME, PROTOCOL_VERSION } from "@predictdotfun/sdk";
import { TypedDataEncoder, verifyMessage, verifyTypedData, Wallet } from "ethers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PredictClient } from "../src/api/client.js";
import type { BotOrder } from "../src/core/types.js";
import { LiveBroker } from "../src/exec/liveBroker.js";
import { VirtualClock } from "../src/util/time.js";
import { round, silentLog } from "./helpers.js";

const API_KEY = "test-key";
const wallet = Wallet.createRandom();
const AUTH_MESSAGE = "predict.fun login 1764480000000";

interface ServerOrder {
  id: string;
  marketId: number;
  amount: string;
  amountFilled: string;
  status: "OPEN" | "FILLED" | "CANCELLED";
  order: Record<string, unknown> & { hash: string };
}

const srv = {
  server: null as Server | null,
  base: "",
  jwtCounter: 0,
  jwt: "",
  fail401Once: false,
  /** null 正常；502：接受订单但返回 502；duplicate：返回重复订单错误 */
  createMode: null as null | 502 | "duplicate",
  remove401: false,
  createPosts: 0,
  bodies: [] as Record<string, unknown>[],
  removeByHash: [] as string[][],
  orders: new Map<string, ServerOrder>(),
  nextId: 1000,
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "ratelimit-remaining": "100", "ratelimit-reset": "30" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : undefined;
}

const err = (res: ServerResponse, status: number, error: string, message = error) => send(res, status, { success: false, code: status, error, message });

beforeAll(async () => {
  srv.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body = req.method === "POST" ? await readBody(req) : undefined;
    if (url.pathname === "/rpc") {
      const b = body as { id: number; method: string };
      const result = b.method === "eth_chainId" ? "0x38" : b.method === "net_version" ? "56" : null;
      return send(res, 200, { jsonrpc: "2.0", id: b.id, result });
    }
    if (req.headers["x-api-key"] !== API_KEY) return err(res, 401, "unauthorized");
    if (url.pathname === "/v1/auth/message") return send(res, 200, { success: true, data: { message: AUTH_MESSAGE } });
    if (url.pathname === "/v1/auth" && req.method === "POST") {
      const b = body as { signer: string; message: string; signature: string };
      if (verifyMessage(b.message, b.signature).toLowerCase() !== b.signer.toLowerCase() || b.message !== AUTH_MESSAGE) {
        return err(res, 401, "unauthorized", "bad signature");
      }
      srv.jwt = `jwt-${++srv.jwtCounter}`;
      return send(res, 200, { success: true, data: { token: srv.jwt } });
    }
    if (req.headers.authorization !== `Bearer ${srv.jwt}`) return err(res, 401, "unauthorized", "bad jwt");

    if (url.pathname === "/v1/orders" && req.method === "POST") {
      srv.createPosts++;
      srv.bodies.push(body as Record<string, unknown>);
      const d = (body as { data: { order: Record<string, unknown> & { hash: string; takerAmount: string } } }).data;
      if (srv.createMode === "duplicate") return err(res, 400, "create_order_duplicate_order");
      const id = String(++srv.nextId);
      srv.orders.set(d.order.hash.toLowerCase(), { id, marketId: 1, amount: d.order.takerAmount, amountFilled: "0", status: "OPEN", order: d.order });
      if (srv.createMode === 502) return err(res, 502, "bad_gateway");
      return send(res, 201, { success: true, data: { code: "OK", orderId: id, orderHash: d.order.hash, removalLockedUntil: null } });
    }
    if (url.pathname === "/v1/orders" && req.method === "GET") {
      if (srv.fail401Once) {
        srv.fail401Once = false;
        return err(res, 401, "unauthorized", "expired");
      }
      const data = [...srv.orders.values()].filter((o) => o.status === "OPEN").map((o) => ({ ...o, currency: "USDT", isNegRisk: false, isYieldBearing: false, strategy: "LIMIT" }));
      return send(res, 200, { success: true, cursor: null, data });
    }
    if (url.pathname.startsWith("/v1/orders/0x")) {
      const o = srv.orders.get(url.pathname.slice("/v1/orders/".length).toLowerCase());
      if (!o) return err(res, 404, "not_found");
      return send(res, 200, { success: true, data: { ...o, currency: "USDT", isNegRisk: false, isYieldBearing: false, strategy: "LIMIT" } });
    }
    if (url.pathname === "/v1/orders/remove" && req.method === "POST") {
      if (srv.remove401) return err(res, 401, "unauthorized", "order not owned");
      const ids = (body as { data: { ids: string[] } }).data.ids;
      const removed: string[] = [];
      const noop: string[] = [];
      for (const id of ids) {
        const o = [...srv.orders.values()].find((x) => x.id === id);
        if (o && o.status === "OPEN") {
          o.status = "CANCELLED";
          removed.push(id);
        } else noop.push(id);
      }
      return send(res, 200, { success: true, removed, noop, rejected: [] });
    }
    if (url.pathname === "/v1/orders/remove-by-hash" && req.method === "POST") {
      const hashes = (body as { data: { hashes: string[] } }).data.hashes;
      srv.removeByHash.push(hashes);
      const removed: string[] = [];
      for (const h of hashes) {
        const o = srv.orders.get(h.toLowerCase());
        if (o && o.status === "OPEN") {
          o.status = "CANCELLED";
          removed.push(h);
        }
      }
      return send(res, 200, { success: true, removed, noop: [], rejected: [] });
    }
    err(res, 404, "not_found", url.pathname);
  });
  await new Promise<void>((r) => srv.server!.listen(0, "127.0.0.1", r));
  srv.base = `http://127.0.0.1:${(srv.server!.address() as AddressInfo).port}`;
});

afterAll(() => {
  srv.server?.close();
});

beforeEach(() => {
  srv.createMode = null;
  srv.remove401 = false;
});

function order(localId: string, side: "UP" | "DOWN", priceTicks: number, shares: number): BotOrder {
  return {
    localId,
    roundSlug: "r",
    marketId: 1,
    side,
    priceTicks,
    shares,
    filledShares: 0,
    status: "PENDING",
    purpose: "ladder",
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60_000,
  };
}

describe("实盘经纪商（模拟 API）", () => {
  const clock = new VirtualClock(Date.now());
  let lb: LiveBroker;
  const r = round({}, { tokenIds: { UP: "70385111563168813613945125747760950184402073807560426610184690335861036516462", DOWN: "2660872999489370877217608989567323755668439530356878826790119792535747455092" } });
  const o1 = order("o1", "DOWN", 48, 5);
  const o2 = order("o2", "UP", 47, 5);

  beforeAll(() => {
    const log = silentLog();
    const client = new PredictClient({ baseUrl: srv.base, apiKey: API_KEY, timeoutMs: 5000, tradingPerMinute: 1000, otherPerMinute: 1000, log });
    lb = new LiveBroker(client, { chainId: 56, privateKey: wallet.privateKey, rpcUrl: `${srv.base}/rpc`, selfTradePrevention: "CANCEL_TAKER" }, log, clock);
  });

  it("登录：对平台消息做 EIP-191 签名，拿到 JWT", async () => {
    await lb.init();
    expect(lb.signerAddress).toBe(wallet.address);
    await lb.login();
    expect(srv.jwt).toBe("jwt-1");
  });

  it("下单：post-only 限价买单，签名可被验证，金额与价格一致", async () => {
    const res = await lb.place({ order: o1, round: r });
    expect(res.ok).toBe(true);
    if (res.ok) {
      o1.orderId = res.orderId;
      o1.hash = res.hash;
    }
    const body = srv.bodies[0] as { data: Record<string, unknown> & { order: Record<string, string | number> } };
    expect(body.data.strategy).toBe("LIMIT");
    expect(body.data.isPostOnly).toBe(true);
    expect(body.data.selfTradePrevention).toBe("CANCEL_TAKER");
    expect(body.data.pricePerShare).toBe("480000000000000000");
    const ord = body.data.order;
    expect(ord.side).toBe(0); // BUY
    expect(ord.tokenId).toBe(r.market.tokenIds.DOWN);
    expect(ord.makerAmount).toBe("2400000000000000000"); // 5 份 × 0.48
    expect(ord.takerAmount).toBe("5000000000000000000");
    expect(ord.feeRateBps).toBe("200");
    expect(ord.maker).toBe(wallet.address);
    expect(Number(ord.expiration)).toBe(Math.floor(o1.expiresAt / 1000));
    const domain = { name: PROTOCOL_NAME, version: PROTOCOL_VERSION, chainId: 56, verifyingContract: AddressesByChainId[56].CTF_EXCHANGE };
    const { hash, signature, ...message } = ord as Record<string, string>;
    const types = { Order: ORDER_STRUCTURE };
    expect(verifyTypedData(domain, types, message, signature!)).toBe(wallet.address);
    expect(TypedDataEncoder.hash(domain, types, message)).toBe(hash);
  });

  it("下单返回 502：不自动重发，结果标记为不确定并带上订单哈希", async () => {
    srv.createMode = 502;
    const before = srv.createPosts;
    const res = await lb.place({ order: o2, round: r });
    expect(srv.createPosts - before).toBe(1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.ambiguous).toBe(true);
      expect(res.hash).toMatch(/^0x[0-9a-f]{64}$/);
      o2.hash = res.hash;
    }
    // 交易所其实已接受：按哈希同步可以拿到订单号
    const [u] = await lb.sync([o2]);
    expect(u!.status).toBe("OPEN");
    expect(u!.orderId).toBe(srv.orders.get(o2.hash!.toLowerCase())!.id);
  });

  it("重复订单错误也视为结果不确定", async () => {
    srv.createMode = "duplicate";
    const res = await lb.place({ order: order("o3", "UP", 46, 5), round: r });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.ambiguous).toBe(true);
  });

  it("同步：按 amountFilled/amount 比例换算成交份数；FILLED 视为全部成交", async () => {
    const s1 = srv.orders.get(o1.hash!.toLowerCase())!;
    s1.amountFilled = "2500000000000000000";
    let [u] = await lb.sync([o1]);
    expect(u!.filledShares).toBeCloseTo(2.5);
    s1.status = "FILLED"; // 交易所报告已完全成交（不在挂单列表里了）
    [u] = await lb.sync([o1]);
    expect(u!.status).toBe("FILLED");
    expect(u!.filledShares).toBe(5);
    s1.status = "OPEN";
    s1.amountFilled = "0";
  });

  it("JWT 刚拿到就收到 401：不重复登录（防止撤单列表有问题时反复登录）", async () => {
    srv.fail401Once = true;
    await expect(lb.sync([o1])).rejects.toThrow(/401/);
    expect(srv.jwt).toBe("jwt-1");
  });

  it("JWT 过期（401）时自动重新登录并重试", async () => {
    clock.t += 120_000;
    srv.fail401Once = true;
    const [u] = await lb.sync([o1]);
    expect(u!.status).toBe("OPEN");
    expect(srv.jwt).toBe("jwt-2");
  });

  it("撤单：按订单号整批 401 时改按订单哈希撤", async () => {
    srv.remove401 = true;
    const res = await lb.cancel([o1]);
    expect(res.removed).toEqual(["o1"]);
    expect(srv.removeByHash.at(-1)).toEqual([o1.hash]);
    expect(srv.orders.get(o1.hash!.toLowerCase())!.status).toBe("CANCELLED");
  });

  it("兜底清理：列出该市场全部挂单（含本地没有订单号的）并移除", async () => {
    // o2 是"结果不确定"的单，本地没有订单号，但交易所上仍挂着
    expect(srv.orders.get(o2.hash!.toLowerCase())!.status).toBe("OPEN");
    const sw = await lb.sweep(1);
    expect(sw.remaining).toBe(0);
    expect(sw.removedOrderIds).toContain(srv.orders.get(o2.hash!.toLowerCase())!.id);
    expect([...srv.orders.values()].filter((o) => o.status === "OPEN")).toHaveLength(0);
    // 再清一次：没有挂单
    expect((await lb.sweep(1)).removedOrderIds).toHaveLength(0);
  });
});
