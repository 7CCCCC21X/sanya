/**
 * 实盘确认闸门：任何真实下单、签名、转账之前，必须由用户本人在终端里确认。
 * - 输入与输出都必须是交互式终端（TTY），否则拒绝（防止被脚本/管道自动"确认"，也保证本人能看到摘要）；
 * - 必须完整输入包含钱包地址末 6 位的确认短语，防止误操作；
 * - 输入流关闭（Ctrl+D）、读取出错一律视为未确认。
 */
import { createInterface } from "node:readline/promises";

export function confirmPhrase(address: string): string {
  return `CONFIRM ${address.slice(-6).toLowerCase()}`;
}

export function isInteractive(): boolean {
  return !!process.stdin.isTTY && !!process.stdout.isTTY;
}

/** 读取一行输入；输入流关闭或出错时返回 null。 */
export async function askLine(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<null>((resolve) => rl.once("close", () => resolve(null)));
    const ans = await Promise.race([rl.question(question), closed]);
    return ans === null ? null : ans.trim();
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

/**
 * 打印摘要并要求输入确认短语。返回是否确认。
 * @param lines 摘要（每行一条）
 */
export async function requireTypedConfirmation(title: string, lines: string[], address: string): Promise<boolean> {
  if (!isInteractive()) {
    console.error("✖ 需要在交互式终端中由本人确认（输入和输出都必须是终端），当前不是，拒绝执行。");
    return false;
  }
  const bar = "=".repeat(64);
  console.log(`\n${bar}\n${title}\n${bar}`);
  for (const l of lines) console.log("  " + l);
  console.log(bar);
  const phrase = confirmPhrase(address);
  const ans = await askLine(`如确认，请输入「${phrase}」（输入其他内容取消）：\n> `);
  if (ans !== null && ans.toLowerCase() === phrase.toLowerCase()) return true;
  console.log("已取消。");
  return false;
}

/** 简单 y/N 确认（用于只读之外的小操作，如登录签名、撤单）。 */
export async function confirmYesNo(question: string): Promise<boolean> {
  if (!isInteractive()) {
    console.error("✖ 需要在交互式终端中确认，当前不是，已取消。");
    return false;
  }
  const ans = await askLine(`${question} [y/N] `);
  return ans !== null && (ans.toLowerCase() === "y" || ans.toLowerCase() === "yes");
}
