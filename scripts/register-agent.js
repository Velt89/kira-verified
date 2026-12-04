// Gate 2 — register Kira in the Concordium Agent Registry (CIS-8004, testnet).
// Two phases because the Agent Card must be hosted at a public URL serving
// exact bytes before the on-chain hash can match:
//   bun run scripts/register-agent.js card      -> build card via MCP, write
//                                                  agent-card.json, print hash
//   (push agent-card.json to GitHub main)
//   bun run scripts/register-agent.js register  -> build_register via MCP,
//                                                  sign+submit with Kira's
//                                                  account, read token_id back,
//                                                  verify card + badge live
// MCP service holds no keys; every payload is signed locally with
// KIRA_SIGNING_KEY from .env (0600). Prints public data only.
import { readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { explorerTxUrl } from "../src/concordium.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(ROOT, ".env");
const CARD_PATH = join(ROOT, "agent-card.json");
const CARD_URL = "https://raw.githubusercontent.com/Velt89/kira-verified/main/agent-card.json";
const MCP_URL = "https://agent-registry-mcp.concordium.com/mcp";
const INDEXER = "https://agent-registry-indexer.concordium.com";

const log = (...a) => console.log("[register]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEnv() {
  const out = {};
  if (existsSync(ENV_PATH)) {
    for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  }
  return out;
}
function writeEnv(vars) {
  const merged = { ...readEnv(), ...vars };
  writeFileSync(ENV_PATH, Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600);
}

// Minimal streamable-HTTP MCP client: initialize (capture session), then tools/call.
let sessionId = null;
let rpcId = 0;
async function mcpCall(method, params) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(60000),
  });
  sessionId = res.headers.get("mcp-session-id") || sessionId;
  const text = await res.text();
  // Streamable HTTP may answer as SSE; extract the JSON-RPC payload.
  const jsonText = text.startsWith("event:") || text.includes("data:")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")
    : text;
  const body = JSON.parse(jsonText);
  if (body.error) throw new Error(`MCP ${method} error: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function tool(name, args) {
  if (!sessionId) {
    await mcpCall("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "kira-verified", version: "0.1.0" },
    });
    await fetch(MCP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(30000),
    }).catch(() => {});
  }
  const result = await mcpCall("tools/call", { name, arguments: args });
  const text = result?.content?.find((c) => c.type === "text")?.text;
  if (result?.isError) throw new Error(`MCP tool ${name} failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function phaseCard() {
  const env = readEnv();
  if (!env.KIRA_ACCOUNT) throw new Error("KIRA_ACCOUNT missing — run scripts/setup-testnet.js first");
  const info = await tool("contract_info", { network: "testnet" });
  log("contract_info:", JSON.stringify(info).slice(0, 600));
  const built = await tool("build_agent_card", {
    network: "testnet",
    name: "Kira",
    description:
      "Sellsword's Scout, Verified on Concordium. Hire her for Signal Hunt market reports — check her badge and work-receipt reputation before you pay.",
    skills: [
      {
        id: "signal-hunt",
        name: "Signal Hunt",
        description: "Live market signal report (BTC direction, 24h change, range) with hashed evidence the client can verify.",
        tags: ["market-data", "signal", "x402"],
      },
    ],
    owner_account: env.KIRA_ACCOUNT,
    agent_uri: CARD_URL,
  });
  log("build_agent_card keys:", typeof built === "object" ? Object.keys(built).join(",") : typeof built);
  const cardJson = typeof built === "string" ? built : built.agent_card_json ?? built.card_json ?? built.card ?? built.json;
  const hash = built.metadata_hash_hex ?? built.card_hash_hex ?? built.sha256 ?? built.hash;
  if (!cardJson) throw new Error(`build_agent_card returned no card JSON: ${JSON.stringify(built).slice(0, 400)}`);
  const bytes = typeof cardJson === "string" ? cardJson : JSON.stringify(cardJson);
  writeFileSync(CARD_PATH, bytes);
  const localHash = createHash("sha256").update(bytes).digest("hex");
  log(`agent-card.json written (${bytes.length} bytes); MCP hash=${hash}; local sha256=${localHash}`);
  if (hash && hash !== localHash) throw new Error("card hash mismatch between MCP and local bytes — do not register");
  writeEnv({ KIRA_CARD_HASH: localHash });
  log("NEXT: push agent-card.json to GitHub main, then run: bun run scripts/register-agent.js register");
}

async function submitContractUpdate({ contractIndex, contractSubindex = 0, receiveName, paramHex, maxEnergy = 200000 }) {
  Object.assign(process.env, readEnv());
  const web = await import("@concordium/web-sdk");
  const { getClient, accountEnv, waitFinalized } = await import("../src/concordium.js");
  const client = await getClient();
  const { address, signingKey } = accountEnv("KIRA");
  const sender = web.AccountAddress.fromBase58(address);
  const nonce = (await client.getNextAccountNonce(sender)).nonce;
  const signable = web.Transaction.updateContract(
    {
      amount: web.CcdAmount.zero(),
      address: web.ContractAddress.create(contractIndex, contractSubindex),
      receiveName: web.ReceiveName.fromString(receiveName),
      message: web.Parameter.fromHexString(paramHex),
    },
    web.Energy.create(maxEnergy),
  )
    .addMetadata({ sender, nonce, expiry: web.TransactionExpiry.fromDate(new Date(Date.now() + 10 * 60 * 1000)) })
    .build();
  const finalized = await web.Transaction.signAndFinalize(signable, web.buildBasicAccountSigner(signingKey));
  const raw = web.Transaction.serializeBlockItem(finalized);
  const response = await client.client.sendBlockItem({ blockItem: { oneofKind: "rawBlockItem", rawBlockItem: raw } }).response;
  const txHash = Buffer.from(response.value).toString("hex");
  const summary = await waitFinalized(client, txHash, 180000);
  return { txHash, summary };
}

function findTokenId(summary) {
  const events = summary.summary?.events ?? [];
  for (const e of events) {
    const s = JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const m = s.match(/"tokenId":\s*"?(\d+)"?/) || s.match(/"token_id":\s*"?(\d+)"?/);
    if (m) return m[1];
  }
  return null;
}

async function existingTokenId(ownerAccount) {
  const res = await tool("agents_by_owner", { network: "testnet", owner_account: ownerAccount, limit: 5 }).catch(() => null);
  const agents = res?.agents ?? res?.items ?? (Array.isArray(res) ? res : []);
  const mine = agents.find((a) => JSON.stringify(a).includes("kira-verified")) ?? agents[0];
  return mine?.token_id?.toString() ?? mine?.tokenId?.toString() ?? null;
}

async function phaseRegister() {
  const env = readEnv();
  if (!env.KIRA_ACCOUNT || !env.KIRA_CARD_HASH) throw new Error("run the card phase + GitHub push first");
  // Confirm the hosted card serves exact bytes with matching hash.
  const hosted = await (await fetch(CARD_URL, { signal: AbortSignal.timeout(20000) })).text();
  const hostedHash = createHash("sha256").update(hosted).digest("hex");
  if (hostedHash !== env.KIRA_CARD_HASH) throw new Error(`hosted card hash ${hostedHash} != expected ${env.KIRA_CARD_HASH} — push agent-card.json first`);
  log("hosted card hash matches; registering…");

  const info = await tool("contract_info", { network: "testnet" });
  log("contract_info:", JSON.stringify(info).slice(0, 600));
  const built = await tool("build_register", {
    network: "testnet",
    agent_uri: CARD_URL,
    metadata_hash_hex: env.KIRA_CARD_HASH,
    sender: env.KIRA_ACCOUNT,
  });
  log("build_register:", JSON.stringify(built).slice(0, 800));
  const paramHex = built.hex ?? built.payload_hex ?? built.parameter_hex;
  const contract = built.contract_address ?? built.contract ?? info.cis8004_contract ?? {};
  const contractIndex = built.contract_index ?? contract.index ?? contract.contract_index;
  const contractSubindex = built.contract_subindex ?? contract.subindex ?? 0;
  const receiveName = built.receive_name ?? built.entrypoint ?? "CIS-8004.register";
  if (!paramHex || contractIndex == null) throw new Error("build_register result missing payload/contract — inspect log above");

  // Idempotency: a prior run may have finalized registration already.
  let txHash = env.KIRA_REGISTER_TX || null;
  let tokenId = env.KIRA_TOKEN_ID || (await existingTokenId(env.KIRA_ACCOUNT));
  if (tokenId) {
    log(`existing registration found: token_id=${tokenId} — skipping duplicate register tx`);
  } else {
    const submitted = await submitContractUpdate({ contractIndex, contractSubindex, receiveName, paramHex });
    txHash = submitted.txHash;
    log(`register tx finalized: ${txHash} — ${explorerTxUrl(txHash)}`);
    tokenId = findTokenId(submitted.summary);
  }
  if (!tokenId) {
    // Fall back to indexer: newest agent owned by Kira.
    for (let i = 0; i < 12 && !tokenId; i++) {
      await sleep(5000);
      const res = await fetch(`${INDEXER}/agents?network=testnet&owner=${env.KIRA_ACCOUNT}&limit=5`).catch(() => null);
      const body = res ? await res.json().catch(() => ({})) : {};
      tokenId = body.agents?.[0]?.token_id?.toString();
    }
  }
  if (!tokenId) throw new Error("registration finalized but token_id not found in events/indexer yet — re-run verify later");
  log(`Kira registered: token_id=${tokenId}`);

  // Badge address + live verification (MCP schemas verified Dec 4:
  // token_address(contract_index, token_id) -> get_badge_json(token_address),
  // check_badge(id), check_account_badges(owner_account)).
  const tokenAddr = await tool("token_address", {
    contract_index: Number(contractIndex),
    contract_subindex: Number(contractSubindex),
    token_id: Number(tokenId),
  }).catch((e) => ({ error: e.message }));
  log("token_address:", JSON.stringify(tokenAddr).slice(0, 400));
  const badgeAddress =
    (typeof tokenAddr === "string" ? tokenAddr : tokenAddr.token_address ?? tokenAddr.address ?? tokenAddr.badge) || null;
  if (badgeAddress) {
    const badgeInfo = await tool("get_badge_json", { network: "testnet", token_address: badgeAddress }).catch((e) => ({ error: e.message }));
    log("get_badge_json:", JSON.stringify(badgeInfo).slice(0, 600));
    const check = await tool("check_badge", { network: "testnet", id: badgeAddress }).catch((e) => ({ error: e.message }));
    log("check_badge:", JSON.stringify(check).slice(0, 400));
  }
  const accountBadges = await tool("check_account_badges", { network: "testnet", owner_account: env.KIRA_ACCOUNT }).catch((e) => ({ error: e.message }));
  log("check_account_badges:", JSON.stringify(accountBadges).slice(0, 600));
  const verify = await tool("verify_agent_card", { network: "testnet", token_id: Number(tokenId), fetch: true }).catch((e) => ({ error: e.message }));
  log("verify_agent_card:", JSON.stringify(verify).slice(0, 400));
  writeEnv({
    KIRA_TOKEN_ID: String(tokenId),
    ...(txHash ? { KIRA_REGISTER_TX: txHash } : {}),
    ...(badgeAddress ? { KIRA_BADGE: badgeAddress } : {}),
  });
  log(`GATE 2 RESULT: token_id=${tokenId} badge=${badgeAddress ?? "pending get_badge_json"} registerTx=${txHash}`);
}

// Badge phase: rebuild the card WITH the concordium-badge extension
// (build_agent_badge), write exact bytes, update the expected hash.
// Then push agent-card.json to GitHub and run the badge-register phase.
async function phaseBadge() {
  const env = readEnv();
  if (!env.KIRA_TOKEN_ID) throw new Error("KIRA_TOKEN_ID missing — register first");
  const built = await tool("build_agent_badge", {
    network: "testnet",
    card_url: CARD_URL,
    owner_account: env.KIRA_ACCOUNT,
    token_id: Number(env.KIRA_TOKEN_ID),
  });
  const cardJson = built.agent_card_json ?? built.card_json;
  if (!cardJson) throw new Error(`build_agent_badge returned no card: ${JSON.stringify(built).slice(0, 300)}`);
  const bytes = typeof cardJson === "string" ? cardJson : JSON.stringify(cardJson);
  writeFileSync(CARD_PATH, bytes);
  const localHash = createHash("sha256").update(bytes).digest("hex");
  log(`badge card written (${bytes.length} bytes); MCP hash=${built.metadata_hash_hex}; local sha256=${localHash}`);
  if (built.metadata_hash_hex && built.metadata_hash_hex !== localHash) throw new Error("badge card hash mismatch — do not register");
  writeEnv({ KIRA_CARD_HASH: localHash });
  log("NEXT: push agent-card.json to GitHub main, then run: node scripts/register-agent.js badge-register");
}

// Badge-register phase: point the on-chain agent_uri at the badge-extended
// card (build_set_agent_uri), submit, verify the badge reads valid.
async function phaseBadgeRegister() {
  const env = readEnv();
  if (!env.KIRA_TOKEN_ID || !env.KIRA_CARD_HASH) throw new Error("run the badge phase + GitHub push first");
  const hosted = await (await fetch(CARD_URL, { signal: AbortSignal.timeout(20000) })).text();
  const hostedHash = createHash("sha256").update(hosted).digest("hex");
  if (hostedHash !== env.KIRA_CARD_HASH) throw new Error(`hosted badge card hash ${hostedHash} != expected ${env.KIRA_CARD_HASH} — push agent-card.json first`);
  log("hosted badge card hash matches; updating agent_uri…");
  const built = await tool("build_set_agent_uri", {
    network: "testnet",
    token_id: Number(env.KIRA_TOKEN_ID),
    agent_uri: CARD_URL,
    metadata_hash_hex: env.KIRA_CARD_HASH,
    sender: env.KIRA_ACCOUNT,
  });
  log("build_set_agent_uri:", JSON.stringify(built).slice(0, 600));
  const paramHex = built.parameter_hex ?? built.hex ?? built.payload_hex;
  const contract = built.contract_address ?? {};
  const contractIndex = built.contract_index ?? contract.index;
  const contractSubindex = built.contract_subindex ?? contract.subindex ?? 0;
  const receiveName = built.receive_name ?? "CIS-8004.setAgentUri";
  if (!paramHex || contractIndex == null) throw new Error("build_set_agent_uri result missing payload/contract — inspect log above");
  const { txHash } = await submitContractUpdate({ contractIndex, contractSubindex, receiveName, paramHex });
  log(`setAgentUri tx finalized: ${txHash} — ${explorerTxUrl(txHash)}`);
  await sleep(5000);
  const check = await tool("check_badge", { network: "testnet", id: env.KIRA_BADGE }).catch((e) => ({ error: e.message }));
  log("check_badge:", JSON.stringify(check).slice(0, 600));
  const accountBadges = await tool("check_account_badges", { network: "testnet", owner_account: env.KIRA_ACCOUNT }).catch((e) => ({ error: e.message }));
  log("check_account_badges:", JSON.stringify(accountBadges).slice(0, 800));
  writeEnv({ KIRA_BADGE_TX: txHash });
  log(`GATE 2 BADGE RESULT: token_id=${env.KIRA_TOKEN_ID} badge=${env.KIRA_BADGE} setAgentUriTx=${txHash}`);
}

const phase = process.argv[2] || "card";
const phases = { card: phaseCard, register: phaseRegister, badge: phaseBadge, "badge-register": phaseBadgeRegister };
(phases[phase] || phaseCard)().catch((e) => {
  console.error("[register] FAILED:", e.message);
  process.exit(1);
});
