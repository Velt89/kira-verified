// Dec 6 dry run gates (see DRYRUN-DEC6.md). Read-only checks + faucet claim
// for a user-supplied testnet address. No signing keys in this script.
// Usage: bun run scripts/dryrun.js [testnetAddress]
import { faucetUrl, explorerAccountUrl } from "../src/concordium.js";

const address = process.argv[2];
console.log("Gate 1 — identity + faucet");
if (!address) {
  console.log("  No address supplied. Create a testnet identity in Concordium Wallet for Web");
  console.log("  (Concordium testnet IP, no ID documents), then re-run with the account address.");
  console.log("  Faucet: wallet button or PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address>");
} else {
  console.log(`  Claiming faucet for ${address} …`);
  const res = await fetch(faucetUrl(address), { method: "PUT", signal: AbortSignal.timeout(15000) });
  console.log(`  Faucet response: HTTP ${res.status} — verify 2,000 test CCD at ${explorerAccountUrl(address)}`);
}
console.log("Gate 2 — Agent Registry read: open the Registry dashboard, read an existing");
console.log("  agent + badge, walk Kira's registration fields (submit on Dec 7).");
console.log("Gate 3 — RegisterData anchor read-back: wired Dec 7 in src/concordium.js");
console.log("  (CHAIN_MODE=testnet). Demo-mode anchor shape is already proven by tests.");
