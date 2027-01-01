# 0253: `@chdf/chdf/audience` — Provenance-Linked Audience Views & `<chdf-explore>` Web Component

2027-01-01 · accepted · issue #756

**Context.** Analytical findings shared with executives, customers, and auditors need single-file, zero-CDN HTML reports and embeddable read-only widgets whose every metric, table, and chart links directly back to verified sealed or resolved query provenance (`queryId`, `planHash`, `compilerVersion`, `sql`, `asOf`, `meta.ledger`, causal status, and exact bound row/column). Core `@chdf/chdf` must retain **zero runtime dependencies**, **0 B delta to `core.gzip`**, and keep `guide.gzip` below `63,000 B`.

**Decision.**

1. **New zero-dependency subpath `@chdf/chdf/audience` (`src/audience.ts`, `dist/audience.{js,d.ts}`):**
   - Imports only `./codec.ts`, `./errors.ts`, `./sha256.ts`, and `./takes.ts` (zero `node:*`, zero compiler, zero Arrow/Flechette, zero `hyparquet`, zero runtime dependencies). Arrow-encoded `StaticSealBundle` datasets are decoded lazily via `getArrowCodec()`.
   - **`defineAudienceView(spec)`**: Validates and deeply freezes an audience-view definition binding prose/Markdown sections to verified query outputs (`metrics`, `tables`, `charts`), narrative metadata (`title`, `subtitle`, `author`, `audience`, `updatedAt`), explicit query allow-lists (`queries`), and `Measure.kind` / formatting rules. Throws `ChdfError` (`E-TYPE`, `E-NAME`, `E-VALUE`) on forbidden prototype keys (`__proto__`, `constructor`, `prototype`), malformed interpolation tokens, invalid options, unknown template directive kinds, or query references outside `spec.queries`.
   - **`renderAudienceHtml(view, outputsOrBundle, options?)`**: Pure synchronous (L10) renderer emitting a zero-CDN, CSP-strict single-file Tufte-slate HTML report:
     - **Interpolation syntax:**
       - `{{metric:id.col}}` (or named alias `{{metric:name}}`) with optional `| row=N`, `| format=number|integer|percent|bps|currency:CODE|compact|decimal:N|string`, `| label=...`, `| kind=additive|ratio|snapshot|nonAdditive`.
       - `{{table:id}}` (or named alias) with optional `| limit=N`, `| cols=a,b,c`, `| title=...`.
       - `{{chart:id}}` (or named alias) with optional `| kind=bar|line|sparkline`, `| x=col`, `| y=col`, `| width=N`, `| height=N`, `| limit=N`, `| title=...`, `| measure=additive|ratio|snapshot|nonAdditive`.
     - **Verified outputs:** Accepts a `StaticSealBundle` (verifying `bundleHash` via canonical SHA-256 by default when `verifyBundle !== false`), a resolved `Record<string, Table | Row[] | { rows, columns?, meta?, provenance?, sql?, asOf? }>` map, or a JSON string. Fails loudly (`E-NAME` / `E-VALUE` / `E-MANIFEST`) on missing query IDs, missing columns, out-of-bounds row indexes, or tampered bundle hashes when `strict !== false`.
     - **`Measure.kind` safety:** Respects `additive`, `ratio`, `snapshot`, and `nonAdditive` roles across metric badges and inline SVG charts (`ratio`/`snapshot`/`nonAdditive` are never naively summed or stacked; `snapshot`/`ratio` default to line charts with explicit role badges and `<title>` notes; SVG coordinates are guaranteed finite).
     - **Provenance graph & clickable drawer:** Embeds a strictly escaped JSON provenance graph (`<script type="application/json" id="chdf-provenance">`) recording report metadata, `bundleHash`/`bundleVerified`, query provenance (`queryId`, `planHash`, `hash`, `compilerVersion`, `sql`, `asOf`, `ledger`, `causal`, `advisories`, `rowCount`, `columns`), and every resolved binding (`id`, `kind`, `query`, `column`, `row`, `format`, `measureKind`, `value`). Each metric, table, and chart renders a clickable provenance button linked to both a pure-HTML `<details>` drawer (works with JS disabled) and an interactive drawer hydrated via `createElement`/`textContent` (zero `innerHTML`).
     - **XSS & CSP isolation:** Zero raw HTML passthrough in Markdown prose (everything is HTML-escaped prior to safe inline wrapping for `` `code` ``, `**bold**`, and `*italic*`). JSON inside `<script>` escapes `<` → `\u003c`, `>` → `\u003e`, `&` → `\u0026`, U+2028 → `\u2028`, and U+2029 → `\u2029`. Emits zero external `<script>`, `<link>`, `<img>`, or font URLs and enforces `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-...'; style-src 'sha256-...'; img-src data:; base-uri 'none'; form-action 'none'">` (no `'unsafe-inline'`, no `frame-ancestors` in `<meta>`).
   - **`defineChdfExploreElement(tagName?)`**: Registers `<chdf-explore>` (default) Shadow-DOM Custom Element:
     - **SSR/Node-safe:** Gracefully returns `{ tagName, defined: false, reason: "customElements-unavailable" }` when `customElements` or `HTMLElement` is absent; idempotent when already defined.
     - **Strict DOM APIs:** Renders Tufte-slate header, KPI strip with `Measure.kind` badges and inline SVG sparklines, sortable/capped data table, and clickable `<details>` provenance drawer inside `attachShadow({ mode: "open" })` using exclusively `createElement`, `createElementNS`, `createTextNode`, `textContent`, and `setAttribute` — zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval`.
     - **Safe data loading:** Accepts data via `.data` / `.bundle` properties, embedded child `<script type="application/json">`, or `data-src` attribute (same-origin enforced by default unless `data-allow-cross-origin` is set; rejects non-`http:`/`https:`/relative schemes such as `javascript:`, `vbscript:`, and `data:`), using an explicit `.fetcher` override or `globalThis.fetch`.

2. **Node-only CLI helper (`src/audience-cli.ts`) & `chdf audience build`:**
   - Adds `chdf audience build <view.ts|.json> --data <bundle.json> --out <report.html> [--title ...] [--strict[=false]] [--generated-at ...] [--json]`.
   - Parses JSON specs with forbidden-key validation and loads JS/TS view modules via native ESM `import()` (zero `eval` / `new Function` / `vm`).
   - Registers `src/audience-cli.ts` in `isCliModule` and `"./audience.ts": "./audience.js"` in `CLI_ROOT_SUBPATHS` inside `tools/build.ts` so esbuild preserves root subpath imports cleanly.

3. **Packaging & governance:**
   - Registers `"./audience"` across `package.json`, `tools/build.ts` (`ENTRIES`, declaration emit, isolation checks, TS 5.0/7.0 checks, and neutral edge smoke test), `test/guide.test.ts`, `site/generate.ts`, `docs/semver.md` (`Experimental`), `test/m6.test.ts`, `test/pack.test.ts`, and `tools/smoke-tarball.ts` (`24 -> 25` exports).
   - Adds ultra-concise entries for `defineAudienceView`, `renderAudienceHtml`, and `defineChdfExploreElement` to `spec/data/docs.json`.
   - Zero changes to `src/index.ts`, `spec/contracts.ts`, `spec/spec.md`, or `LAWS.md`.

**Consequences.**
- Core bundle impact: **+0 B** (`core.gzip` unchanged).
- `guide.gzip` stays well under `63,000 B` (ceiling `64,000 B`).
- Single-file HTML reports execute safely offline and under strict CSP without CDN dependencies or `'unsafe-inline'`.
- Reopen if interactive cross-filtering across embedded `<chdf-explore>` instances or signed HTML detached envelopes are required in a follow-up wave.
