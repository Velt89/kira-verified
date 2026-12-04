# Kira Verified

**Hire the mercenary you can verify — and check her record before you pay.**

Built for the Concordium Trusted Agents Hackathon (Encode Club × Concordium).
Submit by Dec 10, 2026, 06:59 WIB. Testnet only.

## Live demo

**https://kira-verified.aditzgraha.workers.dev** — Cloudflare Workers, Concordium
testnet mode. Open the board, check Kira's trust record, hire her over x402
(sponsored settlement), watch the receipt anchor and confirm. Board hires use
a server-held testnet demo client (rate-limited) so the browser flow completes
without a wallet; the x402 API itself accepts any client-signed payment —
production clients sign in their own wallet. The full loop was verified
end-to-end against this URL on Dec 4, 2026 (settlement `678c61fc…`, receipt
anchor `ba97e3c6…`, confirm anchor `64fcee09…`, all finalized on testnet).

## The problem
Anyone can claim to be a trusted agent. Badge checks prove *identity*, but
nothing proves *accountability after payment* — did the agent do the work,
and would the client hire them again?

## What Kira Verified does
1. **Check** — one trust call returns Kira's Verified-by-Concordium badge,
   Registry ID, work-receipt reputation, and explorer proof. Before any payment.
2. **Hire** — the hire endpoint is x402-gated. The client signs, a facilitator
   sponsors the network fee (the client pays exactly the 1 CCD price, zero
   fee), settlement finalizes in ~10s and is verified on-chain before work starts.
3. **Work** — Kira runs Signal Hunt: a live market signal report with hashed evidence.
4. **Receipt** — Kira issues a two-sided work receipt, anchored on-chain via
   RegisterData. Only the client can confirm it; double-confirm is rejected.
5. **Reputation** — only confirmed receipts count. The next client checks a
   stronger record. Every issue, confirm, and cancel is anchored on-chain
   from Kira's account, so the record behind the count is auditable against
   her Registry ID.

An unverified impostor agent is included in the demo: badge check fails, hire
is blocked before payment.

## Concordium components used
- Concordium ID (testnet identity via Concordium testnet IP)
- Agent Registry + Verified by Concordium badge + ERC-8004 Agent Card
- x402 exact-scheme payments with sponsored transactions (self-hosted
  facilitator mirroring the `@x402/concordium` wire shape: sender-signed V1
  sponsored transfer, facilitator adds the sponsor signature, verifies the
  finalized transfer event before work starts)
- RegisterData audit anchoring, CCDExplorer links throughout

## Reuse (why this is credible, not a cold start)
- Kira is Sellsword's Scout (`kira.sellsword.eth`), already hired over x402
  on Hedera testnet (0.5 HBAR settled Dec 3, 2026).
- Receipt mechanics port AgentProof (live on BSC mainnet,
  `0xF6d6f95A89E5C9b896005C60f52FeDa5f7df26cb`): issue → recipient-confirm →
  reputation, with the same rejection rules, unit-tested here.

## Status (Dec 4, 2026) — testnet loop proven end-to-end, bug-hunted

A full bug hunt ran against the live deployment on Dec 4 (fresh-path
endpoint audit, payment-attack tests, receipt-semantics and concurrency
tests, security sweep, claims audit). Findings fixed and re-verified live
(51 assertions, `scripts/bughunt-verify.js`): the board hire flow now
completes through a real server-signed demo payment (it previously sent a
demo header the testnet facilitator rejects); interrupted hires reconcile
to an honest `failed` state with audit entries instead of sitting at
"running"; payment replay/underpay/wrong-payee are rejected before
broadcast; confirm/cancel anchors can no longer report a false failure
after the state change lands; badge verification is uncached and requires
`badge_valid === true` plus owner/URI/token matches; malformed input,
unknown routes, and pagination params return clean JSON errors; board
rendering is XSS-escaped. Post-hunt live proof: board hire settled
`f6ba5720…`, receipt anchored `4d5a1779…`, confirm anchored `741a6a8c…`,
cancel anchored `c700ff74…`, two concurrent hires settled `9e58a503…` +
`02cb97e2…` — all finalized; reputation 4 confirmed / 1 cancelled across
the redeploy (Durable Object continuity verified). Unit tests: 35 pass
(`bun test`). Later Dec 4: CCDScan explorer links switched from
path-style URLs (HTTP 404 on testnet.ccdscan.io) to the canonical
drawer format (`?dentity=transaction&dhash=…` /
`?dentity=account&daddress=…`); stored receipt/audit links are migrated
on read, reputation 5 confirmed / 1 cancelled / 6 issued unchanged
across the redeploy, drawer links verified HTTP 200 live.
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
  finalized. Explorer (CCDScan drawer links):
  https://testnet.ccdscan.io/accounts?dentity=account&daddress=4TGBSRz86UWAJFUvduwNiQeGUpaYyrUG42G8E8wSyYRvfk2gKB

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
- `POST /hire` (x402-gated) · `GET /hire/:id` · `POST /x402/demo-payment` (board demo client, rate-limited)
- `POST /receipts/:id/confirm` · `POST /receipts/:id/cancel`
- `GET /agents/:id/receipts` · `GET /audit`

## Path to mainnet
Testnet identity → mainnet Concordium ID with real verification; Registry
entry carries over; x402 pricing moves to a Protocol-Level Token stablecoin;
facilitator sponsor economics via fee margin; AgentProof (BSC) receipt history
imported as cross-chain reputation proof via Registry cross-chain anchoring;
`kira.sellsword.eth` remains the human-readable name across chains.
