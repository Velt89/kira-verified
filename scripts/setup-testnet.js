// Gate 1 + Gate 3 setup (Dec 4 pull-forward of the Dec 6 dry run).
// Creates a Concordium TESTNET identity via the auto-issuing Test IDP,
// deploys three accounts (Kira / Client / Sponsor) from that identity,
// faucets each with 2,000 test CCD, verifies balances on-chain, then proves
// a real RegisterData anchor read back after finalization.
// Secrets (seed hex, signing keys, identity object) are written ONLY to
// .env / .identity.json with 0600 perms. This script prints public data only.
// Usage: bun run scripts/setup-testnet.js
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { explorerAccountUrl } from "../src/concordium.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(ROOT, ".env");
const IDENTITY_PATH = join(ROOT, ".identity.json");
const WALLET_PROXY = "https://wallet-proxy.testnet.concordium.com";
// Browser-wallet convention (Concordium/concordium-browser-wallet
// background/identity-issuance.ts): redirect_uri is the literal token
// "ConcordiumRedirectToken" and state wraps the request as
// { idObjectRequest }. The IP 400s ("Malformed request") on any other shape.
const REDIRECT_URI = "ConcordiumRedirectToken";

const log = (...a) => console.log("[setup]", ...a);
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
  const body = Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  writeFileSync(ENV_PATH, body, { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600);
}

// Follow the IP issuance flow manually (no browser): the Test IDP
// auto-issues, so redirects/forms resolve without ID documents.
async function runIssuanceFlow(issuanceStart, identityRequest) {
  const params = new URLSearchParams({
    scope: "identity",
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    state: JSON.stringify({ idObjectRequest: identityRequest }),
  });
  let url = `${issuanceStart}?${params.toString()}`;
  for (let hop = 0; hop < 12; hop++) {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30000) });
    const location = res.headers.get("location");
    log(`issuance hop ${hop}: HTTP ${res.status}${location ? " -> redirect" : ""}`);
    if (location) {
      const abs = new URL(location, url).toString();
      if (abs.includes("#code_uri=")) return decodeURIComponent(abs.split("#code_uri=")[1]);
      if (abs.startsWith(REDIRECT_URI)) throw new Error(`IP redirected to callback without code_uri: ${abs}`);
      url = abs;
      continue;
    }
    const text = await res.text();
    if (text.includes("#code_uri=")) return decodeURIComponent(text.split("#code_uri=")[1].split(/["'<\s]/)[0]);
    // HTML form (test IDP attribute form): submit with dummy attributes.
    const formMatch = text.match(/<form[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/i);
    if (formMatch) {
      const action = new URL(formMatch[1] || url, url).toString();
      const fields = new URLSearchParams();
      // Test IDP attribute form (verified Dec 4): selects for sex/countries/
      // idDocType/idDocIssuer, text dates in YYYYMMDD attribute format, and a
      // "fail" checkbox that simulates issuance failure — never submit it.
      const defaults = {
        firstName: "Kira",
        lastName: "Verified",
        sex: "2",
        dob: "19900101",
        countryOfResidence: "ID",
        nationality: "ID",
        idDocNo: "TEST123456",
        idDocIssuer: "ID",
        idDocIssuedAt: "20200101",
        idDocExpiresAt: "20300101",
        nationalIdNo: "1234567890",
        taxIdNo: "1234567890",
        expiry: "2030-01",
      };
      for (const input of formMatch[2].matchAll(/<input[^>]*name="([^"]*)"[^>]*>/gi)) {
        const name = input[1];
        const type = (input[0].match(/type="([^"]*)"/i) || [])[1] || "text";
        if (type === "checkbox") continue; // e.g. the test "fail" toggle
        const valueMatch = input[0].match(/value="([^"]*)"/i);
        if (type === "hidden") fields.set(name, valueMatch ? valueMatch[1] : "");
        else fields.set(name, defaults[name] ?? (valueMatch ? valueMatch[1] : dummyAttr(name)));
      }
      for (const sel of formMatch[2].matchAll(/<select[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/gi)) {
        const name = sel[1];
        const options = [...sel[2].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)<\/option>/gi)];
        let chosen = defaults[name];
        if (name === "idDocType") {
          const passport = options.find((o) => /passport/i.test(o[2]));
          chosen = passport ? passport[1] : options.find((o) => o[1])?.[1];
        } else if (!chosen || !options.some((o) => o[1] === chosen)) {
          chosen = options.find((o) => o[1])?.[1] ?? "";
        }
        fields.set(name, chosen ?? "");
      }
      log(`submitting IP form with ${[...fields.keys()].length} fields`);
      const post = await fetch(action, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: fields.toString(),
        signal: AbortSignal.timeout(30000),
      });
      const postLoc = post.headers.get("location");
      if (postLoc) {
        const abs = new URL(postLoc, action).toString();
        if (abs.includes("#code_uri=")) return decodeURIComponent(abs.split("#code_uri=")[1]);
        url = abs;
        continue;
      }
      const postText = await post.text();
      if (postText.includes("#code_uri=")) return decodeURIComponent(postText.split("#code_uri=")[1].split(/["'<\s]/)[0]);
      throw new Error(`IP form POST returned HTTP ${post.status} without code_uri`);
    }
    throw new Error(`IP issuance stalled at hop ${hop}: HTTP ${res.status}, body starts: ${text.slice(0, 200)}`);
  }
  throw new Error("IP issuance exceeded redirect hops");
}

function dummyAttr(name) {
  const n = name.toLowerCase();
  if (n.includes("first")) return "Kira";
  if (n.includes("last") || n.includes("surname")) return "Verified";
  if (n.includes("dob") || n.includes("birth")) return "1990-01-01";
  if (n.includes("country") || n.includes("nationality")) return "DK";
  if (n.includes("sex") || n.includes("gender")) return "0";
  if (n.includes("id") && n.includes("doc")) return "TEST123456";
  return "test";
}

async function pollIdentityObject(identityUrl) {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(identityUrl, { signal: AbortSignal.timeout(20000) });
    const body = await res.json().catch(() => ({}));
    if (body.status === "done") return body.token.identityObject.value;
    if (body.status === "error") throw new Error(`IP identity error: ${body.detail}`);
    log(`identity pending (${i + 1}/40)…`);
    await sleep(3000);
  }
  throw new Error("identity issuance timed out");
}

async function main() {
  const web = await import("@concordium/web-sdk");
  const node = await import("@concordium/node-sdk");
  const grpc = await import("@grpc/grpc-js");
  // Same transport rules as src/concordium.js getClient(): native gRPC with
  // HTTP proxy disabled (egress proxies refuse CONNECT :20000), or gRPC-web
  // when CONCORDIUM_TRANSPORT=web.
  const client =
    process.env.CONCORDIUM_TRANSPORT === "web"
      ? new web.ConcordiumGRPCWebClient("https://grpc.testnet.concordium.com", 20000)
      : node.createConcordiumClient("grpc.testnet.concordium.com", 20000, grpc.credentials.createSsl(), {
          clientOptions: process.env.CONCORDIUM_GRPC_USE_PROXY === "1" ? {} : { "grpc.enable_http_proxy": 0 },
        });

  // --- Gate 1a: identity ---
  const env = readEnv();
  const seedHex = env.SEED_HEX || randomBytes(64).toString("hex");
  if (!env.SEED_HEX) writeEnv({ SEED_HEX: seedHex });
  const wallet = web.ConcordiumHdWallet.fromHex(seedHex, "Testnet");

  const ips = await (await fetch(`${WALLET_PROXY}/v1/ip_info`)).json();
  const ip = ips.find((x) => x.ipInfo.ipIdentity === 0);
  if (!ip) throw new Error("Test IDP (ipIdentity 0) not found in wallet-proxy ip_info");
  log(`identity provider: ${ip.ipInfo.ipDescription.name} (id 0)`);

  const cryptoParams = await client.getCryptographicParameters();
  const identityIndex = Number(env.IDENTITY_INDEX || 0);
  let identityObject;
  if (existsSync(IDENTITY_PATH)) {
    identityObject = JSON.parse(readFileSync(IDENTITY_PATH, "utf8")).identityObject;
    log("GATE 1a PASS (cached): testnet identity object loaded from .identity.json (0600)");
  } else {
    const arThreshold = Math.min(Object.keys(ip.arsInfos).length - 1, 255);
    const identityRequest = web.createIdentityRequestWithKeys({
      ipInfo: ip.ipInfo,
      arsInfos: ip.arsInfos,
      globalContext: cryptoParams,
      arThreshold,
      idCredSec: wallet.getIdCredSec(0, identityIndex).toString("hex"),
      prfKey: wallet.getPrfKey(0, identityIndex).toString("hex"),
      blindingRandomness: wallet.getSignatureBlindingRandomness(0, identityIndex).toString("hex"),
    });
    log("identity request created; running Test IDP issuance flow…");
    const identityUrl = await runIssuanceFlow(ip.metadata.issuanceStart, identityRequest);
    identityObject = await pollIdentityObject(identityUrl);
    writeFileSync(IDENTITY_PATH, JSON.stringify({ identityObject, ipIdentity: 0, identityIndex }), { mode: 0o600 });
    chmodSync(IDENTITY_PATH, 0o600);
    log("GATE 1a PASS: testnet identity issued by Test IDP (object stored 0600)");
  }

  // --- Gate 1b: three accounts from the identity (credNumber 0/1/2) ---
  const roles = [
    { role: "KIRA", credNumber: 0 },
    { role: "CLIENT", credNumber: 1 },
    { role: "SPONSOR", credNumber: 2 },
  ];
  const accounts = {};
  const alreadyDeployed = roles.every(({ role }) => env[`${role}_ACCOUNT`] && env[`${role}_SIGNING_KEY`]);
  if (alreadyDeployed) {
    for (const { role } of roles) {
      accounts[role] = { address: env[`${role}_ACCOUNT`], signingKey: env[`${role}_SIGNING_KEY`], deployTx: "previously-deployed" };
      log(`${role} account already deployed: ${accounts[role].address}`);
    }
    log("GATE 1b PASS (cached): accounts loaded from .env");
  }
  const attributeKeys = Object.keys(web.AttributesKeys).filter((v) => isNaN(Number(v)));
  for (const { role, credNumber } of alreadyDeployed ? [] : roles) {
    const attributeRandomness = {};
    for (const k of attributeKeys) {
      attributeRandomness[k] = wallet.getAttributeCommitmentRandomness(0, identityIndex, credNumber, web.AttributesKeys[k]).toString("hex");
    }
    const publicKey = wallet.getAccountPublicKey(0, identityIndex, credNumber).toString("hex");
    const expiry = web.TransactionExpiry.fromDate(new Date(Date.now() + 10 * 60 * 1000));
    const payload = web.createCredentialPayloadNoSeed(
      {
        revealedAttributes: [],
        idObject: identityObject,
        globalContext: cryptoParams,
        credNumber,
        ipInfo: ip.ipInfo,
        arsInfos: ip.arsInfos,
        attributeRandomness,
        credentialPublicKeys: { keys: { 0: { schemeId: "Ed25519", verifyKey: publicKey } }, threshold: 1 },
        idCredSec: wallet.getIdCredSec(0, identityIndex).toString("hex"),
        prfKey: wallet.getPrfKey(0, identityIndex).toString("hex"),
        sigRetrievelRandomness: wallet.getSignatureBlindingRandomness(0, identityIndex).toString("hex"),
      },
      expiry,
    );
    const signingKey = wallet.getAccountSigningKey(0, identityIndex, credNumber).toString("hex");
    const signature = await web.signCredentialTransaction(payload, signingKey);
    const address = web.AccountAddress.toBase58(web.getAccountAddress(payload.unsignedCdi.credId));
    // web-sdk v12: sendCredentialDeploymentTransaction takes the serialized
    // payload bytes + expiry (serializeCredentialDeploymentPayload).
    const rawPayload = web.serializeCredentialDeploymentPayload([signature], payload);
    const txHash = await client.sendCredentialDeploymentTransaction(rawPayload, expiry);
    log(`${role} credential deployment sent: ${txHash}`);
    await client.waitForTransactionFinalization(txHash, 180000);
    accounts[role] = { address, signingKey, deployTx: txHash };
    log(`${role} account live: ${address}`);
  }
  writeEnv({
    CHAIN_MODE: "testnet",
    KIRA_ACCOUNT: accounts.KIRA.address,
    KIRA_SIGNING_KEY: accounts.KIRA.signingKey,
    CLIENT_ACCOUNT: accounts.CLIENT.address,
    CLIENT_SIGNING_KEY: accounts.CLIENT.signingKey,
    SPONSOR_ACCOUNT: accounts.SPONSOR.address,
    SPONSOR_SIGNING_KEY: accounts.SPONSOR.signingKey,
  });
  log("GATE 1b PASS: Kira/Client/Sponsor accounts deployed; keys in .env (0600)");

  // --- Gate 1c: faucet + balance read-back ---
  for (const { role } of roles) {
    const { address } = accounts[role];
    let funded = false;
    for (let attempt = 0; attempt < 4 && !funded; attempt++) {
      const res = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${address}`, { method: "PUT", signal: AbortSignal.timeout(20000) });
      log(`${role} faucet attempt ${attempt + 1}: HTTP ${res.status}`);
      for (let i = 0; i < 20; i++) {
        await sleep(5000);
        const info = await client.getAccountInfo(web.AccountAddress.fromBase58(address)).catch(() => null);
        if (info && web.CcdAmount.toMicroCcd(info.accountAmount).toString() !== "0") {
          accounts[role].balanceCcd = web.CcdAmount.toCcd(info.accountAmount).toString();
          funded = true;
          break;
        }
      }
    }
    if (!funded) throw new Error(`${role} faucet did not fund ${address}`);
    log(`${role} balance: ${accounts[role].balanceCcd} CCD — ${explorerAccountUrl(address)}`);
  }
  log("GATE 1 PASS: identity + 3 funded accounts verified on-chain");

  // --- Gate 3: real RegisterData anchor read-back ---
  process.env.CHAIN_MODE = "testnet";
  Object.assign(process.env, readEnv());
  const { sendRegisterData, getClient } = await import("../src/concordium.js");
  const digest = createHash("sha256").update(`kira-verified gate3 ${new Date().toISOString()}`).digest("hex");
  const anchor = await sendRegisterData("KIRA", digest);
  const statusClient = await getClient();
  const status = await statusClient.getBlockItemStatus(web.TransactionHash.fromHexString(anchor.txHash));
  log(`GATE 3 PASS: RegisterData anchor ${anchor.txHash} finalized in block ${anchor.blockHash}; status=${status.status ?? JSON.stringify(status).slice(0, 120)}`);
  log(`explorer: ${anchor.explorerUrl}`);

  const publicRecord = {
    network: "concordium-testnet",
    ipIdentity: 0,
    accounts: Object.fromEntries(
      Object.entries(accounts).map(([role, a]) => [
        role,
        { address: a.address, deployTx: a.deployTx, balanceCcd: a.balanceCcd, explorer: explorerAccountUrl(a.address) },
      ]),
    ),
    gate3Anchor: { txHash: anchor.txHash, explorerUrl: anchor.explorerUrl, anchoredHash: digest },
  };
  console.log(JSON.stringify(publicRecord, null, 2));
}

main().catch((e) => {
  console.error("[setup] FAILED:", e?.message || e);
  if (e?.stack) console.error(e.stack.split("\n").slice(0, 6).join("\n"));
  try {
    console.error("[setup] error detail:", JSON.stringify(e, Object.getOwnPropertyNames(e ?? {})).slice(0, 800));
  } catch {}
  process.exit(1);
});
