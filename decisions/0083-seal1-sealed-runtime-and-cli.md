# 0083: SEAL1 — `chdf/sealed` compiler-free runtime, `chdf/seal` build-time sealer, and `chdf` CLI

2026-11-30 · accepted · issues #285, #48 (SEAL1, M4 thin slice) · follows decisions 0032, 0078, 0079, 0082

**Context.**

- Decision 0079 prioritized the deployable M3+M4 thin slice immediately after M2 Wave 1.
- `chdf/sealed` and the `chdf` CLI ship as dedicated subpath entry points and a Node `bin` entry (`BUDGETS.md`, spec §3.2), adding zero bytes to `core.gzip`.
- Spec §12.2 requires:
  - A compiler-free runtime (`chdf/sealed`) that validates manifests (L11), validates and binds parameters including closed Enum domains (`E-VALUE`) before sending, and executes shape-locked `SealedCall` requests with zero SQL on the wire for `handlers` and `endpoints`.
  - A build-time sealer (`seal`, `pruneHashes`) emitting `SealManifest` (version `"0.5"`) + server artifacts for `handlers` (ClickHouse `predefined_query_handler` XML), `views` (definer-security parameterized views DDL), `endpoints` (ClickHouse Cloud endpoint JSON specs), and `direct` (settings profile SQL).
  - Resolving O-4 ("Whether ClickHouse parameterized views accept `SQL SECURITY DEFINER`") empirically on both ClickHouse 26.8 LTS and 26.11.

**Decision.**

1. **Decouple `src/wire.ts` from the compiler.**
   - `zeroWireValue()` in `src/wire.ts` uses leaf `parseDtype()` from `src/dtype.ts` instead of `typeOf()` from `src/load.ts`, and `src/wire.ts` exports `authHeaders()`.
   - `chdf/sealed` (`src/sealed.ts`) imports only leaf wire, dtype, error, result, and RowBinary modules — zero bytes of `sql.ts`, `expr.ts`, `bind.ts`, `frame.ts`, `load.ts`, `catalog.ts`, `roles.ts`, `evidence.ts`, `formula.ts`, or `rewrite.ts` — and zero Node-only APIs (L10 pure for non-Promise exports).
2. **`chdf/sealed` entry point (`src/sealed.ts`).**
   - Exported as `"./sealed": "./src/sealed.ts"` in `package.json`, measured and held in `BUDGETS.md` as `sealed.gzip` (`16.2 kB` gzip standalone vs `99.9 kB` core; replaces the open `8 KB [HYP M4]` placeholder in `BUDGETS.md` and `spec/spec.md` §3.2 because the standalone bundle includes the lossless 41-type RowBinary decoder, L8/wire parameter escaping, strict manifest validator, and full client-side type + closed-Enum validation).
   - Exports `verifyManifest`, `bindSealedParams`, `createEndpointTransport`, and `createSealedClient`.
   - `createEndpointTransport` (`kind: "endpoint"`) refuses `CompiledQuery` (`E-CAPABILITY`) and unknown hashes (`E-NAME`), dispatches `/q/<hash>` with zero SQL on the wire for `handlers`/`endpoints`, backtick-quoted parameterized view calls for `views`, and manifest SQL + settings for `direct`, sending optional parameter presence flags (`_chdf_set_<name>`) cleanly.
3. **`chdf/seal` build-time sealer (`src/seal.ts`) and baked-literal security invariant.**
   - Exported as `"./seal": "./src/seal.ts"` in `package.json` (`seal`, `pruneHashes`).
   - Refuses raw SQL (`raw`, `rawQuery`) unless `allowRaw: true` (`E-IR`), refuses guarded optional-parameter disjunctions on `views`/`handlers` (decision 0032), warns on `count`-exposing parameter option queries on public targets (`endpoints`/`handlers`) unless `acknowledgeCountDisclosure: true`, and warns on `direct` with `publicOrigin: true`.
   - Compiler-baked literal parameters (`compiled.params`, such as author-written `r.state.is.open`) are rendered into ClickHouse typed `CAST(...)` SQL literals in the sealed server SQL so callers cannot override author-baked predicates and ClickHouse `predefined_query_handler` / parameterized views require only caller-facing parameters.
   - Unresolved relative times (`last(...)`, `ago(...)`) stay relative (§11.3) without emitting `now()`: `seal()` rewrites `DateTime64(9, 'UTC')` relative slots to a single typed `now` parameter using `addNanoseconds({now:DateTime64(9, 'UTC')}, CAST('-<ns>' AS Int64))`.
4. **Parameterized views with `SQL SECURITY DEFINER` (O-4 resolved on 26.8 & 26.11).**
   - Verified on both ClickHouse `26.8.51.4` and `26.11.6.4` that `CREATE OR REPLACE VIEW db.q_<hash> SQL SECURITY DEFINER AS SELECT ... WHERE ({_chdf_set_p:UInt8} = 0 OR ...)` creates and executes cleanly with `SELECT * FROM db.q_<hash>(...)` (and `SELECT * FROM db.q_<hash>` for zero-parameter views).
5. **`chdf` CLI (`src/cli.ts`, `"bin": { "chdf": "./src/cli.ts" }`).**
   - Zero-dependency Node 22+ CLI supporting `chdf pull` (catalog snapshot + `.d.ts`), `chdf seal` (manifest + server artifact + `--prune`), `chdf check` (compile + advise check), and `chdf doctor` (capability probe report).

**Evidence.**

- `chdf/sealed` measures `16 205 B` gzip standalone with zero compiler bytes in esbuild metafile, and `core.gzip` remains under ceiling (`99.9 kB`).
- Live ClickHouse `26.8.51.4` and `26.11.6.4` verified parameterized and zero-parameter views with `SQL SECURITY DEFINER`, typed `CAST(...)` literals (`Enum8`, `Float64`, `nan`/`-0`/`inf`, `UInt256`, `Decimal`, `DateTime64(9, 'UTC')`, `Array`), `addNanoseconds` relative times, and end-to-end sealed dogfood query execution via `chdf/sealed` and `chdf` CLI.

**Consequences.**

- Authors can run `chdf pull` → write declarative queries → `chdf check` → `chdf seal --target handlers|views|endpoints|direct` → ship a `16.2 kB` compiler-free `chdf/sealed` runtime to browsers or edge functions with zero SQL on the wire and client-side closed-Enum enforcement.
- `core.gzip` does not grow.
