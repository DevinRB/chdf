// Semantic fixture suite (spec §14, fixtures/): loads fixture schemas into
// ClickHouse, verifies computed cases against pinned expected rows on both the
// engine and the reference interpreter, and guards owner-reviewed fixtures (decision 0044).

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

test("fixtures: all fixture tables, constraints, dictionaries, and row policies load accurately into ClickHouse", () => {
  for (const { name, inputs } of fixtures) {
    for (const [table, declared] of Object.entries(inputs.tables)) {
      const columns = Object.keys(declared.columns).map((column) => "`" + column + "`").join(", ");
      const held = canonicalRows(db, `SELECT ${columns} FROM \`${inputs.database}\`.\`${table}\``, {});
      assert.deepEqual(sorted(held), sorted(declared.rows), `${name}: ${table}`);
      // Verify constraints reported by system.constraints match declarations.
      const constraints = db.query("SELECT name, lower(toString(type)) AS kind, expression FROM system.constraints WHERE database = {database:String} AND table = {table:String}", { database: inputs.database, table });
      assert.deepEqual(sorted(constraints), sorted(declared.constraints ?? []), `${name}: constraints of ${table}`);
    }
    for (const [dictionary, d] of Object.entries(inputs.dictionaries ?? {})) {
      const read = db.query(`SELECT ${[d.key, ...d.attributes].map(([column]) => `toString(\`${column}\`) AS \`${column}\``).join(", ")} FROM \`${inputs.database}\`.\`${dictionary}\``);
      assert.deepEqual(sorted(read), sorted(inputs.tables[d.source]!.rows), `${name}: dictionary ${dictionary}`);
    }
    // Row policies are created on servers with access control (not supported in embedded chdb).
    if (hasAccess(db)) {
      const policies = db.query("SELECT count() AS n FROM system.row_policies WHERE database = {database:String}", { database: inputs.database })[0]?.["n"];
      const tables = new Set((inputs.policies ?? []).map((p) => p.table)).size;
      assert.equal(policies, String((inputs.policies ?? []).length + tables), `${name}: expected one declared policy plus one default per table`);
    }
  }
});

test("fixtures: committed discovery.snapshot.json matches a fresh pull from the engine", () => {
  const snapshot = committed(COMMITTED.discovery);
  const fresh = pull(db, [discovery.inputs.database], { pulledAt: snapshot.pulledAt, stats: false });
  assert.deepEqual(asCommitted(fresh, snapshot), snapshot, "fixtures/discovery.snapshot.json is stale. Run: node tools/pull.ts");
});

const FIXTURE_EVIDENCE_RULES = [
  "L14", "S1", "S2", "S3", "S4", "S5", "S6", "S8", "S9", "S10",
  "S11", "S13", "S14", "S15", "S16", "S17", "S20", "S23", "S24", "S25",
] as const;

test("L14, S1, S2, S3, S4, S5, S6, S8, S9, S10, S11, S13, S14, S15, S16, S17, S20, S23, S24, S25 [fixture]: engine results match owner-reviewed expected rows across all computed cases and profiles (decision 0102)", () => {
  const verdict = check(engine, fixtures);
  assert.equal(report(engine, verdict), "");
  // Cases requiring user identities run on servers with access control and are explicitly declined on embedded chdb.
  const identities = fixtures.flatMap((fixture) => fixture.cases.filter((one) => asked(one) && one.params.as !== undefined).map((one) => keyOf(fixture, one)));
  assert.ok(identities.length > 0);
  assert.deepEqual(verdict.declined, hasAccess(db) ? [] : identities.map((what) => ({ what, why: "no identities" })));
  const computed = fixtures.flatMap((fixture) => fixture.cases.filter(asked).flatMap((one) => (one.params.under ?? [{}]).map(() => keyOf(fixture, one))));
  assert.equal(verdict.agreed.length + verdict.declined.length, computed.length);
  assert.ok(verdict.agreed.length >= 25, "engine must evaluate and verify fixture cases");
  // Verify every rule claimed above is backed by an owner-reviewed, agreed fixture case (excluding L5 wire and L9 matrix).
  const reviewed = readReviewed();
  const now = asRead();
  assert.ok(reviewed, "fixtures/reviewed.json must exist before fixtures/ claims [fixture] evidence");
  const agreedKeys = new Set(verdict.agreed.map((what) => what.replace(/ \[[^\]]+\]$/, "")));
  const backed = new Set<string>();
  for (const fixture of fixtures) {
    for (const one of fixture.cases.filter(asked)) {
      const key = keyOf(fixture, one);
      if (reviewed.cases[key] === now.cases[key] && agreedKeys.has(key)) {
        for (const rule of one.params.rules) if (rule !== "L5" && rule !== "L9") backed.add(rule);
      }
    }
  }
  for (const rule of FIXTURE_EVIDENCE_RULES) assert.ok(backed.has(rule), `claimed rule ${rule} lacks an owner-reviewed agreed case in fixtures/`);
});

test("fixtures: reference interpreter matches pinned rows or explicitly declines unsupported cases", () => {
  // Independent evaluation from tables + IR plan without SQL compilation (#34).
  const verdict = check(referenceSource, fixtures);
  assert.equal(report(referenceSource, verdict), "");
  // Declined cases are pinned explicitly so unsupported cases are never mistaken for passes.
  assert.deepEqual(verdict.declined, [
    { what: "discovery / region, counted by the restricted identity", why: "no identities" },
  ]);
  // 42 computed cases verified (includes numerics 0045, joins 0050, resample 0085, latestBy 0086, roll time 0087, asofJoin 0089).
  assert.equal(verdict.agreed.length, 42);
  // Recorded status in fixtures/sources.json must match current interpreter behavior.
  const sources = readSources();
  for (const fixture of fixtures) {
    for (const one of fixture.cases.filter(asked)) {
      const key = keyOf(fixture, one);
      const refused: { readonly why: string } | undefined = verdict.declined.find(({ what }) => what === key);
      const recorded = sources[key]?.["interpreter"];
      assert.deepEqual(recorded && "declined" in recorded ? recorded.declined : recorded ? "agreed" : "not recorded", refused ? refused.why : "agreed", `${key}: run node tools/fixtures.ts record --server interpreter`);
    }
  }
  // Canonical text round-trips cleanly through the reference interpreter value codecs.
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

test("fixtures: every case is computed, answered offline, or blocked by a named capability/lowering refusal, and plans round-trip cleanly", () => {
  const loads = (what: string, plan: Parameters<typeof canonicalize>[0]): void => assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan), what);
  const kinds = { member: 0, lowering: 0, alone: 0 };
  for (const fixture of fixtures) {
    for (const one of fixture.cases) {
      const what = keyOf(fixture, one);
      const waits = one.params.waits;
      if (alone(one)) {
        // Offline cases return non-table answers directly from the client without a server source.
        kinds.alone++;
        assert.deepEqual(one.params.flatten!(one.params.build), one.expected, what);
        assert.equal(readSources()[what], undefined, `${what} runs offline and must not have a server entry in fixtures/sources.json`);
      } else {
        const made = built(one.params);
        if (waits === null) {
          assert.ok("frame" in made, `${what} failed to build: ${"refused" in made ? made.refused : ""}`);
          // Every computed plan must round-trip through safe loadPlan() (L11).
          const plan = made.frame.toIR();
          loads(what, plan);
          // Multi-row cases must end in an explicit sort so row comparison is deterministic.
          if (one.expected.length > 1) assert.equal((plan.root as { kind: string }).kind, "sort", `${what} must end with sortBy()`);
        } else if ("member" in waits) {
          // Case waiting on an unbuilt member must fail with E-CAPABILITY or E-OFFLINE naming it.
          kinds.member++;
          assert.ok("refused" in made, `${what} waited for ${waits.member} but now builds: update waits or set \`waits: null\`, record sources, and regenerate REVIEW.md`);
          assert.match(made.code, /^E-(CAPABILITY|OFFLINE)$/, `${what}: ${made.refused}`);
          assert.ok(made.refused.includes(waits.member), `${what} waited for ${waits.member}, got: ${made.refused}`);
        } else {
          // Case waiting on a lowering must build valid IR and fail sql() with E-CAPABILITY.
          kinds.lowering++;
          assert.ok("frame" in made, `${what} expected valid IR plan, but build failed: ${"refused" in made ? made.refused : ""}`);
          loads(what, made.frame.toIR());
          let refusal: unknown;
          try {
            made.frame.sql();
          } catch (error) {
            refusal = error;
          }
          assert.ok(refusal instanceof ChdfError, `${what} waited for lowering of ${waits.lowering} but now compiles: set \`waits: null\`, record sources, and regenerate REVIEW.md`);
          assert.equal(refusal.code, "E-CAPABILITY", `${what}: ${refusal.message}`);
          assert.ok(refusal.message.includes(`Compiling ${waits.lowering}`), `${what} waited for lowering of ${waits.lowering}, got: ${refusal.message}`);
          // Reference interpreter must also report the unimplemented verb explicitly.
          assert.throws(() => referenceSource.rows(fixture.inputs, made.frame.toIR(), { fixture, case: one, plan: made.frame.toIR(), frame: made.frame, settings: {} }), /the reference interpreter does not know/, what);
        }
      }
      assert.ok(one.params.rules.length > 0 && one.params.rules.every((rule) => /^[LS]\d+$/.test(rule)), `${what} must cite valid law/rule IDs`);
      for (const row of one.expected) for (const value of Object.values(row)) assert.ok(value === null || typeof value === "string", `${what}: expected cell must be canonical string or null`);
    }
    assert.equal(new Set(fixture.cases.map((one) => one.name)).size, fixture.cases.length, `${fixture.name}: duplicate case name`);
  }
  assert.deepEqual(kinds, { member: 3, lowering: 0, alone: 3 });
  assert.deepEqual(check(engine, fixtures).alone, ["discovery / info(): the domains", "discovery / the constraints, as the catalog shows them", "discovery / a stale snapshot"]);
});

test("fixtures: check() accepts exact pinned rows and detects value, row-count, column, order, and type mismatches", () => {
  const honest: Source = { name: "pinned rows", rows: (_inputs, _plan, question) => question.case.expected };
  const cases = fixtures.flatMap((fixture) => fixture.cases);
  const computed = cases.filter(asked);
  const questions = computed.reduce((n, one) => n + (one.params.under ?? [{}]).length, 0);
  const good = check(honest, fixtures);
  assert.deepEqual([good.agreed.length, good.disagreed.length, good.declined.length, good.waiting.length + good.alone.length], [questions, 0, 0, cases.length - computed.length]);
  // Verify check() passes fixture inputs and parsed IR plan to sources.
  const seen: Source = {
    name: "reader",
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
  // Mutations of cell value, row count, column set, nullability, JS type, and ordering must all fail.
  assert.deepEqual(wrong("cell mismatch", (rows) => rows.map((row, i) => (i ? row : Object.fromEntries(Object.entries(row).map(([k, v], j) => [k, j ? v : `${v}x`]))))), [marketAsked, 0]);
  assert.deepEqual(wrong("missing row", (rows) => rows.slice(1)), [marketAsked, 0]);
  assert.deepEqual(wrong("extra row", (rows) => [...rows, rows[0]!]), [marketAsked, 0]);
  assert.deepEqual(wrong("extra column", (rows) => rows.map((row) => ({ ...row, extra: null }))), [marketAsked, 0]);
  assert.deepEqual(wrong("null instead of value", (rows) => rows.map((row) => Object.fromEntries(Object.keys(row).map((k) => [k, null])))), [marketAsked, 0]);
  assert.ok(wrong("number instead of string", (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v !== null && /^\d+$/.test(v) ? (Number(v) as unknown as string) : v]))))[0] > 10);
  const reversed = check({ name: "reversed", rows: (_inputs, _plan, question) => [...question.case.expected].reverse() }, [market]);
  assert.equal(reversed.disagreed.length, market.cases.filter((one) => one.params.waits === null && one.expected.length > 1).reduce((n, one) => n + (one.params.under ?? [{}]).length, 0));
  // Declined and throwing sources never count as agreement.
  assert.deepEqual(wrong("declines", () => ({ declined: "will not" }) as never), [0, marketAsked]);
  const failing = check({ name: "throws", rows: () => { throw new Error("no"); } }, [market]);
  assert.deepEqual([failing.agreed.length, failing.disagreed.length], [0, marketAsked]);
});

test("fixtures: market trades/quotes fixture satisfies spec §14 edge-case requirements", () => {
  const { trades, quotes } = market.inputs.tables;
  const names = trades!.rows.map((row) => row["name"]);
  assert.equal(names.length, 14, "expected 12 named trades plus 2 boundary exclusions");
  assert.equal(new Set(names).size, 14);
  assert.deepEqual(Object.keys(trades!.why ?? {}).sort(), [...names].sort(), "every trade must document why it exists");
  // Verify boundary exclusions remain unmatched in left as-of join and omitted from inner as-of join.
  const cases = Object.fromEntries(market.cases.map((one) => [one.name, one.expected]));
  const unmatched = cases["as-of join, exact matches allowed"]!.filter((row) => row["bid"] === null).map((row) => row["name"]);
  assert.deepEqual(unmatched, ["before_first_quote", "stale"]);
  assert.equal(cases["as-of join, matched trades only"]!.length, 12);
  // Verify precision, tie-break, and rounding-tie edge cases.
  const key = (row: Record<string, string | null>): string => `${row["symbol"]} ${row["ts"]} ${row["seq"]}`;
  assert.equal(quotes!.rows.length - new Set(quotes!.rows.map(key)).size, 1, "must include one duplicate (symbol, ts, seq) quote");
  assert.ok(quotes!.rows.some((row) => BigInt(row["seq"]!) > 2n ** 53n), "must include sequence > 2^53");
  assert.ok([...trades!.rows, ...quotes!.rows].some((row) => BigInt(row["ts"]!) % 1_000_000n !== 0n), "must include sub-millisecond timestamps");
  // Trade `late` yields a quotient just below a half-way rounding tie at scale 4 (.xxxx499...).
  const late = trades!.rows.find((row) => row["name"] === "late")!;
  const places = (BigInt(late["price"]!.replace(".", "")) * 10n ** 8n) / BigInt(late["qty"]!);
  assert.match(String(places % 10n ** 8n).padStart(8, "0"), /^499/, `${late["price"]} / ${late["qty"]}`);
});

test("fixtures: canonical text conversion round-trips cleanly between ClickHouse and JS", () => {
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

test("fixtures: REVIEW.md, sources.json, and reviewed.json match current fixtures and detect modifications", () => {
  const sources = readSources();
  assert.equal(readFileSync(REVIEW, "utf8"), render(sources), "fixtures/REVIEW.md is stale. Run: node tools/fixtures.ts review");
  const computed = new Map(fixtures.flatMap((fixture) => fixture.cases.filter(asked).map((one) => [keyOf(fixture, one), one] as const)));
  for (const [key, record] of Object.entries(sources)) {
    const one = computed.get(key);
    assert.ok(one, `fixtures/sources.json references unknown computed case "${key}"`);
    assert.equal(record.pin, pinOf(one), `"${key}" changed since sources agreed. Re-run: node tools/fixtures.ts record --server <id>`);
  }
  // Owner-reviewed tables and expected values cannot change without renewing fixtures/reviewed.json (decision 0044).
  const reviewed = readReviewed();
  assert.ok(reviewed, "fixtures/reviewed.json must record owner review");
  assert.deepEqual(sinceReview(reviewed), [], `fixtures changed since ${reviewed.by}'s review on ${reviewed.on} (AGENTS.md). After re-review, run: node tools/fixtures.ts reviewed`);
  assert.match(readFileSync(REVIEW, "utf8"), new RegExp(`\\*\\*Reviewed(?: in part)?\\.\\*\\* The owner \\(${reviewed.by}\\) read these tables and expected values and approved them on ${reviewed.on} \\(decision ${reviewed.decision}\\)`));
  // Modifying a reviewed table or removing a reviewed case is flagged.
  const now = asRead();
  const [table] = Object.keys(now.tables);
  const [one] = Object.keys(now.cases);
  assert.deepEqual(sinceReview(reviewed, { tables: { ...now.tables, [table!]: "0" }, cases: now.cases }), [`the table "${table}" has changed`]);
  assert.deepEqual(sinceReview(reviewed, { tables: now.tables, cases: Object.fromEntries(Object.entries(now.cases).slice(1)) }), [`the case "${one}" is gone`]);
  // Adding a new case leaves existing checkboxes intact and marks the new case unreviewed.
  assert.deepEqual(sinceReview(reviewed, { tables: now.tables, cases: { ...now.cases, "trades and quotes / a new case": "0" } }), []);
  const partly = render(sources, { ...reviewed, cases: Object.fromEntries(Object.entries(reviewed.cases).slice(1)) });
  assert.match(partly, /\*\*Reviewed in part\.\*\*/);
  assert.match(partly, new RegExp(`- \\[ \\] reviewed: added since the owner's review of ${reviewed.on}`));
  assert.equal(partly.split("- [x] reviewed").length - 1, Object.keys(now.cases).length - 1);
  assert.match(render(sources, null), /\*\*Not reviewed\.\*\*/);
});
