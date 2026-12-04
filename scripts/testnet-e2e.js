// Fresh-path end-to-end test in CHAIN_MODE=testnet against a running server.
// Proves: live badge trust check -> impostor 403 -> unpaid 402 -> sponsored
// x402 hire settles on testnet -> Signal Hunt -> receipt anchored via real
// RegisterData -> client confirms -> reputation increments -> audit carries
// real tx hashes. The demo Client account signs the payment here (in
// production the client signs in their own wallet).
// Usage: CHAIN_MODE=testnet bun run src/server.js   (terminal 1)
//        bun run scripts/testnet-e2e.js              (terminal 2)
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.KV_BASE_URL || "http://localhost:8787";

function loadEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) throw new Error(".env missing — run scripts/setup-testnet.js first");
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
loadEnv();
process.env.CHAIN_MODE = "testnet";

const log = (...a) => console.log("[e2e]", ...a);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
  log(`ok: ${msg}`);
}

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const { buildSponsoredPayment, getAccountBalance } = await import("../src/concordium.js");
  const clientAddress = process.env.CLIENT_ACCOUNT;
  const kiraAddress = process.env.KIRA_ACCOUNT;
  const sponsorAddress = process.env.SPONSOR_ACCOUNT;

  const health = await api("/health");
  assert(health.data.chainMode === "testnet", "server in testnet mode");

  const trustBefore = await api("/agents/kira/trust");
  log("trust:", JSON.stringify(trustBefore.data.badge));
  assert(trustBefore.data.badge.verified === true, "Kira badge verified live from registry");
  assert(trustBefore.data.hireable === true, "Kira hireable");
  const repBefore = trustBefore.data.reputation.confirmedCount;

  const impostor = await api("/hire", { method: "POST", body: JSON.stringify({ agentId: "impostor", clientId: clientAddress }) });
  assert(impostor.status === 403, "impostor hire blocked before payment (403)");

  const unpaid = await api("/hire", { method: "POST", body: JSON.stringify({ agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }) });
  assert(unpaid.status === 402, "unpaid hire returns 402");
  const accepts = unpaid.data.accepts?.[0];
  assert(accepts?.payTo === kiraAddress, "402 payTo is Kira's account");
  assert(accepts?.extra?.feePayer === sponsorAddress, "402 names sponsor as fee payer");

  const kiraBalBefore = await getAccountBalance(kiraAddress);
  const clientBalBefore = await getAccountBalance(clientAddress);
  log(`Kira balance before: ${kiraBalBefore.balanceCcd} CCD; client before: ${clientBalBefore.balanceCcd} CCD`);

  const payment = await buildSponsoredPayment({ fromRole: "CLIENT", toAddress: kiraAddress, amountCcd: 1, sponsorAddress });
  const paid = await api("/hire", {
    method: "POST",
    headers: { "x-payment": payment },
    body: JSON.stringify({ agentId: "kira", clientId: clientAddress, quest: "signal-hunt" }),
  });
  assert(paid.status === 201, `paid hire settles (201), got ${paid.status}: ${JSON.stringify(paid.data).slice(0, 300)}`);
  const hire = paid.data.hire;
  const receipt = paid.data.receipt;
  log(`hire tx: ${hire.payment.explorerUrl}`);
  log(`signal: ${hire.report.signal.summary} (source ${hire.report.market.source})`);
  assert(hire.payment.sponsored === true, "settlement sponsored by facilitator");
  assert(receipt.anchorTxHash && receipt.anchorTxHash !== hire.payment.txHash, "receipt anchored with its own RegisterData tx");
  log(`receipt anchor: ${receipt.anchorExplorerUrl}`);

  const kiraBalAfter = await getAccountBalance(kiraAddress);
  const clientBalAfter = await getAccountBalance(clientAddress);
  log(`Kira balance after: ${kiraBalAfter.balanceCcd} CCD; client after: ${clientBalAfter.balanceCcd} CCD`);
  // Sponsorship proof: the client paid exactly the 1 CCD price and no
  // network fee (the sponsor covered it). Kira nets +1 CCD minus her
  // RegisterData anchor fee, so her delta is logged, not asserted positive.
  const clientDeltaMicro = BigInt(clientBalBefore.balanceMicroCcd) - BigInt(clientBalAfter.balanceMicroCcd);
  assert(clientDeltaMicro === 1000000n, `client paid exactly 1 CCD, zero fee (delta ${clientDeltaMicro} microCCD)`);
  const kiraDeltaMicro = BigInt(kiraBalAfter.balanceMicroCcd) - BigInt(kiraBalBefore.balanceMicroCcd);
  log(`Kira net delta: ${kiraDeltaMicro} microCCD (+1 CCD hire, minus anchor fee)`);

  const confirm = await api(`/receipts/${receipt.id}/confirm`, { method: "POST", body: JSON.stringify({ caller: clientAddress }) });
  assert(confirm.status === 200, "client confirms receipt");
  assert(confirm.data.trust.reputation.confirmedCount === repBefore + 1, "reputation incremented");

  const doubleConfirm = await api(`/receipts/${receipt.id}/confirm`, { method: "POST", body: JSON.stringify({ caller: clientAddress }) });
  assert(doubleConfirm.status === 400, "double-confirm rejected");

  const audit = await api("/audit");
  const types = audit.data.events.map((e) => e.type);
  assert(types.includes("hire-paid") && types.includes("receipt-issued") && types.includes("receipt-confirmed"), "audit carries full trail");
  log("audit:", JSON.stringify(audit.data.events, null, 2));
  log("E2E PASS: full testnet loop verified");
}

main().catch((e) => {
  console.error("[e2e] FAILED:", e.message);
  process.exit(1);
});
