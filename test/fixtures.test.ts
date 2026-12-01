// The fixtures of spec §14 (fixtures/): each loads on the engine from its own
// declaration, and every answer the build can compute is the pinned one.
//
// The owner read every table and every case on 2026-11-28 and approved them
// (decision 0044; fixtures/reviewed.json holds each as it was read). The names of
// these tests still do not begin with a law or rule id. A test named
// `S5 [fixture]: …` claims fixture evidence for a rule, and which test claims
// which rule from these cases is the move decision 0024 describes, with the end
// of LAWS.md's temporary reading of `fixture`: issue #178.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { alone, asked, built, check, discovery, fixtures, market, report, type Source } from "../fixtures/index.ts";
import { ChdfError, canonicalize, loadPlan } from "../src/index.ts";
import { asRead, keyOf, pinOf, readReviewed, readSources, render, REVIEW, sinceReview } from "../tools/fixtures.ts";
import { COMMITTED, asCommitted, committed, pull } from "../tools/pull.ts";
import { canonicalRows, engineSource, fromReference, hasAccess, load, referenceSource, toCanonical, toEngine } from "./fixtures.ts";
import { fromCanonical, parseType } from "./reference.ts";

const db = new Engine();
for (const fixture of fixtures) load(db, fixture.inputs);
const engine = engineSource(db);

const sorted = <T>(rows: readonly T[]): string[] => rows.map((row) => JSON.stringify(Object.entries(row as object).sort(([a], [b]) => (a < b ? -1 : 1)))).sort();

test("fixtures: each loads on the engine from its own declaration, and the engine holds the rows it declares", () => {
  for (const { name, inputs } of fixtures) {
    for (const [table, declared] of Object.entries(inputs.tables)) {
      const columns = Object.keys(declared.columns).map((column) => "`" + column + "`").join(", ");
      const held = canonicalRows(db, `SELECT ${columns} FROM \`${inputs.database}\`.\`${table}\``, {});
      assert.deepEqual(sorted(held), sorted(declared.rows), `${name}: ${table}`);
      // The constraints are the declared ones, in the server's own words.
      const constraints = db.query("SELECT name, lower(toString(type)) AS kind, expression FROM system.constraints WHERE database = {database:String} AND table = {table:String}", { database: inputs.database, table });
      assert.deepEqual(sorted(constraints), sorted(declared.constraints ?? []), `${name}: the constraints of ${table}`);
    }
    for (const [dictionary, d] of Object.entries(inputs.dictionaries ?? {})) {
      const read = db.query(`SELECT ${[d.key, ...d.attributes].map(([column]) => `toString(\`${column}\`) AS \`${column}\``).join(", ")} FROM \`${inputs.database}\`.\`${dictionary}\``);
      assert.deepEqual(sorted(read), sorted(inputs.tables[d.source]!.rows), `${name}: the dictionary ${dictionary}`);
    }
    // Identities and row policies exist where the engine has access management, which the embedded one does not.
    if (hasAccess(db)) {
      const policies = db.query("SELECT count() AS n FROM system.row_policies WHERE database = {database:String}", { database: inputs.database })[0]?.["n"];
      const tables = new Set((inputs.policies ?? []).map((p) => p.table)).size;
      assert.equal(policies, String((inputs.policies ?? []).length + tables), `${name}: one policy as declared, and one per table for everyone else`);
    }
  }
});

test("fixtures: the snapshot of the discovery database is what a pull of the engine gives", () => {
  // fixtures/discovery.snapshot.json, which the stale-snapshot case is built from: the same as a fresh pull but for
  // the server's version, which says what it was pulled from. So the constraints in it are the server's own text.
  const snapshot = committed(COMMITTED.discovery);
  const fresh = pull(db, [discovery.inputs.database], { pulledAt: snapshot.pulledAt, stats: false });
  assert.deepEqual(asCommitted(fresh, snapshot), snapshot, "fixtures/discovery.snapshot.json is stale. Run: node tools/pull.ts");
});

test("fixtures: every answer the build can compute is the pinned one, on the engine and under each profile of the case", () => {
  const verdict = check(engine, fixtures);
  assert.equal(report(engine, verdict), "");
  // A case asked as another identity is answered where the engine has identities, and is declined, not passed, where it has none.
  const identities = fixtures.flatMap((fixture) => fixture.cases.filter((one) => asked(one) && one.params.as !== undefined).map((one) => keyOf(fixture, one)));
  assert.ok(identities.length > 0);
  assert.deepEqual(verdict.declined, hasAccess(db) ? [] : identities.map((what) => ({ what, why: "no identities" })));
  const computed = fixtures.flatMap((fixture) => fixture.cases.filter(asked).flatMap((one) => (one.params.under ?? [{}]).map(() => keyOf(fixture, one))));
  assert.equal(verdict.agreed.length + verdict.declined.length, computed.length);
  assert.ok(verdict.agreed.length >= 25, "the engine answered, and was compared");
});

test("fixtures: the reference interpreter answers the pinned rows from the tables and the plan alone, or declines by name", () => {
  // The second caller of `check` (issue #34): no SQL, no engine, no code of the compiler.
  const verdict = check(referenceSource, fixtures);
  assert.equal(report(referenceSource, verdict), "");
  // What it declines is listed here, so that a decline is seen and never mistaken for agreement. Each is recorded
  // in fixtures/sources.json and shown in REVIEW.md: the one asked as another identity. The two cases that sort by an
  // Enum, which it declined while issue #110 held that order open, it answers now (decision 0036).
  assert.deepEqual(verdict.declined, [
    { what: "discovery / region, counted by the restricted identity", why: "no identities" },
  ]);
  // 29 until decision 0045 lowered the numerics: the decimal quotients, with the one just below a tie, and the whole division by zero.
  // 31 until the join was lowered (decision 0050): the left join to venues, asked under each value of join_use_nulls.
  // 34 since T2 lowered resample() (decision 0085): one-second buckets.
  // 35 since T4 lowered latestBy() (decision 0086): the latest quote of each symbol.
  // 36 since T3e lowered roll() over time (decision 0087): a rolling quantity.
  // 42 since J2 lowered asofJoin() (decision 0089): the three as-of join cases, each under both values of join_use_nulls.
  assert.equal(verdict.agreed.length, 42);
  // What is recorded of it is what it does now.
  const sources = readSources();
  for (const fixture of fixtures) {
    for (const one of fixture.cases.filter(asked)) {
      const key = keyOf(fixture, one);
      const refused: { readonly why: string } | undefined = verdict.declined.find(({ what }) => what === key);
      const recorded = sources[key]?.["interpreter"];
      assert.deepEqual(recorded && "declined" in recorded ? recorded.declined : recorded ? "agreed" : "not recorded", refused ? refused.why : "agreed", `${key}: run node tools/fixtures.ts record --server interpreter`);
    }
  }
  // Canonical text goes into the interpreter and comes back as itself, for every cell the fixtures hold.
  for (const { inputs } of fixtures) {
    for (const table of Object.values(inputs.tables)) {
      for (const [column, type] of Object.entries(table.columns)) {
        const ty = parseType(type.text);
        for (const row of table.rows) assert.equal(fromReference(fromCanonical(row[column] ?? null, ty), ty), row[column] ?? null, `${column} ${type.text}`);
      }
    }
  }
  assert.equal(fromReference(-0, parseType("Float64")), "-0");
  assert.equal(fromReference(-125013n, parseType("Decimal(18, 4)")), "-12.5013");
  assert.equal(fromReference(500n, parseType("Decimal(18, 4)")), "0.0500");
});

test("fixtures: a case is computed, or it waits for a member or a lowering this build refuses by name, and every plan survives the wire", () => {
  const loads = (what: string, plan: Parameters<typeof canonicalize>[0]): void => assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan), what);
  const kinds = { member: 0, lowering: 0, alone: 0 };
  for (const fixture of fixtures) {
    for (const one of fixture.cases) {
      const what = keyOf(fixture, one);
      const waits = one.params.waits;
      if (alone(one)) {
        // Its answer is not a table: the build gives it with no engine, and it is held to the stated rows here.
        // No source is asked, because there is no plan to hand one, and none is recorded as having agreed.
        kinds.alone++;
        assert.deepEqual(one.params.flatten!(one.params.build), one.expected, what);
        assert.equal(readSources()[what], undefined, `${what} is answered by the build alone, and fixtures/sources.json records a source for it`);
      } else {
        const made = built(one.params);
        if (waits === null) {
          assert.ok("frame" in made, `${what} does not build: ${"refused" in made ? made.refused : ""}`);
          // The plan is all a second source is given: it is data, and loads as itself (L11).
          const plan = made.frame.toIR();
          loads(what, plan);
          // Ordered rows are compared in order, so every computed case of more than one row ends in a sort.
          if (one.expected.length > 1) assert.equal((plan.root as { kind: string }).kind, "sort", `${what} has no order`);
        } else if ("member" in waits) {
          // The member refuses when called, so there is no plan. When it is built this fails, and the case is restated:
          // as waiting for a lowering if `sql()` then refuses, or as computed.
          kinds.member++;
          assert.ok("refused" in made, `${what} waits for ${waits.member}, and its chain now builds: restate what it waits for, or set \`waits: null\`, record the sources and regenerate REVIEW.md`);
          assert.match(made.code, /^E-(CAPABILITY|OFFLINE)$/, `${what}: ${made.refused}`);
          assert.ok(made.refused.includes(waits.member), `${what} waits for ${waits.member}, and the refusal is: ${made.refused}`);
        } else {
          // The chain builds a plan, which is data like any other, and `sql()` refuses it by name (decision 0025).
          // The moment `sql()` answers, the case can be computed and this fails until it is.
          kinds.lowering++;
          assert.ok("frame" in made, `${what} is recorded as building a plan, and its chain refuses: ${"refused" in made ? made.refused : ""}`);
          loads(what, made.frame.toIR());
          let refusal: unknown;
          try {
            made.frame.sql();
          } catch (error) {
            refusal = error;
          }
          assert.ok(refusal instanceof ChdfError, `${what} waits for the lowering of ${waits.lowering}, and sql() now compiles it: set \`waits: null\`, hold every source to its rows (node tools/fixtures.ts record) and regenerate REVIEW.md`);
          assert.equal(refusal.code, "E-CAPABILITY", `${what}: ${refusal.message}`);
          assert.ok(refusal.message.includes(`Compiling ${waits.lowering}`), `${what} waits for the lowering of ${waits.lowering}, and the refusal is: ${refusal.message}`);
          // No other source answers it either: the interpreter does not know the verb, and says so.
          assert.throws(() => referenceSource.rows(fixture.inputs, made.frame.toIR(), { fixture, case: one, plan: made.frame.toIR(), frame: made.frame, settings: {} }), /the reference interpreter does not know/, what);
        }
      }
      assert.ok(one.params.rules.length > 0 && one.params.rules.every((rule) => /^[LS]\d+$/.test(rule)), `${what} names the laws and rules it is here for`);
      for (const row of one.expected) for (const value of Object.values(row)) assert.ok(value === null || typeof value === "string", `${what}: an expected cell is canonical text or NULL`);
    }
    assert.equal(new Set(fixture.cases.map((one) => one.name)).size, fixture.cases.length, `${fixture.name}: case names are distinct`);
  }
  // Two cases moved from waiting for a member to waiting for its lowering when `roll()` and `mod()` were built (decision 0037),
  // and two are computed since decision 0045: the decimal quotients, which waited for a member, and the whole division by zero,
  // which waited for a lowering. The left join to venues is computed since decision 0050, the domains info() reports by the
  // build alone since decision 0054, the constraints since decision 0077 (connect() built), one-second buckets since decision 0085 (T2),
  // the latest quote of each symbol since decision 0086 (T4), a rolling quantity since decision 0087 (T3e),
  // and the three as-of join cases since decision 0089 (J2).
  assert.deepEqual(kinds, { member: 3, lowering: 0, alone: 3 });
  assert.deepEqual(check(engine, fixtures).alone, ["discovery / info(): the domains", "discovery / the constraints, as the catalog shows them", "discovery / a stale snapshot"]);
});

test("fixtures: check() passes a source that answers the pinned rows and no other", () => {
  const honest: Source = { name: "the pinned rows", rows: (_inputs, _plan, question) => question.case.expected };
  const cases = fixtures.flatMap((fixture) => fixture.cases);
  const computed = cases.filter(asked);
  const questions = computed.reduce((n, one) => n + (one.params.under ?? [{}]).length, 0);
  const good = check(honest, fixtures);
  assert.deepEqual([good.agreed.length, good.disagreed.length, good.declined.length, good.waiting.length + good.alone.length], [questions, 0, 0, cases.length - computed.length]);
  // A source is handed the fixture's tables and the plan, and nothing it has to compile.
  const seen: Source = {
    name: "a reader",
    rows(inputs, plan, question) {
      assert.equal(inputs, question.fixture.inputs);
      assert.equal(typeof plan.irVersion, "string");
      return question.case.expected;
    },
  };
  assert.equal(check(seen, fixtures).disagreed.length, 0);

  const wrong = (name: string, change: (rows: readonly Record<string, string | null>[]) => readonly Record<string, string | null>[]): [number, number] => {
    const verdict = check({ name, rows: (_inputs, _plan, question) => change(question.case.expected) }, [market]);
    return [verdict.disagreed.length, verdict.declined.length];
  };
  const marketAsked = market.cases.filter((one) => one.params.waits === null).reduce((n, one) => n + (one.params.under ?? [{}]).length, 0);
  // One cell, one row more or fewer, another order, another column, a number for its text: each is a disagreement on every case it touches.
  assert.deepEqual(wrong("a cell off", (rows) => rows.map((row, i) => (i ? row : Object.fromEntries(Object.entries(row).map(([k, v], j) => [k, j ? v : `${v}x`]))))), [marketAsked, 0]);
  assert.deepEqual(wrong("a row short", (rows) => rows.slice(1)), [marketAsked, 0]);
  assert.deepEqual(wrong("a row over", (rows) => [...rows, rows[0]!]), [marketAsked, 0]);
  assert.deepEqual(wrong("a column over", (rows) => rows.map((row) => ({ ...row, extra: null }))), [marketAsked, 0]);
  assert.deepEqual(wrong("NULL for a value", (rows) => rows.map((row) => Object.fromEntries(Object.keys(row).map((k) => [k, null])))), [marketAsked, 0]);
  assert.ok(wrong("a number for its text", (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v !== null && /^\d+$/.test(v) ? (Number(v) as unknown as string) : v]))))[0] > 10);
  const reversed = check({ name: "reversed", rows: (_inputs, _plan, question) => [...question.case.expected].reverse() }, [market]);
  assert.equal(reversed.disagreed.length, market.cases.filter((one) => one.params.waits === null && one.expected.length > 1).reduce((n, one) => n + (one.params.under ?? [{}]).length, 0));
  // A source that cannot answer, and one that fails, are never agreement.
  assert.deepEqual(wrong("declines", () => ({ declined: "will not" }) as never), [0, marketAsked]);
  const failing = check({ name: "fails", rows: () => { throw new Error("no"); } }, [market]);
  assert.deepEqual([failing.agreed.length, failing.disagreed.length], [0, marketAsked]);
});

test("fixtures: the trade and quote fixture holds what spec §14 names", () => {
  const { trades, quotes } = market.inputs.tables;
  const names = trades!.rows.map((row) => row["name"]);
  assert.equal(names.length, 14, "12 named trades and 2 boundary exclusions");
  assert.equal(new Set(names).size, 14);
  assert.deepEqual(Object.keys(trades!.why ?? {}).sort(), [...names].sort(), "every trade says why it is here");
  // The 2 boundary exclusions are the trades no as-of case matches; the 12 named are the rows of the inner join.
  const cases = Object.fromEntries(market.cases.map((one) => [one.name, one.expected]));
  const unmatched = cases["as-of join, exact matches allowed"]!.filter((row) => row["bid"] === null).map((row) => row["name"]);
  assert.deepEqual(unmatched, ["before_first_quote", "stale"]);
  assert.equal(cases["as-of join, matched trades only"]!.length, 12);
  // The four cases added to the lab.
  const key = (row: Record<string, string | null>): string => `${row["symbol"]} ${row["ts"]} ${row["seq"]}`;
  assert.equal(quotes!.rows.length - new Set(quotes!.rows.map(key)).size, 1, "a duplicate (symbol, time, sequence)");
  assert.ok(quotes!.rows.some((row) => BigInt(row["seq"]!) > 2n ** 53n), "a sequence above 2^53");
  assert.ok([...trades!.rows, ...quotes!.rows].some((row) => BigInt(row["ts"]!) % 1_000_000n !== 0n), "sub-millisecond timestamps");
  // A quotient just below a rounding tie at four places: its fifth place is 4 and the places after it are 9s.
  const late = trades!.rows.find((row) => row["name"] === "late")!;
  const places = (BigInt(late["price"]!.replace(".", "")) * 10n ** 8n) / BigInt(late["qty"]!);
  assert.match(String(places % 10n ** 8n).padStart(8, "0"), /^499/, `${late["price"]} / ${late["qty"]}`);
});

test("fixtures: canonical text goes to the engine and comes back as itself", () => {
  const ns = "DateTime64(9, 'UTC')";
  assert.equal(toEngine("1791210602000000499", ns), "1791210602.000000499");
  assert.equal(toCanonical("2026-10-05 14:30:02.000000499", ns), "1791210602000000499");
  assert.equal(toCanonical("2026-10-05 14:30:00", "DateTime('UTC')"), "1791210600");
  assert.equal(toCanonical("1970-01-01 00:00:00.000000007", `Nullable(${ns})`), "7");
  assert.throws(() => toCanonical("2026-10-05 14:30:00.000", "DateTime64(3)"), /UTC/);
  assert.equal(toCanonical("100.01", "Nullable(Decimal(18, 4))"), "100.0100");
  assert.equal(toCanonical("-12.5", "Decimal(38, 4)"), "-12.5000");
  assert.equal(toCanonical("0", "Decimal(38, 4)"), "0.0000");
  assert.equal(toCanonical("nan", "Nullable(Float64)"), "NaN");
  assert.equal(toCanonical("-inf", "Float64"), "-Infinity");
  assert.equal(toCanonical("1e21", "Float64"), "1e+21");
  assert.equal(toEngine("NaN", "Nullable(Float64)"), "nan");
  assert.equal(toCanonical(null, "Nullable(String)"), null);
  assert.equal(toCanonical("SPY", "LowCardinality(String)"), "SPY");
  assert.throws(() => toCanonical("[1]", "Array(UInt8)"), /no canonical text/);
});

test("fixtures: the review sheet is the fixtures, and a recorded agreement is of the case as it is", () => {
  const sources = readSources();
  assert.equal(readFileSync(REVIEW, "utf8"), render(sources), "fixtures/REVIEW.md is stale. Run: node tools/fixtures.ts review");
  const computed = new Map(fixtures.flatMap((fixture) => fixture.cases.filter(asked).map((one) => [keyOf(fixture, one), one] as const)));
  for (const [key, record] of Object.entries(sources)) {
    const one = computed.get(key);
    assert.ok(one, `fixtures/sources.json records "${key}", which is not a computed case`);
    assert.equal(record.pin, pinOf(one), `"${key}" has changed since its sources agreed. Run: node tools/fixtures.ts record --server <id>, on each`);
  }
  // The owner's review is of each table and each case as it was read (decision 0044). People own the expected values (spec §14):
  // one that is no longer as the owner read it waits for the owner again, and this fails until the review is renewed.
  const reviewed = readReviewed();
  assert.ok(reviewed, "fixtures/reviewed.json records the owner's review");
  assert.deepEqual(sinceReview(reviewed), [], `since ${reviewed.by} read the fixtures on ${reviewed.on}. A change to what was reviewed waits for the owner (AGENTS.md). When the owner has read it again: node tools/fixtures.ts reviewed`);
  assert.match(readFileSync(REVIEW, "utf8"), new RegExp(`\\*\\*Reviewed(?: in part)?\\.\\*\\* The owner \\(${reviewed.by}\\) read these tables and expected values and approved them on ${reviewed.on} \\(decision ${reviewed.decision}\\)`));
  // A change is seen, and so is a case that goes: of a table's row, of an expected cell, of the chain as written.
  const now = asRead();
  const [table] = Object.keys(now.tables);
  const [one] = Object.keys(now.cases);
  assert.deepEqual(sinceReview(reviewed, { tables: { ...now.tables, [table!]: "0" }, cases: now.cases }), [`the table "${table}" has changed`]);
  assert.deepEqual(sinceReview(reviewed, { tables: now.tables, cases: Object.fromEntries(Object.entries(now.cases).slice(1)) }), [`the case "${one}" is gone`]);
  // One added since is not a failure: the sheet shows it as not read, and the box of every other case stays ticked.
  assert.deepEqual(sinceReview(reviewed, { tables: now.tables, cases: { ...now.cases, "trades and quotes / a new case": "0" } }), []);
  const partly = render(sources, { ...reviewed, cases: Object.fromEntries(Object.entries(reviewed.cases).slice(1)) });
  assert.match(partly, /\*\*Reviewed in part\.\*\*/);
  assert.match(partly, new RegExp(`- \\[ \\] reviewed: added since the owner's review of ${reviewed.on}`));
  assert.equal(partly.split("- [x] reviewed").length - 1, Object.keys(now.cases).length - 1);
  assert.match(render(sources, null), /\*\*Not reviewed\.\*\*/);
});
