# predict.fun BTC 5 分钟涨跌盘 · 开盘前双边挂单（maker）机器人

根据《predict.fun BTC 5分钟涨跌盘 · 双边挂单做市策略说明（反推自 User12649512 与 75d5）》第 4 节的**合成策略**实现：

- 只做 `btc-updown-5m`（BTC 5 分钟涨跌系列）；
- 每个 5 分钟盘**开盘前**，涨、跌两边**对称**挂低于 50¢ 的 **post-only 限价买单**（只做 maker，平台对 maker 不收手续费）；
- 一边成交后，**立即撤掉同一侧剩余档位**，另一侧负责配平（可选"提价配对"，仍只做 maker）；
- **开盘前 10 秒撤掉全部未成交挂单，开盘后绝不留单**（修正 75d5 的主要漏洞）；
- **不卖出，持有到结算**；
- 每盘风险上限、全局敞口上限、累计亏损熔断、周末 12/19 时暂停；
- 报表按文档口径拆解利润（单边 / 锁定价差 / 残余失衡），并监控每档"单边押中率 vs 保本价"。

> **执行约束**：默认是**纸面模拟**（只读行情，不签名、不下单）。任何真实下单、签名、链上交易，都必须由你本人在终端里输入确认短语后才会执行（见下文"实盘"）。
> 本程序不是投资建议；策略参数来自对外部账户的统计反推，不保证未来有效。

---

## 1. 快速开始

需要 Node.js ≥ 20.12（推荐 22）。

```bash
npm install                 # 已附带 .npmrc（legacy-peer-deps），直接安装即可
cp .env.example .env        # 填 PREDICT_API_KEY（主网所有接口都需要 key）
npm run check               # 检查配置、连通性、下一盘的盘口与成交
npm run paper               # 纸面模拟：真实行情 + 模拟成交，不签名、不下单
npm run report              # 报表（默认读取当前 mode 的记录）
```

不联网先看程序逻辑：

```bash
npm run sim -- --rounds 200 --seed 1     # 离线合成行情（仅检验逻辑，不代表真实盈利）
npm run report -- --mode sim
```

- API Key 在 <https://developers.predict.fun> 申请。测试网可不填：`npm run check -- --network testnet --series ant-updown-1h`（测试网目前没有 BTC 5m 系列）。
- 如果你的网络需要走 HTTP 代理，Node 自带的 fetch 默认不读代理环境变量，运行前加 `NODE_USE_ENV_PROXY=1`（Node ≥ 22.21）。
- 程序依赖本机时间判断"开盘前 10 秒撤单"，启动时会和服务器时间比对，相差超过 2 秒会警告，请开启系统自动对时（NTP）。

## 2. 实盘（必须本人确认）

1. **准备钱包**
   - 用网页端创建的 **Predict 账户（智能钱包）**：`config/local.yaml` 里设 `live.predictAccount: "<存款地址>"`（<https://predict.fun/portfolio>），`.env` 的 `PREDICT_PRIVATE_KEY` 填从 <https://predict.fun/account/settings> 导出的 **Privy 钱包私钥**（该钱包需少量 BNB 付 gas）。
   - 或用普通 **EOA** 钱包：`predictAccount` 留空，`PREDICT_PRIVATE_KEY` 填该钱包私钥。
2. **授权**（一次性链上交易，需确认）：`npm run approve`
3. **检查**：`npm run check -- --auth`（会请求你确认后对登录消息签名，显示余额、授权、挂单数）
4. **启动**：`npm run live`（可加 `-- --hours 48` 限定运行时长）
   - 程序会打印完整摘要：下单地址、网络、档位、撤单时点、风控上限、暂停时段、是否自动赎回……
   - 你必须输入 `CONFIRM <地址末6位>` 才会开始；非交互终端（无 TTY）直接拒绝。
   - 启动后会先撤销本系列市场里遗留的挂单（例如上次异常退出留下的）。
5. **停止**：`Ctrl+C` → 先撤掉所有挂单再退出（再按一次强制退出）。在数据目录创建 `STOP` 文件（默认 `data/STOP`）→ 立即停止开新仓，只保留配对单。
6. **善后**：
   - `npm run cancel-all` 撤销本系列市场的挂单（`-- --all` 撤销账户全部挂单）；
   - `npm run redeem` 赎回已结算的赢方份额（链上交易，需确认）。predict.fun **不会自动赎回**，不赎回的话 USDT 会逐渐被未赎回的份额占用；也可以在配置里开启 `live.autoRedeem: true`（启动确认时会列出）。

> 平台在部分地区不提供交易（下单会返回 403 `forbidden`），请自行确认合规。

## 3. 策略规则 ↔ 实现对照

| 文档规则 | 实现 | 配置项 |
|---|---|---|
| 4.1 只做 BTC 5m | 通过 `GET /v1/series/btc-updown-5m/rounds` 发现轮次 | `seriesSlug` |
| 4.2 开盘前两边对称挂买单，每边份数相同 | 规划器生成对称梯子，每档拆成小单 | `ladder`、`clipShares` |
| 4.2 主力 47–49¢，可附加 43–46¢ 深档 | 默认 49/48/47¢×10、46/45/44/43¢×5 | `ladder` |
| 4.2 涨挂价 + 跌挂价 < 100¢ | 校验最高档×2 ≤ `maxPairCost`(0.98)；配对价按整体一对成本 ≤ 上限计算 | `pairing.maxPairCost` |
| 只做 maker、不吃单 | 所有订单 `isPostOnly: true`；会立即成交的价位不挂；自成交保护 | `live.selfTradePrevention` |
| 4.3.1 一边成交后撤掉/缩小同侧剩余档位，另一侧等待配对 | 不平衡时重的一侧撤单（或只留最深档），轻的一侧只保留配平所需份数 | `pairing.sameSideOnFill`、`trimOppositeToImbalance` |
| （User12649512 的 51–55¢ 单 = 两边成交组合中较贵一侧） | 可选"提价配对"：整体一对成本 ≤ 0.99、单价 ≤ 55¢、低于对手卖价 1 tick | `pairing.chase.*` |
| 4.3.2 开盘前 ≥10 秒撤掉全部未成交挂单，开盘后绝不留单 | T−10s 进入撤单阶段并反复重试；**订单签名过期时间 = T−10s**（程序崩溃也会失效） | `timing.cancelLeadSec`、`requireExpiryBeforeOpen` |
| 4.3.3 47–49¢ 单边亏损最集中，控量 | 每档份数可调；档位监控自动降量/停挂（可选） | `ladder`、`levelGuard` |
| 4.3.4 不在开盘后追 1¢ 彩票单 | 开盘后不下任何单 | — |
| 4.3.5 不卖出，持有到结算 | 程序没有任何卖出逻辑 | — |
| 4.4 每盘风险 ≈$50；周末总风险 ≈$150–250 | 每盘成本/最坏亏损上限；全部未结算盘最坏亏损之和上限；累计亏损熔断 | `risk.*` |
| 4.4 周末 12 时、19 时可暂停 | 按开盘时间（北京时间）跳过 | `risk.pauseWindows` |
| 4.5 监控：单边押中率 vs 保本价、双边成交率、锁定价差 vs 单边亏损 | `npm run report`；运行中档位监控每 50 盘复核一次 | `levelGuard.*` |

### 一个盘的生命周期

```
WAITING ──(开盘前 600s)──▶ QUOTING ──(开盘前 10s)──▶ CLOSING ──(全部撤完)──▶ HOLDING ──(结算)──▶ DONE
           对称挂梯子          一边成交→撤同侧、另一侧配平       撤单并确认              持有到结算        记录盈亏拆解
```

- `requireExpiryBeforeOpen: true`（默认）时，每笔订单的签名过期时间就是开盘前 10 秒；平台要求过期时间至少 2 分钟后，所以**开盘前约 140 秒内不能再下新单**（已有挂单照常有效，到 T−10s 撤掉）。这是"即使崩溃也绝不留单"的代价；改为 `false` 可以下单到开盘前 `noNewOrdersWithinSec` 秒，但订单过期时间可能晚于开盘，只靠主动撤单。
- 配对单不受 `maxCostPerMarket`（梯子成本上限）限制，因为它降低风险；但受单边份数上限 `maxSharesPerSide` 和资金约束。
- 最坏亏损按"两边挂单各自全部成交/完全不成交 × 涨/跌"取最大值计算，全局敞口是所有未结算盘最坏亏损之和。

## 4. 纸面模式的成交模型

我方挂单并不真实存在，所以纸面成交是用真实数据做的**反事实估算**：

1. 真实成交记录（`GET /v1/orders/matches`）：被吃掉的 maker 若和我方挂单同侧——价格比我方差（吃穿了我方价位）→ 本应先成交我方；价格相同 → 先消耗下单时已排在我方前面的量（`paper.queue: back`），超出部分成交我方。
2. 盘口穿价：对手最优价穿过我方价位 → 本应与我方成交（同一笔流动性不重复计算）。
3. 撤单/下单有可配置延迟；订单到过期时间自动失效；结算用真实结果。

真实情况下我方挂单会影响别人的行为，所以纸面结果只能作参考。**先纸面跑足够多的盘，再看报表决定是否实盘、用多大规模。**

## 5. 报表

`npm run report [-- --mode paper|live|sim]` 输出：

- 盘数、买入总成本、总盈亏、ROI、**双边成交率**（目标 ≥ 40%）；
- **利润拆解**（文档第 1 节口径）：仅一边成交 / 两边成交·锁定价差 `m×(1−涨均价−跌均价)` / 两边成交·残余失衡；
- **各档位**：单边次数、押中率、保本价（=挂价）、差值、单边盈亏、双边次数；押中率低于保本 2 个点且样本 ≥ 50 的档位标记"降量/停挂"；
- 按方向、按开盘时段（工作日/周末 × 小时）的盈亏；估算的 maker 返佣（未计入盈亏）。

数据文件在 `data/<mode>/`：`rounds.jsonl`（每盘一行）、`events-YYYYMMDD.jsonl`（全部事件）、`bot-YYYYMMDD.log`（日志）。

## 6. 规模建议（约 5,000 美元本金）

两家账户每盘投入几百美元、日均上千个盘，ROI 只有 0.1%–0.75%，小资金很难复制规模优势。默认配置按文档建议：每盘风险 ≈$50、全局敞口 $150、本次运行累计亏损 $200 熔断。先用纸面模式验证；实盘起步可以把 `ladder` 份数减半。

## 7. 目录

```
config/default.yaml      默认配置（带中文注释）；个人修改写 config/local.yaml（已 gitignore）
src/cli.ts               命令入口：run / sim / report / check / approve / redeem / cancel-all
src/engine/engine.ts     每个盘的状态机、撤单时点、风控输入
src/strategy/planner.ts  纯函数规划器：对称梯子、同侧撤单、配平/提价配对、风控截断
src/risk/risk.ts         暂停时段、累计亏损熔断、STOP 文件、全局敞口
src/exec/liveBroker.ts   实盘：官方 SDK 做 EIP-712 签名，post-only 下单/撤单/同步
src/exec/paperBroker.ts  纸面：真实成交/盘口 → 模拟成交
src/exec/confirm.ts      实盘确认闸门（必须 TTY + 输入确认短语）
src/api/                 REST 客户端（限速、429 退避、401 自动重新登录）
src/stats/               盈亏拆解、档位统计、报表
src/sim/synthetic.ts     离线合成行情（测试用）
test/                    单元测试 + 端到端测试 + 模拟 API 的实盘下单签名测试
```

## 8. 已知限制

- 行情与订单状态用 REST 轮询（订单簿 1s、订单 1.5s），一边成交到撤同侧大约有 1–3 秒延迟；平台的 WebSocket（`predictOrderbook`、`predictWalletEvents`）可以进一步缩短，尚未接入。
- 成交在链上结算后才计入（`amountFilled`），撮合到结算之间有几秒延迟。
- 实盘重启后，之前未结算盘的盈亏不会被记入报表（仓位本身在链上，不受影响）。
- 撤单、开盘时间等行为来自文档的统计反推；平台规则、手续费、撮合方式变化会直接影响结论。

## 9. 开发

```bash
npm test            # vitest：规划器、纸面成交模型、风控、盈亏拆解、引擎端到端、模拟 API 的实盘签名
npm run typecheck
```
