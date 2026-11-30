/**
 * 用本地模拟的 predict.fun API 测试实盘经纪商：登录签名、下单请求体与 EIP-712 签名、撤单、成交同步、401 自动重新登录。
 * 全程不连接真实网络，私钥为随机生成。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AddressesByChainId, ORDER_STRUCTURE, PROTOCOL_NAME, PROTOCOL_VERSION } from "@predictdotfun/sdk";
import { TypedDataEncoder, verifyMessage, verifyTypedData, Wallet } from "ethers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PredictClient } from "../src/api/client.js";
import type { BotOrder } from "../src/core/types.js";
import { LiveBroker } from "../src/exec/liveBroker.js";
import { RealClock } from "../src/util/time.js";
import { round, silentLog } from "./helpers.js";

const API_KEY = "test-key";
const wallet = Wallet.createRandom();
let server: Server;
let base = "";
let jwtCounter = 0;
let currentJwt = "";
let fail401Once = false;
const created: Record<string, unknown>[] = [];
const removedIds: string[] = [];
const AUTH_MESSAGE = "predict.fun login 1764480000000";

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "ratelimit-remaining": "100", "ratelimit-reset": "30" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : undefined;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body = req.method === "POST" ? await readBody(req) : undefined;
    // 极简 JSON-RPC（防止 ethers 探测网络时报错）
    if (url.pathname === "/rpc") {
      const b = body as { id: number; method: string };
      const result = b.method === "eth_chainId" ? "0x38" : b.method === "net_version" ? "56" : null;
      return send(res, 200, { jsonrpc: "2.0", id: b.id, result });
    }
    if (req.headers["x-api-key"] !== API_KEY) return send(res, 401, { success: false, error: "unauthorized", message: "bad key" });
    if (url.pathname === "/v1/auth/message") return send(res, 200, { success: true, data: { message: AUTH_MESSAGE } });
    if (url.pathname === "/v1/auth" && req.method === "POST") {
      const b = body as { signer: string; message: string; signature: string };
      const recovered = verifyMessage(b.message, b.signature);
      if (recovered.toLowerCase() !== b.signer.toLowerCase() || b.message !== AUTH_MESSAGE) {
        return send(res, 401, { success: false, error: "unauthorized", message: "bad signature" });
      }
      currentJwt = `jwt-${++jwtCounter}`;
      return send(res, 200, { success: true, data: { token: currentJwt } });
    }
    if (req.headers.authorization !== `Bearer ${currentJwt}`) return send(res, 401, { success: false, error: "unauthorized", message: "bad jwt" });
    if (url.pathname === "/v1/orders" && req.method === "POST") {
      created.push(body as Record<string, unknown>);
      const d = (body as { data: { order: Record<string, unknown> & { hash: string; signature: string } } }).data;
      return send(res, 201, { success: true, data: { code: "OK", orderId: String(1000 + created.length), orderHash: d.order.hash, removalLockedUntil: null } });
    }
    if (url.pathname === "/v1/orders" && req.method === "GET") {
      if (fail401Once) {
        fail401Once = false;
        return send(res, 401, { success: false, error: "unauthorized", message: "expired" });
      }
      const first = created[0] as { data: { order: { hash: string } } } | undefined;
      const data = first
        ? [{ id: "1001", marketId: 1, currency: "USDT", amount: "5000000000000000000", amountFilled: "2500000000000000000", isNegRisk: false, isYieldBearing: false, strategy: "LIMIT", status: "OPEN", order: first.data.order }]
        : [];
      return send(res, 200, { success: true, cursor: null, data });
    }
    if (url.pathname.startsWith("/v1/orders/0x")) {
      return send(res, 200, { success: true, data: { id: "1002", marketId: 1, currency: "USDT", amount: "5000000000000000000", amountFilled: "5000000000000000000", isNegRisk: false, isYieldBearing: false, strategy: "LIMIT", status: "FILLED", order: {} } });
    }
    if (url.pathname === "/v1/orders/remove" && req.method === "POST") {
      const ids = (body as { data: { ids: string[] } }).data.ids;
      removedIds.push(...ids);
      return send(res, 200, { success: true, removed: ids, noop: [], rejected: [] });
    }
    send(res, 404, { success: false, error: "not_found", message: url.pathname });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

function makeBroker() {
  const log = silentLog();
  const client = new PredictClient({ baseUrl: base, apiKey: API_KEY, timeoutMs: 5000, tradingPerMinute: 1000, otherPerMinute: 1000, log });
  const lb = new LiveBroker(client, { chainId: 56, privateKey: wallet.privateKey, rpcUrl: `${base}/rpc`, selfTradePrevention: "CANCEL_TAKER" }, log, new RealClock());
  return { client, lb };
}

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
  let lb: LiveBroker;
  beforeAll(() => {
    lb = makeBroker().lb;
  });
  const r = round({}, { tokenIds: { UP: "70385111563168813613945125747760950184402073807560426610184690335861036516462", DOWN: "2660872999489370877217608989567323755668439530356878826790119792535747455092" } });
  const o1 = order("o1", "DOWN", 48, 5);
  const o2 = order("o2", "UP", 47, 5);

  it("登录：对平台消息做 EIP-191 签名，拿到 JWT", async () => {
    await lb.init();
    expect(lb.signerAddress).toBe(wallet.address);
    await lb.login();
    expect(currentJwt).toBe("jwt-1");
  });

  it("下单：post-only 限价买单，签名可被验证，金额与价格一致", async () => {
    const res = await lb.place({ order: o1, round: r });
    expect(res.ok).toBe(true);
    if (res.ok) {
      o1.orderId = res.orderId;
      o1.hash = res.hash;
    }
    const body = created[0] as { data: Record<string, unknown> & { order: Record<string, string | number> } };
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
    // 用合约的 EIP-712 域验证签名与哈希
    const domain = { name: PROTOCOL_NAME, version: PROTOCOL_VERSION, chainId: 56, verifyingContract: AddressesByChainId[56].CTF_EXCHANGE };
    const { hash, signature, ...message } = ord as Record<string, string>;
    const types = { Order: ORDER_STRUCTURE };
    expect(verifyTypedData(domain, types, message, signature!)).toBe(wallet.address);
    expect(TypedDataEncoder.hash(domain, types, message)).toBe(hash);
  });

  it("同步：按 amountFilled/amount 比例换算成交份数；不在挂单列表的订单查询终态", async () => {
    const res2 = await lb.place({ order: o2, round: r });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      o2.orderId = res2.orderId;
      o2.hash = res2.hash;
    }
    const ups = await lb.sync([o1, o2]);
    const u1 = ups.find((u) => u.localId === "o1")!;
    const u2 = ups.find((u) => u.localId === "o2")!;
    expect(u1.status).toBe("OPEN");
    expect(u1.filledShares).toBeCloseTo(2.5);
    expect(u2.status).toBe("FILLED");
    expect(u2.filledShares).toBeCloseTo(5);
  });

  it("JWT 失效（401）时自动重新登录并重试", async () => {
    fail401Once = true;
    const ups = await lb.sync([o1]);
    expect(ups[0]!.filledShares).toBeCloseTo(2.5);
    expect(currentJwt).toBe("jwt-2");
  });

  it("撤单：用订单号批量移除", async () => {
    const res = await lb.cancel([o1]);
    expect(res.removed).toEqual(["o1"]);
    expect(removedIds).toContain(o1.orderId);
  });
});
