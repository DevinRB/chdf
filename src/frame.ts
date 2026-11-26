// Frames: immutable plans with a schema. A frame is not thenable (L1), its
// column namespace is a frozen null-prototype object of own data properties
// (L2), and nothing here touches the network, the clock or storage (L10).

import { ChdfError, fail, nearest, notYet } from "./errors.ts";
import { Ex, count, type Node } from "./expr.ts";
import { IR_VERSION, type Named, type Plan, type PlanNode, type SortKey } from "./plan.ts";
import { compile, userName, type Col, type Compiled } from "./sql.ts";
import type { RType, TypeSpecImpl } from "./types.ts";

type Namespace = Readonly<Record<string, Ex>>;
type Builder<T> = (row: Namespace) => T;

function namespace(cols: readonly Col[], reuse?: Namespace): Namespace {
  const c = Object.create(null) as Record<string, Ex>;
  // Counted, not `for … of`: the iterator costs one 40-byte object a column on V8 (experiments/E1).
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    // The namespace is the set of names, so it is also where a name that occurs twice is seen.
    if (col.name in c) fail("E-DUPCOL", `The result names ${JSON.stringify(col.name)} twice.`);
    const before = reuse?.[col.name];
    // A column a verb did not change keeps its expression: a reference carries no lineage (spec §5.1).
    c[col.name] = before && before.rt === col.rt && before.node.kind === "col" ? before : new Ex(Object.freeze({ kind: "col", name: col.name }), "row", col.rt);
  }
  return Object.freeze(c);
}

function row(value: unknown, what: string): Ex {
  if (!(value instanceof Ex)) return fail("E-TYPE", `${what} must be an expression.`);
  if (value.grain !== "row") fail("E-COMBO", `${what} is a reduction; in a row expression a reduction needs a scope.`);
  return value;
}

function unique(names: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) fail("E-DUPCOL", `${what} names ${JSON.stringify(name)} twice.`);
    seen.add(name);
  }
}

export class Fr {
  readonly node: PlanNode;
  readonly cols: readonly Col[];
  readonly c: Namespace;
  readonly #sources: ReadonlyMap<string, readonly Col[]>;
  readonly #bindings: ReadonlyMap<string, unknown>;

  constructor(node: PlanNode, cols: readonly Col[], sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, c?: Namespace) {
    this.node = node;
    this.cols = cols;
    this.c = c ?? namespace(cols);
    this.#sources = sources;
    this.#bindings = bindings;
    Object.freeze(this);
  }

  #same(node: PlanNode): Fr {
    return new Fr(node, this.cols, this.#sources, this.#bindings, this.c);
  }

  #next(node: PlanNode, cols: readonly Col[]): Fr {
    return new Fr(node, Object.freeze(cols), this.#sources, this.#bindings, namespace(cols, this.c));
  }

  #has(name: unknown): Col {
    const col = typeof name === "string" ? this.cols.find((c) => c.name === name) : undefined;
    if (!col) {
      const near = typeof name === "string" ? nearest(name, this.cols.map((c) => c.name)) : undefined;
      return fail("E-NAME", `There is no column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    return col;
  }

  #record(build: unknown, what: string): [string, Ex][] {
    if (typeof build !== "function") return fail("E-TYPE", `${what} takes a function of the row.`);
    const made = (build as Builder<unknown>)(this.c);
    if (made === null || typeof made !== "object") return fail("E-TYPE", `${what} must return a record of expressions.`);
    return Object.entries(made).map(([name, value]) => [userName(name, what), value as Ex]);
  }

  /** For names that are not identifiers. */
  col(name: string): Ex {
    return this.c[this.#has(name).name]!;
  }

  // ---- verbs -----------------------------------------------------------------
  filter(...predicates: unknown[]): Fr {
    const nodes: Node[] = [];
    for (const predicate of predicates) {
      const made = typeof predicate === "function" ? (predicate as Builder<unknown>)(this.c) : predicate;
      for (const one of Array.isArray(made) ? made : [made]) {
        const ex = row(one, "A predicate");
        if (ex.rt.kind !== "bool" && ex.rt.kind !== "any") fail("E-TYPE", `A predicate is a boolean, not ${ex.rt.text || ex.rt.kind}.`);
        nodes.push(ex.node);
      }
    }
    return nodes.length ? this.#same(Object.freeze({ kind: "filter", source: this.node, predicates: Object.freeze(nodes) })) : this;
  }

  select(...args: unknown[]): Fr {
    if (typeof args[0] === "function") {
      const made = this.#record(args[0], "select");
      const exprs: Named[] = made.map(([name, ex]) => [name, row(ex, `The column ${name}`).node]);
      return this.#next(Object.freeze({ kind: "project", source: this.node, mode: "select", exprs: Object.freeze(exprs) }), made.map(([name, ex]) => ({ name, rt: ex.rt })));
    }
    if (args.length === 0) fail("E-TYPE", "select needs at least one name.");
    const cols = args.map((name) => this.#has(name));
    const exprs: Named[] = cols.map((c) => [c.name, this.c[c.name]!.node]);
    return this.#next(Object.freeze({ kind: "project", source: this.node, mode: "select", exprs: Object.freeze(exprs) }), cols);
  }

  drop(...names: string[]): Fr {
    const gone = new Set(names.map((name) => this.#has(name).name));
    if (gone.size === 0) return this;
    return this.#next(Object.freeze({ kind: "drop", source: this.node, names: Object.freeze([...gone]) }), this.cols.filter((c) => !gone.has(c.name)));
  }

  rename(names: Record<string, string>): Fr {
    const pairs = Object.entries(names).map(([from, to]) => [this.#has(from).name, userName(to, "rename")] as const);
    if (pairs.length === 0) return this;
    const map = new Map(pairs);
    return this.#next(Object.freeze({ kind: "rename", source: this.node, pairs: Object.freeze(pairs) }), this.cols.map((c) => (map.has(c.name) ? { name: map.get(c.name)!, rt: c.rt } : c)));
  }

  assign(build: unknown): Fr {
    const made = this.#record(build, "assign");
    if (made.length === 0) return this;
    const exprs: Named[] = made.map(([name, ex]) => [name, row(ex, `The column ${name}`).node]);
    const replaced = new Map(made.map(([name, ex]) => [name, ex.rt]));
    const cols = [
      ...this.cols.map((c) => (replaced.has(c.name) ? { name: c.name, rt: replaced.get(c.name)! } : c)),
      ...made.filter(([name]) => !(name in this.c)).map(([name, ex]) => ({ name, rt: ex.rt })),
    ];
    return this.#next(Object.freeze({ kind: "project", source: this.node, mode: "assign", exprs: Object.freeze(exprs) }), cols);
  }

  sortBy(...keys: unknown[]): Fr {
    if (keys.length === 0) return this;
    const made: SortKey[] = keys.map((key) => {
      const spec = key !== null && typeof key === "object" && !(key instanceof Ex) ? (key as { by: unknown; dir?: string; nulls?: string }) : { by: key };
      const ex = typeof spec.by === "string" ? this.c[this.#has(spec.by).name]! : row(spec.by, "A sort key");
      if (spec.dir !== undefined && spec.dir !== "asc" && spec.dir !== "desc") fail("E-TYPE", 'A sort direction is "asc" or "desc".');
      if (spec.nulls !== undefined && spec.nulls !== "first" && spec.nulls !== "last") fail("E-TYPE", 'NULL placement is "first" or "last".');
      // NULL placement is always explicit, last by default in both directions (S2).
      return Object.freeze({ expr: ex.node, dir: (spec.dir ?? "asc") as "asc" | "desc", nulls: (spec.nulls ?? "last") as "first" | "last" });
    });
    return this.#same(Object.freeze({ kind: "sort", source: this.node, keys: Object.freeze(made) }));
  }

  limit(n: number, options: { offset?: number } = {}): Fr {
    const offset = options.offset ?? 0;
    for (const [value, what] of [[n, "limit"], [offset, "offset"]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) fail("E-TYPE", `A ${what} is a non-negative integer, not ${String(value)}.`);
    }
    return this.#same(Object.freeze({ kind: "limit", source: this.node, n, offset }));
  }

  distinct(): Fr {
    return this.#same(Object.freeze({ kind: "distinct", source: this.node }));
  }

  groupBy(keys: string | readonly string[], options: { dropNull?: boolean } = {}): { agg(build: unknown): Fr } {
    const names = typeof keys === "string" ? [keys] : [...keys];
    unique(names, "groupBy");
    const cols = names.map((name) => this.#has(name));
    return { agg: (build: unknown) => this.#aggregate(cols, build, options.dropNull === true) };
  }

  /** The whole frame as one group (S4). */
  agg(build: unknown): Fr {
    return this.#aggregate([], build, false);
  }

  #aggregate(keys: readonly Col[], build: unknown, dropNullKeys: boolean): Fr {
    const made = this.#record(build, "agg");
    if (made.length === 0 && keys.length === 0) fail("E-TYPE", "agg needs at least one measure.");
    for (const [name, ex] of made) {
      if (!(ex instanceof Ex) || ex.grain !== "agg") fail("E-COMBO", `The measure ${name} is not a reduction.`);
    }
    const node: PlanNode = Object.freeze({
      kind: "aggregate",
      source: this.node,
      keys: Object.freeze(keys.map((k): Named => [k.name, this.c[k.name]!.node])),
      bucket: null,
      measures: Object.freeze(made.map(([name, ex]): Named => [name, ex.node])),
      dropNullKeys,
    });
    return this.#next(node, [...keys, ...made.map(([name, ex]) => ({ name, rt: ex.rt }))]);
  }

  /** One row per value with its row count, most frequent first (spec §4.4). */
  valueCounts(column: string, options: { order?: "count" | "value"; dropNull?: boolean; search?: unknown } = {}): Fr {
    if (options.search !== undefined) notYet("valueCounts({ search })");
    const key = this.#has(column);
    const counted = this.select(() => ({ value: this.c[key.name]! })).#aggregateValue(options.dropNull === true);
    return options.order === "value"
      ? counted.sortBy("value")
      : counted.sortBy({ by: "count", dir: "desc" }, "value");
  }

  #aggregateValue(dropNull: boolean): Fr {
    return this.groupBy("value", { dropNull }).agg(() => ({ count: count() }));
  }

  /** One row per distinct value, ordered by value, with no counts (spec §4.4, §12.2). */
  distinctValues(column: string, options: { dropNull?: boolean; search?: unknown } = {}): Fr {
    if (options.search !== undefined) notYet("distinctValues({ search })");
    const key = this.c[this.#has(column).name]!;
    const kept = options.dropNull ? this.filter(key.notNull()) : this;
    return kept.select(() => ({ value: key })).distinct().sortBy("value");
  }

  pipe<Out>(fn: (frame: Fr) => Out): Out {
    return fn(this);
  }

  /** Static only: erased, so it cannot change a query (spec §5.6). */
  untyped(): Fr { return this; }
  typed(): Fr { return this; }

  // ---- execution options: beside the plan ------------------------------------
  bind(values: Record<string, unknown>): Fr {
    const next = new Map(this.#bindings);
    for (const [name, value] of Object.entries(values)) next.set(name, value);
    return new Fr(this.node, this.cols, this.#sources, next, this.c);
  }

  // ---- inspection, no network ------------------------------------------------
  /** Pure: the same plan, schema and bindings always give the same bytes (L10, L15). */
  sql(): Compiled {
    return compile(this.node, this.#sources, this.#bindings);
  }

  toIR(): Plan {
    return Object.freeze({ irVersion: IR_VERSION, root: this.node });
  }
}

/** An offline frame (L10). */
export function tableRef(database: string, table: string, columns?: Record<string, TypeSpecImpl>): Fr {
  userName(database, "A database");
  userName(table, "A table");
  if (columns === undefined) return notYet("tableRef without a column spec (dynamic frames)");
  const cols: Col[] = Object.entries(columns).map(([name, spec]) => {
    if (!spec || typeof spec !== "object" || !("rt" in spec)) fail("E-TYPE", `The column ${JSON.stringify(name)} needs a type from t.`);
    return Object.freeze({ name: userName(name, "A column"), rt: spec.rt as RType });
  });
  if (cols.length === 0) fail("E-TYPE", "A table needs at least one column.");
  const node: PlanNode = Object.freeze({ kind: "scan", database, table, final: false });
  return new Fr(node, Object.freeze(cols), new Map([[`${database}.${table}`, cols]]), new Map());
}

// A terminal on a frame with no connection is E-OFFLINE (spec §4.1). There is no transport yet.
for (const name of ["collect", "head", "show", "scalar", "stream", "toArrow", "schema", "estimate", "explain", "values", "describe"]) {
  Object.defineProperty(Fr.prototype, name, {
    value: () => {
      throw new ChdfError("E-OFFLINE", `${name}() needs a connection, and this frame has none.`, { suggestion: "Use sql() to compile it, and run the result with any ClickHouse client." });
    },
  });
}
// What the contracts specify and this build does not have yet.
for (const name of ["nanToNull", "last", "resample", "join", "asofJoin", "union", "latestBy", "cached", "expect", "withRoles", "advise", "checkCausal", "roles", "ledger", "info"]) {
  Object.defineProperty(Fr.prototype, name, { value: () => notYet(`${name}()`) });
}
Object.freeze(Fr.prototype);
