import { Hono } from "hono";
import { getAgents, getAgent, verifyBadge } from "./registry.js";
import { buildDemoPayment, paymentRequirements, settlePayment } from "./x402.js";
import { runSignalHunt } from "./quest.js";
import { anchorHash, chainMode, explorerAccountUrl, explorerTxUrl } from "./concordium.js";
import { localState } from "./state.js";
import { indexHtml, appJs } from "./web-assets.js";

const CLIENT_ID_RE = /^[A-Za-z0-9._:\-]{1,100}$/;
const MAX_BODY_BYTES = 32768;

// Parse a JSON body strictly: empty body -> {}, malformed JSON -> 400
// (never silently default a paid request).
async function parseJsonBody(c) {
  const text = await c.req.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be a JSON object");
    }
    return parsed;
  } catch {
    return null;
  }
}

function validateHireBody(body) {
  if (body.agentId != null && typeof body.agentId !== "string") return "agentId must be a string";
  if (body.clientId != null && (typeof body.clientId !== "string" || !CLIENT_ID_RE.test(body.clientId))) {
    return "clientId must be 1-100 chars of [A-Za-z0-9._:-]";
  }
  if (body.quest != null && body.quest !== "signal-hunt") {
    return `unsupported quest: ${String(body.quest).slice(0, 40)} (only signal-hunt is offered)`;
  }
  return null;
}

// State backend: the KiraState Durable Object on Cloudflare Workers
// (binding KIRA_STATE), the in-memory singleton everywhere else. Both
// expose the same async API (src/state.js).
function state(c) {
  const ns = c.env?.KIRA_STATE;
  return ns ? ns.get(ns.idFromName("kira-verified")) : localState;
}

// Read-time reconciliation sweep: hires still paid/running 15+ minutes
// after creation with no receipt linked are marked failed (payment settled
// on-chain, no receipt issued). Runs at most once a minute per isolate and
// mirrors AppState.reconcileStuckHires, so stuck state is corrected whenever
// it is observed — not only when the state backend restarts.
let lastSweepAt = 0;
async function sweepStuckHires(st) {
  if (Date.now() - lastSweepAt < 60000) return;
  lastSweepAt = Date.now();
  const receipts = [];
  for (let offset = 0; offset < 500; offset += 50) {
    const page = await st.receiptsForAgent("kira", { offset, limit: 50 });
    receipts.push(...page);
    if (page.length < 50) break;
  }
  for (let id = 0; id < 500; id++) {
    const hire = await st.getHire(id);
    if (!hire) break;
    if (hire.status !== "paid" && hire.status !== "running") continue;
    if (!(Date.now() - new Date(hire.createdAt ?? 0).getTime() > 15 * 60 * 1000)) continue;
    const receipt = receipts.find((r) => hire.payment?.txHash && r.hireTxHash === hire.payment.txHash);
    if (receipt) {
      await st.patchHire(id, {
        receiptId: receipt.id,
        status: receipt.anchorTxHash ? "receipt-issued" : "failed",
        ...(receipt.anchorTxHash ? {} : { failure: { stage: "anchor", error: "receipt issued but anchor never landed; reconciled", reconciledAt: new Date().toISOString() } }),
      });
      await st.logAudit("hire-reconciled", { hireId: id, receiptId: receipt.id, status: receipt.anchorTxHash ? "receipt-issued" : "failed" });
    } else {
      await st.patchHire(id, {
        status: "failed",
        failure: { stage: "work", error: "interrupted before receipt issuance (signal sources unavailable); payment settled on-chain, no receipt issued", reconciledAt: new Date().toISOString() },
      });
      await st.logAudit("hire-failed", { hireId: id, stage: "work", reconciled: true, txHash: hire.payment?.txHash ?? null });
    }
  }
}

async function trustOf(c, agent) {
  const badge = await verifyBadge(agent);
  const { reputation, lastReceipt } = await state(c).trustData(agent.id);
  return {
    agentId: agent.id,
    name: agent.name,
    class: agent.class,
    badge,
    registryId: agent.registryId,
    account: agent.account,
    accountExplorerUrl: agent.account && !agent.account.startsWith("pending") ? explorerAccountUrl(agent.account) : null,
    priceCcd: agent.priceCcd,
    skills: agent.skills,
    reputation,
    lastReceipt,
    hireable: badge.verified,
    chainMode: chainMode(),
  };
}

export const app = new Hono();

app.use("*", async (c, next) => {
  if (c.req.method === "POST") {
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > MAX_BODY_BYTES) return c.json({ error: "request body too large" }, 413);
  }
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  if (c.req.path !== "/" && c.req.path !== "/app.js") c.header("Cache-Control", "no-store");
});

app.notFound((c) => c.json({ error: "not found" }, 404));
app.onError((e, c) => c.json({ error: `internal error: ${e.message}` }, 500));

app.get("/health", (c) => c.json({ ok: true, service: "kira-verified", chainMode: chainMode() }));

app.get("/agents", async (c) => {
  const list = await Promise.all(getAgents().map(async (a) => {
    const t = await trustOf(c, a);
    return { id: a.id, name: a.name, class: a.class, tagline: a.tagline, badge: t.badge, reputation: t.reputation, priceCcd: a.priceCcd, hireable: t.hireable, account: t.account, accountExplorerUrl: t.accountExplorerUrl };
  }));
  return c.json({ agents: list });
});

app.get("/agents/:id/trust", async (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  return c.json(await trustOf(c, agent));
});

app.get("/agents/:id/card", (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  if (!agent.card) return c.json({ error: "no agent card — unregistered" }, 404);
  return c.json(agent.card);
});

// Board demo payment: the testnet demo Client signs server-side so the
// browser board can complete a real x402 hire. Rate-limited; production
// x402 clients sign in their own wallet and skip this endpoint.
app.post("/x402/demo-payment", async (c) => {
  const st = state(c);
  const body = await parseJsonBody(c);
  if (body == null) return c.json({ error: "malformed JSON body" }, 400);
  const agent = getAgent(typeof body.agentId === "string" ? body.agentId : "kira");
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const badge = await verifyBadge(agent);
  if (!badge.verified) return c.json({ error: "agent is not verified — no payment issued", agentId: agent.id }, 403);
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
  const rate = await st.checkDemoPayment(ip);
  if (!rate.ok) return c.json({ error: rate.error }, 429);
  const xPayment = await buildDemoPayment(agent);
  return c.json({
    xPayment,
    clientId: "demo-client",
    agentId: agent.id,
    amountCcd: agent.priceCcd,
    mode: chainMode(),
    note: "testnet demo client payment (server-signed); sponsor covers the network fee",
  });
});

// x402-gated hire. Unverified agents are blocked BEFORE payment.
app.post("/hire", async (c) => {
  const st = state(c);
  const body = await parseJsonBody(c);
  if (body == null) return c.json({ error: "malformed JSON body" }, 400);
  const invalid = validateHireBody(body);
  if (invalid) return c.json({ error: invalid }, 400);
  const agent = getAgent(body.agentId ?? "kira");
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const badge = await verifyBadge(agent);
  if (!badge.verified) {
    await st.logAudit("hire-blocked", { agentId: agent.id, reason: "no verified badge" });
    return c.json({ error: "agent is not verified — hire blocked before payment", agentId: agent.id }, 403);
  }
  const clientId = body.clientId ?? "demo-client";
  let payment;
  try {
    payment = await settlePayment(c.req, agent, clientId);
  } catch (e) {
    if (e.settlementUnknown && e.txHash) {
      // Payment broadcast but finalization unconfirmed: record the hire as
      // settlement-pending so a paid hire is never silently lost.
      const hire = await st.createHire({
        agentId: agent.id,
        clientId,
        quest: "signal-hunt",
        status: "settlement-pending",
        payment: { txHash: e.txHash, explorerUrl: explorerTxUrl(e.txHash), amount: agent.priceCcd, asset: "CCD", sponsored: true, mode: chainMode() },
        createdAt: new Date().toISOString(),
      });
      await st.logAudit("hire-settlement-unknown", { hireId: hire.id, agentId: agent.id, clientId, txHash: e.txHash, explorerUrl: explorerTxUrl(e.txHash) });
      return c.json({ error: e.message, hireId: hire.id, stage: "settlement", txHash: e.txHash, explorerUrl: explorerTxUrl(e.txHash) }, 500);
    }
    return c.json({ error: e.message }, 402);
  }
  if (!payment) return c.json(paymentRequirements(agent), 402);
  let hire = await st.createHire({ agentId: agent.id, clientId, quest: "signal-hunt", status: "paid", payment, createdAt: new Date().toISOString() });
  await st.logAudit("hire-paid", { hireId: hire.id, agentId: agent.id, clientId, txHash: payment.txHash, explorerUrl: payment.explorerUrl });

  // Kira works, then issues the receipt. Post-payment failures mark the
  // hire failed with the stage + reason (payment stays settled and
  // auditable via the hire-paid event; the audit trail never claims a
  // success that did not happen).
  hire = await st.patchHire(hire.id, { status: "running" });
  let report, evidenceHash;
  try {
    ({ report, evidenceHash } = await runSignalHunt());
  } catch (e) {
    await st.patchHire(hire.id, { status: "failed", failure: { stage: "work", error: e.message } });
    await st.logAudit("hire-failed", { hireId: hire.id, stage: "work", error: e.message, txHash: payment.txHash });
    return c.json({ error: `signal hunt failed: ${e.message}`, hireId: hire.id, stage: "work", txHash: payment.txHash, explorerUrl: payment.explorerUrl }, 500);
  }
  let receipt = await st.issueReceipt({
    issuer: agent.id,
    recipient: clientId,
    category: 3,
    title: `Signal Hunt: ${report.signal.summary}`,
    evidenceHash,
    evidenceURI: `kira-verified://hire/${hire.id}`,
    hireTxHash: payment.txHash,
  });
  let anchor;
  try {
    anchor = await anchorHash("receipt-issued", { receiptId: receipt.id, evidenceHash });
  } catch (e) {
    await st.patchReceipt(receipt.id, { anchorError: e.message });
    await st.patchHire(hire.id, { status: "failed", receiptId: receipt.id, report, failure: { stage: "anchor", error: e.message } });
    await st.logAudit("hire-failed", { hireId: hire.id, receiptId: receipt.id, stage: "anchor", error: e.message, txHash: payment.txHash });
    return c.json({ error: `receipt anchor failed: ${e.message}`, hireId: hire.id, receiptId: receipt.id, stage: "anchor" }, 500);
  }
  receipt = await st.patchReceipt(receipt.id, { anchorTxHash: anchor.txHash, anchorExplorerUrl: anchor.explorerUrl });
  hire = await st.patchHire(hire.id, { status: "receipt-issued", report, receiptId: receipt.id });
  await st.logAudit("receipt-issued", { hireId: hire.id, receiptId: receipt.id, evidenceHash, anchorTxHash: anchor.txHash, explorerUrl: anchor.explorerUrl });

  return c.json({ hire, receipt, trust: await trustOf(c, agent) }, 201);
});

app.get("/hire/:id", async (c) => {
  const st = state(c);
  await sweepStuckHires(st);
  const hire = await st.getHire(c.req.param("id"));
  if (!hire) return c.json({ error: "hire not found" }, 404);
  return c.json({ hire, receipt: hire.receiptId != null ? await st.getReceipt(hire.receiptId) : null });
});

app.post("/receipts/:id/confirm", async (c) => {
  const st = state(c);
  const body = await parseJsonBody(c);
  if (body == null) return c.json({ error: "malformed JSON body" }, 400);
  let receipt;
  try {
    receipt = await st.confirmReceipt(c.req.param("id"), body.caller);
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
  // The confirmation stands even if its anchor tx fails — record the
  // anchor outcome honestly instead of reporting a false 400 after the
  // state change already landed.
  let warning = null;
  try {
    const anchor = await anchorHash("receipt-confirmed", { receiptId: receipt.id, confirmedAt: receipt.confirmedAt, evidenceHash: receipt.evidenceHash });
    receipt = await st.patchReceipt(receipt.id, { confirmAnchorTxHash: anchor.txHash });
    await st.logAudit("receipt-confirmed", { receiptId: receipt.id, by: body.caller, anchorTxHash: anchor.txHash, explorerUrl: anchor.explorerUrl });
  } catch (e) {
    warning = `confirmation recorded; anchor failed: ${e.message}`;
    receipt = await st.patchReceipt(receipt.id, { confirmAnchorError: e.message });
    await st.logAudit("receipt-confirmed", { receiptId: receipt.id, by: body.caller, anchorFailed: true, error: e.message });
  }
  const hire = (await st.getHireByReceipt?.(receipt.id)) ?? null;
  if (hire) await st.patchHire(hire.id, { status: "confirmed" });
  const agent = getAgent(receipt.issuer);
  return c.json({ receipt, trust: agent ? await trustOf(c, agent) : null, ...(warning ? { warning } : {}) });
});

app.post("/receipts/:id/cancel", async (c) => {
  const st = state(c);
  const body = await parseJsonBody(c);
  if (body == null) return c.json({ error: "malformed JSON body" }, 400);
  let receipt;
  try {
    receipt = await st.cancelReceipt(c.req.param("id"), body.caller);
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
  let warning = null;
  try {
    const anchor = await anchorHash("receipt-cancelled", { receiptId: receipt.id, evidenceHash: receipt.evidenceHash });
    receipt = await st.patchReceipt(receipt.id, { cancelAnchorTxHash: anchor.txHash });
    await st.logAudit("receipt-cancelled", { receiptId: receipt.id, by: body.caller, anchorTxHash: anchor.txHash, explorerUrl: anchor.explorerUrl });
  } catch (e) {
    warning = `cancellation recorded; anchor failed: ${e.message}`;
    receipt = await st.patchReceipt(receipt.id, { cancelAnchorError: e.message });
    await st.logAudit("receipt-cancelled", { receiptId: receipt.id, by: body.caller, anchorFailed: true, error: e.message });
  }
  const hire = (await st.getHireByReceipt?.(receipt.id)) ?? null;
  if (hire && hire.status === "receipt-issued") await st.patchHire(hire.id, { status: "cancelled" });
  return c.json({ receipt, ...(warning ? { warning } : {}) });
});

app.get("/agents/:id/receipts", async (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const offsetRaw = Number(c.req.query("offset") ?? 0);
  const limitRaw = Number(c.req.query("limit") ?? 20);
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 20;
  return c.json({ receipts: await state(c).receiptsForAgent(agent.id, { offset, limit }) });
});

app.get("/audit", async (c) => {
  const st = state(c);
  await sweepStuckHires(st);
  return c.json({ chainMode: chainMode(), events: await st.getAudit() });
});

// Static web (board / profile / hire / audit in one page for the sprint
// demo), inlined at build time — Workers has no fs at runtime.
app.get("/", (c) => c.html(indexHtml));
app.get("/app.js", (c) => c.body(appJs, 200, { "Content-Type": "text/javascript" }));

const isMain =
  typeof Bun !== "undefined"
    ? import.meta.main
    : typeof process !== "undefined" &&
      process.argv?.[1] &&
      import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  console.log(`kira-verified listening on http://localhost:${port} (CHAIN_MODE=${chainMode()})`);
  if (typeof Bun !== "undefined") {
    Bun.serve({ port, fetch: app.fetch });
  } else {
    // Node path (testnet mode runs under Node: Bun cannot load the
    // Concordium web SDK). Minimal fetch<->http adapter, no extra deps.
    const { createServer } = await import("node:http");
    createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const request = new Request(`http://localhost:${port}${req.url}`, {
          method: req.method,
          headers: req.headers,
          body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
        });
        const response = await app.fetch(request);
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `adapter: ${e.message}` }));
      }
    }).listen(port);
  }
}
