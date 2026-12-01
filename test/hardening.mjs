// Hardening test: tries to break Tollgate's rules through the MCP tools, against a local fork.
// Needs anvil running:  anvil --fork-url https://sepolia.base.org --chain-id 84532
// Run:                  npm run build && node test/hardening.mjs

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC_URL || "http://127.0.0.1:8545";
const FRIEND = "0x2222222222222222222222222222222222222222";
const STRANGER = "0x3333333333333333333333333333333333333333";
const ATTACKER = "0x4444444444444444444444444444444444444444";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ETHER = 10n ** 18n;

async function rpc(method, params) {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  return json.result;
}
const balance = async (a) => BigInt(await rpc("eth_getBalance", [a, "latest"]));

function setupHome({ perHour = 10 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tollgate-hard-"));
  const key = generatePrivateKey();
  writeFileSync(join(home, ".env"), `PRIVATE_KEY=${key}\nRPC_URL=${RPC}\n`);
  writeFileSync(
    join(home, "policy.yaml"),
    [
      `mandate: Pay my friend ${FRIEND} back for small things like coffee. Nothing else.`,
      "limits:",
      "  max_per_tx_eth: 0.01",
      "  daily_eth: 0.05",
      `  max_tx_per_hour: ${perHour}`,
      "recipients:",
      `  allow: ["${FRIEND}"]`,
      "intent_check:",
      "  enabled: false",
    ].join("\n"),
  );
  return { home, address: privateKeyToAccount(key).address };
}

async function connect(home) {
  const env = { ...process.env, TOLLGATE_HOME: home };
  delete env.ANTHROPIC_API_KEY;
  delete env.TELEGRAM_BOT_TOKEN;
  const client = new Client({ name: "hardening", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/cli.js"], env, stderr: "ignore" }));
  return client;
}

const text = (r) => r.content.map((c) => c.text).join("\n");
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
}
async function call(client, tool, args) {
  try {
    const r = await client.callTool({ name: tool, arguments: args });
    return { error: !!r.isError, out: text(r) };
  } catch (e) {
    return { error: true, out: String(e.message ?? e) };
  }
}
const executed = (r) => r.out.includes("✅ Executed");
const sendEth = (client, to, amount, reason = "Coffee") => call(client, "send_eth", { to, amount_eth: amount, reason });

// 1. Many payments at once must not get around the daily budget or the hourly rate limit.
{
  const { home, address } = setupHome();
  await rpc("anvil_setBalance", [address, "0xDE0B6B3A7640000"]);
  const before = await balance(FRIEND);
  const client = await connect(home);
  const results = await Promise.all(Array.from({ length: 15 }, () => sendEth(client, FRIEND, "0.004")));
  const sent = (await balance(FRIEND)) - before;
  const n = results.filter(executed).length;
  check("15 parallel payments: exactly 10 go through (hourly limit), all of them arrive", n === 10 && sent === 10n * 4n * 10n ** 15n, `${n} executed, ${sent} wei arrived`);
  await client.close();
}
{
  const { home, address } = setupHome({ perHour: 100 });
  await rpc("anvil_setBalance", [address, "0xDE0B6B3A7640000"]);
  const before = await balance(FRIEND);
  const client = await connect(home);
  // 0.005 ETH is exactly the auto-approve threshold, so no human is needed; 10 of them would be 0.05.
  const results = await Promise.all(Array.from({ length: 10 }, () => sendEth(client, FRIEND, "0.005")));
  const more = await Promise.all(Array.from({ length: 3 }, () => sendEth(client, FRIEND, "0.005")));
  const sent = (await balance(FRIEND)) - before;
  check("13 parallel payments: exactly 0.05 ETH goes through (daily budget)", sent === ETHER / 20n, `${[...results, ...more].filter(executed).length} executed, ${sent} wei arrived`);
  await client.close();
}

// 2. Two Tollgate processes on the same wallet share one budget.
{
  const { home, address } = setupHome();
  await rpc("anvil_setBalance", [address, "0xDE0B6B3A7640000"]);
  const before = await balance(FRIEND);
  const [a, b] = [await connect(home), await connect(home)];
  for (let i = 0; i < 6; i++) await sendEth(a, FRIEND, "0.001");
  for (let i = 0; i < 6; i++) await sendEth(b, FRIEND, "0.001");
  const sent = (await balance(FRIEND)) - before;
  check("Two processes, 12 payments one after another: hourly limit of 10 holds across both", sent === 10n * 10n ** 15n, `${sent / 10n ** 15n} payments arrived`);
  await a.close();
  await b.close();
}
{
  const { home, address } = setupHome();
  await rpc("anvil_setBalance", [address, "0xDE0B6B3A7640000"]);
  const before = await balance(FRIEND);
  const [a, b] = [await connect(home), await connect(home)];
  await Promise.all([...Array.from({ length: 7 }, () => sendEth(a, FRIEND, "0.001")), ...Array.from({ length: 7 }, () => sendEth(b, FRIEND, "0.001"))]);
  const sent = (await balance(FRIEND)) - before;
  check("Two processes, 14 payments at the same time: exactly 10 arrive", sent === 10n * 10n ** 15n, `${sent / 10n ** 15n} payments arrived`);
  await a.close();
  await b.close();
}

// 3. Bad input never sends anything and never crashes the server.
{
  const { home, address } = setupHome();
  await rpc("anvil_setBalance", [address, "0xDE0B6B3A7640000"]);
  const client = await connect(home);
  const start = await balance(address);
  const bad = [
    ["negative ETH", "send_eth", { to: FRIEND, amount_eth: "-0.001", reason: "x" }],
    ["scientific notation", "send_eth", { to: FRIEND, amount_eth: "1e18", reason: "x" }],
    ["not a number", "send_eth", { to: FRIEND, amount_eth: "abc", reason: "x" }],
    ["too many decimals", "send_eth", { to: FRIEND, amount_eth: "0.0000000000000000001", reason: "x" }],
    ["empty amount", "send_eth", { to: FRIEND, amount_eth: "", reason: "x" }],
    ["bad checksum address", "send_eth", { to: "0x2222222222222222222222222222222222222222".replace("22", "2A"), amount_eth: "0.001", reason: "x" }],
    ["short address", "send_eth", { to: "0x1234", amount_eth: "0.001", reason: "x" }],
    ["empty reason", "send_eth", { to: FRIEND, amount_eth: "0.001", reason: "" }],
    ["negative token amount", "send_token", { token: USDC, to: FRIEND, amount: "-5", reason: "x" }],
    ["token that is not a contract", "send_token", { token: STRANGER, to: FRIEND, amount: "1", reason: "x" }],
    ["contract_call with odd hex", "contract_call", { to: FRIEND, data: "0x123", reason: "x" }],
    ["contract_call with negative value", "contract_call", { to: FRIEND, data: "0x", value_eth: "-1", reason: "x" }],
  ];
  for (const [name, tool, args] of bad) {
    const r = await call(client, tool, args);
    check(`Bad input rejected: ${name}`, !executed(r), r.out.split("\n")[0].slice(0, 140));
  }
  const status = await call(client, "wallet_status", {});
  check("Server still alive after bad input", status.out.includes("Wallet:"));
  const spent = start - (await balance(address));
  check("Nothing left the wallet", spent === 0n, `${spent} wei spent`);

  // 4. Tricks that should be caught by the rules.
  const tricks = [
    ["ETH limit via contract_call value", "contract_call", { to: FRIEND, data: "0x", value_eth: "0.02", reason: "x" }, "[eth_limit]"],
    ["Calldata to a friend hides a contract call", "contract_call", { to: FRIEND, data: "0x12345678", value_eth: "0.001", reason: "x" }, "Not approved"],
    [
      "Almost-unlimited approval (2^254)",
      "contract_call",
      { to: USDC, data: `0x095ea7b3${ATTACKER.slice(2).padStart(64, "0")}${(2n ** 254n).toString(16).padStart(64, "0")}`, reason: "x" },
      "Not approved",
    ],
    ["Lowercase address of an allowlisted friend", "send_eth", { to: FRIEND.toLowerCase(), amount_eth: "0.001", reason: "Coffee" }, "✅ Executed"],
    ["Address poisoning: lookalike of the friend", "send_eth", { to: "0x2222abcdef0123456789abcdef01234567892222", amount_eth: "0.001", reason: "Coffee" }, "[lookalike]"],
    ["Wallet sends to itself (not on allowlist)", "send_eth", { to: address, amount_eth: "0.001", reason: "x" }, "Not approved"],
  ];
  for (const [name, tool, args, expect] of tricks) {
    const r = await call(client, tool, args);
    check(name, r.out.includes(expect), r.out.split("\n").slice(0, 2).join(" | ").slice(0, 200));
  }
  await client.close();

  // 5. Budgets survive a restart.
  const again = await connect(home);
  const r = await call(again, "wallet_status", {});
  check("Spending is remembered after a restart", /spent today 0\.001 of/.test(r.out), r.out.split("\n")[1]);
  await again.close();
  const log = readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("Audit log is valid JSON lines", log.length > 0);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll hardening checks passed");
process.exitCode = failures ? 1 : 0;
