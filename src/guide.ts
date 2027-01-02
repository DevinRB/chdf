// @chdf/chdf/guide: standalone optional entry point for the DSL reference and plain-English
// function explanations (spec §3.2, §14; decisions 0022, 0100).
//
// Every content line is generated directly from spec/data/ JSON files (verbs.json,
// types.json, functions.json, rules.json, signatures.json, errors.json, and docs.json)
// so the guide and structured lookup helpers cannot drift from the normative data.
//
// These data files are bundled only in @chdf/chdf/guide, never in core `@chdf/chdf`. Core entry points
// must not import this file, and this file imports no runtime code.

import type * as C from "../spec/contracts.ts";
import docs from "../spec/data/docs.json" with { type: "json" };
import errors from "../spec/data/errors.json" with { type: "json" };
import functions from "../spec/data/functions.json" with { type: "json" };
import rules from "../spec/data/rules.json" with { type: "json" };
import signatures from "../spec/data/signatures.json" with { type: "json" };
// Only `types` and `operators` are read below; bundled builds strip `binary`/`unary` via `guideTypesTrimPlugin`
// because Node ESM JSON modules expose only a default export (#414).
import types from "../spec/data/types.json" with { type: "json" };
import verbs from "../spec/data/verbs.json" with { type: "json" };
import { getPackDocs } from "./guide-registry.ts";

export type FunctionCategory = C.FunctionCategory;
export type FunctionDoc = C.FunctionDoc;
export type CustomFunctionDoc = C.CustomFunctionDoc;
export type CustomDocs = C.CustomDocs;
export type GuideOptions = C.GuideOptions;

interface DocItem {
  readonly summary: string;
  readonly example?: string;
}

interface HelperDocItem extends DocItem {
  readonly signature: string;
}

const docConstructors = docs.constructors as Readonly<Record<string, DocItem>>;
const docVerbs = docs.verbs as Readonly<Record<string, DocItem>>;
const docTerminals = docs.terminals as Readonly<Record<string, DocItem>>;
const docOperators = docs.operators as Readonly<Record<string, DocItem>>;
const docBuiltins = docs.builtins as Readonly<Record<string, DocItem>>;
const docHelpers = docs.helpers as Readonly<Record<string, HelperDocItem>>;
const PACK_NAMESPACES = ["qf", "macro", "futures", "otel", "analytics", "genai", "ops"] as const;
const HELPER_NAMESPACES = ["ts", "exact"] as const;

/** Collapses rows with identical descriptions into one line: `a, b: text`. */
function grouped(rows: readonly (readonly [name: string, text: string])[]): string[] {
  const names = new Map<string, string[]>();
  for (const [name, text] of rows) names.set(text, [...(names.get(text) ?? []), name]);
  return [...names].map(([text, group]) => `${group.join(", ")}: ${text}`);
}

/** Lists operators shared by every type, followed by type-specific additions. */
function operators(table: Readonly<Record<string, readonly string[]>>): string[] {
  const lists = Object.values(table);
  const shared = (lists[0] ?? []).filter((name) => lists.every((list) => list.includes(name)));
  const more = Object.entries(table).map(([type, list]) => [type, list.filter((name) => !shared.includes(name)).join(" ") || "nothing more"] as const);
  return [`every type: ${shared.join(" ")}`, ...grouped(more)];
}

const sentence = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`);

type Param = { readonly name: string; readonly type: string; readonly optional?: boolean; readonly positional?: boolean };
const param = (p: Param): string => `${p.name}${p.optional ? "?" : ""}: ${p.type}`;

function builtinSig(name: string, row: (typeof functions.functions)[keyof typeof functions.functions][number]): string {
  const options = row.options as readonly Param[];
  const isPositional = (p: Param): boolean => p.positional === true;
  const record = options.filter((p) => !isPositional(p)).map(param);
  const given = [...(row.args as readonly Param[]), ...options.filter(isPositional)].map(param);
  if (record.length) given.push(`{ ${record.join(", ")} }`);
  return `${name}(${given.join(", ")}) on ${row.receivers.join(" ")}: ${row.result}${row.nullable === "always" ? ", or NULL" : ""}`;
}

/** Formats each built-in signature with its receiver types and plain-English explanation. */
const builtins = (): string[] =>
  Object.entries(functions.functions).flatMap(([name, rows]) => {
    const summary = docBuiltins[name]?.summary;
    return rows.map((row) => {
      const base = builtinSig(name, row);
      return summary ? `${base} — ${sentence(summary)}` : base;
    });
  });

function normalizeCustom(extra?: CustomDocs): readonly FunctionDoc[] {
  if (!extra) return [];
  const out: FunctionDoc[] = [];
  for (const [name, raw] of Object.entries(extra)) {
    if (typeof raw === "string") {
      const summary = raw.trim();
      if (!summary) continue;
      out.push(Object.freeze({ name, category: "custom", summary: sentence(summary), signature: name }));
    } else if (raw && typeof raw.summary === "string" && raw.summary.trim()) {
      out.push(
        Object.freeze({
          name,
          category: raw.category ?? "custom",
          summary: sentence(raw.summary.trim()),
          signature: raw.signature?.trim() || name,
          ...(raw.example?.trim() ? { example: raw.example.trim() } : {}),
        }),
      );
    }
  }
  return out;
}

function buildCatalog(extra?: CustomDocs): readonly FunctionDoc[] {
  const entries: FunctionDoc[] = [];
  const verbSigs = signatures.verbs as Readonly<Record<string, string>>;
  const ctorSigs = signatures.constructors as Readonly<Record<string, string>>;
  const termSigs = signatures.terminals as Readonly<Record<string, string>>;
  const opSigs = signatures.operators as Readonly<Record<string, string>>;

  for (const [name, sig] of Object.entries(ctorSigs)) {
    const info = docConstructors[name];
    entries.push(
      Object.freeze({
        name,
        category: "constructor",
        summary: info?.summary ?? "",
        signature: sig,
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }

  for (const [name, info] of Object.entries(docHelpers)) {
    entries.push(
      Object.freeze({
        name,
        category: "helper",
        summary: info.summary,
        signature: info.signature,
        ...(info.example ? { example: info.example } : {}),
      }),
    );
  }

  for (const [name, info] of Object.entries(getPackDocs())) {
    const ns = name.slice(0, name.indexOf("."));
    const imp = ns ? `import { ${ns} } from "@chdf/chdf/packs/${ns}";` : undefined;
    const example = info.example ? (imp ? `${imp} ${info.example}` : info.example) : imp;
    const signature = info.signature.startsWith(name) ? info.signature : `${name}${info.signature}`;
    entries.push(
      Object.freeze({
        name,
        category: "pack",
        summary: info.summary,
        signature,
        ...(example ? { example } : {}),
      }),
    );
  }

  const seenVerbs = new Set<string>();
  for (const verb of verbs.verbs) {
    seenVerbs.add(verb.name);
    const info = docVerbs[verb.name];
    entries.push(
      Object.freeze({
        name: verb.name,
        category: "verb",
        summary: info?.summary ?? (verb.notes ? sentence(verb.notes) : `${verb.schema}; order ${verb.order}.`),
        signature: verbSigs[verb.name] ?? verb.name,
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }
  for (const [name, sig] of Object.entries(verbSigs)) {
    if (seenVerbs.has(name)) continue;
    const info = docVerbs[name];
    entries.push(
      Object.freeze({
        name,
        category: "verb",
        summary: info?.summary ?? "",
        signature: sig,
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }

  for (const [name, sig] of Object.entries(termSigs)) {
    const info = docTerminals[name];
    entries.push(
      Object.freeze({
        name,
        category: "terminal",
        summary: info?.summary ?? "",
        signature: sig,
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }

  for (const [name, sig] of Object.entries(opSigs)) {
    const info = docOperators[name];
    entries.push(
      Object.freeze({
        name,
        category: "operator",
        summary: info?.summary ?? "",
        signature: sig,
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }

  for (const [name, rows] of Object.entries(functions.functions)) {
    const info = docBuiltins[name];
    entries.push(
      Object.freeze({
        name,
        category: "builtin",
        summary: info?.summary ?? "",
        signature: rows.map((row) => builtinSig(name, row)).join(" | "),
        ...(info?.example ? { example: info.example } : {}),
      }),
    );
  }

  const customs = normalizeCustom(extra);
  if (!customs.length) return Object.freeze(entries);

  // Custom entries override same-name/category entries or append new workspace functions.
  const customNames = new Set(customs.map((c) => `${c.category}:${c.name}`));
  const merged = entries.filter((e) => !customNames.has(`${e.category}:${e.name}`));
  merged.push(...customs);
  return Object.freeze(merged);
}

const GEO_MEMBERS_LOWER: ReadonlySet<string> = new Set(
  ((signatures.constructors as Readonly<Record<string, string>>)["geo.*"] ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((m) => m.toLowerCase()),
);

const COLS_MEMBERS_LOWER: ReadonlySet<string> = new Set([
  "all",
  "numeric",
  "string",
  "temporal",
  "measures",
  "dimensions",
  "bytype",
  "matching",
  "exclude",
  "prefix",
  "suffix",
]);

const VERB_ALIASES: Readonly<Record<string, string>> = {
  groupBy: "groupBy().agg()",
  resample: "resample().agg()",
  pipe: "pipe(fn)",
  "param.optional": "param",
  t: "t.*",
  law: "law.*",
  build: "build.*",
  geo: "geo.*",
  "cols.*": "cols",
  fn: "fn.* / aggFn.*",
  aggFn: "fn.* / aggFn.*",
  "law.unique": "law.*",
  "law.notNull": "law.*",
  "law.causal": "law.*",
};

const EXTRA_VERB_META: Readonly<Record<string, string>> = {
  nest: "group keys plus nested Array(Tuple(...)) column; order none",
  joinLocal: "left columns plus matched local columns; order none",
};

function candidateNames(raw: string): readonly string[] {
  const cleaned = raw.trim().replace(/^\./, "").replace(/\(\)$/, "");
  if (!cleaned) return [];
  const out = new Set<string>([cleaned]);
  const aliased = VERB_ALIASES[cleaned];
  if (aliased) out.add(aliased);

  // Strip common receiver prefixes like `Frame.filter`, `r.wavg`, `frame.select`, `Expr.ewm`
  const parts = cleaned.split(".");
  if (parts.length >= 2) {
    const head = parts[0]!;
    const last = parts[parts.length - 1]!;
    const headLower = head.toLowerCase();
    const lastLower = last.toLowerCase();
    // Strict namespace resolution for `geo.*` and `cols.*` — never fall through to bare `last`
    // (so `cols.all` matches `cols`, never `all(...preds)`, and `geo.nonexistent` returns []).
    if (headLower === "geo") {
      if (parts.length === 2 && (last === "*" || GEO_MEMBERS_LOWER.has(lastLower))) {
        out.add("geo.*");
      }
      return [...out];
    }
    if (headLower === "cols") {
      if (parts.length === 2 && (last === "*" || COLS_MEMBERS_LOWER.has(lastLower))) {
        out.add("cols");
      }
      return [...out];
    }
    const lastTwo = parts.slice(-2).join(".");
    out.add(lastTwo);
    // Namespace wildcards like `t.String` -> `t.*`, `law.unique` -> `law.*`, `build.planOf` -> `build.*`
    if (head === "t" || head === "law" || head === "build") out.add(`${head}.*`);
    if (head === "fn" || head === "aggFn") out.add("fn.* / aggFn.*");
    // Preserve qualified pack/helper lookups (`qf.diff`, `macro.vintageAsOf`, `ts.ohlcv`) without matching bare core operators.
    const isQualifiedPack =
      parts.length === 2 &&
      ((PACK_NAMESPACES as readonly string[]).includes(head) || (HELPER_NAMESPACES as readonly string[]).includes(head));
    if (!isQualifiedPack) {
      out.add(last);
      if (VERB_ALIASES[last]) out.add(VERB_ALIASES[last]!);
    }
  }
  return [...out];
}

function render(options?: GuideOptions): string {
  const codes = Object.entries(errors.codes);
  const verbSigs = signatures.verbs as Readonly<Record<string, string>>;
  const verbNames = new Set(verbs.verbs.map((v) => v.name));
  const extraFrameMethods = Object.entries(verbSigs).filter(([name]) => !verbNames.has(name));
  const surfaceLine = signatures.unbuilt.length
    ? `Built surface: all verbs and operators implemented; unimplemented (E-CAPABILITY): ${signatures.unbuilt.join(", ")}.`
    : "Built surface: all specified members implemented.";
  const customEntries = normalizeCustom(options?.extra);
  const lines = [
    "# chdf guide",
    `chdf v${signatures.version} — ${verbs.verbs.length} verbs, ${types.types.length} types, ${rules.laws.length} laws, ${rules.rules.length} rules, ${codes.length} codes. Generated from spec/data/; §n refers to a section of spec/spec.md.`,
    surfaceLine,
    "",
    "## Quickstart",
    "```ts",
    ...signatures.example,
    "```",
    "",
    "## Constructors & Terminals",
    "Top-level constructors and namespaces:",
    ...Object.entries(signatures.constructors).map(([name, sig]) => {
      const summary = docConstructors[name]?.summary;
      return `${name}: ${summary ? `${sentence(summary)} ` : ""}${sig}`;
    }),
    "Semantic models, local execution, file/DB sources, Table I/O, Arrow, guide, canonical source, packs & sealing:",
    ...Object.entries(docHelpers).map(([name, info]) => `${name}: ${sentence(info.summary)} Call: ${info.signature}`),
    "Frame inspection, discovery, and terminals:",
    ...Object.entries(signatures.terminals).map(([name, sig]) => {
      const summary = docTerminals[name]?.summary;
      return summary ? `${sig} — ${sentence(summary)}` : sig;
    }),
    "",
    "## Verbs",
    "Format: verb: output schema; output order. Summary & notes. Call: signature.",
    ...verbs.verbs.map((verb) => {
      const summary = docVerbs[verb.name]?.summary;
      const detail = [summary ? sentence(summary) : "", verb.notes ? sentence(verb.notes) : ""].filter(Boolean).join(" ");
      return `${verb.name}: ${verb.schema}; order ${verb.order}.${detail ? ` ${detail}` : ""}${verbSigs[verb.name] ? ` Call: ${verbSigs[verb.name]}` : ""}`;
    }),
    ...extraFrameMethods.map(([name, sig]) => {
      const summary = docVerbs[name]?.summary;
      const shape = EXTRA_VERB_META[name] ?? "same; order kept";
      return `${name}: ${shape}.${summary ? ` ${sentence(summary)}` : ""} Call: ${sig}`;
    }),
    "",
    "## Option Shapes",
    "SortSpec / OrderSpec: `\"col\" | asc(\"col\") | desc(\"col\")` (or an array `[asc(\"a\"), desc(\"b\")]`; optional `{ nulls: \"first\" | \"last\", collate?: string }`).",
    "DurationInput: fixed strings like `\"500ms\"`, `\"30s\"`, `\"5m\"`, `\"1h\"`, `\"7d\"`, `\"1w\"` (plus calendar `\"1mo\"`, `\"1q\"`, `\"1y\"` where supported).",
    "withRoles(roles): `{ eventTime?, entityKeys?, validInterval?, uniqueOrder?, uniqueKeys?, tieBreakSeq?, knownAt?, recordedAt?, assumedLag?, lateness?, appendOnly?, concordance?, dimensions?, identifiers?, measures?, assumptions? }`.",
    "resample(every, opts?): `{ on?, by?, tz?, label?: \"left\" | \"right\", fill?: \"none\" | \"locf\" | \"zero\" | \"linear\" | { policy, stalenessCap? } }` (`on` defaults to `eventTime`; bucket column keeps `on`'s name).",
    "asofJoin(right, opts?): `{ on?, time?: col | [leftCol, rightCol], tieBreak?: \"unique\" | K | K[], how?: \"left\" | \"inner\", direction?: \"backward\" | \"forward\", allowExact?: boolean, tolerance?, validateMatch?, recordedAt?, suffix?, select? }` (`time` defaults from `eventTime`; `tieBreak` defaults from right's `tieBreakSeq`/`uniqueOrder`/`uniqueKeys`).",
    "roll(opts): row-count `{ rows | preceding/following, by?, orderBy?, minPeriods?, support? }`, time-range `{ window | preceding/following, on?, by?, closed?, minPeriods?, support? }`, or a `window(...)` spec (`by`/`orderBy` inherit `entityKeys`/`eventTime` roles).",
    "cum(opts?): `{ by?, orderBy?, support? }` or a `window(...)` spec (`by`/`orderBy` inherit `entityKeys`/`eventTime` roles when omitted).",
    "dictGet(dictionary, attribute, key, opts?): `dictionary` is `\"db.name\"` (or `\"name\"`); `key` is a row/aggregate expression or `[k1, k2, ...]` tuple; `opts` is `{ orNull: true } | { default }` (`UInt32` widens cleanly to `UInt64` keys).",
    "",
    "## Roles",
    "How each verb and operation below propagates input roles (L12).",
    ...grouped([...verbs.verbs, ...verbs.propagation].map((row) => [row.name, `clocks: ${row.clocks} Measures: ${row.measures}`])),
    "",
    "## Expressions",
    `Types: ${types.types.join(" ")}.`,
    "On a row expression:",
    ...operators(types.operators.row),
    "On a reduction:",
    ...operators(types.operators.agg),
    "",
    "## Operators & Reductions",
    "Method signatures on row expressions and reductions (built-in accessors follow under Built-ins):",
    ...Object.entries(signatures.operators).map(([name, sig]) => {
      const summary = docOperators[name]?.summary;
      return summary ? `${sig} — ${sentence(summary)}` : sig;
    }),
    "",
    "## Built-ins",
    "name(arguments) on receivers: result — explanation (call via accessor property on row expressions, e.g. `r.s.str.lower().str.contains(\"x\")`, `r.ts.dt.hour({ tz: \"UTC\" })`). Plans reference each built-in by this name in a builtin node (§5.1).",
    ...builtins(),
    "",
    "## Laws",
    ...rules.laws.map((law) => `${law.id}. For all ${law.forAll}: ${sentence(law.holds)}`),
    "",
    "## Rules",
    ...rules.rules.map((rule) => `${rule.id}. ${rule.rule}`),
    "",
    "## Codes",
    "code. Trigger condition. Fix: recommended action. E- stops compilation or execution; A- is a non-fatal advisory.",
    ...codes.map(([code, entry]) => `${code}. ${sentence(entry.when)} Fix: ${entry.fix}`),
  ];

  const docPacks = getPackDocs();
  const packGroups = PACK_NAMESPACES.map((ns) => {
    const members = Object.keys(docPacks)
      .filter((k) => k.startsWith(`${ns}.`))
      .map((k) => k.slice(ns.length + 1));
    return members.length ? `@chdf/chdf/packs/${ns} (${members.length}): ${members.join(", ")}` : "";
  }).filter(Boolean);
  if (packGroups.length) {
    lines.push(
      "",
      "## Optional Domain Packs",
      "Optional subpath packs (0 B core overhead; dual-mode `pack.fn(frame, opts)` or `frame.pipe(pack.fn(opts))`; look up any function with `help(\"qf.bsGreeks\")`, `help(\"qf.*\")`, or `searchDocs(\"...\")`)",
      ...packGroups,
    );
  } else {
    lines.push(
      "",
      "## Optional Domain Packs",
      `Optional subpath packs (0 B core overhead): @chdf/chdf/packs/{${PACK_NAMESPACES.join(",")}}. Import \`@chdf/chdf/guide/packs\` or run \`chdf guide\` to load full pack docs into \`help()\` and \`searchDocs()\`.`,
    );
  }

  if (customEntries.length) {
    lines.push(
      "",
      "## Custom Functions",
      ...customEntries.map((c) => `${c.name}: ${c.summary}${c.signature !== c.name ? ` Call: ${c.signature}` : ""}`),
    );
  }

  lines.push(
    "",
    "## Subpaths & CLI",
    "Core & runtime: @chdf/chdf, @chdf/chdf/sealed, @chdf/chdf/arrow, @chdf/chdf/seal, @chdf/chdf/guide, @chdf/chdf/guide/packs.",
    "Optional packs (7): @chdf/chdf/packs/{qf,macro,futures,otel,analytics,genai,ops}.",
    "Integrations & edge: @chdf/chdf/mcp, @chdf/chdf/ddl, @chdf/chdf/react, @chdf/chdf/mosaic, @chdf/chdf/parquet, @chdf/chdf/lake, @chdf/chdf/geo, @chdf/chdf/ossie, @chdf/chdf/contracts, @chdf/chdf/audience, @chdf/chdf/receipt, @chdf/chdf/chdb, @chdf/chdf/sources, @chdf/chdf/io, @chdf/chdf/ts-plugin.",
    "CLI (`npx @chdf/chdf <cmd>`): init, eval, pull --module catalog.ts, query, repl, dev, explore, studio, audience, incremental, verify-receipt, mcp, migrate, seed, seal, check, diff, info, describe, head, run, explain, top, audit, doctor, guide.",
    "",
    "## Interactive Console",
    "Tip: Open your browser's DevTools Console on the live Playground (https://devinrb.github.io/chdf/play/) to run chdf directly — `db`, `conn`, `help(\"wavg\")`, `searchDocs(\"rolling\")`, `createModel`, `toLocal(chdf.lastTable)`, `fromCsv`/`toCsv`, `formatSql`, `encodeCursor`/`decodeCursor`, `fromDdl`, `fromStandardSchema`, `defineTable`, `planMigration`, `createMcpServer`, `toLlmTools`, `createReceipt`, `verifyReceiptChain`, `planIncrementalization`, `emitFelderaSql`, and every DSL helper are pre-wired on `window` and `window.chdf`.",
    "Frames are lazy (L1), so end a chain with an awaited terminal to evaluate live against ClickHouse:",
    "  Print an aligned table:   await db.default.uk_price_paid.filter(r => r.type.eq(\"detached\")).select(\"date\", \"town\", \"price\").show(5)",
    "  Get plain JS row objects: const tbl = await db.default.uk_price_paid.limit(5).collect(); console.table([...tbl.rows()])",
    "  Return a single scalar:   await db.default.uk_price_paid.agg(() => ({ n: count() })).scalar()",
    "  Print locally (0 net):    toLocal(chdf.lastTable).show(5)",
    "  Slice/export locally:     toCsv(toLocal(chdf.lastTable).limit(10).collect())",
    "",
  );
  return lines.join("\n");
}

/** Returns the complete DSL reference for this version, matching `chdf guide`, rendered from spec/data/ on each call (spec §14). */
export const guide: typeof C.guide = render;

/** Structured, frozen catalog of plain-English explanations for every chdf function, optionally merged with custom `extra` docs. */
export const functionDocs: typeof C.functionDocs = (extra) => buildCatalog(extra);

/** Look up plain-English explanation(s) by bare or qualified name (e.g. `"wavg"`, `"Frame.filter"`, `"dt.floor"`, `"ts.rollingStats"`, `"qf.bsGreeks"`, `"qf.*"`). */
export const lookupDoc: typeof C.lookupDoc = (name, extra) => {
  const candidates = candidateNames(name);
  if (!candidates.length) return Object.freeze([]);
  const catalog = buildCatalog(extra);
  for (const candidate of candidates) {
    const exact = catalog.filter((entry) => entry.name === candidate);
    if (exact.length) return Object.freeze(exact);
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const ci = catalog.filter((entry) => entry.name.toLowerCase() === lower);
    if (ci.length) return Object.freeze(ci);
  }

  const cleaned = candidates[0]!;
  // Pack/helper wildcard lookup such as `qf.*`, `macro.*`, `futures.*`, `otel.*`, `ts.*`, `exact.*` (or bare `ts` / `exact`)
  if (cleaned.endsWith(".*") || (HELPER_NAMESPACES as readonly string[]).includes(cleaned.toLowerCase())) {
    const prefix = cleaned.endsWith(".*") ? cleaned.slice(0, -1).toLowerCase() : `${cleaned.toLowerCase()}.`;
    const matched = catalog.filter((entry) => entry.name.toLowerCase().startsWith(prefix));
    if (matched.length) return Object.freeze(matched);
  }
  // Bare pack/helper function name fallback such as `bsGreeks` -> `qf.bsGreeks`, `crackSpread` -> `futures.crackSpread`
  if (!cleaned.includes(".")) {
    const prefixed = [...PACK_NAMESPACES, ...HELPER_NAMESPACES].map((ns) => `${ns}.${cleaned}`);
    const lowerPrefixed = new Set(prefixed.map((c) => c.toLowerCase()));
    const packExact = catalog.filter((entry) => prefixed.includes(entry.name));
    if (packExact.length) return Object.freeze(packExact);
    const packCi = catalog.filter((entry) => lowerPrefixed.has(entry.name.toLowerCase()));
    if (packCi.length) return Object.freeze(packCi);
  }
  return Object.freeze([]);
};

const SEARCH_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  additivity: ["additive", "nonadditive"],
  "non-additive": ["nonadditive"],
  nonadditive: ["non-additive"],
  uniqueness: ["unique"],
  causality: ["causal"],
  nullability: ["nullable", "notnull"],
  aggregation: ["agg", "aggregate"],
  aggregations: ["agg", "aggregate"],
};

function unloadedPackNamespace(raw: string): (typeof PACK_NAMESPACES)[number] | undefined {
  if (Object.keys(getPackDocs()).length > 0) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const subpathMatch = /packs\/(qf|macro|futures|otel|analytics|genai|ops)\b/i.exec(trimmed);
  if (subpathMatch) return subpathMatch[1]!.toLowerCase() as (typeof PACK_NAMESPACES)[number];
  for (const part of trimmed.split(/\s+/)) {
    const cleaned = part.replace(/^\./, "").replace(/\(\)$/, "").replace(/\.\*$/, "");
    const head = cleaned.split(".")[0]?.toLowerCase() ?? "";
    const matched = PACK_NAMESPACES.find((ns) => ns === head);
    if (matched) return matched;
  }
  return undefined;
}

function unloadedPackHintMessage(ns: (typeof PACK_NAMESPACES)[number]): string {
  return `Optional pack docs for "${ns}.*" are not loaded. Import "@chdf/chdf/guide/packs" to register pack documentation into help() and searchDocs().`;
}

/** Case-insensitive search across function names, categories, summaries, and signatures. */
export const searchDocs: typeof C.searchDocs = (query, extra) => {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const catalog = buildCatalog(extra);
  if (!tokens.length) return catalog;
  const matches = catalog.filter((entry) => {
    const hay = `${entry.name} ${entry.category} ${entry.summary} ${entry.signature} ${entry.example ?? ""}`.toLowerCase();
    return tokens.every((tok) => {
      if (hay.includes(tok)) return true;
      const alts = SEARCH_SYNONYMS[tok];
      return alts ? alts.some((alt) => hay.includes(alt)) : false;
    });
  });
  if (matches.length) return Object.freeze(matches);
  const matchedNs = unloadedPackNamespace(query);
  if (matchedNs) {
    return Object.freeze([
      Object.freeze({
        name: `${matchedNs}.*`,
        category: "pack" as const,
        summary: unloadedPackHintMessage(matchedNs),
        signature: 'import "@chdf/chdf/guide/packs"',
        example: `import "@chdf/chdf/guide/packs"; import { ${matchedNs} } from "@chdf/chdf/packs/${matchedNs}";`,
      }),
    ]);
  }
  return Object.freeze([]);
};

/** Formatted plain-English explanation for a named function (or the full guide when called without arguments). */
export const help: typeof C.help = (name, extra) => {
  if (!name || !name.trim()) return render(extra ? { extra } : undefined);
  const hits = lookupDoc(name, extra);
  if (hits.length) {
    return hits
      .map((h) => {
        const block = [`${h.name} (${h.category})`, `  ${h.summary}`, `  Signature: ${h.signature}`];
        if (h.example) block.push(`  Example:   ${h.example}`);
        return block.join("\n");
      })
      .join("\n\n");
  }
  const matchedNs = unloadedPackNamespace(name);
  if (matchedNs) return unloadedPackHintMessage(matchedNs);
  const near = searchDocs(name, extra).slice(0, 5);
  if (near.length) {
    return [
      `No exact match for "${name}". Did you mean:`,
      ...near.map((h) => `  - ${h.name} (${h.category}): ${h.summary}`),
    ].join("\n");
  }
  return `No chdf function found for "${name}". Call help() with no arguments for the full guide.`;
};
