// x402 payment gate for POST /hire.
// Shape follows @x402/concordium: unpaid request -> 402 + payment requirements;
// paid request -> facilitator settles with sponsored fees (agent signs,
// facilitator pays network fee) -> handler runs.
// Dec 3 scaffold: demo settlement in CHAIN_MODE=demo. Dec 8: real facilitator
// (@x402/concordium client/server/facilitator, self-hosted, sponsor funded).
import { anchorHash, chainMode } from "./concordium.js";

export function paymentRequirements(agent) {
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: "exact",
        network: "concordium-testnet",
        asset: "CCD",
        amount: String(agent.priceCcd),
        payTo: agent.account,
        resource: "/hire",
        description: `Hire ${agent.name} for Signal Hunt`,
        extra: { sponsoredFees: true, facilitator: "self-hosted (Dec 8)" },
      },
    ],
  };
}

export async function settlePayment(req, agent) {
  const header = req.header("x-payment");
  if (!header) return null;
  if (chainMode() === "demo") {
    if (header !== "demo-paid") throw new Error("invalid demo payment header");
    const anchor = await anchorHash("x402-settle", { agent: agent.id, amount: agent.priceCcd });
    return { txHash: anchor.txHash, explorerUrl: anchor.explorerUrl, amount: agent.priceCcd, asset: "CCD", sponsored: true, mode: "demo" };
  }
  // Dec 8: verify via @x402/concordium facilitator, sponsored settlement ~10s finality.
  throw new Error("testnet x402 facilitator not wired yet — Dec 8 build");
}
