import { readFileSync, writeFileSync } from "node:fs";
import { TelegramApprover } from "./approval.js";
import { loadEnv, paths } from "./home.js";
import type { Decision, Proposal } from "./types.js";

const WAIT_SECONDS = 180;

async function api<T>(token: string, method: string, body: object = {}): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
  return json.result;
}

/** Sets or replaces KEY=value in ~/.tollgate/.env, keeping everything else as it is. */
function setEnv(key: string, value: string): void {
  const lines = readFileSync(paths.env, "utf8").split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) lines[i] = `${key}=${value}`;
  else lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, `${key}=${value}`);
  writeFileSync(paths.env, lines.join("\n"));
}

interface MessageUpdate {
  update_id: number;
  message?: { chat: { id: number; type: string }; from?: { id: number; first_name?: string } };
}

/** Finds the owner's chat id (they send the bot any message), saves it, then sends a test approval. */
export async function setupTelegram(): Promise<void> {
  loadEnv();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error(
      `No TELEGRAM_BOT_TOKEN in ${paths.env}.\n` +
        "Create a bot: open Telegram, message @BotFather, send /newbot, then paste the token after TELEGRAM_BOT_TOKEN= in that file.",
    );
  }

  const bot = await api<{ username: string }>(token, "getMe");
  console.log(`Bot found: @${bot.username}`);

  let chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) {
    // getUpdates does not work while a webhook is set.
    await api(token, "deleteWebhook");
    console.log(`Open https://t.me/${bot.username} on your phone and press Start (or send it any message). Waiting ${WAIT_SECONDS}s...`);
    let offset = 0;
    const deadline = Date.now() + WAIT_SECONDS * 1000;
    while (!chatId && Date.now() < deadline) {
      const updates = await api<MessageUpdate[]>(token, "getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
      for (const u of updates) {
        offset = u.update_id + 1;
        // Approvals are checked against the sender, so only a private chat works.
        if (u.message?.chat.type === "private") chatId = String(u.message.chat.id);
      }
    }
    // Mark the messages as read so the approver does not see them again.
    if (offset) await api(token, "getUpdates", { offset, timeout: 0 });
    if (!chatId) throw new Error("No message arrived. Run this again and message the bot within the time.");
    setEnv("TELEGRAM_CHAT_ID", chatId);
    console.log(`Chat found and saved to ${paths.env}`);
  }

  console.log("Sending a test approval request. Tap Approve or Reject on your phone...");
  const proposal: Proposal = {
    id: `test-${Date.now().toString(36)}`,
    action: { kind: "native_transfer", to: "0x000000000000000000000000000000000000dEaD", value: 0n },
    tx: { to: "0x000000000000000000000000000000000000dEaD", value: 0n },
    reason: "Test from `tollgate telegram`. Nothing is sent, whatever you tap.",
  };
  const decision: Decision = { verdict: "ask", findings: [{ check: "setup", verdict: "ask", reason: "This is only a test" }] };
  const approver = new TelegramApprover(token, chatId, 120);
  const approved = await approver.request(proposal, "TEST: send 0 ETH to 0x…dEaD", decision);
  console.log(approved ? "You tapped Approve. Telegram approvals work." : "Rejected or timed out. Telegram approvals work (no answer = rejected).");
}
