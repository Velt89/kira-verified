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
import { anchorHash, chainMode, settleSponsoredPayment, accountEnv } from "./concordium.js";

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
    expectedFrom: expectedFrom && expectedFrom.startsWith("3") ? expectedFrom : undefined,
  });
}
