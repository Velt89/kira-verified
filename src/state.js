// App state facade: receipts + hires + audit trail behind one async API.
// Locally (Bun/Node/Vercel) the server uses the in-memory singleton below.
// On Cloudflare Workers the same methods are served by the KiraState
// Durable Object (src/worker.js), which persists a snapshot to DO storage
// after every mutation — receipts and reputation survive isolate restarts.
// On-chain settlement + RegisterData anchors remain the durable record;
// this state is the demo's working view of them.
import { ReceiptStore } from "./receipts.js";

const clone = (v) => (v == null ? v : structuredClone(v));

export class AppState {
  constructor(snapshot) {
    this.store = new ReceiptStore();
    this.hires = [];
    this.audit = [];
    this.nextHireId = 0;
    if (snapshot) this.restore(snapshot);
  }

  snapshot() {
    return {
      receipts: this.store.receipts,
      nextReceiptId: this.store.nextId,
      hires: this.hires,
      audit: this.audit,
      nextHireId: this.nextHireId,
    };
  }

  restore(s) {
    this.store.receipts = s.receipts ?? [];
    this.store.nextId = s.nextReceiptId ?? this.store.receipts.length;
    this.hires = s.hires ?? [];
    this.audit = s.audit ?? [];
    this.nextHireId = s.nextHireId ?? this.hires.length;
  }

  async trustData(agentId) {
    const issued = this.store
      .forAgent(agentId, { offset: 0, limit: 1000 })
      .filter((r) => r.issuer === agentId);
    return {
      reputation: this.store.reputationOf(agentId),
      lastReceipt: issued.length ? clone(issued[issued.length - 1]) : null,
    };
  }

  async logAudit(type, detail) {
    this.audit.push({ at: new Date().toISOString(), type, ...detail });
  }

  async getAudit() {
    return clone(this.audit);
  }

  async createHire(hire) {
    const h = { id: this.nextHireId++, ...hire };
    this.hires.push(h);
    return clone(h);
  }

  async patchHire(id, patch) {
    const h = this.hires.find((x) => x.id === Number(id));
    if (!h) return null;
    Object.assign(h, patch);
    return clone(h);
  }

  async getHire(id) {
    const h = this.hires.find((x) => x.id === Number(id));
    return h ? clone(h) : null;
  }

  async getHireByReceipt(receiptId) {
    const h = this.hires.find((x) => x.receiptId === Number(receiptId));
    return h ? clone(h) : null;
  }

  async issueReceipt(args) {
    return clone(this.store.issue(args));
  }

  async patchReceipt(id, patch) {
    const r = this.store.get(id);
    Object.assign(r, patch);
    return clone(r);
  }

  async confirmReceipt(id, caller) {
    return clone(this.store.confirm(id, caller));
  }

  async cancelReceipt(id, caller) {
    return clone(this.store.cancel(id, caller));
  }

  async getReceipt(id) {
    try {
      return clone(this.store.get(id));
    } catch {
      return null;
    }
  }

  async receiptsForAgent(agentId, opts) {
    return clone(this.store.forAgent(agentId, opts));
  }
}

export const localState = new AppState();
