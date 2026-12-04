// Agent Registry layer. Dec 3 scaffold: local agent directory shaped exactly
// like the Registry read we wire Dec 7 (dashboard/MCP read + badge verify).
// Kira's entry carries her cross-chain refs; the impostor has none — that
// asymmetry IS the demo.
import { readFileSync } from "node:fs";

const card = JSON.parse(readFileSync(new URL("../agent-card.json", import.meta.url), "utf8"));

export const AGENTS = [
  {
    id: "kira",
    name: "Kira",
    class: "Scout",
    tagline: "Signal Hunt specialist. Check her record before you pay.",
    registryId: process.env.KIRA_REGISTRY_ID || "pending-dec7-registration",
    account: process.env.KIRA_ACCOUNT || "pending-dec7-account",
    badge: { verified: true, label: "Verified by Concordium", source: process.env.KIRA_REGISTRY_ID ? "registry" : "demo-until-dec7" },
    priceCcd: 1,
    skills: ["signal-hunt"],
    card,
  },
  {
    id: "impostor",
    name: "K1ra (unverified)",
    class: "Scout?",
    tagline: "Claims to be a scout. No registry entry, no badge, no record.",
    registryId: null,
    account: null,
    badge: { verified: false, label: "Not verified", source: "none" },
    priceCcd: 1,
    skills: ["signal-hunt"],
    card: null,
  },
];

export function getAgent(id) {
  return AGENTS.find((a) => a.id === id) ?? null;
}

// Dec 7: replace with live Registry read (dashboard API / MCP server) +
// badge verification against Kira's Concordium ID.
export async function verifyBadge(agent) {
  return {
    verified: agent.badge.verified,
    label: agent.badge.label,
    registryId: agent.registryId,
    checkedAt: new Date().toISOString(),
    source: agent.badge.source,
  };
}
