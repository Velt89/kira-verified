# Kira Verified

**Hire the mercenary you can verify — and check her record before you pay.**

Built for the Concordium Trusted Agents Hackathon (Encode Club × Concordium).
Submit by Dec 10, 2026, 06:59 WIB. Testnet only.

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

## Run it
```bash
bun install
bun test          # receipt rules + signal logic
bun run dev       # http://localhost:8787
```
`CHAIN_MODE=demo` (default) runs the full loop with clearly-labeled demo
anchors. `CHAIN_MODE=testnet` (Dec 7 build) wires real RegisterData anchors,
Registry reads, and the x402 facilitator. Keys live in a local `.env` (0600),
never in this repo — see `.env.example` for names only.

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
