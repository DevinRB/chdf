# 0256: Cryptographic Analytical Receipts (`@chdf/chdf/receipt`), MCP Audit Profile & `chdf verify-receipt`

2027-01-01 · accepted · issue #777

**Context.** Audited BI, AI-agent query gateways, and regulated analytical workflows need tamper-evident records proving which guarded query ran (or was refused), under which tenant and policy, in what causal order, and signed with either a shared secret (`hmac-sha256`) or an asymmetric key (`ed25519`). Existing SHA-256, HMAC-SHA256, constant-time hex comparison, base64url, UTF-8, and Ed25519 public-key import helpers lived privately inside `src/sealed.ts`. Any new audit subpath must remain pure TypeScript with zero `node:*` imports, zero compiler modules, zero Arrow/Flechette or `hyparquet`/`icebird` dependencies, zero runtime dependencies, zero bytes added to `core.gzip`, and preserve default MCP server responses (`test/mcp.test.ts`, golden snapshots) byte-for-byte.

**Decision.**

1. **Extract shared pure-TS crypto helpers (`src/crypto-shared.ts`, internal only).**
   - Re-export `sha256Bytes`, `sha256Hex`, `hmacSha256Hex`, and `constantTimeEqualHex` from `./sha256.ts`, and move `encodeUtf8Buf`, `bytesToBase64Url`, `base64UrlToBytes`, `decodeBase64Flexible`, `parseHexBytes`, and `resolveEd25519CryptoKey` out of `src/sealed.ts`.
   - Extend `resolveEd25519CryptoKey` to accept Ed25519 public JWK objects and JSON strings (rejecting private JWKs containing `d` and PEM private keys) alongside WebCrypto `CryptoKey`, SPKI PEM, 64/88-char hex, base64/base64url, and raw 32/44+ byte arrays.
   - Refactor `src/sealed.ts` to import these helpers from `./crypto-shared.ts` with zero behavioral change.

2. **New 27th subpath `@chdf/chdf/receipt` (`src/receipt.ts`, `dist/receipt.{js,d.ts}`).**
   - Zero `node:*`, zero compiler, zero Arrow/Flechette, zero `hyparquet`/`icebird`, and zero runtime dependencies; self-contained `dist/receipt.d.ts` verified on both TS 5.0 (floor) and TS 7.0 (current) in ESM and CommonJS.
   - **`GENESIS_RECEIPT_HASH`:** 64 lowercase hex zeros (`"0".repeat(64)`).
   - **`canonicalJson(value)` / `hashPayload(payload)`:** Deterministic sorted-key JSON serializer rejecting forbidden prototype-pollution keys (`__proto__`, `constructor`, `prototype`), circular references, excessive depth (`> 64`), non-finite numbers, `bigint`, and non-JSON objects with `ChdfError("E-VALUE", ...)`; normalizes `-0` to `0`. `hashPayload` computes domain-separated `SHA-256("chdf-receipt-payload-v1\n" + canonicalJson(payload))`.
   - **`createReceipt(input)` / `createReceiptAsync(input)`:**
     - `createReceipt` is strictly synchronous and L10-pure (requires explicit ISO-8601 `issuedAt`; zero clock, randomness, network, or storage calls). Supports unsigned (`algorithm: "none"` or omitted `key`) and pure-TS RFC 2104 `"hmac-sha256"`. Deep-clones and deep-freezes `payload` and the returned receipt so caller mutations cannot invalidate digests.
     - `createReceiptAsync` adds WebCrypto `"ed25519"` signing (base64url 64-byte signature over domain-separated `chdf-receipt-sig-v1` envelope binding `alg`, optional `keyId`, and `receiptHash`).
   - **`verifyReceipt(receipt, options?)` / `verifyReceiptAsync(receipt, options?)`:** Fail-closed non-throwing verification returning structured `{ ok, receiptHash, payloadHash, algorithm, signed, signatureValid, errors }`. Rejects forbidden/unexpected keys, algorithm downgrade (unsigned receipt when verification key provided, or HMAC/unsigned when `publicKey` provided), missing key for signed receipts, `keyId` mismatches, `prevHash` mismatches, tampered payload/header hashes, and invalid HMAC/Ed25519 signatures (constant-time hex compare for HMAC).
   - **`verifyReceiptChain(receipts, options?)` / `verifyReceiptChainAsync(receipts, options?)`:** Validates `prevHash` linkage from `expectedGenesis` (default `GENESIS_RECEIPT_HASH`), optional monotonic `issuedAt` ordering (`requireMonotonicTime`), per-receipt hash and signature checks, returning `{ ok, count, headHash, failures }`.
   - **`createReceiptLedger(options?)`:** Pure append-only ledger helper tracking `genesisHash`, `headHash()`, `count()`, `append()`, serialized `appendAsync()` (preventing concurrent async chain forks), `list()`, `verify()`, `verifyAsync()`, `export()`, and `toNdjson()`.

3. **Opt-in MCP audit profile (`src/mcp.ts`).**
   - Add optional `receipts?: McpReceiptOptions` to `McpServerOptions` (default `undefined`; existing server responses, tools, resources, and tests remain unchanged).
   - Export `MCP_RECEIPTS_RESOURCE_URI = "chdf://receipts/chain"`.
   - When configured, emit exactly one hash-chained `ALLOW` or `REFUSE` receipt per call across `query_semantic_model`, `run_sealed_query`, `query_safe_plan`, and `chdf_app_drilldown` (including validation, policy, redaction, budget, and capability refusals). Receipts record safe summary metadata (`tool`, `decision`, `model`, `query`, `planHash`, `sqlHash`, `rowCount`, `truncated`, `redactedColumns`, `causalOk`, `drilldown.source`/`filterColumns`, `errorCode`, truncated `reason`, `tenantId`) — never raw row values, `params`, or `serverParams`.
   - Share a single `ReceiptLedger` across per-request `authorize()` servers inside `createMcpHandler()`.
   - Register `chdf://receipts/chain` in `resources/list` and `resources/read` only when `receipts` is enabled.

4. **CLI `chdf verify-receipt` (`src/cli.ts`, 25th CLI command).**
   - Accepts a file path or `-` (stdin); auto-detects single receipt JSON, JSON receipt array, ledger export object (`{ genesisHash, receipts }` when `receiptVersion` is absent), or NDJSON.
   - Flags: `--hmac-key`, `--hmac-key-env` (preferred, with argv secret warning for `--hmac-key`), `--public-key`, `--public-key-file`, `--expected-genesis`, `--require-signature`, `--json`.
   - Prints a concise summary (or JSON) and exits `0` when valid, `1` on tampered, invalid, missing-key, or parse failures.

5. **Packaging & governance (`26 -> 27` subpath exports).**
   - Register `./receipt` across `package.json`, `tools/build.ts` (`CLI_ROOT_SUBPATHS`, declaration emit, `entryPoints`, isolation guard, TS 5.0/7.0 ESM/CJS verification, neutral edge smoke test), `site/generate.ts`, `docs/semver.md` (`Experimental`), `test/guide.test.ts`, `test/m6.test.ts`, `test/pack.test.ts`, `tools/smoke-tarball.ts`, and concise `spec/data/docs.json` entries (keeping `guide.gzip` well below its `64,000 B` ceiling).
   - Zero changes to `src/index.ts`, `spec/contracts.ts`, `spec/spec.md`, or `LAWS.md`.

**Consequences.**
- Core bundle impact: **+0 B** (`core.gzip` unchanged).
- `src/sealed.ts` reuses `src/crypto-shared.ts` with no increase in duplicated crypto code.
- Default MCP servers incur zero audit overhead and preserve byte-for-byte compatibility.
- Reopen if external transparency-log anchoring, key-rotation rings (`keyId` -> key lookup map), or streaming NDJSON verification for multi-gigabyte logs are needed in a future wave.
