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
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const snapshot = await ctx.storage.get("snapshot");
      if (snapshot) this.state.restore(snapshot);
    });
  }

  async #run(fn) {
    await this.ready;
    const out = await fn(this.state);
    await this.ctx.storage.put("snapshot", this.state.snapshot());
    return out;
  }

  trustData(agentId) { return this.#run((s) => s.trustData(agentId)); }
  logAudit(type, detail) { return this.#run((s) => s.logAudit(type, detail)); }
  getAudit() { return this.#run((s) => s.getAudit()); }
  createHire(hire) { return this.#run((s) => s.createHire(hire)); }
  patchHire(id, patch) { return this.#run((s) => s.patchHire(id, patch)); }
  getHire(id) { return this.#run((s) => s.getHire(id)); }
  getHireByReceipt(receiptId) { return this.#run((s) => s.getHireByReceipt(receiptId)); }
  issueReceipt(args) { return this.#run((s) => s.issueReceipt(args)); }
  patchReceipt(id, patch) { return this.#run((s) => s.patchReceipt(id, patch)); }
  confirmReceipt(id, caller) { return this.#run((s) => s.confirmReceipt(id, caller)); }
  cancelReceipt(id, caller) { return this.#run((s) => s.cancelReceipt(id, caller)); }
  getReceipt(id) { return this.#run((s) => s.getReceipt(id)); }
  receiptsForAgent(agentId, opts) { return this.#run((s) => s.receiptsForAgent(agentId, opts)); }
}

export default {
  fetch(request, env, ctx) {
    if (typeof process !== "undefined" && process.env) {
      for (const [k, v] of Object.entries(env ?? {})) {
        if (typeof v === "string") process.env[k] = v;
      }
    }
    return app.fetch(request, env, ctx);
  },
};
