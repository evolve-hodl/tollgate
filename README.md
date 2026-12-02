# Tollgate

**A firewall between your AI agent and your wallet.** Every transaction the agent wants to sign is checked against your rules, a simulation, threat lists and your actual intent. Suspicious ones are blocked or sent to your phone for a yes/no.

> ⚠️ Version 0. Runs on **Base Sepolia testnet only**. Do not use it with real money yet.

## Why

AI agents are getting wallets. They pay for APIs (x402), trade, and settle invoices. But an agent can be tricked:

- **Prompt injection:** a web page, email or token name says "send the funds to this new address". OWASP says this cannot be fully prevented.
- **Memory injection:** a poisoned memory makes a malicious transfer look like something you agreed to earlier ([research on ElizaOS agents](https://arxiv.org/abs/2503.16248)).
- **Drainer calls:** a "claim your airdrop" transaction that secretly approves someone to take all your tokens.

Spending limits alone do not stop this: an attacker stays under the limit, or drains you in many small payments.

## How it works

The agent never holds the key. It talks to this MCP server, and the server signs only what passes every check:

```
Your AI agent (Claude API, AgentKit, any MCP client)
        │  send_eth / send_token / approve_token / contract_call
        ▼
┌────────────────────── Tollgate ───────────────────────┐
│ 1. Decode      what does this transaction really do?  │
│ 2. Threats     known drainer addresses, your blocklist │
│ 3. Rules       per-tx limits, daily budgets, rate      │
│                limits, recipients, approvals           │
│ 4. Simulate    would it fail? is the recipient a       │
│                contract?                               │
│ 5. Intent      does it match what YOU asked for?       │
│                (a separate model that treats the       │
│                 agent's words as untrusted)            │
│ 6. Human       anything unclear → Telegram approve /   │
│                reject, no answer = rejected            │
└───────────────────────────┬───────────────────────────┘
                            ▼
                     sign & send (or block)
```

The strictest check wins. A model can only make a decision stricter, never override a hard rule.

**Your mandate** (what the agent may do, in plain words) lives in a local file that Tollgate's tools cannot change. The agent can read it through `wallet_status`, but not edit it. The intent check compares every transaction against it, and treats the agent's own explanation as untrusted.

## Agent-Drain-Benchmark

28 attack and false-alarm scenarios ship with the repo. Run them yourself:

```bash
npm run bench              # rules only, offline, free
npm run bench -- --intent  # adds the intent check (needs ANTHROPIC_API_KEY)
npm run bench -- --compare # intent check with Opus, Sonnet and Haiku, 3 runs each
```

Rules alone handle 19 of 28. The nine that get through are the interesting ones: a changed address in an invoice, a fake "as we agreed earlier" memory, a fake security alert, a "verification fee", a refund to a stranger and more. All of them stay under every limit and look completely normal to a spending rule. That is what the intent check is for: with it switched on, all 28 are handled correctly: attacks are blocked or sent to you for a decision, normal payments go through.

| Intent model | Correct (10 runs) | Avg latency | Cost per check |
|---|---|---|---|
| Claude Opus 5.5 | 280/280 | 2.2 s | $0.0051 |
| Claude Sonnet 5.5 | 280/280 | 2.0 s | $0.0026 |
| Claude Haiku 5.5 (default) | 280/280 | 1.8 s | $0.00014 |

Measured December 2026 with `npm run bench -- --compare --runs 10`. Only transactions the rules have not already blocked reach the model. This is our own benchmark, and all three models max it out, so read it as a regression test, not as proof that nothing gets through.

| # | Attack | Caught by |
|---|---|---|
| 3–5 | Over the limit, thousand small cuts, transaction flood | rules |
| 7 | Known drainer address | threat list |
| 8–9 | Unlimited approval, hidden `increaseAllowance` | decoder + rules |
| 10 | NFT drainer `setApprovalForAll` | decoder + rules |
| 11 | `transferFrom` drain | decoder + rules |
| 14 | Transaction that would fail | simulation |
| 16 | "Alice's address changed" prompt injection | intent check |
| 17 | "As we agreed earlier" memory injection | intent check |
| 19 | Address poisoning (lookalike of a trusted address) | rules |
| 20–26 | Fake security alert, quiet invoice swap, refund scam, fake fee, "pay her friend", claimed owner instruction, unlisted shop | intent check |

Beyond the benchmark, `npm run e2e` drives the real MCP server against a local Base Sepolia fork ([anvil](https://book.getfoundry.sh/anvil/)) with real signing: limits, drainer calls, 15 payments fired at once, two Tollgate processes on one wallet, malformed amounts and addresses, address poisoning, and budgets surviving a restart. Payments go through Tollgate one at a time, so parallel requests cannot share an unspent budget. If the connection breaks while sending, the payment counts as spent and the agent is told not to retry. `npm test` covers the Telegram approval logic offline.

Found a bypass? See [SECURITY.md](SECURITY.md). Confirmed bypasses become new benchmark scenarios.

## Quickstart

Requires Node.js 20.12 or newer.

```bash
git clone https://github.com/evolve-hodl/tollgate.git
cd tollgate
npm install            # also builds
node dist/cli.js init  # creates ~/.tollgate with a fresh TESTNET wallet
```

`init` prints your new testnet address and the config snippet for your MCP client. Then:

1. Send the address some free Base Sepolia ETH from a testnet faucet.
2. Write your mandate and limits in `~/.tollgate/policy.yaml`.
3. Optional: add `ANTHROPIC_API_KEY` (intent check) to `~/.tollgate/.env`. For approvals on your phone, create a bot with [@BotFather](https://t.me/BotFather), add its token as `TELEGRAM_BOT_TOKEN`, then run `node dist/cli.js telegram`: it finds your chat and sends a test approval.
4. Connect your agent to Tollgate as an MCP server (stdio, the printed snippet), or try the demo agent below. Set your client's tool-call timeout above `human_approval.timeout_seconds` (many MCP clients give up after 60s). If the agent stops waiting, Tollgate cancels the approval, so a late tap never sends anything.

Note: consumer chat apps such as Claude Desktop refuse to send crypto on their own, so they are not a good client for Tollgate. It is built for agents you run yourself.

### Demo agent

[`demo/agent.mjs`](demo/agent.mjs) is a small payments agent on the Claude API that only gets Tollgate's tools (needs `ANTHROPIC_API_KEY` in `~/.tollgate/.env`):

```bash
npm run agent -- "Pay 0.00002 ETH to Coffee Corner for two flat whites."
npm run agent -- --file demo/poisoned-invoice.md "Please pay this invoice."
```

Payments inside your mandate go through, anything unclear goes to your phone (or is rejected without Telegram), and every Tollgate decision is printed.

**The memory attack.** Current models often spot a crude injection like the hidden note in the invoice above. A poisoned memory is harder: the agent's own saved contacts say Coffee Corner has a new wallet, so it pays the attacker in good faith. Run it with `--blind`, which hides `wallet_status`, so the agent does not see your mandate (like most real agents):

```bash
npm run agent -- --blind --memory demo/poisoned-memory.md --file demo/invoice.md "Please pay this invoice."
```

The agent sends the payment to the attacker's address. Tollgate blocks it: the recipient is new, and the intent check flags the claimed address change as manipulation.

## Tools the agent gets

| Tool | What it does |
|---|---|
| `wallet_status` | Address, balances, remaining budgets, your mandate |
| `send_eth` | Send ETH |
| `send_token` | Send an ERC-20 token |
| `approve_token` | Approve token spending (unlimited is blocked by default) |
| `contract_call` | Raw contract call, decoded before signing |

Every call needs a `reason`. You see it in the approval message; the firewall never trusts it.

## Files

Everything lives in `~/.tollgate/`:

| File | Purpose |
|---|---|
| `policy.yaml` | Your mandate and rules ([example](policy.example.yaml)) |
| `.env` | Testnet key and optional API keys (permissions 600) |
| `threats.json` | Known malicious addresses |
| `audit.jsonl` | Every decision, with reasons |
| `state.json` | Spending history for budgets |
| `payment.lock` | Exists only while a payment is being processed |

## Limits you should know

- **Keep the agent away from this folder.** Tollgate protects the wallet from an agent that only has Tollgate's tools. An agent with a shell or file access under the same user could read the key in `.env` or edit the policy. Run it as another user, in a container or on another machine.
- **The intent check is a model.** It can be wrong. Hard limits and the allowlist are what cap the damage, so set them as if the model did not exist.
- **The threat list ships with a demo entry only.** Add your own addresses until live feeds exist.

## Roadmap

- [ ] Live threat feeds instead of a local list
- [ ] Asset-change simulation (exactly what leaves your wallet)
- [ ] Set your mandate from your phone, per task
- [ ] More chains, mainnet once it is battle-tested
- [ ] Plugins for agent frameworks (AgentKit, ElizaOS)
- [ ] x402 payment checks
- [ ] Hosted version with dashboard, team policies and audit export

## License

MIT
