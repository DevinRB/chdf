# 0111: M3 owner rulings (O-20, O-22, O-27) and Milestone M3 closure

2026-12-04 · accepted (owner ruling) · closes #47

## Context

All core M3 capabilities from `spec/spec.md` §15 (static advisor, three guard modes, full overflow matrix, cache tiers and time quantization, bounded discovery including `chdf pull --profile` in PR #342), all four M3 ergonomics items (#55, #56, #131, #155 in PR #341), and all three M3 laws (`L6/overflow`, `S22/overflow`, `L14/observed`) were implemented and passing. Only the three M3 open questions (`O-20`, `O-22`, `O-27`) remained before closing #47 and Milestone M3, while #264 (`E4-cloud`) stays additive per decision 0075 and owner direction.

## Decisions

### 1. O-20 — Dictionary lookups are a typed core AST node (`dictGet`)

- **Core AST node:** Add `{ kind: "dictGet", dictionary, attribute, keys, orNull?, default? }` to `ExprNode` and export a free-standing `dictGet(dictionary, attribute, key, options?)` builder.
- **Offline validation & non-opacity:** `dictGet` is accepted in `loadPlan` safe mode (L11) without widening `allowFunctions`, produces zero `opaque` ledger entries, and is transparent to `checkCausal` and column pruning. Pass 1 (`bind.ts`) validates `dictionary` (qualified `"database.name"` or unambiguous `"name"`, resolved to `"database.name"` for L9 independence from `currentDatabase()`), `attribute`, key arity, key types (supporting exact match, narrow-to-wide same-sign integer widening for `FLAT`/`HASHED` `UInt64` keys, `Enum` → `String` lookup, and untyped `param()` key/default inheritance per S25), and `default` compatibility against `CatalogSnapshot.dictionaries`, deriving the output type without `.as(type)`.
- **Verified ClickHouse 26.8 / 26.11 lowering:**
  - Dictionary name and attribute name travel as bound `{_chdf_pN:String}` parameters (L8, verified on 26.8 and 26.11 both live and after `chdf seal` `CAST('...' AS String)` inlining).
  - Composite keys (`keys.length > 1`) emit `tuple(k0, k1, ...)`.
  - Probing ClickHouse 26.8.51.4 and 26.11.6.4 showed two server pitfalls: (a) ClickHouse 26.8 throws `Code: 349 CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN` on `dictGetOrNull(..., Nullable(K))` (fixed in 26.11), and (b) both 26.8 and 26.11 throw `Code: 349` on `dictGet(..., tuple(Nullable(K1), K2))`. Lowering therefore guards any nullable key expression with `if(isNull(...), CAST(NULL, 'Nullable(T)'), ...)` (using `let1` / `arrayMap` single-evaluation for compound expressions per L13) and passes `assumeNotNull(...)` into the dictionary call, producing consistent NULL-on-NULL-key semantics across both servers and under `min_count_to_compile_expression=0`.
  - ClickHouse rejects `Nullable(Array/Map/Tuple)` (`Code: 43`) and rejects a `Nullable` default on a non-nullable attribute (`Code: 349`); Pass 1 rejects both with `E-TYPE`.
- **`values()` label hydration:** `frameInfo` propagates dimension `labels: { dictionary, attribute }` onto `Field.domain.labels`, and `values()` hydrates `ValueItem.label` by projecting `dictGet(dictionary, attribute, r.value, { orNull: true })` over the `LIMIT limit + 1` result (omitting `label` when absent or `NULL`).
- **Canonical source (`spec/source.ebnf`):** `dictGet('db.dict', 'attr', key[, orNull: true | default: expr])` (with `[k1, k2]` for composite keys).

### 2. O-22 — Keep uniform first-blocks row cap default; add opt-in `window` on `values()` / `describe()`

- **Default unchanged:** Bounded discovery (`values()`, `describe()`, `observe()`) keeps the uniform first-blocks row cap (`budget.discoveryRows`, 10M default, decision 0016 / 0030) so static, historical, and non-time-leading tables never silently return empty or scan full tables.
- **Opt-in `window?: FixedDurationInput`:** Add `window?: FixedDurationInput` to `ValuesOptions` and `DescribeOptions`. When supplied, discovery narrows the frame via `frame.last(window)` on the frame's `eventTime` role (failing with `E-TYPE` if `eventTime` is absent or `window` is not a fixed duration) *before* applying the `discoveryRows` cap, enabling MergeTree partition/sorting-key time pruning for recent-value typeaheads and profiles while bounding work. Because `window` samples a time slice rather than the whole frame, `complete` is honestly reported as `false` (L6), and `meta.asOf` records the resolved instant; callers wanting a complete list for a narrowed frame continue to use `frame.last("7d").values("col", { scan: "full" })`.

### 3. O-27 — No result-level laws on `frame.expect(law.*)`

- **Decision:** Keep `law.*` and `Plan` (`frame.expect(...)`) strictly relational/data-level (`unique`, `notNull`, `causal`). Do not add result-level operational SLAs (`complete`, `exact`, `freshWithin`) to `expect(law.*)`, avoiding `planHash` and cache-key fragmentation (§3.1) and preserving separation between pure relational semantics and runtime/transport metadata (`Table.meta`).
- **Possibilities to revisit later:** If ergonomic fail-closed assertions over result metadata are requested in practice, consider adding them outside the plan IR — either as `ExecOptions` flags (for example, `collect({ requireComplete: true, requireExact: true })`) or as a pure post-result assertion helper over `Table` / `Table.meta` so `planHash` and cache keys remain unaffected.

### 4. Milestone M3 closure

- Update `Last milestone closed: M3.` in `LAWS.md` (`L6/overflow`, `S22/overflow`, and `L14/observed` are all passing and pinned; `48/48` laws checked).
- Close #47. Keep #264 (`E4-cloud`) additive and non-blocking (decision 0075).

## Consequences

- `spec/spec.md` (§3.1, §4.3, §4.4, §4.5, §5.1, §10, §16), `spec/contracts.ts`, `spec/source.ebnf`, `spec/source.corpus`, `spec/data/`, and `LAWS.md` are updated in the same PR.
- `dogfood/tables.ts` defines a real ClickHouse dictionary (`chdf.issue_labels`) backed by `chdf.issues`, `dogfood/catalog.json` pulls it, and `dogfood/queries.ts` exercises `dictGet` end-to-end.
- `test/engine.test.ts` pins `dictGet`, `values()` label hydration, and `values({ window })` / `describe({ window })` across embedded ClickHouse, ClickHouse 26.8, and ClickHouse 26.11 under default settings and `min_count_to_compile_expression=0`.
