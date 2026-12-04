// Deploy the bundled Worker to Cloudflare via the Muse Cloudflare
// connector (/opt/hatch/bin/cloudflare execute). The connector sandbox can
// only call the Cloudflare API, so the bundle is staged through a temporary
// KV namespace in chunks, assembled server-side, and uploaded as a module
// Worker with the KiraState Durable Object binding + migration. Secrets are
// read from .env at runtime and sent only inside connector calls — never
// logged. Usage: node scripts/cf-deploy.js [bundlePath]
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = process.argv[2] || join(ROOT, "dist-min/worker.js");
const SCRIPT = "kira-verified";
// Linux caps a single argv string at 128 KiB (MAX_ARG_STRLEN), so staged
// chunks must stay well under that after base64. The bundle is gzipped
// first and decompressed server-side during assembly.
const CHUNK = 80_000;
const CHILD_ENV = (() => {
  const keep = ["PATH", "HOME", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "LANG"];
  const env = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
})();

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

function cfExecute(code, label, { retry = false } = {}) {
  const res = spawnSync("/opt/hatch/bin/cloudflare", ["execute", "--arguments-json", JSON.stringify({ code })], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180_000,
    env: CHILD_ENV,
  });
  if (res.status !== 0) {
    const detail = `status=${res.status} signal=${res.signal ?? ""} err=${res.error?.message ?? ""} out=${(res.stderr || res.stdout || "").slice(0, 300)}`;
    if (retry) {
      console.log(`${label}: retrying after failure (${detail})`);
      return cfExecute(code, label);
    }
    throw new Error(`${label}: CLI failed: ${detail}`);
  }
  let out;
  try {
    out = JSON.parse(res.stdout);
  } catch {
    throw new Error(`${label}: unparseable CLI output: ${res.stdout.slice(0, 300)}`);
  }
  if (out.isError) throw new Error(`${label}: ${JSON.stringify(out).slice(0, 600)}`);
  const text = out.content?.find((c) => c.type === "text")?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const env = loadEnv();
const required = ["KIRA_ACCOUNT", "KIRA_SIGNING_KEY", "SPONSOR_ACCOUNT", "SPONSOR_SIGNING_KEY", "KIRA_TOKEN_ID", "KIRA_BADGE"];
for (const k of required) if (!env[k]) throw new Error(`.env missing ${k}`);
if (!existsSync(BUNDLE)) throw new Error(`bundle not found: ${BUNDLE} (run wrangler deploy --dry-run --minify --outdir dist-min first)`);
const bundle = gzipSync(readFileSync(BUNDLE), { level: 9 });
console.log(`bundle gzipped: ${bundle.length} bytes`);

const accounts = cfExecute(
  `async () => { const a = await cloudflare.request({method:"GET", path:"/accounts"}); return a.result.map(x => ({id: x.id, name: x.name})); }`,
  "accounts",
);
if (!accounts.length) throw new Error("no Cloudflare accounts on this connection");
const accountId = accounts[0].id;
console.log(`account: ${accounts[0].name} (${accountId})`);

// Temporary KV namespace for bundle staging.
let nsId = null;
const list = cfExecute(
  `async () => { const r = await cloudflare.request({method:"GET", path:"/accounts/${accountId}/storage/kv/namespaces"}); return r.result; }`,
  "kv list",
);
nsId = list.find((n) => n.title === "kira-verified-bundle-tmp")?.id ?? null;
if (!nsId) {
  const created = cfExecute(
    `async () => { const r = await cloudflare.request({method:"POST", path:"/accounts/${accountId}/storage/kv/namespaces", body:{title:"kira-verified-bundle-tmp"}}); return r.result; }`,
    "kv create",
  );
  nsId = created.id;
}
console.log(`kv staging namespace: ${nsId}`);

const chunks = Math.ceil(bundle.length / CHUNK);
for (let i = 0; i < chunks; i++) {
  const b64 = bundle.subarray(i * CHUNK, (i + 1) * CHUNK).toString("base64");
  const r = cfExecute(
    `async () => { const b64 = ${JSON.stringify(b64)}; const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j); const r = await cloudflare.request({method:"PUT", path:"/accounts/${accountId}/storage/kv/namespaces/${nsId}/values/chunk-${i}", body: bytes, contentType: "application/octet-stream"}); return { success: r.success }; }`,
    `kv chunk ${i}`,
    { retry: true },
  );
  if (!r.success) throw new Error(`kv chunk ${i} failed`);
  console.log(`chunk ${i + 1}/${chunks} staged`);
}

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

const upload = cfExecute(
  `async () => {
    const ns = ${JSON.stringify(nsId)};
    const n = ${chunks};
    const parts = [];
    let total = 0;
    for (let i = 0; i < n; i++) {
      const r = await cloudflare.request({method:"GET", path:"/accounts/${accountId}/storage/kv/namespaces/" + ns + "/values/chunk-" + i});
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
    const res = await cloudflare.request({method:"PUT", path:"/accounts/${accountId}/workers/scripts/${SCRIPT}", body: form});
    return { success: res.success, id: res.result?.id, etag: res.result?.etag, size: total, errors: res.errors };
  }`,
  "worker upload",
);
console.log("upload:", JSON.stringify(upload));
if (!upload.success) throw new Error("worker upload failed");

for (const name of ["KIRA_SIGNING_KEY", "SPONSOR_SIGNING_KEY"]) {
  const r = cfExecute(
    `async () => { const r = await cloudflare.request({method:"PUT", path:"/accounts/${accountId}/workers/scripts/${SCRIPT}/secrets", body:{name:${JSON.stringify(name)}, text:${JSON.stringify(env[name])}, type:"secret_text"}}); return { success: r.success, name: r.result?.name }; }`,
    `secret ${name}`,
  );
  if (!r.success) throw new Error(`secret ${name} failed`);
  console.log(`secret set: ${name}`);
}

const sub = cfExecute(
  `async () => {
    const s = await cloudflare.request({method:"GET", path:"/accounts/${accountId}/workers/subdomain"});
    const en = await cloudflare.request({method:"PUT", path:"/accounts/${accountId}/workers/scripts/${SCRIPT}/subdomain", body:{enabled:true}});
    return { subdomain: s.result?.subdomain, enabled: en.result?.enabled, success: en.success };
  }`,
  "subdomain",
);
console.log("subdomain:", JSON.stringify(sub));

cfExecute(
  `async () => { const r = await cloudflare.request({method:"DELETE", path:"/accounts/${accountId}/storage/kv/namespaces/${nsId}"}); return { success: r.success }; }`,
  "kv cleanup",
);
console.log("kv staging namespace deleted");

if (sub.subdomain) console.log(`WORKER_URL=https://${SCRIPT}.${sub.subdomain}.workers.dev`);
console.log("DEPLOY DONE");
