# 0166: `chdf pull` table/exclude filtering, `Tuple`/`JSON`/`Decimal` aliases, integer annotation hints, RMV clauses, and catalog scaling

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#526` (extends decisions `0119`, `0139`, `0160`)
- **Evidence:** `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/spec.md` (§4.1, §4.3, §4.6, §6.1), `src/dtype.ts`, `src/viewmeta.ts`, `src/catalog.ts`, `src/pull.ts`, `src/io.ts`, `src/connect.ts`, `src/arrow.ts`, `src/local.ts`, `src/builtins.ts`, `src/sources.ts`, `src/info.ts`, `src/cli.ts`, `test/pull.test.ts`, `test/catalog.test.ts`, `test/cli.test.ts`, `test/io.test.ts`, live verification against ClickHouse 26.8 (`ch268`) and latest (`chnew`), `npm run gates`

## Context

Five pull, type-codegen, metadata, and scaling gaps existed in `chdf pull` and its offline catalog/view metadata contracts:

1. **`chdf pull --table` ignored on server/local pulls and missing `--exclude` (`src/cli.ts`, `src/pull.ts`):** `ALLOWED_FLAGS.pull` and `SUBCOMMAND_USAGE.pull` advertised `--table`, but `pullServerSnapshot()` never read `flags["table"]` and `--exclude` was rejected as unknown. Users pulling specific subsets from large multi-table databases had no way to include or exclude comma-separated bare names, `db.table` pairs, or `*` wildcards.
2. **Modeled `Tuple`, `JSON`, and `Decimal32|64|128|256` fidelity (`spec/contracts.ts`, `src/pull.ts`, `src/dtype.ts`, `src/catalog.ts`, `src/io.ts`):**
   - `typesOf()` had no `tuple` or `json` branch in `staticType()`, emitting `TOpaque` in `.d.ts` even though `TTuple` and `TJson` existed in `spec/contracts.ts` (decision `0139`), breaking `.tupleAt(1)` and `.jsonPath(...)` on generated catalogs.
   - `ChDtype` omitted `{ kind: "json" }`, forcing `JSON` and parameterized `JSON(...)` through `{ kind: "opaque", text }` workarounds (`dtypeToJsonSchema` also emitted `{}` instead of `{ type: "object" }`).
   - `dtypeOf()` in `src/pull.ts` parsed only `Decimal(p, s)` and lacked `Decimal32(s)`, `Decimal64(s)`, `Decimal128(s)`, and `Decimal256(s)` alias support (dropping them to `opaque`).
3. **Integer annotation hints discarded (`src/pull.ts`):** `domainOf()` gated annotated dimension value lists strictly to `type.kind === "string"`, discarding declared integer hints even though `TInt<W, Signed, Hint>` and `CHECK col IN (1, 2, 3)` support integer autocomplete unions (decision `0119`).
4. **RMV `OFFSET`, `EMPTY`, and `POPULATE` dropped (`spec/contracts.ts`, `src/viewmeta.ts`, `src/catalog.ts`, `src/info.ts`, `src/pull.ts`):** `parseViewMeta()` tokenized `OFFSET <interval>` only to discard it and skipped `EMPTY` and `POPULATE`, losing schedule offset, empty-initial-state, and populate flags from `RefreshMeta` / `ViewMeta`, canonical cadence, `catalog()` validation, `info()`, and `.d.ts` JSDoc.
5. **500-table pull bottlenecks (`src/pull.ts`, `src/cli.ts`):** `snapshotOf()` ran `pulled.columns.filter(...)` inside `pulled.tables.flatMap(...)` ($O(T \times C)$), and `pullServerSnapshot()` ran `--profile` (`conn.observe`) sequentially across tables rather than with bounded concurrency.

## Decisions

1. **Server/local `--table` & `--exclude` filtering (`src/pull.ts`, `src/cli.ts`):**
   - Add `"exclude"` to `ALLOWED_FLAGS.pull` (rejecting `--exclude` on `--file` with `E-TYPE`) and support comma-separated bare `table`, qualified `db.table`, and `*` glob patterns (`concept__*`, `*_tmp`) across both `--table` and `--exclude`.
   - When `--db` / `--databases` is omitted and `--table` contains qualified `db.table` patterns, infer concrete databases directly (plus `system.databases` `LIKE` discovery for wildcard `db*` qualifiers, keeping `currentDatabase()` whenever any unqualified pattern exists).
   - Build parameterized `system.tables` and `system.columns` SQL predicates (`IN {Array(String)}` / `= {String}` / `LIKE {String}` escaping `\`, `%`, `_` — verified on ClickHouse 26.8, latest, and embedded `chdb` per L8), preserving `(engine = 'MaterializedView' OR (<filter>))` on `system.tables` so excluded RMVs still cross-link `rmvSourceView` onto included target tables without emitting excluded RMVs in `snapshot.tables`. Filter withheld-DDL warnings and `--overlay` entries consistently to included tables.
2. **Add `ChDtype` `{ kind: "json"; text?: string }`, emit `TTuple` / `TJson`, and normalize `Decimal32|64|128|256` (`spec/contracts.ts`, `src/dtype.ts`, `src/catalog.ts`, `src/pull.ts`, `src/io.ts`, `src/connect.ts`, runtime modules):**
   - Add `| { readonly kind: "json"; readonly text?: string }` to `ChDtype` so bare `JSON` maps to `{ kind: "json" }` and parameterized `JSON(...)` preserves its schema definition string without losing typed JSON handling (`dtypeToJsonSchema` -> `{ type: "object" }`, `observeOneTable` skips `json`, `catalog()` preserves backward compatibility for legacy `{ kind: "opaque", text: "JSON" }` snapshots).
   - Parse `Decimal32|64|128|256(s)` in `src/pull.ts` `dtypeOf()` and match canonical `Decimal(9|18|38|76, s)` output (and in `catalog.ts` `column()`) without relaxing strict non-canonical rejections.
   - Update `staticType()` in `src/pull.ts` to emit `TJson` for JSON columns and `TTuple<readonly [ColType<...>, ...]>` for non-empty `Tuple(...)` columns (and import `TJson`/`TTuple`/`ColType` cleanly).
3. **Integer `annotations` hints (`src/pull.ts`):**
   - Allow `domainOf()` to accept `annotated` dimension lists on `type.kind === "int"` columns by validating strict integer strings and canonicalizing via `canonical(BigInt(raw), rt)` (skipping out-of-range/non-integer hints and intersecting with `CHECK` lists when both exist).
4. **RMV `OFFSET`, `EMPTY`, and `POPULATE` metadata (`spec/contracts.ts`, `src/viewmeta.ts`, `src/catalog.ts`, `src/info.ts`, `src/pull.ts`):**
   - Add optional `readonly offset?: string` and `readonly empty?: boolean` to `RefreshMeta`, and optional `readonly populate?: boolean` to `ViewMeta`.
   - Record them in `parseViewMeta()`, validate in `src/catalog.ts`, format `OFFSET` inside `RmvSourceInfo.cadence` (`toRmvSourceInfo`), and surface them in `info()` and `.d.ts` JSDoc.
5. **Catalog pull and profile scaling (`src/pull.ts`, `src/cli.ts`):**
   - Pre-index `pulled.columns` once into a `Map<string, Row[]>` keyed by `${database}\0${table}` in `snapshotOf()` ($O(T + C)$).
   - Execute `chdf pull --profile` table observation (`conn.observe`) with bounded concurrency (`4`), collecting per-table `observations` and access warnings deterministically in catalog table order.

## Consequences

- `chdf pull --table` and `--exclude` filter large ClickHouse instances cleanly and safely under L8 while preserving accurate RMV target lineage.
- Pulled `.d.ts` files expose full static typing for `Tuple(...)` (`.tupleAt(1)`), `JSON` (`.jsonPath(...)`), `Decimal32|64|128|256`, and annotated `<= 32`-bit integer hint unions.
- RMV snapshots retain `OFFSET`, `EMPTY`, and `POPULATE` metadata across pull, validation, `info()`, and `.d.ts` JSDoc, and 500-table pulls scale linearly without sequential observation stalls.
