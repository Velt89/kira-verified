// Live re-verification after the Dec 4 bug hunt. Runs against the deployed
// Worker (KV_BASE_URL, default the public URL) and asserts every fixed bug
// class: endpoint shapes, input validation, stuck-hire reconciliation,
// reputation continuity, board demo-payment flow, payment replay/underpay/
// wrong-payee rejection, receipt semantics, concurrent hires, rate limit,
// and node read-backs of every new tx. Spends a few test CCD (expected).
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.KV_BASE_URL || "https://kira-verified.aditzgraha.workers.dev";

function loadEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) throw new Error(".env missing");
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
loadEnv();
process.env.CHAIN_MODE = "testnet";
process.env.CONCORDIUM_TRANSPORT = process.env.CONCORDIUM_TRANSPORT || "web";

const results = [];
function assert(cond, msg) {
  results.push({ ok: Boolean(cond), msg });
  console.log(`${cond ? "ok" : "FAIL"}: ${msg}`);
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, data, headers: res.headers };
}
const post = (path, body, headers = {}) => api(path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

async function main() {
  const { buildSponsoredPayment, getAccountBalance, getClient, waitFinalized } = await import("../src/concordium.js");
  const clientAddress = process.env.CLIENT_ACCOUNT;
  const kiraAddress = process.env.KIRA_ACCOUNT;
  const sponsorAddress = process.env.SPONSOR_ACCOUNT;

  // --- continuity + reconciliation ---
  const trust0 = await api("/agents/kira/trust");
  assert(trust0.data.badge.verified === true, "badge still verified live");
  const rep0 = trust0.data.reputation.confirmedCount;
  const cancelled0 = trust0.data.reputation.cancelledCount;
  console.log(`reputation before: confirmed=${rep0} cancelled=${cancelled0}`);
  assert(rep0 >= 1, "reputation survived redeploy (DO continuity)");
  for (const id of [0, 1]) {
    const h = await api(`/hire/${id}`);
    assert(h.data.hire.status === "failed" && h.data.hire.failure?.stage === "work", `stuck hire ${id} reconciled to failed/work`);
  }
  const audit0 = await api("/audit");
  assert(audit0.data.events.some((e) => e.type === "hire-failed" && e.reconciled), "audit carries reconciliation entries");

  // --- endpoint shapes + validation ---
  const nf = await api("/nope");
  assert(nf.status === 404 && nf.data.error === "not found", "unknown route returns JSON 404");
  assert((await api("/hire")).status === 404, "wrong method returns 404");
  assert(nf.headers.get("x-content-type-options") === "nosniff", "nosniff header present");
  assert((await post("/hire", "{bad json")).status === 400, "malformed JSON rejected 400");
  assert((await post("/hire", { agentId: "kira", quest: "moon-landing" })).status === 400, "unsupported quest rejected 400");
  assert((await post("/hire", { agentId: "kira", clientId: "<script>alert(1)</script>" })).status === 400, "XSS-shaped clientId rejected 400");
  assert((await post("/hire", { agentId: "kira", clientId: "x".repeat(500) })).status === 400, "oversized clientId rejected 400");
  const receiptsBad = await api("/agents/kira/receipts?offset=abc&limit=-5");
  assert(receiptsBad.status === 200 && receiptsBad.data.receipts.length > 0, "bad pagination params sanitized");
  const appJs = await (await fetch(`${BASE}/app.js`)).text();
  assert(appJs.includes("demo-payment") && !appJs.includes('"demo-paid"'), "board uses demo-payment flow, no demo-paid header");

  // --- board flow: demo-payment -> hire -> confirm ---
  const clientBal0 = await getAccountBalance(clientAddress);
  const pay = await post("/x402/demo-payment", { agentId: "kira" });
  assert(pay.status === 200 && pay.data.xPayment, "demo-payment issues a payment");
  const boardPayment = pay.data.xPayment;
  const hire1 = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" }, { "x-payment": boardPayment });
  assert(hire1.status === 201, `board hire settles 201 (got ${hire1.status}: ${JSON.stringify(hire1.data).slice(0, 200)})`);
  const receipt1 = hire1.data.receipt;
  assert(hire1.data.hire.status === "receipt-issued" && receipt1.anchorTxHash, "board hire receipt issued + anchored");
  console.log(`board hire settlement: ${hire1.data.hire.payment.explorerUrl}`);
  console.log(`signal: ${hire1.data.hire.report.signal.summary} (source ${hire1.data.hire.report.market.source})`);

  // Replay: same x-payment again must be rejected.
  const replay = await post("/hire", { agentId: "kira", clientId: "demo-client", quest: "signal-hunt" }, { "x-payment": boardPayment });
  assert(replay.status === 402, `replayed payment rejected 402 (got ${replay.status})`);

  // Confirm semantics.
  assert((await post(`/receipts/${receipt1.id}/confirm`, { caller: "kira" })).status === 400, "issuer cannot confirm own receipt");
  assert((await post(`/receipts/${receipt1.id}/confirm`, { caller: "stranger" })).status === 400, "stranger cannot confirm");
  const conf1 = await post(`/receipts/${receipt1.id}/confirm`, { caller: "demo-client" });
  assert(conf1.status === 200 && conf1.data.trust.reputation.confirmedCount === rep0 + 1, "recipient confirms, reputation +1");
  assert((await post(`/receipts/${receipt1.id}/confirm`, { caller: "demo-client" })).status === 400, "double-confirm rejected");
  assert((await post(`/receipts/${receipt1.id}/cancel`, { caller: "kira" })).status === 400, "cancel after confirm rejected");
  const clientBal1 = await getAccountBalance(clientAddress);
  assert(BigInt(clientBal0.balanceMicroCcd) - BigInt(clientBal1.balanceMicroCcd) === 1000000n, "client paid exactly 1 CCD, zero fee (board hire)");

  // --- payment attacks with direct x402 payments ---
  const underpay = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: kiraAddress, amountCcd: 0.5, sponsorAddress });
  const under = await post("/hire", { agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }, { "x-payment": underpay });
  assert(under.status === 402 && /amount mismatch/.test(under.data.error ?? ""), "underpayment rejected 402");
  const wrongPayee = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: sponsorAddress, amountCcd: 1, sponsorAddress });
  const wrong = await post("/hire", { agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }, { "x-payment": wrongPayee });
  assert(wrong.status === 402 && /recipient mismatch/.test(wrong.data.error ?? ""), "wrong payTo rejected 402");

  // --- cancel flow (direct payment) ---
  const cancelPayment = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: kiraAddress, amountCcd: 1, sponsorAddress });
  const hire2 = await post("/hire", { agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }, { "x-payment": cancelPayment });
  assert(hire2.status === 201, "direct-payment hire settles 201");
  const receipt2 = hire2.data.receipt;
  assert((await post(`/receipts/${receipt2.id}/cancel`, { caller: clientAddress })).status === 400, "recipient cannot cancel");
  const cancel = await post(`/receipts/${receipt2.id}/cancel`, { caller: "kira" });
  assert(cancel.status === 200 && cancel.data.receipt.status === "cancelled", "issuer cancels while pending");
  assert(cancel.data.receipt.cancelAnchorTxHash, "cancellation anchored on-chain");
  assert((await post(`/receipts/${receipt2.id}/confirm`, { caller: clientAddress })).status === 400, "confirm after cancel rejected");
  const trustMid = await api("/agents/kira/trust");
  assert(trustMid.data.reputation.cancelledCount === cancelled0 + 1, "cancelled counted, excluded from confirmed");

  // --- concurrent hires: second payment built after first settles, fired
  // while the first is still working/anchoring ---
  const repMid = trustMid.data.reputation.confirmedCount;
  const pA = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: kiraAddress, amountCcd: 1, sponsorAddress });
  const hireAPromise = post("/hire", { agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }, { "x-payment": pA });
  await new Promise((r) => setTimeout(r, 14000)); // settlement lands; work/anchor in flight
  const pB = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: kiraAddress, amountCcd: 1, sponsorAddress });
  const [hireA, hireB] = await Promise.all([
    hireAPromise,
    post("/hire", { agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }, { "x-payment": pB }),
  ]);
  assert(hireA.status === 201 && hireB.status === 201, `concurrent hires both settle (A=${hireA.status} B=${hireB.status})`);
  assert(hireA.data.receipt.id !== hireB.data.receipt.id, "concurrent receipt IDs unique");
  const [confA, confB] = await Promise.all([
    post(`/receipts/${hireA.data.receipt.id}/confirm`, { caller: clientAddress }),
    post(`/receipts/${hireB.data.receipt.id}/confirm`, { caller: clientAddress }),
  ]);
  assert(confA.status === 200 && confB.status === 200, "concurrent confirms both succeed");
  const trustEnd = await api("/agents/kira/trust");
  assert(trustEnd.data.reputation.confirmedCount === repMid + 2, "reputation incremented exactly per confirm under concurrency");

  // --- node read-backs of every new tx ---
  const client = await getClient();
  const txs = {
    boardSettlement: hire1.data.hire.payment.txHash,
    boardAnchor: receipt1.anchorTxHash,
    boardConfirmAnchor: conf1.data.receipt.confirmAnchorTxHash,
    cancelSettlement: hire2.data.hire.payment.txHash,
    cancelAnchor: cancel.data.receipt.cancelAnchorTxHash,
    concurrentA: hireA.data.hire.payment.txHash,
    concurrentB: hireB.data.hire.payment.txHash,
  };
  for (const [label, hash] of Object.entries(txs)) {
    assert(Boolean(hash), `${label} tx hash present`);
    const s = await waitFinalized(client, hash, 60000);
    assert(Boolean(s.blockHash), `${label} finalized on-chain (${hash.slice(0, 12)}…)`);
    console.log(`${label}: https://testnet.ccdscan.io/transactions/${hash}`);
  }

  // --- rate limit (last: burns demo-payment quota) ---
  let saw429 = false;
  for (let i = 0; i < 5; i++) {
    const r = await post("/x402/demo-payment", { agentId: "kira" });
    if (r.status === 429) { saw429 = true; break; }
  }
  assert(saw429, "demo-payment rate limit engages (429)");

  const trustFinal = await api("/agents/kira/trust");
  console.log(`reputation after: confirmed=${trustFinal.data.reputation.confirmedCount} cancelled=${trustFinal.data.reputation.cancelledCount} issued=${trustFinal.data.reputation.issuedTotal} rate=${trustFinal.data.reputation.completionRate}`);
  console.log(`BUGHUNT VERIFY PASS (${results.length} assertions)`);
  console.log(JSON.stringify({ txs, reputation: trustFinal.data.reputation }, null, 2));
}

main().catch((e) => {
  console.error("[bughunt-verify] FAILED:", e.message);
  process.exit(1);
});
