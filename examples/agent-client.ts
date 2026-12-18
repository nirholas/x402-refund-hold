/**
 * Full x402 flow from an agent's point of view: hit the paid route, get a 402
 * listing both rails, pay on one, read the artifact.
 *
 *   PRIVATE_KEY=0x… npx tsx examples/agent-client.ts
 *   SIMULATE=failure PRIVATE_KEY=0x… npx tsx examples/agent-client.ts
 *
 * PRIVATE_KEY is a Base Sepolia wallet holding a little test USDC
 * (https://faucet.circle.com). Without it the script stops at the 402 and
 * prints the challenge, which is still the interesting half.
 */
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4031";
const SIMULATE = process.env.SIMULATE ?? "success";
const body = JSON.stringify({ name: "Agent Guest", partySize: 2, simulate: SIMULATE });

// ── 1. Unpaid request: see what the service accepts ─────────────────────────
const challenge = await fetch(`${BASE_URL}/demo/book`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});

if (challenge.status !== 402) {
  console.error(`Expected 402, got ${challenge.status}. Is the server running?`);
  process.exit(1);
}

// x402 v2: the challenge is base64 JSON in the PAYMENT-REQUIRED header (the
// body carries the same object).
const requirements = decodePaymentRequiredHeader(challenge.headers.get("PAYMENT-REQUIRED") ?? "");

console.log("402 Payment Required — this service accepts:");
for (const accept of requirements.accepts) {
  const usd = (Number(accept.amount) / 1e6).toFixed(3);
  console.log(`  ${accept.network.padEnd(42)} $${usd} USDC → ${accept.payTo}`);
}

if (!process.env.PRIVATE_KEY) {
  console.log("\nSet PRIVATE_KEY (a funded Base Sepolia wallet) to pay and see the artifact.");
  process.exit(0);
}

// ── 2. Pay on the EVM rail and retry ────────────────────────────────────────
// @x402/fetch does the whole dance: read PAYMENT-REQUIRED, sign an EIP-3009
// authorization for the requirement it can satisfy, retry with PAYMENT-SIGNATURE.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const client = new x402Client().register("eip155:*", new ExactEvmScheme(account));
const payingFetch = wrapFetchWithPayment(fetch, client);

const paid = await payingFetch(`${BASE_URL}/demo/book`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});

const artifact = await paid.json();
console.log(`\n${paid.status} ${paid.statusText}`);
console.log("X-Hold-Id:", paid.headers.get("x-hold-id"));

const receipt = paid.headers.get("PAYMENT-RESPONSE");
if (receipt) console.log("PAYMENT-RESPONSE:", decodePaymentResponseHeader(receipt));

console.log("\nArtifact:");
console.log(JSON.stringify(artifact, null, 2));

// ── 3. The refund path is not an error path ─────────────────────────────────
// /demo/book settles before its handler runs. With SIMULATE=failure the
// booking fails *after* settlement, so the 200 body
// carries `outcome: "refunded"` and a signed refund record instead of a
// confirmation. Same status code, same contract: payment always yields an
// artifact you can verify.
if ((artifact as { outcome?: string }).outcome !== "confirmed") {
  const record = (artifact as { refund?: { payload: unknown; signature: string } }).refund;
  if (record) {
    const check = await fetch(`${BASE_URL}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record),
    });
    console.log("\nRefund signature valid:", ((await check.json()) as { valid: boolean }).valid);
  }
}

// ── Paying on Solana instead ────────────────────────────────────────────────
//
// The same 402 also offers a Solana entry (`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`,
// Solana Devnet, by default). Register the official SVM scheme next to (or
// instead of) the EVM one; the client picks whichever rail it has a signer for.
// The facilitator's fee payer (`extra.feePayer`) covers the SOL network fee, so
// you need USDC only:
//
//   import { ExactSvmScheme } from "@x402/svm/exact/client";
//   import { createKeyPairSignerFromBytes } from "@solana/kit";
//   import { base58 } from "@scure/base";
//
//   const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY!));
//   const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
//   const payingFetch = wrapFetchWithPayment(fetch, client);
//
// A refund goes back on the rail and network the customer paid on.
//
// In a browser, `@three-ws/x402-payment-modal` builds and signs the Solana
// transfer with Phantom — including wallet connect — straight from the 402.
