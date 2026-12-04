// ONE batched deploy run for Kira Verified on Cloudflare Workers.
// Designed for approval-card economy: every external step happens inside
// this single script invocation, and Cloudflare API operations are packed
// into as few connector `execute` calls as the 128 KiB argv cap allows.
//
// Phases:
//   A. Stage gzipped bundle in a temp KV namespace (one execute call per
//      ~88 KB chunk — the argv cap makes this the card-count floor), then
//      ONE combined execute: assemble + upload Worker (DO binding +
//      migration + plain vars) + set secrets + enable workers.dev
//      subdomain + delete staging namespace.
//   B. Verify live endpoints (health / trust / board HTML).
//   C. Live hire e2e against the public URL + independent tx read-backs.
//   D. Update README + results file (local writes).
//   E. GitHub snapshot push + read-back verification.
// Secrets are read from .env at runtime and never logged.
// Usage: node scripts/deploy-all.js
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = join(ROOT, "dist-min/worker.js");
const SCRIPT = "kira-verified";
const CHUNK = 88_000; // raw gz bytes per call; b64 stays < 128 KiB argv cap
const ACCOUNT_ID = "c116ba8dd1005f4e723a22b00cb36870";
const CHILD_ENV = (() => {
  const keep = ["PATH", "HOME", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "LANG"];
  const env = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
})();

const log = (...a) => console.log("[deploy-all]", ...a);

function loadEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) throw new Error(".env missing");
  const env = {};
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function cfExecute(code, label) {
  const res = spawnSync("/opt/hatch/bin/cloudflare", ["execute", "--arguments-json", JSON.stringify({ code })], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
    env: CHILD_ENV,
  });
  if (res.status !== 0) {
    throw new Error(`${label}: CLI failed status=${res.status} signal=${res.signal ?? ""} err=${res.error?.message ?? ""} out=${(res.stderr || res.stdout || "").slice(0, 400)}`);
  }
  const out = JSON.parse(res.stdout);
  if (out.isError) throw new Error(`${label}: ${JSON.stringify(out).slice(0, 600)}`);
  const text = out.content?.find((c) => c.type === "text")?.text ?? "";
  try { return JSON.parse(text); } catch { return text; }
}

function gh(args, label) {
  const res = spawnSync("/opt/hatch/bin/github", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 300_000, env: CHILD_ENV });
  if (res.status !== 0) throw new Error(`${label}: exit ${res.status}: ${(res.stderr || res.stdout || "").slice(0, 500)}`);
  return JSON.parse(res.stdout);
}

// Wrangler mode (CF_DEPLOY_MODE=wrangler + CLOUDFLARE_API_TOKEN in env):
// one `wrangler deploy` + two `wrangler secret put` calls replace the 28
// KV-staging connector calls — the low-approval-card route. The token is
// read from the process env only and never logged.
function wranglerDeploy(env) {
  if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("wrangler mode needs CLOUDFLARE_API_TOKEN in env");
  const plainVars = {
    CHAIN_MODE: "testnet",
    CONCORDIUM_TRANSPORT: "web",
    KIRA_ACCOUNT: env.KIRA_ACCOUNT,
    SPONSOR_ACCOUNT: env.SPONSOR_ACCOUNT,
    KIRA_TOKEN_ID: env.KIRA_TOKEN_ID,
    KIRA_BADGE: env.KIRA_BADGE,
    ...(env.KIRA_CARD_HASH ? { KIRA_CARD_HASH: env.KIRA_CARD_HASH } : {}),
  };
  const varArgs = Object.entries(plainVars).flatMap(([k, v]) => ["--var", `${k}:${v}`]);
  const deploy = spawnSync("npx", ["wrangler", "deploy", "--minify", ...varArgs], {
    cwd: ROOT, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...CHILD_ENV, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });
  process.stdout.write(deploy.stdout || "");
  if (deploy.status !== 0) throw new Error(`wrangler deploy failed: ${(deploy.stderr || "").slice(0, 600)}`);
  const urlMatch = (deploy.stdout || "").match(/https:\/\/kira-verified\.[^\s]+\.workers\.dev/);
  if (!urlMatch) throw new Error("wrangler deploy output missing workers.dev URL");
  for (const name of ["KIRA_SIGNING_KEY", "SPONSOR_SIGNING_KEY"]) {
    const put = spawnSync("npx", ["wrangler", "secret", "put", name], {
      cwd: ROOT, encoding: "utf8", timeout: 180_000, input: env[name],
      env: { ...CHILD_ENV, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
    });
    if (put.status !== 0) throw new Error(`wrangler secret put ${name} failed: ${(put.stderr || "").slice(0, 300)}`);
    log(`secret set: ${name}`);
  }
  // Secrets take effect on new deployments; redeploy once so the live
  // version carries them.
  const redeploy = spawnSync("npx", ["wrangler", "deploy", "--minify", ...varArgs], {
    cwd: ROOT, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...CHILD_ENV, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });
  if (redeploy.status !== 0) throw new Error(`wrangler redeploy failed: ${(redeploy.stderr || "").slice(0, 600)}`);
  return { workerUrl: urlMatch[0], workerId: null, etag: null, bundleBytes: readFileSync(BUNDLE).length };
}

async function main() {
  const env = loadEnv();
  for (const k of ["KIRA_ACCOUNT", "KIRA_SIGNING_KEY", "SPONSOR_ACCOUNT", "SPONSOR_SIGNING_KEY", "KIRA_TOKEN_ID", "KIRA_BADGE"]) {
    if (!env[k]) throw new Error(`.env missing ${k}`);
  }
  if (!existsSync(BUNDLE)) throw new Error("bundle missing — run: npx wrangler deploy --dry-run --minify --outdir dist-min");
  if (process.env.CF_DEPLOY_MODE === "wrangler") {
    const deployed = wranglerDeploy(env);
    return finishDeploy(env, deployed);
  }
  const gz = gzipSync(readFileSync(BUNDLE), { level: 9, mtime: 0 });
  const chunks = Math.ceil(gz.length / CHUNK);
  log(`bundle gz: ${gz.length} bytes, ${chunks} staging chunks`);

  // ---- Phase A1: staging namespace (reuse if present) ----
  const list = cfExecute(
    `async () => { const r = await cloudflare.request({method:"GET", path:"/accounts/${ACCOUNT_ID}/storage/kv/namespaces"}); return r.result; }`,
    "kv list",
  );
  let nsId = list.find((n) => n.title === "kira-verified-bundle-tmp")?.id ?? null;
  if (!nsId) {
    const created = cfExecute(
      `async () => { const r = await cloudflare.request({method:"POST", path:"/accounts/${ACCOUNT_ID}/storage/kv/namespaces", body:{title:"kira-verified-bundle-tmp"}}); return r.result; }`,
      "kv create",
    );
    nsId = created.id;
  }
  log(`staging namespace ${nsId}`);

  // ---- Phase A2: stage chunks (re-stage all: integrity over card savings) ----
  for (let i = 0; i < chunks; i++) {
    const b64 = gz.subarray(i * CHUNK, (i + 1) * CHUNK).toString("base64");
    const r = cfExecute(
      `async () => { const b64 = ${JSON.stringify(b64)}; const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j); const r = await cloudflare.request({method:"PUT", path:"/accounts/${ACCOUNT_ID}/storage/kv/namespaces/${nsId}/values/chunk-${i}", body: bytes, contentType: "application/octet-stream"}); return { success: r.success }; }`,
      `stage chunk ${i}`,
    );
    if (!r.success) throw new Error(`stage chunk ${i} failed`);
  }
  log(`staged ${chunks} chunks`);

  // ---- Phase A3: ONE combined execute — assemble, upload, secrets,
  // subdomain, cleanup. ----
  const plainVars = {
    CHAIN_MODE: "testnet",
    CONCORDIUM_TRANSPORT: "web",
    KIRA_ACCOUNT: env.KIRA_ACCOUNT,
    SPONSOR_ACCOUNT: env.SPONSOR_ACCOUNT,
    KIRA_TOKEN_ID: env.KIRA_TOKEN_ID,
    KIRA_BADGE: env.KIRA_BADGE,
    ...(env.KIRA_CARD_HASH ? { KIRA_CARD_HASH: env.KIRA_CARD_HASH } : {}),
  };
  const metadata = {
    main_module: "worker.js",
    compatibility_date: "2025-04-01",
    compatibility_flags: ["nodejs_compat"],
    bindings: [
      { type: "durable_object_namespace", name: "KIRA_STATE", class_name: "KiraState" },
      ...Object.entries(plainVars).map(([name, text]) => ({ type: "plain_text", name, text })),
    ],
    migrations: { new_tag: "v1", new_sqlite_classes: ["KiraState"] },
  };
  const secrets = { KIRA_SIGNING_KEY: env.KIRA_SIGNING_KEY, SPONSOR_SIGNING_KEY: env.SPONSOR_SIGNING_KEY };
  const deployed = cfExecute(
    `async () => {
      const ns = ${JSON.stringify(nsId)};
      const n = ${chunks};
      const parts = [];
      let total = 0;
      for (let i = 0; i < n; i++) {
        const r = await cloudflare.request({method:"GET", path:"/accounts/${ACCOUNT_ID}/storage/kv/namespaces/" + ns + "/values/chunk-" + i});
        const bytes = r instanceof Uint8Array ? r : new Uint8Array(r);
        parts.push(bytes); total += bytes.length;
      }
      const gz = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { gz.set(p, off); off += p.length; }
      const ds = new DecompressionStream("gzip");
      const bundle = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(ds)).arrayBuffer());
      const metadata = ${JSON.stringify(metadata)};
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("worker.js", new Blob([bundle], { type: "application/javascript+module" }), "worker.js");
      const up = await cloudflare.request({method:"PUT", path:"/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT}", body: form});
      if (!up.success) return { success: false, stage: "upload", errors: up.errors };
      const secrets = ${JSON.stringify(secrets)};
      const secretResults = {};
      for (const [name, text] of Object.entries(secrets)) {
        const r = await cloudflare.request({method:"PUT", path:"/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT}/secrets", body:{name, text, type:"secret_text"}});
        secretResults[name] = r.success;
      }
      const sub = await cloudflare.request({method:"GET", path:"/accounts/${ACCOUNT_ID}/workers/subdomain"});
      const en = await cloudflare.request({method:"PUT", path:"/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT}/subdomain", body:{enabled:true}});
      const del = await cloudflare.request({method:"DELETE", path:"/accounts/${ACCOUNT_ID}/storage/kv/namespaces/" + ns});
      return { success: true, workerId: up.result?.id, etag: up.result?.etag, bundleBytes: bundle.length, secretResults, subdomain: sub.result?.subdomain, subdomainEnabled: en.result?.enabled, kvDeleted: del.success };
    }`,
    "combined deploy",
  );
  log("deploy:", JSON.stringify(deployed));
  if (!deployed.success) throw new Error(`combined deploy failed at ${deployed.stage}: ${JSON.stringify(deployed.errors)}`);
  const workerUrl = `https://${SCRIPT}.${deployed.subdomain}.workers.dev`;
  log(`WORKER_URL=${workerUrl}`);
  return finishDeploy(env, { workerUrl, workerId: deployed.workerId, etag: deployed.etag, bundleBytes: deployed.bundleBytes });
}

async function finishDeploy(env, deployed) {
  const { workerUrl } = deployed;

  // ---- Phase B: verify live endpoints ----
  async function fetchJson(path) {
    const res = await fetch(`${workerUrl}${path}`, { signal: AbortSignal.timeout(30000) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let health = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      health = await fetchJson("/health");
      if (health.status === 200 && health.body.chainMode === "testnet") break;
    } catch { /* propagation */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (!health || health.body.chainMode !== "testnet") throw new Error(`live /health not testnet: ${JSON.stringify(health)}`);
  log("health ok:", JSON.stringify(health.body));
  const trust = await fetchJson("/agents/kira/trust");
  if (trust.body.badge?.verified !== true || String(trust.body.registryId) !== String(env.KIRA_TOKEN_ID)) {
    throw new Error(`live trust check failed: ${JSON.stringify(trust.body).slice(0, 400)}`);
  }
  log(`trust ok: badge verified, token ${trust.body.registryId}, reputation ${JSON.stringify(trust.body.reputation)}`);
  const rootRes = await fetch(`${workerUrl}/`, { signal: AbortSignal.timeout(30000) });
  const rootHtml = await rootRes.text();
  if (rootRes.status !== 200 || !rootHtml.includes("Kira Verified")) throw new Error("live board HTML failed");
  log("board HTML ok");

  // ---- Phase C: live hire e2e + independent tx read-backs ----
  const e2e = spawnSync("node", ["scripts/testnet-e2e.js"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, KV_BASE_URL: workerUrl, CONCORDIUM_TRANSPORT: "web" },
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(e2e.stdout || "");
  if (e2e.status !== 0) throw new Error(`live e2e failed: ${(e2e.stderr || "").slice(0, 600)}`);
  const txHashes = [...new Set([...(e2e.stdout || "").matchAll(/transactions\/([0-9a-f]{64})/g)].map((m) => m[1]))];
  log(`e2e tx hashes: ${txHashes.join(", ")}`);
  process.env.CONCORDIUM_TRANSPORT = "web";
  process.env.CHAIN_MODE = "testnet";
  for (const [k, v] of Object.entries(env)) if (!process.env[k]) process.env[k] = v;
  const { getClient } = await import("../src/concordium.js");
  const { web } = await import("../src/sdk-web.js");
  const client = await getClient();
  const readbacks = {};
  for (const h of txHashes) {
    const s = await client.getBlockItemStatus(web.TransactionHash.fromHexString(h));
    readbacks[h] = s.status;
    if (s.status !== "finalized") throw new Error(`tx ${h} not finalized: ${s.status}`);
  }
  log("tx read-backs finalized:", JSON.stringify(readbacks));

  // ---- Phase D: docs (local writes) ----
  const resultsPath = join(ROOT, "../goals/concordium-trusted-agents-dec-7-9-sprint/files/DRYRUN-RESULTS-DEC4.md");
  appendFileSync(resultsPath, `\n## Cloudflare Workers deploy (batched run)\n- Live URL: ${workerUrl}\n- Worker id: ${deployed.workerId}, etag: ${deployed.etag}, bundle ${deployed.bundleBytes} bytes\n- Live verification: /health testnet ok; /agents/kira/trust badge verified (token ${env.KIRA_TOKEN_ID}); board HTML ok\n- Live hire e2e PASS; tx read-backs finalized: ${txHashes.map((h) => `${h} (${readbacks[h]})`).join("; ")}\n- Explorer: ${txHashes.map((h) => `https://testnet.ccdscan.io/transactions/${h}`).join(" ")}\n`);
  const readmePath = join(ROOT, "README.md");
  let readme = readFileSync(readmePath, "utf8");
  const liveBlock = `\n## Live demo\n\n${workerUrl} — Kira Verified on Cloudflare Workers (Concordium testnet, token ${env.KIRA_TOKEN_ID}, badge live-verified). Hire flow settles real sponsored x402 payments on testnet; receipts anchor via RegisterData.\n`;
  if (!readme.includes("## Live demo")) readme = readme.replace("## Status", `${liveBlock}\n## Status`);
  else readme = readme.replace(/https:\/\/kira-verified\.[^\s)]*workers\.dev/, workerUrl);
  writeFileSync(readmePath, readme);
  log("docs updated");

  // ---- Phase E: GitHub snapshot push + verify ----
  const syncPath = join(ROOT, "../kira-verified.muse-github-snapshot-sync.json");
  const sync = JSON.parse(readFileSync(syncPath, "utf8"));
  const lastSha = sync[sync.length - 1]?.commit_sha;
  const commits = gh(["call-read-tool", "--name", "list_commits", "--arguments-json", JSON.stringify({ owner: "Velt89", repo: "kira-verified" })], "gh list_commits");
  const headSha = JSON.parse(commits.result.content[0].text)[0]?.sha;
  if (lastSha && headSha !== lastSha) throw new Error(`GitHub head moved: expected ${lastSha}, got ${headSha} — reconcile before pushing`);
  spawnSync("git", ["add", "-A"], { cwd: ROOT, encoding: "utf8" });
  spawnSync("git", ["-c", "user.name=Velt89", "-c", "user.email=amerfilla@gmail.com", "commit", "-q", "-m", "Cloudflare Workers deploy: live testnet demo (DO state, narrow SDK bundle, batched deploy script)"], { cwd: ROOT, encoding: "utf8" });
  const manifestPath = "/tmp/kv-deploy-paths.bin";
  const mf = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".", ":(glob,exclude)**/*.muse-github-snapshot-sync.json", ":(glob,exclude)**/*.muse-github-snapshot-sync.json.tmp-*", ":(exclude)assets/project-image.png"], { cwd: ROOT });
  writeFileSync(manifestPath, mf.stdout);
  const paths = mf.stdout.toString("utf8").split("\0").filter(Boolean);
  const push = gh(["push-files", "--owner", "Velt89", "--repo", "kira-verified", "--branch", "main", "--message", "Cloudflare Workers deploy: live testnet demo (DO state, narrow SDK bundle, batched deploy script)", "--source-dir", ROOT, "--paths-file", manifestPath], "gh push");
  const pushText = push.result.content[0].text;
  const newSha = JSON.parse(pushText).object.sha;
  log(`github pushed: ${newSha} (${paths.length} files)`);
  const verifyCommits = gh(["call-read-tool", "--name", "list_commits", "--arguments-json", JSON.stringify({ owner: "Velt89", repo: "kira-verified" })], "gh verify commits");
  const verifyHead = JSON.parse(verifyCommits.result.content[0].text)[0]?.sha;
  if (verifyHead !== newSha) throw new Error(`github verify mismatch: ${verifyHead} != ${newSha}`);
  const readmeCheck = gh(["call-read-tool", "--name", "get_file_contents", "--arguments-json", JSON.stringify({ owner: "Velt89", repo: "kira-verified", path: "README.md" })], "gh verify readme");
  if (!JSON.stringify(readmeCheck).includes(workerUrl)) throw new Error("github README read-back missing live URL");
  sync.push({ owner: "Velt89", repo: "kira-verified", branch: "main", source_dir: ROOT, commit_sha: newSha, paths });
  writeFileSync(`${syncPath}.tmp`, JSON.stringify(sync, null, 1));
  spawnSync("mv", [`${syncPath}.tmp`, syncPath]);
  log("github verified + sync record updated");

  console.log(JSON.stringify({ workerUrl, workerId: deployed.workerId, etag: deployed.etag, txHashes, readbacks, githubSha: newSha }, null, 2));
  log("DEPLOY-ALL DONE");
}

main().catch((e) => {
  console.error("[deploy-all] FAILED:", e.message);
  process.exit(1);
});
