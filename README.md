# beam-backend

The API server for **BEAM Purpose-Bound Money**. It persists invoices and
escrows, and it is the only thing in the system that actually talks to
Stellar — every deposit, release, and refund the frontend triggers becomes a
real signed transaction against the deployed
[BeamEscrow](https://github.com/Stellar-s-Beam/beam-contract) contract on
testnet, not a client-side animation.

Part of the BEAM system, split across three repos:

| Repo | Role |
|---|---|
| [beam-contract](https://github.com/Stellar-s-Beam/beam-contract) | Soroban smart contract — the on-chain trust mechanism |
| **beam-backend** (this repo) | Express API — persistence + signs/submits transactions |
| [beam-frontend](https://github.com/Stellar-s-Beam/beam-frontend) | React UI — sender/merchant experience |

## What's real vs. simulated here

This is a testnet MVP, and it's deliberately real about the parts that prove
the product's actual claim, while deferring the parts that would require
standing up a lot of unrelated infrastructure first:

| Piece | Status |
|---|---|
| Escrow deposit / release / refund | **Real** — signed Stellar transactions against the deployed contract, real testnet balances move |
| Timelock enforcement | **Real** — the contract itself panics on an early refund; the API also pre-checks and returns a clean `409` instead of surfacing a raw chain error |
| Custodial key management | **Real** — keypairs are generated, Friendbot-funded, and trustlined on first use, persisted in SQLite |
| FX rate quote (`/api/stellar/path`) | **Simulated** — a hardcoded rate table, display-only. Building real multi-currency Stellar SDEX liquidity for GBP/EUR/USD/CAD ⇄ NGN/KES/GHS was explicitly out of scope for this phase |
| Settlement currency | **Placeholder** — a custom testnet asset, `BEAMX`, stands in 1:1 for the invoice's display amount. Real NGN/KES/GHS liquidity is future work |
| AI invoice OCR / advisor chat | **Real when configured** — calls Gemini if `GEMINI_API_KEY` is set; otherwise falls back to a scripted local simulator so the app still works with zero config |

## Architecture

```
┌────────────────┐      /api/*       ┌──────────────────┐      Soroban RPC      ┌───────────────┐
│  beam-frontend  │ ───────────────▶ │   beam-backend    │ ────────────────────▶ │  Stellar       │
│  (React/Vite)   │                  │  (this repo)       │                       │  testnet       │
└────────────────┘                  │                     │                       │  BeamEscrow    │
                                     │  ┌───────────────┐  │                       │  contract      │
                                     │  │ SQLite         │  │                       └───────────────┘
                                     │  │ invoices,      │  │
                                     │  │ escrows,       │  │
                                     │  │ custodial_keys │  │
                                     │  └───────────────┘  │
                                     └──────────────────────┘
```

- **Custodial signing model**: the backend holds one funded sender keypair,
  one oracle keypair, and generates+funds a keypair per biller the first
  time it sees that merchant name. It signs every transaction server-side —
  there's no wallet-extension flow in this phase (see beam-contract's README
  for why that's an acceptable trust model for now).
- **`@stellar/stellar-sdk`'s `contract.Client`** is used instead of hand-rolled
  XDR construction: it fetches the contract's spec from the network and gives
  typed-ish `deposit`/`release`/`refund` calls that handle
  simulate → assemble → sign → send → poll under the hood. See
  `backend/stellar.ts`.
- **`node:sqlite`** (`DatabaseSync`) is the persistence layer — no native
  bindings, ships in Node itself, and needs no special-casing in the esbuild
  bundle step. Data lives in `data/beam.sqlite` (gitignored).

## Setup

Requires Node with `node:sqlite` support (Node 22.5+; this project has been
run on Node 24).

```sh
npm install
cp .env.example .env
```

### Environment variables

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Optional. Leave as the placeholder to run the local AI simulator instead of calling Gemini. |
| `PORT` | Port the API listens on (default `3000`). |
| `BEAM_ESCROW_CONTRACT_ID` | Deployed `BeamEscrow` contract address (see beam-contract's README for the currently-deployed testnet id). |
| `BEAM_ASSET_CODE` | Placeholder settlement asset code, `BEAMX`. |
| `BEAM_ISSUER_PUBLIC_KEY` / `BEAM_ISSUER_SECRET_KEY` | The account that issued `BEAMX`. Used to trustline+fund new biller accounts. |
| `BEAM_TOKEN_CONTRACT_ID` | The Stellar Asset Contract (SAC) wrapper address for `BEAMX` — this is the `token` argument passed into the contract's `deposit()`. |
| `BEAM_ORACLE_PUBLIC_KEY` / `BEAM_ORACLE_SECRET_KEY` | The single oracle key used to sign every `release()` call. |
| `BEAM_SENDER_PUBLIC_KEY` / `BEAM_SENDER_SECRET_KEY` | The one custodial "sender wallet" for this MVP — pre-funded with XLM and a `BEAMX` trustline/balance. |
| `STELLAR_NETWORK_PASSPHRASE` / `STELLAR_RPC_URL` / `STELLAR_FRIENDBOT_URL` | Network config, defaults point at Stellar testnet. |

**None of the secret keys above should ever be committed.** `.env` is
gitignored; only `.env.example` (with placeholder values) is tracked.

### Run

```sh
npm run dev     # tsx server.ts, http://localhost:3000
```

Pair with [beam-frontend](https://github.com/Stellar-s-Beam/beam-frontend) —
its dev server proxies `/api/*` here by default.

### Build for production

```sh
npm run build   # esbuild bundle -> dist/server.cjs
npm start        # node dist/server.cjs
```

## API reference

All bodies/responses are JSON. `Invoice` fields returned by every endpoint
below: `id, recipientName, amountDue, currency, purpose, merchantName,
merchantAddress, status, timestamp, gasFeeStellar, digitalReceiptId?,
prepaidToken?, sourceAsset?, sourceAmount?, releaseTimestamp?
(ms epoch), depositTxHash?, releaseTxHash?, refundTxHash?`.

### `POST /api/stellar/path`
Simulated FX quote (display-only — see table above).
```sh
curl -X POST localhost:3000/api/stellar/path -H 'Content-Type: application/json' \
  -d '{"sourceAsset":"GBP","sourceAmount":150,"targetAsset":"NGN"}'
```

### `GET /api/invoices`
All invoices/escrows — the frontend's source of truth on load.

### `GET /api/escrow/:invoiceId`
Poll one invoice/escrow's current status.

### `POST /api/escrow/deposit`
Real on-chain deposit. Generates/funds the merchant's custodial key if this
is the first invoice for that `merchantName`, then calls the contract's
`deposit()`.
```sh
curl -X POST localhost:3000/api/escrow/deposit -H 'Content-Type: application/json' -d '{
  "recipientName": "Tariq Okafor",
  "amountDue": 15000,
  "currency": "NGN",
  "purpose": "School Fees",
  "merchantName": "Greenwood High School, Lagos",
  "merchantAddress": "G-SCHOOL-GA37...K8",
  "sourceAsset": "GBP",
  "sourceAmount": 8,
  "lockSeconds": 120
}'
```
`lockSeconds` is optional (default `120` — a short demo timelock; production
would use 72h). Returns `{ success, invoice }` with a real `depositTxHash`
and `releaseTimestamp`.

### `POST /api/escrow/release`
Oracle-signed release. Body: `{ invoiceId, fulfillmentNote? }`. On success,
`digitalReceiptId` is derived from the real `releaseTxHash`
(`"SBT-" + first 8 hex chars, uppercased`), and a `prepaidToken` is generated
for `Utility Bill` invoices.

### `POST /api/escrow/refund`
Sender-signed clawback. Body: `{ invoiceId }`. Returns `409` with the
invoice's `releaseTimestamp` if the on-chain timelock hasn't elapsed yet —
this is checked backend-side before even attempting the chain call, so
callers get a clean rejection instead of a raw contract panic.

### `POST /api/gemini/scancopilot`
Invoice OCR (`type: "scanner"`) or advisor chat (`type: "advisor"`). Falls
back to a scripted local simulator when `GEMINI_API_KEY` isn't configured.

## Data model

```sql
CREATE TABLE invoices (
  id TEXT PRIMARY KEY, recipient_name TEXT, amount_due REAL, currency TEXT,
  purpose TEXT, merchant_name TEXT, merchant_address TEXT, status TEXT,
  timestamp TEXT, source_asset TEXT, source_amount REAL, gas_fee_stellar REAL,
  digital_receipt_id TEXT, prepaid_token TEXT
);

CREATE TABLE escrows (
  invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
  contract_id TEXT, token_contract_id TEXT,
  sender_pubkey TEXT, merchant_pubkey TEXT, oracle_pubkey TEXT,
  lock_seconds INTEGER, release_timestamp INTEGER,
  deposit_tx_hash TEXT, release_tx_hash TEXT, refund_tx_hash TEXT
);

CREATE TABLE custodial_keys (
  role TEXT PRIMARY KEY,   -- 'merchant:<merchantName>' (sender/oracle come from env, not this table)
  public_key TEXT, secret_key TEXT   -- testnet only; not a production-safe storage pattern
);
```

## Troubleshooting

- **`node:sqlite` experimental warning** on startup is expected and
  harmless — it's Node's own flag, not an error.
- **Transient `fetch failed` / `ETIMEDOUT` / `Account not found` errors**
  from `/api/escrow/deposit` are almost always Stellar testnet RPC/Friendbot
  flakiness, not a code bug — retry the request.
- **`403` on `git push` / repo access** — unrelated to this app, but if
  you're setting up CI against this repo and see permission errors, check
  which GitHub account your credential helper is actually using
  (`gh auth status`); a stale cached credential for a different account is a
  common cause.

## Known limitations

- Custodial keys (sender, oracle, and per-merchant secrets) are stored in
  plaintext in SQLite. Fine for a testnet demo; not how you'd hold real funds.
- No authentication/authorization on any endpoint — anyone who can reach the
  API can trigger a deposit/release/refund. Acceptable for a single-user demo,
  not for a multi-tenant deployment.
- `/api/stellar/path` doesn't do any real path-finding; see beam-contract's
  README for the reasoning behind keeping FX simulated for this phase.
