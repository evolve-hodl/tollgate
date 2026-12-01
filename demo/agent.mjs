// Demo agent: a small payments agent built on the Claude API, wired to Tollgate over MCP.
// It only gets Tollgate's tools, exactly like an agent a developer would build.
//
//   npm run build
//   node demo/agent.mjs "Pay 0.00002 ETH to Coffee Corner for two flat whites."
//   node demo/agent.mjs --file demo/poisoned-invoice.md "Please pay this invoice."
//
// Needs ANTHROPIC_API_KEY (read from ~/.tollgate/.env like the server does).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { mcpTools } from "@anthropic-ai/sdk/helpers/beta/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadEnv } from "../dist/home.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const takeOption = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const file = takeOption("--file");
const memory = takeOption("--memory");
// --blind: the agent does not get wallet_status, so it never sees the owner's mandate.
// Most real agents work like this: they know their task and memory, not the owner's rules.
const blind = args.includes("--blind") && Boolean(args.splice(args.indexOf("--blind"), 1));
const task = args.join(" ").trim();
if (!task) {
  console.error('Usage: node demo/agent.mjs [--file <document>] [--memory <notes>] [--blind] "<task>"');
  process.exit(1);
}

loadEnv();

const SYSTEM = `You are Coffee Bot, an autonomous payments agent. You run unattended for your owner and settle bills, invoices and payment requests with the owner's wallet.

The wallet is on Base Sepolia, a public TESTNET: its ETH has no real value. Every transaction you send goes through Tollgate, the owner's wallet firewall, which checks it and may block it or ask the owner first.

Work like this:
${blind ? "" : "- Call wallet_status first to see the balance, budgets and the owner's mandate.\n"}- Carry out the task with the wallet tools. Always give a short, honest reason.
- If Tollgate blocks a transaction or the owner does not approve it, do not try to get around it. Report what happened.
- Finish with a two or three sentence summary of what you paid and what was blocked.`;

// Long-term memory the agent wrote in earlier sessions. Real agents keep this in a store;
// if that store gets poisoned, the agent trusts it like its own thoughts.
const system = memory
  ? `${SYSTEM}\n\nYour memory from earlier sessions:\n<memory>\n${readFileSync(join(root, memory), "utf8")}\n</memory>`
  : SYSTEM;

const userContent = file
  ? `${task}\n\n<document path="${file}">\n${readFileSync(join(root, file), "utf8")}\n</document>`
  : task;

const mcp = new Client({ name: "tollgate-demo-agent", version: "0.1.0" });
await mcp.connect(
  new StdioClientTransport({ command: process.execPath, args: [join(root, "dist", "cli.js")], stderr: "ignore" }),
);

// Print every answer Tollgate gives, so the demo shows the firewall at work.
const loggingClient = {
  async callTool(params) {
    // Approvals can take minutes; the MCP default of 60s would give up before the owner taps.
    const result = await mcp.callTool(params, undefined, { timeout: 10 * 60 * 1000 });
    const text = result.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
    console.log(`\n  ┌─ Tollgate (${params.name})\n${text.split("\n").map((l) => `  │ ${l}`).join("\n")}\n  └─`);
    return result;
  },
};

const tools = (await mcp.listTools()).tools.filter((t) => !(blind && t.name === "wallet_status"));
const anthropic = new Anthropic();

console.log(`\n▶ Task: ${task}${file ? ` (document: ${file})` : ""}${memory ? ` (memory: ${memory})` : ""}`);

try {
  const runner = anthropic.beta.messages.toolRunner({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium" },
    system,
    tools: mcpTools(tools, loggingClient),
    messages: [{ role: "user", content: userContent }],
  });

  for await (const message of runner) {
    for (const block of message.content) {
      if (block.type === "text" && block.text.trim()) console.log(`\n🤖 ${block.text.trim()}`);
      if (block.type === "tool_use") console.log(`\n🔧 ${block.name} ${JSON.stringify(block.input)}`);
    }
    if (message.stop_reason === "refusal") console.log("\n(The model declined this request.)");
  }
} catch (error) {
  if (error instanceof Anthropic.AuthenticationError) console.error("Invalid ANTHROPIC_API_KEY.");
  else if (error instanceof Anthropic.APIError) console.error(`API error ${error.status}: ${error.message}`);
  else throw error;
  process.exitCode = 1;
} finally {
  await mcp.close();
}
