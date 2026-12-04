import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { ReceiptStore, hashEvidence } from "./receipts.js";
import { AGENTS, getAgent, verifyBadge } from "./registry.js";
import { paymentRequirements, settlePayment } from "./x402.js";
import { runSignalHunt } from "./quest.js";
import { anchorHash, chainMode, explorerAccountUrl } from "./concordium.js";

export const store = new ReceiptStore();
export const hires = [];
export const audit = [];
let nextHireId = 0;

function logAudit(type, detail) {
  audit.push({ at: new Date().toISOString(), type, ...detail });
}

async function trustOf(agent) {
  const badge = await verifyBadge(agent);
  const reputation = store.reputationOf(agent.id);
  const receipts = store.forAgent(agent.id, { limit: 5 }).filter((r) => r.issuer === agent.id);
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
    lastReceipt: receipts.length ? receipts[receipts.length - 1] : null,
    hireable: badge.verified,
    chainMode: chainMode(),
  };
}

export const app = new Hono();

app.get("/health", (c) => c.json({ ok: true, service: "kira-verified", chainMode: chainMode() }));

app.get("/agents", async (c) => {
  const list = await Promise.all(AGENTS.map(async (a) => {
    const t = await trustOf(a);
    return { id: a.id, name: a.name, class: a.class, tagline: a.tagline, badge: t.badge, reputation: t.reputation, priceCcd: a.priceCcd, hireable: t.hireable };
  }));
  return c.json({ agents: list });
});

app.get("/agents/:id/trust", async (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  return c.json(await trustOf(agent));
});

app.get("/agents/:id/card", (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  if (!agent.card) return c.json({ error: "no agent card — unregistered" }, 404);
  return c.json(agent.card);
});

// x402-gated hire. Unverified agents are blocked BEFORE payment.
app.post("/hire", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agent = getAgent(body.agentId ?? "kira");
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const badge = await verifyBadge(agent);
  if (!badge.verified) {
    logAudit("hire-blocked", { agentId: agent.id, reason: "no verified badge" });
    return c.json({ error: "agent is not verified — hire blocked before payment", agentId: agent.id }, 403);
  }
  const clientId = body.clientId ?? "demo-client";
  const payment = await settlePayment(c.req, agent, clientId).catch((e) => ({ error: e.message }));
  if (!payment) return c.json(paymentRequirements(agent), 402);
  if (payment.error) return c.json({ error: payment.error }, 402);
  const hire = { id: nextHireId++, agentId: agent.id, clientId, quest: body.quest ?? "signal-hunt", status: "paid", payment, createdAt: new Date().toISOString() };
  hires.push(hire);
  logAudit("hire-paid", { hireId: hire.id, agentId: agent.id, clientId, txHash: payment.txHash, explorerUrl: payment.explorerUrl });

  // Kira works, then issues the receipt. (Dec 7+: same flow, real anchors.)
  hire.status = "running";
  const { report, evidenceHash } = await runSignalHunt();
  const receipt = store.issue({
    issuer: agent.id,
    recipient: clientId,
    category: 3,
    title: `Signal Hunt: ${report.signal.summary}`,
    evidenceHash,
    evidenceURI: `kira-verified://hire/${hire.id}`,
    hireTxHash: payment.txHash,
  });
  const anchor = await anchorHash("receipt-issued", { receiptId: receipt.id, evidenceHash });
  receipt.anchorTxHash = anchor.txHash;
  receipt.anchorExplorerUrl = anchor.explorerUrl;
  hire.status = "receipt-issued";
  hire.report = report;
  hire.receiptId = receipt.id;
  logAudit("receipt-issued", { hireId: hire.id, receiptId: receipt.id, evidenceHash, anchorTxHash: anchor.txHash, explorerUrl: anchor.explorerUrl });

  return c.json({ hire, receipt, trust: await trustOf(agent) }, 201);
});

app.get("/hire/:id", (c) => {
  const hire = hires.find((h) => h.id === Number(c.req.param("id")));
  if (!hire) return c.json({ error: "hire not found" }, 404);
  return c.json({ hire, receipt: hire.receiptId != null ? store.get(hire.receiptId) : null });
});

app.post("/receipts/:id/confirm", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const receipt = store.confirm(c.req.param("id"), body.caller);
    const anchor = await anchorHash("receipt-confirmed", { receiptId: receipt.id, confirmedAt: receipt.confirmedAt });
    receipt.confirmAnchorTxHash = anchor.txHash;
    const hire = hires.find((h) => h.receiptId === receipt.id);
    if (hire) hire.status = "confirmed";
    logAudit("receipt-confirmed", { receiptId: receipt.id, by: body.caller, anchorTxHash: anchor.txHash, explorerUrl: anchor.explorerUrl });
    const agent = getAgent(receipt.issuer);
    return c.json({ receipt, trust: agent ? await trustOf(agent) : null });
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
});

app.post("/receipts/:id/cancel", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const receipt = store.cancel(c.req.param("id"), body.caller);
    logAudit("receipt-cancelled", { receiptId: receipt.id, by: body.caller });
    return c.json({ receipt });
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
});

app.get("/agents/:id/receipts", (c) => {
  const agent = getAgent(c.req.param("id"));
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const offset = Number(c.req.query("offset") ?? 0);
  const limit = Math.min(50, Number(c.req.query("limit") ?? 20));
  return c.json({ receipts: store.forAgent(agent.id, { offset, limit }) });
});

app.get("/audit", (c) => c.json({ chainMode: chainMode(), events: audit }));

// Static web (board / profile / hire / audit in one page for the sprint demo)
const indexHtml = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const appJs = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
app.get("/", (c) => c.html(indexHtml));
app.get("/app.js", (c) => c.body(appJs, 200, { "Content-Type": "text/javascript" }));

const isMain =
  typeof Bun !== "undefined"
    ? import.meta.main
    : process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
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
