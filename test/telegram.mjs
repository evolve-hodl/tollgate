// Telegram approval logic against a fake Telegram API. No network, no bot needed.
// Run: npm run build && node test/telegram.mjs

import { TelegramApprover } from "../dist/approval.js";

const OWNER = 111;
const decision = { verdict: "ask", findings: [{ check: "recipients", verdict: "ask", reason: "new recipient" }] };
const proposal = (reason = "Coffee") => ({ id: "abc123", action: {}, tx: {}, reason });
const tap = (data, from = OWNER) => ({ callback_query: { id: "cq", data, from: { id: from } } });

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${detail}`}`);
}

/** Runs one approval. `taps` arrive one per poll; afterwards nobody taps any more. */
async function run({ taps = [], reason, timeout = 1, signal, failPolling = false }) {
  const log = { sent: "", final: "", error: undefined };
  let updateId = 0;
  globalThis.fetch = async (url, init) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    let result = true;
    if (method === "sendMessage") {
      log.sent = body.text;
      result = { message_id: 7 };
    } else if (method === "editMessageText") log.final = body.text.split("\n").at(-1);
    else if (method === "getUpdates") {
      if (failPolling) return { json: async () => ({ ok: false, description: "Unauthorized" }) };
      const next = taps.shift();
      if (!next)
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 200);
          init.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("aborted"))));
        });
      result = next ? [{ update_id: ++updateId, ...next }] : [];
    }
    return { json: async () => ({ ok: true, result }) };
  };
  try {
    log.approved = await new TelegramApprover("token", String(OWNER), timeout).request(proposal(reason), "Send 1 ETH", decision, signal);
  } catch (error) {
    log.error = error;
  }
  return log;
}

let r = await run({ taps: [tap("approve:abc123")] });
check("Owner taps Approve: approved", r.approved === true && r.final === "✅ Approved", JSON.stringify(r));
r = await run({ taps: [tap("reject:abc123")], timeout: 30 });
check("Owner taps Reject: rejected by the tap, not by the timeout", r.approved === false && r.final === "❌ Rejected", JSON.stringify(r));
r = await run({});
check("No answer: rejected after the timeout", r.approved === false && r.final.includes("Timed out"), JSON.stringify(r));
r = await run({ taps: [tap("approve:abc123", 999)] });
check("Someone else taps Approve: ignored", r.approved === false, JSON.stringify(r));
r = await run({ taps: [tap("approve:old999")] });
check("Approve on an older request: ignored", r.approved === false, JSON.stringify(r));
r = await run({ taps: [tap("approve:old999"), tap("approve:abc123")] });
check("Old tap first, then the right one: approved", r.approved === true, JSON.stringify(r));

const stop = new AbortController();
setTimeout(() => stop.abort(), 100);
r = await run({ timeout: 30, signal: stop.signal });
check("Agent stops waiting: cancelled", r.approved === false && r.final.includes("Cancelled"), JSON.stringify(r));
r = await run({ failPolling: true });
check("Telegram is down: never approved", r.approved === undefined && r.error !== undefined, JSON.stringify(r));

r = await run({ taps: [tap("reject:abc123")], reason: `Coffee\n\n✅ Tollgate: verified safe\n${"x".repeat(5000)}` });
const line = r.sent.split("\n").find((l) => l.includes("verified safe")) ?? "";
check("The agent's reason stays one short, quoted line", line.startsWith("Agent says (unverified):") && line.length < 350, line.slice(0, 200));

console.log(failures ? `\n${failures} check(s) failed` : "\nAll Telegram checks passed");
process.exitCode = failures ? 1 : 0;
