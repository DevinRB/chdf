// The engine as a source for the fixtures (fixtures/shape.ts): loads a fixture
// from its own declaration and answers its plans in canonical text.
//
// This is the first caller of `check`. The second, the reference interpreter
// of issue #34, is at the foot of this file and is handed to the same function.

import { Engine, type Row } from "../dogfood/engine.ts";
import { access, ddl, type Inputs, type Source } from "../fixtures/shape.ts";
import { canonicalize, wireParams } from "../src/index.ts";
import type { FixtureRow, Plan as PublicPlan } from "../spec/contracts.ts";
import { interpret, type Table, type Ty, type Value } from "./reference.ts";

const inner = (type: string): string => {
  let text = type;
  for (let m; (m = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(text)); ) text = m[1]!;
  return text;
};

/** The scale of a `DateTime64` or `Decimal` type text. */
const scaleOf = (type: string): number => Number(/, (\d+)\)$/.exec(type)?.[1] ?? /^DateTime64\((\d+)/.exec(type)?.[1] ?? 0);

function utc(type: string): void {
  if (!/'UTC'\)$/.test(type)) throw new Error(`${type}: a fixture's times are UTC, so that their text is their instant`);
}

/** Canonical text (contracts: `CanonicalText`) as the value JSONEachRow reads for a column of `type`. */
export function toEngine(value: string | null, type: string): string | null {
  if (value === null) return null;
  const text = inner(type);
  if (text.startsWith("DateTime64(")) {
    utc(text);
    const precision = scaleOf(text.replace(/, '.*$/, ")"));
    if (!/^\d+$/.test(value)) throw new Error(`${value}: a fixture's instants are on or after the epoch`);
    const digits = value.padStart(precision + 1, "0");
    return precision ? `${digits.slice(0, -precision)}.${digits.slice(-precision)}` : digits;
  }
  if (text.startsWith("Float")) return value === "NaN" ? "nan" : value === "Infinity" ? "inf" : value === "-Infinity" ? "-inf" : value;
  return value;
}

/** The server's text for a value of `type` as canonical text: instants as ticks, decimals at their scale, floats in their shortest form. */
export function toCanonical(value: string | null, type: string): string | null {
  if (value === null) return null;
  const text = inner(type);
  if (text.startsWith("DateTime64(") || text.startsWith("DateTime(")) {
    utc(text);
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value);
    if (!m) throw new Error(`${value} is not the text of a ${text}`);
    const seconds = BigInt(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000);
    return `${seconds}${m[7] ?? ""}`.replace(/^(-?)0+(?=\d)/, "$1");
  }
  if (text.startsWith("Decimal(")) {
    const scale = scaleOf(text);
    const [whole = "0", fraction = ""] = value.split(".");
    const padded = scale ? `${whole}.${fraction.padEnd(scale, "0")}` : whole;
    return /[1-9]/.test(padded) ? padded : padded.replace(/^-/, "");
  }
  if (text.startsWith("Float")) {
    if (value === "nan") return "NaN";
    if (value === "inf" || value === "-inf") return value === "inf" ? "Infinity" : "-Infinity";
    return Object.is(Number(value), -0) ? "-0" : String(Number(value));
  }
  if (/^(U?Int\d+|String|Bool|Enum(8|16)\(.*\)|FixedString\(\d+\)|UUID)$/.test(text)) return value;
  throw new Error(`test/fixtures.ts has no canonical text for ${type} yet`);
}

const tick = (name: string): string => "`" + name.replace(/[\\`]/g, "\\$&") + "`";

/** Whether the engine can create identities and row policies. The embedded one cannot. */
export const hasAccess = (db: Engine): boolean => db.target.url !== undefined;

/** Creates the fixture's database and loads it, from its declaration alone. */
export function load(db: Engine, inputs: Inputs): void {
  db.create(inputs.database);
  for (const statement of ddl(inputs)) db.exec(statement);
  for (const [name, table] of Object.entries(inputs.tables)) {
    db.load(`${tick(inputs.database)}.${tick(name)}`, table.rows.map((row) => Object.fromEntries(Object.entries(table.columns).map(([column, type]) => [column, toEngine(row[column] ?? null, type.text)]))));
  }
  if (hasAccess(db)) for (const statement of access(inputs)) db.exec(statement);
}

/** The same server, asked as another identity. */
function as(db: Engine, identity: string): Engine {
  const url = new URL(db.target.url!);
  url.username = identity;
  url.password = "";
  return new Engine({ ...db.target, url: url.href, reset: false });
}

/** Rows as the engine answered them, each cell made canonical by the type the server gives its column. */
export function canonicalRows(db: Engine, sql: string, params: Record<string, unknown>, tail = ""): Row[] {
  const types = new Map(db.query(`DESCRIBE (${sql})${tail}`, params).map((column) => [column["name"]!, column["type"]!]));
  return db.query(`${sql}${tail}`, params).map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, toCanonical(value, types.get(name) ?? "")])));
}

/**
 * The engine `db`, already loaded, as a source. It compiles the frame and runs the SQL, under the
 * question's settings where the server has them (§14). A question asked as another identity is
 * declined where the engine has no identities.
 */
export function engineSource(db: Engine, name = `ClickHouse ${db.version()}`): Source {
  const others = new Map<string, Engine>();
  return {
    name,
    rows(_inputs, _plan, question) {
      const identity = question.case.params.as;
      if (identity !== undefined && !hasAccess(db)) return { declined: "no identities" };
      const engine = identity === undefined ? db : (others.get(identity) ?? others.set(identity, as(db, identity)).get(identity)!);
      const compiled = question.frame.sql();
      if (compiled.unbound.length) throw new Error(`unbound: ${compiled.unbound.map((p) => p.name).join(", ")}`);
      const settings = Object.entries(db.existing(question.settings)).map(([setting, value]) => `${setting} = ${value}`);
      return canonicalRows(engine, compiled.sql, wireParams(compiled as never), settings.length ? ` SETTINGS ${settings.join(", ")}` : "");
    },
  };
}

// ---- the reference interpreter (issue #34) ------------------------------------------

/** A value of the interpreter as canonical text (contracts: `CanonicalText`): the inverse of its `fromCanonical`. */
export function fromReference(value: Value, ty: Ty): string | null {
  if (value === null) return null;
  switch (ty.kind) {
    case "decimal": {
      const n = value as bigint;
      const digits = (n < 0n ? -n : n).toString().padStart(ty.scale + 1, "0");
      const text = ty.scale ? `${digits.slice(0, -ty.scale)}.${digits.slice(-ty.scale)}` : digits;
      return n < 0n ? `-${text}` : text;
    }
    case "float": {
      const x = value as number;
      return Number.isNaN(x) ? "NaN" : Object.is(x, -0) ? "-0" : String(x);
    }
    default: return String(value);
  }
}

/** A fixture's tables as the interpreter reads them: canonical text per cell, by `database.table`. */
export function referenceTables(inputs: Inputs): Map<string, Table> {
  return new Map(
    Object.entries(inputs.tables).map(([name, table]) => {
      const columns = Object.entries(table.columns).map(([column, type]) => ({ name: column, type: type.text }));
      return [`${inputs.database}.${name}`, { columns, rows: table.rows.map((row) => columns.map((column) => row[column.name] ?? null)) }];
    }),
  );
}

/**
 * The reference interpreter as a source. It is given the fixture's tables and the plan parsed from
 * its canonical bytes, so nothing but data crosses over, and it shares no code with the compiler.
 * It declines, and says which, where it names a case the spec leaves open (`UNSPECIFIED` and
 * `INDETERMINATE` in test/reference.ts, issue #110), where its answer has rows its order does not
 * separate, and a case asked as another identity: it does not model row policies.
 */
export const referenceSource: Source = {
  name: "the reference interpreter",
  rows(inputs, plan, question) {
    if (question.case.params.as !== undefined) return { declined: "no identities" };
    const answer = interpret(JSON.parse(canonicalize(plan as PublicPlan)) as never, referenceTables(inputs));
    const open = [...answer.unspecified, ...answer.indeterminate];
    if (open.length) return { declined: open.join(", ") };
    const rows = answer.rows.map((row): FixtureRow => Object.fromEntries(answer.columns.map((column, i) => [column.name, fromReference(row[i]!, column.type)])));
    const tied = answer.ranks === null ? rows.length > 1 : answer.ranks.some((rank, i) => i > 0 && rank === answer.ranks![i - 1] && JSON.stringify(rows[i]) !== JSON.stringify(rows[i - 1]));
    return tied ? { declined: "its order does not separate the rows" } : rows;
  },
};
