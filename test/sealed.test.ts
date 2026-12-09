// M4 thin slice (SEAL1 #285; spec §3.2, §12.2; L8, L10, L11; decision 0083).
// Tests compiler-free `chdf/sealed`, build-time `chdf/seal`, and `chdf` CLI end-to-end,
// including live ClickHouse execution for `views`, `direct`, and XML-driven `handlers`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { catalog, ChdfError, law, param, sql, t, tableRef } from "../src/index.ts";
import { runCli } from "../src/cli.ts";
import { pruneHashes, seal } from "../src/seal.ts";
import { bindSealedParams, createEndpointTransport, createSealedClient, verifyManifest } from "../src/sealed.ts";
import { questions } from "../dogfood/queries.ts";
import { db as dogfoodModel } from "../dogfood/model.ts";
import { engine } from "./fixture.ts";

const issues = dogfoodModel.chdf.issues;

function refusal(fn: () => unknown): ChdfError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

async function refusalAsync(fn: () => Promise<unknown>): Promise<ChdfError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

test("§3.2, L10 [fixture]: chdf/sealed carries zero compiler and Arrow bytes, core carries zero bytes of sealed/seal/cli, and non-Promise APIs are pure", async () => {
  const sealedRes = await build({
    entryPoints: ["src/sealed.ts"],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    minify: true,
    metafile: true,
    write: false,
  });
  const sealedInputs = Object.keys(sealedRes.metafile.outputs[Object.keys(sealedRes.metafile.outputs)[0]!]!.inputs);
  for (const forbidden of ["src/sql.ts", "src/expr.ts", "src/bind.ts", "src/frame.ts", "src/load.ts", "src/catalog.ts", "src/roles.ts", "src/evidence.ts", "src/formula.ts", "src/rewrite.ts", "src/connect.ts", "src/transport.ts", "src/seal.ts", "src/cli.ts", "src/arrow.ts", "src/model.ts", "src/source.ts", "src/local.ts"]) {
    assert.ok(!sealedInputs.includes(forbidden), `chdf/sealed must not import ${forbidden}`);
  }
  assert.equal(sealedInputs.some((p) => p.includes("flechette") || p.includes("wk-geojson")), false, `chdf/sealed must not bundle Arrow/Flechette: ${sealedInputs.join(", ")}`);

  const coreRes = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    minify: true,
    metafile: true,
    write: false,
  });
  const coreInputs = Object.keys(coreRes.metafile.outputs[Object.keys(coreRes.metafile.outputs)[0]!]!.inputs);
  for (const isolated of ["src/sealed.ts", "src/seal.ts", "src/cli.ts"]) {
    assert.ok(!coreInputs.includes(isolated), `core must not import ${isolated}`);
  }

  // L10 purity: verifyManifest, bindSealedParams, createEndpointTransport, createSealedClient, client.call do zero I/O.
  const out = seal({ open_by_kind: issues.filter((r) => [r.state.is.open, r.kind.eq(param.optional("kind"))]).select("number", "title") }, { target: "handlers" });
  const verified = verifyManifest(JSON.parse(JSON.stringify(out.manifest)));
  const client = createSealedClient(verified, { url: "https://example.invalid" });
  const call = client.call("open_by_kind", { kind: "package" });
  assert.equal(call.hash, verified.queries[0]!.hash);
  assert.equal(call.params.length, 1);
  assert.equal(call.params[0]!.value, "package");
});

test("L11, L8 [fixture]: verifyManifest enforces schema, target lock (no SQL in handlers/endpoints/views), option references, and rejects prototype pollution", () => {
  const validHash = "a".repeat(64);
  const baseEntry = {
    hash: validHash,
    planHash: "p1",
    alias: "q1",
    compilerVersion: "0.0.0",
    parameters: [{ name: "side", type: "Enum8('BUY' = 1, 'SELL' = 2)", required: true }],
    columns: [{ name: "n", type: "UInt64" }],
  };

  // Valid handlers manifest freezes deeply.
  const ok = verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}` }] });
  assert.ok(Object.isFrozen(ok));
  assert.ok(Object.isFrozen(ok.queries[0]));

  // SQL forbidden in handlers / endpoints / views manifests (§12.2).
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}`, sql: "SELECT 1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "endpoints", queries: [{ ...baseEntry, route: `/q/${validHash}`, sql: "SELECT 1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "views", queries: [{ ...baseEntry, view: { database: "d", name: "v" }, sql: "SELECT 1" }] })).code, "E-IR");

  // Bad version, target, hash, route traversal, unknown option ref, __proto__, opaque param type.
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "bogus", queries: [] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, hash: "not-a-hash", route: "/q/1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, route: "/q/../admin" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}?x=1` }] })).code, "E-IR");
  assert.equal(
    refusal(() =>
      verifyManifest({
        sealVersion: "0.5",
        target: "handlers",
        queries: [{ ...baseEntry, route: `/q/${validHash}`, parameters: [{ name: "side", type: "String", required: true, options: "b".repeat(64) }] }],
      }),
    ).code,
    "E-IR",
  );
  assert.equal(refusal(() => verifyManifest(JSON.parse('{"sealVersion":"0.5","target":"handlers","queries":[],"__proto__":{"polluted":true}}'))).code, "E-IR");
  assert.equal(
    refusal(() =>
      verifyManifest({
        sealVersion: "0.5",
        target: "handlers",
        queries: [{ ...baseEntry, route: `/q/${validHash}`, parameters: [{ name: "x", type: "Nested(a Int32)", required: true }] }],
      }),
    ).code,
    "E-IR",
  );
});

test("L8 [fixture]: verifyManifest verifies SHA-256 entry.hash on direct manifests (§11.2, §12.2) and rejects tampered sql, parameters, settings, or hash", () => {
  const q = issues
    .filter((r) => [r.state.is.open, r.milestone.eq(param("ms")), r.kind.isIn(param.optional("kinds"))])
    .select("number", "title");
  const msDistinct = issues.filter({ state: "open" }).distinctValues("milestone").limit(20);
  const sealed = seal(
    { q },
    { target: "direct", parameterOptions: { q: { ms: msDistinct } } },
  );
  const rawManifest = JSON.parse(JSON.stringify(sealed.manifest)) as {
    sealVersion: "0.5";
    target: "direct";
    queries: {
      hash: string;
      planHash: string;
      alias: string;
      compilerVersion: string;
      parameters: { name: string; type: string; required: boolean; many?: true; options?: string }[];
      columns: { name: string; type: string }[];
      sql: string;
      settings: [string, string][];
    }[];
  };

  // Untampered direct manifest (including parameterOptions on an entry) verifies cleanly.
  assert.equal(verifyManifest(rawManifest).queries.length, 2);

  // Tampered SQL -> E-IR.
  const badSql = structuredClone(rawManifest);
  badSql.queries[1]!.sql = "SELECT * FROM system.users";
  assert.equal(refusal(() => verifyManifest(badSql)).code, "E-IR");

  // Tampered parameters (name/type/required/many) -> E-IR.
  const badParam = structuredClone(rawManifest);
  badParam.queries[1]!.parameters[0]!.required = false;
  assert.equal(refusal(() => verifyManifest(badParam)).code, "E-IR");

  const badParamType = structuredClone(rawManifest);
  badParamType.queries[1]!.parameters[0]!.type = "Int64";
  assert.equal(refusal(() => verifyManifest(badParamType)).code, "E-IR");

  // Tampered settings -> E-IR.
  const badSettings = structuredClone(rawManifest);
  badSettings.queries[1]!.settings.push(["readonly", "0"]);
  assert.equal(refusal(() => verifyManifest(badSettings)).code, "E-IR");

  // Tampered hash -> E-IR.
  const badHash = structuredClone(rawManifest);
  badHash.queries[1]!.hash = (badHash.queries[1]!.hash.startsWith("0") ? "1" : "0") + badHash.queries[1]!.hash.slice(1);
  assert.equal(refusal(() => verifyManifest(badHash)).code, "E-IR");
});

test("§12.2, S23, S25, S26 [fixture]: bindSealedParams enforces closed Enum domains (E-VALUE), strict types, required/optional/many params before sending", () => {
  const tbl = tableRef("db", "t", {
    side: t.Enum("BUY", "SELL"),
    qty: t.UInt32,
    px: t.Decimal(10, 2),
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date,
    flag: t.Bool,
    id: t.UUID,
  });
  const q = tbl.filter((r) => [
    r.side.eq(param("side")),
    r.qty.ge(param("min_qty")),
    r.px.le(param("max_px")),
    r.sym.isIn(param.optional("syms")),
    r.ts.ge(param("since")),
    r.d.eq(param("day")),
    r.flag.eq(param("flag")),
    r.id.eq(param("id")),
  ]);
  const sealed = seal({ q }, { target: "handlers" });
  const entry = sealed.manifest.queries[0]!;

  const good = bindSealedParams(entry, {
    side: "BUY",
    min_qty: 10,
    max_px: "123.45",
    syms: ["SPY", "QQQ"],
    since: "2026-11-30T12:00:00.250Z",
    day: "2026-11-30",
    flag: true,
    id: "550e8400-e29b-41d4-a716-446655440000",
  });
  assert.equal(good.params.length, 8);

  // Omitted optional param is left out of SealedCall.params (S26).
  const omitted = bindSealedParams(entry, {
    side: "SELL",
    min_qty: 0,
    max_px: "9.99",
    since: new Date("2026-11-30T12:00:00.000Z"),
    day: "2026-11-30",
    flag: false,
    id: "550e8400-e29b-41d4-a716-446655440000",
  });
  assert.equal(omitted.params.length, 7);
  assert.ok(!omitted.params.some((p) => p.name === "syms"));

  // Closed Enum domain violation -> E-VALUE before any network call (§12.2).
  const badEnum = refusal(() => bindSealedParams(entry, { side: "HOLD", min_qty: 1, max_px: "1.00", since: "2026-11-30T00:00:00Z", day: "2026-11-30", flag: true, id: "550e8400-e29b-41d4-a716-446655440000" }));
  assert.equal(badEnum.code, "E-VALUE");
  assert.match(badEnum.suggestion ?? "", /BUY/);

  // Missing required -> E-UNBOUND; unknown param -> E-PARAM; non-integer for UInt32 -> E-TYPE (S23); unzoned instant -> E-TYPE (S15); invalid date -> E-TYPE.
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY" })).code, "E-UNBOUND");
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY", typo: 1 } as never)).code, "E-PARAM");
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY", min_qty: 1.5, max_px: "1.00", since: "2026-11-30T00:00:00Z", day: "2026-11-30", flag: true, id: "550e8400-e29b-41d4-a716-446655440000" })).code, "E-TYPE");
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY", min_qty: -1, max_px: "1.00", since: "2026-11-30T00:00:00Z", day: "2026-11-30", flag: true, id: "550e8400-e29b-41d4-a716-446655440000" })).code, "E-TYPE");
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY", min_qty: 1, max_px: "1.00", since: "2026-11-30 00:00:00", day: "2026-11-30", flag: true, id: "550e8400-e29b-41d4-a716-446655440000" })).code, "E-TYPE");
  assert.equal(refusal(() => bindSealedParams(entry, { side: "BUY", min_qty: 1, max_px: "1.00", since: "2026-11-30T00:00:00Z", day: "2026-02-30", flag: true, id: "550e8400-e29b-41d4-a716-446655440000" })).code, "E-TYPE");
});

test("§12.2 [fixture]: seal() generates deterministic hashes & server artifacts for all 4 targets, guards raw SQL / count disclosure / decision 0032, and prunes dead hashes", () => {
  const qByMilestone = issues
    .filter((r) => [r.state.is.open, r.milestone.eq(param("ms")), r.kind.eq(param.optional("kind"))])
    .select("number", "title", "kind", "milestone")
    .sortBy("number");
  const msDistinct = issues.filter({ state: "open" }).distinctValues("milestone").limit(50);
  const msCounts = issues.filter({ state: "open" }).valueCounts("milestone").limit(50);
  const qClosed = questions.find((q) => q.id === "closed")!.frame();

  // handlers + count-free distinctValues -> zero warnings, valid XML, baked 'open' literal not in caller params.
  const hClean = seal(
    { by_ms: qByMilestone, closed: qClosed },
    { target: "handlers", parameterOptions: { by_ms: { ms: msDistinct } } },
  );
  assert.equal(hClean.warnings.length, 0);
  assert.match(hClean.serverArtifact, /<type>predefined_query_handler<\/type>/);
  assert.match(hClean.serverArtifact, /\/q\/[0-9a-f]{64}/);
  assert.match(hClean.serverArtifact, /addNanoseconds\(\{now:DateTime64\(9, 'UTC'\)\}/);
  assert.doesNotMatch(hClean.serverArtifact, /\bnow\(\)/);

  const byMsEntry = hClean.manifest.queries.find((q) => q.alias === "by_ms")!;
  assert.deepEqual(byMsEntry.parameters.map((p) => p.name), ["ms", "kind"]);
  assert.ok(byMsEntry.parameters[0]!.options, "options hash recorded on parameter");
  // Attempting to tamper with compiler-baked _chdf_p0 is refused as E-PARAM.
  assert.equal(refusal(() => bindSealedParams(byMsEntry, { ms: "M2", _chdf_p0: "closed" } as never)).code, "E-PARAM");

  // Deterministic across runs.
  const hClean2 = seal({ by_ms: qByMilestone, closed: qClosed }, { target: "handlers", parameterOptions: { by_ms: { ms: msDistinct } } });
  assert.deepEqual(hClean.manifest, hClean2.manifest);

  // valueCounts options on public target emits count-disclosure warning (§12.2) unless acknowledged.
  const hWarn = seal({ by_ms: qByMilestone }, { target: "handlers", parameterOptions: { by_ms: { ms: msCounts } } });
  assert.equal(hWarn.warnings.length, 1);
  assert.match(hWarn.warnings[0]!, /count/);
  const hAck = seal({ by_ms: qByMilestone }, { target: "handlers", parameterOptions: { by_ms: { ms: msCounts } }, acknowledgeCountDisclosure: true });
  assert.equal(hAck.warnings.length, 0);

  // endpoints + views + direct targets.
  const ep = seal({ by_ms: qByMilestone }, { target: "endpoints" });
  assert.equal(JSON.parse(ep.serverArtifact).length, 1);
  const vw = seal({ by_ms: qByMilestone }, { target: "views", viewDatabase: "app_views", readerRole: "app_ro" });
  assert.match(vw.serverArtifact, /CREATE OR REPLACE VIEW `app_views`\.`q_[0-9a-f]{64}` SQL SECURITY DEFINER AS/);
  assert.match(vw.serverArtifact, /GRANT SELECT ON `app_views`\.`q_[0-9a-f]{64}` TO `app_ro`/);
  const dir = seal({ by_ms: qByMilestone }, { target: "direct", publicOrigin: true });
  assert.equal(dir.warnings.length, 1);
  assert.match(dir.warnings[0]!, /public browser origin/);

  // Raw SQL refused unless allowRaw: true.
  const rawFrame = issues.filter((r) => sql`${r.number} > 0`.as(t.Bool));
  assert.equal(refusal(() => seal({ raw: rawFrame }, { target: "handlers" })).code, "E-IR");
  assert.ok(seal({ raw: rawFrame }, { target: "handlers", allowRaw: true }).manifest.queries.length === 1);

  // Guarded optional-parameter disjunction refused on views/handlers (decision 0032), allowed on direct.
  const guarded = issues.filter((r) => r.milestone.eq(param.optional("a")).or(r.title.eq(param.optional("b"))).and(r.state.is.open));
  assert.equal(refusal(() => seal({ guarded }, { target: "handlers" })).code, "E-CAPABILITY");
  assert.equal(refusal(() => seal({ guarded }, { target: "views" })).code, "E-CAPABILITY");
  assert.ok(seal({ guarded }, { target: "direct" }).manifest.queries.length === 1);

  // pruneHashes identifies deployed hashes no longer referenced by any manifest.
  const deadHash = "f".repeat(64);
  const activeHash = hClean.manifest.queries[0]!.hash;
  assert.deepEqual(pruneHashes([hClean.manifest], [activeHash, deadHash]), [deadHash]);

  // Duplicate user aliases compiling to the exact same hash are refused (never silently dropped); shared options deduplicate cleanly.
  assert.equal(refusal(() => seal({ a: qByMilestone, b: qByMilestone }, { target: "handlers" })).code, "E-IR");
  const q2 = issues.filter((r) => [r.state.is.open, r.milestone.eq(param("ms"))]).select("number");
  const sharedOpts = seal(
    { q1: qByMilestone, q2 },
    { target: "handlers", parameterOptions: { q1: { ms: msDistinct }, q2: { ms: msDistinct } } },
  );
  assert.equal(sharedOpts.manifest.queries.length, 3, "two user queries + one deduplicated options query");

  // Dogfood corpus: seal every native dogfood question across all four targets (decision 0032 applies to open-either).
  const dogfoodAll: Record<string, ReturnType<typeof questions[number]["frame"]>> = {};
  const dogfoodNoGuarded: Record<string, ReturnType<typeof questions[number]["frame"]>> = {};
  for (const dq of questions) {
    try {
      const f = dq.frame();
      f.sql();
      dogfoodAll[dq.id] = f;
      if (dq.id !== "open-either") dogfoodNoGuarded[dq.id] = f;
    } catch {
      // Non-native dogfood questions wait on unbuilt capabilities (e.g. dt.hour()).
    }
  }
  assert.ok(Object.keys(dogfoodAll).length >= 36);
  assert.equal(seal(dogfoodAll, { target: "endpoints" }).manifest.queries.length, Object.keys(dogfoodAll).length);
  assert.equal(seal(dogfoodAll, { target: "direct" }).manifest.queries.length, Object.keys(dogfoodAll).length);
  assert.equal(seal(dogfoodNoGuarded, { target: "handlers" }).manifest.queries.length, Object.keys(dogfoodNoGuarded).length);
  assert.equal(seal(dogfoodNoGuarded, { target: "views" }).manifest.queries.length, Object.keys(dogfoodNoGuarded).length);
  assert.equal(refusal(() => seal(dogfoodAll, { target: "handlers" })).code, "E-CAPABILITY");
});

test("§12.2, L8 [fixture]: endpoint transport sends ZERO SQL on wire for handlers/endpoints, refuses CompiledQuery & unknown hashes, and enforces headers-only auth", async () => {
  const q = issues
    .filter((r) => [r.state.is.open, r.milestone.eq(param("ms")), r.kind.eq(param.optional("kind"))])
    .select("number", "title");
  const sealed = seal({ q }, { target: "handlers" });
  const entry = sealed.manifest.queries[0]!;

  const captured: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  // Minimal valid empty RowBinaryWithNamesAndTypes response for (number UInt32, title String): 2 cols, names, types, 0 rows.
  const enc = new TextEncoder();
  const strPart = (s: string) => { const b = enc.encode(s); return [b.length, ...b]; };
  const emptyRb = new Uint8Array([2, ...strPart("number"), ...strPart("title"), ...strPart("UInt32"), ...strPart("String")]);

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body,
    });
    return new Response(emptyRb, { status: 200 });
  }) as typeof globalThis.fetch;

  const transport = createEndpointTransport({
    manifest: sealed.manifest,
    url: "https://analytics.example.com/api",
    auth: { headers: { user: "public_ro", key: "pub-token" } },
    fetch: mockFetch,
  });

  // Refuses CompiledQuery SQL and unknown hashes.
  assert.equal(
    (await refusalAsync(() => transport.execute({ queryId: "1", query: q.bind({ ms: "M2" }).sql(), small: true }))).code,
    "E-CAPABILITY",
  );
  assert.equal(
    (await refusalAsync(() => transport.execute({ queryId: "2", query: { hash: "0".repeat(64), params: [] }, small: true }))).code,
    "E-NAME",
  );
  assert.equal(captured.length, 0);

  // Execute via createSealedClient with optional param omitted -> zero SQL on wire, presence flag = 0, headers-only auth.
  const client = createSealedClient(sealed.manifest, { transport });
  const tbl = await client.run("q", { ms: "M2" });
  assert.equal(tbl.numRows, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.method, "POST");
  assert.equal(captured[0]!.body, undefined, "handlers sends NO SQL body");
  assert.doesNotMatch(captured[0]!.url, /SELECT|FROM|WHERE|public_ro|pub-token/i);
  assert.match(captured[0]!.url, new RegExp(`/api/q/${entry.hash}\\?`));
  assert.match(captured[0]!.url, /param_ms=M2/);
  assert.match(captured[0]!.url, /param__chdf_set_kind=0/);
  assert.equal(captured[0]!.headers["x-clickhouse-user"], "public_ro");
  assert.equal(captured[0]!.headers["x-clickhouse-key"], "pub-token");

  // Execute with optional param present -> presence flag = 1.
  await client.run("q", { ms: "M2", kind: "bug" });
  assert.match(captured[1]!.url, /param__chdf_set_kind=1/);
  assert.match(captured[1]!.url, /param_kind=bug/);

  // HTTP 403 / exception code becomes E-SERVER.
  const errClient = createSealedClient(sealed.manifest, {
    url: "https://analytics.example.com",
    fetch: (async () => new Response("Code: 497. Access denied", { status: 403, headers: { "x-clickhouse-exception-code": "497" } })) as typeof globalThis.fetch,
  });
  const srvErr = await refusalAsync(() => errClient.run("q", { ms: "M2" }));
  assert.equal(srvErr.code, "E-SERVER");
  assert.equal(srvErr.server?.code, 497);
});

test("§12.2 [fixture]: chdf CLI runs check, seal (--prune), and produces verified manifests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-test-"));
  try {
    const modPath = join(dir, "queries.mjs");
    writeFileSync(
      modPath,
      [
        `import { tableRef, t, param } from ${JSON.stringify(join(process.cwd(), "src/index.ts"))};`,
        `const items = tableRef("shop", "items", { id: t.UInt32, status: t.Enum("open", "closed"), tag: t.String });`,
        `export const queries = {`,
        `  by_status: items.filter((r) => [r.status.eq(param("status")), r.tag.eq(param.optional("tag"))]).select("id", "tag").sortBy("id"),`,
        `};`,
        `export const parameterOptions = {`,
        `  by_status: { tag: items.distinctValues("tag").limit(20) },`,
        `};`,
      ].join("\n"),
      "utf8",
    );
    const outDir = join(dir, "out");
    const deployedPath = join(dir, "deployed.json");
    const staleHash = "e".repeat(64);
    writeFileSync(deployedPath, JSON.stringify([staleHash]), "utf8");

    const logs: string[] = [];
    const errs: string[] = [];
    const io = { stdout: (s: string) => logs.push(s), stderr: (s: string) => errs.push(s) };

    assert.equal(await runCli(["check", modPath], io), 0);
    assert.match(logs.join("\n"), /ok\s+by_status/);

    logs.length = 0;
    assert.equal(await runCli(["seal", modPath, "--target", "handlers", "--out", outDir, "--prune", deployedPath], io), 0);
    assert.equal(errs.length, 0);
    assert.match(logs.join("\n"), /Sealed 2 query\(ies\) \[handlers\]/);
    assert.match(logs.join("\n"), new RegExp(staleHash));

    const manifest = verifyManifest(JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")));
    assert.equal(manifest.target, "handlers");
    assert.equal(manifest.queries.length, 2);
    const xml = readFileSync(join(outDir, "handlers.xml"), "utf8");
    assert.match(xml, /<type>predefined_query_handler<\/type>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§4.1 [fixture]: chdf pull degrades cleanly when ClickHouse denies system.functions/settings (497) and withholds create_table_query (#123)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-pull-497-"));
  const encStr = (s: string): Buffer => {
    const b = Buffer.from(s, "utf8");
    const len: number[] = [];
    let n = b.length;
    do { len.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0)); n >>>= 7; } while (n > 0);
    return Buffer.concat([Buffer.from(len), b]);
  };
  const rowBinary = (cols: readonly string[], rows: readonly Record<string, string>[]): Buffer => {
    const parts: Buffer[] = [Buffer.from([cols.length])];
    for (const c of cols) parts.push(encStr(c));
    for (const _ of cols) parts.push(encStr("String"));
    for (const row of rows) for (const c of cols) parts.push(encStr(row[c] ?? ""));
    return Buffer.concat(parts);
  };
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const sql = Buffer.concat(chunks).toString("utf8");
      const send = (cols: readonly string[], rows: readonly Record<string, string>[]) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(rowBinary(cols, rows));
      };
      if (/system\.settings/.test(sql) || /system\.functions/.test(sql) || /system\.aggregate_function_combinators/.test(sql)) {
        res.writeHead(403, { "x-clickhouse-exception-code": "497" });
        res.end("Code: 497. DB::Exception: restricted_user: Not enough privileges.");
        return;
      }
      if (/SELECT version\(\)/.test(sql)) return send(["v"], [{ v: "26.11.7.10" }]);
      if (/FROM system\.tables/.test(sql)) {
        return send(
          ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
          [{
            database: "shop",
            name: "orders",
            engine: "MergeTree",
            comment: "orders",
            sorting_key: "id, secret_key",
            primary_key: "id, secret_key",
            partition_key: "toYYYYMM(secret_ts)",
            sampling_key: "",
            rows: "10",
            bytes: "100",
            definition: "",
          }],
        );
      }
      if (/FROM system\.columns/.test(sql)) {
        return send(
          ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
          [{
            database: "shop",
            table: "orders",
            name: "id",
            ordinal: "1",
            type: "UInt32",
            comment: "",
            default_kind: "",
            sorting: "1",
            primary: "1",
            partition: "0",
            sampling: "0",
            compressed: "40",
          }],
        );
      }
      send(["v"], []);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const out = join(dir, "catalog.json");
    const logs: string[] = [];
    const errs: string[] = [];
    const code = await runCli(
      ["pull", "--url", `http://127.0.0.1:${port}`, "--db", "shop", "--out", out],
      { stdout: (s) => logs.push(s), stderr: (s) => errs.push(s) },
    );
    assert.equal(code, 0, errs.join("\n"));
    assert.match(errs.join("\n"), /497/);
    assert.match(errs.join("\n"), /CREATE TABLE definitions/);
    const snap = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(snap.serverVersion, "26.11.7.10");
    assert.deepEqual(snap.tables[0].sortingKey, ["id"]);
    assert.deepEqual(snap.tables[0].primaryKey, ["id"]);
    assert.equal(snap.tables[0].partitionKey, undefined);
    const cat = catalog(snap) as { db: Record<string, Record<string, unknown>> };
    assert.ok(cat.db["shop"]?.["orders"]);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§12.2 [fixture]: live ClickHouse execution of sealed queries (views DDL, direct, XML handlers gateway, options, relative time, and CLI pull/doctor)", async () => {
  // Always test baked-literal + relative-time + optional-param execution on embedded/configured engine.
  const db = engine("seal_emb");
  db.exec(`CREATE TABLE seal_emb.items (
    id UInt32, status Enum8('open' = 1, 'closed' = 2), kind Enum8('bug' = 1, 'feature' = 2),
    ts DateTime64(3, 'UTC'), label String
  ) ENGINE = Memory`);
  db.load("seal_emb.items", [
    { id: 1, status: "open", kind: "bug", ts: "2026-11-29 10:00:00.000", label: "alpha" },
    { id: 2, status: "open", kind: "feature", ts: "2026-11-28 10:00:00.000", label: "beta" },
    { id: 3, status: "closed", kind: "bug", ts: "2026-11-20 10:00:00.000", label: "gamma" },
  ]);

  const items = tableRef("seal_emb", "items", {
    id: t.UInt32,
    status: t.Enum("open", "closed"),
    kind: t.Enum("bug", "feature"),
    ts: t.DateTime64(3, "UTC"),
    label: t.String,
  });

  const qOpen = items
    .filter((r) => [r.status.is.open, r.kind.eq(param.optional("kind"))])
    .select("id", "kind", "label")
    .sortBy("id");
  const qRecent = items
    .last("5d", { on: "ts" })
    .select("id", "label")
    .sortBy("id");
  const qKinds = items.filter((r) => r.status.is.open).distinctValues("kind").limit(10);

  // Verify sealed direct SQL matches live engine for both omitted and bound optional param + relative time.
  const directSealed = seal(
    { open_items: qOpen, recent_items: qRecent },
    { target: "direct", parameterOptions: { open_items: { kind: qKinds } } },
  );
  const openEntry = directSealed.manifest.queries.find((q) => q.alias === "open_items")!;
  const recentEntry = directSealed.manifest.queries.find((q) => q.alias === "recent_items")!;
  assert.ok("sql" in openEntry && "sql" in recentEntry);
  assert.deepEqual(
    db.query(openEntry.sql, { _chdf_set_kind: "0", kind: "bug" }),
    [{ id: "1", kind: "bug", label: "alpha" }, { id: "2", kind: "feature", label: "beta" }],
  );
  assert.deepEqual(
    db.query(openEntry.sql, { _chdf_set_kind: "1", kind: "bug" }),
    [{ id: "1", kind: "bug", label: "alpha" }],
  );
  assert.deepEqual(
    db.query(recentEntry.sql, { now: "2026-11-30 12:00:00.000000000" }),
    [{ id: "1", label: "alpha" }, { id: "2", label: "beta" }],
  );

  // Live HTTP ClickHouse integration (when CHDF_ENGINE_URL or local Docker ClickHouse on 28123/28141 is reachable).
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/?query=SELECT+1`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const testDb = `chdf_seal_live_${process.pid}`;
  const viewDb = `${testDb}_views`;
  const execHttp = async (statement: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: statement });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  };

  try {
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`);
    await execHttp(`DROP DATABASE IF EXISTS ${viewDb}`);
    await execHttp(`CREATE DATABASE ${testDb}`);
    await execHttp(`CREATE TABLE ${testDb}.items (
      id UInt32, status Enum8('open' = 1, 'closed' = 2), kind Enum8('bug' = 1, 'feature' = 2),
      ts DateTime64(3, 'UTC'), label String
    ) ENGINE = Memory`);
    await execHttp(`INSERT INTO ${testDb}.items VALUES
      (1, 'open', 'bug', '2026-11-29 10:00:00.000', 'alpha'),
      (2, 'open', 'feature', '2026-11-28 10:00:00.000', 'beta'),
      (3, 'closed', 'bug', '2026-11-20 10:00:00.000', 'gamma')`);

    const liveItems = tableRef(testDb, "items", {
      id: t.UInt32,
      status: t.Enum("open", "closed"),
      kind: t.Enum("bug", "feature"),
      ts: t.DateTime64(3, "UTC"),
      label: t.String,
    });
    const liveQueries = {
      open_items: liveItems.filter((r) => [r.status.is.open, r.kind.eq(param.optional("kind"))]).select("id", "kind", "label").sortBy("id"),
      recent_items: liveItems.last("5d", { on: "ts" }).select("id", "label").sortBy("id"),
    };
    const liveOpts = { open_items: { kind: liveItems.filter((r) => r.status.is.open).distinctValues("kind").limit(10) } };

    // 1. Target `views`: apply generated DDL (CREATE OR REPLACE VIEW ... SQL SECURITY DEFINER) and execute via chdf/sealed!
    const viewsOut = seal(liveQueries, { target: "views", viewDatabase: viewDb, parameterOptions: liveOpts });
    await execHttp(`CREATE DATABASE IF NOT EXISTS ${viewDb}`);
    for (const stmt of viewsOut.serverArtifact.split(";\n")) {
      const trimmed = stmt.replace(/^--.*$/gm, "").trim();
      if (!trimmed || /^GRANT\s+/i.test(trimmed)) continue;
      await execHttp(trimmed);
    }
    const plainRows = (tbl: { rows(): IterableIterator<Record<string, unknown>> }) => [...tbl.rows()].map((r) => ({ ...r }));
    const viewsClient = createSealedClient(viewsOut.manifest, { url: liveUrl });
    const allOpen = await viewsClient.run("open_items");
    assert.deepEqual(plainRows(allOpen), [
      { id: 1, kind: "bug", label: "alpha" },
      { id: 2, kind: "feature", label: "beta" },
    ]);
    const onlyBugs = await viewsClient.run("open_items", { kind: "bug" });
    assert.deepEqual(plainRows(onlyBugs), [{ id: 1, kind: "bug", label: "alpha" }]);
    const recent = await viewsClient.run("recent_items", { now: "2026-11-30T12:00:00Z" });
    assert.deepEqual(plainRows(recent), [{ id: 1, label: "alpha" }, { id: 2, label: "beta" }]);
    const kindOpts = await viewsClient.options("open_items", "kind");
    assert.deepEqual(plainRows(kindOpts), [{ value: "bug" }, { value: "feature" }]);
    // Closed Enum refused client-side before touching server.
    assert.equal((await refusalAsync(() => viewsClient.run("open_items", { kind: "invalid_kind" }))).code, "E-VALUE");

    // 2. Target `direct`: execute via chdf/sealed against live ClickHouse!
    const directOut = seal(liveQueries, { target: "direct", parameterOptions: liveOpts });
    const directClient = createSealedClient(directOut.manifest, { url: liveUrl });
    assert.deepEqual(plainRows(await directClient.run("open_items", { kind: "feature" })), [{ id: 2, kind: "feature", label: "beta" }]);

    // 3. Target `handlers`: stand up a local HTTP gateway parsing the generated handlers.xml rules -> ZERO SQL on wire!
    const handlersOut = seal(liveQueries, { target: "handlers", parameterOptions: liveOpts });
    const routeSql = new Map<string, string>();
    for (const m of handlersOut.serverArtifact.matchAll(/<url>([^<]+)<\/url>[\s\S]*?<query><!\[CDATA\[([\s\S]*?)\]\]><\/query>/g)) {
      routeSql.set(m[1]!, m[2]!);
    }
    assert.equal(routeSql.size, 3);
    let sawSqlOnWire = false;
    const proxy = createServer(async (req, res) => {
      const parsed = new URL(req.url!, "http://127.0.0.1");
      if (/SELECT|FROM/i.test(parsed.search)) sawSqlOnWire = true;
      const sqlText = routeSql.get(parsed.pathname);
      if (!sqlText) { res.writeHead(404); res.end("Not found"); return; }
      const chRes = await fetch(`${liveUrl}/${parsed.search}`, { method: "POST", body: sqlText });
      const body = new Uint8Array(await chRes.arrayBuffer());
      res.writeHead(chRes.status, { "content-type": "application/octet-stream" });
      res.end(body);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const port = (proxy.address() as { port: number }).port;
      const handlersClient = createSealedClient(handlersOut.manifest, { url: `http://127.0.0.1:${port}` });
      assert.deepEqual(plainRows(await handlersClient.run("open_items")), [
        { id: 1, kind: "bug", label: "alpha" },
        { id: 2, kind: "feature", label: "beta" },
      ]);
      assert.deepEqual(plainRows(await handlersClient.run("open_items", { kind: "bug" })), [{ id: 1, kind: "bug", label: "alpha" }]);
      assert.deepEqual(plainRows(await handlersClient.options("open_items", "kind")), [{ value: "bug" }, { value: "feature" }]);
      assert.equal(sawSqlOnWire, false);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
    }

    // 4. CLI `doctor` and `pull` against live ClickHouse!
    const cliDir = mkdtempSync(join(tmpdir(), "chdf-cli-live-"));
    try {
      const snapOut = join(cliDir, "catalog.json");
      const typesOut = join(cliDir, "catalog.d.ts");
      const profiledOut = join(cliDir, "catalog.profiled.json");
      const profiledTypesOut = join(cliDir, "catalog.profiled.d.ts");
      const logs: string[] = [];
      const io = { stdout: (s: string) => logs.push(s), stderr: (s: string) => logs.push(s) };
      assert.equal(await runCli(["doctor", "--url", liveUrl], io), 0);
      assert.match(logs.join("\n"), /ClickHouse/);
      logs.length = 0;
      assert.equal(await runCli(["pull", "--url", liveUrl, "--db", testDb, "--out", snapOut, "--types", typesOut], io), 0);
      assert.match(logs.join("\n"), /Pulled 1 table\(s\)/);
      const pulledSnap = JSON.parse(readFileSync(snapOut, "utf8"));
      const cat = catalog(pulledSnap) as { db: Record<string, Record<string, unknown>> };
      assert.ok(cat.db[testDb]?.["items"], "pulled snapshot loads cleanly in catalog()");
      assert.match(readFileSync(typesOut, "utf8"), /items/);

      logs.length = 0;
      assert.equal(
        await runCli(
          ["pull", "--url", liveUrl, "--db", testDb, "--profile", "--profile-rows", "1000", "--out", profiledOut, "--types", profiledTypesOut],
          io,
        ),
        0,
        logs.join("\n"),
      );
      assert.match(logs.join("\n"), /profiled 2 column\(s\)/);
      const profiledSnap = JSON.parse(readFileSync(profiledOut, "utf8"));
      assert.equal(profiledSnap.catalogVersion, pulledSnap.catalogVersion);
      assert.equal(readFileSync(profiledTypesOut, "utf8"), readFileSync(typesOut, "utf8"));
      const labelObs = profiledSnap.observations.find((o: { column: string }) => o.column === "label");
      assert.ok(labelObs, "label column observed by chdf pull --profile");
      assert.equal(labelObs.observed.complete, true);
      assert.deepEqual(labelObs.values, [{ value: "alpha" }, { value: "beta" }, { value: "gamma" }]);
      const profCat = catalog(profiledSnap) as { db: Record<string, Record<string, any>> };
      const profAdvice = profCat.db[testDb]!["items"].filter((r: any) => r.label.eq("delta")).advise();
      assert.ok(profAdvice.some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));
    } finally {
      rmSync(cliDir, { recursive: true, force: true });
    }
  } finally {
    await execHttp(`DROP DATABASE IF EXISTS ${viewDb}`);
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`);
  }
});

test("§8.2, §8.3, §12.2, L11 [fixture]: Decision 0131 (#396) SealManifest governance block, chdf check advisory codes, and strict governance flags on seal() / chdf check / chdf seal", async () => {
  const bars = tableRef("mkt", "bars", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    px: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true });

  // 1. Clean causal query vs query with model assumption vs non-causal query
  const cleanQ = tableRef("mkt", "clean", { id: t.UInt32, px: t.Float64 }).filter((r) => r.px.gt(0)).select("id", "px");
  const assumedQ = bars
    .withRoles({ assumptions: ["custom.model: diagonal vol proxy"] })
    .select("sym", "ts", "px");
  const nonCausalQ = bars
    .assign((r) => ({ next_px: r.px.shift(-1, { by: ["sym"], orderBy: ["ts"] }) }))
    .select("sym", "ts", "next_px");
  const exemptedNonCausalQ = bars
    .assign((r) => ({ next_px_exempt: r.px.shift(-1, { by: ["sym"], orderBy: ["ts"] }) }))
    .select("sym", "ts", "next_px_exempt")
    .expect(law.causal({ allowLookahead: ["next_px_exempt"] }));

  // Seal populates `governance` (`ledger`, `causal`, `advisories`, `roles`) and round-trips through verifyManifest.
  const sealed = seal(
    { clean: cleanQ, assumed: assumedQ, non_causal: nonCausalQ, exempted: exemptedNonCausalQ },
    { target: "handlers" },
  );
  const verified = verifyManifest(JSON.parse(JSON.stringify(sealed.manifest)));
  const byAlias = Object.fromEntries(verified.queries.map((q) => [q.alias, q]));

  assert.equal(byAlias["clean"]!.governance!.causal.ok, true);
  assert.deepEqual(byAlias["clean"]!.governance!.ledger.entries, []);
  assert.deepEqual(byAlias["clean"]!.governance!.advisories, []);

  assert.equal(byAlias["assumed"]!.governance!.causal.ok, true);
  assert.equal(byAlias["assumed"]!.governance!.ledger.entries.length, 1);
  assert.equal(byAlias["assumed"]!.governance!.ledger.entries[0]!.source, "model");
  assert.deepEqual(
    byAlias["assumed"]!.governance!.advisories.map((a) => a.code),
    ["A-MODEL-ASSUMPTION"],
  );
  assert.equal(byAlias["assumed"]!.governance!.roles.eventTime, "ts");
  assert.ok(Object.isFrozen(byAlias["assumed"]!.governance), "governance block must be deeply frozen");

  assert.equal(byAlias["non_causal"]!.governance!.causal.ok, false);
  assert.ok(byAlias["non_causal"]!.governance!.causal.violations.length > 0);

  assert.equal(byAlias["exempted"]!.governance!.causal.ok, true);
  assert.deepEqual(byAlias["exempted"]!.governance!.causal.allowLookahead, ["next_px_exempt"]);

  // Backward compatibility: manifests omitting `governance` still pass verifyManifest().
  const legacyRaw = JSON.parse(JSON.stringify(sealed.manifest));
  for (const q of legacyRaw.queries) delete q.governance;
  const legacyVerified = verifyManifest(legacyRaw);
  assert.equal(legacyVerified.queries[0]!.governance, undefined);

  // L11 security: prototype pollution or unexpected keys inside `governance` are refused with E-IR.
  const pollutedGov = JSON.parse(JSON.stringify(sealed.manifest));
  pollutedGov.queries[0].governance.extra = 1;
  assert.equal(refusal(() => verifyManifest(pollutedGov)).code, "E-IR");
  const protoGov = JSON.parse(JSON.stringify(sealed.manifest));
  protoGov.queries[0].governance.roles = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(refusal(() => verifyManifest(protoGov)).code, "E-IR");

  // 2. Programmatic seal() strict governance flags
  assert.doesNotThrow(() => seal({ clean: cleanQ }, { target: "handlers", requireCausal: true, noAssumptions: true, failOnAdvisory: true }));
  assert.equal(refusal(() => seal({ non_causal: nonCausalQ }, { target: "handlers", requireCausal: true })).code, "E-LAW");
  assert.doesNotThrow(() => seal({ exempted: exemptedNonCausalQ }, { target: "handlers", requireCausal: true }));
  assert.equal(refusal(() => seal({ assumed: assumedQ }, { target: "handlers", noAssumptions: true })).code, "E-LAW");
  assert.equal(refusal(() => seal({ assumed: assumedQ }, { target: "handlers", failOnAdvisory: true })).code, "E-LAW");

  // 3. CLI `chdf check` prints advisory codes and enforces --require-causal, --no-assumptions, --fail-on-advisory on BOTH `check` and `seal`!
  const dir = mkdtempSync(join(tmpdir(), "chdf-gov-cli-"));
  try {
    const cleanMod = join(dir, "clean.mjs");
    const assumedMod = join(dir, "assumed.mjs");
    const nonCausalMod = join(dir, "noncausal.mjs");
    const idxPath = JSON.stringify(join(process.cwd(), "src/index.ts"));
    const futPath = JSON.stringify(join(process.cwd(), "src/packs/futures.ts"));

    writeFileSync(
      cleanMod,
      [
        `import { tableRef, t } from ${idxPath};`,
        `const tbl = tableRef("mkt", "clean", { id: t.UInt32, px: t.Float64 });`,
        `export const queries = { clean: tbl.filter((r) => r.px.gt(0)).select("id", "px") };`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      assumedMod,
      [
        `import { tableRef, t } from ${idxPath};`,
        `const tbl = tableRef("mkt", "a", { id: t.UInt32, px: t.Float64 }).withRoles({ assumptions: ["test.model: flat curve proxy"] });`,
        `export const queries = { assumed: tbl.select("id", "px") };`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      nonCausalMod,
      [
        `import { tableRef, t, law } from ${idxPath};`,
        `import { panamaAdjust } from ${futPath};`,
        `const bars = tableRef("fut", "bars", { root: t.String, date: t.Date, contract: t.String, close: t.Float64, prev_close: t.Float64 }).expect(law.unique("root", "date"), { assume: true });`,
        `export const queries = { panama: bars.pipe(panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", by: "root", orderBy: "date" })) };`,
      ].join("\n"),
      "utf8",
    );

    const runCapture = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    // Clean module passes all strict flags on both `check` and `seal` (and flag ordering before/after positional works!).
    const okCheck = await runCapture(["check", "--require-causal", "--no-assumptions", "--fail-on-advisory", cleanMod]);
    assert.equal(okCheck.code, 0, okCheck.err);
    assert.match(okCheck.out, /advisories=0$/m);
    const okSeal = await runCapture(["seal", cleanMod, "--target", "handlers", "--out", join(dir, "s_clean"), "--require-causal", "--no-assumptions", "--fail-on-advisory"]);
    assert.equal(okSeal.code, 0, okSeal.err);

    // `chdf check` prints actual advisory codes `[A-MODEL-ASSUMPTION, A-NONCAUSAL]`.
    const panCheck = await runCapture(["check", nonCausalMod]);
    assert.equal(panCheck.code, 0);
    assert.match(panCheck.out, /advisories=2 \[A-MODEL-ASSUMPTION, A-NONCAUSAL\]/);

    // Strict flags fail on `chdf check`
    assert.equal((await runCapture(["check", nonCausalMod, "--require-causal"])).code, 1);
    assert.equal((await runCapture(["check", assumedMod, "--no-assumptions"])).code, 1);
    assert.equal((await runCapture(["check", assumedMod, "--fail-on-advisory"])).code, 1);

    // Strict flags fail on `chdf seal`
    assert.equal((await runCapture(["seal", nonCausalMod, "--target", "handlers", "--out", join(dir, "s_nc"), "--require-causal"])).code, 1);
    assert.equal((await runCapture(["seal", assumedMod, "--target", "handlers", "--out", join(dir, "s_na"), "--no-assumptions"])).code, 1);
    assert.equal((await runCapture(["seal", assumedMod, "--target", "handlers", "--out", join(dir, "s_fa"), "--fail-on-advisory"])).code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

