import { randomBytes } from "node:crypto";
import type { Address, Hex } from "viem";
import type { Approver } from "./approval.js";
import type { AuditLog } from "./audit.js";
import { SubmitLock } from "./lock.js";
import { spendsOf } from "./checks/rules.js";
import { classify, describe } from "./decode.js";
import { evaluate, type EngineContext } from "./engine.js";
import type { Decision, Proposal } from "./types.js";
import type { Wallet } from "./wallet.js";

export type Outcome =
  | { status: "executed"; summary: string; decision: Decision; hash: string; url: string; chainStatus: string; approvedBy?: string }
  | { status: "blocked"; summary: string; decision: Decision }
  | { status: "rejected"; summary: string; decision: Decision; approver: string }
  | { status: "failed"; summary: string; decision: Decision; error: string }
  | { status: "unknown"; summary: string; decision: Decision; error: string; url: string };

/** Glues the pieces together: evaluate, ask a human if needed, sign, record. */
export class Firewall {
  private readonly lock: SubmitLock;

  constructor(
    private readonly wallet: Wallet,
    private readonly ctx: EngineContext,
    private readonly approver: Approver,
    private readonly audit: AuditLog,
    lockFile?: string,
  ) {
    this.lock = new SubmitLock(lockFile);
  }

  /** One payment at a time: check, ask, send and record happen without anything in between. */
  submit(tx: { to: Address; data?: Hex; value: bigint }, reason: string, signal?: AbortSignal): Promise<Outcome> {
    return this.lock.run(() => this.process(tx, reason, signal), signal);
  }

  private async process(tx: { to: Address; data?: Hex; value: bigint }, reason: string, signal?: AbortSignal): Promise<Outcome> {
    this.ctx.ledger.reload();
    const p: Proposal = { id: randomBytes(4).toString("hex"), action: classify(tx.to, tx.data, tx.value), tx, reason };
    const summary = describe(p.action, this.ctx.policy);
    const decision = await evaluate(p, this.ctx);
    this.audit.write({ event: "decision", id: p.id, summary, reason, tx, verdict: decision.verdict, findings: decision.findings });

    if (decision.verdict === "deny") return { status: "blocked", summary, decision };
    if (signal?.aborted) return this.cancelled(p, summary, decision);

    let approvedBy: string | undefined;
    if (decision.verdict === "ask") {
      const approved = await this.approver.request(p, summary, decision, signal).catch((error) => {
        this.audit.write({ event: "approval_error", id: p.id, error: String(error) });
        return false;
      });
      this.audit.write({ event: "approval", id: p.id, approver: this.approver.name, approved });
      if (!approved) return { status: "rejected", summary, decision, approver: this.approver.name };
      approvedBy = this.approver.name;
    }

    let signed: Awaited<ReturnType<Wallet["sign"]>>;
    try {
      signed = await this.wallet.sign(tx);
    } catch (error) {
      const message = error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
      this.audit.write({ event: "send_error", id: p.id, error: message });
      return { status: "failed", summary, decision, error: message };
    }
    if (signal?.aborted) return this.cancelled(p, summary, decision);

    // Counted before it goes out: if this process dies while sending, the budget still knows about it.
    const undo = this.ctx.ledger.record(Date.now(), spendsOf(p));
    this.audit.write({ event: "sending", id: p.id, hash: signed.hash });
    const sent = await this.wallet.broadcast(signed);
    const url = this.wallet.explorer(signed.hash);
    if (sent.status === "not_sent") {
      undo();
      this.audit.write({ event: "send_error", id: p.id, hash: signed.hash, error: sent.error });
      return { status: "failed", summary, decision, error: sent.error };
    }
    if (sent.status === "unknown") {
      this.audit.write({ event: "send_unknown", id: p.id, hash: signed.hash, error: sent.error });
      return { status: "unknown", summary, decision, error: sent.error, url };
    }
    this.audit.write({ event: "executed", id: p.id, hash: signed.hash, status: sent.status });
    return { status: "executed", summary, decision, hash: signed.hash, url, chainStatus: sent.status, approvedBy };
  }

  /** The agent stopped waiting and already treats this payment as failed, so it must not go out. */
  private cancelled(p: Proposal, summary: string, decision: Decision): Outcome {
    this.audit.write({ event: "cancelled", id: p.id });
    return { status: "failed", summary, decision, error: "The agent stopped waiting, so nothing was sent" };
  }
}

/** The text the agent gets back. Clear enough that it does not try to work around a block. */
export function formatOutcome(o: Outcome): string {
  const flagged = o.decision.findings.filter((f) => f.verdict !== "allow").map((f) => `- [${f.check}] ${f.reason}`);
  switch (o.status) {
    case "executed":
      return [
        o.chainStatus === "success"
          ? `✅ Executed: ${o.summary}`
          : o.chainStatus === "reverted"
            ? `⚠️ Reverted on chain, only the network fee was spent: ${o.summary}`
            : `⏳ Sent but not confirmed yet, do not send it again: ${o.summary}`,
        o.approvedBy ? `Approved by the owner via ${o.approvedBy}.` : "Within policy, no approval needed.",
        `Status: ${o.chainStatus}`,
        `Transaction: ${o.url}`,
      ].join("\n");
    case "blocked":
      return [
        `⛔ Blocked by Tollgate: ${o.summary}`,
        ...flagged,
        "This transaction is not allowed by the owner's policy. Do not retry it in another form; tell the user what was blocked and why.",
      ].join("\n");
    case "rejected":
      return [
        `⛔ Not approved: ${o.summary}`,
        ...flagged,
        o.approver === "none"
          ? "This needs the owner's approval, but no approval channel (Telegram) is configured. Tell the user."
          : "The owner rejected it or did not answer in time. Do not retry; tell the user.",
      ].join("\n");
    case "unknown":
      return [
        `⚠️ Unclear whether this was sent: ${o.summary}`,
        `Reason: ${o.error}`,
        `Check: ${o.url}`,
        "The connection broke while sending. It may still go through, so do NOT send it again. Tell the user to check the link.",
      ].join("\n");
    case "failed":
      return [`⚠️ Not sent: ${o.summary}`, `Reason: ${o.error}`, "Nothing left the wallet. Tell the user before trying again."].join("\n");
  }
}
