import { promptPassword } from "@/framework/ui/confirm.js";

// Keep credentials out of command records. Every retry prompts again before sending.
export function promptVoidPassword(title) {
  return promptPassword({ title, message: "請重新輸入你目前的密碼以確認作廢。", okLabel: "確認作廢" });
}
