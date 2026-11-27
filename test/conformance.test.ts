// The conformance matrix (spec §14): the second engine's wire form, checked
// without a server, the settings profile on whichever engine this run uses, and
// the README's support table against the matrix that ran.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine, httpRequest, paramText, parseProfile, parseRows, profileName, targetOf } from "../dogfood/engine.ts";
import { param, wireParams } from "../src/index.ts";
import { cellName, FILES, merge, PROFILES, README, readSupport, SERVERS, table, withTable, type Cell } from "../tools/conformance.ts";
import { trades } from "./fixture.ts";

test("engine: unset, the engine is the embedded one with no profile", () => {
  assert.deepEqual(targetOf({}), { profile: {}, reset: false });
  assert.deepEqual(targetOf({ CHDF_ENGINE_URL: "http://localhost:8123", CHDF_ENGINE_PROFILE: "join_use_nulls=1", CHDF_ENGINE_RESET: "1" }), { url: "http://localhost:8123", profile: { join_use_nulls: "1" }, reset: true });
  assert.equal(targetOf({ CHDF_ENGINE_URL: "" }).url, undefined, "an empty variable is unset");
});

test("engine: a profile is plain names and plain values, and nothing else is accepted", () => {
  assert.deepEqual(parseProfile(undefined), {});
  assert.deepEqual(parseProfile(""), {});
  assert.deepEqual(parseProfile("default"), {});
  assert.deepEqual(parseProfile("aggregate_functions_null_for_empty=1, read_overflow_mode=break"), { aggregate_functions_null_for_empty: "1", read_overflow_mode: "break" });
  assert.equal(profileName({}), "default");
  assert.equal(profileName(parseProfile("a=1,b=break")), "a=1,b=break");
  for (const hostile of ["a", "a=", "=1", "a=1;DROP", "a=1 SETTINGS b=2", "a='x'", "A=1", "a=1&b=2"]) assert.throws(() => parseProfile(hostile), /is not name=value/, hostile);
});

test("engine: a parameter is the escaped text the server parses, NULL and lists included", () => {
  assert.equal(paramText(null), "\\N");
  assert.equal(paramText("plain"), "plain");
  assert.equal(paramText("it's"), "it's", "a quote is not special in a field");
  assert.equal(paramText("\\N"), "\\\\N", "the text backslash-N is not NULL");
  assert.equal(paramText("tab\there\nand\\back\r\0"), "tab\\there\\nand\\\\back\\r\\0");
  assert.equal(paramText("[1,2,NULL]"), "[1,2,NULL]", "a list of numbers arrives written out (src/wire.ts)");
  assert.equal(paramText(["a", "it's", "b\\c", "t\tb", null]), "['a','it\\'s','b\\\\c','t\\tb',NULL]");
  assert.equal(paramText([["a"], []]), "[['a'],[]]");
  assert.equal(paramText([]), "[]");
});

test("engine: a statement is a POST whose URL carries the parameters and the profile, and nothing of the SQL", () => {
  const frame = trades.filter((r) => [r.symbol.isIn(param("list")), r.venue.eq("x y+z%")]);
  const compiled = frame.bind({ list: ["SPY", "a&b=c"] }).sql();
  const request = httpRequest("http://user:p%40ss@db.example:8123", compiled.sql, wireParams(compiled as never), { aggregate_functions_null_for_empty: "1" });
  const url = new URL(request.url);
  assert.equal(`${url.origin}${url.pathname}`, "http://db.example:8123/");
  assert.equal(request.headers["authorization"], `Basic ${Buffer.from("user:p@ss").toString("base64")}`, "credentials are a header, not part of the request line");
  assert.doesNotMatch(request.url, /user|p%40ss/);
  assert.equal(request.body, compiled.sql);
  const sent = Object.fromEntries(url.searchParams);
  assert.equal(sent["default_format"], "TabSeparatedWithNames");
  assert.equal(sent["aggregate_functions_null_for_empty"], "1");
  const params = wireParams(compiled as never);
  assert.ok(Object.keys(params).length >= 2);
  for (const [name, value] of Object.entries(params)) assert.equal(sent[`param_${name}`], paramText(value), name);
  assert.equal(sent["param_list"], "['SPY','a&b=c']", "a value that looks like more of the URL is one value");
  assert.ok(Object.values(sent).includes("x y+z%"));
  assert.doesNotMatch(request.url, /\+/, "a space is %20: a plus sign would be read as one");
  assert.equal(httpRequest("http://h:1/base", "SELECT 1").url, "http://h:1/base/?default_format=TabSeparatedWithNames&wait_end_of_query=1");
});

test("engine: a result is rows of canonical text, with NULL apart from the text \\N", () => {
  assert.deepEqual(parseRows(""), []);
  assert.deepEqual(parseRows("a\tb\n"), []);
  assert.deepEqual(parseRows("a\tb\n1\t\\N\n\\\\N\tx\\ty\\nz\\0\\'\n"), [{ a: "1", b: null }, { a: "\\N", b: "x\ty\nz\0'" }]);
  assert.deepEqual(parseRows("od\\td\n\n"), [{ "od\td": "" }], "a name is unescaped too, and an empty string is a row");
});

// On whichever engine this run uses: embedded on every commit, a server when CHDF_ENGINE_URL names one.
// One engine for the file: the embedded engine is one session a process.
const profiled = new Engine({ ...targetOf(), profile: { aggregate_functions_null_for_empty: "1" } });

test("§14: a pin applies where the server has the setting, and is run without where it has not", () => {
  const pins = { aggregate_functions_null_for_empty: 0, no_such_setting_anywhere: 1 };
  const frame = { sql: () => ({ sql: "SELECT sum(number) AS s FROM numbers(0)", params: [], unbound: [] }) };
  assert.deepEqual(profiled.existing({ aggregate_functions_null_for_empty: 0 }), { aggregate_functions_null_for_empty: 0 });
  assert.deepEqual(profiled.run(frame, { aggregate_functions_null_for_empty: 0 }), [{ s: "0" }], "a pin the server has is applied");
  if (profiled.target.url) {
    // A server may be older than the setting: the statement runs, under everything else that was pinned.
    assert.deepEqual(profiled.existing(pins), { aggregate_functions_null_for_empty: 0 });
    assert.deepEqual(profiled.run(frame, pins), [{ s: "0" }]);
  } else {
    // The embedded engine is the newest ClickHouse: a name it lacks is a mistake, and would otherwise pin nothing anywhere.
    assert.throws(() => profiled.existing(pins), /has no setting no_such_setting_anywhere/);
    assert.throws(() => profiled.run(frame, pins), /has no setting no_such_setting_anywhere/);
  }
});

test("§14: a setting of the request holds while its parameters are read, and the session is as it was afterwards", () => {
  // A zone decides how a date text with none is read. Given with the request, as a client gives one, it is in force for the
  // parameter on both engines: a SETTINGS clause of the statement is not, over HTTP.
  const read = "SELECT toString(toUnixTimestamp({p:DateTime})) AS s, timezone() AS zone, getSetting('aggregate_functions_null_for_empty') AS profile";
  const before = profiled.query("SELECT timezone() AS zone");
  assert.deepEqual(profiled.query(read, { p: "1970-01-02 00:00:00" }, { session_timezone: "Asia/Kolkata" }), [{ s: "66600", zone: "Asia/Kolkata", profile: "true" }]);
  assert.deepEqual(profiled.query(read, { p: "1970-01-02 00:00:00" }, { session_timezone: "UTC" }), [{ s: "86400", zone: "UTC", profile: "true" }]);
  assert.deepEqual(profiled.query("SELECT timezone() AS zone"), before, "the next request has the session it had");
  // Through `run` too, beside a pin; a word is quoted, and what is not a plain name and a plain value is refused where it is given (issue #138).
  const asked = { sql: () => ({ sql: "SELECT getSetting('date_time_input_format') AS format, timezone() AS zone", params: [], unbound: [] }) };
  assert.deepEqual(profiled.run(asked, { date_time_input_format: "best_effort" }, {}, { session_timezone: "America/New_York" }), [{ format: "best_effort", zone: "America/New_York" }]);
  assert.throws(() => profiled.run(asked, { date_time_input_format: "best effort" }), /"date_time_input_format=best effort" is not name=value/);
  assert.throws(() => profiled.query("SELECT 1", {}, { session_timezone: "UTC', readonly = '0" }), /is not name=value/);
});

test("§14: a profile is the session's settings, and a query's own SETTINGS clause wins over it", () => {
  const sum = "SELECT sum(number) AS s, getSetting('aggregate_functions_null_for_empty') AS setting FROM numbers(0)";
  assert.deepEqual(profiled.query(sum), [{ s: null, setting: "true" }], "the profile reaches a statement that does not name the setting");
  assert.deepEqual(profiled.query(`${sum} SETTINGS aggregate_functions_null_for_empty = 0`), [{ s: "0", setting: "false" }], "a test that pins the setting keeps its pin");
  // The same through `run`, which is how the engine tests pin a setting.
  assert.deepEqual(profiled.run({ sql: () => ({ sql: sum, params: [], unbound: [] }) }, { aggregate_functions_null_for_empty: 0 }), [{ s: "0", setting: "false" }]);
});

test("§14: an engine that refuses says which server and which profile", { skip: targetOf().url ? false : "the embedded engine has no server to name" }, () => {
  assert.throws(() => profiled.query("SELECT no_such_column"), new RegExp(`ClickHouse at ${new URL(targetOf().url!).host.replace(/[.[\]]/g, "\\$&")} \\[aggregate_functions_null_for_empty=1\\]: HTTP 404: .*UNKNOWN_IDENTIFIER`));
});

// ---- the matrix, and the table made from it -----------------------------------

const cell = (server: Cell["server"], profile: string, more: Partial<Cell> = {}): Cell => ({ server, version: "26.8.1.1", profile, status: "pass", passed: 46, failed: 0, failing: [], ran: "nightly", date: "2026-11-27", run: "https://example.test/runs/1", ...more });

test("matrix: a cell is named by the server, the version it reported and the profile", () => {
  assert.equal(cellName(cell("baseline", "join_use_nulls=1")), "ClickHouse 26.8.1.1 (26.8 LTS (baseline)) / profile join_use_nulls=1");
});

test("matrix: the table says only what ran, and a server with no run is not run", () => {
  const none = merge([], "26.11.1.1");
  assert.deepEqual(none.servers.map((s) => s.id), ["embedded"]);
  const empty = table(none);
  assert.match(empty, /\| server defaults \| pass \| not run \| not run \|/);
  assert.match(empty, /\| `aggregate_functions_null_for_empty=1` \| not run \| not run \| not run \|/, "the gates run the embedded engine under its defaults only");
  assert.match(empty, /- \*\*26\.8 LTS \(baseline\)\*\*: not run yet\./);
  assert.doesNotMatch(empty, /26\.8\.\d/, "no server version is named before a server reported one");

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
  assert.match(text, /\| Settings profile \| Embedded \(chdb\)<br>26\.11\.1\.1 \| 26\.8 LTS \(baseline\)<br>26\.8\.1\.1 \| Newest release<br>26\.11\.2\.4, 26\.12\.1\.1 \|/, "a tag that moved during the run shows both versions");
  assert.match(text, /\| server defaults \| pass \| \*\*fail\*\* \(2 of 46\) \| pass \|/, "the embedded engine is what the gates run, not a cell");
  assert.match(text, /\| `sql_compatible_division_for_integers=1` \| not run \| no such setting \| not run \|/);
  assert.match(text, /\*\*26\.8 LTS \(baseline\)\*\*: run on 2026-11-27 \[by the nightly workflow\]\(https:\/\/example\.test\/runs\/1\)\. Failing: “a test”; “another”\./, "each failing test is named once");
  // A later run of one server replaces that server and keeps the other.
  const later = merge([cell("newest", "default", { version: "27.1.1.1", date: "2026-12-01" })], "26.11.1.1", ran);
  assert.deepEqual(later.servers.map((s) => [s.id, s.versions.join()]), [["embedded", "26.11.1.1"], ["baseline", "26.8.1.1"], ["newest", "27.1.1.1"]]);
});

test("README: the support table is test/support.json, rendered", () => {
  const readme = readFileSync(README, "utf8");
  assert.equal(withTable(readme, readSupport()), readme, "the README and test/support.json disagree. Run: npm run support");
  assert.equal(withTable("no markers", readSupport()), undefined);
});

test("README: what the support table says of the embedded engine is this run", { skip: targetOf().url ? "this run is on a server" : false }, () => {
  const embedded = readSupport().servers.find((s) => s.id === "embedded");
  assert.deepEqual(embedded?.versions, [profiled.version()], "the embedded engine changed version. Run: node tools/conformance.ts merge <an empty directory> --out test/support.json && npm run support");
  assert.deepEqual(Object.keys(embedded?.cells ?? {}), ["default"], "the gates run the embedded engine under its defaults, and the table claims no more");
});

test("README: every server and profile in test/support.json is one the matrix has", () => {
  for (const server of readSupport().servers) {
    assert.ok(SERVERS.some((s) => s.id === server.id), server.id);
    for (const profile of Object.keys(server.cells)) assert.ok((PROFILES as readonly string[]).includes(profile), `${server.id}: ${profile}`);
    if (server.ran === "nightly") assert.match(server.run ?? "", /^https:\/\//, `${server.id}: a nightly run has a link`);
  }
});

test("nightly: the workflow's matrix is the matrix here", () => {
  const workflow = readFileSync(new URL("../.github/workflows/nightly.yml", import.meta.url), "utf8");
  const list = (key: string): string[] => (new RegExp(`^ {8}${key}:\\n((?: {10}- .*\\n)+)`, "m").exec(workflow)?.[1] ?? "").trim().split("\n").map((line) => line.trim().replace(/^- /, ""));
  assert.deepEqual(list("profile"), [...PROFILES]);
  const servers = SERVERS.filter((s) => s.id !== "embedded");
  assert.deepEqual(list("server"), servers.map((s) => `{ id: ${s.id}, image: "${s.image}" }`));
  for (const file of FILES) assert.ok(readFileSync(new URL(`../${file}`, import.meta.url), "utf8").length > 0, file);
  for (const profile of PROFILES) assert.doesNotThrow(() => parseProfile(profile));
});
