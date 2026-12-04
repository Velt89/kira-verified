// Narrow Concordium web-SDK assembly for fetch-based runtimes
// (Cloudflare Workers, browsers). Imports only the subpaths the server
// actually uses — transactions, types, gRPC-web client — so bundlers can
// tree-shake away the identity/wallet WASM (3.3 MB) that the full
// "@concordium/web-sdk" entry pulls in. The basic account signer is the
// same 10-line ed25519 wrapper the SDK's signHelpers ships (first
// credential, first keypair), implemented here with @noble/ed25519 so we
// don't need the SDK's signHelpers module.
import { Transaction } from "@concordium/web-sdk/transactions";
import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  DataBlob,
  TransactionExpiry,
  TransactionHash,
} from "@concordium/web-sdk/types";
import { ConcordiumGRPCWebClient } from "@concordium/web-sdk/grpc";
import * as ed from "@noble/ed25519";

function buildBasicAccountSigner(privateKey) {
  const keyBytes =
    typeof privateKey === "string" ? Uint8Array.from(Buffer.from(privateKey, "hex")) : privateKey;
  return {
    getSignatureCount() {
      return 1n;
    },
    async sign(digest) {
      const sig = await ed.signAsync(new Uint8Array(digest), keyBytes);
      return { 0: { 0: Buffer.from(sig).toString("hex") } };
    },
  };
}

export const web = {
  Transaction,
  AccountAddress,
  BlockHash,
  CcdAmount,
  DataBlob,
  TransactionExpiry,
  TransactionHash,
  ConcordiumGRPCWebClient,
  buildBasicAccountSigner,
};
