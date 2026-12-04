// Build the Cloudflare Workers bundle with esbuild.
// Why not wrangler's bundler: @concordium/web-sdk's transaction builder
// imports the full SDK index, which pulls @concordium/rust-bindings WASM;
// the wasm-bindgen glue compiles WASM at import time, which Workers
// disallow ("Wasm code generation disallowed by embedder"). The Worker
// runtime paths never call the WASM bindings, so alias them to a stub.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const stub = join(ROOT, "src/wasm-stub.js");

await build({
  entryPoints: [join(ROOT, "src/worker.js")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  outfile: join(ROOT, "dist-worker/worker.js"),
  minify: true,
  alias: {
    "@concordium/rust-bindings": stub,
    "@concordium/rust-bindings/wallet": stub,
    "@concordium/rust-bindings/dapp": stub,
  },
  // nodejs_compat provides node:* at runtime; the node-sdk/grpc-js dynamic
  // imports in concordium.js only execute in non-web transport mode, which
  // the Worker never uses (CONCORDIUM_TRANSPORT=web).
  external: [
    "cloudflare:workers",
    "node:*",
    "@concordium/node-sdk",
    "@grpc/grpc-js",
    "fs", "path", "crypto", "stream", "util", "events", "http", "https",
    "http2", "net", "tls", "zlib", "dns", "os", "url", "punycode", "process",
  ],
  logLevel: "info",
});
console.log("built dist-worker/worker.js");
