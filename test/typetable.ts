// The type table, walked (spec §6.1): "for every operator and type pair in the
// lattice, the conformance suite compares the client's inferred type with the
// server's DESCRIBE."
//
// A cell is one result in spec/data/types.json: an operator and the type of
// each operand. Three things have to agree in it:
//
//   1. what the contracts say              spec/data/types.json, generated from them
//   2. what the library infers             the type of the expression, built through the public surface
//   3. what the server says                DESCRIBE of the SQL the compiler emitted for that expression
//
// A type key of the table stands for more than one server type (`float` is two,
// `decimal` is any precision and scale) and nullability is not in the table at
// all, so a cell is checked in every instance of it: each representative type,
// with each operand Nullable and not.
//
// Nothing here knows which engine it is talking to. test/types.test.ts hands it
// the embedded one on every commit; the nightly matrix (issue #3) hands it the
// reference servers.

import types from "../spec/data/types.json" with { type: "json" };
import { ChdfError, t, tableRef, wireParams } from "../src/index.ts";

/** What the walk needs of an engine. `dogfood/engine.ts` is one. */
export interface Describer {
  exec(statement: string): void;
  query(sql: string, params?: Record<string, unknown>): Record<string, string | null>[];
  version(): string;
}

// ---- KNOWN DISAGREEMENTS ----------------------------------------------------
//
// Where the server contradicts the contracts. The contracts outrank the code
// (AGENTS.md), so the library does not follow the server here and does not
// emit SQL that means something else: each instance below refuses by name
// (E-CAPABILITY) until the owner decides which side moves.
//
// The list is closed in both directions. An instance listed here must still be
// refused, and the server must still give exactly `server` for `sql`; an
// instance that is not listed must agree. So the walk fails when the server
// starts agreeing, when the library starts guessing, and when a new
// disagreement appears.

export interface Known {
  readonly id: string;
  readonly ops: readonly string[];
  /** Which instances of those operators it covers. */
  readonly where: string;
  readonly match: (a: Operand, b: Operand | undefined) => boolean;
  /** What the contracts give the cell. */
  readonly contracts: string;
  /** What the server gives: a type, before `Nullable`, or `error <code>`. */
  readonly server: string;
  /** The plain SQL that was described, with the operands as `a` and `b`. */
  readonly sql: string;
}

export const KNOWN: readonly Known[] = [
  {
    id: "wide-int-float",
    ops: ["add", "sub", "mul"],
    where: "an integer of 128 bits or more beside a float, in either order",
    match: (a, b) => b !== undefined && ((wide(a) && b.key === "float") || (a.key === "float" && wide(b))),
    contracts: "float",
    server: "error 43",
    sql: "(a + b), (a - b), (a * b)",
  },
  {
    id: "neg-uint64",
    ops: ["neg"],
    where: "UInt64",
    match: (a) => a.key === "uint64",
    contracts: "int128",
    server: "Int64",
    sql: "negate(a)",
  },
  {
    id: "neg-uint128",
    ops: ["neg"],
    where: "UInt128",
    match: (a) => a.key === "uint128",
    contracts: "int256",
    server: "Int128",
    sql: "negate(a)",
  },
  {
    id: "pow-wide-base",
    ops: ["pow"],
    where: "a base of 128 bits or more, under any exponent",
    match: (a) => wide(a),
    contracts: "float",
    server: "error 43",
    sql: "pow(a, b)",
  },
  {
    id: "pow-wide-exponent",
    ops: ["pow"],
    where: "an exponent of 128 bits or more, under any base",
    match: (_, b) => b !== undefined && wide(b),
    contracts: "float",
    server: "error 43",
    sql: "pow(a, b)",
  },
  {
    id: "pow-nullable-exponent",
    ops: ["pow"],
    where: "a Nullable exponent under a base that is not Nullable",
    match: (a, b) => b !== undefined && b.nullable && !a.nullable,
    contracts: "float, with the nullability of the base alone: not Nullable",
    server: "Float64",
    sql: "pow(a, b)",
  },
];

// ---- The operands -----------------------------------------------------------

export interface Operand {
  /** The column that holds it. */
  readonly name: string;
  /** Its key in types.json. */
  readonly key: string;
  /** The server type, without `Nullable`. */
  readonly text: string;
  readonly nullable: boolean;
}

const WIDTHS = [8, 16, 32, 64, 128, 256] as const;
interface Spec {
  readonly text: string;
}
const specs = t as unknown as Record<string, Spec>;

/** Every key of the table, with the server types that stand for it. */
const REPRESENTATIVES: readonly (readonly [key: string, column: string, type: Spec])[] = [
  ...WIDTHS.map((w) => [`int${w}`, `int${w}`, specs[`Int${w}`]!] as const),
  ...WIDTHS.map((w) => [`uint${w}`, `uint${w}`, specs[`UInt${w}`]!] as const),
  ["float", "float32", t.Float32],
  ["float", "float64", t.Float64],
  // One decimal of each storage size, with scales that differ so that a result scale shows where it came from.
  ["decimal", "decimal9_2", t.Decimal(9, 2)],
  ["decimal", "decimal18_4", t.Decimal(18, 4)],
  ["decimal", "decimal38_10", t.Decimal(38, 10)],
  ["decimal", "decimal76_20", t.Decimal(76, 20)],
];

const OPERANDS: readonly Operand[] = REPRESENTATIVES.flatMap(([key, name, type]) => [
  { name, key, text: type.text, nullable: false },
  { name: `${name}_n`, key, text: type.text, nullable: true },
]);
const of = (key: string): readonly Operand[] => OPERANDS.filter((operand) => operand.key === key);
const wide = (operand: Operand): boolean => /^u?int(128|256)$/.test(operand.key);

const DATABASE = "typetable";
const TABLE = "cells";
const columns = Object.fromEntries(REPRESENTATIVES.flatMap(([, name, type]) => [[name, type], [`${name}_n`, t.Nullable(type as never) as Spec]]));

// The frame, loosely typed: the walk is over data, so the static types have nothing to say here.
interface Value {
  readonly rt: { readonly kind: string; readonly text: string; readonly nullable: boolean; readonly bits?: number; readonly signed?: boolean };
}
type Expr = Value & Record<string, (...args: unknown[]) => Expr>;
type Row = Readonly<Record<string, Expr>>;
interface Frame {
  /** The offline schema. It has no public reading until `sql().schema` is built (spec §6.2). */
  readonly cols: readonly ({ readonly name: string } & Value)[];
  select(build: (r: Row) => Record<string, Expr>): Frame;
  agg(build: (r: Row) => Record<string, Expr>): Frame;
  sql(): { readonly sql: string };
}
const cells = tableRef(DATABASE, TABLE, columns as never) as unknown as Frame;

/** Creates the table the cells read. It holds no rows: a type is a property of the query. */
export function prepare(db: Describer): void {
  db.exec(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${DATABASE}.${TABLE} (${Object.entries(columns).map(([name, type]) => `\`${name}\` ${type.text}`).join(", ")}) ENGINE = Memory`);
}

// ---- The instances ----------------------------------------------------------

const SYMBOL: Record<string, string> = { add: "+", sub: "-", mul: "*" };
/** Reductions: they are built in `agg`, not in `select`. */
const REDUCTIONS = new Set(["sum", "mean"]);
/** Listed under `unary` because the contracts key them by the first operand alone. They take a second. */
const SECOND = new Set(["floordiv", "mod", "pow"]);

export interface Instance {
  /** `add int8 uint16`, `neg uint64`. */
  readonly cell: string;
  readonly op: string;
  readonly a: Operand;
  /** Absent for a unary operator, and for a literal operand. */
  readonly b?: Operand;
  /** A JavaScript number as the second operand: it takes the type the operator gives it (S23). */
  readonly literal?: true;
  /** types.json: a key, `invalid`, or `int` for an integer whose width the contracts leave open. */
  readonly contracts: string;
}

export function instances(): Instance[] {
  const out: Instance[] = [];
  for (const [op, rows] of Object.entries(types.binary)) {
    for (const [ka, row] of Object.entries(rows)) {
      for (const [kb, contracts] of Object.entries(row)) {
        const cell = `${op} ${ka} ${kb}`;
        for (const a of of(ka)) {
          for (const b of of(kb)) out.push({ cell, op, a, b, contracts });
          if (ka === kb) out.push({ cell, op, a, literal: true, contracts });
        }
      }
    }
  }
  for (const [op, row] of Object.entries(types.unary)) {
    for (const [ka, contracts] of Object.entries(row)) {
      const cell = `${op} ${ka}`;
      for (const a of of(ka)) {
        if (!SECOND.has(op)) out.push({ cell, op, a, contracts });
        else {
          for (const b of OPERANDS) out.push({ cell, op, a, b, contracts });
          out.push({ cell, op, a, literal: true, contracts });
        }
      }
    }
  }
  return out;
}

/** The expression, through the public surface. */
function build(instance: Instance, r: Row): Expr {
  const a = r[instance.a.name]!;
  const method = a[instance.op]!;
  if (instance.b) return method.call(a, r[instance.b.name]);
  return instance.literal ? method.call(a, 2) : method.call(a);
}

/** The operator as plain SQL over the two columns: what a refused instance would have had to mean. */
function plain(instance: Instance): string {
  const a = `\`${instance.a.name}\``;
  const b = instance.b ? `\`${instance.b.name}\`` : "2";
  if (instance.op in SYMBOL) return `(${a} ${SYMBOL[instance.op]} ${b})`;
  return instance.op === "neg" ? `negate(${a})` : `${instance.op}(${a}, ${b})`;
}

const typeOf = (value: Value): string => (value.rt.nullable ? `Nullable(${value.rt.text})` : value.rt.text);
/** The key of types.json a run-time type falls under. */
const keyOf = (value: Value): string => (value.rt.kind === "int" ? `${value.rt.signed === false ? "u" : ""}int${value.rt.bits}` : value.rt.kind);

export type Outcome =
  /** The library built it, and the server described its SQL. */
  | { readonly kind: "built"; readonly inferred: string; readonly key: string; readonly server: string }
  /** The library refused it. `server` is set for a known disagreement: what the plain SQL gives. */
  | { readonly kind: "refused"; readonly code: string; readonly message: string; readonly server?: string };

export interface Checked extends Instance {
  readonly outcome: Outcome;
  readonly known?: Known;
}

const known = (instance: Instance): Known | undefined =>
  KNOWN.find((entry) => entry.ops.includes(instance.op) && entry.match(instance.a, instance.b ?? (instance.literal ? literal(instance) : undefined)));
/** What a JavaScript number is: a `Float64` under `pow`, and otherwise a value of the column's own type (S23). Never NULL. */
const literal = (instance: Instance): Operand => (instance.op === "pow" ? { name: "", key: "float", text: "Float64", nullable: false } : { ...instance.a, nullable: false });

export type Settings = Readonly<Record<string, string | number>>;

const settingsClause = (settings: Settings): string => {
  const tail = Object.entries(settings).map(([name, value]) => `${name} = ${value}`).join(", ");
  return tail ? ` SETTINGS ${tail}` : "";
};

/** Columns to one DESCRIBE. The server's time grows faster than the count, so a walk is cheapest in pieces. */
const PIECE = 400;

/**
 * Every instance, built and described. The built expressions go to the server
 * as the columns of a few queries, so a walk is a handful of round trips.
 */
export function walk(db: Describer, settings: Settings = {}, only: (instance: Instance) => boolean = () => true): Checked[] {
  const all = instances().filter(only);
  const tail = settingsClause(settings);
  const outcomes = new Map<Instance, Outcome>();
  const describe = (batch: readonly Instance[], reductions: boolean): void => {
    const made: Instance[] = [];
    const record = (r: Row): Record<string, Expr> => {
      const out: Record<string, Expr> = {};
      for (const instance of batch) {
        try {
          const built = build(instance, r);
          // The builder may make what the compiler has no lowering for yet (issue #26): then it is `sql()` that
          // refuses by name, and one such expression would refuse the whole piece. So each is compiled alone first.
          (reductions ? cells.agg(() => ({ c: built })) : cells.select(() => ({ c: built }))).sql();
          out[`c${made.length}`] = built;
          made.push(instance);
        } catch (error) {
          if (!(error instanceof ChdfError)) throw error;
          outcomes.set(instance, { kind: "refused", code: error.code, message: error.message });
        }
      }
      return out;
    };
    const first = batch[0]!;
    // A piece the library refuses whole has nothing to describe. One expression that cannot be refused keeps the query a query.
    const frame = reductions ? cells.agg((r) => ({ ...record(r), rows: r[first.a.name]!["count"]!() })) : cells.select((r) => ({ ...record(r), first: r[first.a.name]! }));
    if (made.length === 0) return;
    const compiled = frame.sql();
    const described = db.query(`DESCRIBE (${compiled.sql})${tail}`, wireParams(compiled as never));
    made.forEach((instance, i) => {
      const column = frame.cols[i]!;
      outcomes.set(instance, { kind: "built", inferred: typeOf(column), key: keyOf(column), server: described[i]?.["type"] ?? "nothing" });
    });
  };
  for (const reductions of [false, true]) {
    const batch = all.filter((instance) => REDUCTIONS.has(instance.op) === reductions);
    for (let i = 0; i < batch.length; i += PIECE) describe(batch.slice(i, i + PIECE), reductions);
  }

  // What the server says where the library refused to follow it: the operator as plain SQL.
  // Where the listed answer is an error it is the error of the two types, so it is asked once
  // for the pair, not once for each nullability, and alone, because an error ends a query.
  const asked = all.map((instance): string | null => {
    const entry = known(instance);
    if (!entry || outcomes.get(instance)!.kind !== "refused") return null;
    if (!entry.server.startsWith("error")) return plain(instance);
    const bare = (operand: Operand): Operand => OPERANDS.find((o) => o.text === operand.text && !o.nullable)!;
    return plain({ ...instance, a: bare(instance.a), ...(instance.b ? { b: bare(instance.b) } : {}) });
  });
  const one = (sql: string): string => {
    try {
      return db.query(`DESCRIBE (SELECT ${sql} AS c FROM ${DATABASE}.${TABLE})${tail}`)[0]?.["type"] ?? "nothing";
    } catch (error) {
      return `error ${/Code: (\d+)/.exec(String(error))?.[1] ?? "unknown"}`;
    }
  };
  const answers = new Map<string, string>();
  const types = [...new Set(all.flatMap((instance, i) => (asked[i] && !known(instance)!.server.startsWith("error") ? [asked[i]!] : [])))];
  try {
    const described = types.length ? db.query(`DESCRIBE (SELECT ${types.map((sql, i) => `${sql} AS c${i}`).join(", ")} FROM ${DATABASE}.${TABLE})${tail}`) : [];
    types.forEach((sql, i) => answers.set(sql, described[i]?.["type"] ?? "nothing"));
  } catch {
    // One of them is an error now. Asked alone, each says which.
  }
  return all.map((instance, i) => {
    const outcome = outcomes.get(instance)!;
    const entry = known(instance);
    const sql = asked[i];
    if (!entry) return { ...instance, outcome };
    if (sql === null || sql === undefined || outcome.kind !== "refused") return { ...instance, outcome, known: entry };
    if (!answers.has(sql)) answers.set(sql, one(sql));
    return { ...instance, outcome: { ...outcome, server: answers.get(sql)! }, known: entry };
  });
}

// ---- The census -------------------------------------------------------------

export type Verdict = "agrees" | "refused" | "disagrees" | "not built";

export interface Census {
  /** The engine that described the cells. */
  readonly server: string;
  readonly cells: number;
  readonly instances: number;
  /** Built, and all three agree in every instance. */
  readonly agree: number;
  /** `invalid` in the contracts, and the library raises E-TYPE: there is nothing to describe. */
  readonly refused: number;
  /** Some instance is a known disagreement, and every other instance agrees. */
  readonly disagree: number;
  /** Refuses by name (E-CAPABILITY) in every instance: specified, and waiting for another issue. */
  readonly notBuilt: number;
  readonly verdicts: ReadonlyMap<string, Verdict>;
  /** For each known disagreement, the cells it touches and how many of their instances. */
  readonly disagreements: readonly { readonly id: string; readonly cell: string; readonly instances: number; readonly of: number }[];
  /** Everything that is wrong. The walk passes when this is empty. */
  readonly problems: readonly string[];
}

const nullableOf = (text: string, on: boolean): string => (on && !text.startsWith("error") ? `Nullable(${text})` : text);

/** The verdict on every cell. `only` narrows the walk, for a check that needs a few operators and not the table. */
export function census(db: Describer, settings: Settings = {}, only?: (instance: Instance) => boolean): Census {
  const checked = walk(db, settings, only);
  const byCell = new Map<string, Checked[]>();
  for (const one of checked) byCell.set(one.cell, [...(byCell.get(one.cell) ?? []), one]);

  const problems: string[] = [];
  const verdicts = new Map<string, Verdict>();
  const disagreements: { id: string; cell: string; instances: number; of: number }[] = [];
  const say = (one: Checked): string => `${one.op}(${[one.a, one.b].filter((o) => o !== undefined).map((o) => nullableOf(o.text, o.nullable)).join(", ")}${one.literal ? ", 2" : ""})`;

  for (const [cell, group] of byCell) {
    const contracts = group[0]!.contracts;
    const counts = { agrees: 0, typeError: 0, known: 0, notBuilt: 0 };
    const touched = new Map<string, number>();
    for (const one of group) {
      const { outcome } = one;
      if (contracts === "invalid") {
        if (outcome.kind === "refused" && outcome.code === "E-TYPE") counts.typeError++;
        else problems.push(`${say(one)}: the contracts say invalid (E-TYPE), and the library ${outcome.kind === "built" ? `infers ${outcome.inferred}` : `raises ${outcome.code}`}`);
      } else if (one.known) {
        const any = one.a.nullable || (one.b?.nullable ?? false);
        const expected = nullableOf(one.known.server, any);
        if (outcome.kind !== "refused" || outcome.code !== "E-CAPABILITY") {
          problems.push(`${say(one)}: listed as the known disagreement ${one.known.id}, and the library ${outcome.kind === "built" ? `infers ${outcome.inferred}` : `raises ${outcome.code}`} where it must refuse by name`);
        } else if (outcome.server !== expected) {
          problems.push(`${say(one)}: listed as the known disagreement ${one.known.id} with the server at ${expected}, and the server now says ${outcome.server}. If it agrees with the contracts, build the cell and take it off the list`);
        } else {
          counts.known++;
          touched.set(one.known.id, (touched.get(one.known.id) ?? 0) + 1);
        }
      } else if (outcome.kind === "refused") {
        if (outcome.code === "E-CAPABILITY") counts.notBuilt++;
        else problems.push(`${say(one)}: the contracts say ${contracts}, and the library raises ${outcome.code}: ${outcome.message}`);
      } else if (outcome.key !== contracts && !(contracts === "int" && /^u?int\d+$/.test(outcome.key))) {
        problems.push(`${say(one)}: the contracts say ${contracts}, and the library infers ${outcome.inferred}`);
      } else if (outcome.inferred !== outcome.server) {
        problems.push(`${say(one)}: the library infers ${outcome.inferred}, and the server says ${outcome.server}. A divergence is a bug in the client table (spec §6.1), unless the contracts are wrong: then list it in KNOWN`);
      } else counts.agrees++;
    }
    for (const [id, n] of touched) disagreements.push({ id, cell, instances: n, of: group.length });
    if (counts.typeError === group.length) verdicts.set(cell, "refused");
    else if (counts.notBuilt === group.length) verdicts.set(cell, "not built");
    else if (counts.agrees === group.length) verdicts.set(cell, "agrees");
    else if (counts.known > 0 && counts.known + counts.agrees === group.length) verdicts.set(cell, "disagrees");
    else if (counts.agrees + counts.notBuilt + counts.known === group.length) {
      problems.push(`${cell}: built in ${counts.agrees} instances and refused in ${counts.notBuilt}. A cell is built or it is not`);
    }
  }
  const count = (verdict: Verdict): number => [...verdicts.values()].filter((v) => v === verdict).length;
  return {
    server: `ClickHouse ${db.version()}`,
    cells: byCell.size,
    instances: checked.length,
    agree: count("agrees"),
    refused: count("refused"),
    disagree: count("disagrees"),
    notBuilt: count("not built"),
    verdicts,
    disagreements,
    problems,
  };
}
