// Cloudflare Workers entry: the same Hono app as src/server.js, with
// receipts/hires/audit state served by a Durable Object so the demo's
// reputation record survives isolate restarts. Secrets arrive as Worker
// secrets (env bindings); they are copied into process.env for the chain
// layer, which reads env by name.
import { DurableObject } from "cloudflare:workers";
import { app } from "./server.js";
import { AppState } from "./state.js";

export class KiraState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = new AppState();
    this.queue = Promise.resolve();
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const snapshot = await ctx.storage.get("snapshot");
      if (snapshot) this.state.restore(snapshot);
      // Persist any restore-time reconciliation (stuck-hire cleanup).
      await ctx.storage.put("snapshot", this.state.snapshot());
    });
  }

  // Serialize every operation through one queue so concurrent calls can
  // never interleave a mutation with another call's snapshot write (lost
  // updates). Reads skip the storage write entirely.
  #run(fn, persist = true) {
    const run = this.queue.then(async () => {
      await this.ready;
      const out = await fn(this.state);
      if (persist) await this.ctx.storage.put("snapshot", this.state.snapshot());
      return out;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  trustData(agentId) { return this.#run((s) => s.trustData(agentId), false); }
  logAudit(type, detail) { return this.#run((s) => s.logAudit(type, detail)); }
  getAudit() { return this.#run((s) => s.getAudit(), false); }
  createHire(hire) { return this.#run((s) => s.createHire(hire)); }
  patchHire(id, patch) { return this.#run((s) => s.patchHire(id, patch)); }
  getHire(id) { return this.#run((s) => s.getHire(id), false); }
  getHireByReceipt(receiptId) { return this.#run((s) => s.getHireByReceipt(receiptId), false); }
  issueReceipt(args) { return this.#run((s) => s.issueReceipt(args)); }
  patchReceipt(id, patch) { return this.#run((s) => s.patchReceipt(id, patch)); }
  confirmReceipt(id, caller) { return this.#run((s) => s.confirmReceipt(id, caller)); }
  cancelReceipt(id, caller) { return this.#run((s) => s.cancelReceipt(id, caller)); }
  getReceipt(id) { return this.#run((s) => s.getReceipt(id), false); }
  receiptsForAgent(agentId, opts) { return this.#run((s) => s.receiptsForAgent(agentId, opts), false); }
  checkDemoPayment(ip) { return this.#run((s) => s.checkDemoPayment(ip)); }
}

export default {
  fetch(request, env, ctx) {
    // Fail closed: the deployed Worker must never silently fall back to
    // demo mode (fake badge + demo payments) on an env misconfiguration.
    if (env?.CHAIN_MODE !== "testnet" || !env?.KIRA_STATE) {
      return new Response(JSON.stringify({ error: "worker misconfigured: CHAIN_MODE=testnet and KIRA_STATE binding required" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (typeof process !== "undefined" && process.env) {
      for (const [k, v] of Object.entries(env ?? {})) {
        if (typeof v === "string") process.env[k] = v;
      }
    }
    return app.fetch(request, env, ctx);
  },
};
