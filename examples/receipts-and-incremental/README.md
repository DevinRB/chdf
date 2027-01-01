# Cryptographic Analytical Receipts & Incrementalization (Offline)

Demonstrates two zero-dependency, edge-safe capabilities shipped in Waves F14–F15:

1. **Cryptographic Analytical Receipts (`@chdf/chdf/receipt`, ADR `0256`)** — hash-chained `ALLOW` and `REFUSE` proofs using HMAC-SHA256 (sync, L10-pure with explicit `issuedAt`) and WebCrypto Ed25519 (async), with tamper detection and NDJSON export.
2. **Role-Aware Incrementalization & Feldera/DBSP SQL (`@chdf/chdf/seal`, ADR `0257`)** — `planIncrementalization()` routes simple aggregations to ClickHouse incremental MVs (`AggregatingMergeTree`) and stateful joins/windows to Feldera/DBSP ANSI/Calcite SQL (`emitFelderaSql()`) with event-time role `LATENESS` inference.

## Run Locally

```bash
npm run build
node examples/receipts-and-incremental/index.ts
```

CLI equivalents (against real files/modules):

```bash
npx @chdf/chdf verify-receipt ./chain.ndjson --hmac-key-env CHDF_RECEIPT_KEY --require-signature
npx @chdf/chdf incremental ./queries.ts livePnl --format feldera --lateness "5 MINUTE"
```
