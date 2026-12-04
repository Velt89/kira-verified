// Concordium chain layer.
// CHAIN_MODE=demo (default): deterministic demo anchors, clearly labeled —
// proves the full loop shape with zero network dependency (unit tests).
// CHAIN_MODE=testnet: real Concordium testnet integration via
// @concordium/web-sdk + @concordium/node-sdk against
// grpc.testnet.concordium.com:20000. RegisterData anchors, sponsored V1
// transfers for x402 settlement, account reads. Keys come from local .env
// (0600) by env name only — never in code, logs, or chat.
// SDK imports are lazy (dynamic import inside testnet paths) so demo mode
// and unit tests never load the chain SDK.
import { createHash } from "node:crypto";

export const EXPLORER_BASE = "https://testnet.ccdscan.io";
// Read lazily: on Workers, env bindings land in process.env at fetch time,
// after module evaluation.
export function nodeAddress() {
  return process.env.CONCORDIUM_NODE_ADDRESS || "grpc.testnet.concordium.com";
}
export function nodePort() {
  return Number(process.env.CONCORDIUM_NODE_PORT || 20000);
}
export const REGISTRY_INDEXER = "https://agent-registry-indexer.concordium.com";
export const REGISTRY_MCP = "https://agent-registry-mcp.concordium.com";

// CCDScan (testnet.ccdscan.io) uses drawer-style deep links. The
// path-style forms (/transactions/<hash>, /accounts/<address>) return
// HTTP 404 — verified live Dec 4, 2026. Always build links here.
export function explorerTxUrl(txHash) {
  return `${EXPLORER_BASE}/transactions?dentity=transaction&dhash=${encodeURIComponent(txHash)}`;
}
export function explorerAccountUrl(address) {
  return `${EXPLORER_BASE}/accounts?dentity=account&daddress=${encodeURIComponent(address)}`;
}

// Rewrite a legacy path-style CCDScan URL to drawer format. Drawer URLs
// and non-CCDScan values pass through unchanged; null-safe.
export function normalizeExplorerUrl(url) {
  if (typeof url !== "string" || !url) return url;
  const tx = url.match(/\/transactions\/([A-Za-z0-9]+)(?:[?#].*)?$/);
  if (tx && url.includes("ccdscan.io")) return explorerTxUrl(tx[1]);
  const acct = url.match(/\/accounts\/([A-Za-z0-9]+)(?:[?#].*)?$/);
  if (acct && url.includes("ccdscan.io")) return explorerAccountUrl(acct[1]);
  return url;
}

export function chainMode() {
  return process.env.CHAIN_MODE === "testnet" ? "testnet" : "demo";
}

function demoTxHash(label, payload) {
  return createHash("sha256").update(`demo:${label}:${JSON.stringify(payload)}:${Date.now()}`).digest("hex");
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ---------- testnet SDK plumbing (lazy) ----------

let sdkPromise = null;
async function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      // Web transport (Workers/browsers): narrow SDK assembly only —
      // no node-sdk, no grpc-js, no wallet WASM (see src/sdk-web.js).
      if (process.env.CONCORDIUM_TRANSPORT === "web") {
        const { web } = await import("./sdk-web.js");
        return { web };
      }
      const web = await import("@concordium/web-sdk");
      const node = await import("@concordium/node-sdk");
      const grpc = await import("@grpc/grpc-js");
      return { web, node, grpc };
    })();
  }
  return sdkPromise;
}

let clientPromise = null;
export async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const { web, node, grpc } = await loadSdk();
      // CONCORDIUM_TRANSPORT=web -> gRPC-web over HTTPS (same host:port,
      // node serves both). Default native gRPC with the HTTP proxy disabled:
      // sandboxed egress proxies commonly refuse CONNECT to port 20000,
      // which surfaces as "No connection established" in grpc-js.
      if (process.env.CONCORDIUM_TRANSPORT === "web") {
        return new web.ConcordiumGRPCWebClient(`https://${nodeAddress()}`, nodePort());
      }
      const clientOptions =
        process.env.CONCORDIUM_GRPC_USE_PROXY === "1" ? {} : { "grpc.enable_http_proxy": 0 };
      return node.createConcordiumClient(nodeAddress(), nodePort(), grpc.credentials.createSsl(), {
        clientOptions,
      });
    })();
  }
  return clientPromise;
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name} — run scripts/setup-testnet.js first (writes .env 0600)`);
  return v;
}

export function accountEnv(role) {
  // role: KIRA | CLIENT | SPONSOR
  return {
    address: requireEnv(`${role}_ACCOUNT`),
    signingKey: requireEnv(`${role}_SIGNING_KEY`),
  };
}

async function signerFor(role) {
  const { web } = await loadSdk();
  return web.buildBasicAccountSigner(accountEnv(role).signingKey);
}

async function nextNonce(client, web, address) {
  const res = await client.getNextAccountNonce(web.AccountAddress.fromBase58(address));
  // NextAccountNonce: { nonce: SequenceNumber, allFinal: boolean }
  return res.nonce;
}

async function broadcastFinalized(client, web, finalizedTx) {
  const raw = web.Transaction.serializeBlockItem(finalizedTx);
  const response = await client.client
    .sendBlockItem({ blockItem: { oneofKind: "rawBlockItem", rawBlockItem: raw } })
    .response;
  const txHash = Buffer.from(response.value).toString("hex");
  return txHash;
}

export async function waitFinalized(client, txHash, timeoutMs = 120000) {
  const { web } = await loadSdk();
  const hash = typeof txHash === "string" ? web.TransactionHash.fromHexString(txHash) : txHash;
  const summary = await client.waitForTransactionFinalization(hash, timeoutMs);
  const s = summary.summary;
  if (s && s.transactionType === "failed") {
    throw new Error(`transaction ${txHash} rejected on-chain: ${JSON.stringify(s.rejectReason)}`);
  }
  return {
    ...summary,
    blockHash: summary.blockHash ? web.BlockHash.toHexString(summary.blockHash) : summary.blockHash,
  };
}

function expiryFromNow(web, minutes = 10) {
  return web.TransactionExpiry.fromDate(new Date(Date.now() + minutes * 60 * 1000));
}

// Serialize RegisterData sends within this isolate: parallel anchors would
// otherwise race on the account nonce (two sends fetching the same nonce,
// one rejected). Each send waits for finalization before the next starts.
let anchorQueue = Promise.resolve();
function withAnchorLock(fn) {
  const run = anchorQueue.then(fn, fn);
  anchorQueue = run.catch(() => {});
  return run;
}

// Send a RegisterData tx anchoring `dataHex` (<=256 bytes) from `role`'s
// account. Returns { txHash, explorerUrl, blockHash } after finalization.
// One retry with a fresh nonce covers cross-isolate nonce races.
export async function sendRegisterData(role, dataHex) {
  return withAnchorLock(async () => {
    const { web } = await loadSdk();
    const client = await getClient();
    const { address } = accountEnv(role);
    const sender = web.AccountAddress.fromBase58(address);
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const nonce = await nextNonce(client, web, address);
        const data = new web.DataBlob(Uint8Array.from(Buffer.from(dataHex, "hex")).buffer);
        const signable = web.Transaction.registerData({ data })
          .addMetadata({ sender, nonce, expiry: expiryFromNow(web) })
          .build();
        const finalized = await web.Transaction.signAndFinalize(signable, await signerFor(role));
        const txHash = await broadcastFinalized(client, web, finalized);
        const summary = await waitFinalized(client, txHash);
        return { txHash, explorerUrl: explorerTxUrl(txHash), blockHash: summary.blockHash };
      } catch (e) {
        lastError = e;
        if (!/nonce|sequence|already|rejected/i.test(e.message)) throw e;
      }
    }
    throw lastError;
  });
}

// Anchor a hash on-chain via a RegisterData transaction.
// Returns { txHash, explorerUrl, mode }.
export async function anchorHash(label, payload) {
  if (chainMode() === "testnet") {
    const digest = sha256Hex(`${label}:${JSON.stringify(payload)}`);
    const { txHash, explorerUrl, blockHash } = await sendRegisterData("KIRA", digest);
    return { txHash, explorerUrl, mode: "testnet", anchoredHash: digest, blockHash };
  }
  const txHash = demoTxHash(label, payload);
  return { txHash, explorerUrl: explorerTxUrl(txHash), mode: "demo", note: "demo anchor — real RegisterData tx in CHAIN_MODE=testnet" };
}

// ---------- x402 sponsored transfer (exact scheme shape) ----------

// Client side: build a V1 sponsored transfer (sender signs, sponsor slot
// left for the facilitator), return base64 signable JSON for x-payment.
export async function buildSponsoredPayment({ fromRole = "CLIENT", toAddress, amountCcd, sponsorAddress }) {
  const { web } = await loadSdk();
  const client = await getClient();
  const { address } = accountEnv(fromRole);
  const sender = web.AccountAddress.fromBase58(address);
  const nonce = await nextNonce(client, web, address);
  const signable = web.Transaction.transfer({
    toAddress: web.AccountAddress.fromBase58(toAddress),
    amount: web.CcdAmount.fromCcd(amountCcd),
  })
    .addSponsor(web.AccountAddress.fromBase58(sponsorAddress))
    .addMetadata({ sender, nonce, expiry: expiryFromNow(web) })
    .build();
  const signed = await web.Transaction.sign(signable, await signerFor(fromRole));
  // toJSONString serializes the signable (roundtrips via signableFromJSON;
  // builder toJSON carries BigInts and breaks JSON.stringify).
  return Buffer.from(web.Transaction.toJSONString(signed), "utf8").toString("base64");
}

// Facilitator side: verify the client-signed sponsored transfer matches the
// requirements, add the sponsor signature, broadcast, wait for finalization,
// and verify the finalized events carry the expected transfer.
export async function settleSponsoredPayment(paymentB64, { expectedTo, expectedAmountCcd, expectedFrom }) {
  const { web } = await loadSdk();
  const client = await getClient();
  let signable;
  try {
    signable = web.Transaction.signableFromJSON(JSON.parse(Buffer.from(paymentB64, "base64").toString("utf8")));
  } catch {
    throw new Error("invalid x-payment payload (expected base64 signable transaction)");
  }
  if (signable.version !== 1) throw new Error("payment must be a V1 sponsored transaction");
  const payload = signable.payload;
  // AccountTransactionType.SimpleTransfer === 3 in the v12 signable payload.
  if (!payload || (payload.type !== 3 && payload.type !== "SimpleTransfer") || !payload.toAddress || !payload.amount) {
    throw new Error("payment payload is not a simple transfer");
  }
  const to = web.AccountAddress.toBase58(payload.toAddress);
  if (to !== expectedTo) throw new Error(`payment recipient mismatch: got ${to}`);
  const amountMicro = web.CcdAmount.toMicroCcd(payload.amount);
  const expectedMicro = web.CcdAmount.ccdToMicroCcd(expectedAmountCcd);
  if (amountMicro.toString() !== expectedMicro.toString()) {
    throw new Error(`payment amount mismatch: got ${amountMicro} microCCD`);
  }
  const from = web.AccountAddress.toBase58(signable.header.sender);
  if (expectedFrom && from !== expectedFrom) throw new Error(`payment sender mismatch: got ${from}`);
  const sponsorAddress = accountEnv("SPONSOR").address;
  const namedSponsor = signable.header.sponsor?.account
    ? web.AccountAddress.toBase58(signable.header.sponsor.account)
    : null;
  if (namedSponsor !== sponsorAddress) throw new Error("payment does not name this facilitator as sponsor");

  // Reject expired payments before touching the chain.
  try {
    const expiryDate = web.TransactionExpiry.toDate(signable.header.expiry);
    if (expiryDate.getTime() <= Date.now()) throw new Error("payment expired");
  } catch (e) {
    if (e.message === "payment expired") throw e;
    // Expiry shape unexpected — the chain remains the final arbiter.
  }

  // Verify the sender signature against on-chain account info before sponsoring.
  const accountInfo = await client.getAccountInfo(web.AccountAddress.fromBase58(from));
  // Replay / nonce-gap guard: the payment nonce must be the account's next
  // nonce. A settled payment's nonce is consumed, so a replayed x-payment
  // is rejected here instead of double-settling.
  try {
    const paymentNonce = BigInt(signable.header.nonce.toString());
    const accountNonce = BigInt(accountInfo.accountNonce.toString());
    if (paymentNonce < accountNonce) throw new Error("payment nonce already used (replay rejected)");
    if (paymentNonce > accountNonce) throw new Error("payment nonce gap (stale or out-of-order payment)");
  } catch (e) {
    if (/replay|nonce gap/.test(e.message)) throw e;
  }
  const sigOk = await web.Transaction.verifySignature(
    signable,
    signable.signatures.sender,
    accountInfo,
  );
  if (!sigOk) throw new Error("payment sender signature invalid");

  const sponsored = await web.Transaction.sponsor(signable, await signerFor("SPONSOR"));
  const finalized = web.Transaction.finalize(sponsored);
  const txHash = await broadcastFinalized(client, web, finalized);
  let summary;
  try {
    summary = await waitFinalized(client, txHash);
  } catch (e) {
    // Broadcast succeeded but finalization is unconfirmed: the payment may
    // still land. Surface the txHash so the caller can record a
    // settlement-pending hire instead of silently losing a paid hire.
    const status = await client
      .getBlockItemStatus(web.TransactionHash.fromHexString(txHash))
      .catch(() => null);
    if (status?.status === "finalized" && status.outcome) {
      summary = {
        ...status.outcome,
        blockHash: status.outcome.blockHash ? web.BlockHash.toHexString(status.outcome.blockHash) : status.outcome.blockHash,
      };
    } else {
      const err = new Error(`settlement broadcast but finalization unconfirmed: ${e.message}`);
      err.txHash = txHash;
      err.settlementUnknown = true;
      throw err;
    }
  }
  // Transfer summaries carry `transfer: {tag:"Transferred", amount, to}`
  // (verified live Dec 4); contract summaries carry events instead.
  const s = summary.summary ?? {};
  const transferEvent =
    s.transfer?.tag === "Transferred"
      ? s.transfer
      : (s.events ?? []).find((e) => e.tag === "Transferred" || e.type === "Transferred");
  if (!transferEvent) throw new Error(`settlement ${txHash} finalized without a transfer event`);
  const evTo = transferEvent.to ? web.AccountAddress.toBase58(transferEvent.to) : null;
  if (evTo && evTo !== expectedTo) throw new Error(`settlement transfer recipient mismatch: ${evTo}`);
  if (transferEvent.amount != null) {
    const evMicro =
      typeof transferEvent.amount === "object"
        ? web.CcdAmount.toMicroCcd(transferEvent.amount).toString()
        : transferEvent.amount.toString();
    if (evMicro !== expectedMicro.toString()) {
      throw new Error(`settlement transfer amount mismatch: ${evMicro} microCCD`);
    }
  }
  return {
    txHash,
    explorerUrl: explorerTxUrl(txHash),
    amount: expectedAmountCcd,
    asset: "CCD",
    sponsored: true,
    sponsor: sponsorAddress,
    from,
    to,
    blockHash: summary.blockHash,
    mode: "testnet",
  };
}

// ---------- account reads ----------

export async function getAccountBalance(address) {
  const { web } = await loadSdk();
  const client = await getClient();
  const info = await client.getAccountInfo(web.AccountAddress.fromBase58(address));
  return {
    address,
    balanceMicroCcd: web.CcdAmount.toMicroCcd(info.accountAmount).toString(),
    balanceCcd: web.CcdAmount.toCcd(info.accountAmount).toString(),
    nonce: info.accountNonce?.toString(),
    explorerUrl: explorerAccountUrl(address),
  };
}

// Faucet: 2,000 test CCD per account (wallet button or wallet-proxy PUT).
export function faucetUrl(address) {
  return `https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/${address}`;
}
export async function claimFaucet(address) {
  const res = await fetch(faucetUrl(address), { method: "PUT", signal: AbortSignal.timeout(15000) });
  return { ok: res.ok, status: res.status, address };
}
