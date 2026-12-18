# For AI agents — x402-refund-hold

How an autonomous agent finds this service, pays it, and knows what it bought.

---

## 1. Discovery

Two files describe the service to a machine, both served by the running app and committed in the repo:

| what | where | for |
|---|---|---|
| `skill.md` | repo root, or `https://raw.githubusercontent.com/nirholas/x402-refund-hold/main/skill.md` | Drop into an agent's context: endpoints, prices, response shapes, error codes |
| `/.well-known/x402` | `<BASE_URL>/.well-known/x402` | Machine-readable manifest — resources, prices, output schemas, both rails |
| `openapi.json` | repo root | OpenAPI 3.1 including the 402 response and `PaymentRequirements` schema |

Fetching the manifest is the cheapest way to learn what a deployment sells:

```bash
curl -s https://your-deployment.example.com/.well-known/x402 | jq '.resources[] | {resource, price}'
```

## 2. Paying — either rail

Every 402 from this service lists **both** rails. Your client picks whichever wallet it holds; one facilitator settles both. The challenge is x402 v2: base64 JSON in the `PAYMENT-REQUIRED` header, and the same object as the body.

```jsonc
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": { "url": "<BASE_URL>/demo/book", "description": "x402-refund-hold: …",
                "mimeType": "application/json", "serviceName": "x402-refund-hold" },
  "accepts": [
    { "scheme": "exact", "network": "eip155:84532", "amount": "10000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402", "maxTimeoutSeconds": 60,
      "extra": { "name": "USDC", "version": "2" } },
    { "scheme": "exact", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "amount": "10000",
      "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW", "maxTimeoutSeconds": 60,
      "extra": { "feePayer": "<the facilitator's fee payer>" } }
  ],
  "extensions": { "bazaar": { … } }
}
```

Networks are CAIP-2 ids: `eip155:84532` is Base Sepolia and `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` is Solana Devnet, the defaults. With `NETWORK=base` the server offers `eip155:8453` and `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet). `extra.feePayer` is the facilitator's fee payer, read from its `/supported` list; it pays the SOL network fee, so a Solana payer needs **only USDC, no SOL**.

**Base / EVM** — sign an EIP-3009 `transferWithAuthorization`. `@x402/fetch` handles it:

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(KEY)));
const pay = wrapFetchWithPayment(fetch, client);
```

**Solana** — register the SVM scheme instead (or as well); the client builds and signs the SPL USDC transfer:

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const signer = await createKeyPairSignerFromBytes(base58.decode(SOLANA_SECRET_KEY));
const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
const pay = wrapFetchWithPayment(fetch, client);
```

Then `await pay(`${BASE}/demo/book`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })`.
`POST /demo/book` settles before its handler runs, so the booking is only attempted once the money moved; a failed settlement is a 402 and nothing is booked.

The 200 carries `PAYMENT-RESPONSE` — base64 JSON `{ success, transaction, network, payer }`, the facilitator's settlement receipt. Log it: it is your proof of what you spent.

## 3. What you actually get

The contract this service holds itself to: **payment always yields an artifact in the 200 body.** Three outcomes, one status code.

| `outcome` | you get | what to do |
|---|---|---|
| `confirmed` | `confirmation` (the booking) + signed `hold` | Store `hold.payload.id`; the booking is real |
| `refunded` | signed `refund` record | Your money is coming back — verify the signature, then retry or route elsewhere |
| `rejected` | signed `refund` record | Same, but the merchant declined rather than failed |

Never treat `refunded` as an error. It is the artifact you paid for when the booking could not happen, and it is cryptographically attributable to the merchant:

```ts
const ok = await fetch(`${BASE}/verify`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify(artifact.refund),
}).then(r => r.json());
// { valid: true } → the merchant signed this obligation
```

Check `refund.payload.mode`:

- `"onchain"` — the USDC is already moving back; `txHash` is your receipt.
- `"claim"` — the merchant owes you, recorded and signed, settled out-of-band.

## 4. Budgeting

At `$0.01` per booking attempt, a failed call costs you nothing net once the refund lands — but claims settle on the merchant's schedule. If you're running a budget-constrained agent loop, treat `mode: "claim"` refunds as receivables, not cash, and cap exposure per merchant. ([x402-agent-wallet](https://github.com/nirholas/x402-agent-wallet) does exactly this.)

## 5. MCP integration

See [`examples/mcp-tool.md`](https://github.com/nirholas/x402-refund-hold/blob/main/examples/mcp-tool.md) for a complete MCP server exposing `book_with_refund_protection` as a Claude tool, including the payment wrapper and how to surface refunds to the model.

## 6. Protocol version and schemas

Every 402 carries the x402 v2 Bazaar extension, `extensions.bazaar`: `info.input`
(how to build the request), `info.output` (an example 200 body) and `schema` (the
JSON Schema of both), generated from `openapi.json`. A 402 is therefore enough on
its own: pay, then call the route exactly as the input describes and parse what
the output promises — no second fetch of the spec required.

The challenges are **x402 v2** (`"x402Version": 2`): CAIP-2 network ids, the
challenge in `PAYMENT-REQUIRED`, the payment in `PAYMENT-SIGNATURE` and the
receipt in `PAYMENT-RESPONSE`. x402 v1 clients (`x402-fetch`, `x402-axios` 1.x)
send an `X-PAYMENT` header; this server answers that with a 402 asking for
`PAYMENT-SIGNATURE`. Use a v2 client such as `@x402/fetch`.

## 7. Getting listed

If you deploy this, register it so other agents can find it:

- **[x402scan.com](https://x402scan.com)** — the x402 endpoint index. Point it at your `/.well-known/x402`.
- **x402 Bazaar** — the protocol's own resource directory; same manifest format.
- **[agentic.market](https://agentic.market)** — agent-facing marketplace listing.

All three read the manifest at `/.well-known/x402`, so keep it accurate: prices, input/output schemas, and both `rails` entries.

---

[Tutorial](./tutorial.md) · [API reference](./api.md) · Contact: nichxbt@gmail.com
