# 0142: Wire & Manifest v1.0 Stability Freeze and Detached Manifest Signing (Wave D1)

- **Date:** 2026-12-11
- **Status:** Adopted
- **Issues:** #444
- **Evidence:** `test/sealed.test.ts` (RFC 4231 HMAC-SHA256 test vectors 1/2/3/4/6/7 + `constantTimeEqualHex`; `seal()` emitting `sealVersion: "1.0"`; seamless `"0.5"` -> `"1.0"` migration via `migrateManifest()`, `verifyManifest()`, `bindSealedParams()`, and `createSealedClient()`; future `"2.0"` / legacy `"0.4"` / missing / non-string version rejection with `E-MANIFEST`; synchronous `signManifest()` + `verifyManifestSignature()` + tamper detection across SQL, `planHash`, `target`, parameter types, `sealVersion` downgrade, and `keyId`; async WebCrypto `Ed25519` `signManifestAsync()` + `verifyManifestSignatureAsync()` with wrong-key and tamper rejection; signed `createSealedHandler()` and `EndpointSpec.schemaVersion` enforcement); `test/security.test.ts`; `test/cli-preview.test.ts` (`chdf seal --sign-key-env CHDF_SIGN_KEY --sign-key-id prod-2026` writing `manifest.sig` and verifying end-to-end, plus missing env var / missing `--sign-key-env` refusals); `test/build.test.ts`; `spec/contracts.test-d.ts`; `tools/build.ts --verify`; `npm run gates`.

## Context

Ahead of `1.0.0`, `chdf` needs explicit wire-format stability guarantees across its four serialized artifacts (`CatalogSnapshot`, `Plan`, `SealManifest`, `EndpointSpec`) and cryptographic authentication for sealed manifests and endpoint specifications deployed to browsers, edge gateways, and CI pipelines:

1. **Manifest v1.0 freeze & backward-compatible migration:** `SealManifest` previously emitted and accepted only `sealVersion: "0.5"`, with no migration path for existing v0.5 manifests and no dedicated error code distinguishing version/signature failures from structural IR defects.
2. **Detached manifest & endpoint authentication:** While `direct` manifests and `endpoints.json` already verify per-entry SHA-256 content hashes (L8), `handlers`, `endpoints`, and `views` manifests — and the overall binding of `alias`, `planHash`, `target`, `parameters`, and `route` — benefit from a detached cryptographic signature (`manifest.sig`) verifiable in zero-dependency browser/edge runtimes without importing `node:crypto` or violating L10 purity.
3. **Secret hygiene in CLI workflows:** Signing keys passed directly on CLI argv leak into process listings and shell history; CI/CD pipelines need `--sign-key-env <VAR>` to read keys strictly from environment variables.

## Decisions

1. **`sealVersion: "1.0"` freeze & `E-MANIFEST` error code (`spec/contracts.ts`, `spec/spec.md` §12.4 & §13, `spec/data/errors.json`, `spec/data/fixes.json`):**
   - Upgrade `SealManifest` to `sealVersion: "1.0"` (with optional `generatedAt?: string` and `migratedFrom?: "0.5"`), emitted by default from `seal()`.
   - Add `LegacySealManifest` (`sealVersion: "0.5"`) and `SealManifestInput = SealManifest | LegacySealManifest`.
   - Export `migrateManifest(raw: unknown): SealManifest` from `@chdf/chdf/sealed` and invoke the same validator in `verifyManifest()`:
     - Accepts `"1.0"` natively and migrates legacy `"0.5"` manifests seamlessly to frozen v1.0 shape with `migratedFrom: "0.5"`.
     - Rejects unsupported, legacy (`"0.4"`), future (`"2.0"`), missing, or non-string `sealVersion` values with `ChdfError("E-MANIFEST", ...)`.
   - Add optional `schemaVersion?: "1.0"` on `EndpointSpec`; `createSealedHandler()` accepts omitted or `"1.0"` and rejects unsupported versions with `E-MANIFEST`.
   - Document stability and forward-compatibility rules for `CatalogSnapshot` (`snapshotVersion`), `Plan` (`irVersion`), `SealManifest` (`sealVersion`), and `EndpointSpec` (`schemaVersion`) in `spec/spec.md` §12.4.

2. **Pure-TS RFC 2104 HMAC-SHA256 & constant-time hex comparison (`src/sha256.ts`):**
   - Extend `src/sha256.ts` (zero dependencies, zero `node:*`, 100% L10-pure) with `sha256Bytes(input)`, `hmacSha256Hex(key, message)` (RFC 2104 compliant, including keys > 64-byte block size), and `constantTimeEqualHex(a, b)` (looping strictly over `b.length` while folding length differences into the XOR accumulator).

3. **Canonical signing payload & detached signing APIs (`src/sealed.ts`, `src/seal.ts`):**
   - Define `ManifestSignature = { readonly alg: "hmac-sha256" | "ed25519"; readonly sig: string; readonly keyId?: string }`.
   - Export `canonicalManifestPayload(manifestOrEndpoints)` producing a deterministic, domain-separated, sorted-key UTF-8 payload (`chdf-manifest-v1\n` for `SealManifest` covering `sealVersion`, `target`, optional `generatedAt`/`migratedFrom`, and `queries` sorted by `(hash, alias)`; `chdf-endpoints-v1\n` for `EndpointSpec[]` sorted by `(hash, route)`). When `keyId` is present, it is authenticated in the signing envelope (`keyId:<id>\n`) so `keyId` tampering or stripping fails verification, and signature verification runs against the manifest's pre-migration `sealVersion` to prevent version-downgrade attacks.
   - Export synchronous L10-pure HMAC-SHA256 helpers `signManifest()` and `verifyManifestSignature()` (accepting either a `ManifestSignature` object or serialized JSON string) and asynchronous WebCrypto helpers `signManifestAsync()` and `verifyManifestSignatureAsync()` supporting both `Ed25519` (`CryptoKey` via `globalThis.crypto.subtle`, pure-JS base64url with zero `Buffer` usage) and `hmac-sha256`.
   - Wire load-time HMAC-SHA256 enforcement (`{ signature, verifyKey, keyId }`) into `verifyManifest()`, `createEndpointTransport()`, `createSealedClient()`, and `createSealedHandler()`, throwing `E-MANIFEST` on missing, malformed, mismatched, wrong-`keyId`, or tampered payloads (and guiding callers passing `ed25519` signatures to `verifyManifestSignatureAsync()`).
   - Add optional `signKey?: string | Uint8Array` and `signKeyId?: string` to `SealOptions`, populating `SealOutput.signature`.

4. **CLI signing flags (`src/cli.ts`):**
   - Add `--sign-key-env <VAR>` and `--sign-key-id <id>` to `chdf seal`.
   - Read the signing secret exclusively from `process.env[VAR]` (refusing unset/empty env vars or `--sign-key-id` without `--sign-key-env` with `E-TYPE`) and emit sibling canonical JSON `manifest.sig` alongside `manifest.json`.

## Consequences

- `@chdf/chdf/sealed` and `@chdf/chdf/seal` remain 100% zero-`node:*`, compiler-free (`sealed`), Arrow-free (`sealed`), and L10-pure across Node, browsers, and neutral edge runtimes (with `process`, `Buffer`, and `global` removed).
- Core `@chdf/chdf` imports zero bytes of `seal.ts`, `sealed.ts`, or `sha256.ts` (gaining only the single `E-MANIFEST` fix string in `spec/data/fixes.json`), and `guide.gzip` stays well below its `35 000 B` ceiling.
- Existing v0.5 manifests continue to verify and execute without breaking changes via automatic migration to v1.0, while v1.0 manifests and detached signatures are locked for `1.0.0`.
- Closes #444.
