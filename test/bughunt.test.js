import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { ReceiptStore, hashEvidence, STATUS } from "../src/receipts.js";
import { AppState } from "../src/state.js";
import { runSignalHunt, signalFrom } from "../src/quest.js";
import { isConcordiumAddress, paymentRequirements } from "../src/x402.js";
import { getAgent, verifyBadge } from "../src/registry.js";
import { app } from "../src/server.js";

const base = { issuer: "kira", recipient: "demo-client", title: "Signal Hunt delivered", evidenceHash: hashEvidence({ x: 1 }) };

describe("receipt edges (bug hunt)", () => {
  test("completionRate: null with no settled receipts, 0 when all cancelled", () => {
    const s = new ReceiptStore();
    expect(s.reputationOf("kira").completionRate).toBeNull();
    const r = s.issue(base);
    expect(s.reputationOf("kira").completionRate).toBeNull(); // pending only
    s.cancel(r.id, "kira");
    expect(s.reputationOf("kira").completionRate).toBe(0);
    expect(s.reputationOf("kira").confirmedCount).toBe(0);
  });

  test("cancel by non-issuer rejected; confirm nonexistent rejected", () => {
    const s = new ReceiptStore();
    const r = s.issue(base);
    expect(() => s.cancel(r.id, "demo-client")).toThrow("only the issuer");
    expect(() => s.confirm(9999, "demo-client")).toThrow("does not exist");
    expect(() => s.cancel(9999, "kira")).toThrow("does not exist");
  });

  test("recipient length and category bounds enforced", () => {
    const s = new ReceiptStore();
    expect(() => s.issue({ ...base, recipient: "x".repeat(101) })).toThrow("1-100");
    expect(s.issue({ ...base, category: 5 }).categoryName).toBe("Other");
    expect(() => s.issue({ ...base, category: -1 })).toThrow("invalid category");
  });
});

describe("state reconciliation + rate limit (bug hunt)", () => {
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recent = new Date().toISOString();

  test("stuck running hire reconciles to failed with audit entry", () => {
    const st = new AppState();
    st.restore({
      receipts: [], nextReceiptId: 0, audit: [], nextHireId: 2,
      hires: [
        { id: 0, agentId: "kira", clientId: "c", status: "running", createdAt: old, payment: { txHash: "aa" } },
        { id: 1, agentId: "kira", clientId: "c", status: "running", createdAt: recent, payment: { txHash: "bb" } },
      ],
    });
    expect(st.hires[0].status).toBe("failed");
    expect(st.hires[0].failure.stage).toBe("work");
    expect(st.hires[1].status).toBe("running"); // in-flight, untouched
    expect(st.audit.some((e) => e.type === "hire-failed" && e.reconciled)).toBe(true);
    // Idempotent: restoring again does not re-fail or duplicate the audit entry.
    const auditLen = st.audit.length;
    st.restore(st.snapshot());
    expect(st.audit.length).toBe(auditLen);
  });

  test("stuck hire with an anchored receipt is linked, not failed", () => {
    const st = new AppState();
    st.restore({
      receipts: [{ id: 0, issuer: "kira", recipient: "c", status: "pending", hireTxHash: "cc", anchorTxHash: "dd" }],
      nextReceiptId: 1, audit: [], nextHireId: 1,
      hires: [{ id: 0, agentId: "kira", clientId: "c", status: "running", createdAt: old, payment: { txHash: "cc" } }],
    });
    expect(st.hires[0].status).toBe("receipt-issued");
    expect(st.hires[0].receiptId).toBe(0);
  });

  test("trustData lastReceipt is correct beyond 1000 receipts", async () => {
    const st = new AppState();
    for (let i = 0; i < 1005; i++) st.store.issue(base);
    const { lastReceipt, reputation } = await st.trustData("kira");
    expect(lastReceipt.id).toBe(1004);
    expect(reputation.issuedTotal).toBe(1005);
  });

  test("demo payment rate limit: 3 per IP, 6 global, per rolling hour", async () => {
    const st = new AppState();
    for (let i = 0; i < 3; i++) expect((await st.checkDemoPayment("1.1.1.1")).ok).toBe(true);
    expect((await st.checkDemoPayment("1.1.1.1")).ok).toBe(false);
    for (let i = 0; i < 3; i++) expect((await st.checkDemoPayment("2.2.2.2")).ok).toBe(true);
    expect((await st.checkDemoPayment("3.3.3.3")).ok).toBe(false); // global cap
  });
});

describe("signal hunt honesty (bug hunt)", () => {
  test("null 24h change is reported as unavailable, never fabricated as 0%", () => {
    const s = signalFrom({ price: 50000, change24hPct: null, high24h: null, low24h: null });
    expect(s.direction).toBe("neutral");
    expect(s.summary).toContain("unavailable");
    expect(s.summary).not.toContain("0%");
  });

  test("all sources failing rejects cleanly", async () => {
    const failing = [async () => { throw new Error("down"); }, async () => { throw new Error("down2"); }];
    await expect(runSignalHunt({ fetchers: failing })).rejects.toThrow("all signal sources failed");
  });

  test("evidence hash binds the full report incl. timestamp", async () => {
    const market = { source: "test", symbol: "BTC/USD", price: 50000, change24hPct: 2, high24h: 51000, low24h: 49000 };
    const { report, evidenceHash } = await runSignalHunt({ fetchers: [async () => market] });
    expect(evidenceHash).toBe(hashEvidence(report));
    expect(report.producedAt).toBeTruthy();
    expect(hashEvidence({ ...report, producedAt: "2000-01-01T00:00:00.000Z" })).not.toBe(evidenceHash);
  });
});

describe("x402 helpers (bug hunt)", () => {
  test("address detection is shape-based, not prefix-based", () => {
    expect(isConcordiumAddress("4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB")).toBe(true);
    expect(isConcordiumAddress("38mgevfL6i1bwG7r6AjJjpKpZr1mzjeA4eKueeiF8cu9AvGQRT")).toBe(true);
    expect(isConcordiumAddress("demo-client")).toBe(false);
    expect(isConcordiumAddress("3abc")).toBe(false);
    expect(isConcordiumAddress(null)).toBe(false);
  });

  test("payment requirements carry exact amount and sponsor", () => {
    const req = paymentRequirements({ name: "Kira", account: "4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB", priceCcd: 1 });
    expect(req.accepts[0].amount).toBe("1000000");
    expect(req.accepts[0].payTo).toBe("4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB");
    expect(req.accepts[0].extra.sponsoredFees).toBe(true);
  });
});

describe("badge verification strictness (bug hunt)", () => {
  const realFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let badgeBody = { badge_valid: true };
  let recordBody = null;

  beforeAll(() => {
    process.env.CHAIN_MODE = "testnet";
    process.env.KIRA_ACCOUNT = "4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB";
    process.env.KIRA_TOKEN_ID = "1721";
    process.env.KIRA_BADGE = "JyP9XNumfBkcXHGCbemcF";
    recordBody = { agent: { status: "Active", owner_account: process.env.KIRA_ACCOUNT, agent_uri: "https://raw.githubusercontent.com/Velt89/kira-verified/main/agent-card.json", token_id: 1721 } };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("agent-registry-indexer")) return Response.json(recordBody);
      if (u.includes("check-badge")) return Response.json(badgeBody);
      throw new Error(`unexpected fetch ${u}`);
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    for (const k of ["CHAIN_MODE", "KIRA_ACCOUNT", "KIRA_TOKEN_ID", "KIRA_BADGE"]) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test("badge_valid true + active + owner + uri match verifies", async () => {
    badgeBody = { badge_valid: true };
    expect((await verifyBadge(getAgent("kira"))).verified).toBe(true);
  });

  test("badge_valid false fails closed", async () => {
    badgeBody = { badge_valid: false };
    expect((await verifyBadge(getAgent("kira"))).verified).toBe(false);
  });

  test("alternate fields (valid/verified) do NOT pass — badge_valid is required", async () => {
    badgeBody = { valid: true, verified: true };
    expect((await verifyBadge(getAgent("kira"))).verified).toBe(false);
  });

  test("agent URI mismatch fails closed", async () => {
    badgeBody = { badge_valid: true };
    recordBody = { agent: { status: "Active", owner_account: process.env.KIRA_ACCOUNT, agent_uri: "https://evil.example/card.json", token_id: 1721 } };
    expect((await verifyBadge(getAgent("kira"))).verified).toBe(false);
  });

  test("registry outage fails closed, never verified", async () => {
    globalThis.fetch = async () => { throw new Error("network down"); };
    const v = await verifyBadge(getAgent("kira"));
    expect(v.verified).toBe(false);
    expect(v.label).toBe("Badge check unavailable");
  });
});

describe("server integration, demo mode (bug hunt)", () => {
  const realFetch = globalThis.fetch;
  const savedMode = process.env.CHAIN_MODE;

  beforeAll(() => {
    delete process.env.CHAIN_MODE; // demo mode
    // Stub market sources so the hire work stage is deterministic offline.
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("binance")) return Response.json({ lastPrice: "50000", priceChangePercent: "2.5", highPrice: "51000", lowPrice: "49000" });
      throw new Error(`unexpected fetch ${u}`);
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    if (savedMode === undefined) delete process.env.CHAIN_MODE;
    else process.env.CHAIN_MODE = savedMode;
  });

  const post = (path, body, headers = {}) =>
    app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("unknown route and wrong method return JSON 404", async () => {
    const r1 = await app.request("/nope");
    expect(r1.status).toBe(404);
    expect((await r1.json()).error).toBe("not found");
    const r2 = await app.request("/hire");
    expect(r2.status).toBe(404);
    expect((await r2.json()).error).toBe("not found");
  });

  test("malformed JSON, bad quest, oversized clientId, oversized body rejected", async () => {
    expect((await post("/hire", "{bad json")).status).toBe(400);
    expect((await post("/hire", { agentId: "kira", quest: "moon-landing" })).status).toBe(400);
    expect((await post("/hire", { agentId: "kira", clientId: "x".repeat(500) })).status).toBe(400);
    expect((await post("/hire", { agentId: "kira", clientId: "<script>alert(1)</script>" })).status).toBe(400);
    const big = await app.request("/hire", { method: "POST", headers: { "Content-Type": "application/json", "content-length": "99999" }, body: "{}" });
    expect(big.status).toBe(413);
  });

  test("full demo loop: 403 impostor, 402 unpaid, paid hire, confirm rules, cancel rules", async () => {
    expect((await post("/hire", { agentId: "impostor", clientId: "demo-client" })).status).toBe(403);

    const unpaid = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" });
    expect(unpaid.status).toBe(402);
    const unpaidBody = await unpaid.json();
    expect(unpaidBody.accepts[0].amount).toBe("1000000");

    const trustBefore = await (await app.request("/agents/kira/trust")).json();
    const repBefore = trustBefore.reputation.confirmedCount;
    const cancelledBefore = trustBefore.reputation.cancelledCount;

    const pay = await post("/x402/demo-payment", { agentId: "kira" });
    expect(pay.status).toBe(200);
    const { xPayment } = await pay.json();

    const paid = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" }, { "x-payment": xPayment });
    expect(paid.status).toBe(201);
    const paidBody = await paid.json();
    const receiptId = paidBody.receipt.id;
    expect(paidBody.hire.status).toBe("receipt-issued");
    expect(paidBody.receipt.anchorTxHash).toBeTruthy();

    // Only the recipient confirms; issuer and strangers are rejected.
    expect((await post(`/receipts/${receiptId}/confirm`, { caller: "kira" })).status).toBe(400);
    expect((await post(`/receipts/${receiptId}/confirm`, { caller: "stranger" })).status).toBe(400);
    const confirm = await post(`/receipts/${receiptId}/confirm`, { caller: "demo-client" });
    expect(confirm.status).toBe(200);
    expect((await confirm.json()).trust.reputation.confirmedCount).toBe(repBefore + 1);
    // Double-confirm and cancel-after-confirm rejected.
    expect((await post(`/receipts/${receiptId}/confirm`, { caller: "demo-client" })).status).toBe(400);
    expect((await post(`/receipts/${receiptId}/cancel`, { caller: "kira" })).status).toBe(400);

    // Second hire: issuer cancels while pending; reputation counts it as cancelled.
    const pay2 = await post("/x402/demo-payment", { agentId: "kira" });
    const paid2 = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" }, { "x-payment": (await pay2.json()).xPayment });
    expect(paid2.status).toBe(201);
    const receipt2 = (await paid2.json()).receipt.id;
    expect((await post(`/receipts/${receipt2}/cancel`, { caller: "demo-client" })).status).toBe(400);
    expect((await post(`/receipts/${receipt2}/cancel`, { caller: "kira" })).status).toBe(200);
    expect((await post(`/receipts/${receipt2}/confirm`, { caller: "demo-client" })).status).toBe(400);

    const trustAfter = await (await app.request("/agents/kira/trust")).json();
    expect(trustAfter.reputation.cancelledCount).toBe(cancelledBefore + 1);
    expect(trustAfter.lastReceipt.id).toBe(receipt2);

    // Bad pagination params are sanitized, not NaN-emptied.
    const list = await app.request("/agents/kira/receipts?offset=abc&limit=-5");
    expect(list.status).toBe(200);
    expect((await list.json()).receipts.length).toBeGreaterThan(0);

    // Hire lookup + audit trail.
    const hireView = await app.request(`/hire/${paidBody.hire.id}`);
    expect((await hireView.json()).hire.status).toBe("confirmed");
    const audit = await (await app.request("/audit")).json();
    const types = audit.events.map((e) => e.type);
    expect(types).toContain("hire-paid");
    expect(types).toContain("receipt-confirmed");
    expect(types).toContain("receipt-cancelled");
  });
});
