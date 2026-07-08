# BEAM Backend

Express API for BEAM Purpose-Bound Money. Persists invoices/escrows in SQLite
and drives the deployed [BeamEscrow](https://github.com/Stellar-s-Beam/beam-contract)
contract on Stellar testnet via `@stellar/stellar-sdk` — deposit, release, and
refund calls are real testnet transactions, not simulated.

## Run locally

```sh
npm install
cp .env.example .env   # fill in the Stellar keys/contract ids
npm run dev
```

Runs on `http://localhost:3000`. Pair with [beam-frontend](https://github.com/Stellar-s-Beam/beam-frontend)
(its dev server proxies `/api` here).

## Endpoints

- `POST /api/stellar/path` — simulated FX quote (display-only; see decision notes below)
- `GET /api/invoices` — all invoices/escrows
- `GET /api/escrow/:invoiceId` — poll one invoice/escrow
- `POST /api/escrow/deposit` — real on-chain deposit into BeamEscrow
- `POST /api/escrow/release` — real oracle-signed release
- `POST /api/escrow/refund` — real sender-signed clawback (rejects with 409 before the on-chain timelock elapses)
- `POST /api/gemini/scancopilot` — Gemini-backed invoice OCR / advisor chat, with a local simulator fallback when no API key is set

## Design notes

- **Custodial keys**: the backend holds funded testnet keypairs (one sender, one oracle, one per biller — generated + Friendbot-funded + trustlined on first use) and signs every transaction server-side. No wallet extension in this phase.
- **FX stays simulated, settlement is real**: `/api/stellar/path`'s rate table is illustrative. The actual on-chain transfer moves a placeholder `BEAMX` testnet asset 1:1 against the invoice's display amount — not real NGN/KES/GHS liquidity.
- **SQLite** (`node:sqlite`, zero native deps) is the persistence layer — `data/beam.sqlite`, gitignored.
