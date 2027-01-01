# Semantic Versioning & Deprecation Policy

`@chdf/chdf` follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) (`MAJOR.MINOR.PATCH`), governed by [decision 0149](../decisions/0149-m6-1-0-scope-semver-and-open-questions.md).

During the pre-1.0 (`0.x`) beta period, minor releases (`0.y.0`) may introduce breaking changes with release-note migration guidance, while patch releases (`0.y.z`) contain backward-compatible fixes only. Beginning at **`1.0.0` (Milestone M6)**, stability guarantees follow the tiers below.

---

## Stability tiers at 1.0

### Stable (`1.x` SemVer guarantees)

Breaking changes to these surfaces require a major release (`2.0.0`+) after a deprecation period:

| Surface | Covered contract |
| :-- | :-- |
| `@chdf/chdf` | Core typed query DSL (`Frame`, `Expr`, `Agg`), `tableRef`, `catalog`, `connect`, `sql`, `toIR`, `loadPlan`, `canonicalize`, `planHash`, `rolesOf`, `advise`, `checkCausal`, `expr`/`where`, `dictGet`, `law`, `t`, `fn`/`aggFn`, folded helpers (`createModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`, `toLocal`, `toSource`, `parseSource`, `ts`, `exact`), and `Table` / `ChdfError` |
| `@chdf/chdf/sealed` | `verifyManifest`, `migrateManifest`, `bindSealedParams`, `createEndpointTransport`, `createSealedClient`, `createSealedHandler`, and manifest signing/verification helpers (`canonicalManifestPayload`, `signManifest`, `verifyManifestSignature`, `signManifestAsync`, `verifyManifestSignatureAsync`) |
| `@chdf/chdf/seal` | Build-time sealing (`seal`, `pruneHashes`, `synthesizeMv`, `synthesizeBackfill`, `sealedTypesOf`) |
| `@chdf/chdf/arrow` | Standalone `ArrowStream` codec registration and LZ4/Zstd decompression |
| `@chdf/chdf/guide` | Programmatic DSL reference (`guide`, `help`, `functionDocs`, `lookupDoc`, `searchDocs`) |
| `@chdf/chdf/guide/packs` | Optional pack documentation catalog registration into `@chdf/chdf/guide` |
| `@chdf/chdf/io` | Pure client-side table I/O (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`, `toMarkdown`, `toSerializableRows`, `toJsonSchema`) |
| `chdf` CLI | Command names, CLI flags, exit codes, `--json` output schemas, and `chdf pull --types` `.d.ts` declaration structure |
| Public TypeScript types | All exported declarations in [`spec/contracts.ts`](../spec/contracts.ts) and emitted `dist/*.d.ts` for stable entry points |
| Error & advisory codes | `ErrorCode` and `AdvisoryCode` string identifiers in [`spec/data/errors.json`](../spec/data/errors.json) and [`spec/spec.md`](../spec/spec.md) §13 |
| Wire & manifest schemas | `SealManifest` (`sealVersion: "1.0" | "1.1"` with `"0.5"` migration), `EndpointSpec` (`schemaVersion: "1.0"`), and (once Milestone M6 freezes) `CatalogSnapshot` (`snapshotVersion: "1.0"`) and `Plan` (`irVersion: "1.0.0"`) per [`spec/spec.md`](../spec/spec.md) §12.4 |

### Experimental (`0.x`-style at 1.0)

The following entry points remain **`0.x`-style experimental** in `1.0.0`. Minor releases (`1.y.0`) may refine signatures, return shapes, or defaults with release-note callouts and migration notes before graduating to stable in a subsequent minor or major release:

- **Domain analytics packs (all 7 subpaths):**
  - `@chdf/chdf/packs/qf`
  - `@chdf/chdf/packs/macro`
  - `@chdf/chdf/packs/futures`
  - `@chdf/chdf/packs/otel`
  - `@chdf/chdf/packs/analytics`
  - `@chdf/chdf/packs/genai`
  - `@chdf/chdf/packs/ops`
- **Local embedded driver:** `@chdf/chdf/chdb`
- **External table-function builders & offline schema hydration:** `@chdf/chdf/sources` (including `fromDdl`, `fromStandardSchema`, `moduleOf`, `typesOf`, `typesDirOf`)
- **IDE language service plugin:** `@chdf/chdf/ts-plugin` (and the companion VS Code extension under [`editors/vscode/`](../editors/vscode/README.md))
- **Guardrailed MCP server & LLM tool adapters:** `@chdf/chdf/mcp`
- **Schema-as-code DDL, migrations & catalog seeding:** `@chdf/chdf/ddl`
- **Zero-dependency React / TanStack Query / SWR adapters:** `@chdf/chdf/react`
- **Pure-JS Parquet reader/writer & HTTP Range pruning:** `@chdf/chdf/parquet`
- **Mosaic hybrid pre-agg connector, URL state & zero-CDN Explore UI:** `@chdf/chdf/mosaic`
- **Apache Ossie / Open Semantic Interchange (OSI) converter:** `@chdf/chdf/ossie`
- **ODCS v3.2 data contracts & vectorized statistical checks:** `@chdf/chdf/contracts`
- **Provenance-linked audience views & `<chdf-explore>` Web Component:** `@chdf/chdf/audience`
- **Pure-JS edge/browser Apache Iceberg lakehouse engine:** `@chdf/chdf/lake`
- **Cryptographic analytical receipts & hash-chained audit ledger:** `@chdf/chdf/receipt`
- **Spatial analytics, H3/crosswalk workflows, MVT tiles & WKB/EWKB/WKT codecs:** `@chdf/chdf/geo`

---

## Explicitly excluded from SemVer compatibility

Changes to the outputs below are **not** SemVer breaking changes in patch or minor releases (provided query semantics under `L3`, `L4`, `L9`, and `S1`–`S27` in [`LAWS.md`](../LAWS.md) remain preserved):

1. **Exact formatted SQL text (`CompiledQuery.sql` / `wireSql`).** Compiler lowerings, internal stage aliases (`_chdf_0`, `_chdf_a0`), generated parameter slot names (`_chdf_p0`), CTE decomposition, and whitespace/parenthesization may evolve in minor or patch releases for performance, ClickHouse compatibility, or correctness fixes. Do not assert exact SQL strings across `@chdf/chdf` upgrades in production code.
2. **`planHash` across compiler or IR revisions.** `planHash` is deterministic for a given `(irVersion, plan)` under `L15`, but canonicalization or IR changes across releases are not guaranteed to preserve historical `planHash` digests.
3. **`compilerVersion`-pinned sealed query hashes (`SealedRouteEntry.hash`, `EndpointSpec.hash`, `q_<hash>`).** Sealed route and view hashes cover the compiled SQL payload, parameter types, and result-affecting settings for the active `compilerVersion`. Any compiler SQL lowering refinement changes the resulting SHA-256 hash.
4. **Human-readable prose.** Error message sentences (`ChdfError.message`, `ChdfError.suggestion`), advisory descriptions, and `chdf guide` prose formatting may improve in any release; programmatic callers should match on stable `ErrorCode` / `AdvisoryCode` values and structured fields (`code`, `verb`, `path`, `httpStatus`, `retryable`).

### Upgrade path for sealed deployments

Because sealed hashes intentionally track exact server SQL (`spec/spec.md` §12.2):

1. **Re-seal on upgrade:** After upgrading `@chdf/chdf`, run `chdf seal` (or `seal()`) to regenerate `manifest.json` and target server artifacts (`handlers.xml`, `endpoints.json`, `views.sql`, `direct.sql`, `mv.sql`) with the new content-addressed `/q/<hash>` routes or `q_<hash>` views.
2. **Zero-downtime additive rollout:** Deploy the newly generated server routes/views **alongside** active legacy routes/views before switching client bundles to the new `manifest.json`, so in-flight browser tabs built against the previous manifest keep succeeding.
3. **Manifest schema migration:** Existing `sealVersion: "0.5"` manifests remain readable by `@chdf/chdf/sealed` via `migrateManifest()` and `verifyManifest()` (`migratedFrom: "0.5"`), as documented in [`spec/spec.md`](../spec/spec.md) §12.4.
4. **Retiring old hashes:** Once older client manifests are out of service, run `chdf seal --prune` (or `pruneHashes()`) to identify unreferenced hashes safe to remove from server configs or views.

---

## Support windows

| Dependency / Runtime | Supported window | Notes |
| :-- | :-- | :-- |
| **Node.js** | `>= 22.18` | Matches `package.json` `engines.node`; verified continuously on Node 22 LTS and Node 24 in [CI](../.github/workflows/ci.yml). Raising the minimum Node requirement is a major bump post-1.0 (minor pre-1.0). |
| **TypeScript** | `>= 5.0` through current TS 7 native (`tsgo`) | `5.0.4` (`ts-floor`) is set by `const` type parameters; verified on every commit against both `ts-floor` and current TypeScript (`^7.0.2`) via `contracts (floor)` and `contracts (current)` gates. |
| **ClickHouse** | `26.8 LTS` through latest release (plus embedded `chdb`) | Targets the default (new) analyzer only (`enable_analyzer=0` dropped per [decision 0075](../decisions/0075-drop-old-analyzer-and-orchestration.md)); verified across the 22-cell conformance matrix ([`nightly.yml`](../.github/workflows/nightly.yml), `test/support.json`). |
| **Browsers** | Modern evergreen Chromium, Firefox, and Safari | ESM + Web Fetch + WebCrypto (`Ed25519` / `SubtleCrypto`) + optional OPFS; browser bundles verified via Playwright E2E and `npm run browsers`. |

### Module formats (ESM & CommonJS)

- **ESM (`import`):** Every entry point in [`package.json`](../package.json) (enumerated in [`spec/data/subpaths.json`](../spec/data/subpaths.json)) exposes `"types"` and `"import"` conditions (`"type": "module"`).
- **CommonJS (`require()` on Node `>= 22.18`):** Every ESM entry point except `@chdf/chdf/ts-plugin` has zero top-level `await` and exposes a `"default"` condition beside `"import"` (and `@chdf/chdf/ts-plugin` also ships `"require": "./dist/ts-plugin.cjs"`), so `require("@chdf/chdf")`, `require("@chdf/chdf/sealed")`, and all subpath exports load synchronously in CommonJS on Node `>= 22.18` (checked with TypeScript `>= 5.8` `"module": "NodeNext"` and TypeScript 7 `"module": "NodeNext"` or `"CommonJS"`).
- **Universal fallback (`await import(...)`):** Dynamic `await import("@chdf/chdf")` / `await import("@chdf/chdf/sealed")` works across all CommonJS Node environments and older TypeScript configurations (`< 5.8` or `"moduleResolution": "node16"`).

---

## Deprecation policy

1. **Marking:** Any deprecated API, option, CLI flag, or entry point receives a `@deprecated` JSDoc tag specifying the replacement and earliest removal version, paired with a runtime or static notice where appropriate (for example, a CLI `stderr` warning or compiler advisory).
2. **Pre-1.0 (`0.x`) and Experimental subpaths:** Deprecated items remain functional for at least **one minor release** (`0.y.0` → `0.(y+1).0`) before removal. Experimental subpaths (listed under **Experimental** above and in [`spec/data/subpaths.json`](../spec/data/subpaths.json)) retain this one-minor-release deprecation window during `1.x`.
3. **Post-1.0 (`>= 1.0.0`) Stable surfaces:** Deprecated stable APIs, CLI flags, `ErrorCode` values, and contract types remain functional for the remainder of the current major release line and are removed no earlier than the **next major release** (`(X+1).0.0`).
4. **Security exceptions:** If preserving a deprecated behavior creates an unmitigable security vulnerability (documented in [`SECURITY.md`](../SECURITY.md)), a patch release may restrict or fail-closed that behavior immediately with a security advisory.
