// App state facade: receipts + hires + audit trail behind one async API.
// Locally (Bun/Node/Vercel) the server uses the in-memory singleton below.
// On Cloudflare Workers the same methods are served by the KiraState
// Durable Object (src/worker.js), which persists a snapshot to DO storage
// after every mutation — receipts and reputation survive isolate restarts.
// On-chain settlement + RegisterData anchors remain the durable record;
// this state is the demo's working view of them.
import { ReceiptStore } from "./receipts.js";
import { explorerTxUrl, normalizeExplorerUrl } from "./concordium.js";

const clone = (v) => (v == null ? v : structuredClone(v));

// Explorer-link migration: snapshots persisted before the Dec 4 drawer-link
// fix carry path-style CCDScan URLs (HTTP 404). Recompute every stored
// explorer URL from its tx hash where one is recorded, and rewrite any
// remaining legacy path-style URL. Idempotent; runs on restore (the Worker
// re-persists the snapshot right after restore) and on every read-out.
function normalizeReceipt(r) {
  if (!r || typeof r !== "object") return r;
  if (r.anchorTxHash) r.anchorExplorerUrl = explorerTxUrl(r.anchorTxHash);
  else if (r.anchorExplorerUrl) r.anchorExplorerUrl = normalizeExplorerUrl(r.anchorExplorerUrl);
  return r;
}
function normalizeHire(h) {
  if (!h || typeof h !== "object") return h;
  if (h.payment?.txHash) h.payment.explorerUrl = explorerTxUrl(h.payment.txHash);
  else if (h.payment?.explorerUrl) h.payment.explorerUrl = normalizeExplorerUrl(h.payment.explorerUrl);
  return h;
}
function normalizeAuditEvent(e) {
  if (!e || typeof e !== "object") return e;
  if (e.anchorTxHash) e.explorerUrl = explorerTxUrl(e.anchorTxHash);
  else if (e.txHash) e.explorerUrl = explorerTxUrl(e.txHash);
  else if (e.explorerUrl) e.explorerUrl = normalizeExplorerUrl(e.explorerUrl);
  return e;
}

export class AppState {
  constructor(snapshot) {
    this.store = new ReceiptStore();
    this.hires = [];
    this.audit = [];
    this.nextHireId = 0;
    this.demoPaymentLog = [];
    if (snapshot) this.restore(snapshot);
  }

  snapshot() {
    return {
      receipts: this.store.receipts,
      nextReceiptId: this.store.nextId,
      hires: this.hires,
      audit: this.audit,
      nextHireId: this.nextHireId,
      demoPaymentLog: this.demoPaymentLog,
    };
  }

  restore(s) {
    this.store.receipts = s.receipts ?? [];
    this.store.nextId = s.nextReceiptId ?? this.store.receipts.length;
    this.hires = s.hires ?? [];
    this.audit = s.audit ?? [];
    this.nextHireId = s.nextHireId ?? this.hires.length;
    this.demoPaymentLog = s.demoPaymentLog ?? [];
    // Migrate legacy path-style explorer URLs in the persisted snapshot.
    this.store.receipts.forEach(normalizeReceipt);
    this.hires.forEach(normalizeHire);
    this.audit.forEach(normalizeAuditEvent);
    this.reconcileStuckHires();
  }

  // Honest reconciliation for hires interrupted mid-flight (e.g. the Dec 4
  // signal-source outage left two settled hires "running" forever). A hire
  // still paid/running 15+ minutes after creation with no receipt linked is
  // marked failed — payment settled on-chain, no receipt was issued, and the
  // audit trail says so. If a receipt exists for the hire's payment tx, the
  // hire is linked to it instead. Idempotent: terminal states never move.
  reconcileStuckHires(now = Date.now()) {
    for (const h of this.hires) {
      if (h.status !== "paid" && h.status !== "running") continue;
      const ageMs = now - new Date(h.createdAt ?? 0).getTime();
      if (!(ageMs > 15 * 60 * 1000)) continue;
      const receipt = this.store.receipts.find((r) => h.payment?.txHash && r.hireTxHash === h.payment.txHash);
      if (receipt) {
        h.receiptId = receipt.id;
        h.status = receipt.anchorTxHash ? "receipt-issued" : "failed";
        if (!receipt.anchorTxHash) {
          h.failure = { stage: "anchor", error: "receipt issued but anchor never landed; reconciled", reconciledAt: new Date(now).toISOString() };
        }
        this.audit.push({ at: new Date(now).toISOString(), type: "hire-reconciled", hireId: h.id, receiptId: receipt.id, status: h.status });
      } else {
        h.status = "failed";
        h.failure = {
          stage: "work",
          error: "interrupted before receipt issuance (signal sources unavailable); payment settled on-chain, no receipt issued",
          reconciledAt: new Date(now).toISOString(),
        };
        this.audit.push({ at: new Date(now).toISOString(), type: "hire-failed", hireId: h.id, stage: "work", reconciled: true, txHash: h.payment?.txHash ?? null });
      }
    }
  }

  // Rate limit for the server-signed demo payment (testnet demo wallet):
  // max 3 per IP per rolling hour, max 6 globally per rolling hour.
  async checkDemoPayment(ip) {
    const now = Date.now();
    this.demoPaymentLog = this.demoPaymentLog.filter((e) => now - e.at < 3600_000);
    const perIp = this.demoPaymentLog.filter((e) => e.ip === ip).length;
    if (perIp >= 3 || this.demoPaymentLog.length >= 6) {
      return { ok: false, error: "demo payment rate limit reached — try again within the hour (testnet demo wallet protection)" };
    }
    this.demoPaymentLog.push({ ip, at: now });
    return { ok: true };
  }

  async trustData(agentId) {
    const issued = this.store.receipts.filter((r) => r.issuer === agentId);
    return {
      reputation: this.store.reputationOf(agentId),
      lastReceipt: issued.length ? normalizeReceipt(clone(issued[issued.length - 1])) : null,
    };
  }

  async logAudit(type, detail) {
    this.audit.push(normalizeAuditEvent({ at: new Date().toISOString(), type, ...detail }));
  }

  async getAudit() {
    return clone(this.audit).map(normalizeAuditEvent);
  }

  async createHire(hire) {
    const h = normalizeHire({ id: this.nextHireId++, ...hire });
    this.hires.push(h);
    return clone(h);
  }

  async patchHire(id, patch) {
    const h = this.hires.find((x) => x.id === Number(id));
    if (!h) return null;
    Object.assign(h, patch);
    return normalizeHire(clone(h));
  }

  async getHire(id) {
    const h = this.hires.find((x) => x.id === Number(id));
    return h ? normalizeHire(clone(h)) : null;
  }

  async getHireByReceipt(receiptId) {
    const h = this.hires.find((x) => x.receiptId === Number(receiptId));
    return h ? normalizeHire(clone(h)) : null;
  }

  async issueReceipt(args) {
    return normalizeReceipt(clone(this.store.issue(args)));
  }

  async patchReceipt(id, patch) {
    const r = this.store.get(id);
    Object.assign(r, patch);
    normalizeReceipt(r);
    return clone(r);
  }

  async confirmReceipt(id, caller) {
    return normalizeReceipt(clone(this.store.confirm(id, caller)));
  }

  async cancelReceipt(id, caller) {
    return normalizeReceipt(clone(this.store.cancel(id, caller)));
  }

  async getReceipt(id) {
    try {
      return normalizeReceipt(clone(this.store.get(id)));
    } catch {
      return null;
    }
  }

  async receiptsForAgent(agentId, opts) {
    return clone(this.store.forAgent(agentId, opts)).map(normalizeReceipt);
  }
}

export const localState = new AppState();
