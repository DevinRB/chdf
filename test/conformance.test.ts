// Conformance matrix tests (spec §14): HTTP wire formatting, settings profiles
// on the active engine, and consistency between test/support.json, README.md, and nightly.yml.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine, httpRequest, paramText, parseProfile, parseRows, profileName, settingValue, targetOf } from "../dogfood/engine.ts";
import { count, param, wireParams } from "../src/index.ts";
import { cellName, FILES, merge, PROFILES, README, readSupport, SERVERS, table, withTable, type Cell } from "../tools/conformance.ts";
import { tablesIn, trades } from "./fixture.ts";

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
  assert.deepEqual(parseProfile("compatibility=25.5"), { compatibility: "25.5" });
  assert.equal(settingValue("1"), "1");
  assert.equal(settingValue("-1"), "-1");
  assert.equal(settingValue("25.5"), "'25.5'", "version-like settings must be SQL-quoted so SET compatibility = '25.5' works (#129)");
  assert.equal(settingValue("break"), "'break'");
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
  assert.deepEqual(profiled.query("SELECT getSetting('compatibility') AS c", {}, { compatibility: "25.5" }), [{ c: "25.5" }], "compatibility=25.5 applies cleanly on embedded and HTTP engines (#129)");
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
  assert.doesNotMatch(workflow, /^ {8}profile:\s*$/m, "nightly.yml must loop profiles inside 2 server jobs instead of a 24-job matrix (#528)");
  const profileBlock = /^ +PROFILES=\(\n((?: +[^\s)]+\n)+) +\)/m.exec(workflow)?.[1] ?? "";
  const workflowProfiles = profileBlock.trim().split("\n").map((line) => line.trim());
  assert.deepEqual(workflowProfiles, [...PROFILES]);
  const servers = SERVERS.filter((s) => s.id !== "embedded");
  assert.deepEqual(list("server"), servers.map((s) => `{ id: ${s.id}, image: "${s.image}" }`));
  assert.match(workflow, /CHDF_ENGINE_RESET:\s*"1"/, "sequential profile loop must reset test databases between profiles");
  for (const server of servers) {
    assert.match(server.image, /^mirror\.gcr\.io\//, `server ${server.id} must pull from mirror.gcr.io to avoid Docker Hub 429 (#528)`);
  }
  for (const pack of ["qf", "macro", "futures", "otel", "analytics", "genai", "ops"]) {
    assert.ok((FILES as readonly string[]).includes(`test/${pack}.test.ts`), `FILES must include test/${pack}.test.ts`);
  }
  for (const file of FILES) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(src.length > 0, file);
    if (file !== "test/engine.test.ts") {
      assert.doesNotMatch(src, /\bengine\(\s*\)/, `${file} must pass a unique database name to engine(db) or use new Engine() so parallel conformance runs never drop market`);
    }
  }
  for (const profile of PROFILES) assert.doesNotThrow(() => parseProfile(profile));
});

test("L9 [fixture]: queries return identical results across every settings profile in the matrix and non-UTC session timezones, and support.json records green baseline/newest matrix conformance", () => {
  // Reuse the file's single Engine session (embedded chdb allows one session per process)
  // in an isolated database so every profile runs against the same fixture rows.
  profiled.create("l9_matrix");
  profiled.exec(`CREATE TABLE l9_matrix.trades (
    symbol LowCardinality(String), side Enum8('BUY' = 1, 'SELL' = 2), ts DateTime64(3, 'UTC'),
    price Float64, qty UInt32, fee Nullable(Float64), venue Nullable(String)) ENGINE = Memory`);
  profiled.exec(`INSERT INTO l9_matrix.trades VALUES
    ('SPY', 'BUY',  '2026-10-05 14:30:00.000', 10, 5, NULL, 'NYSE'),
    ('SPY', 'SELL', '2026-10-05 14:31:00.000', 20, 1, 0.5,  'ARCA'),
    ('QQQ', 'BUY',  '2026-10-05 14:32:00.000', 30, 2, NULL, NULL),
    ('QQQ', 'BUY',  '2026-10-05 14:33:00.500', 40, 3, 0.25, NULL)`);
  const { trades: l9Trades } = tablesIn("l9_matrix");

  // Representative plans exercising every setting in PROFILES plus session_timezone:
  // 1) empty reductions (aggregate_functions_null_for_empty)
  // 2) alias shadowing across select -> groupBy (prefer_column_name_to_alias)
  // 3) integer true division (sql_compatible_division_for_integers)
  // 4) left outer join with unmatched right row (join_use_nulls)
  // 5) expression + aggregate compilation (min_count_to_compile_expression / aggregate_expression)
  // 6) UTC timestamp filtering and extraction (session_timezone)
  const rightOnlySpy = l9Trades
    .filter((r) => r.symbol.eq("SPY"))
    .groupBy("symbol")
    .agg((r) => ({ total_qty: r.qty.sum() }));

  const plans = {
    emptyAgg: l9Trades
      .filter((r) => r.qty.gt(1000))
      .agg((r) => ({ n: count(), s: r.qty.sum(), sn: r.qty.sumOrNull(), m: r.price.mean() })),
    aliasShadow: l9Trades
      .select((r) => ({ symbol: r.symbol, price: r.price.add(1), qty: r.qty }))
      .groupBy("symbol")
      .agg((r) => ({ p: r.price.sum(), q: r.qty.sum() }))
      .sortBy("symbol"),
    intDiv: l9Trades.agg((r) => ({ per_row: r.qty.sum().div(count()) })),
    leftJoin: l9Trades
      .select("symbol", "qty")
      .join(rightOnlySpy, { on: "symbol", how: "left" })
      .sortBy((r) => [r.symbol.asc(), r.qty.asc()]),
    utcRange: l9Trades
      .filter((r) => r.ts.inRange("2026-10-05T14:30:00Z", "2026-10-05T14:32:01Z"))
      .select((r) => ({ symbol: r.symbol, hr: r.ts.dt.hour({ tz: "UTC" }), qty: r.qty }))
      .sortBy((r) => [r.symbol.asc(), r.qty.asc()]),
  } as const;

  const defaultPins: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(profiled.existing({ aggregate_functions_null_for_empty: 0 }))) {
    if (v !== undefined) defaultPins[k] = v;
  }
  const baseline = Object.fromEntries(Object.entries(plans).map(([k, f]) => [k, profiled.run(f, defaultPins)]));
  const extraProfiles: readonly Record<string, string>[] = [
    ...PROFILES.map((p) => parseProfile(p)),
    { session_timezone: "Asia/Kolkata" },
    { session_timezone: "America/New_York" },
  ];

  for (const prof of extraProfiles) {
    const { session_timezone: tz, ...querySettings } = prof;
    const merged: Record<string, string | number> = { ...defaultPins };
    for (const [k, v] of Object.entries(querySettings)) {
      if (v !== undefined) merged[k] = v;
    }
    const supported: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(profiled.existing(merged))) {
      if (v !== undefined) supported[k] = v;
    }
    const session: Record<string, string> = tz ? { session_timezone: tz } : {};
    for (const [k, f] of Object.entries(plans)) {
      assert.deepEqual(
        profiled.run(f, supported, {}, session),
        baseline[k],
        `L9 violation for ${k} under ${JSON.stringify(prof)}`,
      );
    }
  }

  // Recorded nightly matrix conformance in test/support.json must cover every profile on baseline (26.8 LTS) and newest with zero failures.
  const support = readSupport();
  for (const id of ["baseline", "newest"] as const) {
    const server = support.servers.find((s) => s.id === id);
    if (!server) throw new Error(`support.json must record ${id} server`);
    for (const profile of PROFILES) {
      const entry: { readonly status: string } | undefined = server.cells[profile];
      if (!entry) throw new Error(`support.json ${id} missing profile ${profile}`);
      assert.ok(entry.status === "pass" || entry.status === "absent", `support.json ${id} failed profile ${profile}: ${JSON.stringify(entry)}`);
    }
  }
});

