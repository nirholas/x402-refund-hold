# x402-refund-hold

x402-refund-hold is an Express middleware library for x402 merchants that charges a refundable USDC hold on Base or Solana, refunds it automatically when the paid call fails, and returns every outcome (confirmation or refund) as an HMAC-signed record in the 200 body.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)
[![npm](https://img.shields.io/npm/v/x402-refund-hold.svg)](https://www.npmjs.com/package/x402-refund-hold)

```bash
npm install x402-refund-hold
```

Requires Node `^22.20.0 || >=24.5.0` and Express 4. The repo also ships a small demo server (a fake restaurant booking at `POST /demo/book`, $0.01) so you can watch the flow end to end.

## The problem

When a paid route settles the payment **before** its handler runs (a booking, a voucher, anything you must not hand out before the money arrived), the USDC has already moved by the time your handler runs. So what happens when the thing you just sold does not materialise: no availability, an upstream 500, a flow that timed out?

Returning `409 Sorry` is not an answer. You took the money, and the caller is an autonomous agent that needs proof of the refund in the response, not an email three days later.

`refundHold()` makes that the default. One middleware, and every paid request resolves to exactly one signed artifact: a captured hold with your confirmation attached, or a refund record the customer can verify.

## Quickstart (demo server)

```bash
git clone https://github.com/nirholas/x402-refund-hold && cd x402-refund-hold
npm install
cp .env.example .env
npm run dev
```

```bash
# 1. Unpaid: a 402 that lists both rails
curl -s -X POST localhost:4031/demo/book -H 'content-type: application/json' -d '{}' | jq .accepts

# 2. Paid (needs PRIVATE_KEY, a Base Sepolia wallet holding test USDC; without it the script stops at the 402)
npm run client                       # success path
SIMULATE=failure npm run client      # refund path
```

`.env.example` pre-fills the x402 Suite's public receive addresses so the demo boots unconfigured. Read [Which network is live](#which-network-is-live) before you point a wallet at it.

## Use it as a library

```ts
import express from "express";
import { paywall, refundHold, executorFromEnv } from "x402-refund-hold";

const app = express();
app.use(express.json());

// 1. Dual-rail x402 v2 paywall: the 402 offers Base and Solana; the client picks.
//    settleFirst: the payment settles before the handler runs, so a refund only
//    ever returns money that actually arrived.
app.use(paywall({ "POST /book": { price: "$0.01", settleFirst: true } }, { service: "my-merchant" }));

// 2. Refundable holds on top.
const holds = refundHold({ executor: executorFromEnv() });

app.post("/book", holds, async (req, res) => {
  const booking = await tryToBook(req.body);
  if (booking) {
    res.json({ outcome: "confirmed", booking, hold: req.hold!.capture({ artifact: booking }) });
  } else {
    res.json({ outcome: "refunded", refund: await req.hold!.refund("no availability") });
  }
});
```

### The public API

| export | what it is |
|---|---|
| `paywall(routePrices, { service })` | Dual-rail x402 v2 middleware on the official `@x402/*` packages. `{ "POST /book": "$0.01" }` verifies, runs the handler and settles only if it answered below 400; `{ "POST /book": { price: "$0.01", settleFirst: true } }` settles before the handler (use this for routes that refund). Routes not listed stay free. |
| `refundHold(options)` | The hold middleware. Attaches `req.hold`; the returned function also carries `.ledger` and `.stop()`. |
| `req.hold.capture({ artifact, refundableForMs })` | Delivered. Opens the refundable window (default 24h). Returns a signed hold record. |
| `req.hold.refund(reason)` | Money back on the rail and network it came in on. Returns a signed refund record. On a payment that has not settled it records a claim and never sends money on-chain. |
| `req.hold.void(reason)` | Only for holds whose payment never settled. Throws if the payment cleared, so you cannot strand a customer by accident. On a route that settles after the handler, answer with a status >= 400 after voiding so nothing settles. |
| `RefundLedger` | File-backed ledger (`data/holds.json`): `open`, `capture`, `refund`, `void`, `settle`, `list`, `sweepExpired`, `digest`. |
| `createUsdcRefundExecutor` / `createSolanaUsdcRefundExecutor` / `createDualRailRefundExecutor` | On-chain refunds per rail, or routed by the rail the payment used. |
| `executorFromEnv()` | Builds the right executor from env, or `undefined` (claim mode) when no refund key is set. |
| `sign` / `verify` / `signed` | HMAC-SHA256 over canonical JSON, which is how records are made verifiable. |
| `paymentReceipt(res)` | The payment for the current request (rail, CAIP-2 network, payer, amount; the tx hash or signature once settled, which is before the handler on `settleFirst` routes). |

### Hold lifecycle

```
              capture()                       settle()
  held ──────────────────▶ captured ────────────────────▶ settled
    │                          │
    │ void()                   │ refund()  ·or·  sweepExpired()
    │ (payment never settled)  │ (money goes back on the paying rail)
    ▼                          ▼
  voided                    refunded
```

`sweepExpired()` runs on a timer inside your process (`sweepIntervalMs`, default 60s). Any `captured` hold whose `refundableUntil` has passed and that nobody finalised with `ledger.settle(id)` is refunded. So the guarantee is "refunded unless you mark it settled": call `settle` once you are sure you delivered. The demo server never calls `settle`.

## Which network is live

Every 402 advertises both rails and the client picks. The server speaks x402 v2, so networks are CAIP-2 ids. Both rails default to testnets:

| rail | default network | mainnet (`NETWORK=base`) | asset | switch with |
|---|---|---|---|---|
| Base | Base Sepolia `eip155:84532` | Base `eip155:8453` | USDC | `NETWORK`, `PAY_TO_ADDRESS` |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` | Solana `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` | USDC | `SOLANA_NETWORK` (unset: follows `NETWORK`), `SOLANA_PAY_TO_ADDRESS` |

One facilitator settles both rails: `https://x402.org/facilitator` on testnets and `https://facilitator.payai.network` on mainnet, unless `FACILITATOR_URL` is set. At startup the server reads the facilitator's `/supported` list and leaves out any rail it cannot settle. Both pay-to addresses default to the Suite's public receive addresses (`0x40252CFDF8B20Ed757D61ff157719F33Ec332402`, `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW`); set both `*_PAY_TO_ADDRESS` variables to receive funds yourself.

Refunds go back on the rail and network the payment arrived on (`hold.rail` and `hold.network` record which); an on-chain executor never refunds a Base Sepolia payment on Base mainnet or the reverse. On Solana the facilitator's fee payer (`extra.feePayer`, read from its `/supported` list) covers the network fee, so payers need only USDC, no SOL.

## How the flow works

```
  agent                      this service                    facilitator
    │  POST /demo/book            │                              │
    │ ───────────────────────────▶│                              │
    │  402 + PAYMENT-REQUIRED { accepts: [base, solana] }      │
    │ ◀───────────────────────────│                              │
    │  sign chosen rail           │                              │
    │  POST + PAYMENT-SIGNATURE   │                              │
    │ ───────────────────────────▶│ verify ─────────────────────▶│
    │                             │ settle ─────────────────────▶│
    │                             │        hold opened           │
    │                             │        handler runs          │
    │  200 + artifact + PAYMENT-RESPONSE                        │
    │ ◀───────────────────────────│                              │
```

`POST /demo/book` settles before its handler runs (`settleFirst` in `src/server.ts`), because the handler may send a refund and the hold records the payment's transaction. If the booking fails after settlement, the same 200 carries the signed refund record instead of the confirmation. A failed settlement answers 402 and never reaches the handler. The 402 carries the x402 v2 `PaymentRequired` (`x402Version: 2`, scheme `exact`, `maxTimeoutSeconds: 60`) in the `PAYMENT-REQUIRED` header and the body; `PAYMENT-RESPONSE` is the facilitator's settlement receipt (`success`, `transaction`, `network`, `payer`).

## What is real and what is a demo

The library (`paywall`, `refundHold`, the ledger, the executors, signing) is the product and runs real payments. The booking behind `POST /demo/book` (`src/service.ts`) is a deterministic stub: the request's `simulate` field picks the outcome (`success`, `failure` refunds after settlement, `reject` also returns a refund record). Nothing calls an outside API.

No API key is needed. The one thing env unlocks is on-chain refunds:

| env | effect |
|---|---|
| (unset) | Refunds are HMAC-signed **claims** recorded in the ledger, settled by you out-of-band (`mode: "claim"`). |
| `REFUND_PRIVATE_KEY` | Real ERC-20 USDC transfers back to the payer on Base (`mode: "onchain"` with a `txHash`). |
| `SOLANA_REFUND_SECRET_KEY` | Real SPL USDC transfers back on Solana. |

Set both to cover both rails. `SIGNING_SECRET` signs the records; without it a public development secret is used, so anyone can forge a record. Set your own before relying on the signatures. See `.env.example`, where every variable is commented.

## FAQ

### What is x402-refund-hold?
An npm package (`x402-refund-hold`, version 0.1.0, Apache-2.0) with Express middleware that adds refundable holds on top of an x402 paywall. It records each paid request in a ledger, lets your handler capture or refund it, and signs the result.

### Why does an x402 API need refunds?
x402 v2 can settle after the handler: answer with a 4xx and the buyer is never charged, which is the paywall's default here. Some routes cannot wait: a booking or voucher must not go out before the money arrived, so they settle first (`settleFirst`). If such a handler then cannot deliver, the payer has paid for nothing, and an error leaves an agent with no proof and no money. This package returns a signed refund record in the 200 body instead.

### Does it actually send the money back?
Only if you configure a refund key. With no key, a refund is a signed claim in the ledger that you settle yourself. With `REFUND_PRIVATE_KEY` (Base) or `SOLANA_REFUND_SECRET_KEY` (Solana) it sends USDC to the payer on the rail they used. If the on-chain transfer throws, the signed claim still stands and is returned to the customer.

### What is the difference between `void` and `refund`?
`void` is for a hold whose payment never settled, so there is nothing to send back. It throws if the payment cleared. `refund` is for a settled payment.

### When does a hold refund itself?
When a `captured` hold passes its `refundableUntil` (24h by default) without `ledger.settle(id)`. The sweep runs in your process every 60s by default, so it needs a running server, and the ledger must persist (`data/holds.json`, put it on a volume).

### Which chains and wallets does it support?
USDC on Base and USDC on Solana, both on testnets by default (Base Sepolia, Solana Devnet) through the x402.org facilitator; `NETWORK=base` moves both to mainnet through the PayAI facilitator. Wallets and clients that speak x402 v2 `exact` work, for example `@x402/fetch` with `@x402/evm` or `@x402/svm`.

### How does a customer verify a record?
Every record carries an HMAC-SHA256 signature over canonical JSON. `POST /verify` with `{ payload, signature }` on the demo server returns `{ valid }`. HMAC means the verifier must hold the same `SIGNING_SECRET`, so this proves the merchant issued it, not a public-key signature anyone can check offline.

### Are there tests?
No test suite ships in this repository. `npm run build` runs `tsc`, and `npm run client` exercises the flow against a running demo server.

## For AI agents

- **`skill.md`** (repo root): the agent-facing contract with endpoints, prices, response schemas and error codes.
- **`/.well-known/x402`**: machine-readable manifest, served by the running app and committed at `public/.well-known/x402`.
- **`openapi.json`**: OpenAPI 3.1 including the 402 responses and the `PaymentRequirements` schema.
- **MCP**: `examples/mcp-tool.md` shows how to expose this as a Claude tool.
- **Claude Code plugin**: `.claude-plugin/marketplace.json` and `plugins/x402-refund-hold`.

## Docs

Full docs: **https://nirholas.github.io/x402-refund-hold/** with a [tutorial](https://nirholas.github.io/x402-refund-hold/tutorial.md), an [API reference](https://nirholas.github.io/x402-refund-hold/api.md) and a page [for agents](https://nirholas.github.io/x402-refund-hold/agents.md).

## Support

Questions, bugs, integrations: **nichxbt@gmail.com**

Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

## License

Apache-2.0, see [LICENSE](./LICENSE).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-refund-hold&type=Date)](https://www.star-history.com/#nirholas/x402-refund-hold&Date)

<!-- three.ws:growth -->
## Support the project

If x402-refund-hold saves you time, **[star it on GitHub](https://github.com/nirholas/x402-refund-hold)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-refund-hold%3A%20The%20%240.01%20refundable-hold%20pattern%20as%20drop-in%20Express%20middleware%3A%20charge%20a%20hold%2C%20auto-refund%20on&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-refund-hold) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-refund-hold%3A%20The%20%240.01%20refundable-hold%20pattern%20as%20drop-in%20Express%20middleware%3A%20charge%20a%20hold%2C%20auto-refund%20on%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-refund-hold) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-refund-hold) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-refund-hold&t=x402-refund-hold%3A%20The%20%240.01%20refundable-hold%20pattern%20as%20drop-in%20Express%20middleware%3A%20charge%20a%20hold%2C%20auto-refund%20on) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-refund-hold&title=x402-refund-hold%3A%20The%20%240.01%20refundable-hold%20pattern%20as%20drop-in%20Express%20middleware%3A%20charge%20a%20hold%2C%20auto-refund%20on)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-refund-hold` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-refund-hold/issues) or [start a discussion](https://github.com/nirholas/x402-refund-hold/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-refund-hold)](https://github.com/nirholas/x402-refund-hold/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
