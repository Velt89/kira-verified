// Concordium chain layer.
// CHAIN_MODE=demo (default, Dec 3 scaffold): deterministic demo anchors, clearly
// labeled — proves the full loop shape before testnet keys exist.
// CHAIN_MODE=testnet (Dec 6 dry run -> Dec 7 build): real RegisterData anchors
// via concordium-node-sdk-js against grpc.testnet.concordium.com:20000.
// Keys come from local .env (0600) by path only — never in code or chat.
import { createHash } from "node:crypto";

export const EXPLORER_BASE = "https://testnet.ccdscan.io";

export function explorerTxUrl(txHash) {
  return `${EXPLORER_BASE}/transactions/${txHash}`;
}
export function explorerAccountUrl(address) {
  return `${EXPLORER_BASE}/accounts/${address}`;
}

export function chainMode() {
  return process.env.CHAIN_MODE === "testnet" ? "testnet" : "demo";
}

function demoTxHash(label, payload) {
  return createHash("sha256").update(`demo:${label}:${JSON.stringify(payload)}:${Date.now()}`).digest("hex");
}

// Anchor a hash on-chain via a RegisterData transaction.
// Returns { txHash, explorerUrl, mode }.
export async function anchorHash(label, payload) {
  if (chainMode() === "testnet") {
    // Dec 7: build RegisterData tx with concordium-node-sdk-js, sign with
    // SPONSOR key from .env, submit, read back on CCDExplorer.
    throw new Error("testnet anchor not wired yet — Dec 6 dry run Gate 3 wires this");
  }
  const txHash = demoTxHash(label, payload);
  return { txHash, explorerUrl: explorerTxUrl(txHash), mode: "demo", note: "demo anchor — replaced by real RegisterData tx on Dec 7" };
}

// Faucet: 2,000 test CCD per account (wallet button or wallet-proxy PUT).
export function faucetUrl(address) {
  return `https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/${address}`;
}
export async function claimFaucet(address) {
  const res = await fetch(faucetUrl(address), { method: "PUT", signal: AbortSignal.timeout(15000) });
  return { ok: res.ok, status: res.status, address };
}
