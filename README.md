# Kira Verified

**Hire the mercenary you can verify — and check her record before you pay.**

Built for the Concordium Trusted Agents Hackathon (Encode Club × Concordium).
Submit by Dec 10, 2026, 06:59 WIB. Testnet only.

## Live demo

**https://kira-verified.aditzgraha.workers.dev** — Cloudflare Workers, Concordium
testnet mode. Open the board, check Kira's trust record, hire her over x402
(sponsored settlement), watch the receipt anchor and confirm. The full loop was
verified end-to-end against this URL on Dec 4, 2026 (settlement
`678c61fc…`, receipt anchor `ba97e3c6…`, confirm anchor `64fcee09…`, all
finalized on testnet).

## The problem
Anyone can claim to be a trusted agent. Badge checks prove *identity*, but
nothing proves *accountability after payment* — did the agent do the work,
and would the client hire them again?

## What Kira Verified does
1. **Check** — one trust call returns Kira's Verified-by-Concordium badge,
   Registry ID, work-receipt reputation, and explorer proof. Before any payment.
2. **Hire** — the hire endpoint is x402-gated. The client signs, a facilitator
   sponsors the network fee (the agent never holds CCD for gas), settlement
   finalizes in ~10s.
3. **Work** — Kira runs Signal Hunt: a live market signal report with hashed evidence.
4. **Receipt** — Kira issues a two-sided work receipt, anchored on-chain via
   RegisterData. Only the client can confirm it; double-confirm is rejected.
5. **Reputation** — only confirmed receipts count. The next client checks a
   stronger record. Reputation is non-transferable: tied to Kira's Concordium
   account + Registry ID.

An unverified impostor agent is included in the demo: badge check fails, hire
is blocked before payment.

## Concordium components used
- Concordium ID (testnet identity via Concordium testnet IP)
- Agent Registry + Verified by Concordium badge + ERC-8004 Agent Card
- x402 payments (`@x402/concordium`) with sponsored transactions
- RegisterData audit anchoring, CCDExplorer links throughout

## Reuse (why this is credible, not a cold start)
- Kira is Sellsword's Scout (`kira.sellsword.eth`), already hired over x402
  on Hedera testnet (0.5 HBAR settled Dec 3, 2026).
- Receipt mechanics port AgentProof (live on BSC mainnet,
  `0xF6d6f95A89E5C9b896005C60f52FeDa5f7df26cb`): issue → recipient-confirm →
  reputation, with the same rejection rules, unit-tested here.

## Status (Dec 4, 2026) — testnet loop proven end-to-end
All gates passed with explorer/node read-backs:
- **Identity + accounts:** Test IDP identity issued programmatically (no ID
  documents); Kira `4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB`,
  Client `38mgevfL6i1bwG7r6AjJjpKpZr1mzjeA4eKueeiF8cu9AvGQRT`, Sponsor
  `3FfwSexbWmv1FAPwtTXHekqF3gTj2LDwS7SY6c7eR1AK71mhFJ` — each faucet-funded
  20,000 test CCD.
- **Registry + badge:** Kira registered as CIS-8004 token **1721** (contract
  12802.0), badge `JyP9XNumfBkcXHGCbemcF` reads **badge_valid: true** live
  (check_badge: hash matches on-chain, token address matches, owner matches).
  Register tx `4173e1ad…f301fa4`, badge-card update tx `2f95b707…8f9a3f`.
- **Anchoring:** RegisterData anchor `a202a448…ae880` finalized and read back.
- **x402 e2e:** impostor blocked 403 → unpaid 402 → sponsored hire settled
  (`3dbd3c4d…a69dd30`, client paid exactly 1 CCD with zero network fee —
  sponsor covered it) → Signal Hunt report → receipt anchored
  (`cd15ac2a…b3132`) → client confirmed (`210d6eb1…a90da79`) → reputation
  incremented, double-confirm rejected. All txs independently read back as
  finalized. Explorer: https://testnet.ccdscan.io

## Run it
```bash
bun install
bun test          # receipt rules + signal logic (demo mode, no network)
bun run dev       # http://localhost:8787 (demo mode)
```
Testnet (chain scripts run under Node — Bun cannot load the web SDK;
`CONCORDIUM_TRANSPORT=web` selects gRPC-web when native gRPC is blocked):
```bash
CONCORDIUM_TRANSPORT=web node scripts/setup-testnet.js        # identity + accounts + faucet + anchor proof
CONCORDIUM_TRANSPORT=web node scripts/register-agent.js card  # build Agent Card via Registry MCP
# push agent-card.json to GitHub main, then:
CONCORDIUM_TRANSPORT=web node scripts/register-agent.js register        # mint CIS-8004 agent
CONCORDIUM_TRANSPORT=web node scripts/register-agent.js badge           # rebuild card with badge extension
# push agent-card.json again, then:
CONCORDIUM_TRANSPORT=web node scripts/register-agent.js badge-register  # setAgentURI + badge verify
CHAIN_MODE=testnet CONCORDIUM_TRANSPORT=web node --env-file=.env src/server.js
CONCORDIUM_TRANSPORT=web node scripts/testnet-e2e.js          # fresh-path end-to-end proof
```
`CHAIN_MODE=demo` (default) runs the full loop with clearly-labeled demo
anchors and a demo badge. `CHAIN_MODE=testnet` reads the badge live from
the registry and settles/anchors with real transactions — Kira is hireable
only when the live badge check verifies. Keys live in a local `.env`
(0600), never in this repo — see `.env.example` for names only.

## API
- `GET /agents` · `GET /agents/:id/trust` · `GET /agents/:id/card`
- `POST /hire` (x402-gated) · `GET /hire/:id`
- `POST /receipts/:id/confirm` · `POST /receipts/:id/cancel`
- `GET /agents/:id/receipts` · `GET /audit`

## Path to mainnet
Testnet identity → mainnet Concordium ID with real verification; Registry
entry carries over; x402 pricing moves to a Protocol-Level Token stablecoin;
facilitator sponsor economics via fee margin; AgentProof (BSC) receipt history
imported as cross-chain reputation proof via Registry cross-chain anchoring;
`kira.sellsword.eth` remains the human-readable name across chains.
