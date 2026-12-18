# AGENTS.md

Notes for AI coding agents (Claude Code, Codex, Cursor, Copilot and others) working in this repository. Everything here comes from the files in the tree, so trust it over guesses and update it when the facts change.

## What this repository is

`x402-refund-hold` is an Express middleware library (npm package, version 0.1.0, Apache-2.0) that puts a refundable hold on top of an x402 paywall. It also ships a demo server on port 4031 that sells a stubbed booking at `POST /demo/book` for $0.01. Node `^22.20.0 || >=24.5.0`, TypeScript in strict mode, npm (`package-lock.json`).

## Layout

- `src/index.ts`: the public exports (`paywall`, `refundHold`, `RefundLedger`, refund executors, `sign` and `verify`).
- `src/payments.ts`: dual-rail x402 v2 paywall. Builds the 402 `accepts` array for Base and Solana, verifies through the facilitator, and settles after the handler (default) or before it (`settleFirst` routes).
- `src/x402.ts`: the shared x402 v2 protocol layer (headers, CAIP-2, facilitator, Bazaar extension).
- `src/middleware.ts`: `refundHold()`, `req.hold` (`capture`, `refund`, `void`) and the expiry sweep timer.
- `src/ledger.ts`: file-backed `RefundLedger` (`data/holds.json`), hold states `held`, `captured`, `settled`, `refunded`, `voided`.
- `src/executor.ts`: on-chain USDC refunds (viem on Base, `@solana/spl-token` on Solana). `executorFromEnv()` returns `undefined` (claim mode) when no refund key is set.
- `src/sign.ts`: HMAC-SHA256 over canonical JSON. `src/schemas.ts` is generated from `openapi.json`.
- `src/server.ts` and `src/service.ts`: the demo server and its deterministic booking stub.
- `public/`: served by the demo app (`index.html`, `openapi.json`, `.well-known/x402`). `docs/` is the GitHub Pages site (legacy build from `main:/docs`, `.nojekyll`, so `.md` files there are served raw). They are different files.
- `skill.md`, `llms.txt`, `llms-full.txt`, `plugins/`, `.claude-plugin/`: agent-facing material. `examples/agent-client.ts` is the paying client.
- `vendor/bigint-buffer`: a patched copy wired in through `overrides`. Do not remove it.

## Commands

| Task | Command |
|---|---|
| Run the demo server (reads `.env`) | `npm run dev` |
| Typecheck and build to `dist/` | `npm run build` |
| Run the built server | `npm start` |
| Paying example client | `npm run client` (needs `PRIVATE_KEY`, a Base Sepolia wallet with test USDC) |

There is no test suite. Verify changes with `npm run build` and, for behaviour, a request against `npm run dev`.

## Rules

- Both rails default to testnets: Base Sepolia (`eip155:84532`) and Solana Devnet (`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`); Solana follows `NETWORK` unless `SOLANA_NETWORK` is set, and `NETWORK=base` moves both to mainnet. One facilitator (x402.org on testnets, PayAI on mainnet) settles both rails.
- `void()` must keep throwing for a settled payment. A settled hold is refunded, never voided.
- Paid routes that may refund must use `{ price, settleFirst: true }` in the paywall (as `POST /demo/book` does), so the payment settled before the handler decides. Such a route must not return a bare 4xx or 5xx after settlement. Return a refund record in a 200.
- Routes on the paywall's default flow settle only if the handler answered below 400, so a 4xx there is not charged.
- `src/x402.ts` is the shared x402 v2 protocol layer, copied verbatim across the x402 Suite. Do not edit it; put repo logic in `src/payments.ts`.
- Do not commit `.env`, keys or `data/holds.json`. `SIGNING_SECRET` falls back to a public dev secret, so never present signatures as strong without it.
- Keep `README.md`, `skill.md` and `openapi.json` in step with `src/`. Conventional Commits.

## Where to raise things

- Bugs and features: https://github.com/nirholas/x402-refund-hold/issues
- Security: https://github.com/nirholas/x402-refund-hold/security/advisories/new (private, never a public issue)
