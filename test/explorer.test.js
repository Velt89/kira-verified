import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { explorerTxUrl, explorerAccountUrl, normalizeExplorerUrl } from "../src/concordium.js";
import { AppState } from "../src/state.js";
import { app } from "../src/server.js";

const TX = "f7b0ac813cb5c722ca670a7d66ee2b31dcb7a074be8be4598189a89cab93533f";
const ACCT = "4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB";
const TX_DRAWER = `https://testnet.ccdscan.io/transactions?dentity=transaction&dhash=${TX}`;
const ACCT_DRAWER = `https://testnet.ccdscan.io/accounts?dentity=account&daddress=${ACCT}`;

describe("CCDScan explorer links (drawer format)", () => {
  test("tx link uses drawer format, never path-style", () => {
    expect(explorerTxUrl(TX)).toBe(TX_DRAWER);
    expect(explorerTxUrl(TX)).not.toContain(`/transactions/${TX}`);
  });

  test("account link uses drawer format, never path-style", () => {
    expect(explorerAccountUrl(ACCT)).toBe(ACCT_DRAWER);
    expect(explorerAccountUrl(ACCT)).not.toContain(`/accounts/${ACCT}`);
  });

  test("normalize rewrites legacy path-style URLs to drawer format", () => {
    expect(normalizeExplorerUrl(`https://testnet.ccdscan.io/transactions/${TX}`)).toBe(TX_DRAWER);
    expect(normalizeExplorerUrl(`https://testnet.ccdscan.io/accounts/${ACCT}`)).toBe(ACCT_DRAWER);
  });

  test("normalize passes drawer URLs, foreign URLs, and null through unchanged", () => {
    expect(normalizeExplorerUrl(TX_DRAWER)).toBe(TX_DRAWER);
    expect(normalizeExplorerUrl(ACCT_DRAWER)).toBe(ACCT_DRAWER);
    expect(normalizeExplorerUrl("https://example.com/transactions/abc")).toBe("https://example.com/transactions/abc");
    expect(normalizeExplorerUrl(null)).toBeNull();
    expect(normalizeExplorerUrl("")).toBe("");
  });
});

describe("stored explorer-link migration (pre-fix DO snapshots)", () => {
  test("restore rewrites receipt, hire, and audit links; reputation unchanged", async () => {
    const receipts = [];
    for (let i = 0; i < 6; i++) {
      receipts.push({
        id: i, issuer: "kira", recipient: "demo-client",
        status: i < 5 ? "confirmed" : "cancelled",
        confirmedAt: i < 5 ? "2026-12-04T04:47:46.006Z" : null,
        anchorTxHash: TX,
        anchorExplorerUrl: `https://testnet.ccdscan.io/transactions/${TX}`,
        hireTxHash: TX,
      });
    }
    const st = new AppState();
    st.restore({
      receipts,
      nextReceiptId: 6,
      hires: [{ id: 0, agentId: "kira", clientId: "demo-client", status: "confirmed", createdAt: "2026-12-04T04:47:15.217Z", payment: { txHash: TX, explorerUrl: `https://testnet.ccdscan.io/transactions/${TX}` } }],
      audit: [
        { at: "2026-12-04T04:47:15.217Z", type: "hire-paid", hireId: 0, txHash: TX, explorerUrl: `https://testnet.ccdscan.io/transactions/${TX}` },
        { at: "2026-12-04T04:47:46.006Z", type: "receipt-confirmed", receiptId: 5, anchorTxHash: TX, explorerUrl: `https://testnet.ccdscan.io/transactions/${TX}` },
      ],
      nextHireId: 1,
      demoPaymentLog: [],
    });

    const { reputation, lastReceipt } = await st.trustData("kira");
    expect(reputation.confirmedCount).toBe(5);
    expect(reputation.cancelledCount).toBe(1);
    expect(reputation.issuedTotal).toBe(6);
    expect(lastReceipt.anchorExplorerUrl).toBe(TX_DRAWER);

    const audit = await st.getAudit();
    expect(audit.every((e) => e.explorerUrl === TX_DRAWER)).toBe(true);

    const hire = await st.getHire(0);
    expect(hire.payment.explorerUrl).toBe(TX_DRAWER);

    const listed = await st.receiptsForAgent("kira", { offset: 0, limit: 50 });
    expect(listed.every((r) => r.anchorExplorerUrl === TX_DRAWER)).toBe(true);

    // The persisted snapshot itself is migrated, so the fix survives restarts.
    expect(st.snapshot().receipts[0].anchorExplorerUrl).toBe(TX_DRAWER);
  });
});

describe("server explorer links, demo mode", () => {
  const realFetch = globalThis.fetch;
  const saved = { mode: process.env.CHAIN_MODE, acct: process.env.KIRA_ACCOUNT };

  beforeAll(() => {
    delete process.env.CHAIN_MODE; // demo mode
    process.env.KIRA_ACCOUNT = ACCT;
    globalThis.fetch = async (url) => {
      if (String(url).includes("binance")) return Response.json({ lastPrice: "50000", priceChangePercent: "2.5", highPrice: "51000", lowPrice: "49000" });
      throw new Error(`unexpected fetch ${url}`);
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    if (saved.mode === undefined) delete process.env.CHAIN_MODE;
    else process.env.CHAIN_MODE = saved.mode;
    if (saved.acct === undefined) delete process.env.KIRA_ACCOUNT;
    else process.env.KIRA_ACCOUNT = saved.acct;
  });

  test("trust and board list return drawer-format account links", async () => {
    const trust = await (await app.request("/agents/kira/trust")).json();
    expect(trust.accountExplorerUrl).toBe(ACCT_DRAWER);

    const board = await (await app.request("/agents")).json();
    const kira = board.agents.find((a) => a.id === "kira");
    expect(kira.accountExplorerUrl).toBe(ACCT_DRAWER);
  });

  test("hire, receipt, and audit links are drawer-format end to end", async () => {
    const post = (path, body, headers = {}) =>
      app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const pay = await post("/x402/demo-payment", { agentId: "kira" });
    expect(pay.status).toBe(200);
    const paid = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" }, { "x-payment": (await pay.json()).xPayment });
    expect(paid.status).toBe(201);
    const body = await paid.json();
    expect(body.hire.payment.explorerUrl).toContain("dentity=transaction&dhash=");
    expect(body.hire.payment.explorerUrl).not.toMatch(/\/transactions\/[0-9a-f]{64}$/);
    expect(body.receipt.anchorExplorerUrl).toContain("dentity=transaction&dhash=");
    expect(body.trust.accountExplorerUrl).toBe(ACCT_DRAWER);
    expect(body.trust.lastReceipt.anchorExplorerUrl).toContain("dentity=transaction&dhash=");

    const audit = await (await app.request("/audit")).json();
    const linked = audit.events.filter((e) => e.explorerUrl);
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.every((e) => e.explorerUrl.includes("dentity=transaction&dhash="))).toBe(true);
  });
});
