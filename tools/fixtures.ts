// The fixtures' paperwork (spec §14): which sources have computed each pinned
// answer, and the sheet a person reviews them from.
//
//   node tools/fixtures.ts draft
//       what the engine answers for every case the build can compute, as text to
//       read against the pinned rows. A first draft for a new case, never the pin:
//       expected rows are typed into fixtures/ by hand.
//   node tools/fixtures.ts record --server embedded|baseline|newest|interpreter
//       runs `check` on the engine the environment names (dogfood/engine.ts) and
//       records in fixtures/sources.json each case on which it agreed. Exits 1,
//       recording nothing, if it disagreed on any.
//   node tools/fixtures.ts review
//       rewrites fixtures/REVIEW.md from the fixtures, fixtures/sources.json and
//       fixtures/reviewed.json.
//   node tools/fixtures.ts reviewed --by @DevinRB --on 2026-11-28 --decision 0044
//       records in fixtures/reviewed.json that the owner has read every table and
//       every case as they are now, and rewrites the sheet. Run on the owner's word
//       and on no one else's: the decision record it names quotes that word.
//
// test/fixtures.test.ts fails when REVIEW.md is not what `review` writes, when a
// record in sources.json is of a case that has changed since, and when a table or
// a case the owner reviewed is no longer as the owner read it.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { alone, asked, built, check, fixtures, report, waitsFor, type Case, type DatabaseFixture } from "../fixtures/index.ts";
import type { FixtureRow } from "../spec/contracts.ts";

const root = new URL("../", import.meta.url);
export const SOURCES = new URL("fixtures/sources.json", root);
export const REVIEW = new URL("fixtures/REVIEW.md", root);
export const REVIEWED = new URL("fixtures/reviewed.json", root);

/** The sources a record may name: the servers as tools/conformance.ts names them, and the reference interpreter (test/reference.ts). */
export const RECORDED = ["embedded", "baseline", "newest", "interpreter"] as const;
export type Recorded = (typeof RECORDED)[number];

/** One source's agreement with one case: the version it said it is, and the session profiles it agreed under. */
export interface Agreement {
  readonly version: string;
  readonly profiles: readonly string[];
}

/** By `fixture / case`. `pin` is the case as it was when the sources agreed. */
/** A source that did not answer a case, and why. Never agreement. */
export interface Declining {
  readonly declined: string;
}

export type Sources = Readonly<Record<string, { readonly pin: string } & Partial<Record<Recorded, Agreement | Declining>>>>;

const TITLE: Readonly<Record<Recorded, string>> = { embedded: "embedded", baseline: "26.8", newest: "newest", interpreter: "reference interpreter" };

/** Where a computed case stands: every source agreed, or who did not and why. */
export function standing(fixture: DatabaseFixture, one: Case, sources: Sources): { readonly agreed: readonly Recorded[]; readonly declined: readonly (readonly [Recorded, string])[]; readonly missing: readonly Recorded[] } {
  const record = sources[keyOf(fixture, one)];
  const current = record?.pin === pinOf(one) ? record : undefined;
  const of = (source: Recorded) => current?.[source];
  return {
    agreed: RECORDED.filter((source) => of(source) && "version" in of(source)!),
    declined: RECORDED.flatMap((source) => {
      const said = of(source);
      return said && "declined" in said ? [[source, said.declined] as const] : [];
    }),
    missing: RECORDED.filter((source) => !of(source)),
  };
}

export const keyOf = (fixture: DatabaseFixture, one: Case): string => `${fixture.name} / ${one.name}`;

/** The chain of a case as it is written in the fixture. */
export function chainOf(one: Case): string {
  const lines = one.params.build.toString().replace(/^\(\)\s*=>\s*/, "").split("\n");
  const indent = Math.min(...lines.slice(1).filter((line) => line.trim()).map((line) => /^ */.exec(line)![0].length));
  return [lines[0]!.trim(), ...lines.slice(1).map((line) => line.slice(Number.isFinite(indent) ? indent - 2 : 0))].join("\n").trim();
}

/** What a record is a record of: the question as written, who asks it, under what, and the pinned rows. */
export function pinOf(one: Case): string {
  const made = built(one.params);
  const plan = "frame" in made ? made.frame.toIR() : null;
  return createHash("sha256").update(JSON.stringify([plan, one.params.as ?? null, one.params.under ?? null, one.expected])).digest("hex").slice(0, 16);
}

export const readSources = (): Sources => JSON.parse(readFileSync(SOURCES, "utf8")) as Sources;

// ---- the owner's review --------------------------------------------------------

/**
 * The owner's review: who read the fixtures, on which day, the decision record that quotes them, and every table and case as it
 * was read. People own the expected values (spec §14), so a table or a case that is no longer as the owner read it waits for the
 * owner again (AGENTS.md), and `test/fixtures.test.ts` fails on it. One added since is shown on the sheet as not reviewed.
 */
export interface Reviewed {
  readonly by: string;
  readonly on: string;
  readonly decision: string;
  /** By `fixture / table`, and `fixture / database` for what a database has besides tables. */
  readonly tables: Readonly<Record<string, string>>;
  /** By `fixture / case`. */
  readonly cases: Readonly<Record<string, string>>;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** A case as a person reads it on the sheet: the chain as written, who asks it, under what, and the pinned rows. */
export const readPin = (one: Case): string => digest([chainOf(one), one.params.as ?? null, one.params.under ?? null, one.expected]);

/** Every table and every case as it is now, each as a person reads it on the sheet. */
export function asRead(): Pick<Reviewed, "tables" | "cases"> {
  const tables: Record<string, string> = {};
  const cases: Record<string, string> = {};
  for (const fixture of fixtures) {
    const { database, dictionaries, policies, facts } = fixture.inputs;
    tables[`${fixture.name} / database`] = digest([database, dictionaries ?? {}, policies ?? [], facts ?? {}]);
    for (const [name, table] of Object.entries(fixture.inputs.tables)) {
      tables[`${fixture.name} / ${name}`] = digest([Object.entries(table.columns).map(([column, type]) => [column, type.text]), table.rows, table.constraints ?? []]);
    }
    for (const one of fixture.cases) cases[keyOf(fixture, one)] = readPin(one);
  }
  return { tables, cases };
}

export const readReviewed = (): Reviewed | null => (existsSync(REVIEWED) ? (JSON.parse(readFileSync(REVIEWED, "utf8")) as Reviewed) : null);

/** What of a review no longer holds: a table or a case that changed since the owner read it, or that is gone. */
export function sinceReview(reviewed: Reviewed, now = asRead()): string[] {
  const moved = (what: string, was: Readonly<Record<string, string>>, is: Readonly<Record<string, string>>): string[] =>
    Object.entries(was).flatMap(([key, pin]) => (is[key] === undefined ? [`the ${what} "${key}" is gone`] : is[key] === pin ? [] : [`the ${what} "${key}" has changed`]));
  return [...moved("table", reviewed.tables, now.tables), ...moved("case", reviewed.cases, now.cases)];
}

// ---- the review sheet ----------------------------------------------------------

const isTime = (type: string): RegExpExecArray | null => /DateTime64\((\d)/.exec(type);

/** Ticks at `precision` as a time of day, UTC, for a person. */
export function clock(ticks: string, precision: number): string {
  const unit = 10n ** BigInt(precision);
  const at = new Date(Number(BigInt(ticks) / unit) * 1000).toISOString();
  return `${at.slice(0, 10)} ${at.slice(11, 19)}${precision ? `.${(BigInt(ticks) % unit).toString().padStart(precision, "0")}` : ""}`;
}

const cell = (value: string | null): string => (value === null ? "NULL" : value === "" ? "''" : `\`${value}\``);

function grid(columns: readonly string[], rows: readonly FixtureRow[], show: (column: string, value: string | null) => string): string[] {
  return [`| ${columns.join(" | ")} |`, `| ${columns.map(() => ":--").join(" | ")} |`, ...rows.map((row) => `| ${columns.map((column) => show(column, row[column] ?? null).replace(/\|/g, "\\|")).join(" | ")} |`)];
}

/** Every instant of a fixture, by its tick text, so an expected row can show the time beside the ticks. */
function instants(fixture: DatabaseFixture): Map<string, string> {
  const known = new Map<string, string>();
  for (const table of Object.values(fixture.inputs.tables)) {
    for (const [column, type] of Object.entries(table.columns)) {
      const precision = isTime(type.text);
      if (!precision) continue;
      for (const row of table.rows) if (row[column]) known.set(row[column]!, clock(row[column]!, Number(precision[1])).slice(11));
    }
  }
  // A bucket label is a whole second and need not be the time of any row.
  for (const one of fixture.cases) for (const row of one.expected) for (const value of Object.values(row)) if (value && /^\d{10}0{9}$/.test(value) && known.size) known.set(value, clock(value, 9).slice(11));
  return known;
}

function sourcesLine(fixture: DatabaseFixture, one: Case, sources: Sources): string {
  if (one.params.waits !== null) return `**Stated by the spec, not computed by any source.** Waits: ${waitsFor(one.params.waits)}.`;
  if (alone(one)) return "**Computed by the build alone.** The answer is not a table, so there is no plan to hand an engine or the interpreter: the library answers the chain below with no connection, and `test/fixtures.test.ts` holds what it answers to these rows on every commit.";
  const record = sources[keyOf(fixture, one)];
  const current = record?.pin === pinOf(one);
  const said = RECORDED.map((source) => {
    const found = current ? record?.[source] : undefined;
    if (!found) return `${TITLE[source]}: not run`;
    if ("declined" in found) return `${TITLE[source]}: **declined** (${found.declined})`;
    return `${TITLE[source]}: agreed${source === "interpreter" ? "" : ` (${found.version}${found.profiles.length > 1 ? `, ${found.profiles.length} session profiles` : ""})`}`;
  });
  const { declined, missing } = standing(fixture, one, sources);
  return `**Computed${declined.length || missing.length ? ", and not by every source" : ": every source agrees"}.** ${said.join("; ")}.`;
}

/** The three lists the owner's merge rule asks for. */
function summary(sources: Sources): string[] {
  const computed = fixtures.flatMap((fixture) => fixture.cases.filter(asked).map((one) => [fixture, one] as const));
  const byBuild = fixtures.flatMap((fixture) => fixture.cases.filter(alone).map((one) => [fixture, one] as const));
  const stated = fixtures.flatMap((fixture) => fixture.cases.filter((one) => one.params.waits !== null).map((one) => [fixture, one] as const));
  const all = computed.filter(([fixture, one]) => standing(fixture, one, sources).agreed.length === RECORDED.length);
  const partly = computed.filter(([fixture, one]) => standing(fixture, one, sources).agreed.length !== RECORDED.length);
  return [
    "## Where the sources stand",
    "",
    "The sources are the embedded engine, ClickHouse 26.8 and the newest release over HTTP, and the reference interpreter (`test/reference.ts`). A source that declines a case has not agreed with it.",
    "",
    `**Every source agrees: ${all.length} of ${computed.length} computed cases.**`,
    "",
    ...all.map(([fixture, one]) => `- ${keyOf(fixture, one)}`),
    "",
    `**Not every source: ${partly.length}.**`,
    "",
    ...partly.map(([fixture, one]) => {
      const { agreed, declined, missing } = standing(fixture, one, sources);
      return `- ${keyOf(fixture, one)}: ${[agreed.length ? `agreed: ${agreed.map((source) => TITLE[source]).join(", ")}` : "", ...declined.map(([source, why]) => `${TITLE[source]} declined: ${why}`), missing.length ? `not run: ${missing.map((source) => TITLE[source]).join(", ")}` : ""].filter(Boolean).join("; ")}`;
    }),
    "",
    `**Computed by the build alone, where the answer is not a table: ${byBuild.length}.**`,
    "",
    ...byBuild.map(([fixture, one]) => `- ${keyOf(fixture, one)}`),
    "",
    `**Stated by the spec, computed by no source: ${stated.length}.**`,
    "",
    ...stated.map(([fixture, one]) => `- ${keyOf(fixture, one)}: ${waitsFor(one.params.waits!)}`),
    "",
    "What a declined reason means: `no identities` is a source that cannot ask as another identity, which is the embedded engine and the interpreter. The interpreter also declines a case in which it meets something it holds the spec not to decide (`UNSPECIFIED` and `INDETERMINATE` in `test/reference.ts`), and names it; none does today.",
    "",
  ];
}

/** The review sheet. A function of the fixtures, of sources.json and of reviewed.json, and of nothing else. */
export function render(sources: Sources, reviewed: Reviewed | null = readReviewed()): string {
  const now = asRead();
  /** Whether a table or a case is as the owner read it. */
  const read = (kind: "tables" | "cases", key: string): boolean => reviewed !== null && reviewed[kind][key] === now[kind][key];
  const unread = reviewed ? [...Object.keys(now.tables).filter((key) => !read("tables", key)).map((key) => `the table ${key}`), ...Object.keys(now.cases).filter((key) => !read("cases", key)).map((key) => `the case ${key}`)] : [];
  const banner = !reviewed
    ? [
        "> **Not reviewed.** The owner (@DevinRB) has not yet read these expected values. They were typed in by an agent,",
        "> worked out by hand from the rows, and are held to what the engines answer where an engine can answer.",
        "> Until the box of a case is ticked, in a pull request the owner approves, its rows are a draft and not fixture evidence in the sense of LAWS.md.",
      ]
    : [
        `> **Reviewed${unread.length ? " in part" : ""}.** The owner (${reviewed.by}) read these tables and expected values and approved them on ${reviewed.on} (decision ${reviewed.decision}).`,
        "> They were typed in by an agent, worked out by hand from the rows, and are held to what the engines answer where an engine can answer.",
        "> A ticked box is a case as the owner read it. A table or a case that changes after that waits for the owner again, and the tests fail until the review is renewed.",
        ...(unread.length ? [`> **Not yet read by the owner, ${unread.length}:** ${unread.join("; ")}.`] : []),
      ];
  const out: string[] = [
    "# The fixtures, for review",
    "",
    "<!-- Generated by `node tools/fixtures.ts review` from fixtures/*.ts, fixtures/sources.json and fixtures/reviewed.json. Do not edit by hand: change the fixture. -->",
    "",
    ...banner,
    "",
    "How to read a case. *Asks* is the question in plain words and the chain below it is the question in chdf, as the fixture has it.",
    "The table is the pinned answer, in order, as canonical text (contracts: `CanonicalText`): a time is its ticks, with the time of day beside it here; a decimal has all its places; NULL is NULL.",
    "*Computed* names the sources that answered the chain and agreed with every cell. *Stated* means no source can answer yet, and the rows are what the spec's rule gives when worked by hand.",
    "*Computed by the build alone* is a case whose answer is not a table, such as an error: the library gives it with no engine, and the test holds it to the rows.",
    reviewed ? "*Chosen* lists what the spec does not pin: each was a decision this sheet asked for, and the owner's review is the answer." : "*Chosen* lists what the spec does not pin: each is a decision this sheet asks for.",
    "",
    ...summary(sources),
  ];
  for (const fixture of fixtures) {
    const known = instants(fixture);
    const timed = (value: string | null): string => (value !== null && known.has(value) ? `${cell(value)}<br>${known.get(value)}` : cell(value));
    out.push(`## ${fixture.name}`, "", `Database \`${fixture.inputs.database}\`.`, "");
    for (const [name, table] of Object.entries(fixture.inputs.tables)) {
      const columns = Object.keys(table.columns);
      out.push(`### Table \`${name}\`: ${table.rows.length} rows`, "", ...(reviewed && !read("tables", `${fixture.name} / ${name}`) ? [`**${reviewed.tables[`${fixture.name} / ${name}`] === undefined ? "Added" : "Changed"} since the owner's review of ${reviewed.on}.**`, ""] : []), `| ${columns.join(" | ")} |`, `| ${columns.map(() => ":--").join(" | ")} |`, `| ${Object.values(table.columns).map((type) => `*${type.text}*`).join(" | ")} |`);
      out.push(...grid(columns, table.rows, (_, value) => timed(value)).slice(2), "");
      for (const c of table.constraints ?? []) out.push(`- Constraint \`${c.name}\`: ${c.kind === "check" ? "CHECK" : "ASSUME"} \`${c.expression}\``);
      if (table.constraints?.length) out.push("");
      if (table.why && table.key) {
        out.push(`Why each row is here:`, "");
        for (const row of table.rows) {
          const key = row[table.key];
          if (key != null && table.why[key]) out.push(`- \`${key}\`: ${table.why[key]}`);
        }
        out.push("");
      }
    }
    for (const [name, d] of Object.entries(fixture.inputs.dictionaries ?? {})) out.push(`Dictionary \`${name}\` over \`${d.source}\`: key \`${d.key[0]}\`, attributes ${d.attributes.map(([a]) => `\`${a}\``).join(", ")}.`, "");
    for (const p of fixture.inputs.policies ?? []) out.push(`Row policy \`${p.name}\` on \`${p.table}\`: the identity \`${p.identity}\` sees the rows where \`${p.using}\`. Every other identity sees every row.`, "");
    for (const [name, fact] of Object.entries(fixture.inputs.facts ?? {})) out.push(`Fact \`${name}\`: \`${JSON.stringify(fact)}\``, "");

    const computed = fixture.cases.filter((one) => one.params.waits === null);
    const byBuild = fixture.cases.filter(alone).length;
    out.push(`### Cases: ${computed.length} computed${byBuild ? ` (${byBuild} by the build alone)` : ""}, ${fixture.cases.length - computed.length} stated`, "");
    for (const one of fixture.cases) {
      const q = one.params;
      const columns = [...new Set(one.expected.flatMap((row) => Object.keys(row)))];
      const key = keyOf(fixture, one);
      const box = !reviewed ? "- [ ] reviewed" : read("cases", key) ? "- [x] reviewed" : `- [ ] reviewed: ${reviewed.cases[key] === undefined ? "added" : "changed"} since the owner's review of ${reviewed.on}`;
      out.push(`#### ${one.name}`, "", box, "", `*Asks:* ${q.asks}${q.as ? ` Asked as \`${q.as}\`.` : ""} *Rules:* ${q.rules.join(", ")}.`, "", "```ts", chainOf(one), "```", "");
      out.push(sourcesLine(fixture, one, sources));
      const under = (q.under ?? []).map((settings) => Object.entries(settings).map(([setting, value]) => `\`${setting} = ${value}\``).join(", ") || "the session as it is");
      if (under.length) out.push(`The same rows under each of: ${under.join("; ")}.`);
      out.push("", ...grid(columns, one.expected, (_, value) => timed(value)), "", `*Why:* ${q.why}`, "");
      if (q.chose?.length) out.push(read("cases", key) ? "*Chosen, and approved with the review:*" : "*Chosen, for the owner to decide:*", "", ...q.chose.map((choice) => `- ${choice}`), "");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "review") {
    writeFileSync(REVIEW, render(readSources()));
    console.log("fixtures/REVIEW.md rewritten.");
  } else if (command === "reviewed") {
    const said = (flag: string): string => {
      const value = rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined;
      if (!value) throw new Error("usage: node tools/fixtures.ts reviewed --by <who> --on <date> --decision <number>");
      return value;
    };
    const record: Reviewed = { by: said("--by"), on: said("--on"), decision: said("--decision"), ...asRead() };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(record.on) || !existsSync(new URL("decisions/", root)) || !/^\d{4}$/.test(record.decision)) throw new Error("--on takes a date, 2026-11-28, and --decision the number of the record that quotes the owner, 0044");
    writeFileSync(REVIEWED, `${JSON.stringify(record, null, 2)}\n`);
    writeFileSync(REVIEW, render(readSources(), record));
    console.log(`fixtures/reviewed.json: ${Object.keys(record.tables).length} tables and ${Object.keys(record.cases).length} cases, as ${record.by} read them on ${record.on}. fixtures/REVIEW.md rewritten.`);
  } else if (command === "draft" || command === "record") {
    // The engine is loaded only here: the sheet and the pins need none.
    const { Engine, profileName } = await import("../dogfood/engine.ts");
    const { engineSource, load, referenceSource } = await import("../test/fixtures.ts");
    const server = rest.includes("--server") ? (rest[rest.indexOf("--server") + 1] as Recorded | undefined) : undefined;
    if (command === "record" && (!server || !RECORDED.includes(server))) throw new Error(`--server takes one of ${RECORDED.join(", ")}`);
    let source = referenceSource;
    let version = "test/reference.ts";
    let profile = "";
    if (server !== "interpreter") {
      const db = new Engine();
      if (command === "record" && (server === "embedded") !== !db.target.url) throw new Error(server === "embedded" ? "The embedded engine is recorded with CHDF_ENGINE_URL unset." : `--server ${server} needs CHDF_ENGINE_URL.`);
      for (const fixture of fixtures) load(db, fixture.inputs);
      source = engineSource(db);
      version = db.version();
      profile = profileName(db.target.profile);
    }
    if (command === "draft") {
      for (const fixture of fixtures) {
        for (const one of fixture.cases) {
          const made = built(one.params);
          if ("refused" in made) {
            console.log(`\n${keyOf(fixture, one)}\n  waits: ${made.refused}`);
            continue;
          }
          for (const settings of one.params.under ?? [{}]) {
            const answered = source.rows(fixture.inputs, made.frame.toIR(), { fixture, case: one, plan: made.frame.toIR(), frame: made.frame, settings });
            console.log(`\n${keyOf(fixture, one)} ${JSON.stringify(settings)}\n${"declined" in answered ? `  declined: ${answered.declined}` : answered.map((row) => `  ${JSON.stringify(Object.values(row))}`).join("\n")}`);
          }
        }
      }
    } else {
      const verdict = check(source, fixtures);
      if (verdict.disagreed.length) {
        console.log(report(source, verdict));
        process.exit(1);
      }
      const bare = (what: string): string => what.replace(/ \[[^\]]*\]$/, "");
      const agreed = new Set(verdict.agreed.map(bare));
      const declined = new Map(verdict.declined.map(({ what, why }) => [bare(what), why]));
      const before = readSources();
      const next: Record<string, Sources[string]> = {};
      for (const fixture of fixtures) {
        for (const one of fixture.cases) {
          const key = keyOf(fixture, one);
          if (!asked(one)) continue;
          const pin = pinOf(one);
          const kept = before[key]?.pin === pin ? before[key]! : { pin };
          const was = kept[server!];
          const had = was && "version" in was && was.version === version ? was.profiles : [];
          // A case declined under any profile is declined: a decline is never overwritten by an agreement elsewhere.
          next[key] = declined.has(key) ? { ...kept, [server!]: { declined: declined.get(key)! } } : agreed.has(key) ? { ...kept, [server!]: { version, profiles: [...new Set([...had, ...(profile ? [profile] : [])])].sort() } } : kept;
        }
      }
      writeFileSync(SOURCES, `${JSON.stringify(next, null, 2)}\n`);
      console.log(`${source.name}${profile ? ` [${profile}]` : ""} agreed on ${verdict.agreed.length}, declined ${verdict.declined.length}; ${verdict.waiting.length} cases wait. fixtures/sources.json updated.`);
    }
  } else {
    throw new Error("usage: node tools/fixtures.ts draft | record --server <id> | review | reviewed --by <who> --on <date> --decision <number>");
  }
}
