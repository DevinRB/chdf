// 11 progressive hands-on lessons across 4 phases (Explore & Research -> Declarative -> Stamp & Publish -> Domain Packs)
// and 37 standalone recipes (all 7 packs, S3/R2/Iceberg, bitemporal finance, auto-hydration, cursors, DDL/migrations, MCP/LLM tools, pure-JS Parquet, ODCS/Ossie/Mosaic/Audience, receipts/incrementalization, and spatial/GeoParquet) for the chdf playground.
// Every snippet is verified against the real ClickHouse Playground catalog schemas:
// default.uk_price_paid, default.github_events, default.stock, default.hackernews, default.hackernews_history.

import type { LessonDiagramId } from "./diagrams.ts";
import { CHDF_SEALED_GZIP_KB } from "./generated-libs.ts";
import type { CompileOutcome, LiveRunOutcome } from "./sandbox.ts";

export type LessonPhase = "explore" | "declarative" | "publish" | "packs";

export const LESSON_PHASES = [
  { id: "explore", label: "Explore & Research" },
  { id: "declarative", label: "Declarative" },
  { id: "publish", label: "Stamp & Publish" },
  { id: "packs", label: "Domain Packs" },
] as const;

export interface LessonQuickAction {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly code?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface LessonRef {
  readonly id: string;
  readonly note: string;
  readonly url?: string;
}

export interface LessonCheckContext {
  readonly code: string;
  readonly compile?: CompileOutcome;
  readonly liveRun?: LiveRunOutcome;
  readonly hadBudgetBlock?: boolean;
  readonly usedLocalMode?: boolean;
  readonly openedSealTab?: boolean;
  readonly openedProvenanceTab?: boolean;
}

export interface Lesson {
  readonly id: string;
  readonly phase: LessonPhase;
  readonly step: number;
  readonly title: string;
  readonly shortTitle: string;
  readonly table: string;
  readonly tableLabel: string;
  readonly laws: readonly string[];
  readonly summary: string;
  readonly prompt: string;
  readonly hint: string;
  readonly diagram?: LessonDiagramId;
  readonly aside?: string;
  readonly refs?: readonly LessonRef[];
  readonly starterCode: string;
  readonly solutionCode: string;
  readonly defaultParams?: Readonly<Record<string, string>>;
  readonly paramPlaceholders?: Readonly<Record<string, string>>;
  readonly quickActions?: readonly LessonQuickAction[];
  readonly defaultInspectorTab?: "sql" | "provenance" | "seal" | "console";
  readonly checkComplete: (ctx: LessonCheckContext) => boolean;
}

export interface Recipe {
  readonly id: string;
  readonly title: string;
  readonly table: string;
  readonly badge: string;
  readonly description: string;
  readonly code: string;
  readonly defaultParams?: Readonly<Record<string, string>>;
}

/** One-sentence monograph reference notes for laws, semantic rules, and spec sections cited in lessons. */
export const LAW_REFS: Readonly<Record<string, string>> = Object.freeze({
  L5: "Exact non-float values: Int64, UInt64, and Decimal values arrive as bigint or DecimalValue and never pass through an IEEE 754 double.",
  L6: "Explicit completeness: meta.complete is true only when the server could not have silently truncated the result.",
  L8: "Parameterization and quoting: every value travels out-of-band as a typed ClickHouse parameter and every identifier is validated and quoted—never string-interpolated.",
  L10: "Pure synchronous APIs: every non-Promise call (including compilation and toLocal() transforms) runs with zero network, clock, randomness, or storage access.",
  L11: "Closed-set validation: external plans and JSON analytical requests validate against a closed operator allow-list in safe mode, rejecting raw SQL.",
  L12: "Role propagation: semantic clock, dimension, currency, and additivity roles propagate across verbs (and report drops) so downstream joins and roll-ups remain sound.",
  L14: "Domain and observation discipline: observed value lists carry completeness and read-time metadata and never enter compiled plans, schemas, or sealed manifests.",
  S1: "Total order requirement: an order-dependent operation compiles only when its order is total within its partition; otherwise compilation fails with E-ORDER.",
  S2: "Explicit sort placement: every sort emits explicit NULLS LAST by default, ordering NaN adjacent to NULL on the side nearer finite values.",
  S4: "Empty-input reductions: over zero rows, count, nunique, and sum return 0 while mean, quantile, and other reductions return NULL regardless of server settings.",
  S11: "Exact reductions by default: distinct counts and quantiles compile to exact ClickHouse kernels unless approx is explicitly set, and approximate columns are flagged.",
  S12: "Sample statistics by default: variance, standard deviation, and covariance use sample ddof and return NULL when fewer than ddof + 1 values exist.",
  S13: "Exact decimal arithmetic: Decimal sums, averages, and weighted averages preserve exact decimal precision instead of silently demoting to float.",
  S15: "Explicit UTC temporals: temporal literals bind as typed UTC parameters and never depend on the server's local time zone.",
  S17: "Causal time windows: a time-range window covers (t − w, t] including same-timestamp peers, returning NULL below minPeriods.",
  S25: "Closed-domain enforcement: a value outside an Enum or Bool domain fails compilation with E-VALUE; untyped parameters inherit the paired column's domain.",
  S26: "Optional parameter omission: omitting an optional parameter removes every criterion referencing it from AND, OR, or NOT; null is never treated as omission.",
  "A-KEY-FILTER": "Advisory raised when a scan lacks a filter on the table's leading MergeTree sorting-key columns, preventing primary-index granule pruning.",
  "E-BUDGET": "Preflight guard error thrown when EXPLAIN ESTIMATE exceeds budget.maxScanRows, refusing the query before ClickHouse opens data parts.",
  "§4.3": "Declarative semantic model: createModel(), summarize(), rollup(), and fromRequest() expand governed measures and derived dimensions into pure core IR.",
  "§8.1": "Role propagation (L12): additive, ratio, snapshot, and clock roles propagate across verbs so rollup() recomputes Σnum ÷ Σden instead of averaging averages.",
  "§8.3": "Frame laws and ledger: expect(law.*) proves unique, notNull, and causal invariants at compile time and records any unproven assumption in meta.ledger.",
  "§8.4": "Uniqueness evidence and total order: shared proof rule backing S1, S7, S10, S20, and L7 so joins, picks, and windows rely on explicit uniqueness rather than guesswork.",
});

function refsFor(ids: readonly string[]): readonly LessonRef[] {
  return ids.map((id) => ({ id, note: LAW_REFS[id] ?? id }));
}

/** Check whether any `.filter(...)` step in canonical source filters on `column`. */
function filtersOnColumn(rawCanonicalSource: string | undefined, column: string): boolean {
  if (!rawCanonicalSource) return false;
  const colRe = new RegExp(`(?:^|[^A-Za-z0-9_\`])${column}\\.(?:eq|ne|isIn|lt|le|gt|ge|notNull|isNull)\\b`);
  return rawCanonicalSource
    .split("\n")
    .some((line) => line.trimStart().startsWith(".filter(") && colRe.test(line));
}

export const LESSONS: readonly Lesson[] = [
  // ---- Phase 1: Explore & Research (Steps 1-5) ------------------------------
  {
    id: "autocomplete-domains",
    phase: "explore",
    step: 1,
    title: "Autocomplete & Closed Domains",
    shortTitle: "Domains",
    table: "default.uk_price_paid",
    tableLabel: "uk_price_paid · 30.2M rows",
    laws: ["S25"],
    summary:
      "Catalog snapshots carry ClickHouse types and closed Enum domains directly into TypeScript and the plan compiler.",
    prompt:
      'Add a filter on `r.type` — autocomplete opens as you type `r.` and `.eq("` (or press Option+Esc on Mac / Ctrl+Space on Windows & Linux). Try `"condo"` first to see TypeScript and chdf reject it with `E-VALUE`, then switch to `"detached"`.',
    hint: 'Add `.filter((r) => r.type.eq("detached"))` after the date filter (or pass both predicates into one `.filter(...)`).',
    aside:
      "Closed `Enum8`/`Enum16` domains reject typos before any query leaves the browser, while open `LowCardinality(String)` columns like `town` stay permissive until bounded by declared or observed value lists.",
    refs: refsFor(["S25"]),
    starterCode: `// Step 1 — Autocomplete & Closed Domains (30.2M UK property sales)
// Autocomplete opens on \`r.\` and \`.eq("\` (reopen anytime with Option+Esc / Ctrl+Space).
// Try "condo" first to see TypeScript and chdf reject it before any query runs.
db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  // Add: .filter((r) => r.type.eq("detached"))
  .select("date", "price", "type", "town", "postcode1")
  .sortBy(desc("price"))
  .limit(10)`,
    solutionCode: `db.default.uk_price_paid
  .filter(
    (r) => r.date.ge("2024-01-01"),
    (r) => r.type.eq("detached"),
  )
  .select("date", "price", "type", "town", "postcode1")
  .sortBy(desc("price"))
  .limit(10)`,
    quickActions: [
      {
        id: "try-invalid-enum",
        label: 'Try invalid "condo"',
        description: "Triggers a TypeScript type error and E-VALUE rejection (S25)",
        code: `db.default.uk_price_paid
  .filter(
    (r) => r.date.ge("2024-01-01"),
    (r) => r.type.eq("condo"),
  )
  .select("date", "price", "type", "town", "postcode1")
  .sortBy(desc("price"))
  .limit(10)`,
      },
      {
        id: "use-detached",
        label: 'Filter "detached"',
        description: "Valid closed Enum8 label",
        code: `db.default.uk_price_paid
  .filter(
    (r) => r.date.ge("2024-01-01"),
    (r) => r.type.eq("detached"),
  )
  .select("date", "price", "type", "town", "postcode1")
  .sortBy(desc("price"))
  .limit(10)`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) => {
      if (!ctx.compile?.ok) return false;
      if (ctx.compile.primaryTable?.table !== "uk_price_paid") return false;
      return filtersOnColumn(ctx.compile.rawCanonicalSource, "type");
    },
  },
  {
    id: "schema-aggregation",
    phase: "explore",
    step: 2,
    title: "Schema Evolution & Aggregation",
    shortTitle: "Aggregation",
    table: "default.uk_price_paid",
    tableLabel: "uk_price_paid · 30.2M rows",
    laws: ["S2", "S4", "S11"],
    summary:
      "Every verb evolves the static schema. After `groupBy().agg()`, only grouped keys and declared measures exist — stale columns fail immediately.",
    prompt:
      'Add `.sortBy(desc("meanPrice"))` after `.agg(...)` and press Cmd/Ctrl+Enter to run live. Notice autocomplete after `.agg()` offers only `"type"`, `"n"`, `"meanPrice"`, and `"p50"`.',
    hint: 'Append `.sortBy(desc("meanPrice"))` and click Run Live (Cmd/Ctrl+Enter).',
    aside:
      "ClickHouse itself permits ungrouped columns in some SQL contexts or settings profiles; narrowing the schema at `.agg()` turns those runtime surprises into immediate TypeScript errors.",
    refs: refsFor(["S2", "S4", "S11"]),
    starterCode: `// Step 2 — Schema Evolution & Aggregation (30.2M rows)
// After .agg(), autocomplete narrows strictly to ["type", "n", "meanPrice", "p50"].
db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  .groupBy("type")
  .agg((r) => ({
    n: count(),
    meanPrice: r.price.mean(),
    p50: r.price.quantile(0.5),
  }))
  // Add: .sortBy(desc("meanPrice"))`,
    solutionCode: `db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  .groupBy("type")
  .agg((r) => ({
    n: count(),
    meanPrice: r.price.mean(),
    p50: r.price.quantile(0.5),
  }))
  .sortBy(desc("meanPrice"))`,
    defaultInspectorTab: "sql",
    checkComplete: (ctx) => {
      if (!ctx.liveRun?.ok || ctx.liveRun.kind !== "table") return false;
      const names = new Set(ctx.liveRun.columns.map((c) => c.name));
      return names.has("type") && names.has("meanPrice");
    },
  },
  {
    id: "safe-discovery",
    phase: "explore",
    step: 3,
    title: "Safe Discovery & Local Exploration",
    shortTitle: "Discovery & Local",
    table: "default.uk_price_paid",
    tableLabel: "uk_price_paid · 30.2M rows",
    laws: ["L6", "L10", "L14"],
    summary:
      "`values()` and `describe()` inspect high-cardinality columns in one bounded server pass with explicit completeness metadata. Once a `Table` is in memory, `toLocal()` filters and sorts client-side with 0 B network.",
    prompt:
      'Run `values("town", { limit: 10 })` or `describe({ columns: ["price", "type", "town"], top: 3 })` live — or load the county summary and filter and sort it locally in the `toLocal()` bar.',
    hint: "Press Cmd/Ctrl+Enter to run bounded discovery live, or click County summary and try the `toLocal()` filter/sort controls in Results.",
    refs: refsFor(["L6", "L10", "L14"]),
    starterCode: `// Step 3 — Safe Data Discovery & Zero-Network Local Mode
// values() and describe() stay bounded to budget.discoveryRows to avoid unbounded cluster scans.
db.default.uk_price_paid
  .values("town", { limit: 10 })`,
    solutionCode: `db.default.uk_price_paid
  .describe({ columns: ["price", "type", "town"], top: 3 })`,
    quickActions: [
      {
        id: "use-values",
        label: 'values("town")',
        description: "Top 10 towns with counts in one bounded scan",
        code: `db.default.uk_price_paid
  .values("town", { limit: 10 })`,
      },
      {
        id: "use-describe",
        label: "describe(price, type, town)",
        description: "Single-pass column profile: nulls, distinct, min/max, mean, top-3",
        code: `db.default.uk_price_paid
  .describe({ columns: ["price", "type", "town"], top: 3 })`,
      },
      {
        id: "county-for-local",
        label: "County summary (toLocal)",
        description: "Fetch 30 UK counties, then filter & sort client-side with 0 B network",
        code: `// Fetch a compact county Table, then filter & sort in <1 ms via toLocal() (0 B network)
db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  .groupBy("county")
  .agg((r) => ({
    sales: count(),
    meanPrice: r.price.mean(),
    maxPrice: r.price.max(),
  }))
  .sortBy(desc("sales"))
  .limit(30)`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) =>
      ctx.liveRun?.ok === true &&
      (ctx.liveRun.kind === "values" || ctx.liveRun.kind === "profile" || ctx.usedLocalMode === true),
  },
  {
    id: "budget-guard",
    phase: "explore",
    step: 4,
    title: "Budget Guard on 11.2B Rows",
    shortTitle: "Budget Guard",
    table: "default.github_events",
    tableLabel: "github_events · 11.2B rows",
    laws: ["A-KEY-FILTER", "E-BUDGET"],
    summary:
      "Before running an unindexed scan, chdf runs `EXPLAIN ESTIMATE` and refuses queries exceeding the scan budget — naming the leading sorting keys to prune granules.",
    prompt:
      'Click Run Live first to see `E-BUDGET` block an 11.2B-row scan in ~20 ms. Then filter with `{ event_type: "WatchEvent", repo_name: "ClickHouse/ClickHouse" }` and resample `"1y"` with `{ on: "created_at", tz: "UTC" }`.',
    hint: 'Filter on the leading sorting keys `{ event_type: "WatchEvent", repo_name: "ClickHouse/ClickHouse" }`, then `.resample("1y", { on: "created_at", tz: "UTC" }).agg({ stars: count() }).sortBy("created_at")`.',
    diagram: "pruning",
    aside:
      "`EXPLAIN ESTIMATE` inspects MergeTree primary-index marks rather than data parts, so it is fast (~20 ms) and conservative—it cannot predict selectivity on non-key filters like `actor_login`.",
    refs: refsFor(["A-KEY-FILTER", "E-BUDGET"]),
    starterCode: `// Step 4 — Budget Guard on 11.2B GitHub events
// Sorting key: (event_type, repo_name, created_at)
// 1) Click Run Live first — E-BUDGET stops this full scan before ClickHouse reads data.
// 2) Then filter on leading keys event_type + repo_name to prune 11.2B -> ~165K rows.
db.default.github_events
  .filter({ actor_login: "torvalds" })
  .agg({ events: count() })`,
    solutionCode: `db.default.github_events
  .filter({ event_type: "WatchEvent", repo_name: "ClickHouse/ClickHouse" })
  .resample("1y", { on: "created_at", tz: "UTC" })
  .agg({ stars: count() })
  .sortBy("created_at")`,
    quickActions: [
      {
        id: "unindexed-scan",
        label: "Run unindexed (11.2B)",
        description: "Trigger E-BUDGET preflight guard",
        code: `db.default.github_events
  .filter({ actor_login: "torvalds" })
  .agg({ events: count() })`,
      },
      {
        id: "leading-key-prune",
        label: "Apply leading keys",
        description: "Prune 11.2B -> ~165K rows in ~15 ms",
        code: `db.default.github_events
  .filter({ event_type: "WatchEvent", repo_name: "ClickHouse/ClickHouse" })
  .resample("1y", { on: "created_at", tz: "UTC" })
  .agg({ stars: count() })
  .sortBy("created_at")`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) => {
      if (!ctx.liveRun?.ok) return false;
      if (ctx.compile?.primaryTable?.table !== "github_events") return false;
      return filtersOnColumn(ctx.compile.rawCanonicalSource, "event_type");
    },
  },
  {
    id: "causality-exact-math",
    phase: "explore",
    step: 5,
    title: "Causal Research & Exact Math",
    shortTitle: "Causal Research",
    table: "default.stock",
    tableLabel: "stock · 14.9M rows",
    laws: ["L5", "S13", "S17"],
    summary:
      "Packs expand to pure core IR: `ts.rollingStats` lowers a 30-day lookback over exact `Decimal(9, 3)` prices while `checkCausal()` certifies zero look-ahead leakage and flags any forward `shift(-1)`.",
    prompt:
      "Run the 30-day rolling stats query on AAPL and confirm `checkCausal().ok === true` in Provenance. Click Introduce look-ahead to see `checkCausal()` flag `shift(-1)` reading 1 row forward, or try `exact.std(r.price)` for Int256 variance.",
    hint: "Press Cmd/Ctrl+Enter to execute the causal rolling window live and check the Provenance tab.",
    diagram: "causal",
    aside:
      "`checkCausal()` proves structural non-leakage against declared clocks and row ordering, not that historical source rows were never backfilled—every assumption is listed explicitly in the ledger.",
    refs: refsFor(["L5", "S13", "S17"]),
    starterCode: `// Step 5 — Causal Research & Exact Decimal Math (14.9M stock rows)
// \`ts.rollingStats\` expands to core window IR with exact Decimal(9, 3) precision (S13, S17).
// Open the Provenance tab to inspect \`checkCausal()\`, or click "Introduce look-ahead" to test leakage detection.
db.default.stock
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .pipe(ts.rollingStats({ on: "date", by: "symbol", value: "price", window: "30d" }))
  .sortBy(desc("date"))
  .limit(10)`,
    solutionCode: `db.default.stock
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .pipe(ts.rollingStats({ on: "date", by: "symbol", value: "price", window: "30d" }))
  .sortBy(desc("date"))
  .limit(10)`,
    quickActions: [
      {
        id: "stock-rolling",
        label: "AAPL 30d rolling",
        description: "Causal rolling mean/std/min/max over Decimal(9,3)",
        code: `db.default.stock
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .pipe(ts.rollingStats({ on: "date", by: "symbol", value: "price", window: "30d" }))
  .sortBy(desc("date"))
  .limit(10)`,
      },
      {
        id: "introduce-lookahead",
        label: "Introduce look-ahead",
        description: "See checkCausal() flag shift(-1) reading 1 row forward",
        code: `// Look-ahead leakage test: shift(-1) reads 1 trading day forward.
// Check Provenance -> checkCausal() flags: "shift(-1) reads 1 row(s) forward."
db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .assign((r) => ({
    nextPrice: r.price.shift(-1, { by: "symbol", orderBy: "date" }),
  }))
  .select("date", "price", "nextPrice")
  .sortBy(desc("date"))
  .limit(10)`,
      },
      {
        id: "hindsight-override",
        label: "Hindsight override",
        description: "Exempt intentional oracle columns with allowLookahead while proving features causal",
        code: `// Counterfactual ("if I had known tomorrow's price..."):
// \`ma5\` is proved causal; \`nextPrice\` and \`regret\` are explicitly exempted via allowLookahead
// and recorded in Provenance -> Ledger. Leaking \`nextPrice\` into \`ma5\` would still fail E-LAW.
db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .assign((r) => ({
    ma5: r.price.mean().roll({ rows: 5, by: "symbol", orderBy: "date" }),
    nextPrice: r.price.shift(-1, { by: "symbol", orderBy: "date" }),
  }))
  .assign((r) => ({
    regret: r.nextPrice.sub(r.price),
  }))
  .select("date", "price", "ma5", "nextPrice", "regret")
  .sortBy(desc("date"))
  .limit(10)
  .expect(law.causal({ allowLookahead: ["nextPrice", "regret"] }))`,
      },
      {
        id: "exact-std",
        label: "Try exact.std() (Int256)",
        description: "Overflow-free Int256 standard deviation on uk_price_paid",
        code: `// Exact Int256 statistics via exact.std() in chdf (E19, decisions 0043, 0097)
db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  .groupBy("type")
  .agg((r) => ({
    n: count(),
    floatStd: r.price.std(),
    exactStd: exact.std(r.price),
  }))
  .sortBy(desc("n"))`,
      },
    ],
    defaultInspectorTab: "provenance",
    checkComplete: (ctx) => {
      if (!ctx.compile?.ok || !ctx.compile.causal?.ok || !ctx.liveRun?.ok) return false;
      const src = ctx.compile.rawCanonicalSource ?? "";
      return src.includes(".window(");
    },
  },

  // ---- Phase 2: Declarative (Steps 6-7) -------------------------------------
  {
    id: "typed-params",
    phase: "declarative",
    step: 6,
    title: "Typed Contracts & Injection Immunity",
    shortTitle: "Typed Contracts",
    table: "default.github_events",
    tableLabel: "github_events · 11.2B rows",
    laws: ["L8", "S15", "S26"],
    summary:
      "Replace hardcoded literals with typed parameters (`{repo:String}`), bound out-of-band and never interpolated into SQL (L8). Blank optional parameters omit their predicate completely (S26).",
    prompt:
      'Run the parameterized query live, try the SQL injection payload (`\'; DROP TABLE uk_price_paid; --`) to verify SQL stays unchanged, and toggle `minDate` to see S26 add or omit the `created_at` filter.',
    hint: 'Click "Test SQL injection" or enter `2023-01-01T00:00:00Z` for `minDate`, then press Cmd/Ctrl+Enter.',
    refs: refsFor(["L8", "S15", "S26"]),
    defaultParams: {
      repo: "ClickHouse/ClickHouse",
      minDate: "",
    },
    paramPlaceholders: {
      repo: "ClickHouse/ClickHouse",
      minDate: "e.g. 2023-01-01T00:00:00Z",
    },
    starterCode: `// Step 6 — Typed Contracts & Injection Immunity (L8, S26)
// Replace hardcoded literals with typed parameters — bound out-of-band, never interpolated into SQL.
// Leave \`minDate\` empty to see S26 omit the optional filter from the generated SQL.
const repo = param("repo", t.String);
const minDate = param.optional("minDate", t.DateTime("UTC"));

db.default.github_events
  .filter(
    { event_type: "WatchEvent" },
    (r) => r.repo_name.eq(repo),
    (r) => r.created_at.ge(minDate),
  )
  .resample("1y", { on: "created_at", tz: "UTC" })
  .agg({ stars: count() })
  .sortBy("created_at")`,
    solutionCode: `const repo = param("repo", t.String);
const minDate = param.optional("minDate", t.DateTime("UTC"));

db.default.github_events
  .filter(
    { event_type: "WatchEvent" },
    (r) => r.repo_name.eq(repo),
    (r) => r.created_at.ge(minDate),
  )
  .resample("1y", { on: "created_at", tz: "UTC" })
  .agg({ stars: count() })
  .sortBy("created_at")`,
    quickActions: [
      {
        id: "sqli-test",
        label: "Test SQL injection",
        description: "Bind '; DROP TABLE uk_price_paid; -- safely as {repo:String}",
        params: {
          repo: "'; DROP TABLE uk_price_paid; --",
          minDate: "",
        },
      },
      {
        id: "filter-2023",
        label: "Since 2023-01-01",
        description: "Bind optional minDate parameter (S26)",
        params: {
          repo: "ClickHouse/ClickHouse",
          minDate: "2023-01-01T00:00:00Z",
        },
      },
      {
        id: "reset-params",
        label: "Reset params",
        description: "Restore ClickHouse/ClickHouse with omitted optional minDate",
        params: {
          repo: "ClickHouse/ClickHouse",
          minDate: "",
        },
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) =>
      ctx.compile?.ok === true && (ctx.compile.params?.length ?? 0) > 0 && ctx.liveRun?.ok === true,
  },
  {
    id: "declarative-model",
    phase: "declarative",
    step: 7,
    title: "Declarative Semantic Model & Safe Rollups",
    shortTitle: "Declarative Model",
    table: "default.uk_price_paid",
    tableLabel: "uk_price_paid · 30.2M rows",
    laws: ["§4.3", "§8.1", "L11"],
    summary:
      "Define reusable measures and dimensions via `createModel(conn, ...)`. Every declarative `summarize()`, ratio-safe `rollup()`, and closed-policy `fromRequest()` expands to pure core IR.",
    prompt:
      "Run the governed `createModel` + `summarize()` query live. Then try Safe ratio rollup to verify `avgPrice` re-aggregates as `Σvolume / Σsales` (never a mean of means), or Governed JSON request via `fromRequest()`.",
    hint: "Press Cmd/Ctrl+Enter to run live, and inspect the SQL tab to see how `summarize()`, `rollup()`, and `fromRequest()` lower to core ClickHouse SQL.",
    diagram: "rollup",
    aside:
      "Ratio roll-ups require explicit numerator and denominator roles via `withRoles()` because ClickHouse SQL alone cannot recover whether a pre-aggregated float came from `sum(a) / sum(b)`.",
    refs: refsFor(["§4.3", "§8.1", "L11"]),
    starterCode: `// Step 7 — Declarative Semantic Model (createModel in chdf)
// Define governed measures and derived dimensions once, then query with summarize(),
// role-safe rollup(), or closed-policy JSON fromRequest().
const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
      dimensions: (r) => ({
        saleYear: r.date.dt.year(),
      }),
    },
  },
});

housing.db.default.uk_price_paid.summarize({
  where: (r) => r.date.ge("2020-01-01"),
  by: ["saleYear", "type"],
  measures: ["sales", "volume", "avgPrice"],
  orderBy: [desc("saleYear"), desc("avgPrice")],
  limit: 15,
})`,
    solutionCode: `const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
      dimensions: (r) => ({
        saleYear: r.date.dt.year(),
      }),
    },
  },
});

housing.db.default.uk_price_paid.summarize({
  where: (r) => r.date.ge("2020-01-01"),
  by: ["saleYear", "type"],
  measures: ["sales", "volume", "avgPrice"],
  orderBy: [desc("saleYear"), desc("avgPrice")],
  limit: 15,
})`,
    quickActions: [
      {
        id: "model-summarize",
        label: "Model summarize()",
        description: "Query declared measures & saleYear dimension via summarize()",
        code: `const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
      dimensions: (r) => ({
        saleYear: r.date.dt.year(),
      }),
    },
  },
});

housing.db.default.uk_price_paid.summarize({
  where: (r) => r.date.ge("2020-01-01"),
  by: ["saleYear", "type"],
  measures: ["sales", "volume", "avgPrice"],
  orderBy: [desc("saleYear"), desc("avgPrice")],
  limit: 15,
})`,
      },
      {
        id: "safe-ratio-rollup",
        label: "Safe ratio rollup()",
        description: "Re-aggregate ratio avgPrice as Σvolume / Σsales, never an average of averages",
        code: `// Safe ratio rollup (§8.1): avgPrice carries ratio(volume / sales).
// Rolling county rows up by property type computes Σvolume / Σsales rather than mean(avgPrice).
const byCounty = db.default.uk_price_paid
  .filter((r) => r.date.ge("2024-01-01"))
  .groupBy(["county", "type"])
  .agg((r) => ({
    sales: count(),
    volume: r.price.sum(),
    avgPrice: r.price.sum().div(count()),
  }))
  .withRoles({
    measures: [
      ["sales", { kind: "additive" }],
      ["volume", { kind: "additive", currency: "GBP" }],
      ["avgPrice", { kind: "ratio", numerator: "volume", denominator: "sales" }],
    ],
  });

byCounty
  .pipe(rollup({ by: "type", columns: ["sales", "volume", "avgPrice"] }))
  .sortBy(desc("avgPrice"))`,
      },
      {
        id: "governed-request",
        label: "Governed JSON request",
        description: "Serve closed-policy dashboard/agent JSON requests via fromRequest()",
        code: `// Governed JSON request (L8, L11): dashboards and agents query the same semantic model
// through a closed operator allow-list — zero raw SQL or string interpolation.
const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
      dimensions: (r) => ({
        saleYear: r.date.dt.year(),
      }),
    },
  },
});

fromRequest(housing, {
  from: "uk_price_paid",
  by: ["type"],
  measures: ["sales", "avgPrice"],
  where: [{ col: "date", op: "gte", value: "2024-01-01" }],
  orderBy: [{ by: "avgPrice", dir: "desc" }],
  limit: 10,
})`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) =>
      ctx.liveRun?.ok === true &&
      ctx.compile?.ok === true &&
      (ctx.code.includes("createModel") || ctx.code.includes("rollup(") || ctx.code.includes("fromRequest(")),
  },

  // ---- Phase 3: Stamp & Publish (Step 8) ------------------------------------
  {
    id: "stamp-and-publish",
    phase: "publish",
    step: 8,
    title: "Stamp, Prove Laws & Seal for Production",
    shortTitle: "Stamp & Seal",
    table: "default.uk_price_paid",
    tableLabel: "uk_price_paid · 30.2M rows",
    laws: ["§8.3", "L10", "L11"],
    summary:
      `A checked declarative query becomes a stamped, reproducible artifact: verified law ledger (\`expect(law.*)\`), deterministic \`planHash\` + \`catalogVersion\` + \`toIR()\` permalink, and SHA-256 \`chdf/seal\` route manifest for the ${CHDF_SEALED_GZIP_KB} compiler-free \`chdf/sealed\` client.`,
    prompt:
      "Run the stamped county model live, inspect the Artifact Stamp and proved laws (`unique`, `notNull`) in Provenance, and open Seal to inspect the SHA-256 route manifest and `chdf/sealed` browser snippet (or slice results client-side via `toLocal()`).",
    hint: "Press Cmd/Ctrl+Enter to execute live, then inspect Provenance (for proved laws + IR permalink) and Seal (for the SHA-256 route manifest).",
    diagram: "seal",
    aside:
      "Sealing strips the compiler and raw SQL from the browser bundle at the cost of a deploy step when queries change; ad-hoc exploration stays on the full client until a query earns a contract.",
    refs: refsFor(["§8.3", "L10", "L11"]),
    defaultParams: {
      minDate: "2024-01-01",
    },
    paramPlaceholders: {
      minDate: "2024-01-01",
    },
    starterCode: `// Step 8 — Stamp, Prove Laws & Seal for Production
// 1) Combine the declarative model, typed \`minDate\` contract, and compile-time law proofs.
// 2) Open Provenance to inspect proved laws, \`planHash\`, \`catalogVersion\`, and Copy IR Permalink.
// 3) Open Seal to preview the SHA-256 route manifest for the ${CHDF_SEALED_GZIP_KB} \`chdf/sealed\` client.
const minDate = param("minDate", t.Date);

const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
    },
  },
});

housing.db.default.uk_price_paid
  .summarize({
    where: (r) => r.date.ge(minDate),
    by: ["county"],
    measures: ["sales", "volume", "avgPrice"],
  })
  .expect(law.unique("county"))
  .expect(law.notNull("sales", "volume"))
  .sortBy(desc("sales"))
  .limit(25)`,
    solutionCode: `const minDate = param("minDate", t.Date);

const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
    },
  },
});

housing.db.default.uk_price_paid
  .summarize({
    where: (r) => r.date.ge(minDate),
    by: ["county"],
    measures: ["sales", "volume", "avgPrice"],
  })
  .expect(law.unique("county"))
  .expect(law.notNull("sales", "volume"))
  .sortBy(desc("sales"))
  .limit(25)`,
    quickActions: [
      {
        id: "stamped-model",
        label: "Stamped model",
        description: "Declarative model + typed param + compile-time proved laws",
        params: {
          minDate: "2024-01-01",
        },
        code: `const minDate = param("minDate", t.Date);

const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
    },
  },
});

housing.db.default.uk_price_paid
  .summarize({
    where: (r) => r.date.ge(minDate),
    by: ["county"],
    measures: ["sales", "volume", "avgPrice"],
  })
  .expect(law.unique("county"))
  .expect(law.notNull("sales", "volume"))
  .sortBy(desc("sales"))
  .limit(25)`,
      },
      {
        id: "raw-sealed-manifest",
        label: "Seal manifest via seal()",
        description: "Call seal() directly to emit the production SHA-256 manifest in the Seal tab",
        code: `// Emit the production SHA-256 route manifest directly via chdf/seal
const minDate = param("minDate", t.Date);

const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
    },
  },
});

const countyReport = housing.db.default.uk_price_paid
  .summarize({
    where: (r) => r.date.ge(minDate),
    by: ["county"],
    measures: ["sales", "volume", "avgPrice"],
  })
  .expect(law.unique("county"))
  .expect(law.notNull("sales", "volume"))
  .sortBy(desc("sales"))
  .limit(25);

seal({ uk_county_report: countyReport }, { target: "endpoints" })`,
      },
    ],
    defaultInspectorTab: "seal",
    checkComplete: (ctx) =>
      ctx.liveRun?.ok === true &&
      (ctx.openedSealTab === true || ctx.openedProvenanceTab === true || ctx.usedLocalMode === true),
  },

  // ---- Phase 4: Domain Packs (Steps 9-11) -----------------------------------
  {
    id: "pack-qf-analytics",
    phase: "packs",
    step: 9,
    title: "Quantitative Finance Pack (qf)",
    shortTitle: "Quant Finance (qf)",
    table: "default.stock",
    tableLabel: "stock · 14.9M rows · @chdf/chdf/packs/qf",
    laws: ["S1", "S12", "S17", "L10"],
    summary:
      "The optional `@chdf/chdf/packs/qf` pack compiles closed-form Black-Scholes Greeks, volatility analytics (VRP, implied daily move, vol drag, Kelly sizing), Parkinson range vol, realized vol, drawdowns, and Sharpe ratios straight into one ClickHouse `SELECT`.",
    prompt:
      "Click **Run Live** to compute 21-day annualized realized volatility, Parkinson high-low volatility, and underwater drawdown on AAPL & MSFT from `default.stock` (14.9M rows), then try **Black-Scholes Greeks & VRP** or **Sharpe Ratio (252d)**.",
    hint:
      "Type `qf.` in the editor to browse all 52 quantitative finance helpers with full TypeScript autocomplete.",
    aside:
      "Every `qf.*` helper builds pure chdf AST expressions and pipelines—zero runtime dependencies, zero post-processing loops, and full causal / total-order verification (`S1`, `S17`).",
    refs: [
      ...refsFor(["S1", "S12", "S17", "L10"]),
      {
        id: "Vol",
        note: "Volatility surface, VRP, implied daily move, variance drag, and sizing notes:",
        url: "https://moontowermeta.com/",
      },
    ],
    starterCode: `// Step 9 — Quantitative Finance Pack (@chdf/chdf/packs/qf)
// Computes 21-day annualized realized vol, Parkinson high/low vol, and drawdown
// over 14.9M stock rows in one ClickHouse SELECT.
db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter(
    (r) => r.symbol.isIn(["AAPL", "MSFT"]),
    (r) => r.date.ge("2006-01-01"),
  )
  .pipe(qf.realizedVol({ price: "price", orderBy: "date", by: "symbol", rows: 21, as: "rv21" }))
  .pipe(qf.parkinsonVol({ high: "high", low: "low", orderBy: "date", by: "symbol", rows: 21, as: "pk21" }))
  .pipe(qf.drawdown({ value: "price", by: "symbol", orderBy: "date" }))
  .select("symbol", "date", "price", "rv21", "pk21", "drawdown")
  .sortBy(desc("date"), "symbol")
  .limit(12)`,
    solutionCode: `db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter(
    (r) => r.symbol.isIn(["AAPL", "MSFT"]),
    (r) => r.date.ge("2006-01-01"),
  )
  .pipe(qf.realizedVol({ price: "price", orderBy: "date", by: "symbol", rows: 21, as: "rv21" }))
  .pipe(qf.parkinsonVol({ high: "high", low: "low", orderBy: "date", by: "symbol", rows: 21, as: "pk21" }))
  .pipe(qf.drawdown({ value: "price", by: "symbol", orderBy: "date" }))
  .select("symbol", "date", "price", "rv21", "pk21", "drawdown")
  .sortBy(desc("date"), "symbol")
  .limit(12)`,
    quickActions: [
      {
        id: "qf-bs-greeks-vrp",
        label: "Black-Scholes Greeks & VRP",
        description: "In-SQL Greeks, implied daily move & vol risk premium",
        code: `// Black-Scholes Greeks + implied daily move, VRP & vol drag in ClickHouse SQL
conn.inline(
  [
    { sym: "AAPL", spot: 185, strike: 185, ttm: 30 / 365, iv: 0.28, rv: 0.22 },
    { sym: "NVDA", spot: 130, strike: 135, ttm: 30 / 365, iv: 0.52, rv: 0.44 },
    { sym: "MSFT", spot: 420, strike: 425, ttm: 45 / 365, iv: 0.24, rv: 0.19 },
    { sym: "SPY",  spot: 520, strike: 520, ttm: 14 / 365, iv: 0.14, rv: 0.11 },
  ],
  { sym: t.String, spot: t.Float64, strike: t.Float64, ttm: t.Float64, iv: t.Float64, rv: t.Float64 },
).assign((r) => {
  const g = qf.bsGreeks({ spot: r.spot, strike: r.strike, time: r.ttm, rate: 0.045, vol: r.iv, kind: "call" });
  const move = qf.impliedDailyMove({ vol: r.iv });
  const prem = qf.vrp({ impliedVol: r.iv, realizedVol: r.rv });
  const drag = qf.volDrag({ meanReturn: 0.12, vol: r.iv });
  return {
    callPrice: g.price.round(2),
    delta: g.delta.round(3),
    gamma: g.gamma.round(4),
    vega: g.vega.round(2),
    dailyStdPct: move.dailyStd.mul(100).round(2),
    vrpVolSpread: prem.volSpread.round(3),
    geomReturn: drag.geometricReturn.round(3),
  };
})`,
      },
      {
        id: "qf-sharpe-stocks",
        label: "Sharpe Ratio (252d)",
        description: "Annualized return, vol & Sharpe over default.stock",
        code: `// Annualized return, volatility, and Sharpe ratio across equities
db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter(
    (r) => r.symbol.isIn(["AAPL", "MSFT", "IBM", "INTC"]),
    (r) => r.date.ge("2005-01-01"),
  )
  .pipe(ts.returns({ value: "price", by: "symbol", orderBy: "date", kind: "simple", as: "ret" }))
  .groupBy("symbol")
  .agg((r) => ({
    days: r.ret.count(),
    annReturn: r.ret.mean().mul(252).round(3),
    annVol: r.ret.std().mul(Math.sqrt(252)).round(3),
    sharpe: qf.sharpe({ returns: r.ret, riskFree: 0.04 / 252, annualize: 252 }).round(2),
  }))
  .sortBy(desc("sharpe"))`,
      },
      {
        id: "qf-stock-vol-reset",
        label: "Stock Vol & Drawdown",
        description: "Realized vol, Parkinson vol & drawdown on default.stock",
        code: `db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter(
    (r) => r.symbol.isIn(["AAPL", "MSFT"]),
    (r) => r.date.ge("2006-01-01"),
  )
  .pipe(qf.realizedVol({ price: "price", orderBy: "date", by: "symbol", rows: 21, as: "rv21" }))
  .pipe(qf.parkinsonVol({ high: "high", low: "low", orderBy: "date", by: "symbol", rows: 21, as: "pk21" }))
  .pipe(qf.drawdown({ value: "price", by: "symbol", orderBy: "date" }))
  .select("symbol", "date", "price", "rv21", "pk21", "drawdown")
  .sortBy(desc("date"), "symbol")
  .limit(12)`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) => ctx.liveRun?.ok === true && /\bqf\./.test(ctx.code),
  },
  {
    id: "pack-otel-observability",
    phase: "packs",
    step: 10,
    title: "OpenTelemetry Pack (otel)",
    shortTitle: "OpenTelemetry (otel)",
    table: "otel.otel_traces",
    tableLabel: "inline OTel spans · @chdf/chdf/packs/otel",
    laws: ["L8", "S11", "S15", "L10"],
    summary:
      "The optional `@chdf/chdf/packs/otel` pack targets the standard ClickHouse OpenTelemetry schema (`Timestamp`, `TraceId`, `SpanId`, `ParentSpanId`, `ServiceName`, `Duration`, `StatusCode`) to compile RED metrics, SLO error budgets, Apdex, trace rollups, log correlation, and service dependency maps into one SQL query.",
    prompt:
      "Click **Run Live** to execute `otel.redMetrics()` on distributed checkout traces inside ClickHouse, then switch to **Service Dependency Map** (`otel.serviceDependencies`) or **SLO Error Budget** (`otel.sloSummary`).",
    hint:
      "Type `otel.` in the editor to explore every tracing and logging helper (`redMetrics`, `sloSummary`, `apdex`, `serviceDependencies`, `traceSummary`, `slowSpans`, `correlateLogs`).",
    aside:
      "This lesson binds realistic OTel spans via `conn.inline(...)` so it runs live on `play.clickhouse.com` with zero setup; against your own ClickHouse cluster, swap `spans` for `db.otel.otel_traces`.",
    refs: refsFor(["L8", "S11", "S15", "L10"]),
    starterCode: `// Step 10 — OpenTelemetry Pack (@chdf/chdf/packs/otel)
// Computes Rate, Errors, and Duration (avg / p50 / p95 / p99 ms) per service.
const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans
  .pipe(otel.redMetrics({ by: ["ServiceName"] }))
  .sortBy("ServiceName")`,
    solutionCode: `const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans
  .pipe(otel.redMetrics({ by: ["ServiceName"] }))
  .sortBy("ServiceName")`,
    quickActions: [
      {
        id: "otel-service-deps",
        label: "Service Dependency Map",
        description: "Self-join parent/child spans into caller -> callee edges",
        code: `// Directed service dependency graph (caller -> callee calls, errors, avg/p95 ms)
const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans.pipe(otel.serviceDependencies())`,
      },
      {
        id: "otel-slo-budget",
        label: "SLO Error Budget",
        description: "SLI attainment, burn rate & remaining budget (<250 ms)",
        code: `// SLO attainment, burn rate, and remaining error budget (objective 95%, latency <= 250 ms)
const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans
  .pipe(otel.sloSummary({ by: ["ServiceName"], objective: 0.95, maxLatencyMs: 250 }))
  .sortBy("ServiceName")`,
      },
      {
        id: "otel-red-reset",
        label: "RED Metrics by Service",
        description: "Rate, errors & p50/p95/p99 latency per service",
        code: `const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans
  .pipe(otel.redMetrics({ by: ["ServiceName"] }))
  .sortBy("ServiceName")`,
      },
    ],
    defaultInspectorTab: "sql",
    checkComplete: (ctx) => ctx.liveRun?.ok === true && /\botel\./.test(ctx.code),
  },
  {
    id: "pack-macro-futures-backtest",
    phase: "packs",
    step: 11,
    title: "Multi-Pack Macro & Futures Backtest",
    shortTitle: "Macro + Futures + QF",
    table: "inline.macro_futures",
    tableLabel: "inline macro & futures · macro + futures + qf",
    laws: ["S1", "S17", "L10", "L12"],
    summary:
      "Compose `@chdf/chdf/packs/macro` (`vintageAsOf`, `macroQuadrant`), `@chdf/chdf/packs/futures` (`continuousReturns`), and `@chdf/chdf/packs/qf` (`volTargetWeights`) into one causally verified ClickHouse query with zero revision lookahead and zero roll-gap jump.",
    prompt:
      "Click **Run Live** to run the vintage-aligned macro + stitched futures + vol-target pipeline (`.expect(law.causal())`), then explore **CME 3:2:1 Crack & Soybean Crush**, **Treasury CTD & Basis**, **Multi-Currency FX & Stress Grid**, or **US FOMC FedWatch**.",
    hint:
      "Chain `.tap((f) => console.log(f.info(), f.checkCausal()))` anywhere mid-pipe to inspect intermediate columns or causality without mutating the chain; type `macro.`, `futures.`, or `qf.` to browse helpers.",
    aside:
      "On `2025-01-16`, `roll_flag = 1` stitches `CLG5 → CLH5` and `ZNH5 → ZNM5` via `prev_close`, while `macro.vintageAsOf` keeps the initial `Goldilocks` print until the `2025-01-20` `Stagflation` revision is published (ignoring the retroactive `2024-09-30` restatement on `2025-01-22`).",
    refs: [
      ...refsFor(["S1", "S17", "L10", "L12"]),
      {
        id: "All Weather",
        note: "Growth × inflation macro regime framework (Bridgewater):",
        url: "https://www.bridgewater.com/research-and-insights/the-all-weather-story",
      },
      {
        id: "CME Curve",
        note: "Futures term structure, contango, and backwardation (CME Group):",
        url: "https://www.cmegroup.com/education/courses/introduction-to-ferrous-metals/what-is-contango-and-backwardation",
      },
    ],
    starterCode: `// Step 11 — Multi-Pack Macro & Futures Backtest (macro + futures + qf)
// Stitches rolling futures causally, sizes sleeves via inverse-vol targeting,
// aligns point-in-time revised macro vintages (zero revision lookahead), and verifies law.causal().
const vintages = conn.inline(
  [
    // Initial Q4 release published Jan 10: Goldilocks (rising growth, cooling inflation)
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-10", growth_z:  0.7, infl_z: -0.2 },
    // Revision to Q4 published Jan 20: Stagflation (lower growth, hotter inflation)
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-20", growth_z: -0.4, infl_z:  0.6 },
    // Retroactive Q3 restatement published Jan 22: ignored by monotone latestPeriod frontier
    { country: "US", period_date: "2024-09-30", published_at: "2025-01-22", growth_z:  1.1, infl_z: -0.5 },
  ],
  { country: t.String, period_date: t.Date, published_at: t.Date, growth_z: t.Float64, infl_z: t.Float64 },
);

const contracts = conn.inline(
  [
    // Crude Oil (CL): rolls CLG5 -> CLH5 on 2025-01-16 with prev_close = 78.90 (zero roll-gap jump)
    { country: "US", root: "CL", date: "2025-01-13", contract: "CLG5", close:  76.50, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-14", contract: "CLG5", close:  77.80, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-15", contract: "CLG5", close:  78.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-16", contract: "CLH5", close:  77.20, prev_close: 78.90 },
    { country: "US", root: "CL", date: "2025-01-17", contract: "CLH5", close:  78.10, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-20", contract: "CLH5", close:  79.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-22", contract: "CLH5", close:  78.80, prev_close: null },
    // 10Y Treasury Note (ZN): rolls ZNH5 -> ZNM5 on 2025-01-16 with prev_close = 109.10
    { country: "US", root: "ZN", date: "2025-01-13", contract: "ZNH5", close: 108.50, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-14", contract: "ZNH5", close: 108.80, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-15", contract: "ZNH5", close: 109.00, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-16", contract: "ZNM5", close: 108.40, prev_close: 109.10 },
    { country: "US", root: "ZN", date: "2025-01-17", contract: "ZNM5", close: 108.70, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-20", contract: "ZNM5", close: 108.10, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-22", contract: "ZNM5", close: 107.90, prev_close: null },
  ],
  { country: t.String, root: t.String, date: t.Date, contract: t.String, close: t.Float64, prev_close: t.Nullable(t.Float64) },
);

contracts
  .withRoles({ entityKeys: ["root"], eventTime: "date", uniqueOrder: true })
  .pipe(
    futures.continuousReturns({
      close: "close",
      contract: "contract",
      prevContractClose: "prev_close",
    }),
  )
  .pipe(
    qf.volTargetWeights({
      returns: "return",
      rows: 3,
      minPeriods: 2,
      targetVol: 0.12,
      maxLeverage: 2.0,
      lagWeights: 1,
    }),
  )
  .tap((f) => {
    // Pure mid-chain inspection (returns exact f unchanged, L1 / L10)
    f.checkCausal();
  })
  .pipe(
    macro.vintageAsOf(vintages, {
      by: "country",
      publishedAt: "published_at",
      periodDate: "period_date",
    }),
  )
  .assign((r) => ({
    regime: macro.macroQuadrant({ growth: r.growth_z, inflation: r.infl_z }),
    ret_pct: r.return.mul(100).round(2),
    idx: r.index_level.round(2),
    wt: r.scaled_weight.round(3),
  }))
  .expect(law.causal())
  .select("date", "root", "contract", "roll_flag", "published_at", "regime", "ret_pct", "idx", "wt")
  .sortBy("date", "root")`,
    solutionCode: `const vintages = conn.inline(
  [
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-10", growth_z:  0.7, infl_z: -0.2 },
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-20", growth_z: -0.4, infl_z:  0.6 },
    { country: "US", period_date: "2024-09-30", published_at: "2025-01-22", growth_z:  1.1, infl_z: -0.5 },
  ],
  { country: t.String, period_date: t.Date, published_at: t.Date, growth_z: t.Float64, infl_z: t.Float64 },
);

const contracts = conn.inline(
  [
    { country: "US", root: "CL", date: "2025-01-13", contract: "CLG5", close:  76.50, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-14", contract: "CLG5", close:  77.80, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-15", contract: "CLG5", close:  78.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-16", contract: "CLH5", close:  77.20, prev_close: 78.90 },
    { country: "US", root: "CL", date: "2025-01-17", contract: "CLH5", close:  78.10, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-20", contract: "CLH5", close:  79.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-22", contract: "CLH5", close:  78.80, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-13", contract: "ZNH5", close: 108.50, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-14", contract: "ZNH5", close: 108.80, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-15", contract: "ZNH5", close: 109.00, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-16", contract: "ZNM5", close: 108.40, prev_close: 109.10 },
    { country: "US", root: "ZN", date: "2025-01-17", contract: "ZNM5", close: 108.70, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-20", contract: "ZNM5", close: 108.10, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-22", contract: "ZNM5", close: 107.90, prev_close: null },
  ],
  { country: t.String, root: t.String, date: t.Date, contract: t.String, close: t.Float64, prev_close: t.Nullable(t.Float64) },
);

contracts
  .withRoles({ entityKeys: ["root"], eventTime: "date", uniqueOrder: true })
  .pipe(
    futures.continuousReturns({
      close: "close",
      contract: "contract",
      prevContractClose: "prev_close",
    }),
  )
  .pipe(
    qf.volTargetWeights({
      returns: "return",
      rows: 3,
      minPeriods: 2,
      targetVol: 0.12,
      maxLeverage: 2.0,
      lagWeights: 1,
    }),
  )
  .tap((f) => {
    f.checkCausal();
  })
  .pipe(
    macro.vintageAsOf(vintages, {
      by: "country",
      publishedAt: "published_at",
      periodDate: "period_date",
    }),
  )
  .assign((r) => ({
    regime: macro.macroQuadrant({ growth: r.growth_z, inflation: r.infl_z }),
    ret_pct: r.return.mul(100).round(2),
    idx: r.index_level.round(2),
    wt: r.scaled_weight.round(3),
  }))
  .expect(law.causal())
  .select("date", "root", "contract", "roll_flag", "published_at", "regime", "ret_pct", "idx", "wt")
  .sortBy("date", "root")`,
    quickActions: [
      {
        id: "mp-crack-crush",
        label: "CME 3:2:1 Crack & Soybean Crush",
        description: "Refinery crack, soy board crush, oilshare & roll yield",
        code: `// CME 3:2:1 refinery crack spread, soybean board crush, oilshare & curve roll yield
conn.inline(
  [
    { scenario: "Tight Summer", cl_m1: 82.0, cl_m2: 80.2, rbob: 2.65, ho: 2.55, beans: 11.80, meal: 345.0, oil: 50.0 },
    { scenario: "Balanced",     cl_m1: 75.0, cl_m2: 75.0, rbob: 2.35, ho: 2.45, beans: 12.00, meal: 350.0, oil: 48.0 },
    { scenario: "Oversupplied", cl_m1: 68.0, cl_m2: 70.5, rbob: 2.05, ho: 2.25, beans: 10.90, meal: 315.0, oil: 44.0 },
  ],
  {
    scenario: t.String,
    cl_m1: t.Float64,
    cl_m2: t.Float64,
    rbob: t.Float64,
    ho: t.Float64,
    beans: t.Float64,
    meal: t.Float64,
    oil: t.Float64,
  },
)
  .assign((r) => {
    const ry = futures.rollYield({ frontPrice: r.cl_m1, backPrice: r.cl_m2, dt: 1 / 12 });
    return {
      regime: ry.regime,
      ann_roll_pct: ry.annualizedRollYield.mul(100).round(2),
      crack_321: futures.crackSpread({ preset: "3:2:1", crude: r.cl_m1, gasoline: r.rbob, distillate: r.ho }).round(2),
      soy_crush: futures.soybeanCrush({ beans: r.beans, meal: r.meal, oil: r.oil }).round(3),
      oilshare_pct: futures.oilshare({ meal: r.meal, oil: r.oil }).mul(100).round(2),
    };
  })
  .select("scenario", "regime", "ann_roll_pct", "crack_321", "soy_crush", "oilshare_pct")`,
      },
      {
        id: "mp-treasury-ctd",
        label: "Treasury CTD & Basis",
        description: "CME 10Y Treasury Cheapest-to-Deliver bond selection",
        code: `// CME 10Y Treasury futures (TYH6) Cheapest-to-Deliver (CTD) basket selection
conn.inline(
  [
    { contract: "TYH6", bond_id: "912828-A", clean_price:  98.50, futures_price: 110.0, cf: 0.8850, ai0: 0.50, ai1: 1.25, days: 60, repo: 0.045, bond_dv01: 0.0620 },
    { contract: "TYH6", bond_id: "912828-B", clean_price: 101.20, futures_price: 110.0, cf: 0.9160, ai0: 0.40, ai1: 1.30, days: 60, repo: 0.045, bond_dv01: 0.0710 },
    { contract: "TYH6", bond_id: "912828-C", clean_price:  96.80, futures_price: 110.0, cf: 0.8700, ai0: 0.30, ai1: 1.00, days: 60, repo: 0.045, bond_dv01: 0.0580 },
  ],
  {
    contract: t.String,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    bond_dv01: t.Float64,
  },
)
  .pipe(
    futures.cheapestToDeliver({
      contract: "contract",
      bondId: "bond_id",
      cleanPrice: "clean_price",
      futuresPrice: "futures_price",
      conversionFactor: "cf",
      accruedSettle: "ai0",
      accruedDelivery: "ai1",
      daysToDelivery: "days",
      repoRate: "repo",
      bondDv01: "bond_dv01",
    }),
  )
  .select("contract", "bond_id", "gross_basis", "implied_repo_rate", "carry", "net_basis", "futures_dv01")`,
      },
      {
        id: "mp-fx-stress-grid",
        label: "Multi-Currency FX & Stress Grid",
        description: "Translate USD/EUR/JPY holdings via macro.convertCurrency into qf.stressGrid",
        code: `// Multi-currency FX translation (macro.convertCurrency) -> USD Taylor stress grid (qf.stressGrid)
const holdings = conn
  .inline(
    [
      { date: "2025-01-15", pos: "US_TECH", currency: "USD", mv:  1_000_000, dv01:   0, cs01:   0, delta: 1.15, vega: -1_500, fx_beta: 0.0 },
      { date: "2025-01-15", pos: "EU_IG",   currency: "EUR", mv:    800_000, dv01: 520, cs01: 480, delta: 0.00, vega:      0, fx_beta: 1.0 },
      { date: "2025-01-15", pos: "JP_EQ",   currency: "JPY", mv: 90_000_000, dv01:   0, cs01:   0, delta: 0.95, vega:   -800, fx_beta: 1.0 },
    ],
    {
      date: t.Date,
      pos: t.String,
      currency: t.String,
      mv: t.Float64,
      dv01: t.Float64,
      cs01: t.Float64,
      delta: t.Float64,
      vega: t.Float64,
      fx_beta: t.Float64,
    },
  )
  .withRoles(
    macro.balanceSheetRoles({
      eventTime: "date",
      entityKeys: ["pos"],
      stocks: ["mv"],
      currencyColumn: "currency",
    }),
  );

const fxRates = conn.inline(
  [
    { quote_date: "2025-01-15", currency: "EUR", spot: 1.0800 },
    { quote_date: "2025-01-15", currency: "JPY", spot: 0.0066 },
  ],
  { quote_date: t.Date, currency: t.String, spot: t.Float64 },
);

const scenarios = conn.inline(
  [
    { scenario: "Risk-Off Shock",   r_bps: -50, s_bps: 120, eq_pct: -0.15, vol_pts:  8, fx_pct: -0.05 },
    { scenario: "Inflation Spike",  r_bps: 100, s_bps:  60, eq_pct: -0.08, vol_pts:  4, fx_pct: -0.03 },
    { scenario: "Goldilocks Rally", r_bps: -25, s_bps: -30, eq_pct:  0.10, vol_pts: -3, fx_pct:  0.03 },
  ],
  { scenario: t.String, r_bps: t.Float64, s_bps: t.Float64, eq_pct: t.Float64, vol_pts: t.Float64, fx_pct: t.Float64 },
);

macro
  .convertCurrency(holdings, fxRates, {
    value: "mv",
    baseCurrency: "USD",
    asOf: "date",
    time: "quote_date",
    spot: "spot",
  })
  .assign((r) => ({
    fx_usd: r.mv_usd.mul(r.fx_beta),
  }))
  .pipe(
    qf.stressGrid(scenarios, {
      marketValue: "mv_usd",
      dv01: "dv01",
      cs01: "cs01",
      delta: "delta",
      vega: "vega",
      fxExposure: "fx_usd",
      rateShockBps: "r_bps",
      spreadShockBps: "s_bps",
      equityShockPct: "eq_pct",
      volShockPts: "vol_pts",
      fxShockPct: "fx_pct",
      by: ["scenario"],
    }),
  )
  .assignEach(
    ["rate_pnl", "credit_pnl", "equity_pnl", "vol_pnl", "fx_pnl", "total_pnl"],
    (c) => c.round(0),
  )
  .sortBy("total_pnl")`,
      },
      {
        id: "mp-us-fedwatch",
        label: "US FOMC FedWatch",
        description: "CME 30-day Fed Funds futures implied move across US FOMC meetings",
        code: `// US FOMC CME FedWatch implied rate path from 30-day Fed Funds futures
conn.inline(
  [
    { meeting: "2025-03 FOMC", ff_px: 95.69, pre_effr: 0.0433, meeting_day: 19, days_in_month: 31 },
    { meeting: "2025-05 FOMC", ff_px: 95.82, pre_effr: 0.0433, meeting_day:  7, days_in_month: 31 },
    { meeting: "2025-06 FOMC", ff_px: 95.98, pre_effr: 0.0408, meeting_day: 18, days_in_month: 30 },
  ],
  { meeting: t.String, ff_px: t.Float64, pre_effr: t.Float64, meeting_day: t.Int32, days_in_month: t.Int32 },
)
  .assign((r) => {
    const ff = macro.fedFundsImpliedMove({
      futuresPrice: r.ff_px,
      preMeetingRate: r.pre_effr,
      meetingDay: r.meeting_day,
      daysInMonth: r.days_in_month,
    });
    return {
      post_rate_pct: ff.postMeetingRate.mul(100).round(3),
      move_bps: ff.expectedMoveBps.round(1),
      steps_25bp: ff.expectedSteps.round(2),
      cut_prob: ff.impliedCutProb.round(2),
      hike_prob: ff.impliedHikeProb.round(2),
    };
  })
  .select("meeting", "ff_px", "post_rate_pct", "move_bps", "steps_25bp", "cut_prob", "hike_prob")`,
      },
      {
        id: "mp-vintage-backtest-reset",
        label: "Vintage Macro + Futures Backtest",
        description: "Reset to starter causal macro.vintageAsOf + futures + qf backtest",
        code: `// Step 11 — Multi-Pack Macro & Futures Backtest (macro + futures + qf)
// Stitches rolling futures causally, sizes sleeves via inverse-vol targeting,
// aligns point-in-time revised macro vintages (zero revision lookahead), and verifies law.causal().
const vintages = conn.inline(
  [
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-10", growth_z:  0.7, infl_z: -0.2 },
    { country: "US", period_date: "2024-12-31", published_at: "2025-01-20", growth_z: -0.4, infl_z:  0.6 },
    { country: "US", period_date: "2024-09-30", published_at: "2025-01-22", growth_z:  1.1, infl_z: -0.5 },
  ],
  { country: t.String, period_date: t.Date, published_at: t.Date, growth_z: t.Float64, infl_z: t.Float64 },
);

const contracts = conn.inline(
  [
    { country: "US", root: "CL", date: "2025-01-13", contract: "CLG5", close:  76.50, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-14", contract: "CLG5", close:  77.80, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-15", contract: "CLG5", close:  78.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-16", contract: "CLH5", close:  77.20, prev_close: 78.90 },
    { country: "US", root: "CL", date: "2025-01-17", contract: "CLH5", close:  78.10, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-20", contract: "CLH5", close:  79.40, prev_close: null },
    { country: "US", root: "CL", date: "2025-01-22", contract: "CLH5", close:  78.80, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-13", contract: "ZNH5", close: 108.50, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-14", contract: "ZNH5", close: 108.80, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-15", contract: "ZNH5", close: 109.00, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-16", contract: "ZNM5", close: 108.40, prev_close: 109.10 },
    { country: "US", root: "ZN", date: "2025-01-17", contract: "ZNM5", close: 108.70, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-20", contract: "ZNM5", close: 108.10, prev_close: null },
    { country: "US", root: "ZN", date: "2025-01-22", contract: "ZNM5", close: 107.90, prev_close: null },
  ],
  { country: t.String, root: t.String, date: t.Date, contract: t.String, close: t.Float64, prev_close: t.Nullable(t.Float64) },
);

contracts
  .withRoles({ entityKeys: ["root"], eventTime: "date", uniqueOrder: true })
  .pipe(
    futures.continuousReturns({
      close: "close",
      contract: "contract",
      prevContractClose: "prev_close",
    }),
  )
  .pipe(
    qf.volTargetWeights({
      returns: "return",
      rows: 3,
      minPeriods: 2,
      targetVol: 0.12,
      maxLeverage: 2.0,
      lagWeights: 1,
    }),
  )
  .tap((f) => {
    f.checkCausal();
  })
  .pipe(
    macro.vintageAsOf(vintages, {
      by: "country",
      publishedAt: "published_at",
      periodDate: "period_date",
    }),
  )
  .assign((r) => ({
    regime: macro.macroQuadrant({ growth: r.growth_z, inflation: r.infl_z }),
    ret_pct: r.return.mul(100).round(2),
    idx: r.index_level.round(2),
    wt: r.scaled_weight.round(3),
  }))
  .expect(law.causal())
  .select("date", "root", "contract", "roll_flag", "published_at", "regime", "ret_pct", "idx", "wt")
  .sortBy("date", "root")`,
      },
    ],
    defaultInspectorTab: "provenance",
    checkComplete: (ctx) => ctx.liveRun?.ok === true && /\b(?:macro|futures)\./.test(ctx.code),
  },
];

export const RECIPES: readonly Recipe[] = [
  {
    id: "bitemporal-finance-showcase",
    title: "Bitemporal Finance & Calendar Showcase",
    table: "finance.positions",
    badge: "Bitemporal",
    description:
      "Combines subquery(), sort-key argMax/argMin, divOrNull/clamp, lastDayOfMonth/addMonths, dual-clock recordedAt, t.Brand, law.between/law.in/law.matches, and str.replaceRegex.",
    code: `// Bitemporal Finance & Calendar Showcase (#540)
// Combines subquery(), sort-key argMax/argMin, divOrNull/clamp, calendar primitives,
// dual-clock recordedAt, branded IDs, law.between/law.in/law.matches, and str.replaceRegex — 100% offline.
const Cusip = t.Brand("CUSIP");

const positions = tableRef("finance", "positions", {
  cusip: Cusip,
  desk: t.String,
  effective_date: t.Date,
  recorded_at: t.DateTime64(3, "UTC"),
  notional: t.Decimal(18, 2),
  coupon_bps: t.Float64,
  ticker_raw: t.String,
}).withRoles({
  eventTime: "effective_date",
  recordedAt: { column: "recorded_at" },
});

// Scalar subquery for desk-wide benchmark notional
const avgNotional = subquery(
  positions.agg((r) => ({ avg_not: r.notional.mean() })),
);

positions
  .expect(law.between("coupon_bps", 0, 2500), { check: true })
  .expect(law.in("desk", ["RATES", "CREDIT", "MACRO"]), { check: true })
  .expect(law.matches("desk", "^[A-Z]{2,8}$"), { check: true })
  .assign((r) => ({
    month_end: r.effective_date.lastDayOfMonth(),
    next_quarter: r.effective_date.addMonths(3),
    bounded_coupon: r.coupon_bps.clamp(0, 2500),
    safe_ratio: r.coupon_bps.divOrNull(r.coupon_bps),
    ticker_clean: r.ticker_raw.str.replaceRegex("[^A-Z0-9]", ""),
  }))
  .filter((r) => r.notional.gt(avgNotional))
  .groupBy(["desk", "month_end"])
  .agg((r) => ({
    latest_notional: r.notional.argMax(r.recorded_at.asc(), r.bounded_coupon.desc()),
    earliest_notional: r.notional.argMin(r.recorded_at),
    total_notional: r.notional.sum(),
    names: r.cusip.nunique(),
    tickers: r.ticker_clean.nunique(),
  }))
  .sortBy((r) => [r.total_notional.desc()])
  .limit(25);
`,
  },
  {
    id: "s3-parquet-hive",
    title: "Amazon S3 Parquet (Hive-Partitioned)",
    table: "s3://my-bucket/loans",
    badge: "S3 · Parquet",
    description: "Query Hive-partitioned Parquet in S3 with a Named Collection, virtual lineage columns (`_file`), and hoisted `use_hive_partitioning = 1`.",
    code: `// Amazon S3 Parquet with Hive partitioning + virtual columns (compiles offline)
const loans = s3({
  auth: { kind: "namedCollection", name: "s3_analytics" },
  url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/date=*/region=*/*.parquet",
  format: "Parquet",
  hivePartitioning: true,
  includeVirtualColumns: true,
  columns: {
    date: t.Date,
    region: t.String,
    notional: t.Decimal(18, 2),
  },
});

loans
  .filter((r) => r.date.ge("2026-01-01"), (r) => r.region.eq("US-NE"))
  .groupBy(["date", "region"])
  .agg((r) => ({
    total_notional: r.notional.sum(),
    source_files: r._file.nunique(),
  }))`,
  },
  {
    id: "r2-parquet",
    title: "Cloudflare R2 Parquet",
    table: "r2://my-bucket/events",
    badge: "Cloudflare R2",
    description: "Compile ergonomic `r2()` source builder directly to ClickHouse `s3()` against the account R2 endpoint.",
    code: `// Cloudflare R2 Parquet via ergonomic r2() builder (compiles offline to s3())
const r2Events = r2({
  accountId: "abc123def456",
  bucket: "my-bucket",
  key: "events/2026/*/*.parquet",
  auth: { kind: "namedCollection", name: "r2_lake" },
  format: "Parquet",
  columns: {
    event_date: t.Date,
    user_id: t.UInt64,
  },
});

r2Events
  .filter((r) => r.event_date.ge("2026-01-01"))
  .groupBy("event_date")
  .agg((r) => ({
    events: count(),
    unique_users: r.user_id.nunique(),
  }))`,
  },
  {
    id: "s3-tables",
    title: "Amazon S3 Tables (DataLakeCatalog)",
    table: "retail_s3tables.retail.purchases",
    badge: "S3 Tables",
    description: "Query managed Parquet on Amazon S3 Tables with single-identifier backtick quoting (`retail_s3tables`.`retail.purchases`).",
    code: `// Amazon S3 Tables via mounted DataLakeCatalog (preserves backticked namespace.table)
const purchases = s3Tables({
  database: "retail_s3tables",
  namespace: "retail",
  table: "purchases",
  columns: {
    purchased_at: t.DateTime64(3, "UTC"),
    product_id: t.String,
    sales_amount: t.Decimal(18, 2),
  },
});

purchases
  .filter((r) => r.purchased_at.ge("2026-01-01T00:00:00Z"))
  .groupBy((r) => ({
    perf_date: r.purchased_at.dt.floor("1d"),
    product_id: r.product_id,
  }))
  .agg((r) => ({
    gross_sales: r.sales_amount.sum(),
  }))`,
  },
  {
    id: "iceberg-s3-timetravel",
    title: "Apache Iceberg on S3 (Time Travel)",
    table: "icebergS3://warehouse/positions",
    badge: "Iceberg S3",
    description: "Direct `icebergS3()` with IAM role (`extra_credentials`), hoisted `use_iceberg_partition_pruning = 1`, and `iceberg_timestamp_ms` time travel.",
    code: `// Direct Apache Iceberg on S3 with IAM role and timestamp time travel
const positions = icebergS3({
  url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
  auth: {
    kind: "iamRole",
    roleArn: "arn:aws:iam::123456789012:role/ClickHouseIcebergRead",
  },
  timeTravel: { timestampMs: 1764633600000 },
  columns: {
    as_of_date: t.Date,
    account_id: t.String,
    balance: t.Decimal(18, 2),
  },
});

positions
  .filter((r) => r.as_of_date.eq("2026-12-01"))
  .groupBy("account_id")
  .agg((r) => ({
    total_balance: r.balance.sum(),
  }))`,
  },
  {
    id: "uk-london-postcodes",
    title: "London Postcode Districts",
    table: "default.uk_price_paid",
    badge: "exact.std",
    description: "Leading sorting-key filter on postcode1 with exact Int256 standard deviation.",
    code: `db.default.uk_price_paid
  .filter(
    (r) => r.postcode1.isIn(["SW1A", "W1K", "EC2A", "E14", "NW3", "SE1"]),
    (r) => r.date.ge("2020-01-01"),
  )
  .groupBy("postcode1")
  .agg((r) => ({
    sales: count(),
    medianPrice: r.price.quantile(0.5),
    exactStd: exact.std(r.price),
  }))
  .sortBy(desc("medianPrice"))`,
  },
  {
    id: "github-stars-compare",
    title: "GitHub Stars by Year",
    table: "default.github_events",
    badge: "11.2B pruned",
    description: "Compare annual star growth across three repositories by pruning on (event_type, repo_name).",
    code: `db.default.github_events
  .filter(
    { event_type: "WatchEvent" },
    (r) => r.repo_name.isIn(["ClickHouse/ClickHouse", "duckdb/duckdb", "apache/arrow"]),
  )
  .resample("1y", { on: "created_at", tz: "UTC", by: ["repo_name"] })
  .agg({ stars: count() })
  .sortBy("created_at", desc("stars"))`,
  },
  {
    id: "stock-aapl-rolling",
    title: "AAPL 30-Day Rolling Stats",
    table: "default.stock",
    badge: "ts pack",
    description: "Causal 30-day rolling mean, std, min, and max over exact Decimal(9, 3) prices.",
    code: `db.default.stock
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .pipe(ts.rollingStats({ on: "date", by: "symbol", value: "price", window: "30d" }))
  .select("date", "price", "volume", "price_mean", "price_std", "price_min", "price_max")
  .sortBy(desc("date"))
  .limit(20)`,
  },
  {
    id: "stock-aapl-monthly-ohlcv",
    title: "AAPL Monthly OHLCV Bars",
    table: "default.stock",
    badge: "ts.ohlcv",
    description: "Monthly Open/High/Low/Close/Volume/VWAP bars with exact Decimal VWAP.",
    code: `db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter({ symbol: "AAPL" }, (r) => r.date.ge("2006-01-01"))
  .pipe(
    ts.ohlcv({
      on: "date",
      every: "1mo",
      price: "price",
      size: "volume",
      by: "symbol",
      orderBy: "date",
      tz: "UTC",
    }),
  )
  .sortBy("date")`,
  },
  {
    id: "qf-stock-vol-drawdown",
    title: "Stock Volatility & Drawdown",
    table: "default.stock",
    badge: "qf pack",
    description: "21-day annualized realized vol, Parkinson high/low vol, and drawdown on AAPL & MSFT.",
    code: `db.default.stock
  .withRoles({ uniqueOrder: true })
  .filter(
    (r) => r.symbol.isIn(["AAPL", "MSFT"]),
    (r) => r.date.ge("2006-01-01"),
  )
  .pipe(qf.realizedVol({ price: "price", orderBy: "date", by: "symbol", rows: 21, as: "rv21" }))
  .pipe(qf.parkinsonVol({ high: "high", low: "low", orderBy: "date", by: "symbol", rows: 21, as: "pk21" }))
  .pipe(qf.drawdown({ value: "price", by: "symbol", orderBy: "date" }))
  .select("symbol", "date", "price", "rv21", "pk21", "drawdown")
  .sortBy(desc("date"), "symbol")
  .limit(12)`,
  },
  {
    id: "qf-options-greeks-vrp",
    title: "Options Greeks & Vol Risk Premium",
    table: "inline.options",
    badge: "qf.bsGreeks",
    description: "Black-Scholes Greeks, implied daily move, VRP spread, and volatility drag in SQL.",
    code: `conn.inline(
  [
    { sym: "AAPL", spot: 185, strike: 185, ttm: 30 / 365, iv: 0.28, rv: 0.22 },
    { sym: "NVDA", spot: 130, strike: 135, ttm: 30 / 365, iv: 0.52, rv: 0.44 },
    { sym: "MSFT", spot: 420, strike: 425, ttm: 45 / 365, iv: 0.24, rv: 0.19 },
    { sym: "SPY",  spot: 520, strike: 520, ttm: 14 / 365, iv: 0.14, rv: 0.11 },
  ],
  { sym: t.String, spot: t.Float64, strike: t.Float64, ttm: t.Float64, iv: t.Float64, rv: t.Float64 },
).assign((r) => {
  const g = qf.bsGreeks({ spot: r.spot, strike: r.strike, time: r.ttm, rate: 0.045, vol: r.iv, kind: "call" });
  const move = qf.impliedDailyMove({ vol: r.iv });
  const prem = qf.vrp({ impliedVol: r.iv, realizedVol: r.rv });
  return {
    callPrice: g.price.round(2),
    delta: g.delta.round(3),
    gamma: g.gamma.round(4),
    vega: g.vega.round(2),
    dailyStdPct: move.dailyStd.mul(100).round(2),
    vrpVolSpread: prem.volSpread.round(3),
  };
})`,
  },
  {
    id: "qf-bond-ytm-credit",
    title: "Fixed-Income YTM & Credit Risk",
    table: "inline.bonds",
    badge: "qf fixed-income",
    description: "In-SQL bond metrics, linear-AST Newton-Raphson YTM solver, credit triangle, and Merton structural PD.",
    code: `// Fixed-income pricing, duration/DV01, Newton-Raphson YTM, and Merton credit PD in SQL
conn.inline(
  [
    { bond: "UST-5Y",  coupon: 0.0425, maturity: 5,  yield: 0.044, spread: 0.0015, asset_val: 240, debt: 100, asset_vol: 0.18 },
    { bond: "IG-10Y",  coupon: 0.0525, maturity: 10, yield: 0.056, spread: 0.0125, asset_val: 165, debt: 100, asset_vol: 0.24 },
    { bond: "HY-7Y",   coupon: 0.0750, maturity: 7,  yield: 0.088, spread: 0.0420, asset_val: 125, debt: 100, asset_vol: 0.34 },
  ],
  {
    bond: t.String,
    coupon: t.Float64,
    maturity: t.Float64,
    yield: t.Float64,
    spread: t.Float64,
    asset_val: t.Float64,
    debt: t.Float64,
    asset_vol: t.Float64,
  },
)
  .assign((r) => {
    const bm = qf.bondMetrics({ couponRate: r.coupon, yield: r.yield, maturity: r.maturity });
    const ct = qf.creditTriangle({ spread: r.spread, recovery: 0.4, horizon: 5 });
    const mc = qf.mertonCredit({ assetValue: r.asset_val, debt: r.debt, rate: 0.042, assetVol: r.asset_vol, time: 3 });
    return {
      clean_px: bm.price.round(2),
      mod_dur: bm.modifiedDuration.round(2),
      dv01: bm.dv01.round(4),
      hazard_pct: ct.hazardRate.mul(100).round(2),
      merton_pd_pct: mc.riskNeutralPd.mul(100).round(2),
    };
  })
  .pipe(qf.bondYtm({ price: "clean_px", couponRate: "coupon", maturity: "maturity", as: "solved_ytm", iterations: 6 }))
  .select("bond", "clean_px", "mod_dur", "dv01", "solved_ytm", "solved_ytm_converged", "hazard_pct", "merton_pd_pct")`,
  },
  {
    id: "macro-debt-regimes",
    title: "Sovereign Debt Dynamics & Private-Sector BIS DSR",
    table: "inline.macro",
    badge: "macro pack",
    description: "Sovereign r - g debt snowball and growth x inflation quadrant alongside quarterly BIS private-sector DSR (periodsPerYear: 4).",
    code: `// Sovereign debt dynamics (r - g snowball), macro quadrant & quarterly BIS private-sector DSR
// (See Step 11 "US FOMC FedWatch" for US 30-day Fed Funds futures implied moves.)
conn.inline(
  [
    { country: "US", sov_debt_gdp: 1.22, sov_rate: 0.044, nom_growth: 0.052, primary_bal: -0.032, priv_debt_inc: 1.52, priv_rate: 0.058, g_sig:  0.6, inf_sig:  0.3 },
    { country: "DE", sov_debt_gdp: 0.64, sov_rate: 0.025, nom_growth: 0.028, primary_bal:  0.004, priv_debt_inc: 1.26, priv_rate: 0.039, g_sig: -0.2, inf_sig: -0.1 },
    { country: "UK", sov_debt_gdp: 1.01, sov_rate: 0.046, nom_growth: 0.038, primary_bal: -0.015, priv_debt_inc: 1.48, priv_rate: 0.055, g_sig: -0.3, inf_sig:  0.5 },
    { country: "JP", sov_debt_gdp: 2.50, sov_rate: 0.011, nom_growth: 0.026, primary_bal: -0.020, priv_debt_inc: 1.85, priv_rate: 0.018, g_sig:  0.4, inf_sig: -0.2 },
  ],
  {
    country: t.String,
    sov_debt_gdp: t.Float64,
    sov_rate: t.Float64,
    nom_growth: t.Float64,
    primary_bal: t.Float64,
    priv_debt_inc: t.Float64,
    priv_rate: t.Float64,
    g_sig: t.Float64,
    inf_sig: t.Float64,
  },
)
  .assign((r) => {
    const dd = macro.debtDynamics({ debtToGdp: r.sov_debt_gdp, nominalRate: r.sov_rate, nominalGrowth: r.nom_growth, primaryBalance: r.primary_bal });
    const dsr = macro.debtServiceRatio({ debtToIncome: r.priv_debt_inc, rate: r.priv_rate, maturityYears: 15, periodsPerYear: 4 });
    return {
      quadrant: macro.macroQuadrant({ growth: r.g_sig, inflation: r.inf_sig }),
      snowball_pct: dd.snowball.mul(100).round(2),
      pb_star_pct: dd.stabilizingPrimaryBalance.mul(100).round(2),
      d_debt_pct: dd.projectedDebtChange.mul(100).round(2),
      bis_priv_dsr_pct: dsr.mul(100).round(2),
    };
  })
  .select("country", "quadrant", "snowball_pct", "pb_star_pct", "d_debt_pct", "bis_priv_dsr_pct")`,
  },
  {
    id: "futures-commodity-spreads",
    title: "Futures Roll Yield, 3:2:1 Crack & Soy Crush",
    table: "inline.commodities",
    badge: "futures pack",
    description: "Curve roll yield & contango/backwardation regime, CME 3:2:1 refinery crack, soybean board crush, and oilshare.",
    code: `// Futures roll yield, curve regime, CME 3:2:1 crack spread, soybean crush & nonlinear oilshare
conn.inline(
  [
    { scenario: "Tight Summer", cl_m1: 82.0, cl_m2: 80.2, rbob: 2.65, ho: 2.55, beans: 11.80, meal: 345.0, oil: 50.0 },
    { scenario: "Balanced",     cl_m1: 75.0, cl_m2: 75.0, rbob: 2.35, ho: 2.45, beans: 12.00, meal: 350.0, oil: 48.0 },
    { scenario: "Oversupplied", cl_m1: 68.0, cl_m2: 70.5, rbob: 2.05, ho: 2.25, beans: 10.90, meal: 315.0, oil: 44.0 },
  ],
  {
    scenario: t.String,
    cl_m1: t.Float64,
    cl_m2: t.Float64,
    rbob: t.Float64,
    ho: t.Float64,
    beans: t.Float64,
    meal: t.Float64,
    oil: t.Float64,
  },
)
  .assign((r) => {
    const ry = futures.rollYield({ frontPrice: r.cl_m1, backPrice: r.cl_m2, dt: 1 / 12 });
    return {
      regime: ry.regime,
      ann_roll_pct: ry.annualizedRollYield.mul(100).round(2),
      crack_321: futures.crackSpread({ preset: "3:2:1", crude: r.cl_m1, gasoline: r.rbob, distillate: r.ho }).round(2),
      soy_crush: futures.soybeanCrush({ beans: r.beans, meal: r.meal, oil: r.oil }).round(3),
      oilshare_pct: futures.oilshare({ meal: r.meal, oil: r.oil }).mul(100).round(2),
    };
  })
  .select("scenario", "regime", "ann_roll_pct", "crack_321", "soy_crush", "oilshare_pct")`,
  },
  {
    id: "futures-treasury-ctd",
    title: "CME Treasury Futures CTD Basket",
    table: "inline.treasury_basket",
    badge: "futures.ctd",
    description: "Compute gross/net basis, carry, implied repo rate, and futures DV01 to select the Cheapest-to-Deliver bond.",
    code: `// CME 10Y Treasury futures (TYH6) Cheapest-to-Deliver (CTD) selection across a 3-bond basket
conn.inline(
  [
    { contract: "TYH6", bond_id: "912828-A", clean_price:  98.50, futures_price: 110.0, cf: 0.8850, ai0: 0.50, ai1: 1.25, days: 60, repo: 0.045, bond_dv01: 0.0620 },
    { contract: "TYH6", bond_id: "912828-B", clean_price: 101.20, futures_price: 110.0, cf: 0.9160, ai0: 0.40, ai1: 1.30, days: 60, repo: 0.045, bond_dv01: 0.0710 },
    { contract: "TYH6", bond_id: "912828-C", clean_price:  96.80, futures_price: 110.0, cf: 0.8700, ai0: 0.30, ai1: 1.00, days: 60, repo: 0.045, bond_dv01: 0.0580 },
  ],
  {
    contract: t.String,
    bond_id: t.String,
    clean_price: t.Float64,
    futures_price: t.Float64,
    cf: t.Float64,
    ai0: t.Float64,
    ai1: t.Float64,
    days: t.Int32,
    repo: t.Float64,
    bond_dv01: t.Float64,
  },
)
  .pipe(
    futures.cheapestToDeliver({
      contract: "contract",
      bondId: "bond_id",
      cleanPrice: "clean_price",
      futuresPrice: "futures_price",
      conversionFactor: "cf",
      accruedSettle: "ai0",
      accruedDelivery: "ai1",
      daysToDelivery: "days",
      repoRate: "repo",
      bondDv01: "bond_dv01",
    }),
  )
  .select("contract", "bond_id", "gross_basis", "implied_repo_rate", "carry", "net_basis", "futures_dv01")`,
  },
  {
    id: "otel-red-metrics",
    title: "OTel RED Metrics by Service",
    table: "otel.otel_traces",
    badge: "otel pack",
    description: "Rate, error rate, and avg/p50/p95/p99 latency from OpenTelemetry trace spans.",
    code: `const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans
  .pipe(otel.redMetrics({ by: ["ServiceName"] }))
  .sortBy("ServiceName")`,
  },
  {
    id: "otel-service-map",
    title: "OTel Service Dependency Map",
    table: "otel.otel_traces",
    badge: "otel.deps",
    description: "Self-join parent and child spans to compute caller -> callee edges, errors, and p95 ms.",
    code: `const spans = conn.inline(
  [
    { Timestamp: "2026-10-05T10:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 85_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:00.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /charge",  Duration: 62_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:01.000000000Z", TraceId: "t2", SpanId: "s3", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /checkout", Duration: 420_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:01.015000000Z", TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /charge",  Duration: 390_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    { Timestamp: "2026-10-05T10:00:02.000000000Z", TraceId: "t3", SpanId: "s5", ParentSpanId: "",   ServiceName: "gateway",  SpanName: "GET /catalog",  Duration: 18_000_000n,  StatusCode: "STATUS_CODE_OK" },
    { Timestamp: "2026-10-05T10:00:02.005000000Z", TraceId: "t3", SpanId: "s6", ParentSpanId: "s5", ServiceName: "catalog",  SpanName: "SELECT items",  Duration: 11_000_000n,  StatusCode: "STATUS_CODE_OK" },
  ],
  {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  },
);

spans.pipe(otel.serviceDependencies())`,
  },
  {
    id: "analytics-funnel-conversion",
    title: "Product Funnel & Conversion Drop-off",
    table: "inline.events",
    badge: "analytics pack",
    description: "ClickHouse windowFunnel conversion funnel with per-step conversion rates, drop-off, and role-guarded ratios.",
    code: `// Multi-step conversion funnel (view -> cart -> checkout) using ClickHouse windowFunnel
const events = conn.inline(
  [
    { user_id: "u1", timestamp: "2026-10-05T10:00:00Z", event: "view",     channel: "organic" },
    { user_id: "u1", timestamp: "2026-10-05T10:05:00Z", event: "cart",     channel: "organic" },
    { user_id: "u1", timestamp: "2026-10-05T10:12:00Z", event: "checkout", channel: "organic" },
    { user_id: "u2", timestamp: "2026-10-05T10:00:00Z", event: "view",     channel: "organic" },
    { user_id: "u2", timestamp: "2026-10-05T10:08:00Z", event: "cart",     channel: "organic" },
    { user_id: "u3", timestamp: "2026-10-05T10:00:00Z", event: "view",     channel: "paid" },
    { user_id: "u3", timestamp: "2026-10-05T10:04:00Z", event: "cart",     channel: "paid" },
    { user_id: "u3", timestamp: "2026-10-05T10:09:00Z", event: "checkout", channel: "paid" },
    { user_id: "u4", timestamp: "2026-10-05T10:00:00Z", event: "view",     channel: "paid" },
  ],
  {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    event: t.String,
    channel: t.String,
  },
);

events
  .withRoles(analytics.eventRoles({ event: "event", channel: "channel" }))
  .pipe(
    analytics.funnel({
      steps: [
        { name: "view", match: "view" },
        { name: "cart", match: "cart" },
        { name: "checkout", match: "checkout" },
      ],
      window: "1h",
      by: "channel",
    }),
  )`,
  },
  {
    id: "analytics-ab-test",
    title: "A/B Experiment Lift & p-Value",
    table: "inline.ab",
    badge: "analytics.abTest",
    description: "Two-sample proportion z-test computing conversion lift, standard error, z-score, erfc p-value, and 95% CI.",
    code: `// Two-sample A/B conversion z-test using core sqrt() and erfc() (zero raw fn.*)
const exp = conn.inline(
  [
    { variant: "control",   converted: 1 }, { variant: "control",   converted: 0 },
    { variant: "control",   converted: 0 }, { variant: "control",   converted: 0 },
    { variant: "control",   converted: 0 }, { variant: "control",   converted: 0 },
    { variant: "treatment", converted: 1 }, { variant: "treatment", converted: 1 },
    { variant: "treatment", converted: 1 }, { variant: "treatment", converted: 1 },
    { variant: "treatment", converted: 1 }, { variant: "treatment", converted: 0 },
  ],
  { variant: t.String, converted: t.UInt8 },
);

exp.pipe(analytics.abTest({ variant: "variant", control: "control", converted: "converted", alpha: 0.05 }))`,
  },
  {
    id: "genai-cost-attribution",
    title: "LLM Token Cost & Cache Savings (Causal ASOF)",
    table: "inline.genai_spans",
    badge: "genai pack",
    description: "Join LLM telemetry spans to versioned model pricing via causal backward asofJoin to compute input, output, cache cost, and savings.",
    code: `// Causal LLM cost attribution across a model price change using backward asofJoin
const spans = conn.inline(
  [
    { Timestamp: "2026-10-01T10:00:00Z", model: "claude-sonnet", input_tokens: 10000, output_tokens: 2000, cached_tokens: 6000 },
    { Timestamp: "2026-10-15T10:00:00Z", model: "claude-sonnet", input_tokens: 10000, output_tokens: 2000, cached_tokens: 6000 },
    { Timestamp: "2026-10-15T12:00:00Z", model: "gpt-4o",        input_tokens: 8000,  output_tokens: 1500, cached_tokens: 4000 },
  ],
  {
    Timestamp: t.DateTime("UTC"),
    model: t.String,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    cached_tokens: t.Int64,
  },
);

const pricing = conn.inline(
  [
    { model: "claude-sonnet", effective_at: "2026-09-01T00:00:00Z", input_per_1m: 3.0, output_per_1m: 15.0, cache_read_per_1m: 0.3 },
    { model: "claude-sonnet", effective_at: "2026-10-10T00:00:00Z", input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2 },
    { model: "gpt-4o",        effective_at: "2026-09-01T00:00:00Z", input_per_1m: 2.5, output_per_1m: 10.0, cache_read_per_1m: 1.25 },
  ],
  {
    model: t.String,
    effective_at: t.DateTime("UTC"),
    input_per_1m: t.Float64,
    output_per_1m: t.Float64,
    cache_read_per_1m: t.Float64,
  },
);

spans.pipe(genai.costAttribution(pricing, { currency: "USD", summarize: true }))`,
  },
  {
    id: "ops-part-health",
    title: "ClickHouse MergeTree Part Health Audit",
    table: "inline.system_parts",
    badge: "ops pack",
    description: "Inspect active MergeTree parts by (database, table), compression ratio, compact/wide mix, and part-explosion warnings.",
    code: `// Audit active ClickHouse MergeTree parts and flag part-explosion tables
const parts = conn.inline(
  [
    { database: "analytics", table: "events",  active: 1, rows: 500000, bytes_on_disk: 4200000, data_uncompressed_bytes: 21000000, part_type: "Wide" },
    { database: "analytics", table: "events",  active: 1, rows: 450000, bytes_on_disk: 3800000, data_uncompressed_bytes: 19000000, part_type: "Wide" },
    { database: "analytics", table: "events",  active: 1, rows: 12000,  bytes_on_disk: 180000,  data_uncompressed_bytes: 720000,   part_type: "Compact" },
    { database: "analytics", table: "metrics", active: 1, rows: 900000, bytes_on_disk: 5000000, data_uncompressed_bytes: 35000000, part_type: "Wide" },
    { database: "analytics", table: "events",  active: 0, rows: 10000,  bytes_on_disk: 150000,  data_uncompressed_bytes: 600000,   part_type: "Compact" },
  ],
  {
    database: t.String,
    table: t.String,
    active: t.UInt8,
    rows: t.UInt64,
    bytes_on_disk: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
    part_type: t.String,
  },
);

parts.pipe(ops.partHealth({ warnParts: 3 }))`,
  },
  {
    id: "hackernews-top-stories",
    title: "Hacker News High-Score Stories",
    table: "default.hackernews",
    badge: "37.2M rows",
    description: "Prune Hacker News on primary key `id` to surface top-scoring recent stories.",
    code: `db.default.hackernews
  .filter(
    (r) => r.id.ge(35_000_000),
    (r) => r.type.eq("story"),
    (r) => r.score.ge(500),
  )
  .select("id", "time", "by", "score", "descendants", "title")
  .sortBy(desc("score"), "id")
  .limit(20)`,
  },
  {
    id: "hackernews-history-latest",
    title: "Hacker News History Latest Snapshot",
    table: "default.hackernews_history",
    badge: "latestBy",
    description: "Deduplicate ReplacingMergeTree revisions per story id deterministically via `latestBy`.",
    code: `db.default.hackernews_history
  .filter(
    (r) => r.id.ge(38_000_000),
    (r) => r.id.lt(38_050_000),
    (r) => r.type.eq("story"),
  )
  .latestBy({ key: "id", orderBy: "update_time" })
  .select("id", "update_time", "by", "score", "descendants", "title")
  .sortBy(desc("score"), "id")
  .limit(15)`,
  },
  {
    id: "zero-schema-auto-hydration",
    title: "Zero-Schema fromRows / fromCsv + toLocal",
    table: "local.portfolio",
    badge: "Zero-Schema",
    description: "Infer static schemas directly from literal rows and CSV headers via `fromRows()` / `fromCsv()`, then join, compute, and sort client-side via `toLocal()` with 0 B network.",
    code: `// Zero-schema auto-hydration: fromRows() and fromCsv() infer column types automatically,
// and toLocal() runs joins, expressions, and sorting client-side with 0 B network.
const portfolio = fromRows([
  { ticker: "AAPL", shares: 40, tags: ["tech", "core"] },
  { ticker: "MSFT", shares: 25, tags: ["tech", "cloud"], note: "core" },
  { ticker: "XOM",  shares: 60, tags: ["energy"] },
]);

const quotes = fromCsv("ticker,price\\nAAPL,195.5\\nMSFT,428.0\\nXOM,114.25");

toLocal(portfolio)
  .leftJoin(toLocal(quotes), { on: "ticker" })
  .assign((r) => ({
    notional: r.price.mul(r.shares).round(2),
    tagCount: r.tags.arr.len(),
  }))
  .sortBy(desc("notional"))`,
  },
  {
    id: "keyset-cursor-pagination",
    title: "Keyset Cursor Pagination (.after + encodeCursor)",
    table: "default.hackernews",
    badge: "Keyset Cursor",
    description: "Page cleanly through 37.2M Hacker News stories without `OFFSET` drift using `encodeCursor()` and `.after(cursor)` aligned to `sortBy()`.",
    code: `// Lossless keyset cursor pagination over Hacker News (37.2M rows)
// encodeCursor() encodes exact sort keys into a URL-safe base64url token,
// and .after(cursor) emits an L8-parameterized keyset predicate matching sortBy().
const cursor = encodeCursor({ score: 800, id: 39_500_000 });

db.default.hackernews
  .filter(
    (r) => r.id.ge(35_000_000),
    (r) => r.type.eq("story"),
    (r) => r.score.ge(500),
  )
  .select("id", "time", "by", "score", "title")
  .sortBy(desc("score"), "id")
  .after(cursor)
  .limit(20)`,
  },
  {
    id: "otel-counter-rate",
    title: "OTel Reset-Aware Counter Rate",
    table: "inline.otel_counters",
    badge: "otel.counterRate",
    description: "Compute PromQL-style monotonic `increase`, `rate`, `dt_s`, and `is_reset` over cumulative OpenTelemetry counters with automatic reset handling.",
    code: `// Reset-aware cumulative OTel counter rate (handles process/pod counter resets cleanly)
const counters = conn.inline(
  [
    { timestamp: "2026-10-05T10:00:00Z", service: "gateway", value: 1000 },
    { timestamp: "2026-10-05T10:01:00Z", service: "gateway", value: 1420 },
    { timestamp: "2026-10-05T10:02:00Z", service: "gateway", value:  180 },
    { timestamp: "2026-10-05T10:03:00Z", service: "gateway", value:  630 },
  ],
  { timestamp: t.DateTime("UTC"), service: t.String, value: t.UInt64 },
);

counters
  .withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true })
  .pipe(otel.counterRate({ value: "value", on: "timestamp", by: "service", per: "second" }))
  .sortBy("service", "timestamp")`,
  },
  {
    id: "genai-conversation-summary",
    title: "GenAI Multi-Turn Conversation Summary",
    table: "inline.genai_turns",
    badge: "genai.conversation",
    description: "Summarize multi-turn LLM threads: turn count, wall-clock duration, first-to-last token growth ratio, total cost, and error exit flag.",
    code: `// Multi-turn LLM conversation summary: turns, duration, token growth, cost & error exit
const turns = conn.inline(
  [
    { session_id: "thr_1", timestamp: "2026-10-05T10:00:00Z", input_tokens:  800, output_tokens: 250, cost_usd: 0.006, status: "OK" },
    { session_id: "thr_1", timestamp: "2026-10-05T10:00:18Z", input_tokens: 1400, output_tokens: 420, cost_usd: 0.011, status: "OK" },
    { session_id: "thr_1", timestamp: "2026-10-05T10:00:45Z", input_tokens: 2200, output_tokens: 510, cost_usd: 0.015, status: "OK" },
    { session_id: "thr_2", timestamp: "2026-10-05T10:01:00Z", input_tokens:  950, output_tokens: 120, cost_usd: 0.005, status: "ERROR" },
  ],
  {
    session_id: t.String,
    timestamp: t.DateTime("UTC"),
    input_tokens: t.UInt32,
    output_tokens: t.UInt32,
    cost_usd: t.Float64,
    status: t.String,
  },
);

turns.pipe(genai.conversationSummary({ on: "timestamp" }))`,
  },
  {
    id: "analytics-user-paths",
    title: "Top User Journey Paths",
    table: "inline.user_events",
    badge: "analytics.userPaths",
    description: "Extract top-N deterministic multi-step user transition sequences (`landing -> pricing -> signup`) with entity counts and shares.",
    code: `// Deterministic top-N ordered user journey paths (zero groupArray ordering ambiguity)
const events = conn.inline(
  [
    { user_id: "u1", ts: "2026-10-05T10:00:00Z", event: "landing" },
    { user_id: "u1", ts: "2026-10-05T10:02:00Z", event: "pricing" },
    { user_id: "u1", ts: "2026-10-05T10:05:00Z", event: "signup" },
    { user_id: "u2", ts: "2026-10-05T10:01:00Z", event: "landing" },
    { user_id: "u2", ts: "2026-10-05T10:03:00Z", event: "pricing" },
    { user_id: "u2", ts: "2026-10-05T10:06:00Z", event: "signup" },
    { user_id: "u3", ts: "2026-10-05T10:00:30Z", event: "landing" },
    { user_id: "u3", ts: "2026-10-05T10:04:00Z", event: "docs" },
    { user_id: "u3", ts: "2026-10-05T10:07:00Z", event: "playground" },
  ],
  { user_id: t.String, ts: t.DateTime("UTC"), event: t.String },
);

events
  .withRoles({ entityKeys: ["user_id"], eventTime: "ts", uniqueOrder: true })
  .pipe(analytics.userPaths({ maxSteps: 3, topN: 10 }))`,
  },
  {
    id: "schema-ddl-and-migrations",
    title: "Schema-as-Code DDL & Safe Migrations",
    table: "analytics.orders",
    badge: "DDL · Migrate",
    description:
      "Define ClickHouse tables as code with `defineTable()`, compute an L8-quoted diff with `planMigration()` (gating destructive drops by default), and inspect planned statements locally with 0 B network.",
    code: `// Schema-as-code DDL & safe migrations (@chdf/chdf/ddl) — 100% offline, 0 B network
const ordersV1 = defineTable({
  database: "analytics",
  name: "orders",
  engine: "MergeTree",
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region", "order_id"],
  codecs: { amount: "ZSTD(3)" },
  columns: {
    order_id: t.UInt64,
    day: t.Date,
    region: t.LowCardinality(t.String),
    amount: t.Float64,
    legacy_note: t.String,
  },
});

const ordersV2 = defineTable({
  database: "analytics",
  name: "orders",
  engine: "MergeTree",
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region", "order_id"],
  codecs: { amount: "ZSTD(3)" },
  columns: {
    order_id: t.UInt64,
    day: t.Date,
    region: t.LowCardinality(t.String),
    channel: t.LowCardinality(t.String),
    amount: t.Float64,
  },
});

const plan = planMigration([ordersV1], [ordersV2]);
const actions = [
  ...plan.operations.map((op) => ({
    status: "planned",
    kind: String(op.kind),
    destructive: op.destructive,
    sql: op.sql,
  })),
  ...plan.blocked.map((b) => ({
    status: "blocked",
    kind: String(b.kind),
    destructive: true,
    sql: b.sql ?? b.reason,
  })),
];

toLocal(fromRows(actions)).select("status", "kind", "destructive", "sql")`,
  },
  {
    id: "guardrailed-mcp-llm-tools",
    title: "Guardrailed MCP Server & OpenAI Tool Schemas",
    table: "default.uk_price_paid",
    badge: "MCP · LLM",
    description:
      "Wrap a policy-guarded `SemanticModel` in `createMcpServer()` and emit OpenAI function-calling tool schemas via `toLlmTools()` — inspect exposed tools locally with 0 B network.",
    code: `// Guardrailed MCP server & OpenAI function-calling tools (@chdf/chdf/mcp) — 100% offline
const housing = createModel(conn, {
  default: {
    uk_price_paid: {
      measures: {
        sales: count(),
        volume: expr\`sum(price)\`,
        avgPrice: expr\`sum(price) / count()\`,
      },
      dimensions: (r) => ({
        saleYear: r.date.dt.year(),
      }),
    },
  },
});

const gateway = {
  model: housing,
  policy: {
    allowTables: ["default.uk_price_paid"],
    allowGroupDimensions: ["town", "type", "saleYear"],
    allowMeasures: ["sales", "volume", "avgPrice"],
    maxGroupBy: 2,
    maxLimit: 50,
    maxWindow: "365d" as const,
  },
  maxScanRows: 10_000_000,
  maxRows: 50,
  requireCausal: true,
  allowSafePlans: false,
};

const server = createMcpServer(gateway);
const openAiTools = toLlmTools(gateway, { provider: "openai" });
const mcpToolCount = server.listTools().length;

const rows = openAiTools.map((tool) => ({
  tool: "function" in tool ? tool.function.name : tool.name,
  provider: "openai",
  mcp_tools: mcpToolCount,
  description: "function" in tool ? tool.function.description : tool.description,
}));

toLocal(fromRows(rows)).select("tool", "provider", "mcp_tools", "description")`,
  },
  {
    id: "parquet-and-cols-nest",
    title: "Pure-JS Parquet, cols.* & nest()",
    table: "inline.orders",
    badge: "Parquet · nest()",
    description:
      "Encode rows to pure-JS Apache Parquet bytes with `writeParquet()` (zero Wasm, zero server), scale numeric columns via `cols.numeric()`, and roll up nested line items with `nest()`.",
    code: `// Pure-JS Parquet writer + cols.numeric() + Malloy-style nest() — 100% offline, 0 B network
const lines = [
  { cust: "acme", sku: "A1", qty: 3, price: 25.5 },
  { cust: "acme", sku: "B2", qty: 2, price: 40.0 },
  { cust: "globex", sku: "A1", qty: 5, price: 25.5 },
];
const pqBytes = writeParquet(fromRows(lines), { codec: "SNAPPY" });
const local = toLocal(fromRows(lines));
const scaled = local.assignEach(cols.numeric().exclude("qty"), (c) => c.mul(1.1));
const nested = local.nest("items", {
  by: ["cust"],
  select: ["sku", "qty", "price"],
  where: (r) => r.qty.gt(0),
  agg: (r) => ({ total_qty: r.qty.sum() }),
});
const summary = [...nested.collect().rows()].map((row) => ({
  cust: String(row.cust),
  total_qty: Number(row.total_qty),
  parquet_bytes: pqBytes.byteLength,
  scaled_cols: scaled.info().fields.length,
}));

toLocal(fromRows(summary)).select("cust", "total_qty", "parquet_bytes", "scaled_cols")`,
  },
  {
    id: "dual-exec-join-local",
    title: "Dual Execution: externalTable() & joinLocal()",
    table: "default.uk_price_paid",
    badge: "joinLocal · Plugin",
    description:
      "Join remote ClickHouse tables against inline JavaScript lookup rows via `externalTable()` and `joinLocal()`, and inspect `camelCasePlugin()` / `tenantRlsPlugin()` hooks with 0 B network.",
    code: `// Dual execution: externalTable() + Frame.joinLocal() + plugin hooks — 100% offline compile
const ext = externalTable("region_targets", [
  { town: "LONDON", target_gbp: 750_000 },
  { town: "OXFORD", target_gbp: 520_000 },
]);
const camel = camelCasePlugin();
const rls = tenantRlsPlugin({ column: "tenant_id", value: "acme" });
void [ext.info().fields.length, camel.name, rls.name];

db.default.uk_price_paid
  .filter((r) => r.type.eq("detached"))
  .joinLocal(
    [
      { town: "LONDON", tier: "Tier 1" },
      { town: "OXFORD", tier: "Tier 2" },
    ],
    "town",
  )
  .select("town", "price", "tier")
  .limit(10)`,
  },
  {
    id: "odcs-contracts-and-ossie",
    title: "ODCS v3.2 Contracts & Apache Ossie Interchange",
    table: "analytics.orders",
    badge: "ODCS · Ossie",
    description:
      "Round-trip schemas through Open Data Contract Standard v3.2 (`toOdcs`/`fromOdcs`), compile single-SELECT data checks (`compileDataChecks`), and export Apache Ossie/OSI models (`toOssie`/`fromOssie`).",
    code: `// ODCS v3.2 contracts, single-SELECT checks & Apache Ossie/OSI interchange — 100% offline
const odcsDoc = toOdcs({
  database: "analytics",
  table: "orders",
  columns: { order_id: t.UInt64, symbol: t.String, amount: t.Float64 },
  primaryKey: ["order_id"],
});
const odcsBack = fromOdcs(odcsDoc);
const checks = compileDataChecks("analytics.orders", [
  { kind: "nullRate", column: "symbol", maxRate: 0.01 },
  { kind: "regex", column: "symbol", pattern: "^[A-Z]{1,5}$" },
]);
const ossieDoc = toOssie(
  [{ database: "analytics", table: "orders", roles: { eventTime: "order_date" } }],
  { name: "orders_semantic" },
);
const ossieBack = fromOssie(ossieDoc);

toLocal(
  fromRows([
    {
      format: "ODCS",
      version: odcsBack.apiVersion,
      items: odcsBack.tables.length,
      detail: "params=" + checks.params.length + " " + checks.sql.slice(0, 48),
    },
    {
      format: "Ossie",
      version: String(ossieDoc.version),
      items: ossieBack.datasets.length,
      detail: ossieBack.datasets[0]?.table ?? "",
    },
  ]),
).select("format", "version", "items", "detail")`,
  },
  {
    id: "audience-view-and-mosaic",
    title: "Audience Views, Mosaic URL State & Static Bundle",
    table: "analytics.daily_rev",
    badge: "Audience · Mosaic",
    description:
      "Render a CSP-strict, SHA-256 provenance-linked HTML report (`defineAudienceView`/`renderAudienceHtml`), round-trip Mosaic URL state, and seal a zero-backend static bundle offline.",
    code: `// Audience View HTML + Mosaic URL state + seal({ target: "static" }) — 100% offline
const view = defineAudienceView({
  title: "Q4 Regional Revenue",
  sections: [
    {
      heading: "Highlights",
      body: "Revenue: {{metric:rev.amount | format=currency:USD}}\\n\\n{{table:rev}}\\n\\n{{chart:rev | y=amount}}",
    },
  ],
});
const sampleRows = [
  { region: "US", amount: 48500 },
  { region: "EU", amount: 31200 },
];
const html = renderAudienceHtml(view, { rev: sampleRows });
const qs = requestToSearchParams({ from: "daily_rev", by: ["region"], limit: 10 });
const back = searchParamsToRequest(qs);
const revFrame = tableRef("analytics", "daily_rev", { region: t.String, amount: t.Float64 })
  .groupBy("region")
  .agg((r) => ({ amount: r.amount.sum() }));
const staticOut = seal({ rev: revFrame }, { target: "static", staticData: { rev: sampleRows } });

toLocal(
  fromRows([
    {
      component: "audience-html",
      bytes: html.length,
      csp: html.includes("Content-Security-Policy"),
      detail: "provenance=" + html.includes("chdf-provenance"),
    },
    {
      component: "mosaic-url",
      bytes: qs.toString().length,
      csp: back.from === "daily_rev",
      detail: qs.toString(),
    },
    {
      component: "static-bundle",
      bytes: JSON.stringify(staticOut.staticBundle).length,
      csp: Boolean(staticOut.staticBundle),
      detail: "queries=" + staticOut.manifest.queries.length,
    },
  ]),
).select("component", "bytes", "csp", "detail")`,
  },
  {
    id: "cryptographic-receipts",
    title: "Cryptographic Analytical Receipts (HMAC-SHA256)",
    table: "analytics.receipts",
    badge: "Receipts · ADR 0256",
    description:
      "Mint and verify immutable, hash-chained `ALLOW` and `REFUSE` analytical receipts (`createReceiptLedger`, `createReceipt`, `verifyReceiptChain`) synchronously offline with explicit timestamps and tamper detection.",
    code: `// Cryptographic analytical receipts (@chdf/chdf/receipt, ADR 0256) — 100% offline
const key = "playground-hmac-secret";
const ledger = createReceiptLedger({ algorithm: "hmac-sha256", key, keyId: "pg-1" });
const allow = ledger.append({
  decision: "ALLOW",
  tool: "query_semantic_model",
  issuedAt: "2027-01-01T00:00:00.000Z",
  payload: { model: "revenue", rowCount: 2 },
});
const refuse = createReceipt({
  decision: "REFUSE",
  tool: "run_sealed_query",
  prevHash: ledger.headHash(),
  issuedAt: "2027-01-01T00:01:00.000Z",
  algorithm: "hmac-sha256",
  key,
  keyId: "pg-1",
  payload: { reason: "POLICY_MAX_SCAN_ROWS" },
});
const okCheck = verifyReceiptChain([allow, refuse], {
  key,
  keyId: "pg-1",
  requireSignature: true,
  requireMonotonicTime: true,
});
const tampered = verifyReceiptChain([allow, { ...refuse, decision: "ALLOW" }], {
  key,
  keyId: "pg-1",
  requireSignature: true,
});

toLocal(
  fromRows([
    {
      check: "valid-chain",
      ok: okCheck.ok,
      count: okCheck.count,
      hash12: okCheck.headHash.slice(0, 12),
    },
    {
      check: "tampered-rejected",
      ok: !tampered.ok,
      count: tampered.failures.length,
      hash12: hashPayload({ ok: true }).slice(0, 12),
    },
  ]),
).select("check", "ok", "count", "hash12")`,
  },
  {
    id: "incremental-feldera-dbsp",
    title: "Incrementalization Planner & Feldera/DBSP SQL",
    table: "trading.trades",
    badge: "Feldera · ADR 0257",
    description:
      "Route simple aggregations to ClickHouse incremental MVs and stateful joins to Feldera/DBSP ANSI/Calcite SQL (`planIncrementalization`, `emitFelderaSql`) with event-time role `LATENESS` inference.",
    code: `// Role-aware incrementalization & Feldera/DBSP SQL (@chdf/chdf/seal, ADR 0257) — 100% offline
const trades = tableRef("trading", "trades", {
  symbol: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
}).withRoles({ eventTime: "ts" });
const refs = tableRef("trading", "ref_prices", {
  symbol: t.String,
  ref_price: t.Float64,
});
const simpleAgg = trades.groupBy("symbol").agg((r) => ({ qty: r.qty.sum() }));
const statefulJoin = trades
  .leftJoin(refs, { on: "symbol" })
  .groupBy("symbol")
  .agg((r) => ({ qty: r.qty.sum(), max_ref: r.ref_price.max() }));

const chPlan = planIncrementalization(simpleAgg, {
  database: "trading",
  tableName: "qty_state",
  viewName: "qty_mv",
});
const dbspPlan = planIncrementalization(statefulJoin, {
  viewName: "trades_ref_dbsp",
  lateness: "5 MINUTE",
});
const feldera = emitFelderaSql(statefulJoin, {
  viewName: "trades_ref_dbsp",
  lateness: "5 MINUTE",
});

toLocal(
  fromRows([
    {
      query: "simpleAgg",
      route: chPlan.route,
      lateness: chPlan.inferredLateness.intervalSql,
      sqlPreview: chPlan.clickhouseMv ? chPlan.clickhouseMv.viewDdl.slice(0, 48) : "",
    },
    {
      query: "statefulJoin",
      route: dbspPlan.route,
      lateness: dbspPlan.inferredLateness.intervalSql,
      sqlPreview: feldera.viewDdl.slice(0, 48),
    },
  ]),
).select("query", "route", "lateness", "sqlPreview")`,
  },
  {
    id: "geo-h3-and-geoparquet",
    title: "Spatial Analytics, H3 Indexing & GeoParquet 1.1",
    table: "analytics.sites",
    badge: "Geo · ADR 0260",
    description:
      "Exercise coordinate hygiene (`guardCoords`), H3 indexing (`safeToH3`), M:N `geoCrosswalk`, pure-JS EWKB/WKT codecs (`toWkb`/`parseWkb`, `toWkt`/`parseWkt`), and GeoParquet 1.1 `bbox` metadata (`writeParquet`) 100% offline.",
    code: `// Spatial analytics, H3 indexing & GeoParquet 1.1 (@chdf/chdf/geo, ADR 0260) — 100% offline
const pt = { type: "Point" as const, coordinates: [-122.4194, 37.7749] as const };
const ewkb = toWkb(pt, { srid: 4326 });
const back = parseWkb(ewkb);
const wktBack = parseWkt(toWkt(pt));
const pqBytes = writeParquet(
  [{ id: 1, geometry: ewkb, bbox: { xmin: -122.5, ymin: 37.7, xmax: -122.4, ymax: 37.8 } }],
  {
    binaryColumns: ["geometry"],
    geo: {
      version: "1.1.0",
      primaryColumn: "geometry",
      columns: {
        geometry: {
          encoding: "WKB",
          geometryTypes: ["Point"],
          covering: { bbox: { xmin: ["bbox", "xmin"], ymin: ["bbox", "ymin"], xmax: ["bbox", "xmax"], ymax: ["bbox", "ymax"] } },
        },
      },
    },
  },
);
const sites = tableRef("analytics", "sites", { id: t.String, lon: t.Float64, lat: t.Float64 });
const h3Sql = sites
  .filter((r) => guardCoords(r.lon, r.lat))
  .select((r) => ({ id: r.id, h3: safeToH3(r.lon, r.lat, 7), dist_m: geo.haversineM(r.lon, r.lat, -122.4194, 37.7749) }))
  .sql().sql;
const xw = geoCrosswalk(
  toLocal([{ tract: "t1", pop: 1000, rate: 0.2 }]),
  toLocal([{ tract: "t1", zip: "94103", w: 0.6 }, { tract: "t1", zip: "94107", w: 0.4 }]),
  { sourceKey: "tract", targetKey: "zip", weightCol: "w", additiveCols: ["pop"], ratioCols: ["rate"] },
).sortBy("zip").collect();

toLocal(
  fromRows([
    { check: "ewkb_srid", value: String(back.srid), ok: back.srid === 4326 },
    { check: "wkt_roundtrip", value: wktBack.type, ok: wktBack.type === "Point" },
    { check: "geoparquet_bytes", value: String(pqBytes.byteLength), ok: pqBytes.byteLength > 0 },
    { check: "crosswalk_rows", value: String(xw.numRows), ok: xw.numRows === 2 },
    { check: "h3_sql_ready", value: String(h3Sql.includes("geotoh3_argument_order")), ok: h3Sql.includes("geotoh3_argument_order") },
  ]),
).select("check", "value", "ok")`,
  },
];
