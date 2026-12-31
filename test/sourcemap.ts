// What `CompiledQuery.map` promises (spec §10, "Source map"; decision 0039), as one check that the pinned
// chains of test/sql.test.ts and the generated plans of test/reference.test.ts both run:
//
//   - every character of `sql` lies inside at least one entry;
//   - two entries are nested or disjoint;
//   - every path resolves, from the root of the plan `toIR()` gives, to a plan node or to an expression node inside one,
//     and `verb` is the position on the chain of the plan node the path belongs to, the scan being 0: a join is on the chain of
//     its left side, and its right side is a chain of its own (decision 0050);
//   - the innermost entry at a piece of text names what asked for it: a slot its literal or parameter, the table its
//     scan, LIMIT its limit, ORDER BY and the direction of a key their sort (or, in the clause of a window, the window's
//     expressions), GROUP BY its aggregate, HAVING a filter or a join,
//     WHERE a filter, an aggregate or a join, DISTINCT its distinct or a semi or anti join, the words of a join its join,
//     the words of a stage and the alias of an output a plan node,
//     and a qualified column a column node or a plan node;
//   - an expression is only ever inside the text of its own verb or a later one: a verb writes again only what an
//     earlier verb defined. `seen.rewritten` counts the expressions written again: a path at two places or more, one in a later verb's text.

import type { SourceMapEntry } from "../spec/contracts.ts";

const PLAN_NODES = new Set(["scan", "filter", "project", "drop", "rename", "aggregate", "distinct", "sort", "limit", "limitBy", "join", "asofJoin", "union", "latestBy", "explode", "annotate", "expect"]);

type Obj = Record<string | number, unknown>;

interface Resolved {
  readonly node: Obj;
  /** The plan node the path belongs to. */
  readonly plan: Obj;
  /** Whether the path ends at that plan node and not at an expression inside it. */
  readonly isPlan: boolean;
  /** The position on the chain of that plan node, counted from the scan. */
  readonly verb: number;
  /** Which chain: the path to the right side of the join that begins it, or the root's. Positions compare on one chain only. */
  readonly chain: string;
}

/** The faults of a compiled query's map against its plan: none when it keeps every promise. */
export function mapFaults(compiled: { readonly sql: string; readonly map: readonly SourceMapEntry[] }, plan: { readonly root: unknown }, seen: { rewritten: number } = { rewritten: 0 }): string[] {
  const { sql, map } = compiled;
  const faults: string[] = [];
  const fault = (what: string): void => void (faults.length < 5 && faults.push(what));

  /** The length of the chain from `root`: down its sources, down the left side of a join, and down the first input of a union. */
  const lengthOf = (root: unknown): number => {
    let length = 0;
    for (
      let node = root as Obj | undefined;
      node && typeof node === "object";
      node = (node["source"] ?? (node["kind"] === "join" || node["kind"] === "asofJoin" ? node["left"] : node["kind"] === "union" ? (node["inputs"] as Obj[])[0] : undefined)) as Obj | undefined
    ) length++;
    return length;
  };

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
    // The chain the path is on, and how far down it the path goes: the right side of a join or inputs[k>0] of a union begins a chain of its own.
    let chain: unknown = plan.root;
    let chainKey = "root";
    let sources = 0;
    let inPlan = true;
    let inUnionInputs = false;
    for (const [i, key] of path.slice(1).entries()) {
      const joining = inPlan && (owner["kind"] === "join" || owner["kind"] === "asofJoin");
      if (inUnionInputs) {
        inUnionInputs = false;
        at = Array.isArray(at) && typeof key === "number" ? at[key] : undefined;
        if (key === 0) {
          sources++;
          owner = at as Obj;
        } else {
          chain = at;
          chainKey = JSON.stringify(path.slice(0, i + 2));
          sources = 0;
          owner = at as Obj;
        }
        continue;
      }
      if (inPlan && owner["kind"] === "union" && key === "inputs") {
        inUnionInputs = true;
        at = owner["inputs"];
        continue;
      }
      if (!inPlan && key === "plan" && at !== null && typeof at === "object" && ((at as Obj)["kind"] === "subquery" || (at as Obj)["kind"] === "inSubquery")) {
        at = (at as Obj)["plan"];
        chain = at;
        chainKey = JSON.stringify(path.slice(0, i + 2));
        sources = 0;
        inPlan = true;
        owner = at as Obj;
        continue;
      }
      if (inPlan && (key === "source" || (key === "left" && joining))) sources++;
      else if (inPlan && key === "right" && joining) {
        chain = owner["right"];
        chainKey = JSON.stringify(path.slice(0, i + 2));
        sources = 0;
      } else inPlan = false;
      at = at !== null && typeof at === "object" ? (at as Obj)[key] : undefined;
      if (inPlan) owner = at as Obj;
    }
    const length = lengthOf(chain);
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
    resolved.set(entry, { node, plan: owner, isPlan, verb, chain: chainKey });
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

  const occurrences = new Map<string, number>();
  for (const entry of map) occurrences.set(JSON.stringify(entry.path), (occurrences.get(JSON.stringify(entry.path)) ?? 0) + 1);
  // An expression is inside the text of its own verb or a later one. Where it is inside a later one's, it was written again there.
  // Positions compare on one chain: the text of a join holds its right side, every verb of which comes before it.
  for (const entry of map) {
    const r = resolved.get(entry);
    const c = clause.get(entry);
    const around = c && resolved.get(c);
    if (!r || r.isPlan || !around || around.chain !== r.chain) continue;
    if (around.verb > r.verb && (occurrences.get(JSON.stringify(entry.path)) ?? 0) > 1) seen.rewritten++;
    if (around.verb < r.verb) fault(`an expression of verb ${r.verb} inside the text of verb ${resolved.get(c)!.verb}: ${JSON.stringify(entry.path)}`);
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
  scan(/\{_chdf_p\d+:/, (r) => (!r.isPlan && (r.node["kind"] === "lit" || r.node["kind"] === "builtin" || (r.node["kind"] === "agg" && r.node["kernel"] === "quantile"))) || planKind("aggregate", "asofJoin")(r), "a literal's slot");
  scan(/\{_chdf_set_[A-Za-z0-9_]+:/, (r) => !r.isPlan, "a presence flag");
  scan(/\{(?!_chdf_)[A-Za-z_][A-Za-z0-9_]*:/, (r) => !r.isPlan && r.node["kind"] === "param", "a parameter's slot");
  scan(/\bSELECT\b/, (r) => r.isPlan, "SELECT");
  scan(/\bFROM\b/, (r) => r.isPlan, "FROM");
  scan(/\bDISTINCT\b/, planKind("distinct", "join"), "DISTINCT");
  scan(/\bWHERE\b/, planKind("filter", "aggregate", "join", "asofJoin"), "WHERE");
  scan(/\bALL (?:INNER|LEFT) JOIN\b/, planKind("join", "asofJoin"), "the words of a join");
  scan(/\bASOF (?:INNER|LEFT) JOIN\b/, planKind("asofJoin"), "the words of an as-of join");
  scan(/\bUNION ALL\b/, planKind("union", "asofJoin", "join"), "UNION ALL");
  scan(/ ON \(/, planKind("join", "asofJoin", "aggregate"), "the keys of a join");
  scan(/\bGROUP BY\b/, planKind("aggregate", "latestBy", "asofJoin"), "GROUP BY");
  scan(/\bHAVING\b/, planKind("filter", "join", "aggregate"), "HAVING");
  // Inside the clause of a window (` OVER (`), its order is the window's, written beside each reduction it holds (decision 0070), or a resample fill's (decision 0085), or an as-of join's (decision 0089).
  const inWindow = (offset: number): boolean => {
    for (let depth = 0, i = offset - 1; i >= 0; i--) {
      if (text[i] === ")") depth++;
      else if (text[i] === "(" && depth-- === 0) return text.endsWith(" OVER ", i);
    }
    return false;
  };
  const sortOrWindow = (offset: number) => (r: Resolved) =>
    planKind("sort")(r) ||
    (planKind("aggregate")(r) && /\bWITH FILL STEP 1\b/.test(text.slice(offset, offset + 200))) ||
    ((!r.isPlan || planKind("aggregate", "asofJoin")(r)) && inWindow(offset));
  for (const [re, what, skip] of [[/\bORDER BY\b/, "ORDER BY", 0], [/ (?:ASC|DESC) NULLS (?:FIRST|LAST)\b/, "the direction of a sort key", 1]] as const) {
    for (const m of text.matchAll(new RegExp(re.source, "g"))) {
      const r = kindAt(m.index + skip);
      if (!r || !sortOrWindow(m.index)(r)) fault(`${what} at ${m.index} maps to ${r ? `${String(r.node["kind"])} (verb ${r.verb})` : "nothing"}: ${JSON.stringify(sql.slice(m.index, m.index + 40))}`);
    }
  }
  for (const m of text.matchAll(/\bLIMIT\b/g)) {
    const r = kindAt(m.index);
    const isSubEmptyProbe = r?.isPlan === true && /FROM _chdf_is\d+ LIMIT 1\)/.test(text.slice(Math.max(0, m.index - 24), m.index + 10));
    if (!r || (!planKind("limit", "limitBy")(r) && !isSubEmptyProbe)) {
      fault(`LIMIT at ${m.index} maps to ${r ? `${String(r.node["kind"])} (verb ${r.verb})` : "nothing"}: ${JSON.stringify(sql.slice(m.index, m.index + 40))}`);
    }
  }
  scan(/FROM `_*`\.`_*`/, planKind("scan"), "the table", 5);
  scan(/ AS `_*`/, (r) => r.isPlan, "an output's alias", 4);
  scan(/_chdf_\d+\.`/, (r) => r.isPlan || r.node["kind"] === "col", "a qualified column");
  return faults;
}

/**
 * For each plan node of a chain, from the scan (0) up, its kind and the stage its text is in: the start in `sql` of the
 * innermost SELECT around its entries, as the map places them. Two verbs share a stage when the numbers are equal.
 */
export function stagesOf(compiled: { readonly sql: string; readonly map: readonly SourceMapEntry[] }, plan: { readonly root: unknown }): { kinds: string[]; stage: number[]; keyless: boolean[] } {
  const chain: Obj[] = [];
  for (let node = plan.root as Obj | undefined; node; node = node["source"] as Obj | undefined) chain.unshift(node);
  const selects = compiled.map.filter((e) => (compiled.sql.startsWith("SELECT ", e.range[0]) || compiled.sql.startsWith("WITH ", e.range[0])) && e.path.every((key, i) => (i === 0 ? key === "root" : key === "source")));
  const stage = chain.map((_, verb) => {
    const own = compiled.map.find((e) => e.verb === verb);
    if (!own) return -1;
    const around = selects.filter((s) => s.range[0] <= own.range[0] && own.range[1] <= s.range[1]);
    return around.reduce((a, b) => (b.range[0] >= a.range[0] ? b : a)).range[0];
  });
  return { kinds: chain.map((node) => node["kind"] as string), stage, keyless: chain.map((node) => node["kind"] === "aggregate" && (node["keys"] as unknown[]).length === 0) };
}

/** How many expression entries are written again: the same path at two places or more, one of them in the text of a later verb than its own. */
export function writtenAgain(compiled: { readonly sql: string; readonly map: readonly SourceMapEntry[] }, plan: { readonly root: unknown }): number {
  const seen = { rewritten: 0 };
  mapFaults(compiled, plan, seen);
  return seen.rewritten;
}
