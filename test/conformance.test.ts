// Conformance matrix tests (spec §14): HTTP wire formatting, settings profiles
// on the active engine, and consistency between test/support.json, README.md, and nightly.yml.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine, httpRequest, paramText, parseProfile, parseRows, profileName, targetOf } from "../dogfood/engine.ts";
import { param, wireParams } from "../src/index.ts";
import { cellName, FILES, merge, PROFILES, README, readSupport, SERVERS, table, withTable, type Cell } from "../tools/conformance.ts";
import { trades } from "./fixture.ts";

test("engine: defaults to embedded chdb with empty profile when env vars are unset", () => {
  assert.deepEqual(targetOf({}), { profile: {}, reset: false });
  assert.deepEqual(targetOf({ CHDF_ENGINE_URL: "http://localhost:8123", CHDF_ENGINE_PROFILE: "join_use_nulls=1", CHDF_ENGINE_RESET: "1" }), { url: "http://localhost:8123", profile: { join_use_nulls: "1" }, reset: true });
  assert.equal(targetOf({ CHDF_ENGINE_URL: "" }).url, undefined, "empty CHDF_ENGINE_URL is treated as unset");
});

test("engine: parses valid name=value settings profiles and rejects invalid input", () => {
  assert.deepEqual(parseProfile(undefined), {});
  assert.deepEqual(parseProfile(""), {});
  assert.deepEqual(parseProfile("default"), {});
  assert.deepEqual(parseProfile("aggregate_functions_null_for_empty=1, read_overflow_mode=break"), { aggregate_functions_null_for_empty: "1", read_overflow_mode: "break" });
  assert.equal(profileName({}), "default");
  assert.equal(profileName(parseProfile("a=1,b=break")), "a=1,b=break");
  for (const hostile of ["a", "a=", "=1", "a=1;DROP", "a=1 SETTINGS b=2", "a='x'", "A=1", "a=1&b=2"]) assert.throws(() => parseProfile(hostile), /is not name=value/, hostile);
});

test("engine: encodes wire parameters in ClickHouse TabSeparated text format including NULL and arrays", () => {
  assert.equal(paramText(null), "\\N");
  assert.equal(paramText("plain"), "plain");
  assert.equal(paramText("it's"), "it's", "single quote is unescaped in scalar fields");
  assert.equal(paramText("\\N"), "\\\\N", "literal \\N is escaped distinctly from NULL");
  assert.equal(paramText("tab\there\nand\\back\r\0"), "tab\\there\\nand\\\\back\\r\\0");
  assert.equal(paramText("[1,2,NULL]"), "[1,2,NULL]", "pre-formatted numeric array passes through (src/wire.ts)");
  assert.equal(paramText(["a", "it's", "b\\c", "t\tb", null]), "['a','it\\'s','b\\\\c','t\\tb',NULL]");
  assert.equal(paramText([["a"], []]), "[['a'],[]]");
  assert.equal(paramText([]), "[]");
});

test("engine: builds POST request with params and profile in query string and SQL in body", () => {
  const frame = trades.filter((r) => [r.symbol.isIn(param("list")), r.venue.eq("x y+z%")]);
  const compiled = frame.bind({ list: ["SPY", "a&b=c"] }).sql();
  const request = httpRequest("http://user:p%40ss@db.example:8123", compiled.sql, wireParams(compiled as never), { aggregate_functions_null_for_empty: "1" });
  const url = new URL(request.url);
  assert.equal(`${url.origin}${url.pathname}`, "http://db.example:8123/");
  assert.equal(request.headers["authorization"], `Basic ${Buffer.from("user:p@ss").toString("base64")}`, "credentials move to Authorization header");
  assert.doesNotMatch(request.url, /user|p%40ss/);
  assert.equal(request.body, compiled.sql);
  const sent = Object.fromEntries(url.searchParams);
  assert.equal(sent["default_format"], "TabSeparatedWithNames");
  assert.equal(sent["aggregate_functions_null_for_empty"], "1");
  const params = wireParams(compiled as never);
  assert.ok(Object.keys(params).length >= 2);
  for (const [name, value] of Object.entries(params)) assert.equal(sent[`param_${name}`], paramText(value), name);
  assert.equal(sent["param_list"], "['SPY','a&b=c']", "URL-special characters stay inside a single param value");
  assert.ok(Object.values(sent).includes("x y+z%"));
  assert.doesNotMatch(request.url, /\+/, "spaces encode as %20, not +");
  assert.equal(httpRequest("http://h:1/base", "SELECT 1").url, "http://h:1/base/?default_format=TabSeparatedWithNames&wait_end_of_query=1");
});

test("engine: parses TabSeparatedWithNames rows and distinguishes NULL from literal \\N", () => {
  assert.deepEqual(parseRows(""), []);
  assert.deepEqual(parseRows("a\tb\n"), []);
  assert.deepEqual(parseRows("a\tb\n1\t\\N\n\\\\N\tx\\ty\\nz\\0\\'\n"), [{ a: "1", b: null }, { a: "\\N", b: "x\ty\nz\0'" }]);
  assert.deepEqual(parseRows("od\\td\n\n"), [{ "od\td": "" }], "column names are unescaped and empty string parses as a row");
});

// Active engine for this test run (embedded chdb by default, or remote server when CHDF_ENGINE_URL is set).
// Shared across the file because embedded chdb uses one session per process.
const profiled = new Engine({ ...targetOf(), profile: { aggregate_functions_null_for_empty: "1" } });

test("§14: applies supported pinned settings and skips unknown ones on remote servers", () => {
  const pins = { aggregate_functions_null_for_empty: 0, no_such_setting_anywhere: 1 };
  const frame = { sql: () => ({ sql: "SELECT sum(number) AS s FROM numbers(0)", params: [], unbound: [] }) };
  assert.deepEqual(profiled.existing({ aggregate_functions_null_for_empty: 0 }), { aggregate_functions_null_for_empty: 0 });
  assert.deepEqual(profiled.run(frame, { aggregate_functions_null_for_empty: 0 }), [{ s: "0" }], "supported pinned setting takes effect");
  if (profiled.target.url) {
    // Older remote servers may lack newer settings; skip absent settings while applying the rest.
    assert.deepEqual(profiled.existing(pins), { aggregate_functions_null_for_empty: 0 });
    assert.deepEqual(profiled.run(frame, pins), [{ s: "0" }]);
  } else {
    // Embedded chdb is the newest version; unknown setting names indicate a typo.
    assert.throws(() => profiled.existing(pins), /has no setting no_such_setting_anywhere/);
    assert.throws(() => profiled.run(frame, pins), /has no setting no_such_setting_anywhere/);
  }
});

test("§14: per-request settings apply during parameter parsing and do not leak to subsequent queries", () => {
  // session_timezone governs parsing of timezone-less DateTime parameters on both HTTP and embedded engines.
  const read = "SELECT toString(toUnixTimestamp({p:DateTime})) AS s, timezone() AS zone, getSetting('aggregate_functions_null_for_empty') AS profile";
  const before = profiled.query("SELECT timezone() AS zone");
  assert.deepEqual(profiled.query(read, { p: "1970-01-02 00:00:00" }, { session_timezone: "Asia/Kolkata" }), [{ s: "66600", zone: "Asia/Kolkata", profile: "true" }]);
  assert.deepEqual(profiled.query(read, { p: "1970-01-02 00:00:00" }, { session_timezone: "UTC" }), [{ s: "86400", zone: "UTC", profile: "true" }]);
  assert.deepEqual(profiled.query("SELECT timezone() AS zone"), before, "session timezone resets after the request");
  // Same behavior through run(), rejecting malformed or injected setting values (#138).
  const asked = { sql: () => ({ sql: "SELECT getSetting('date_time_input_format') AS format, timezone() AS zone", params: [], unbound: [] }) };
  assert.deepEqual(profiled.run(asked, { date_time_input_format: "best_effort" }, {}, { session_timezone: "America/New_York" }), [{ format: "best_effort", zone: "America/New_York" }]);
  assert.throws(() => profiled.run(asked, { date_time_input_format: "best effort" }), /"date_time_input_format=best effort" is not name=value/);
  assert.throws(() => profiled.query("SELECT 1", {}, { session_timezone: "UTC', readonly = '0" }), /is not name=value/);
});

test("§14: query-level SETTINGS clause overrides session profile settings", () => {
  const sum = "SELECT sum(number) AS s, getSetting('aggregate_functions_null_for_empty') AS setting FROM numbers(0)";
  assert.deepEqual(profiled.query(sum), [{ s: null, setting: "true" }], "profile applies when query does not override it");
  assert.deepEqual(profiled.query(`${sum} SETTINGS aggregate_functions_null_for_empty = 0`), [{ s: "0", setting: "false" }], "explicit SETTINGS clause overrides profile");
  // Same behavior when pinning settings via run().
  assert.deepEqual(profiled.run({ sql: () => ({ sql: sum, params: [], unbound: [] }) }, { aggregate_functions_null_for_empty: 0 }), [{ s: "0", setting: "false" }]);
});

test("§14: remote server errors include host and active profile", { skip: targetOf().url ? false : "embedded engine has no remote host" }, () => {
  assert.throws(() => profiled.query("SELECT no_such_column"), new RegExp(`ClickHouse at ${new URL(targetOf().url!).host.replace(/[.[\]]/g, "\\$&")} \\[aggregate_functions_null_for_empty=1\\]: HTTP 404: .*UNKNOWN_IDENTIFIER`));
});

// ---- conformance matrix and support table -----------------------------------

const cell = (server: Cell["server"], profile: string, more: Partial<Cell> = {}): Cell => ({ server, version: "26.8.1.1", profile, status: "pass", passed: 46, failed: 0, failing: [], ran: "nightly", date: "2026-11-27", run: "https://example.test/runs/1", ...more });

test("matrix: cellName() formats server version, title, and profile", () => {
  assert.equal(cellName(cell("baseline", "join_use_nulls=1")), "ClickHouse 26.8.1.1 (26.8 LTS (baseline)) / profile join_use_nulls=1");
});

test("matrix: merge() and table() render pass, fail, absent, and unrun cells accurately", () => {
  const none = merge([], "26.11.1.1");
  assert.deepEqual(none.servers.map((s) => s.id), ["embedded"]);
  const empty = table(none);
  assert.match(empty, /\| server defaults \| pass \| not run \| not run \|/);
  assert.match(empty, /\| `aggregate_functions_null_for_empty=1` \| not run \| not run \| not run \|/, "commit gates run embedded chdb under defaults only");
  assert.match(empty, /- \*\*26\.8 LTS \(baseline\)\*\*: not run yet\./);
  assert.doesNotMatch(empty, /26\.8\.\d/, "unrun server displays no version number");

  const ran = merge(
    [
      cell("baseline", "default", { status: "fail", passed: 44, failed: 2, failing: ["a test", "another"] }),
      cell("baseline", "prefer_column_name_to_alias=1", { status: "fail", passed: 45, failed: 1, failing: ["a test"] }),
      cell("baseline", "sql_compatible_division_for_integers=1", { status: "absent", passed: 0 }),
      cell("newest", "default", { version: "26.11.2.4" }),
      cell("newest", "aggregate_functions_null_for_empty=1", { version: "26.12.1.1" }),
      cell("embedded", "default", { version: "1.2.3.4", status: "fail" }),
    ],
    "26.11.1.1",
  );
  const text = table(ran);
  assert.match(text, /\| Settings profile \| Embedded \(chdb\)<br>26\.11\.1\.1 \| 26\.8 LTS \(baseline\)<br>26\.8\.1\.1 \| Newest release<br>26\.11\.2\.4, 26\.12\.1\.1 \|/, "lists all versions observed during a run");
  assert.match(text, /\| server defaults \| pass \| \*\*fail\*\* \(2 of 46\) \| pass \|/, "embedded column reflects commit-gate status");
  assert.match(text, /\| `sql_compatible_division_for_integers=1` \| not run \| no such setting \| not run \|/);
  assert.match(text, /\*\*26\.8 LTS \(baseline\)\*\*: run on 2026-11-27 \[by the nightly workflow\]\(https:\/\/example\.test\/runs\/1\)\. Failing: “a test”; “another”\./, "deduplicates failing test names");
  // Merging new cells for one server preserves prior data for other servers.
  const later = merge([cell("newest", "default", { version: "27.1.1.1", date: "2026-12-01" })], "26.11.1.1", ran);
  assert.deepEqual(later.servers.map((s) => [s.id, s.versions.join()]), [["embedded", "26.11.1.1"], ["baseline", "26.8.1.1"], ["newest", "27.1.1.1"]]);
});

test("README: support table matches rendered test/support.json", () => {
  const readme = readFileSync(README, "utf8");
  assert.equal(withTable(readme, readSupport()), readme, "README.md is out of sync with test/support.json. Run: npm run support");
  assert.equal(withTable("no markers", readSupport()), undefined);
});

test("README: embedded chdb entry in test/support.json matches installed version", { skip: targetOf().url ? "running against remote server" : false }, () => {
  const embedded = readSupport().servers.find((s) => s.id === "embedded");
  assert.deepEqual(embedded?.versions, [profiled.version()], "embedded chdb version changed. Run: node tools/conformance.ts merge <empty-dir> --out test/support.json && npm run support");
  assert.deepEqual(Object.keys(embedded?.cells ?? {}), ["default"], "commit gates cover default profile only");
});

test("README: test/support.json references only known servers and profiles", () => {
  for (const server of readSupport().servers) {
    assert.ok(SERVERS.some((s) => s.id === server.id), server.id);
    for (const profile of Object.keys(server.cells)) assert.ok((PROFILES as readonly string[]).includes(profile), `${server.id}: ${profile}`);
    if (server.ran === "nightly") assert.match(server.run ?? "", /^https:\/\//, `${server.id}: nightly run must include workflow URL`);
  }
});

test("nightly: .github/workflows/nightly.yml matrix matches SERVERS, PROFILES, and FILES", () => {
  const workflow = readFileSync(new URL("../.github/workflows/nightly.yml", import.meta.url), "utf8");
  const list = (key: string): string[] => (new RegExp(`^ {8}${key}:\\n((?: {10}- .*\\n)+)`, "m").exec(workflow)?.[1] ?? "").trim().split("\n").map((line) => line.trim().replace(/^- /, ""));
  assert.deepEqual(list("profile"), [...PROFILES]);
  const servers = SERVERS.filter((s) => s.id !== "embedded");
  assert.deepEqual(list("server"), servers.map((s) => `{ id: ${s.id}, image: "${s.image}" }`));
  for (const file of FILES) assert.ok(readFileSync(new URL(`../${file}`, import.meta.url), "utf8").length > 0, file);
  for (const profile of PROFILES) assert.doesNotThrow(() => parseProfile(profile));
});
