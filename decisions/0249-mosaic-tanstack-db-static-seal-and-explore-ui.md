# 0249: `@chdf/chdf/mosaic`, TanStack DB adapters, static bundle sealing, URL state, and Explore/Studio UI

2027-01-01 · accepted · issue #752

**Context.** Interactive analytical apps need four complementary primitives without growing `core.gzip` or adding runtime dependencies:

1. Sub-millisecond browser/edge cross-filtering and brushing over a single pre-aggregated ClickHouse cube (`uwdata/mosaic#1452`), preserving `Measure.kind` re-aggregation safety so ratio, snapshot, and non-additive measures are never naively summed.
2. Zero-dependency TanStack DB collection configuration descriptors alongside the existing TanStack Query v5 / SWR / React 19 adapters in `@chdf/chdf/react` (ADR 0240, 0243).
3. Zero-server, zero-DDL static sealed bundles (`seal(..., { target: "static" })`, `chdf seal --target static`, and `createStaticSealedClient()`) that run in browsers, edge workers, and static hosts while keeping `@chdf/chdf/sealed` compiler-free, Arrow-free, and Node-free.
4. Pure URL-state round-tripping (`requestToSearchParams` / `searchParamsToRequest`) and a zero-CDN, CSP-safe Tufte-slate Explore / Studio UI (`createExploreHandler`, `startExploreServer`, `chdf explore`, `chdf studio`).

**Decision.**

1. **New zero-dependency subpath `@chdf/chdf/mosaic` (`src/mosaic.ts`):**
   - Registered as the 22nd `package.json` export (`./mosaic`) and classified under `Experimental` in `docs/semver.md`.
   - Defines structural `@uwdata/mosaic-core`-compatible interfaces (`MosaicQuery`, `MosaicConnector`, `MosaicArrowTableLike`) with zero `@uwdata/mosaic-core` or runtime dependencies, zero `node:*` built-ins, and zero static Arrow/Flechette imports (`getArrowCodec()` is queried lazily when `type: "arrow"` is requested, throwing `E-CAPABILITY` if `@chdf/chdf/arrow` is not loaded).
   - `createHybridPreaggConnector(source, options?)` accepts a live ClickHouse `Connection`/`LocalConnection`, a `SealedClient` (with `queryId`), a `LocalFrame`, a `Table`, or plain rows. For remote/local connections it executes a single read-only binned `SELECT` (parameterized, identifier-quoted per L8, `readonly = 1` setting), hydrates the cube via `toLocal()`, and serves subsequent cross-filter/brush `query()` calls locally.
   - Re-aggregation strictly honors `Measure.kind`: `"additive"` sums values; `"ratio"` recomputes `sum(numerator) / sum(denominator) * (scale ?? 1)` (returning `null` on zero denominator, refusing with `E-ROLE` if numerator/denominator columns are absent); `"snapshot"` refuses `sum` across multiple time bins (`E-ROLE`) and supports `last`/`first`/`mean`; `"nonAdditive"` refuses `sum`/`mean`/`avg` (`E-ROLE`) and permits `min`/`max`/`count`/`first`/`last`.
   - Structured Mosaic queries and a constrained, read-only single-table `SELECT` parser reject DDL/DML/subqueries/comments (`E-LAW` / `E-CAPABILITY`).

2. **URL state serialization (`src/mosaic.ts`):**
   - `requestToSearchParams(req)` and `searchParamsToRequest(params, model?, policy?)` are pure L10 functions placed in `@chdf/chdf/mosaic` so neither `core.gzip` nor `sealed.gzip` grows and `@chdf/chdf/sealed` stays compiler-free.
   - Both reject forbidden keys (`__proto__`, `constructor`, `prototype`), non-finite numbers, malformed JSON, and oversized inputs. When a `SemanticModel` is passed, `searchParamsToRequest()` delegates to `validateRequest(model, raw, policy)` so full `RequestPolicy` (allow-lists, `requiredFilters` RLS, `requireTimeRange`, `maxWindow`, `maxLimit`, `maxGroupBy`, `maxWhereClauses`) is enforced; without a model it enforces strict structural/allow-list checks. URL values are never interpolated into SQL (L8).

3. **TanStack DB zero-dependency descriptors (`src/react.ts`):**
   - Add `sealedCollectionOptions(client, id, config, opts?)` and `semanticCollectionOptions(source, tableOrConfig, opts?)` returning frozen structural TanStack DB collection config objects (`id`, `getKey`, `queryKey`, `queryFn`, `sync`, cursor/incremental options, schema metadata) with zero React or TanStack DB runtime dependency.

4. **Static bundle sealing (`spec/contracts.ts`, `src/seal.ts`, `src/sealed.ts`, `src/cli.ts`):**
   - Widen `SealTarget` with `"static"`, add `SealedStaticEntry`, `StaticSealedDataset`, `StaticSealBundle`, `StaticSealedClientOptions`, add the `"static"` branch to `SealManifest`, and add optional `staticData` / `staticFormat` on `SealOptions` and `staticBundle` on `SealOutput` / `SealTargetOutput` (type-only additions; contract runtime member count stays `686 / 686`).
   - `seal(..., { target: "static" })` refuses `serverOnly` params, omits raw SQL from `SealedStaticEntry` (storing only `artifact`, `format`, and optional `rowCount`), computes a deterministic SHA-256 `bundleHash` over canonical `{ manifest, datasets }`, emits `static-bundle.json` and per-query `data/<hash>.json` (or `.arrow.b64` / CLI `.arrow`) artifacts, and supports optional detached HMAC-SHA256 / Ed25519 signing.
   - `chdf seal --target static` writes the manifest, `static-bundle.json`, optional signature, and per-query data files to `--out`. When `--data <json>` is given it bakes precomputed datasets; when `--url` or `--local` is passed it executes zero-param queries read-only to materialize the snapshots.
   - `createStaticSealedClient(bundle, options?)` in `@chdf/chdf/sealed` stays 100% compiler-free, Arrow-free, and Node-free. It validates `manifest` (via `verifyManifest()`), optional `bundleHash` (`sha256Hex` + `constantTimeEqualHex`), and optional HMAC/Ed25519 signatures, serves embedded JSON/base64-Arrow datasets or lazy Web-`fetch` artifacts under `baseUrl` (rejecting path traversal), requires exact variant matches when a dataset defines parameter `variants` (preventing cross-tenant/filter leakage), and builds immutable `TableImpl` results using pure JS (`getArrowCodec()` used only if already registered by the caller for Arrow datasets).
   - `createEndpointTransport()` explicitly rejects `manifest.target === "static"` with `E-CAPABILITY`.

5. **Zero-CDN Tufte-slate Explore & Studio UI (`src/mosaic.ts`, `src/explore.ts`, `src/cli.ts`):**
   - `createExploreHandler(source, options?)` in `@chdf/chdf/mosaic` is a pure Web-Fetch handler serving an embedded Tufte-slate HTML application (zero external `<script>`, `<link>`, `<img>`, or `@import` CDN URLs) plus JSON endpoints (`/api/meta`, `/api/query`, `/api/facets`, `/api/kpis`, `/api/ops`, `/health`).
   - All dynamic text and embedded JSON are strictly escaped against XSS (`escHtml`, `safeJsonForScript`), and HTML responses emit strict security headers including a deterministic SHA-256 `script-src` CSP hash (no `'unsafe-inline'` for scripts), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`.
   - Includes four tabs: Datasette-style faceted table explorer, Rill-style KPI cards and inline SVG sparklines honoring `Measure.kind`, `quak`-style Code & Seal drawer (canonical DSL/SQL + `seal()` snippet), and Drizzle-Studio-style migrations/ops tab.
   - Node-only `src/explore.ts` exports `startExploreServer(options?)` (wired into `chdf explore` and `chdf studio`, where `studio` defaults `initialTab` to `"ops"`), and is added to `isCliModule` in `tools/build.ts` alongside `src/dev.ts` so esbuild keeps root subpath imports intact.

**Consequences.** `core.gzip` delta is `0 B`, `package.json` `dependencies` remains empty, `@chdf/chdf/sealed` stays compiler-/Arrow-/Node-free, and `@chdf/chdf/mosaic` stays Node-free and free of static Arrow/Flechette imports. Reopen if `@uwdata/mosaic-core` or TanStack DB introduces breaking structural contract changes.
