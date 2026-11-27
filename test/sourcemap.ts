// What `CompiledQuery.map` promises (spec §10, "Source map"; decision 0039), as one check that the pinned
// chains of test/sql.test.ts and the generated plans of test/reference.test.ts both run:
//
//   - every character of `sql` lies inside at least one entry;
//   - two entries are nested or disjoint;
//   - every path resolves, from the root of the plan `toIR()` gives, to a plan node or to an expression node inside one,
//     and `verb` is the position on the chain of the plan node the path belongs to, the scan being 0;
//   - the innermost entry at a piece of text names what asked for it: a slot its literal or parameter, the table its
//     scan, LIMIT its limit, ORDER BY and the direction of a key their sort, GROUP BY its aggregate, HAVING a filter,
//     WHERE a filter or an aggregate, DISTINCT its distinct, the words of a stage and the alias of an output a plan node,
//     and a qualified column a column node or a plan node;
//   - an expression is only ever inside the text of its own verb or a later one: a verb writes again only what an
//     earlier verb defined. `seen.rewritten` counts the expressions written again in a later verb's clause.

import type { SourceMapEntry } from "../spec/contracts.ts";

const PLAN_NODES = new Set(["scan", "filter", "project", "drop", "rename", "aggregate", "distinct", "sort", "limit", "join", "asofJoin", "union", "latestBy", "annotate", "expect"]);

type Obj = Record<string | number, unknown>;

interface Resolved {
  readonly node: Obj;
  /** The plan node the path belongs to. */
  readonly plan: Obj;
  /** Whether the path ends at that plan node and not at an expression inside it. */
  readonly isPlan: boolean;
  /** The position on the chain of that plan node, counted from the scan. */
  readonly verb: number;
}

/** The faults of a compiled query's map against its plan: none when it keeps every promise. */
export function mapFaults(compiled: { readonly sql: string; readonly map: readonly SourceMapEntry[] }, plan: { readonly root: unknown }, seen: { rewritten: number } = { rewritten: 0 }): string[] {
  const { sql, map } = compiled;
  const faults: string[] = [];
  const fault = (what: string): void => void (faults.length < 5 && faults.push(what));

  // The chain from the root, for the position of each plan node.
  let length = 0;
  for (let node = plan.root as Obj | undefined; node; node = node["source"] as Obj | undefined) length++;

  const resolved = new Map<SourceMapEntry, Resolved>();
  for (const entry of map) {
    const { path, range } = entry;
    if (!(range[0] >= 0 && range[1] <= sql.length && range[0] < range[1])) fault(`a range outside the SQL or empty: ${JSON.stringify(range)}`);
    if (path[0] !== "root") {
      fault(`a path that does not start at the root: ${JSON.stringify(path)}`);
      continue;
    }
    let at: unknown = plan.root;
    let owner = at as Obj;
    let sources = 0;
    let inPlan = true;
    for (const key of path.slice(1)) {
      if (inPlan && key === "source") sources++;
      else inPlan = false;
      at = at !== null && typeof at === "object" ? (at as Obj)[key] : undefined;
      if (inPlan) owner = at as Obj;
    }
    const node = at as Obj | undefined;
    if (!node || typeof node !== "object" || typeof node["kind"] !== "string") {
      fault(`a path that resolves to no node: ${JSON.stringify(path)}`);
      continue;
    }
    if (!PLAN_NODES.has(owner["kind"] as string)) fault(`a path whose plan part is not a plan node: ${JSON.stringify(path)}`);
    const isPlan = inPlan;
    if (isPlan !== PLAN_NODES.has(node["kind"] as string)) fault(`a path that ends at a ${String(node["kind"])} where ${isPlan ? "a plan node" : "an expression"} belongs: ${JSON.stringify(path)}`);
    const verb = length - 1 - sources;
    if (entry.verb !== verb) fault(`verb ${entry.verb} for a path whose plan node is at position ${verb}: ${JSON.stringify(path)}`);
    resolved.set(entry, { node, plan: owner, isPlan, verb });
  }

  // Coverage, and nesting: a sweep in order of start, longest first, with the entries open at each point on a stack.
  const order = [...map].sort((a, b) => a.range[0] - b.range[0] || b.range[1] - a.range[1]);
  const innermost: (SourceMapEntry | undefined)[] = new Array(sql.length);
  /** The nearest entry around each entry that names a plan node and not an expression. */
  const clause = new Map<SourceMapEntry, SourceMapEntry | undefined>();
  const open: SourceMapEntry[] = [];
  for (const entry of order) {
    const [start, end] = entry.range;
    while (open.length && open.at(-1)!.range[1] <= start) open.pop();
    const around = open.at(-1);
    if (around && end > around.range[1]) fault(`two entries overlap: ${JSON.stringify(around.range)} and ${JSON.stringify(entry.range)}`);
    clause.set(entry, [...open].reverse().find((e) => resolved.get(e)?.isPlan));
    open.push(entry);
    // Swept in this order, an entry that starts inside another is inside it: it is the inner one wherever it lies.
    for (let i = start; i < end; i++) innermost[i] = entry;
  }
  const bare = innermost.findIndex((entry) => entry === undefined);
  if (bare >= 0 || innermost.length < sql.length) fault(`the character at ${bare} is in no entry: ${JSON.stringify(sql.slice(bare, bare + 30))}`);

  // An expression is inside the text of its own verb or a later one. Where it is inside a later one's, it was written again there.
  for (const entry of map) {
    const r = resolved.get(entry);
    const c = clause.get(entry);
    if (r && !r.isPlan && c && resolved.get(c) && resolved.get(c)!.verb > r.verb && resolved.get(c)!.node["kind"] !== "project" && resolved.get(c)!.node["kind"] !== "rename") seen.rewritten++;
    if (r && !r.isPlan && c && resolved.get(c) && resolved.get(c)!.verb < r.verb) fault(`an expression of verb ${r.verb} inside the text of verb ${resolved.get(c)!.verb}: ${JSON.stringify(entry.path)}`);
  }

  // The innermost entry at a piece of text names what asked for it.
  const kindAt = (offset: number): Resolved | undefined => {
    const entry = innermost[offset];
    return entry && resolved.get(entry);
  };
  const planKind = (...kinds: string[]) => (r: Resolved) => r.isPlan && kinds.includes(r.node["kind"] as string);
  // Quoted names and slots are skipped by the patterns below only where they could hold the words looked for.
  const text = sql.replace(/`(?:[^`\\]|\\.)*`/g, (q) => "`" + "_".repeat(q.length - 2) + "`").replace(/\{[A-Za-z_][A-Za-z0-9_]*:(?:[^}']|'(?:[^'\\]|\\.)*')*\}/g, (s) => s.replace(/[^{}]/g, (ch, i) => (i < s.indexOf(":") ? ch : "_")));
  const scan = (re: RegExp, test: (r: Resolved) => boolean, what: string, skip = 0): void => {
    for (const m of text.matchAll(new RegExp(re.source, "g"))) {
      const r = kindAt(m.index + skip);
      if (!r || !test(r)) fault(`${what} at ${m.index} maps to ${r ? `${String(r.node["kind"])} (verb ${r.verb})` : "nothing"}: ${JSON.stringify(sql.slice(m.index, m.index + 40))}`);
    }
  };
  scan(/\{_chdf_p\d+:/, (r) => !r.isPlan && (r.node["kind"] === "lit" || (r.node["kind"] === "agg" && r.node["kernel"] === "quantile")), "a literal's slot");
  scan(/\{_chdf_set_[A-Za-z0-9_]+:/, (r) => !r.isPlan, "a presence flag");
  scan(/\{(?!_chdf_)[A-Za-z_][A-Za-z0-9_]*:/, (r) => !r.isPlan && r.node["kind"] === "param", "a parameter's slot");
  scan(/\bSELECT\b/, (r) => r.isPlan, "SELECT");
  scan(/\bFROM\b/, (r) => r.isPlan, "FROM");
  scan(/\bDISTINCT\b/, planKind("distinct"), "DISTINCT");
  scan(/\bWHERE\b/, planKind("filter", "aggregate"), "WHERE");
  scan(/\bGROUP BY\b/, planKind("aggregate"), "GROUP BY");
  scan(/\bHAVING\b/, planKind("filter"), "HAVING");
  scan(/\bORDER BY\b/, planKind("sort"), "ORDER BY");
  scan(/ (?:ASC|DESC) NULLS (?:FIRST|LAST)\b/, planKind("sort"), "the direction of a sort key", 1);
  scan(/\bLIMIT\b/, planKind("limit"), "LIMIT");
  scan(/FROM `_*`\.`_*`/, planKind("scan"), "the table", 5);
  scan(/ AS `_*`/, (r) => r.isPlan, "an output's alias", 4);
  scan(/_chdf_\d+\.`/, (r) => r.isPlan || r.node["kind"] === "col", "a qualified column");
  return faults;
}
