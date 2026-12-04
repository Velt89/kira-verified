// Agent Registry layer (CIS-8004 on Concordium testnet).
// Demo mode: local directory shaped like the registry read, badge labeled
// demo. Testnet mode: badge state is read live from the Agent Registry
// indexer + MCP check-badge REST endpoint — never hardcoded. Kira is
// hireable in testnet mode only when the live check verifies her badge.
import { chainMode, REGISTRY_INDEXER, REGISTRY_MCP } from "./concordium.js";
import { agentCard } from "./web-assets.js";

// Built per call: on Workers, env bindings land in process.env at fetch
// time, after module evaluation — module-scope env reads would be stale.
export function getAgents() {
  return [
    {
      id: "kira",
      name: "Kira",
      class: "Scout",
      tagline: "Signal Hunt specialist. Check her record before you pay.",
      registryId: process.env.KIRA_TOKEN_ID || null,
      badgeAddress: process.env.KIRA_BADGE || null,
      account: process.env.KIRA_ACCOUNT || null,
      priceCcd: 1,
      skills: ["signal-hunt"],
      card: agentCard,
    },
    {
      id: "impostor",
      name: "K1ra (unverified)",
      class: "Scout?",
      tagline: "Claims to be a scout. No registry entry, no badge, no record.",
      registryId: null,
      badgeAddress: null,
      account: null,
      priceCcd: 1,
      skills: ["signal-hunt"],
      card: null,
    },
  ];
}

export function getAgent(id) {
  return getAgents().find((a) => a.id === id) ?? null;
}

// Live registry read for one agent token on testnet.
export async function readRegistryAgent(tokenId) {
  const res = await fetch(`${REGISTRY_INDEXER}/agents/${tokenId}?network=testnet`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`registry indexer read failed: HTTP ${res.status}`);
  return res.json();
}

// Live badge verification via the MCP service REST twin of check_badge.
export async function checkBadge(badgeAddress) {
  const res = await fetch(`${REGISTRY_MCP}/v1/check-badge/${badgeAddress}?network=testnet`, {
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

export async function verifyBadge(agent) {
  const checkedAt = new Date().toISOString();
  if (chainMode() === "demo") {
    if (agent.id === "kira") {
      return {
        verified: true,
        label: "Verified by Concordium",
        registryId: agent.registryId ?? "demo-registration",
        checkedAt,
        source: "demo (live registry read in CHAIN_MODE=testnet)",
      };
    }
    return { verified: false, label: "Not verified", registryId: null, checkedAt, source: "none" };
  }

  // Testnet: honest live state.
  if (agent.id !== "kira" || !agent.badgeAddress || !agent.registryId) {
    return {
      verified: false,
      label: "Not verified",
      registryId: agent.registryId,
      checkedAt,
      source: "registry-testnet (no badge registered)",
    };
  }
  // No caching: every verdict is a fresh live read, so a revoked or
  // changed badge can never ride a stale "verified".
  try {
    const [record, badge] = await Promise.all([
      readRegistryAgent(agent.registryId),
      checkBadge(agent.badgeAddress),
    ]);
    const rec = record.agent ?? record;
    const active = rec.status === "Active";
    const ownerMatches = agent.account && rec.owner_account === agent.account;
    const expectedUri = agent.card?.url ?? null;
    const uriMatches = !expectedUri || !rec.agent_uri || rec.agent_uri === expectedUri;
    const tokenMatches =
      rec.token_id == null || String(rec.token_id) === String(agent.registryId);
    // check_badge reports badge_valid (verified live Dec 4). Require that
    // exact field to be true — never pass on missing or alternate fields.
    const badgeOk = badge.ok && badge.body?.badge_valid === true;
    const verified = Boolean(active && ownerMatches && uriMatches && tokenMatches && badgeOk);
    return {
      verified,
      label: verified ? "Verified by Concordium" : "Badge check failed",
      registryId: agent.registryId,
      badgeAddress: agent.badgeAddress,
      ownerAccount: rec.owner_account,
      agentUri: rec.agent_uri,
      status: rec.status,
      checkedAt,
      source: "registry-testnet (indexer + check-badge, live)",
    };
  } catch (e) {
    return {
      verified: false,
      label: "Badge check unavailable",
      registryId: agent.registryId,
      checkedAt,
      source: `registry-testnet read failed: ${e.message}`,
    };
  }
}
