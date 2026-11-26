// What a fixture is made of (spec §14, contracts §12): tables declared once,
// rows and expected rows as canonical text, and the questions asked of them.
//
// A fixture is a `Fixture` of the contracts. Its `inputs` are a database: the
// frames the questions are written against and the DDL an engine is loaded
// with both come from the one declaration, so the two cannot disagree. Its
// cases are questions, and `expected` is literal text in this directory.
// Nothing computes it at run time; `check` below compares a source with it.
//
// Nothing here loads an engine or the library's implementation: the types are
// the contracts', and a source is whatever is handed to `check`.

import type { CanonicalText, Fixture, FixtureRow, Plan, SchemaSpec } from "../spec/contracts.ts";

/** A table constraint as its DDL states it. A `check` is verified on insert; an `assume` never is (spec §4.2). */
export interface Constraint {
  readonly name: string;
  readonly kind: "check" | "assume";
  readonly expression: string;
}

export interface TableDecl {
  /** In declaration order. The type text of each is the DDL's. */
  readonly columns: SchemaSpec;
  readonly constraints?: readonly Constraint[];
  /** Canonical text per column (contracts: `CanonicalText`), NULL as null. */
  readonly rows: readonly FixtureRow[];
  /** The column that names a row, for the review sheet. */
  readonly key?: string;
  /** Why a row is here, by its key. */
  readonly why?: Readonly<Record<string, string>>;
}

/** A dictionary over one of the fixture's tables: the source of labels for a code column (spec §4.3). */
export interface DictionaryDecl {
  readonly source: string;
  readonly key: readonly [name: string, typeText: string];
  readonly attributes: readonly (readonly [name: string, typeText: string])[];
}

/** A row policy: what one identity may see of one table. Every other identity sees every row. */
export interface PolicyDecl {
  readonly name: string;
  readonly table: string;
  readonly identity: string;
  /** The rows the identity sees, as the policy's own condition. */
  readonly using: string;
}

export interface Inputs {
  readonly database: string;
  readonly tables: Readonly<Record<string, TableDecl>>;
  readonly dictionaries?: Readonly<Record<string, DictionaryDecl>>;
  readonly policies?: readonly PolicyDecl[];
  /** Facts about the database that are not rows, such as what an older snapshot of it held. */
  readonly facts?: Readonly<Record<string, unknown>>;
}

/** What a case's `build` returns when the answer is a table. `AnyFrame` has no `sql()`, so the fixture says what it needs. */
export interface Asked {
  sql(): { readonly sql: string; readonly params: readonly unknown[]; readonly unbound: readonly { readonly name: string }[] };
  toIR(): Plan;
}

/** One question of a fixture: the `params` of a case. */
export interface Query {
  /** The laws and rules the case is here for. */
  readonly rules: readonly string[];
  /** What is asked, in plain words. */
  readonly asks: string;
  /**
   * The chain. A thunk, because some use verbs the contracts specify and this build does not have:
   * those still type-check here. Calling one refuses by name, or builds a plan that `sql()` refuses by name.
   */
  readonly build: () => unknown;
  /**
   * Null when the build can compute the case: every source is then compared with `expected`.
   * Otherwise what the case waits for (`Waits`). Its `expected` rows are what the spec states,
   * worked out by hand, and no source has computed them.
   */
  readonly waits: Waits | null;
  /**
   * For an answer that is not a table (README: "What the `Fixture` type has no place for"): how what
   * `build` returns or throws is flattened to rows, as the case says. A case with it and `waits: null`
   * is answered by the build alone. There is no plan to hand a source, so `check` asks none, and
   * `test/fixtures.test.ts` holds the flattened answer to `expected`, cell by cell, on every commit.
   */
  readonly flatten?: (build: () => unknown) => readonly FixtureRow[];
  /** Settings profiles under each of which the rows must be the same (L9). */
  readonly under?: readonly Readonly<Record<string, number>>[];
  /** The identity that asks, when it is not the default one. */
  readonly as?: string;
  /** Why the case is here and what each boundary, NULL and tie in its answer shows. */
  readonly why: string;
  /** What the spec does not pin and this case had to choose. The owner decides each. */
  readonly chose?: readonly string[];
}

/**
 * What a stated case waits for. Either a member that refuses when it is called, so the chain builds
 * no plan: `member` is the name in that refusal. Or a lowering: the chain builds a plan, which
 * hashes and loads like any other, and `sql()` refuses it as "Compiling <lowering>" (decision 0025).
 */
export type Waits = { readonly member: string } | { readonly lowering: string };

/** What a stated case waits for, in a sentence. */
export const waitsFor = (waits: Waits): string => ("member" in waits ? `\`${waits.member}\` refuses when called, so the chain builds no plan` : `the chain builds a plan; compiling \`${waits.lowering}\` is not built`);

export type DatabaseFixture = Fixture<Inputs, Query>;
export type Case = DatabaseFixture["cases"][number];

/** Whether a case is one a source is asked: the build can compute it, and its answer is a table. */
export const asked = (one: Case): boolean => one.params.waits === null && one.params.flatten === undefined;
/** Whether a case is answered by the build alone: its answer is not a table, and the build can give it. */
export const alone = (one: Case): boolean => one.params.waits === null && one.params.flatten !== undefined;

/** Rows written as a header and lines, so a table reads as a table. */
export function rows(columns: readonly string[], lines: readonly (readonly (CanonicalText | null)[])[]): readonly FixtureRow[] {
  return lines.map((line, i) => {
    if (line.length !== columns.length) throw new Error(`row ${i} has ${line.length} cells for ${columns.length} columns`);
    return Object.fromEntries(columns.map((column, j) => [column, line[j]!]));
  });
}

const tick = (name: string): string => "`" + name.replace(/[\\`]/g, "\\$&") + "`";
const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;

/** The statements that create the fixture's tables and dictionaries, from its declaration. */
export function ddl(inputs: Inputs): string[] {
  const db = tick(inputs.database);
  const tables = Object.entries(inputs.tables).map(([name, table]) => {
    const columns = Object.entries(table.columns).map(([column, type]) => `${tick(column)} ${type.text}`);
    const constraints = (table.constraints ?? []).map((c) => `CONSTRAINT ${tick(c.name)} ${c.kind === "check" ? "CHECK" : "ASSUME"} ${c.expression}`);
    return `CREATE TABLE ${db}.${tick(name)} (${[...columns, ...constraints].join(", ")}) ENGINE = Memory`;
  });
  const dictionaries = Object.entries(inputs.dictionaries ?? {}).map(([name, d]) => {
    const columns = [d.key, ...d.attributes].map(([column, type]) => `${tick(column)} ${type}`);
    return `CREATE DICTIONARY ${db}.${tick(name)} (${columns.join(", ")}) PRIMARY KEY ${tick(d.key[0])} SOURCE(CLICKHOUSE(DATABASE ${quote(inputs.database)} TABLE ${quote(d.source)})) LAYOUT(FLAT()) LIFETIME(0)`;
  });
  return [...tables, ...dictionaries];
}

/**
 * The statements that create the fixture's identities and row policies. A server with access
 * management runs them; the embedded engine has none. A table with a policy is closed to
 * everyone the policies do not name, so the last statement of each table opens it to the rest.
 */
export function access(inputs: Inputs): string[] {
  const policies = inputs.policies ?? [];
  const db = tick(inputs.database);
  const identities = [...new Set(policies.map((p) => p.identity))];
  const tables = [...new Set(policies.map((p) => p.table))];
  return [
    ...identities.flatMap((identity) => [`CREATE USER OR REPLACE ${tick(identity)} NOT IDENTIFIED`, `GRANT SELECT ON ${db}.* TO ${tick(identity)}`]),
    ...policies.map((p) => `CREATE ROW POLICY OR REPLACE ${tick(p.name)} ON ${db}.${tick(p.table)} USING ${p.using} TO ${tick(p.identity)}`),
    ...tables.map((table) => `CREATE ROW POLICY OR REPLACE ${tick(`${table}_everyone_else`)} ON ${db}.${tick(table)} USING 1 TO ALL EXCEPT ${policies.filter((p) => p.table === table).map((p) => tick(p.identity)).join(", ")}`),
  ];
}

// ---- sources -------------------------------------------------------------------

/** What a source is asked: a case of a fixture, with its plan and the frame it came from. */
export interface Question {
  readonly fixture: DatabaseFixture;
  readonly case: Case;
  /** The plan, as `frame.toIR()` gives it. All an interpreter needs beside `fixture.inputs`. */
  readonly plan: Plan;
  /** The frame, for a source that compiles. */
  readonly frame: Asked;
  /** One of the case's `under` profiles, or none. */
  readonly settings: Readonly<Record<string, number>>;
}

/**
 * Anything that can answer a plan over a fixture's tables: an engine, a server, an interpreter.
 * It answers in canonical text (contracts: `CanonicalText`), in the plan's order. A source that
 * cannot or will not answer a question declines it and says why: a case asked as an identity the
 * source has no notion of, or one whose answer it holds the spec not to decide. That is reported
 * with its reason, and is never agreement.
 */
export interface Source {
  readonly name: string;
  rows(inputs: Inputs, plan: Plan, question: Question): readonly FixtureRow[] | Declined;
}

export interface Declined {
  readonly declined: string;
}

export interface Verdict {
  /** `fixture / case`, and the profile when there is one. */
  readonly agreed: readonly string[];
  /** The same, with what the source answered instead. */
  readonly disagreed: readonly { readonly what: string; readonly expected: readonly FixtureRow[]; readonly actual: readonly FixtureRow[] | string }[];
  /** Cases the source did not answer, each with its reason. */
  readonly declined: readonly { readonly what: string; readonly why: string }[];
  /** Cases no source can answer yet, with what each waits for. */
  readonly waiting: readonly { readonly what: string; readonly waits: Waits }[];
  /** Cases the build answers alone, which no source is asked. */
  readonly alone: readonly string[];
}

const same = (a: readonly FixtureRow[], b: readonly FixtureRow[]): boolean =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i]!;
    const names = Object.keys(row);
    return names.length === Object.keys(other).length && names.every((name) => name in other && row[name] === other[name]);
  });

/** The case's frame, or the code and message of the refusal. */
export function built(query: Query): { readonly frame: Asked } | { readonly refused: string; readonly code: string } {
  try {
    const made = query.build() as Partial<Asked> | null;
    if (made && typeof made === "object" && typeof made.sql === "function" && typeof made.toIR === "function") return { frame: made as Asked };
    return { refused: "the chain did not return a frame", code: "" };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error), code: String((error as { code?: unknown } | null)?.code ?? "") };
  }
}

/**
 * The one function a source is handed to. Every case that can be computed is asked of `source`,
 * under each of its profiles, and its rows are compared with the pinned ones: same rows, in the
 * same order, the same columns, each cell the same text. The source never produces what it is
 * compared with (spec §14).
 */
export function check(source: Source, fixtures: readonly DatabaseFixture[]): Verdict {
  const agreed: string[] = [];
  const disagreed: Verdict["disagreed"][number][] = [];
  const declined: Verdict["declined"][number][] = [];
  const waiting: Verdict["waiting"][number][] = [];
  const answeredAlone: string[] = [];
  for (const fixture of fixtures) {
    for (const one of fixture.cases) {
      const name = `${fixture.name} / ${one.name}`;
      if (one.params.waits !== null) {
        waiting.push({ what: name, waits: one.params.waits });
        continue;
      }
      if (one.params.flatten) {
        answeredAlone.push(name);
        continue;
      }
      const made = built(one.params);
      if ("refused" in made) {
        disagreed.push({ what: name, expected: one.expected, actual: `the chain does not build: ${made.refused}` });
        continue;
      }
      const plan = made.frame.toIR();
      for (const settings of one.params.under ?? [{}]) {
        const profile = Object.entries(settings).map(([setting, value]) => `${setting}=${value}`).join(",");
        const what = profile ? `${name} [${profile}]` : name;
        let actual: readonly FixtureRow[] | Declined;
        try {
          actual = source.rows(fixture.inputs, plan, { fixture, case: one, plan, frame: made.frame, settings });
        } catch (error) {
          disagreed.push({ what, expected: one.expected, actual: `${source.name} failed: ${error instanceof Error ? error.message : String(error)}` });
          continue;
        }
        if ("declined" in actual) declined.push({ what, why: actual.declined });
        else if (same(one.expected, actual)) agreed.push(what);
        else disagreed.push({ what, expected: one.expected, actual });
      }
    }
  }
  return { agreed, disagreed, declined, waiting, alone: answeredAlone };
}

/** A verdict's disagreements, for an assertion message. */
export function report(source: Source, verdict: Verdict): string {
  return verdict.disagreed.map((d) => `${source.name} disagrees on ${d.what}\n  pinned: ${JSON.stringify(d.expected)}\n  ${source.name}: ${typeof d.actual === "string" ? d.actual : JSON.stringify(d.actual)}`).join("\n");
}
