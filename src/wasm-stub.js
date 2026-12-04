// Stub for @concordium/rust-bindings (WASM) in the Workers bundle.
// Cloudflare Workers disallow runtime WASM code generation, and the
// wasm-bindgen glue initializes at import time, so the real bindings
// cannot load there. The Worker's runtime paths (SimpleTransfer +
// RegisterData serialization, noble-ed25519 signing, gRPC-web) are pure
// JS and never call these bindings; any accidental call fails loudly.
function unavailable(name) {
  return () => {
    throw new Error(`rust-bindings.${name} unavailable in Workers bundle (WASM stub)`);
  };
}
const stub = new Proxy(
  {},
  {
    get: (_t, prop) => (typeof prop === "string" ? unavailable(prop) : undefined),
  },
);
export default stub;
