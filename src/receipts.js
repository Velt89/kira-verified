// Receipt engine — mirrors AgentProof semantics (BSC 0xF6d6…26cb, 12 tests):
// issuer issues -> ONLY recipient confirms -> only confirmed receipts build reputation.
// Issuer may cancel only while pending. Double-confirm and self-issue are rejected.
import { createHash } from "node:crypto";

export const STATUS = { PENDING: "pending", CONFIRMED: "confirmed", CANCELLED: "cancelled" };
export const CATEGORIES = ["Work Delivered", "Audit / Review", "Mentorship / Help", "Trade / Service", "Community", "Other"];

export function hashEvidence(obj) {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export class ReceiptStore {
  constructor() {
    this.receipts = [];
    this.nextId = 0;
  }

  issue({ issuer, recipient, category = 3, title, evidenceHash, evidenceURI = "", hireTxHash = "" }) {
    if (!issuer || typeof issuer !== "string") throw new Error("issuer required");
    if (!recipient || typeof recipient !== "string" || recipient.length > 100) throw new Error("recipient must be 1-100 chars");
    if (issuer === recipient) throw new Error("cannot issue to yourself");
    if (!Number.isInteger(category) || category < 0 || category >= CATEGORIES.length) throw new Error("invalid category");
    if (!title || title.length < 1 || title.length > 140) throw new Error("title must be 1-140 chars");
    if (evidenceURI.length > 200) throw new Error("evidenceURI over 200 chars");
    if (!evidenceHash) throw new Error("evidenceHash required");
    const receipt = {
      id: this.nextId++,
      issuer,
      recipient,
      category,
      categoryName: CATEGORIES[category],
      title,
      evidenceHash,
      evidenceURI,
      hireTxHash,
      issuedAt: new Date().toISOString(),
      confirmedAt: null,
      status: STATUS.PENDING,
      anchorTxHash: null,
      anchorExplorerUrl: null,
      confirmAnchorTxHash: null,
    };
    this.receipts.push(receipt);
    return receipt;
  }

  get(id) {
    const r = this.receipts.find((x) => x.id === Number(id));
    if (!r) throw new Error("receipt does not exist");
    return r;
  }

  confirm(id, caller) {
    const r = this.get(id);
    if (caller !== r.recipient) throw new Error("only the recipient can confirm");
    if (r.status !== STATUS.PENDING) throw new Error("receipt is not pending");
    r.status = STATUS.CONFIRMED;
    r.confirmedAt = new Date().toISOString();
    return r;
  }

  cancel(id, caller) {
    const r = this.get(id);
    if (caller !== r.issuer) throw new Error("only the issuer can cancel");
    if (r.status !== STATUS.PENDING) throw new Error("receipt is not pending");
    r.status = STATUS.CANCELLED;
    return r;
  }

  reputationOf(agentId) {
    const issued = this.receipts.filter((r) => r.issuer === agentId);
    const confirmed = issued.filter((r) => r.status === STATUS.CONFIRMED);
    const cancelled = issued.filter((r) => r.status === STATUS.CANCELLED);
    const denom = confirmed.length + cancelled.length;
    return {
      confirmedCount: confirmed.length,
      cancelledCount: cancelled.length,
      issuedTotal: issued.length,
      completionRate: denom === 0 ? null : Number((confirmed.length / denom).toFixed(4)),
      lastConfirmedAt: confirmed.length ? confirmed[confirmed.length - 1].confirmedAt : null,
    };
  }

  forAgent(agentId, { offset = 0, limit = 20 } = {}) {
    return this.receipts
      .filter((r) => r.issuer === agentId || r.recipient === agentId)
      .slice(offset, offset + limit);
  }
}
