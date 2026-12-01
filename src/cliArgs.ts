/** 命令行参数解析（严格：未知参数、命令不支持的参数、非法取值直接报错）。 */
import { parseArgs as nodeParseArgs } from "node:util";

export const OPTIONS = {
  mode: { type: "string" },
  network: { type: "string" },
  series: { type: "string" },
  config: { type: "string" },
  hours: { type: "string" },
  rounds: { type: "string" },
  seed: { type: "string" },
  start: { type: "string" },
  informed: { type: "string" },
  rate: { type: "string" },
  dir: { type: "string" },
  verbose: { type: "boolean" },
  auth: { type: "boolean" },
  all: { type: "boolean" },
  "include-foreign": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** 每个命令允许的参数 */
const ALLOWED: Record<string, string[]> = {
  run: ["mode", "network", "series", "config", "hours"],
  sim: ["config", "rounds", "seed", "start", "informed", "rate", "verbose", "series"],
  report: ["mode", "dir", "config"],
  check: ["network", "series", "config", "auth"],
  approve: ["network", "series", "config"],
  redeem: ["network", "series", "config", "all"],
  "cancel-all": ["network", "series", "config", "all", "include-foreign"],
};

export type Flags = {
  mode?: string;
  network?: string;
  series?: string;
  config?: string;
  hours?: string;
  rounds?: string;
  seed?: string;
  start?: string;
  informed?: string;
  rate?: string;
  dir?: string;
  verbose?: boolean;
  auth?: boolean;
  all?: boolean;
  "include-foreign"?: boolean;
  help?: boolean;
};

export function parseCli(argv: string[]): { cmd: string; flags: Flags } {
  let parsed;
  try {
    parsed = nodeParseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new Error(`命令行参数错误：${(err as Error).message}`);
  }
  const cmd = parsed.positionals[0] ?? "";
  if (parsed.positionals.length > 1) throw new Error(`多余的参数：${parsed.positionals.slice(1).join(" ")}`);
  const flags = parsed.values as Flags;
  const allowed = ALLOWED[cmd];
  if (allowed) {
    for (const k of Object.keys(flags)) {
      if (k !== "help" && !allowed.includes(k)) throw new Error(`命令 ${cmd} 不支持参数 --${k}`);
    }
  }
  if (flags.mode !== undefined && !["paper", "live", "sim"].includes(flags.mode)) throw new Error(`--mode 只能是 paper、live${cmd === "report" ? " 或 sim" : ""}`);
  if (cmd === "run" && flags.mode === "sim") throw new Error("离线模拟请用 sim 命令");
  if (flags.network !== undefined && !["mainnet", "testnet"].includes(flags.network)) throw new Error("--network 只能是 mainnet 或 testnet");
  for (const k of ["hours", "rounds", "seed", "informed", "rate"] as const) {
    const v = flags[k];
    if (v !== undefined && !(Number.isFinite(Number(v)) && Number(v) >= 0)) throw new Error(`--${k} 必须是非负数字：${v}`);
  }
  if (flags.start !== undefined && !Number.isFinite(Date.parse(flags.start))) throw new Error(`--start 不是有效时间：${flags.start}`);
  return { cmd, flags };
}
