// x402 payment gate for POST /hire (exact scheme, Concordium sponsored tx).
// Flow: unpaid request -> 402 + payment requirements; client signs a V1
// sponsored transfer naming our facilitator (Sponsor account) as fee payer
// and resends with x-payment: base64(signable tx JSON); the facilitator
// verifies recipient/amount/sender/signature, adds the sponsor signature,
// broadcasts, waits for ConcordiumBFT finalization (~10s), and verifies the
// transfer event on-chain before the handler runs. This mirrors the
// @x402/concordium exact-scheme wire shape (sender-signed V1 sponsored tx,
// facilitator adds sponsor signature) with a self-hosted facilitator.
// Demo mode keeps the labeled demo settlement for unit tests.
import { anchorHash, buildSponsoredPayment, chainMode, settleSponsoredPayment, accountEnv } from "./concordium.js";

// Concordium account addresses are 50-char base58. The sender check applies
// only when the client identifies by account address; demo identities
// (e.g. "demo-client") skip it by design.
export function isConcordiumAddress(value) {
  return typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value);
}

// Server-signed payment for the board's testnet demo client. The demo
// Client account lives server-side (testnet only, rate-limited by the
// caller); production x402 clients sign in their own wallet and POST the
// same x-payment header to /hire.
export async function buildDemoPayment(agent) {
  if (chainMode() === "demo") return "demo-paid";
  return buildSponsoredPayment({
    fromRole: "CLIENT",
    toAddress: agent.account,
    amountCcd: agent.priceCcd,
    sponsorAddress: accountEnv("SPONSOR").address,
  });
}

export function paymentRequirements(agent) {
  const testnet = chainMode() === "testnet";
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: testnet ? "ccd:testnet" : "concordium-testnet (demo)",
        asset: "CCD",
        amount: String(agent.priceCcd * 1_000_000), // microCCD
        payTo: agent.account,
        resource: "/hire",
        description: `Hire ${agent.name} for Signal Hunt`,
        extra: {
          sponsoredFees: true,
          feePayer: testnet ? accountEnv("SPONSOR").address : "demo-sponsor",
          facilitator: "self-hosted (kira-verified)",
          paymentHeader: "x-payment: base64(signable V1 sponsored transfer JSON)",
        },
      },
    ],
  };
}

export async function settlePayment(req, agent, expectedFrom) {
  const header = req.header("x-payment");
  if (!header) return null;
  if (chainMode() === "demo") {
    if (header !== "demo-paid") throw new Error("invalid demo payment header");
    const anchor = await anchorHash("x402-settle", { agent: agent.id, amount: agent.priceCcd });
    return { txHash: anchor.txHash, explorerUrl: anchor.explorerUrl, amount: agent.priceCcd, asset: "CCD", sponsored: true, mode: "demo" };
  }
  return settleSponsoredPayment(header, {
    expectedTo: agent.account,
    expectedAmountCcd: agent.priceCcd,
    expectedFrom: isConcordiumAddress(expectedFrom) ? expectedFrom : undefined,
  });
}
