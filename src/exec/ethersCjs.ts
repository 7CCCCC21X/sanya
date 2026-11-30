/**
 * 官方 SDK 是 CommonJS 包，内部 require("ethers") 得到的是 CJS 版本；
 * 本项目是 ESM，直接 import "ethers" 会得到另一份实例。为避免两份 ethers 混用
 * （instanceof / 私有字段不兼容），传给 SDK 的 Wallet / Provider 统一用这里加载的 CJS 版本。
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const ethersCjs = require("ethers") as typeof import("ethers");
