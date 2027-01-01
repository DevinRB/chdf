// M4 thin slice (SEAL1 #285; spec §3.2, §12.2; L8, L10, L11; decision 0083).
// Tests compiler-free `chdf/sealed`, build-time `chdf/seal`, and `chdf` CLI end-to-end,
// including live ClickHouse execution for `views`, `direct`, and XML-driven `handlers`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { encodeArrowStream } from "../src/arrow.ts";
import { ago, catalog, ChdfError, count, law, now, param, sql, subquery, t, tableRef } from "../src/index.ts";
import { runCli } from "../src/cli.ts";
import { fromRows } from "../src/io.ts";
import { pruneHashes, seal, sealedTypesOf } from "../src/seal.ts";
import {
  bindSealedParams,
  canonicalManifestPayload,
  createEndpointTransport,
  createSealedClient,
  createSealedHandler,
  decodeCursor,
  encodeCursor,
  migrateManifest,
  signManifest,
  signManifestAsync,
  verifyManifest,
  verifyManifestSignature,
  verifyManifestSignatureAsync,
} from "../src/sealed.ts";
import { createRowBinaryDecoder } from "../src/rowbinary.ts";
import { constantTimeEqualHex, hmacSha256Hex, sha256Bytes, sha256Hex } from "../src/sha256.ts";
import { deltaLake, iceberg, mysql, postgres, r2, s3, s3Tables } from "../src/sources.ts";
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
  for (const forbidden of ["src/sql.ts", "src/expr.ts", "src/bind.ts", "src/frame.ts", "src/load.ts", "src/catalog.ts", "src/roles.ts", "src/evidence.ts", "src/formula.ts", "src/rewrite.ts", "src/connect.ts", "src/transport.ts", "src/seal.ts", "src/cli.ts", "src/arrow.ts", "src/model.ts", "src/source.ts", "src/local.ts", "src/io.ts"]) {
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

  // Valid legacy 0.5 handlers manifest migrates cleanly to frozen 1.0 shape.
  const ok = verifyManifest({ sealVersion: "0.5", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}` }] });
  assert.ok(Object.isFrozen(ok));
  assert.ok(Object.isFrozen(ok.queries[0]));
  assert.equal(ok.sealVersion, "1.0");
  assert.equal(ok.migratedFrom, "0.5");

  // Native 1.0 manifest verifies cleanly without migratedFrom.
  const okV1 = verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}` }] });
  assert.equal(okV1.sealVersion, "1.0");
  assert.equal(okV1.migratedFrom, undefined);

  // SQL forbidden in handlers / endpoints / views manifests (§12.2).
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}`, sql: "SELECT 1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "endpoints", queries: [{ ...baseEntry, route: `/q/${validHash}`, sql: "SELECT 1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "views", queries: [{ ...baseEntry, view: { database: "d", name: "v" }, sql: "SELECT 1" }] })).code, "E-IR");

  // Bad version -> E-MANIFEST; bad target, hash, route traversal, unknown option ref, __proto__, opaque param type -> E-IR.
  assert.equal(refusal(() => verifyManifest({ sealVersion: "2.0", target: "handlers", queries: [] })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "0.4", target: "handlers", queries: [] })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "bogus", queries: [] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [{ ...baseEntry, hash: "not-a-hash", route: "/q/1" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [{ ...baseEntry, route: "/q/../admin" }] })).code, "E-IR");
  assert.equal(refusal(() => verifyManifest({ sealVersion: "1.0", target: "handlers", queries: [{ ...baseEntry, route: `/q/${validHash}?x=1` }] })).code, "E-IR");
  assert.equal(
    refusal(() =>
      verifyManifest({
        sealVersion: "1.0",
        target: "handlers",
        queries: [{ ...baseEntry, route: `/q/${validHash}`, parameters: [{ name: "side", type: "String", required: true, options: "b".repeat(64) }] }],
      }),
    ).code,
    "E-IR",
  );
  assert.equal(refusal(() => verifyManifest(JSON.parse('{"sealVersion":"1.0","target":"handlers","queries":[],"__proto__":{"polluted":true}}'))).code, "E-IR");
  assert.equal(
    refusal(() =>
      verifyManifest({
        sealVersion: "1.0",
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
  assert.equal(sealed.manifest.sealVersion, "1.0");
  const rawManifest = JSON.parse(JSON.stringify(sealed.manifest)) as {
    sealVersion: "1.0";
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

let sharedSealDb: ReturnType<typeof engine> | undefined;
const getSealDb = () => (sharedSealDb ??= engine("seal_emb"));

test("§12.2 [fixture]: live ClickHouse execution of sealed queries (views DDL, direct, XML handlers gateway, options, relative time, and CLI pull/doctor)", async () => {
  // Always test baked-literal + relative-time + optional-param execution on embedded/configured engine.
  const db = getSealDb();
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
  const cleanRegexQ = tableRef("mkt", "clean", { id: t.UInt32, display_name: t.String }).select((r) => ({
    id: r.id,
    norm: r.display_name.str.upper().str.replaceRegex("[^A-Z0-9]", ""),
  }));
  assert.doesNotThrow(() => seal({ clean: cleanQ, clean_regex: cleanRegexQ }, { target: "handlers", requireCausal: true, noAssumptions: true, failOnAdvisory: true }));
  assert.equal(refusal(() => seal({ non_causal: nonCausalQ }, { target: "handlers", requireCausal: true })).code, "E-LAW");
  assert.doesNotThrow(() => seal({ exempted: exemptedNonCausalQ }, { target: "handlers", requireCausal: true }));

  // Regression (#619): sealing a query whose upstream expect(law.causal({ allowLookahead })) column was projected/aggregated away does not throw E-NAME.
  const projectedAwayExemptQ = bars
    .assign((r) => ({ next_px_tmp: r.px.shift(-1, { by: ["sym"], orderBy: ["ts"] }) }))
    .expect(law.causal({ allowLookahead: ["next_px_tmp"] }))
    .groupBy("sym")
    .agg((r) => ({ max_px: r.px.max() }));
  const sealedProj = seal({ proj: projectedAwayExemptQ }, { target: "handlers", requireCausal: true });
  assert.equal(sealedProj.manifest.queries[0]!.governance!.causal.ok, true);
  assert.deepEqual(sealedProj.manifest.queries[0]!.governance!.causal.allowLookahead, []);

  // Downstream expect(law.causal({ allowLookahead })) supersedes an upstream one whose column was dropped.
  const aggregatedExemptQ = bars
    .assign((r) => ({ next_px_tmp: r.px.shift(-1, { by: ["sym"], orderBy: ["ts"] }) }))
    .expect(law.causal({ allowLookahead: ["next_px_tmp"] }))
    .groupBy("sym")
    .agg((r) => ({ max_next_px: r.next_px_tmp.max() }))
    .expect(law.causal({ allowLookahead: ["max_next_px"] }));
  const sealedAgg = seal({ agg: aggregatedExemptQ }, { target: "handlers", requireCausal: true });
  assert.equal(sealedAgg.manifest.queries[0]!.governance!.causal.ok, true);
  assert.deepEqual(sealedAgg.manifest.queries[0]!.governance!.causal.allowLookahead, ["max_next_px"]);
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

// ---- Wave B2 (#419, decision 0135) tests -----------------------------------

function makeRowBinaryTwoCols(rows: readonly { readonly id: number; readonly label: string }[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const strPart = (s: string): number[] => {
    const b = enc.encode(s);
    const len: number[] = [];
    let n = b.length;
    do { len.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0)); n >>>= 7; } while (n > 0);
    return [...len, ...b];
  };
  const bytes: number[] = [2, ...strPart("id"), ...strPart("label"), ...strPart("UInt32"), ...strPart("String")];
  for (const r of rows) {
    bytes.push(r.id & 0xff, (r.id >>> 8) & 0xff, (r.id >>> 16) & 0xff, (r.id >>> 24) & 0xff, ...strPart(r.label));
  }
  return new Uint8Array(bytes);
}

test("L9 [fixture]: views and direct targets omit wait_end_of_query=1 by default (ClickHouse Cloud readonly=1) and send it only when waitEndOfQuery: true (§12.2, decision 0135)", async () => {
  const tbl = tableRef("shop", "items", { id: t.UInt32, label: t.String });
  const q = tbl.filter((r) => r.id.ge(param("min_id"))).select("id", "label");
  const rb = makeRowBinaryTwoCols([{ id: 7, label: "ok" }]);

  for (const target of ["views", "direct"] as const) {
    const sealed = seal({ q }, { target });
    const seenUrls: string[] = [];
    // Strict ClickHouse Cloud readonly=1 mock: rejects any wait_end_of_query parameter with Code 164 (READONLY).
    const readonlyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("wait_end_of_query") || (init?.body instanceof FormData && init.body.has("wait_end_of_query"))) {
        return new Response("Code: 164. DB::Exception: Cannot modify 'wait_end_of_query' setting in readonly mode. (READONLY)", {
          status: 403,
          headers: { "x-clickhouse-exception-code": "164" },
        });
      }
      return new Response(rb, { status: 200, headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } });
    }) as typeof globalThis.fetch;

    // Default (waitEndOfQuery omitted -> false) succeeds cleanly under strict readonly=1!
    const roClient = createSealedClient(sealed.manifest, { url: "https://cloud.clickhouse.invalid", fetch: readonlyFetch, arrow: false });
    const res = await roClient.run("q", { min_id: 1 });
    assert.equal(res.numRows, 1);
    assert.equal(res.col("id").get(0), 7);
    assert.equal(seenUrls.length, 1);
    assert.doesNotMatch(seenUrls[0]!, /wait_end_of_query/, `${target} must NOT send wait_end_of_query by default`);

    // Explicit opt-in waitEndOfQuery: true DOES send wait_end_of_query=1 (and strict readonly=1 rejects with Code 164).
    const optInClient = createSealedClient(sealed.manifest, {
      url: "https://cloud.clickhouse.invalid",
      fetch: readonlyFetch,
      waitEndOfQuery: true,
      arrow: false,
      retry: false,
    });
    const err = await refusalAsync(() => optInClient.run("q", { min_id: 1 }));
    assert.equal(err.code, "E-SERVER");
    assert.equal(err.server?.code, 164);
    assert.equal(err.httpStatus, 403);
    assert.equal(err.retryable, false);
    assert.match(seenUrls[1]!, /wait_end_of_query=1/, `${target} must send wait_end_of_query=1 when waitEndOfQuery: true`);
  }
});

test("L8 [fixture]: endpoints and handlers switch automatically to multipart/form-data when parameters exceed 4 KB (§9.2, §12.2, decision 0135)", async () => {
  const tbl = tableRef("shop", "items", { id: t.UInt32, sym: t.String, label: t.String });
  const q = tbl.filter((r) => r.sym.isIn(param.optional("syms"))).select("id", "label");
  const bigSyms = Array.from({ length: 600 }, (_, i) => `SYM_${String(i).padStart(4, "0")}`);
  const rb = makeRowBinaryTwoCols([{ id: 1, label: "hit" }]);

  for (const target of ["handlers", "endpoints"] as const) {
    const sealed = seal({ q }, { target });
    const captured: { url: string; method: string; body: unknown }[] = [];
    const client = createSealedClient(sealed.manifest, {
      url: "https://sealed.example.invalid",
      arrow: false,
      fetch: (async (input, init) => {
        captured.push({ url: String(input), method: init?.method ?? "GET", body: init?.body });
        return new Response(rb, { status: 200 });
      }) as typeof globalThis.fetch,
    });

    const out = await client.run("q", { syms: bigSyms });
    assert.equal(out.numRows, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.method, "POST");
    assert.ok(captured[0]!.url.length < 256, `${target} multipart URL must stay short (got ${captured[0]!.url.length})`);
    assert.match(captured[0]!.url, /\?query_id=/);
    assert.ok(captured[0]!.body instanceof FormData, `${target} >4KB params must switch to FormData`);
    const form = captured[0]!.body as FormData;
    assert.equal(form.get("param__chdf_set_syms"), "1");
    const sentSyms = String(form.get("param_syms"));
    assert.ok(sentSyms.includes("'SYM_0000'") && sentSyms.includes("'SYM_0599'"));
  }
});

test("L9 [fixture]: createEndpointTransport detects mid-stream __exception__, parses X-ClickHouse-Summary stats & row count, enforces retries/timeouts/idleTimeout, and wraps errors (§9.4, §12.2, decision 0135)", async () => {
  const tbl = tableRef("shop", "items", { id: t.UInt32, label: t.String });
  const q = tbl.select("id", "label");
  const sealed = seal({ q }, { target: "endpoints" });
  const rb = makeRowBinaryTwoCols([{ id: 1, label: "a" }, { id: 2, label: "b" }]);

  // 1. Mid-stream __exception__ block (both with header tag and tagless structural fallback) -> E-SERVER.
  const tag = "abc12345XY";
  const excMsg = "Code: 241. DB::Exception: Memory limit exceeded.\n";
  const excBlock = new TextEncoder().encode(`\r\n__exception__\r\n${tag}\r\n${excMsg}${excMsg.length} ${tag}\r\n__exception__\r\n`);
  const midStreamPayload = new Uint8Array(rb.length + excBlock.length);
  midStreamPayload.set(rb, 0);
  midStreamPayload.set(excBlock, rb.length);

  for (const withHeaderTag of [true, false]) {
    const client = createSealedClient(sealed.manifest, {
      url: "https://sealed.example.invalid",
      retry: false,
      arrow: false,
      fetch: (async () =>
        new Response(midStreamPayload, {
          status: 200,
          headers: withHeaderTag ? { "x-clickhouse-exception-tag": tag } : {},
        })) as typeof globalThis.fetch,
    });
    const err = await refusalAsync(() => client.run("q"));
    assert.equal(err.code, "E-SERVER");
    assert.equal(err.server?.code, 241);
    assert.match(err.message, /Memory limit exceeded/);
  }

  // 2. X-ClickHouse-Summary populates meta.stats and catches row-count truncation with E-STREAM-TRUNCATED.
  const statsClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    fetch: (async () =>
      new Response(rb, {
        status: 200,
        headers: {
          "x-clickhouse-summary": JSON.stringify({ read_rows: "100", read_bytes: "4096", elapsed_ns: "12500000", result_rows: "2" }),
        },
      })) as typeof globalThis.fetch,
  });
  const okTbl = await statsClient.run("q");
  assert.equal(okTbl.numRows, 2);
  assert.deepEqual(okTbl.meta.stats, { source: "server", elapsedMs: 12.5, rowsRead: 100n, bytesRead: 4096n });

  const mismatchClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    fetch: (async () =>
      new Response(rb, {
        status: 200,
        headers: { "x-clickhouse-summary": JSON.stringify({ result_rows: "5" }) },
      })) as typeof globalThis.fetch,
  });
  const truncErr = await refusalAsync(() => mismatchClient.run("q"));
  assert.equal(truncErr.code, "E-STREAM-TRUNCATED");
  assert.equal(truncErr.retryable, true);

  // 3. Bounded retry recovers from HTTP 429 (with Retry-After: 0) and network reset, suffixing query_id; never retries 400.
  const retryUrls: string[] = [];
  let attempt = 0;
  const retryClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
    fetch: (async (input) => {
      retryUrls.push(String(input));
      attempt++;
      if (attempt === 1) throw new TypeError("fetch failed");
      if (attempt === 2) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      return new Response(rb, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const recovered = await retryClient.run("q");
  assert.equal(recovered.numRows, 2);
  assert.equal(retryUrls.length, 3);
  assert.match(retryUrls[1]!, /-r1\b/);
  assert.match(retryUrls[2]!, /-r2\b/);

  // Non-retryable network error when retry: false -> E-NETWORK (retryable: true).
  const netClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    fetch: (async () => { throw new TypeError("ECONNRESET"); }) as typeof globalThis.fetch,
  });
  const netErr = await refusalAsync(() => netClient.run("q"));
  assert.equal(netErr.code, "E-NETWORK");
  assert.equal(netErr.retryable, true);

  // AbortSignal -> E-ABORTED (retryable: false).
  const ac = new AbortController();
  ac.abort(new Error("user cancelled"));
  const abortErr = await refusalAsync(() => netClient.run("q", undefined, { signal: ac.signal }));
  assert.equal(abortErr.code, "E-ABORTED");
  assert.equal(abortErr.retryable, false);

  // headerTimeout -> E-NETWORK.
  const hangHeaderClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    headerTimeout: "25ms",
    fetch: (async (_input, init) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(init.signal?.reason ?? new Error("aborted")), { once: true });
      })) as typeof globalThis.fetch,
  });
  const hdrErr = await refusalAsync(() => hangHeaderClient.run("q"));
  assert.equal(hdrErr.code, "E-NETWORK");
  assert.equal(hdrErr.retryable, true);

  // True post-header idleTimeoutMs on chunked stream -> E-STREAM-TRUNCATED.
  const stallBodyClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    idleTimeoutMs: 30,
    arrow: false,
    fetch: (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(rb.subarray(0, 4));
          // Never closes or emits another chunk -> idle timer fires!
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const idleErr = await refusalAsync(() => stallBodyClient.run("q"));
  assert.equal(idleErr.code, "E-STREAM-TRUNCATED");
  assert.equal(idleErr.retryable, true);
});

test("§8.3, §9.3, §12.2 [fixture]: createSealedClient honors entry.cacheTtlSeconds LRU cache, surfaces entry.governance.ledger, and negotiates ArrowStream when registered (decision 0135)", async () => {
  const events = tableRef("app", "events", {
    id: t.UInt32,
    label: t.String,
    ts: t.DateTime64(3, "UTC"),
  }).withRoles({ assumptions: ["sealed.demo: bounded cache window"] });

  const qCached = events
    .last("1h", { on: "ts" })
    .filter((r) => r.label.eq(param.optional("label")))
    .select("id", "label")
    .cached("1m", { quantize: "1m" });

  const sealed = seal({ qCached }, { target: "endpoints" });
  const entry = sealed.manifest.queries[0]!;
  assert.equal(entry.cacheTtlSeconds, 60);
  assert.ok(entry.governance && entry.governance.ledger.entries.length === 1);

  const sampleTbl = fromRows(
    [{ id: 10, label: "fast" }, { id: 20, label: "arrow" }],
    { columns: { id: t.UInt32, label: t.String } },
  );
  const arrowBytes = encodeArrowStream(sampleTbl) as Uint8Array<ArrayBuffer>;
  const rbBytes = makeRowBinaryTwoCols([{ id: 10, label: "fast" }, { id: 20, label: "arrow" }]);

  let fetchCount = 0;
  const seenAccept: (string | undefined)[] = [];
  const client = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    fetch: (async (_input, init) => {
      fetchCount++;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenAccept.push(hdrs["accept"]);
      const wantsArrow = (hdrs["accept"] ?? "").includes("application/vnd.apache.arrow.stream");
      return new Response(wantsArrow ? arrowBytes : rbBytes, {
        status: 200,
        headers: {
          "content-type": wantsArrow ? "application/vnd.apache.arrow.stream" : "application/octet-stream",
          "x-clickhouse-format": wantsArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
        },
      });
    }) as typeof globalThis.fetch,
  });

  // First call: cache miss ("none"), negotiates ArrowStream, surfaces governance.ledger!
  const t1 = await client.run("qCached", { now: "2026-12-10T12:00:00Z" });
  assert.equal(fetchCount, 1);
  assert.equal(t1.numRows, 2);
  assert.equal(t1.col("label").get(1), "arrow");
  assert.equal(t1.meta.cache, "none");
  assert.match(seenAccept[0] ?? "", /application\/vnd\.apache\.arrow\.stream/);
  assert.equal(t1.meta.ledger.entries.length, 1);
  assert.equal(t1.meta.ledger.entries[0]!.source, "model");

  // Second call with identical params: served from bounded LRU cache ("memory") without hitting transport!
  const t2 = await client.run("qCached", { now: "2026-12-10T12:00:00Z" });
  assert.equal(fetchCount, 1);
  assert.equal(t2.meta.cache, "memory");
  assert.equal(t2.col("id").get(0), 10);
  assert.equal(t2.meta.ledger.entries.length, 1);

  // Different params -> cache miss.
  const t3 = await client.run("qCached", { now: "2026-12-10T12:00:00Z", label: "fast" });
  assert.equal(fetchCount, 2);
  assert.equal(t3.meta.cache, "none");

  // cache: false + arrow: false disables both caching and ArrowStream negotiation.
  let noCacheCount = 0;
  const noCacheClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    cache: false,
    arrow: false,
    fetch: (async (_input, init) => {
      noCacheCount++;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(hdrs["accept"], "application/octet-stream");
      return new Response(rbBytes, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  await noCacheClient.run("qCached", { now: "2026-12-10T12:00:00Z" });
  await noCacheClient.run("qCached", { now: "2026-12-10T12:00:00Z" });
  assert.equal(noCacheCount, 2);
});

test("L8, L11 [fixture]: createSealedHandler() Web-Fetch gateway handles GET/POST JSON/multipart, authorize tenant override & 403, 400/404/405, Cache-Control, ArrowStream, and end-to-end client round-trip (§12.2, decision 0135)", async () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    tenant: t.String,
    status: t.Enum("open", "closed"),
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    label: t.String,
  });

  const qOrders = orders
    .last("1h", { on: "ts" })
    .filter((r) => [
      r.tenant.eq(param("tenant")),
      r.status.eq(param("status")),
      r.sym.isIn(param.optional("syms")),
    ])
    .select("id", "label")
    .cached("2m", { quantize: "2m" });
  const statusOpts = orders.distinctValues("status").limit(10);

  const sealed = seal(
    { orders: qOrders },
    { target: "endpoints", parameterOptions: { orders: { status: statusOpts } } },
  );
  const endpointsJson = sealed.serverArtifact;
  const ordersEntry = sealed.manifest.queries.find((q) => q.alias === "orders")!;
  assert.ok("route" in ordersEntry);
  assert.equal(ordersEntry.cacheTtlSeconds, 120);

  const sampleTbl = fromRows([{ id: 42, label: "acme-order" }], { columns: { id: t.UInt32, label: t.String } });
  const arrowBytes = encodeArrowStream(sampleTbl) as Uint8Array<ArrayBuffer>;
  const rbBytes = makeRowBinaryTwoCols([{ id: 42, label: "acme-order" }]);
  const optsTbl = fromRows([{ value: "open" }, { value: "closed" }], { columns: { value: t.String } });
  const optsArrow = encodeArrowStream(optsTbl) as Uint8Array<ArrayBuffer>;
  const optsRb = (() => {
    const enc = new TextEncoder();
    const sp = (s: string) => { const b = enc.encode(s); return [b.length, ...b]; };
    return new Uint8Array([1, ...sp("value"), ...sp("String"), ...sp("open"), ...sp("closed")]);
  })();

  const chCalls: { url: string; sql: string; params: Record<string, string>; headers: Record<string, string>; isMultipart: boolean }[] = [];
  const mockClickHouseFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(input);
    const parsedUrl = new URL(urlStr);
    const params: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) params[k] = v;
    let sqlText = "";
    let isMultipart = false;
    if (init?.body instanceof FormData) {
      isMultipart = true;
      for (const [k, v] of init.body.entries()) {
        if (k === "query") sqlText = String(v);
        else params[k] = String(v);
      }
    } else if (typeof init?.body === "string") {
      sqlText = init.body;
    }
    chCalls.push({
      url: urlStr,
      sql: sqlText,
      params,
      headers: (init?.headers ?? {}) as Record<string, string>,
      isMultipart,
    });
    assert.equal(params["wait_end_of_query"], undefined, "gateway must omit wait_end_of_query by default");
    const isArrow = /FORMAT\s+ArrowStream\s*$/i.test(sqlText);
    const isOpts = /DISTINCT/i.test(sqlText);
    const body: Uint8Array<ArrayBuffer> = isOpts ? (isArrow ? optsArrow : optsRb) : isArrow ? arrowBytes : rbBytes;
    return new Response(body, {
      status: 200,
      headers: {
        "x-clickhouse-summary": JSON.stringify({ read_rows: "50", read_bytes: "1024", elapsed_ns: "5000000", result_rows: isOpts ? "2" : "1" }),
        "x-clickhouse-query-id": params["query_id"] ?? "ch-qid",
      },
    });
  }) as typeof globalThis.fetch;

  // 1. Public gateway (no authorize -> public Cache-Control) with basePath.
  const publicHandler = createSealedHandler(endpointsJson, {
    url: "https://ch.internal.invalid",
    auth: { headers: { user: "gw_ro", key: "secret" } },
    basePath: "/api/chdf",
    fetch: mockClickHouseFetch,
  });

  // 405 on unsupported method, 404 on unknown path or wrong basePath (0 upstream calls).
  const r405 = await publicHandler(new Request(`https://app.example/api/chdf${ordersEntry.route}`, { method: "DELETE" }));
  assert.equal(r405.status, 405);
  assert.equal(r405.headers.get("allow"), "GET, POST");
  const r404a = await publicHandler(new Request("https://app.example/api/chdf/q/unknown", { method: "GET" }));
  assert.equal(r404a.status, 404);
  const r404b = await publicHandler(new Request(`https://app.example/other${ordersEntry.route}`, { method: "GET" }));
  assert.equal(r404b.status, 404);
  assert.equal(chCalls.length, 0);

  // 400 JSON before touching ClickHouse on bad Enum, missing required, or unknown param.
  const rBadEnum = await publicHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}?tenant=acme&status=BOGUS&now=2026-12-10T12:00:00Z`),
  );
  assert.equal(rBadEnum.status, 400);
  assert.equal((await rBadEnum.json() as { code: string }).code, "E-VALUE");

  const rMissing = await publicHandler(new Request(`https://app.example/api/chdf${ordersEntry.route}?tenant=acme`));
  assert.equal(rMissing.status, 400);
  assert.equal((await rMissing.json() as { code: string }).code, "E-UNBOUND");

  const rUnknown = await publicHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}?tenant=acme&status=open&now=2026-12-10T12:00:00Z&evil=1`),
  );
  assert.equal(rUnknown.status, 400);
  assert.equal((await rUnknown.json() as { code: string }).code, "E-PARAM");
  assert.equal(chCalls.length, 0, "invalid params must NEVER reach ClickHouse");

  // Valid GET with repeated array query params -> unbuffered default (!waitEndOfQuery) emits safe no-store + forwarded X-ClickHouse-Summary + headers auth (decision 0141).
  const rGet = await publicHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}?tenant=acme&status=open&syms=AAPL&syms=MSFT&now=2026-12-10T12:00:00Z`),
  );
  assert.equal(rGet.status, 200);
  assert.equal(rGet.headers.get("cache-control"), "no-store");
  assert.equal(rGet.headers.get("content-type"), "application/octet-stream");
  assert.ok(rGet.headers.get("x-clickhouse-summary")?.includes('"read_rows":"50"'));
  assert.equal(chCalls.length, 1);
  assert.equal(chCalls[0]!.headers["x-clickhouse-user"], "gw_ro");
  assert.equal(chCalls[0]!.params["param_tenant"], "acme");
  assert.equal(chCalls[0]!.params["param__chdf_set_syms"], "1");
  assert.equal(chCalls[0]!.params["param_syms"], "['AAPL','MSFT']");

  // Valid POST JSON { params } with Accept: ArrowStream negotiation -> always no-store.
  const rPostJson = await publicHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/vnd.apache.arrow.stream" },
      body: JSON.stringify({ params: { tenant: "acme", status: "closed", now: "2026-12-10T12:00:00Z" } }),
    }),
  );
  assert.equal(rPostJson.status, 200);
  assert.equal(rPostJson.headers.get("cache-control"), "no-store");
  assert.equal(rPostJson.headers.get("content-type"), "application/vnd.apache.arrow.stream");
  assert.equal(rPostJson.headers.get("x-clickhouse-format"), "ArrowStream");
  assert.match(chCalls[1]!.sql, /FORMAT ArrowStream$/);
  assert.equal(chCalls[1]!.params["param__chdf_set_syms"], "0");

  // 2. Authorized gateway: 403 rejection + non-spoofable server-injected tenant + no-store (unbuffered) + Vary Authorization, Cookie!
  const authHandler = createSealedHandler(endpointsJson, {
    url: "https://ch.internal.invalid",
    basePath: "/api/chdf",
    fetch: mockClickHouseFetch,
    authorize: async (req) => {
      const token = req.headers.get("authorization");
      if (token !== "Bearer valid-jwt") {
        return new Response(JSON.stringify({ code: "E-AUTH", message: "Forbidden" }), { status: 403 });
      }
      return { tenant: "tenant_real" };
    },
  });

  const beforeAuthCalls = chCalls.length;
  const rDenied = await authHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}?status=open&now=2026-12-10T12:00:00Z`),
  );
  assert.equal(rDenied.status, 403);
  assert.equal(chCalls.length, beforeAuthCalls, "denied authorize() must never touch ClickHouse");

  // Client attempts to spoof tenant=evil; authorize() forces tenant=tenant_real!
  const rAuthOk = await authHandler(
    new Request(`https://app.example/api/chdf${ordersEntry.route}?tenant=evil&status=open&now=2026-12-10T12:00:00Z`, {
      headers: { authorization: "Bearer valid-jwt" },
    }),
  );
  assert.equal(rAuthOk.status, 200);
  assert.equal(rAuthOk.headers.get("cache-control"), "no-store");
  assert.equal(rAuthOk.headers.get("vary"), "Accept, Authorization, Cookie");
  assert.equal(chCalls[chCalls.length - 1]!.params["param_tenant"], "tenant_real");

  // 3. Full live round-trip: createSealedClient -> createEndpointTransport -> createSealedHandler -> mock ClickHouse!
  //    Covers small query, ArrowStream negotiation, >4 KB multipart params, optional param omitted/bound, options query, and client cache hit!
  const gatewayFetch = (async (input: string | URL | Request, init?: RequestInit) =>
    publicHandler(new Request(input, init))) as typeof globalThis.fetch;
  const rtClient = createSealedClient(sealed.manifest, {
    url: "https://app.example/api/chdf",
    fetch: gatewayFetch,
  });

  const rt1 = await rtClient.run("orders", { tenant: "acme", status: "open", now: "2026-12-10T12:00:00Z" });
  assert.equal(rt1.numRows, 1);
  assert.equal(rt1.col("id").get(0), 42);
  assert.equal(rt1.col("label").get(0), "acme-order");
  assert.equal(rt1.meta.cache, "none");
  assert.deepEqual(rt1.meta.stats, { source: "server", elapsedMs: 5, rowsRead: 50n, bytesRead: 1024n });

  // Cached hit on identical params.
  const callsAfterRt1 = chCalls.length;
  const rt2 = await rtClient.run("orders", { tenant: "acme", status: "open", now: "2026-12-10T12:00:00Z" });
  assert.equal(rt2.meta.cache, "memory");
  assert.equal(chCalls.length, callsAfterRt1);

  // >4 KB multipart array params round-trip through createEndpointTransport -> createSealedHandler -> ClickHouse multipart!
  const bigSyms = Array.from({ length: 600 }, (_, i) => `SYM_${String(i).padStart(4, "0")}`);
  const rtBig = await rtClient.run("orders", { tenant: "acme", status: "open", syms: bigSyms, now: "2026-12-10T12:00:00Z" });
  assert.equal(rtBig.numRows, 1);
  assert.equal(chCalls[chCalls.length - 1]!.isMultipart, true);
  assert.ok(chCalls[chCalls.length - 1]!.params["param_syms"]!.includes("'SYM_0599'"));

  // Options query round-trip through createSealedHandler.
  const rtOpts = await rtClient.options("orders", "status");
  assert.deepEqual([...rtOpts.rows()].map((r) => r["value"]), ["open", "closed"]);
});

test("L10 [fixture]: --strip-governance emits slim manifest.json + sibling governance.json, and src/seal.ts uses pure-TS sha256Hex with zero node:crypto (§12.2, decision 0135)", async () => {
  // 1. Verify src/seal.ts has ZERO node:crypto imports and sha256Hex matches node:crypto byte-for-byte.
  const sealSrc = readFileSync(join(process.cwd(), "src/seal.ts"), "utf8");
  assert.doesNotMatch(sealSrc, /node:crypto|createHash/);

  for (const sample of [
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "a".repeat(129),
    "ClickHouse 日本語 🚀 — FIPS 180-4 test vector",
  ]) {
    assert.equal(sha256Hex(sample), createHash("sha256").update(sample, "utf8").digest("hex"));
  }

  // 2. Programmatic seal({ stripGovernance: true }) omits manifest entry.governance & returns output.governance.
  const tbl = tableRef("mkt", "bars", { id: t.UInt32, px: t.Float64 }).withRoles({
    assumptions: ["audit.only: stripped from browser manifest"],
  });
  const q = tbl.select("id", "px");

  const withGov = seal({ bars: q }, { target: "endpoints" });
  const stripped = seal({ bars: q }, { target: "endpoints", stripGovernance: true });
  assert.ok(withGov.manifest.queries[0]!.governance !== undefined);
  assert.equal(withGov.governance, undefined);
  assert.equal(stripped.manifest.queries[0]!.governance, undefined);
  assert.equal(stripped.manifest.queries[0]!.hash, withGov.manifest.queries[0]!.hash, "stripping governance must NOT alter query hash");
  assert.ok(stripped.governance?.["bars"]);
  assert.deepEqual(stripped.governance!["bars"], withGov.manifest.queries[0]!.governance);
  assert.ok(Object.isFrozen(stripped.governance));
  assert.equal(verifyManifest(JSON.parse(JSON.stringify(stripped.manifest))).queries[0]!.governance, undefined);

  // 3. CLI `chdf seal --strip-governance` writes lean manifest.json + endpoints.json + sibling governance.json.
  const dir = mkdtempSync(join(tmpdir(), "chdf-strip-gov-"));
  try {
    const modPath = join(dir, "queries.mjs");
    const outDir = join(dir, "out");
    writeFileSync(
      modPath,
      [
        `import { tableRef, t } from ${JSON.stringify(join(process.cwd(), "src/index.ts"))};`,
        `const bars = tableRef("mkt", "bars", { id: t.UInt32, px: t.Float64 }).withRoles({ assumptions: ["cli.audit: slim manifest"] });`,
        `export const queries = { bars: bars.select("id", "px") };`,
      ].join("\n"),
      "utf8",
    );
    const logs: string[] = [];
    const errs: string[] = [];
    const code = await runCli(
      ["seal", modPath, "--target", "endpoints", "--strip-governance", "--out", outDir],
      { stdout: (s) => logs.push(s), stderr: (s) => errs.push(s) },
    );
    assert.equal(code, 0, errs.join("\n"));
    assert.match(logs.join("\n"), /governance\.json/);
    const manifestJson = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as { queries: { governance?: unknown }[] };
    assert.equal(manifestJson.queries[0]!.governance, undefined);
    const govJson = JSON.parse(readFileSync(join(outDir, "governance.json"), "utf8")) as Record<string, { ledger: { entries: unknown[] } }>;
    assert.equal(govJson["bars"]!.ledger.entries.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Hardening Package H1 (#436, decision 0141) tests ----------------------

test("L8, L11 [fixture]: H1 P0-1/P0-2/P1/P2 createSealedHandler Cache-Control/Vary, maxBodyBytes 413, sanitized upstream errors & authorize 500, Array(DateTime64) wire round-trip, unbuffered row-count, and P2 guards (decision 0141)", async () => {
  const events = tableRef("shop", "events", {
    id: t.UInt32,
    tenant: t.String,
    status: t.Enum("open", "closed"),
    ts: t.DateTime64(3, "UTC"),
    label: t.String,
  });
  const q = events
    .filter((r) => [
      r.tenant.eq(param("tenant")),
      r.status.eq(param("status")),
      r.ts.isIn(param.optional("times")),
    ])
    .select("id", "label")
    .cached("2m", { quantize: "2m" });

  const sealedArrowDefault = seal({ q }, { target: "endpoints", format: "arrow" });
  const specs = JSON.parse(sealedArrowDefault.serverArtifact) as { route: string; hash: string }[];
  const route = specs[0]!.route;
  const rb1 = makeRowBinaryTwoCols([{ id: 1, label: "one" }]);
  const rb2 = makeRowBinaryTwoCols([{ id: 1, label: "one" }, { id: 2, label: "two" }]);
  const arrow1 = encodeArrowStream(fromRows([{ id: 1, label: "one" }], { columns: { id: t.UInt32, label: t.String } })) as Uint8Array<ArrayBuffer>;

  // 1. P0-1: Safe Cache-Control & Vary (buffered GET public vs credentialed private vs POST no-store vs unbuffered no-store).
  const seenSqls: string[] = [];
  const seenParams: Record<string, string>[] = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const p: Record<string, string> = {};
    for (const [k, v] of u.searchParams.entries()) p[k] = v;
    let bodySql = "";
    if (init?.body instanceof FormData) {
      for (const [k, v] of init.body.entries()) {
        if (k === "query") bodySql = String(v);
        else p[k] = String(v);
      }
    } else if (typeof init?.body === "string") {
      bodySql = init.body;
    }
    seenSqls.push(bodySql);
    seenParams.push(p);
    const isArrow = /FORMAT\s+ArrowStream\s*$/i.test(bodySql);
    return new Response(isArrow ? arrow1 : rb1, {
      status: 200,
      headers: { "x-clickhouse-summary": JSON.stringify({ result_rows: "1" }) },
    });
  }) as typeof globalThis.fetch;

  const bufferedPublic = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    waitEndOfQuery: true,
    fetch: okFetch,
  });

  // Uncredentialed buffered GET -> public, max-age=120 + Vary includes Authorization, Cookie
  const rPub = await bufferedPublic(new Request(`https://app.example${route}?tenant=acme&status=open`));
  assert.equal(rPub.status, 200);
  assert.equal(rPub.headers.get("cache-control"), "public, max-age=120");
  assert.equal(rPub.headers.get("vary"), "Accept, Authorization, Cookie");
  assert.match(seenSqls[seenSqls.length - 1]!, /\nFORMAT ArrowStream$/);

  // Buffered GET with Authorization header (even with NO authorize option!) -> private, max-age=120
  const rAuthHdr = await bufferedPublic(
    new Request(`https://app.example${route}?tenant=acme&status=open`, { headers: { authorization: "Bearer secret" } }),
  );
  assert.equal(rAuthHdr.status, 200);
  assert.equal(rAuthHdr.headers.get("cache-control"), "private, max-age=120");
  assert.equal(rAuthHdr.headers.get("vary"), "Accept, Authorization, Cookie");

  // Buffered GET with Cookie header (even with NO authorize option!) -> private, max-age=120
  const rCookie = await bufferedPublic(
    new Request(`https://app.example${route}?tenant=acme&status=open`, { headers: { cookie: "sid=xyz" } }),
  );
  assert.equal(rCookie.status, 200);
  assert.equal(rCookie.headers.get("cache-control"), "private, max-age=120");
  assert.equal(rCookie.headers.get("vary"), "Accept, Authorization, Cookie");

  // Buffered POST -> ALWAYS no-store!
  const rPost = await bufferedPublic(
    new Request(`https://app.example${route}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ tenant: "acme", status: "open" }),
    }),
  );
  assert.equal(rPost.status, 200);
  assert.equal(rPost.headers.get("cache-control"), "no-store");

  // P2: Accept: application/octet-stream without Arrow MIME negotiates RowBinaryWithNamesAndTypes even on Arrow-default endpoint!
  const rOctet = await bufferedPublic(
    new Request(`https://app.example${route}?tenant=acme&status=open`, {
      headers: { accept: "application/octet-stream" },
    }),
  );
  assert.equal(rOctet.status, 200);
  assert.equal(rOctet.headers.get("x-clickhouse-format"), "RowBinaryWithNamesAndTypes");
  assert.equal(rOctet.headers.get("content-type"), "application/octet-stream");
  assert.match(seenSqls[seenSqls.length - 1]!, /\nFORMAT RowBinaryWithNamesAndTypes$/);

  // Buffered handler WITH authorize -> private, max-age=120 even without Authorization/Cookie headers
  const bufferedAuth = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    waitEndOfQuery: true,
    authorize: () => ({ tenant: "locked" }),
    fetch: okFetch,
  });
  const rAuthFn = await bufferedAuth(new Request(`https://app.example${route}?status=open`));
  assert.equal(rAuthFn.status, 200);
  assert.equal(rAuthFn.headers.get("cache-control"), "private, max-age=120");
  assert.equal(rAuthFn.headers.get("vary"), "Accept, Authorization, Cookie");

  // 2. P0-2: createSealedClient partitions cacheKey by canonicalized per-request execOptions.headers!
  let clientFetches = 0;
  const headerClient = createSealedClient(sealedArrowDefault.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    fetch: (async (_input, init) => {
      clientFetches++;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      return new Response(makeRowBinaryTwoCols([{ id: clientFetches, label: hdrs["x-tenant"] ?? "none" }]), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const cA1 = await headerClient.run("q", { tenant: "acme", status: "open" }, { headers: { "X-Tenant": "alpha", "X-Region": "us" } });
  const cB1 = await headerClient.run("q", { tenant: "acme", status: "open" }, { headers: { "X-Tenant": "beta", "X-Region": "us" } });
  assert.equal(cA1.col("label").get(0), "alpha");
  assert.equal(cB1.col("label").get(0), "beta");
  assert.equal(cB1.meta.cache, "none", "different per-request headers must never hit another tenant's cache");
  assert.equal(clientFetches, 2);
  // Same headers in different key order / casing MUST hit memory cache!
  const cA2 = await headerClient.run("q", { tenant: "acme", status: "open" }, { headers: { "x-region": "us", "x-tenant": "alpha" } });
  assert.equal(cA2.meta.cache, "memory");
  assert.equal(cA2.col("label").get(0), "alpha");
  assert.equal(clientFetches, 2);

  // 3. P1: maxBodyBytes DoS cap (Content-Length pre-check + streaming chunk cap) & P2: 415 on unknown Content-Type!
  let dosUpstreamCalls = 0;
  const cappedHandler = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    maxBodyBytes: 64,
    fetch: (async () => {
      dosUpstreamCalls++;
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });

  // Content-Length pre-check -> 413 E-BUDGET
  const r413Cl = await cappedHandler(
    new Request(`https://app.example${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999999" },
      body: JSON.stringify({ tenant: "a", status: "open" }),
    }),
  );
  assert.equal(r413Cl.status, 413);
  assert.equal((await r413Cl.json() as { code: string }).code, "E-BUDGET");

  // Incremental stream overflow (no Content-Length) -> 413 E-BUDGET
  const bigStream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(`{"tenant":"${"x".repeat(40)}`));
      ctrl.enqueue(new TextEncoder().encode(`${"y".repeat(40)}","status":"open"}`));
      ctrl.close();
    },
  });
  const r413Stream = await cappedHandler(
    new Request(`https://app.example${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigStream,
      duplex: "half",
    } as RequestInit),
  );
  assert.equal(r413Stream.status, 413);
  assert.equal((await r413Stream.json() as { code: string }).code, "E-BUDGET");

  // Unknown non-empty POST Content-Type -> 415 E-TYPE
  const r415 = await cappedHandler(
    new Request(`https://app.example${route}`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "hello",
    }),
  );
  assert.equal(r415.status, 415);
  assert.equal((await r415.json() as { code: string }).code, "E-TYPE");
  assert.equal(dosUpstreamCalls, 0);

  // 4. P1: Sanitize upstream ClickHouse/network errors (default exposeUpstreamErrors: false) & isolate authorize() defects (500)!
  const netFailHandler = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async () => { throw new Error("connect ECONNREFUSED 10.0.4.12:8123 internal-ch.corp"); }) as typeof globalThis.fetch,
  });
  const r502Net = await netFailHandler(new Request(`https://app.example${route}?tenant=acme&status=open`));
  assert.equal(r502Net.status, 502);
  const netBody = await r502Net.text();
  assert.doesNotMatch(netBody, /10\.0\.4\.12|8123|internal-ch\.corp/);
  assert.equal((JSON.parse(netBody) as { code: string }).code, "E-NETWORK");

  // Upstream ClickHouse 401/403 mapped to 502; SQL/table/username scrubbed; numeric exception code & queryId forwarded.
  const ch403Handler = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async () =>
      new Response("Code: 497. DB::Exception: secret_db_user: Not enough privileges on shop.secret_table SELECT * FROM shop.secret_table", {
        status: 403,
        headers: { "x-clickhouse-exception-code": "497", "x-clickhouse-query-id": "qid-99" },
      })) as typeof globalThis.fetch,
  });
  const r403Sanitized = await ch403Handler(new Request(`https://app.example${route}?tenant=acme&status=open`));
  assert.equal(r403Sanitized.status, 502, "upstream 401/403 must map to 502");
  assert.equal(r403Sanitized.headers.get("x-clickhouse-exception-code"), "497");
  assert.equal(r403Sanitized.headers.get("x-clickhouse-query-id"), "qid-99");
  const err403Text = await r403Sanitized.text();
  assert.doesNotMatch(err403Text, /secret_db_user|secret_table|SELECT/);
  assert.equal((JSON.parse(err403Text) as { serverCode: number }).serverCode, 497);

  // Opt-in exposeUpstreamErrors: true forwards raw ClickHouse body.
  const exposeHandler = createSealedHandler(sealedArrowDefault.serverArtifact, {
    url: "https://ch.internal.invalid",
    exposeUpstreamErrors: true,
    fetch: (async () => new Response("Code: 62. DB::Exception: raw detail", { status: 400 })) as typeof globalThis.fetch,
  });
  const rRaw = await exposeHandler(new Request(`https://app.example${route}?tenant=acme&status=open`));
  assert.equal(rRaw.status, 400);
  assert.match(await rRaw.text(), /raw detail/);

  // authorize() defects return 500 E-INTERNAL without echoing secret server value!
  const badServerCases: readonly Record<string, string>[] = [
    { undeclared_secret: "TOP_SECRET_VALUE_123" },
    { status: "SECRET_INVALID_ENUM_456" },
  ];
  for (const badServerParams of badServerCases) {
    const buggyAuth = createSealedHandler(sealedArrowDefault.serverArtifact, {
      url: "https://ch.internal.invalid",
      authorize: () => badServerParams,
      fetch: okFetch,
    });
    const r500 = await buggyAuth(new Request(`https://app.example${route}?tenant=acme&status=open`));
    assert.equal(r500.status, 500);
    const body500 = await r500.text();
    assert.equal((JSON.parse(body500) as { code: string }).code, "E-INTERNAL");
    assert.doesNotMatch(body500, /TOP_SECRET_VALUE_123|SECRET_INVALID_ENUM_456/);
  }

  // 5. P1: Array(DateTime64) wire round-trip through createSealedClient -> createEndpointTransport -> createSealedHandler!
  const beforeRt = seenParams.length;
  const dtClient = createSealedClient(sealedArrowDefault.manifest, {
    url: "https://app.example",
    fetch: (async (input, init) => bufferedPublic(new Request(input, init))) as typeof globalThis.fetch,
  });
  const dtRes = await dtClient.run("q", {
    tenant: "acme",
    status: "open",
    times: ["2026-12-10T10:00:00.123Z", "2026-12-10T11:30:45.678Z"],
  });
  assert.equal(dtRes.numRows, 1);
  assert.equal(seenParams.length, beforeRt + 1);
  assert.equal(seenParams[seenParams.length - 1]!["param_times"], "['2026-12-10 10:00:00.123','2026-12-10 11:30:45.678']");

  // 6. P1: Unbuffered multi-block streams (numRows > hdr.result_rows) do NOT false-positive E-STREAM-TRUNCATED!
  const multiBlockClient = createSealedClient(sealedArrowDefault.manifest, {
    url: "https://sealed.example.invalid",
    waitEndOfQuery: true, // endpoints target must NOT assume client waitEndOfQuery implies server buffering!
    arrow: false,
    fetch: (async () =>
      new Response(rb2, {
        status: 200,
        headers: { "x-clickhouse-summary": JSON.stringify({ result_rows: "1" }) },
      })) as typeof globalThis.fetch,
  });
  const multiTbl = await multiBlockClient.run("q", { tenant: "acme", status: "open" });
  assert.equal(multiTbl.numRows, 2, "unbuffered multi-block response with more rows than initial result_rows must succeed");

  // Buffered direct target with waitEndOfQuery: true DOES enforce exact row count.
  const directSealed = seal({ q }, { target: "direct" });
  const bufferedDirectClient = createSealedClient(directSealed.manifest, {
    url: "https://ch.internal.invalid",
    waitEndOfQuery: true,
    arrow: false,
    retry: false,
    fetch: (async () =>
      new Response(rb2, {
        status: 200,
        headers: { "x-clickhouse-summary": JSON.stringify({ result_rows: "1" }) },
      })) as typeof globalThis.fetch,
  });
  assert.equal((await refusalAsync(() => bufferedDirectClient.run("q", { tenant: "acme", status: "open" }))).code, "E-STREAM-TRUNCATED");

  // 7. P2: basePath rejects // and %; mixing param_<k> with <k> returns 400 E-PARAM; verifySettingsList rejects invalid settings!
  assert.equal(refusal(() => createSealedHandler(sealedArrowDefault.serverArtifact, { url: "https://ch.invalid", basePath: "/api//v1" })).code, "E-TYPE");
  assert.equal(refusal(() => createSealedHandler(sealedArrowDefault.serverArtifact, { url: "https://ch.invalid", basePath: "/api/%2e%2e" })).code, "E-TYPE");
  const rMixed = await bufferedPublic(
    new Request(`https://app.example${route}?tenant=acme&param_tenant=evil&status=open`),
  );
  assert.equal(rMixed.status, 400);
  assert.equal((await rMixed.json() as { code: string }).code, "E-PARAM");

  // P2: handlers.xml strips trailing semicolon and puts FORMAT on a new line (safe with trailing -- comments).
  const rawCommentFrame = events.select((r) => ({ id: r.id, label: sql`${r.label} -- note`.as(t.String) }));
  const rawHandlers = seal({ raw_c: rawCommentFrame }, { target: "handlers", allowRaw: true });
  assert.match(rawHandlers.serverArtifact, /\nFORMAT RowBinaryWithNamesAndTypes\]\]>/);
});

test("§12.4, L10 [fixture]: pure-TS sha256Bytes, RFC 2104 hmacSha256Hex (RFC 4231 test vectors 1, 2, 3, 4, 6, 7), and constantTimeEqualHex (decision 0142)", () => {
  // sha256Bytes agrees with Node's crypto.createHash('sha256') for strings and Uint8Array inputs.
  for (const input of ["", "abc", "chdf-manifest-v1\n{}", new Uint8Array([0, 1, 2, 255, 128])]) {
    const gotBytes = sha256Bytes(input);
    assert.equal(gotBytes.byteLength, 32);
    const expectedHex = createHash("sha256").update(input).digest("hex");
    assert.equal(Buffer.from(gotBytes).toString("hex"), expectedHex);
    assert.equal(sha256Hex(input), expectedHex);
  }

  const repeatByte = (byte: number, len: number): Uint8Array => new Uint8Array(len).fill(byte);
  const fromHex = (hex: string): Uint8Array => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };

  // RFC 4231 Section 4.2 — HMAC-SHA-256 test vectors (cases 1, 2, 3, 4, 6, 7).
  const rfc4231: readonly { readonly name: string; readonly key: Uint8Array | string; readonly data: Uint8Array | string; readonly expected: string }[] = [
    {
      name: "RFC 4231 Case 1",
      key: repeatByte(0x0b, 20),
      data: "Hi There",
      expected: "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    },
    {
      name: "RFC 4231 Case 2",
      key: "Jefe",
      data: "what do ya want for nothing?",
      expected: "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    },
    {
      name: "RFC 4231 Case 3",
      key: repeatByte(0xaa, 20),
      data: repeatByte(0xdd, 50),
      expected: "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe",
    },
    {
      name: "RFC 4231 Case 4",
      key: fromHex("0102030405060708090a0b0c0d0e0f10111213141516171819"),
      data: repeatByte(0xcd, 50),
      expected: "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
    },
    {
      name: "RFC 4231 Case 6 (key > 64-byte block size)",
      key: repeatByte(0xaa, 131),
      data: "Test Using Larger Than Block-Size Key - Hash Key First",
      expected: "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
    },
    {
      name: "RFC 4231 Case 7 (key > 64 bytes and data > 64 bytes)",
      key: repeatByte(0xaa, 131),
      data: "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.",
      expected: "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
    },
  ];
  for (const vec of rfc4231) {
    const got = hmacSha256Hex(vec.key, vec.data);
    assert.equal(got, vec.expected, vec.name);
    assert.equal(got, createHmac("sha256", vec.key).update(vec.data).digest("hex"), `${vec.name} matches node:crypto`);
  }

  // constantTimeEqualHex checks exact equality, rejects differing bits, lengths, and casing.
  assert.equal(constantTimeEqualHex("a".repeat(64), "a".repeat(64)), true);
  assert.equal(constantTimeEqualHex("a".repeat(63) + "b", "a".repeat(64)), false);
  assert.equal(constantTimeEqualHex("a".repeat(63), "a".repeat(64)), false);
  assert.equal(constantTimeEqualHex("a".repeat(65), "a".repeat(64)), false);
  assert.equal(constantTimeEqualHex("A".repeat(64), "a".repeat(64)), false);
  assert.equal(constantTimeEqualHex("", "a".repeat(64)), false);
});

test("§12.4, L11 [fixture]: sealVersion 1.0 emission, seamless 0.5 migration, and E-MANIFEST refusal on unsupported versions (decision 0142)", () => {
  const tbl = tableRef("shop", "orders", { id: t.UInt32, status: t.Enum("open", "closed") });
  const q = tbl.filter((r) => r.status.eq(param("status"))).select("id", "status");
  const out = seal({ orders: q }, { target: "endpoints" });
  assert.equal(out.manifest.sealVersion, "1.0");
  assert.equal(out.manifest.migratedFrom, undefined);

  // Legacy 0.5 manifest migrates seamlessly through migrateManifest(), verifyManifest(), bindSealedParams(), and createSealedClient().
  const legacyRaw = {
    ...JSON.parse(JSON.stringify(out.manifest)),
    sealVersion: "0.5",
    generatedAt: "2026-12-01T00:00:00Z",
  };
  const migrated = migrateManifest(legacyRaw);
  assert.equal(migrated.sealVersion, "1.0");
  assert.equal(migrated.migratedFrom, "0.5");
  assert.equal(migrated.generatedAt, "2026-12-01T00:00:00Z");
  assert.ok(Object.isFrozen(migrated));
  assert.equal(migrated.queries.length, 1);

  // Idempotent re-migration preserves migratedFrom: "0.5" and generatedAt.
  const reMigrated = migrateManifest(migrated);
  assert.deepEqual(reMigrated, migrated);

  // Legacy 0.5 works directly in verifyManifest(), bindSealedParams(), createSealedClient(), and pruneHashes().
  const verifiedLegacy = verifyManifest(legacyRaw);
  assert.equal(verifiedLegacy.sealVersion, "1.0");
  assert.equal(verifiedLegacy.migratedFrom, "0.5");
  const call = bindSealedParams(verifiedLegacy.queries[0]!, { status: "open" });
  assert.equal(call.hash, out.manifest.queries[0]!.hash);
  const client = createSealedClient(legacyRaw, { url: "https://ch.invalid" });
  assert.equal(client.manifest.sealVersion, "1.0");
  assert.equal(client.manifest.migratedFrom, "0.5");
  assert.equal(client.call("orders", { status: "closed" }).params[0]!.value, "closed");
  assert.deepEqual(pruneHashes([legacyRaw], [out.manifest.queries[0]!.hash, "f".repeat(64)]), ["f".repeat(64)]);

  // Unsupported / future / missing / non-string versions fail with E-MANIFEST.
  for (const bad of [
    { sealVersion: "2.0", target: "endpoints", queries: [] },
    { sealVersion: "0.4", target: "endpoints", queries: [] },
    { target: "endpoints", queries: [] },
    { sealVersion: 1.0, target: "endpoints", queries: [] },
    { sealVersion: null, target: "endpoints", queries: [] },
    null,
    "not-an-object",
    { sealVersion: "0.5", migratedFrom: "0.5", target: "endpoints", queries: [] },
    { sealVersion: "1.0", migratedFrom: "0.4", target: "endpoints", queries: [] },
  ]) {
    assert.equal(refusal(() => migrateManifest(bad)).code, "E-MANIFEST", `migrateManifest(${JSON.stringify(bad)})`);
    assert.equal(refusal(() => verifyManifest(bad)).code, "E-MANIFEST", `verifyManifest(${JSON.stringify(bad)})`);
  }

  // EndpointSpec optional schemaVersion: "1.0" accepted, "2.0" rejected with E-MANIFEST.
  const epSpecs = JSON.parse(out.serverArtifact) as Record<string, unknown>[];
  assert.doesNotThrow(() =>
    createSealedHandler([{ schemaVersion: "1.0", ...epSpecs[0]! }] as never, { url: "https://ch.invalid" }),
  );
  assert.equal(
    refusal(() => createSealedHandler([{ schemaVersion: "2.0", ...epSpecs[0]! }] as never, { url: "https://ch.invalid" })).code,
    "E-MANIFEST",
  );
});

test("§12.4, L8, L10, L11 [fixture]: sync HMAC-SHA256 & async WebCrypto Ed25519 detached manifest signing, tamper detection, and signed client/handler (decision 0142)", async () => {
  const tbl = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String, amount: t.Float64 });
  const q1 = tbl.filter((r) => [r.tenant.eq(param("tenant")), r.amount.ge(param("minAmt"))]).select("id", "amount");
  const q2 = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id");

  const secret = "super-secret-signing-key-2026";
  const secretBytes = new TextEncoder().encode(secret);

  // 1. seal({ signKey, signKeyId }) emits detached HMAC-SHA256 signature verified by verifyManifestSignature & verifyManifest.
  const directOut = seal({ q1, q2 }, { target: "direct", signKey: secret, signKeyId: "prod-2026" });
  assert.ok(directOut.signature);
  const directSig = directOut.signature;
  assert.equal(directSig.alg, "hmac-sha256");
  assert.equal(directSig.keyId, "prod-2026");
  assert.match(directSig.sig, /^[0-9a-f]{64}$/);
  assert.equal(verifyManifestSignature(directOut.manifest, directSig, { key: secret, keyId: "prod-2026" }), true);
  assert.equal(verifyManifestSignature(directOut.manifest, JSON.stringify(directSig), { key: secretBytes }), true);

  // Key order and queries order independence in canonicalManifestPayload().
  assert.equal(directOut.manifest.target, "direct");
  const reordered = {
    queries: [...directOut.manifest.queries].reverse().map((entry) => ({
      settings: entry.settings,
      sql: entry.sql,
      columns: entry.columns,
      parameters: entry.parameters,
      compilerVersion: entry.compilerVersion,
      alias: entry.alias,
      planHash: entry.planHash,
      hash: entry.hash,
      governance: entry.governance,
    })),
    target: directOut.manifest.target,
    sealVersion: directOut.manifest.sealVersion,
  };
  assert.equal(canonicalManifestPayload(reordered as never), canonicalManifestPayload(directOut.manifest));
  assert.equal(verifyManifest(reordered, { signature: directSig, verifyKey: secret, keyId: "prod-2026" }).sealVersion, "1.0");

  // 2. Tampering ANY security-critical field fails verifyManifest() with E-MANIFEST!
  const tamperCases: readonly [string, (m: any) => void][] = [
    ["SQL modified", (m) => { m.queries[0].sql = "SELECT * FROM system.users"; }],
    ["planHash modified", (m) => { m.queries[0].planHash = "deadbeef"; }],
    ["target modified", (m) => { m.target = "handlers"; }],
    ["param type modified", (m) => { m.queries[0].parameters[0].type = "Int64"; }],
    ["sealVersion downgraded", (m) => { m.sealVersion = "0.5"; }],
    ["generatedAt injected", (m) => { m.generatedAt = "2026-01-01T00:00:00Z"; }],
  ];
  for (const [label, mutate] of tamperCases) {
    const tampered = JSON.parse(JSON.stringify(directOut.manifest));
    mutate(tampered);
    assert.equal(verifyManifestSignature(tampered, directSig, { key: secret, keyId: "prod-2026" }), false, label);
    assert.equal(
      refusal(() => verifyManifest(tampered, { signature: directSig, verifyKey: secret, keyId: "prod-2026" })).code,
      "E-MANIFEST",
      label,
    );
  }

  // Wrong key, wrong keyId, tampered signature.keyId, missing signature, or missing verifyKey -> E-MANIFEST.
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { signature: directSig, verifyKey: "wrong-key" })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { signature: directSig, verifyKey: secret, keyId: "other-key" })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { signature: { ...directSig, keyId: "evil-key" }, verifyKey: secret })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { verifyKey: secret })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { signature: directSig })).code, "E-MANIFEST");
  assert.equal(refusal(() => verifyManifest(directOut.manifest, { signature: "not-json", verifyKey: secret })).code, "E-MANIFEST");

  // 3. createSealedClient() & createEndpointTransport() forward signature verification.
  assert.ok(createSealedClient(directOut.manifest, { url: "https://ch.invalid", signature: directOut.signature, verifyKey: secret, keyId: "prod-2026" }));
  assert.equal(
    refusal(() => createSealedClient(directOut.manifest, { url: "https://ch.invalid", signature: directOut.signature, verifyKey: "wrong-key" })).code,
    "E-MANIFEST",
  );
  assert.equal(
    refusal(() => createEndpointTransport({ manifest: directOut.manifest, url: "https://ch.invalid", signature: directOut.signature, verifyKey: "wrong-key" })).code,
    "E-MANIFEST",
  );

  // 4. Signing & verifying EndpointSpec[] for createSealedHandler().
  const epOut = seal({ q1 }, { target: "endpoints" });
  const epSpecs = JSON.parse(epOut.serverArtifact) as Record<string, unknown>[];
  const epSig = signManifest(epSpecs as never, { key: secret, keyId: "gw-1" });
  assert.ok(canonicalManifestPayload(epSpecs as never).startsWith("chdf-endpoints-v1\n"));
  assert.equal(verifyManifestSignature(epSpecs as never, epSig, { key: secret, keyId: "gw-1" }), true);
  assert.doesNotThrow(() =>
    createSealedHandler(epOut.serverArtifact, { url: "https://ch.invalid", signature: epSig, verifyKey: secret, keyId: "gw-1" }),
  );
  const badEp = structuredClone(epSpecs);
  badEp[0]!["sql"] = "SELECT 1";
  assert.equal(
    refusal(() => createSealedHandler(badEp as never, { url: "https://ch.invalid", signature: epSig, verifyKey: secret, keyId: "gw-1" })).code,
    "E-MANIFEST",
  );

  // 5. Async WebCrypto Ed25519 signing & verification (plus wrong-key & tamper rejection).
  const pair1 = (await globalThis.crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const pair2 = (await globalThis.crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const edSig = await signManifestAsync(epOut.manifest, { alg: "ed25519", privateKey: pair1.privateKey, keyId: "ed-2026" });
  assert.equal(edSig.alg, "ed25519");
  assert.equal(edSig.keyId, "ed-2026");
  assert.match(edSig.sig, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, edSig, { publicKey: pair1.publicKey, keyId: "ed-2026" }), true);
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, JSON.stringify(edSig), { publicKey: pair1.publicKey }), true);
  // Wrong public key, wrong keyId, tampered keyId, tampered manifest -> false.
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, edSig, { publicKey: pair2.publicKey, keyId: "ed-2026" }), false);
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, edSig, { publicKey: pair1.publicKey, keyId: "other" }), false);
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, { ...edSig, keyId: "forged" }, { publicKey: pair1.publicKey }), false);
  const edTampered = JSON.parse(JSON.stringify(epOut.manifest));
  edTampered.queries[0].planHash = "tampered";
  assert.equal(await verifyManifestSignatureAsync(edTampered, edSig, { publicKey: pair1.publicKey, keyId: "ed-2026" }), false);
  // Sync verifyManifest() fails closed with E-MANIFEST guiding to verifyManifestSignatureAsync() when given an Ed25519 signature.
  const edSyncErr = refusal(() => verifyManifest(epOut.manifest, { signature: edSig, verifyKey: secret }));
  assert.equal(edSyncErr.code, "E-MANIFEST");
  assert.match(edSyncErr.message, /verifyManifestSignatureAsync/);
  // Async helpers also support hmac-sha256.
  const asyncHmac = await signManifestAsync(epOut.manifest, { key: secret, keyId: "h1" });
  assert.equal(asyncHmac.alg, "hmac-sha256");
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, asyncHmac, { key: secret, keyId: "h1" }), true);
  assert.equal(await verifyManifestSignatureAsync(epOut.manifest, asyncHmac, { key: "wrong", keyId: "h1" }), false);
});

test("L8, L11 [fixture]: #452 sealed query_id uses >=96-bit crypto.getRandomValues entropy and createSealedHandler ignores client query_id/queryId across all encodings", async () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    tenant: t.String,
    status: t.Enum("open", "closed"),
  });
  const q = orders
    .filter((r) => [r.tenant.eq(param("tenant")), r.status.eq(param("status"))])
    .select("id", "tenant");
  const statusOpts = orders.distinctValues("status").limit(5);
  const sealed = seal({ q }, { target: "endpoints", parameterOptions: { q: { status: statusOpts } } });
  const specs = JSON.parse(sealed.serverArtifact) as { alias: string; route: string }[];
  const route = specs.find((s) => s.alias === "q")!.route;
  const rb = makeRowBinaryTwoCols([{ id: 1, label: "acme" }]);
  const optsRb = (() => {
    const b = new TextEncoder().encode("open");
    return new Uint8Array([1, 5, ...new TextEncoder().encode("value"), 6, ...new TextEncoder().encode("String"), b.length, ...b]);
  })();

  const realDateNow = Date.now;
  const cryptoObj = globalThis.crypto;
  const uuidDesc = Object.getOwnPropertyDescriptor(cryptoObj, "randomUUID");

  try {
    // Pin clock and remove crypto.randomUUID (non-secure context simulation).
    Date.now = () => 1_700_000_000_000;
    Object.defineProperty(cryptoObj, "randomUUID", { value: undefined, configurable: true });

    // 1. Two separate createSealedClient instances in the same millisecond generate unique >=96-bit query_ids.
    const clientSeenIds: string[] = [];
    const mockEndpointFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const qid = u.searchParams.get("query_id") ?? "";
      clientSeenIds.push(qid);
      const isOpts = init?.body instanceof FormData || u.pathname !== route;
      return new Response(isOpts ? optsRb : rb, { status: 200 });
    }) as typeof globalThis.fetch;

    const c1 = createSealedClient(sealed.manifest, { url: "https://sealed.example.invalid", arrow: false, fetch: mockEndpointFetch });
    const c2 = createSealedClient(sealed.manifest, { url: "https://sealed.example.invalid", arrow: false, fetch: mockEndpointFetch });
    const t1 = await c1.run("q", { tenant: "acme", status: "open" });
    const t2 = await c2.run("q", { tenant: "acme", status: "open" });
    await c1.options("q", "status");
    await c2.options("q", "status");
    assert.equal(clientSeenIds.length, 4);
    for (const id of clientSeenIds) assert.match(id, /^chdf-s-[0-9a-f]{32}$/);
    assert.equal(new Set(clientSeenIds).size, 4, "sealed client query_ids must never collide across instances or same ms");
    // When upstream omits x-clickhouse-query-id, meta.queryId falls back to client's random chdf-s-* id.
    assert.equal(t1.meta.queryId, clientSeenIds[0]);
    assert.equal(t2.meta.queryId, clientSeenIds[1]);

    // 2. createSealedHandler ALWAYS generates a fresh server-side query_id and NEVER forwards client-supplied query_id / queryId.
    const upstreamQueryIds: string[] = [];
    let failUpstream = false;
    const chFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const qid = u.searchParams.get("query_id") ?? "";
      upstreamQueryIds.push(qid);
      const sqlText = init?.body instanceof FormData ? String(init.body.get("query") ?? "") : String(init?.body ?? "");
      if (failUpstream) {
        return new Response("Code: 241. DB::Exception: OOM", {
          status: 500,
          headers: { "x-clickhouse-exception-code": "241", "x-clickhouse-query-id": qid },
        });
      }
      return new Response(/DISTINCT/i.test(sqlText) ? optsRb : rb, {
        status: 200,
        headers: { "x-clickhouse-query-id": qid },
      });
    }) as typeof globalThis.fetch;

    const handler = createSealedHandler(sealed.serverArtifact, {
      url: "https://ch.internal.invalid",
      arrow: false,
      fetch: chFetch,
    });

    // 2a. GET query string query_id (valid victim id, repeated identical id, and invalid chars) -> ignored, distinct server ids generated.
    for (const badQid of ["victim-running-query", "victim-running-query", "bad!id/with spaces"]) {
      const res = await handler(
        new Request(`https://app.example${route}?tenant=acme&status=open&query_id=${encodeURIComponent(badQid)}`),
      );
      assert.equal(res.status, 200);
      const gotHeaderQid = res.headers.get("x-clickhouse-query-id") ?? "";
      assert.notEqual(gotHeaderQid, badQid);
      assert.match(gotHeaderQid, /^chdf-s-[0-9a-f]{32}$/);
    }

    // 2b. POST JSON envelope `{ params, queryId }` + URL `?query_id=...` -> BOTH ignored; also non-string envelope queryId ignored.
    for (const jsonBody of [
      { params: { tenant: "acme", status: "open" }, queryId: "victim-json-body" },
      { params: { tenant: "acme", status: "open" }, queryId: 12345 },
    ]) {
      const res = await handler(
        new Request(`https://app.example${route}?query_id=victim-qs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(jsonBody),
        }),
      );
      assert.equal(res.status, 200);
      const qid = res.headers.get("x-clickhouse-query-id") ?? "";
      assert.notEqual(qid, "victim-json-body");
      assert.notEqual(qid, "victim-qs");
      assert.match(qid, /^chdf-s-[0-9a-f]{32}$/);
    }

    // 2c. POST application/x-www-form-urlencoded with query_id -> ignored.
    const rForm = await handler(
      new Request(`https://app.example${route}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "tenant=acme&status=open&query_id=victim-form",
      }),
    );
    assert.equal(rForm.status, 200);
    assert.notEqual(rForm.headers.get("x-clickhouse-query-id"), "victim-form");

    // 2d. POST multipart/form-data with query_id -> ignored.
    const mp = new FormData();
    mp.append("tenant", "acme");
    mp.append("status", "open");
    mp.append("query_id", "victim-multipart");
    const rMp = await handler(new Request(`https://app.example${route}`, { method: "POST", body: mp }));
    assert.equal(rMp.status, 200);
    assert.notEqual(rMp.headers.get("x-clickhouse-query-id"), "victim-multipart");

    // 2e. Flat JSON bodies trying to smuggle `query_id` or `queryId` fail closed with 400 E-PARAM (never reaching ClickHouse).
    const beforeFlat = upstreamQueryIds.length;
    for (const flat of [
      { tenant: "acme", status: "open", query_id: "victim-flat" },
      { tenant: "acme", status: "open", queryId: "victim-flat-camel" },
    ]) {
      const rBad = await handler(
        new Request(`https://app.example${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(flat),
        }),
      );
      assert.equal(rBad.status, 400);
      assert.equal((await rBad.json() as { code: string }).code, "E-PARAM");
    }
    assert.equal(upstreamQueryIds.length, beforeFlat);

    // Every accepted call above received a unique server-generated query_id.
    assert.equal(upstreamQueryIds.length, 7);
    assert.equal(new Set(upstreamQueryIds).size, 7);

    // 3. End-to-end client -> handler -> ClickHouse: client query_id differs from server query_id, and Table.meta / E-SERVER report the server query_id.
    const clientSeenToHandler: string[] = [];
    const gwClient = createSealedClient(sealed.manifest, {
      url: "https://app.example",
      arrow: false,
      retry: false,
      fetch: (async (input, init) => {
        clientSeenToHandler.push(new URL(String(input)).searchParams.get("query_id") ?? "");
        return handler(new Request(input, init));
      }) as typeof globalThis.fetch,
    });
    const gwTbl = await gwClient.run("q", { tenant: "acme", status: "open" });
    const clientQid = clientSeenToHandler[0]!;
    const serverQid = upstreamQueryIds[upstreamQueryIds.length - 1]!;
    assert.match(clientQid, /^chdf-s-[0-9a-f]{32}$/);
    assert.match(serverQid, /^chdf-s-[0-9a-f]{32}$/);
    assert.notEqual(serverQid, clientQid, "gateway must generate its own upstream query_id rather than trusting client's");
    assert.equal(gwTbl.meta.queryId, serverQid, "ResultMeta.queryId reflects the upstream server query_id returned by the gateway");

    // Upstream failure also surfaces the server-generated queryId on E-SERVER (never the client's id).
    failUpstream = true;
    const gwErr = await refusalAsync(() => gwClient.run("q", { tenant: "beta", status: "closed" }));
    assert.equal(gwErr.code, "E-SERVER");
    const errServerQid = upstreamQueryIds[upstreamQueryIds.length - 1]!;
    assert.notEqual(errServerQid, clientSeenToHandler[1]);
    assert.equal(gwErr.server?.queryId, errServerQid);

    // 4. An endpoint declaring its own SQL parameter `query_id` still binds `{query_id:String}` via `param_query_id` without letting HTTP `query_id` set ClickHouse's query_id.
    const logTbl = tableRef("ops", "logs", { query_id: t.String, msg: t.String });
    const logQ = logTbl.filter((r) => r.query_id.eq(param("query_id"))).select("msg");
    const logSealed = seal({ logQ }, { target: "endpoints" });
    const logEpRoute = (JSON.parse(logSealed.serverArtifact) as { route: string }[])[0]!.route;
    let seenUpstreamSqlParam: string | null = null;
    let seenUpstreamWireQid: string | null = null;
    const logHandler = createSealedHandler(logSealed.serverArtifact, {
      url: "https://ch.internal.invalid",
      arrow: false,
      fetch: (async (input) => {
        const u = new URL(String(input));
        seenUpstreamWireQid = u.searchParams.get("query_id");
        seenUpstreamSqlParam = u.searchParams.get("param_query_id");
        return new Response(rb, { status: 200 });
      }) as typeof globalThis.fetch,
    });
    const rLog = await logHandler(
      new Request(`https://app.example${logEpRoute}?query_id=attacker-wire-id&param_query_id=trace-abc`),
    );
    assert.equal(rLog.status, 200);
    assert.equal(seenUpstreamSqlParam, "trace-abc");
    assert.notEqual(seenUpstreamWireQid, "attacker-wire-id");
    assert.match(seenUpstreamWireQid ?? "", /^chdf-s-[0-9a-f]{32}$/);
  } finally {
    Date.now = realDateNow;
    if (uuidDesc) Object.defineProperty(cryptoObj, "randomUUID", uuidDesc);
  }
});

test("§11.1, §12.2, L11 [fixture]: createEndpointTransport and createSealedClient enforce maxResultBytes (immediate stream cancel) and maxResultRows (ArrowStream & RowBinary, cache hits, options)", async () => {
  const { buildDoctorReport } = await import("../src/probe.ts");
  const tbl = tableRef("app", "items", { id: t.UInt32, label: t.String });
  const qCached = tbl.select("id", "label").cached("60s");
  const labelOpts = tbl.distinctValues("label").limit(20);
  const qWithOpt = tbl.filter((r) => r.label.eq(param("label"))).select("id", "label");
  const sealed = seal(
    { qCached, qWithOpt },
    { target: "endpoints", parameterOptions: { qWithOpt: { label: labelOpts } } },
  );

  const sampleRows = [
    { id: 1, label: "a" },
    { id: 2, label: "b" },
    { id: 3, label: "c" },
    { id: 4, label: "d" },
    { id: 5, label: "e" },
  ];
  const arrow5 = encodeArrowStream(fromRows(sampleRows, { columns: { id: t.UInt32, label: t.String } })) as Uint8Array<ArrayBuffer>;
  const rb5 = makeRowBinaryTwoCols(sampleRows);
  const optsRb = (() => {
    const enc = new TextEncoder();
    const sp = (s: string) => { const b = enc.encode(s); return [b.length, ...b]; };
    return new Uint8Array([1, ...sp("value"), ...sp("String"), ...sp("a"), ...sp("b"), ...sp("c")]);
  })();

  // 1. Endpoint transport capabilities report client-enforced Result budget in buildDoctorReport().
  const epProbeTr = createEndpointTransport({ manifest: sealed.manifest, url: "https://sealed.example.invalid", fetch: (async () => new Response()) as typeof globalThis.fetch });
  const epCaps = (await epProbeTr.probe()).capabilities;
  const epDoc = buildDoctorReport(epCaps);
  assert.match(epDoc.fallbacks.find((f) => f.capability === "Result budget")?.using ?? "", /client-enforced/);

  // 2. Streaming ReadableStream over createEndpointTransport exceeding maxResultBytes aborts immediately on chunk 2 without pulling remaining chunks.
  let pulled = 0;
  let cancelled = false;
  const streamClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    fetch: (async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 20) {
            controller.close();
            return;
          }
          pulled++;
          controller.enqueue(new Uint8Array(600).fill(pulled));
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: 200, headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } });
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => streamClient.run("qCached", {}, { budget: { maxResultBytes: 1000 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultBytes/.test(e.message),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pulled, 2, `endpoint transport must abort on chunk 2 (1200 > 1000), pulled ${pulled}`);
  assert.equal(cancelled, true, "endpoint ReadableStream must be cancelled on E-BUDGET");

  // 3. Content-Length fast-reject cancels stream before pulling chunk 1.
  let clPulled = 0;
  let clCancelled = false;
  const clClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    fetch: (async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          clPulled++;
          controller.enqueue(new Uint8Array(2000));
          controller.close();
        },
        cancel() {
          clCancelled = true;
        },
      }, { highWaterMark: 0 });
      return new Response(body, {
        status: 200,
        headers: { "content-length": "2000", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
      });
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => clClient.run("qCached", {}, { budget: { maxResultBytes: 1000 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET",
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clPulled, 0, "Content-Length pre-check must cancel before pulling chunks");
  assert.equal(clCancelled, true);

  // 4. ArrowStream & RowBinary enforce maxResultRows and maxResultBytes (including memory cache hits & client.options()).
  for (const useArrow of [true, false]) {
    const client = createSealedClient(sealed.manifest, {
      url: "https://sealed.example.invalid",
      arrow: useArrow,
      retry: false,
      fetch: (async (input) => {
        const u = new URL(String(input));
        const qCachedEntry = sealed.manifest.queries.find((q) => q.alias === "qCached");
        if (qCachedEntry && "route" in qCachedEntry && u.pathname.endsWith(qCachedEntry.route)) {
          return new Response(useArrow ? arrow5 : rb5, {
            status: 200,
            headers: {
              "content-type": useArrow ? "application/vnd.apache.arrow.stream" : "application/octet-stream",
              "x-clickhouse-format": useArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
            },
          });
        }
        return new Response(optsRb, {
          status: 200,
          headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
        });
      }) as typeof globalThis.fetch,
    });

    // Unbudgeted run populates cache (5 rows).
    const first = await client.run("qCached", {});
    assert.equal(first.numRows, 5);
    assert.equal(first.meta.cache, "none");

    // Subsequent run within budget gets memory cache hit.
    const wireLen = useArrow ? arrow5.byteLength : rb5.byteLength;
    const hit = await client.run("qCached", {}, { budget: { maxResultRows: 5, maxResultBytes: wireLen } });
    assert.equal(hit.meta.cache, "memory");

    // Cached run exceeding maxResultRows or maxResultBytes still fails with E-BUDGET!
    await assert.rejects(
      () => client.run("qCached", {}, { budget: { maxResultRows: 4 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
    );
    await assert.rejects(
      () => client.run("qCached", {}, { budget: { maxResultBytes: wireLen - 1 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultBytes/.test(e.message),
    );

    // Uncached query + options() enforce maxResultRows cleanly.
    await assert.rejects(
      () => client.options("qWithOpt", "label", {}, { budget: { maxResultRows: 2 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-BUDGET" && /maxResultRows/.test(e.message),
    );
    const optsOk = await client.options("qWithOpt", "label", {}, { budget: { maxResultRows: 3 } });
    assert.equal(optsOk.numRows, 3);
  }

  // 5. Server HTTP error body is NOT misclassified as E-BUDGET even under tiny maxResultBytes.
  const errClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    retry: false,
    fetch: (async () =>
      new Response("Code: 62. DB::Exception: Syntax error: " + "z".repeat(200), {
        status: 400,
        headers: { "x-clickhouse-exception-code": "62" },
      })) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => errClient.run("qCached", {}, { budget: { maxResultBytes: 10 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER",
  );
});

test("L8 [fixture]: createEndpointTransport refreshes auth.token({ forceRefresh: true }) once on 401 and createSealedClient forwards ExecOptions.queryId and traceparent (§9.2, §12.2)", async () => {
  const tbl = tableRef("app", "events", { id: t.UInt32 });
  const q = tbl.select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const rb = makeRowBinaryTwoCols([{ id: 7 } as never]).slice(0, 0);
  const singleIntRb = new Uint8Array([
    1,
    1, 105, 100, // "id" (Wait: len 2 -> 2, 105, 100)
  ]);
  void rb;
  void singleIntRb;

  // Build valid 1-column UInt32 RowBinaryWithNamesAndTypes payload cleanly via encode/Bytes:
  const encText = new TextEncoder();
  const idName = encText.encode("id");
  const idType = encText.encode("UInt32");
  const payload = new Uint8Array(1 + 1 + idName.length + 1 + idType.length + 4);
  let off = 0;
  payload[off++] = 1;
  payload[off++] = idName.length;
  payload.set(idName, off); off += idName.length;
  payload[off++] = idType.length;
  payload.set(idType, off); off += idType.length;
  new DataView(payload.buffer).setUint32(off, 7, true);

  const tokenCalls: (boolean | undefined)[] = [];
  const seenAuth: string[] = [];
  const seenQids: string[] = [];
  const seenTraceparents: (string | undefined)[] = [];
  let tok = "expired-sealed-jwt";

  const client = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    retry: false,
    auth: {
      token: (opts) => {
        tokenCalls.push(opts?.forceRefresh);
        if (opts?.forceRefresh) tok = "refreshed-sealed-jwt";
        return tok;
      },
    },
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const hdrs = init?.headers as Record<string, string>;
      seenAuth.push(hdrs["authorization"] ?? "");
      seenQids.push(u.searchParams.get("query_id") ?? "");
      seenTraceparents.push(hdrs["traceparent"]);
      if (hdrs["authorization"] === "Bearer expired-sealed-jwt") {
        return new Response("expired", { status: 401 });
      }
      return new Response(payload, { status: 200 });
    }) as typeof globalThis.fetch,
  });

  const validTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const res = await client.run("q", {}, { queryId: "sealed-req-1", traceparent: validTp });
  assert.equal(res.numRows, 1);
  assert.deepEqual(tokenCalls, [undefined, true]);
  assert.deepEqual(seenAuth, ["Bearer expired-sealed-jwt", "Bearer refreshed-sealed-jwt"]);
  assert.deepEqual(seenQids, ["sealed-req-1", "sealed-req-1-r1"]);
  assert.deepEqual(seenTraceparents, [validTp, validTp]);

  await assert.rejects(
    () => client.run("q", {}, { traceparent: "bad-tp\r\nEvil: 1" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && !e.message.includes("Evil"),
  );
  await assert.rejects(
    () => client.run("q", {}, { queryId: "bad qid" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L8 [fixture]: Wave G2 createSealedHandler enforces KILL QUERY on abort, timeouts (504 E-TIMEOUT), JSON log_comment, audit hooks, Workers redirect guard, and paramsInBody (§12.2, §12.6)", async () => {
  const tbl = tableRef("app", "orders", { id: t.UInt32, tenant: t.String });
  const q = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const route = (sealed.manifest.queries[0] as { readonly route: string }).route;
  const hash = sealed.manifest.queries[0]!.hash;

  // Build valid 1-column UInt32 RowBinaryWithNamesAndTypes response bytes.
  const enc = new TextEncoder();
  const colName = enc.encode("id");
  const colType = enc.encode("UInt32");
  const rb1 = new Uint8Array(1 + 1 + colName.length + 1 + colType.length + 4);
  let off = 0;
  rb1[off++] = 1;
  rb1[off++] = colName.length; rb1.set(colName, off); off += colName.length;
  rb1[off++] = colType.length; rb1.set(colType, off); off += colType.length;
  new DataView(rb1.buffer).setUint32(off, 42, true);

  // 1. paramsInBody: true on createSealedClient / createEndpointTransport sends multipart body with ZERO param_* in URL.
  const capturedUrls: string[] = [];
  const capturedContentTypes: (string | null)[] = [];
  const paramsBodyClient = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    retry: false,
    paramsInBody: true,
    fetch: (async (input, init) => {
      capturedUrls.push(String(input));
      capturedContentTypes.push(new Request(input, init).headers.get("content-type"));
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const bodyRes = await paramsBodyClient.run("q", { tenant: "secret-tenant-token" });
  assert.equal(bodyRes.numRows, 1);
  assert.equal(capturedUrls.length, 1);
  assert.ok(!capturedUrls[0]!.includes("param_tenant"), "paramsInBody must keep param_* out of URL query string");
  assert.ok(!capturedUrls[0]!.includes("secret-tenant-token"));
  assert.match(capturedContentTypes[0] ?? "", /multipart\/form-data/i);

  // 2. createSealedHandler emits cancel_http_readonly_queries_on_client_close=1, structured JSON log_comment (filtering secret keys), and isolated audit hooks.
  const upstreamCalls: { url: string; body: string; killParam?: string; logComment?: string; cancelClose?: string }[] = [];
  const reqEvents: unknown[] = [];
  const resEvents: unknown[] = [];
  const errEvents: unknown[] = [];

  const auditHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    auth: { headers: { user: "svc", key: "svc-key" } },
    authorize: () => ({ tenant: "acme" }),
    logComment: () => ({
      trace: "gw-1\nline",
      token: "SHOULD_NEVER_LEAK",
      secretKey: "NO_LEAK",
    }),
    onRequest: (ev) => {
      reqEvents.push(ev);
      throw new Error("boom in onRequest must be isolated");
    },
    onResponse: (ev) => {
      resEvents.push(ev);
      throw new Error("boom in onResponse must be isolated");
    },
    onError: (ev) => {
      errEvents.push(ev);
      throw new Error("boom in onError must be isolated");
    },
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      upstreamCalls.push({
        url: u.toString(),
        body: bodyStr,
        logComment: u.searchParams.get("log_comment") ?? undefined,
        cancelClose: u.searchParams.get("cancel_http_readonly_queries_on_client_close") ?? undefined,
      });
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });

  const okResp = await auditHandler(new Request(`https://app.example${route}`));
  assert.equal(okResp.status, 200);
  const okBytes = new Uint8Array(await okResp.arrayBuffer());
  assert.equal(okBytes.byteLength, rb1.byteLength);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0]!.cancelClose, "1");
  const parsedComment = JSON.parse(upstreamCalls[0]!.logComment!) as Record<string, unknown>;
  assert.equal(parsedComment["chdf"], "sealed");
  assert.equal(parsedComment["endpoint"], "q");
  assert.equal(parsedComment["hash"], hash);
  assert.equal(parsedComment["tenant"], "acme");
  assert.equal(parsedComment["trace"], "gw-1 line");
  assert.equal(parsedComment["token"], undefined);
  assert.equal(parsedComment["secretKey"], undefined);
  assert.equal(reqEvents.length, 1);
  assert.equal(resEvents.length, 1);
  assert.equal(errEvents.length, 0);
  const rEv = resEvents[0] as { endpoint: string; hash: string; serverQueryId: string; status: number; bytes: number };
  assert.equal(rEv.endpoint, "q");
  assert.equal(rEv.hash, hash);
  assert.ok(rEv.serverQueryId.length >= 16);
  assert.equal(rEv.status, 200);
  assert.equal(rEv.bytes, rb1.byteLength);

  // 3. Client abort triggers best-effort parameterized KILL QUERY WHERE query_id = {qid:String} ASYNC & onError audit.
  const killCalls: { body: string; qidParam: string | null }[] = [];
  let inFlightServerQid = "";
  const abortCtrl = new AbortController();
  const abortHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    onError: (ev) => errEvents.push(ev),
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.startsWith("KILL QUERY")) {
        killCalls.push({ body: bodyStr, qidParam: u.searchParams.get("param_qid") });
        return new Response("", { status: 200 });
      }
      inFlightServerQid = u.searchParams.get("query_id") ?? "";
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        setTimeout(() => abortCtrl.abort(), 15);
      });
    }) as typeof globalThis.fetch,
  });
  const abortRes = await abortHandler(new Request(`https://app.example${route}?tenant=acme`, { signal: abortCtrl.signal }));
  assert.equal(abortRes.status, 499);
  assert.equal((await abortRes.json() as { code: string }).code, "E-ABORTED");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(killCalls.length, 1);
  assert.match(killCalls[0]!.body, /^KILL QUERY WHERE query_id = \{qid:String\} ASYNC/);
  assert.equal(killCalls[0]!.qidParam, inFlightServerQid);

  // 4. headerTimeoutMs & timeoutMs return HTTP 504 E-TIMEOUT and trigger KILL QUERY + onError; idleTimeoutMs aborts stalled body stream.
  const timeoutErrEvents: unknown[] = [];
  const hdrTimeoutKills: string[] = [];
  const timeoutHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    headerTimeoutMs: 20,
    onError: (ev) => timeoutErrEvents.push(ev),
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.startsWith("KILL QUERY")) {
        hdrTimeoutKills.push(u.searchParams.get("param_qid") ?? "");
        return new Response("", { status: 200 });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }) as typeof globalThis.fetch,
  });
  const r504 = await timeoutHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(r504.status, 504);
  assert.equal((await r504.json() as { code: string }).code, "E-TIMEOUT");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(hdrTimeoutKills.length, 1);
  assert.equal(timeoutErrEvents.length, 1);
  assert.equal((timeoutErrEvents[0] as { status: number }).status, 504);

  const idleErrors: unknown[] = [];
  const idleHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    idleTimeoutMs: 20,
    onError: (ev) => idleErrors.push(ev),
    fetch: (async (_input, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.startsWith("KILL QUERY")) return new Response("", { status: 200 });
      const stalledStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(rb1.subarray(0, 4));
        },
      });
      return new Response(stalledStream, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const stalledResp = await idleHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(stalledResp.status, 200);
  await assert.rejects(
    async () => { await stalledResp.arrayBuffer(); },
    (e: unknown) => e instanceof ChdfError && e.code === "E-TIMEOUT",
  );
  assert.equal(idleErrors.length, 1);

  // 5. Edge / Cloudflare Workers `redirect: "error"` TypeError fallback uses `redirect: "manual"` and blocks 302 / opaqueredirect.
  const redirectModes: (RequestRedirect | undefined)[] = [];
  const workersRedirectHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async (_input, init) => {
      redirectModes.push(init?.redirect);
      if (init?.redirect === "error") {
        throw new TypeError("Invalid redirect mode: error is unsupported in workerd");
      }
      return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
    }) as typeof globalThis.fetch,
  });
  const r302 = await workersRedirectHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(r302.status, 502);
  assert.equal((await r302.json() as { code: string }).code, "E-NETWORK");
  assert.deepEqual(redirectModes, ["error", "manual"]);

  // Invalid handler timeout options fail synchronously with E-TYPE (L10).
  assert.throws(
    () => createSealedHandler(sealed.serverArtifact, { url: "https://ch.internal.invalid", timeoutMs: -1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L8, L10 [fixture]: seal() targets handlers and endpoints cleanly with scalar subquery() and outer/inner parameters (§12.2, #495)", async () => {
  const acct = tableRef("market", "seal_sub_acct", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const latest = acct
    .filter((r) => r.account_no.eq(param("sub_acct")))
    .agg((r) => ({ max_p: r.period.max() }));
  const query = acct
    .filter((r) => [r.period.eq(subquery(latest)), r.account_no.eq(param("acct"))])
    .select("account_no", "period", "balance");

  const handlersOut = seal({ latest_bal: query }, { target: "handlers", noAssumptions: true });
  assert.match(handlersOut.serverArtifact, /SELECT maxOrNull\(/);
  assert.match(handlersOut.serverArtifact, /sub_acct/);
  assert.match(handlersOut.serverArtifact, /acct/);

  const endpointsOut = seal({ latest_bal: query }, { target: "endpoints", noAssumptions: true });
  const entry = endpointsOut.manifest.queries.find((q) => q.alias === "latest_bal")! as { readonly route?: string };
  const route = entry.route!;

  const db = getSealDb();
  db.exec(`CREATE TABLE IF NOT EXISTS seal_emb.sub_acct (account_no String, period UInt32, balance Int64) ENGINE = Memory`);
  db.exec("TRUNCATE TABLE seal_emb.sub_acct");
  db.exec("INSERT INTO seal_emb.sub_acct VALUES ('A1', 202501, 100), ('A1', 202502, 250), ('A2', 202502, 400)");
  const acctLive = tableRef("seal_emb", "sub_acct", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const liveQ = acctLive
    .filter((r) => [
      r.period.eq(subquery(acctLive.filter((x) => x.account_no.eq(param("sub_acct"))).agg((x) => ({ m: x.period.max() })))),
      r.account_no.eq(param("acct")),
    ])
    .select("account_no", "period", "balance");
  const liveEndpoints = seal({ latest_bal: liveQ }, { target: "endpoints", noAssumptions: true });
  const liveHash = liveEndpoints.manifest.queries[0]!.hash;
  const liveRoute = (liveEndpoints.manifest.queries[0]! as { readonly route: string }).route;

  const capturedParams: Record<string, string>[] = [];
  const handler = createSealedHandler(liveEndpoints.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const p: Record<string, string> = {};
      for (const [k, v] of u.searchParams.entries()) {
        if (k.startsWith("param_")) p[k.slice(6)] = v;
      }
      capturedParams.push(p);
      const sqlNoFmt = bodyStr.replace(/\s+FORMAT\s+\S+\s*$/i, "");
      const rows = db.query(sqlNoFmt, p);
      return new Response(
        JSON.stringify({ rows: rows.map((r) => [r["account_no"], Number(r["period"]), Number(r["balance"])]) }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch,
  });

  const resp = await handler(new Request(`https://app.example${liveRoute}?sub_acct=A1&acct=A2`));
  assert.equal(resp.status, 200);
  assert.deepEqual(capturedParams, [{ sub_acct: "A1", acct: "A2" }]);
  assert.deepEqual(await resp.json(), { rows: [["A2", 202502, 400]] });
  assert.ok(route.length > 0 && liveHash.length > 0);
});

test("L11 [fixture]: #523 createSealedHandler catches sync/async authorize() exceptions, isolates throwing onError, and returns sanitized JSON responses without leaks", async () => {
  const tbl = tableRef("app", "orders", { id: t.UInt32, tenant: t.String });
  const q = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const route = (sealed.manifest.queries[0] as { readonly route: string }).route;

  let upstreamCalls = 0;
  const neverCalledFetch = (async () => {
    upstreamCalls++;
    return new Response(new Uint8Array([0]), { status: 200 });
  }) as typeof globalThis.fetch;

  // 1. Synchronous Error throw -> 500 E-INTERNAL, onError invoked with error, secret/stack never leaked, zero upstream calls.
  const syncErrors: unknown[] = [];
  const syncHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    exposeUpstreamErrors: true, // Must STILL sanitize authorize() secrets!
    onError: (ev) => syncErrors.push(ev),
    authorize: () => {
      throw new Error("JWT secret=sk_live_SECRET_999 failed at verifyJwt()");
    },
    fetch: neverCalledFetch,
  });
  const rSync = await syncHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(rSync.status, 500);
  const syncBody = await rSync.text();
  assert.deepEqual(JSON.parse(syncBody), { code: "E-INTERNAL", message: "Authorization check failed." });
  assert.doesNotMatch(syncBody, /sk_live_SECRET_999|verifyJwt|JWT/);
  assert.equal(syncErrors.length, 1);
  assert.equal((syncErrors[0] as { status: number }).status, 500);
  assert.match(String((syncErrors[0] as { error: Error }).error), /sk_live_SECRET_999/);

  // 2. Async rejected ChdfError carrying explicit httpStatus: 401 -> 401 with sanitized message & ChdfError code.
  const async401Errors: unknown[] = [];
  const async401Handler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    onError: (ev) => async401Errors.push(ev),
    authorize: async () => {
      throw new ChdfError("E-TYPE", "Bearer token_secret_xyz signature invalid", { httpStatus: 401 });
    },
    fetch: neverCalledFetch,
  });
  const r401 = await async401Handler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(r401.status, 401);
  const body401 = await r401.text();
  assert.deepEqual(JSON.parse(body401), { code: "E-TYPE", message: "Unauthorized." });
  assert.doesNotMatch(body401, /token_secret_xyz|signature/);
  assert.equal(async401Errors.length, 1);
  assert.equal((async401Errors[0] as { status: number }).status, 401);

  // 3. Error carrying status: 403 -> 403 E-AUTH sanitized, even when onError itself throws!
  const onErrorBombHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    onError: () => {
      throw new Error("audit sink crashed");
    },
    authorize: () => Promise.reject(Object.assign(new Error("forbidden role_secret_abc"), { status: 403 })),
    fetch: neverCalledFetch,
  });
  const r403 = await onErrorBombHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(r403.status, 403);
  const body403 = await r403.text();
  assert.deepEqual(JSON.parse(body403), { code: "E-AUTH", message: "Forbidden." });
  assert.doesNotMatch(body403, /role_secret_abc|audit sink/);

  // 4. Non-Error / unsafe status rejection (e.g. status: 200 or raw string) -> falls back to sanitized 500 E-INTERNAL.
  const nonErrHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    authorize: () => Promise.reject("raw_secret_rejection_string"),
    fetch: neverCalledFetch,
  });
  const rNonErr = await nonErrHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(rNonErr.status, 500);
  const nonErrBody = await rNonErr.text();
  assert.deepEqual(JSON.parse(nonErrBody), { code: "E-INTERNAL", message: "Authorization check failed." });
  assert.doesNotMatch(nonErrBody, /raw_secret_rejection_string/);

  const unsafeStatusHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    authorize: () => {
      throw Object.assign(new Error("weird status"), { status: 200 });
    },
    fetch: neverCalledFetch,
  });
  const rUnsafeStatus = await unsafeStatusHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(rUnsafeStatus.status, 500);

  assert.equal(upstreamCalls, 0);
});

test("L8, L9, L10 [fixture]: #523 createSealedHandler gates cancel_http_readonly_queries_on_client_close and log_comment cleanly on readonly=1 profiles with cached Code 164 fallback", async () => {
  const tbl = tableRef("app", "orders", { id: t.UInt32, tenant: t.String });
  const q = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const route = (sealed.manifest.queries[0] as { readonly route: string }).route;

  const enc = new TextEncoder();
  const colName = enc.encode("id");
  const colType = enc.encode("UInt32");
  const rb1 = new Uint8Array(1 + 1 + colName.length + 1 + colType.length + 4);
  let off = 0;
  rb1[off++] = 1;
  rb1[off++] = colName.length; rb1.set(colName, off); off += colName.length;
  rb1[off++] = colType.length; rb1.set(colType, off); off += colType.length;
  new DataView(rb1.buffer).setUint32(off, 99, true);

  // Invalid readonlyProfile type fails synchronously with E-TYPE (L10).
  assert.throws(
    () => createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", readonlyProfile: "yes" as never }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 1. Strict readonly=1 ClickHouse mock (rejects both cancel_http_readonly_queries_on_client_close and log_comment with HTTP 500 Code: 164):
  //    Request 1 probes & caches blocked settings; requests 2+ omit both on the first try with zero retries!
  const roCalls: { hasCancel: boolean; hasComment: boolean }[] = [];
  const strictReadonlyFetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    const hasCancel = u.searchParams.has("cancel_http_readonly_queries_on_client_close");
    const hasComment = u.searchParams.has("log_comment");
    roCalls.push({ hasCancel, hasComment });
    if (hasCancel) {
      return new Response(
        "Code: 164. DB::Exception: Cannot modify 'cancel_http_readonly_queries_on_client_close' setting in readonly mode. (READONLY)",
        { status: 500, headers: { "x-clickhouse-exception-code": "164" } },
      );
    }
    if (hasComment) {
      return new Response(
        "Code: 164. DB::Exception: Cannot modify 'log_comment' setting in readonly mode. (READONLY)",
        { status: 500, headers: { "x-clickhouse-exception-code": "164" } },
      );
    }
    return new Response(rb1, { status: 200 });
  }) as typeof globalThis.fetch;

  const autoHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    logComment: "gw-trace",
    fetch: strictReadonlyFetch,
  });
  const r1 = await autoHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(r1.status, 200);
  assert.equal(roCalls.length, 3, "first request discovers both locked settings");
  assert.deepEqual(roCalls, [
    { hasCancel: true, hasComment: true },
    { hasCancel: false, hasComment: true },
    { hasCancel: false, hasComment: false },
  ]);

  const r2 = await autoHandler(new Request(`https://app.example${route}?tenant=beta`));
  assert.equal(r2.status, 200);
  const r3 = await autoHandler(new Request(`https://app.example${route}?tenant=gamma`));
  assert.equal(r3.status, 200);
  assert.equal(roCalls.length, 5, "subsequent requests hit cached readonly state in 1 attempt each");
  assert.deepEqual(roCalls.slice(3), [
    { hasCancel: false, hasComment: false },
    { hasCancel: false, hasComment: false },
  ]);

  // 2. Partial CHANGEABLE_IN_READONLY (only cancel_http_readonly_queries_on_client_close locked -> log_comment preserved!).
  const partialCalls: { hasCancel: boolean; hasComment: boolean }[] = [];
  const partialHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    logComment: "kept-comment",
    fetch: (async (input) => {
      const u = new URL(String(input));
      const hasCancel = u.searchParams.has("cancel_http_readonly_queries_on_client_close");
      const hasComment = u.searchParams.has("log_comment");
      partialCalls.push({ hasCancel, hasComment });
      if (hasCancel) {
        return new Response("Code: 164. DB::Exception: Setting cancel_http_readonly_queries_on_client_close should not be changed.", {
          status: 403,
          headers: { "x-clickhouse-exception-code": "164" },
        });
      }
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.equal((await partialHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.equal((await partialHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.deepEqual(partialCalls, [
    { hasCancel: true, hasComment: true },
    { hasCancel: false, hasComment: true },
    { hasCancel: false, hasComment: true },
  ]);

  // 3. Generic Code: 164 (HTTP 403 without setting name) drops all handler-injected settings cleanly and caches.
  const genericCalls: { hasCancel: boolean; hasComment: boolean }[] = [];
  const genericHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async (input) => {
      const u = new URL(String(input));
      const hasCancel = u.searchParams.has("cancel_http_readonly_queries_on_client_close");
      const hasComment = u.searchParams.has("log_comment");
      genericCalls.push({ hasCancel, hasComment });
      if (hasCancel || hasComment) {
        return new Response("Code: 164. DB::Exception: Profile is readonly. (READONLY)", {
          status: 403,
          headers: { "x-clickhouse-exception-code": "164" },
        });
      }
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.equal((await genericHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.equal((await genericHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.deepEqual(genericCalls, [
    { hasCancel: true, hasComment: true },
    { hasCancel: false, hasComment: false },
    { hasCancel: false, hasComment: false },
  ]);

  // 4. readonlyProfile: true omits both settings from request #1 (zero retries!).
  const roExplicitCalls: { hasCancel: boolean; hasComment: boolean }[] = [];
  const roExplicitHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    readonlyProfile: true,
    logComment: "ignored-in-readonly",
    fetch: (async (input) => {
      const u = new URL(String(input));
      const hasCancel = u.searchParams.has("cancel_http_readonly_queries_on_client_close");
      const hasComment = u.searchParams.has("log_comment");
      roExplicitCalls.push({ hasCancel, hasComment });
      if (hasCancel || hasComment) return new Response("Code: 164", { status: 500, headers: { "x-clickhouse-exception-code": "164" } });
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.equal((await roExplicitHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.deepEqual(roExplicitCalls, [{ hasCancel: false, hasComment: false }]);

  // 5. readonlyProfile: false disables fallback and returns sanitized E-SERVER (serverCode: 164).
  const strictFailHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    readonlyProfile: false,
    fetch: strictReadonlyFetch,
  });
  const strictCallsBefore = roCalls.length;
  const strictErrRes = await strictFailHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(strictErrRes.status, 500);
  assert.equal(roCalls.length, strictCallsBefore + 1);
  assert.deepEqual(await strictErrRes.json(), {
    code: "E-SERVER",
    message: "Upstream query execution failed.",
    serverCode: 164,
  });

  // 6. Query-level Code: 164 (Cannot execute query in readonly mode) does NOT strip settings or retry.
  let queryReadonlyCalls = 0;
  const queryReadonlyHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async () => {
      queryReadonlyCalls++;
      return new Response("Code: 164. DB::Exception: Cannot execute query in readonly mode. (READONLY)", {
        status: 500,
        headers: { "x-clickhouse-exception-code": "164" },
      });
    }) as typeof globalThis.fetch,
  });
  const qrRes = await queryReadonlyHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(qrRes.status, 500);
  assert.equal(queryReadonlyCalls, 1);

  // 7. Non-164 headerless 500 error > 8 KiB preserves full body when exposeUpstreamErrors: true and sanitizes when false.
  const longBody = "ERR_START_" + "x".repeat(10_000) + "_ERR_END";
  const headerlessStreamFetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(longBody.slice(0, 5000)));
          c.enqueue(enc.encode(longBody.slice(5000)));
          c.close();
        },
      }),
      { status: 500 },
    )) as typeof globalThis.fetch;

  const exposeLongHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    exposeUpstreamErrors: true,
    fetch: headerlessStreamFetch,
  });
  const exposeLongRes = await exposeLongHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(exposeLongRes.status, 500);
  assert.equal(await exposeLongRes.text(), longBody);

  const sanitizedLongHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    exposeUpstreamErrors: false,
    fetch: headerlessStreamFetch,
  });
  const sanLongRes = await sanitizedLongHandler(new Request(`https://app.example${route}?tenant=acme`));
  assert.equal(sanLongRes.status, 500);
  const sanLongText = await sanLongRes.text();
  assert.doesNotMatch(sanLongText, /ERR_START|ERR_END/);
  assert.equal((JSON.parse(sanLongText) as { code: string }).code, "E-SERVER");

  // 8. Normal upstream keeps sending cancel_http_readonly_queries_on_client_close=1 and structured log_comment.
  const normalCalls: { cancel: string | null; comment: string | null }[] = [];
  const normalHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async (input) => {
      const u = new URL(String(input));
      normalCalls.push({
        cancel: u.searchParams.get("cancel_http_readonly_queries_on_client_close"),
        comment: u.searchParams.get("log_comment"),
      });
      return new Response(rb1, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.equal((await normalHandler(new Request(`https://app.example${route}?tenant=acme`))).status, 200);
  assert.equal(normalCalls.length, 1);
  assert.equal(normalCalls[0]!.cancel, "1");
  assert.equal(JSON.parse(normalCalls[0]!.comment!)["chdf"], "sealed");
});

test("L8, L9 [fixture]: #523 live ClickHouse readonly=1 user succeeds end-to-end through createSealedHandler() with auto-fallback and readonlyProfile", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    reachable = (await fetch(`${liveUrl}/?query=SELECT+1`)).ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const suffix = `${process.pid}_${Date.now() % 100_000}`;
  const dbName = `chdf_ro523_${suffix}`;
  const roUser = `chdf_ro523_u_${suffix}`;
  const roPass = "ChdfRo523_2026!";

  const execAdmin = async (sqlStmt: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: sqlStmt });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status} for ${sqlStmt}: ${await res.text()}`);
  };

  try {
    await execAdmin(`DROP USER IF EXISTS ${roUser}`);
    await execAdmin(`DROP DATABASE IF EXISTS ${dbName}`);
    await execAdmin(`CREATE DATABASE ${dbName}`);
    await execAdmin(`CREATE TABLE ${dbName}.orders (id UInt32, tenant String, label String) ENGINE = Memory`);
    await execAdmin(`INSERT INTO ${dbName}.orders VALUES (1, 'acme', 'alpha'), (2, 'acme', 'beta'), (3, 'other', 'secret')`);
    await execAdmin(`CREATE USER ${roUser} IDENTIFIED WITH plaintext_password BY '${roPass}' SETTINGS readonly = 1`);
    await execAdmin(`GRANT SELECT ON ${dbName}.orders TO ${roUser}`);

    const orders = tableRef(dbName, "orders", { id: t.UInt32, tenant: t.String, label: t.String });
    const q = orders.filter((r) => r.tenant.eq(param("tenant"))).select("id", "label").sortBy("id");
    const sealed = seal({ q }, { target: "endpoints" });
    const roAuth = { headers: { user: roUser, key: roPass } };

    // 1. Default auto-fallback handler: succeeds against real readonly=1 user and caches blocked settings.
    let upstreamCount = 0;
    const countingFetch = ((input: string | URL | Request, init?: RequestInit) => {
      upstreamCount++;
      return fetch(input, init);
    }) as typeof globalThis.fetch;

    const autoHandler = createSealedHandler(sealed.serverArtifact, {
      url: liveUrl,
      auth: roAuth,
      authorize: () => ({ tenant: "acme" }),
      fetch: countingFetch,
    });
    const autoClient = createSealedClient(sealed.manifest, {
      url: "https://gw.example",
      arrow: false,
      fetch: ((input, init) => autoHandler(new Request(input, init))) as typeof globalThis.fetch,
    });

    const t1 = await autoClient.run("q", { tenant: "other" });
    assert.deepEqual([...t1.rows()].map((r) => ({ ...r })), [
      { id: 1, label: "alpha" },
      { id: 2, label: "beta" },
    ]);
    const callsAfterFirst = upstreamCount;
    assert.ok(callsAfterFirst >= 1);

    const t2 = await autoClient.run("q", { tenant: "other" });
    assert.equal(t2.numRows, 2);
    assert.equal(upstreamCount, callsAfterFirst + 1, "second query against real readonly=1 user uses cached readonly state (1 upstream call)");

    // 2. Explicit readonlyProfile: true succeeds on the very first upstream call (zero Code 164 retries).
    let explicitCount = 0;
    const explicitHandler = createSealedHandler(sealed.serverArtifact, {
      url: liveUrl,
      auth: roAuth,
      readonlyProfile: true,
      authorize: () => ({ tenant: "acme" }),
      fetch: ((input, init) => {
        explicitCount++;
        return fetch(input, init);
      }) as typeof globalThis.fetch,
    });
    const explicitClient = createSealedClient(sealed.manifest, {
      url: "https://gw.example",
      arrow: false,
      fetch: ((input, init) => explicitHandler(new Request(input, init))) as typeof globalThis.fetch,
    });
    const t3 = await explicitClient.run("q", { tenant: "other" });
    assert.equal(t3.numRows, 2);
    assert.equal(explicitCount, 1);

    // 3. Strict readonlyProfile: false fails with E-SERVER serverCode 164 on real readonly=1 user.
    const strictHandler = createSealedHandler(sealed.serverArtifact, {
      url: liveUrl,
      auth: roAuth,
      readonlyProfile: false,
      authorize: () => ({ tenant: "acme" }),
    });
    const strictClient = createSealedClient(sealed.manifest, {
      url: "https://gw.example",
      arrow: false,
      retry: false,
      fetch: ((input, init) => strictHandler(new Request(input, init))) as typeof globalThis.fetch,
    });
    const err = await refusalAsync(() => strictClient.run("q", { tenant: "other" }));
    assert.equal(err.code, "E-SERVER");
    assert.equal(err.server?.code, 164);
  } finally {
    await execAdmin(`DROP USER IF EXISTS ${roUser}`);
    await execAdmin(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("issue #535 [fixture]: sealedTypesOf() emits valid TypeScript manifest types verified under tsc for positive & negative createSealedClient<M>() calls", async () => {
  const trades = tableRef("mkt", "trades", {
    symbol: t.String,
    side: t.Enum("buy", "sell"),
    qty: t.Int64,
    price: t.Nullable(t.Float64),
    day: t.Date,
  });
  const bySide = trades
    .filter((r) => [r.side.eq(param("side")), r.qty.ge(param.optional("minQty"))])
    .select("symbol", "qty", "price", "day")
    .sortBy("symbol");
  const summary = trades.agg((r) => ({ totalQty: r.qty.sum(), rows: count() }));
  const sideOpts = trades.distinctValues("side", { search: param.optional("search") }).limit(10);

  const sealed = seal(
    { bySide, summary },
    {
      target: "endpoints",
      parameterOptions: { bySide: { side: sideOpts } },
    },
  );
  // Also accept legacy "0.5" manifests in sealedTypesOf().
  if (sealed.manifest.target !== "endpoints") throw new Error("expected endpoints manifest");
  const legacyM = { ...sealed.manifest, sealVersion: "0.5" as const };
  delete (legacyM as Record<string, unknown>)["migratedFrom"];
  const dts = sealedTypesOf(legacyM, "AppQueries", join(process.cwd(), "spec/contracts.ts"), { docs: true });
  const dtsNoDocs = sealedTypesOf(sealed.manifest, "AppQueriesNoDocs", join(process.cwd(), "spec/contracts.ts"), { docs: false });
  assert.match(dts, /export type AppQueries =/);
  assert.match(dts, /readonly side: "buy" \| "sell";/);
  assert.match(dts, /readonly minQty\?: bigint \| number \| undefined;/);
  assert.match(dts, /readonly price: ColType<TFloat, true>;/);
  assert.match(dts, /readonly params: Readonly<Record<string, never>>;/);
  assert.match(dts, /readonly options:/);
  assert.ok(!dts.includes("bySide__options__side"), "internal __options__ alias must be excluded from top-level SealedQueries");
  assert.ok(!dtsNoDocs.includes("/**"));

  assert.equal(refusal(() => sealedTypesOf(sealed.manifest, "123Bad")).code, "E-TYPE");
  assert.equal(refusal(() => sealedTypesOf(sealed.manifest, "type")).code, "E-TYPE");
  assert.equal(refusal(() => sealedTypesOf(sealed.manifest, "OkName", "bad\npath")).code, "E-TYPE");
  assert.equal(refusal(() => sealedTypesOf(sealed.manifest, "OkName", "@chdf/chdf", { docs: "yes" as never })).code, "E-TYPE");

  // Compile generated .d.ts alongside src/sealed.ts contracts under real TypeScript compiler.
  const tmp = mkdtempSync(join(tmpdir(), "chdf-535-types-"));
  try {
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    writeFileSync(join(tmp, "queries.d.ts"), dts, "utf8");
    writeFileSync(
      join(tmp, "check.ts"),
      `import type { AppQueries } from "./queries.js";
import { createSealedClient } from ${JSON.stringify(join(process.cwd(), "spec/contracts.ts"))};

const client = createSealedClient<AppQueries>(null as never, { url: "https://example.invalid" });

async function ok() {
  const t1 = await client.run("bySide", { side: "buy" });
  const p: number | null = t1.col("price").get(0);
  const d: unknown = t1.col("day").get(0);
  const t2 = await client.run("summary");
  for await (const b of client.stream("bySide", { side: "sell", minQty: 5n })) {
    void b.col("qty").get(0);
  }
  const o1 = await client.options("bySide", "side");
  const o2 = await client.options("bySide", "side", { search: "b" });
  const c1 = client.call("summary");
  void [p, d, t2, o1, o2, c1];
}

// @ts-expect-error unknown alias rejected statically
client.run("nope", {});
// @ts-expect-error internal __options__ alias excluded from top-level SealedQueries (#626)
client.run("bySide__options__side");
// @ts-expect-error missing required param side
client.run("bySide", { minQty: 1 });
// @ts-expect-error cannot omit required params object
client.run("bySide");
// @ts-expect-error wrong Enum member
client.stream("bySide", { side: "short" });
// @ts-expect-error unknown param key on zero-param query
client.run("summary", { extra: 1 });
// @ts-expect-error unknown column name on typed Table
client.run("bySide", { side: "buy" }).then((tb) => tb.col("missingCol"));
// @ts-expect-error options() rejected on query with no options
client.options("summary", "any");
void ok;
`,
      "utf8",
    );
    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          noUnusedLocals: true,
        },
        files: ["check.ts", "queries.d.ts"],
      }),
      "utf8",
    );
    const { execFileSync } = await import("node:child_process");
    for (const tscBin of [
      join(process.cwd(), "node_modules/typescript/bin/tsc"),
      join(process.cwd(), "node_modules/ts-floor/bin/tsc"),
    ]) {
      execFileSync(process.execPath, [tscBin, "-p", join(tmp, "tsconfig.json")], { stdio: "pipe" });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("L10 [fixture]: issue #535 SealedClient.stream() decodes multi-batch Arrow streams, falls back to RowBinary, enforces budgets, and aborts cleanly", async () => {
  const rows = tableRef("analytics", "ticks", { symbol: t.String, price: t.Float64 });
  const q = rows.filter((r) => r.symbol.eq(param("symbol"))).select("symbol", "price");
  const sealed = seal({ q }, { target: "endpoints" });

  // Build real Arrow IPC chunks split across pull reads (plus trailing EOS chunk so early break cancels unclosed stream).
  const arrowTbl = fromRows(
    [
      { symbol: "AAPL", price: 101.5 },
      { symbol: "AAPL", price: 102.5 },
    ],
    { columns: { symbol: t.String, price: t.Float64 } },
  );
  const fullArrow = arrowTbl.toArrow();
  const splitPoint = Math.floor(fullArrow.byteLength / 2);
  const eosSplit = Math.max(splitPoint + 1, fullArrow.byteLength - 8);

  let canceledOnEarlyBreak = false;
  let seenLogComment: string | null = null;
  const clientArrow = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    arrow: true,
    fetch: (async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      seenLogComment = hdrs.get("x-chdf-log-comment");
      const parts = [
        fullArrow.subarray(0, splitPoint),
        fullArrow.subarray(splitPoint, eosSplit),
        fullArrow.subarray(eosSplit),
      ];
      let idx = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (idx < parts.length) {
              controller.enqueue(parts[idx++]!);
            } else {
              controller.close();
            }
          },
          cancel() {
            canceledOnEarlyBreak = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream", "x-clickhouse-format": "ArrowStream" },
      });
    }) as typeof globalThis.fetch,
  });

  // L10: calling stream() before iterating does NOT execute network I/O or throw on lazy stream creation.
  const idleStream = clientArrow.stream("q", { symbol: "AAPL" }, { logComment: "ui-chart" });
  assert.equal(seenLogComment, null);

  const gotRows: { symbol: string; price: number }[] = [];
  const progressEvents: number[] = [];
  for await (const batch of clientArrow.stream("q", { symbol: "AAPL" }, {
    logComment: "chart-stream",
    onProgress: (p) => progressEvents.push(p.rowsReceived),
  })) {
    for (const r of batch.rows()) gotRows.push({ symbol: String(r.symbol), price: Number(r.price) });
  }
  void idleStream;
  assert.equal(seenLogComment, "chart-stream");
  assert.deepEqual(gotRows, [
    { symbol: "AAPL", price: 101.5 },
    { symbol: "AAPL", price: 102.5 },
  ]);
  assert.deepEqual(progressEvents, [2]);

  // Early break cancels underlying ReadableStream.
  for await (const batch of clientArrow.stream("q", { symbol: "AAPL" })) {
    assert.ok(batch.numRows > 0);
    break;
  }
  assert.equal(canceledOnEarlyBreak, true);

  // maxResultRows budget rejects oversized streams.
  const overRowsErr = await refusalAsync(async () => {
    for await (const _ of clientArrow.stream("q", { symbol: "AAPL" }, { budget: { maxResultRows: 1 } })) {
      // consume
    }
  });
  assert.equal(overRowsErr.code, "E-BUDGET");

  // Single-table RowBinary fallback when arrow: false (including zero-row empty stream yielding 0 tables).
  const rbClient = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    arrow: false,
    fetch: (async () =>
      new Response(new Uint8Array([0]), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
      })) as typeof globalThis.fetch,
  });
  const emptyTables: number[] = [];
  for await (const tb of rbClient.stream("q", { symbol: "AAPL" })) {
    emptyTables.push(tb.numRows);
  }
  assert.deepEqual(emptyTables, []);
});

test("L8, L11 [fixture]: issue #535 createSealedHandler() built-in CORS, preflight, origin allowlists, credentials guard, and x-chdf headers", async () => {
  const t0 = tableRef("shop", "items", { id: t.UInt32 });
  const q = t0.select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const specs = JSON.parse(sealed.serverArtifact) as { route: string; hash: string; alias: string }[];
  const route = specs[0]!.route;

  // Wildcard + credentials rejected synchronously with E-TYPE.
  assert.equal(
    refusal(() => createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", cors: { origin: "*", credentials: true } })).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() => createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", cors: { credentials: true } })).code,
    "E-TYPE",
  );

  // Disabled CORS returns 405 on OPTIONS.
  const noCorsHandler = createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid" });
  const opt405 = await noCorsHandler(new Request(`https://gw.invalid${route}`, { method: "OPTIONS" }));
  assert.equal(opt405.status, 405);

  // Origin allowlist + credentials + custom exposeHeaders applies across OPTIONS, 200, 400, 403, 404, 502.
  const corsHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    cors: {
      origin: ["https://allowed.example", "https://admin.example"],
      credentials: true,
      allowMethods: ["GET", "POST"],
      exposeHeaders: ["X-Request-Id"],
      maxAge: 600,
    },
    authorize: (req) => {
      if (req.headers.get("x-deny")) return new Response("nope", { status: 403 });
      return undefined;
    },
    fetch: (async (input) => {
      if (String(input).includes("fail=1")) return new Response("Code: 62. DB::Exception: bad", { status: 500 });
      return new Response(new Uint8Array([0]), {
        status: 200,
        headers: { "x-clickhouse-query-id": "up-1", "x-clickhouse-summary": '{"read_rows":"1"}' },
      });
    }) as typeof globalThis.fetch,
  });

  const preflight = await corsHandler(new Request(`https://gw.invalid${route}`, {
    method: "OPTIONS",
    headers: { origin: "https://allowed.example" },
  }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://allowed.example");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST");
  assert.equal(preflight.headers.get("access-control-max-age"), "600");
  assert.match(preflight.headers.get("vary") ?? "", /\bOrigin\b/);
  const exposed = preflight.headers.get("access-control-expose-headers") ?? "";
  for (const h of ["x-clickhouse-summary", "x-clickhouse-query-id", "x-clickhouse-exception-code", "x-clickhouse-format", "x-chdf-endpoint", "x-chdf-hash", "x-request-id"]) {
    assert.ok(exposed.includes(h), `expected ${h} in ${exposed}`);
  }

  // Disallowed origin omits allow-origin/credentials while preserving Vary: Origin.
  const deniedOriginPre = await corsHandler(new Request(`https://gw.invalid${route}`, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example" },
  }));
  assert.equal(deniedOriginPre.status, 204);
  assert.equal(deniedOriginPre.headers.get("access-control-allow-origin"), null);
  assert.equal(deniedOriginPre.headers.get("access-control-allow-credentials"), null);

  // Success response carries x-chdf-endpoint, x-chdf-hash, Vary (Accept, Authorization, Cookie, Origin), and CORS headers.
  const okRes = await corsHandler(new Request(`https://gw.invalid${route}`, {
    method: "GET",
    headers: { origin: "https://admin.example" },
  }));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-chdf-endpoint"), "q");
  assert.equal(okRes.headers.get("x-chdf-hash"), specs[0]!.hash);
  assert.equal(okRes.headers.get("access-control-allow-origin"), "https://admin.example");
  assert.equal(okRes.headers.get("access-control-allow-credentials"), "true");
  assert.match(okRes.headers.get("vary") ?? "", /\bOrigin\b/);
  assert.match(okRes.headers.get("vary") ?? "", /\bAccept\b/);

  // Short-circuit authorize() Response and 404 still include CORS headers!
  const authDenied = await corsHandler(new Request(`https://gw.invalid${route}`, {
    method: "GET",
    headers: { origin: "https://allowed.example", "x-deny": "1" },
  }));
  assert.equal(authDenied.status, 403);
  assert.equal(authDenied.headers.get("access-control-allow-origin"), "https://allowed.example");
  assert.equal(authDenied.headers.get("x-chdf-endpoint"), "q");

  const notFound = await corsHandler(new Request("https://gw.invalid/q/nonexistent", {
    method: "GET",
    headers: { origin: "https://allowed.example" },
  }));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("access-control-allow-origin"), "https://allowed.example");
});

test("issue #535 [fixture]: method GET/auto, cacheableGet buffering under readonly=1, and ExecOptions.logComment forwarding", async () => {
  const orders = tableRef("shop", "orders", { id: t.UInt32, note: t.String }).cached("2m");
  const q = orders.filter((r) => r.note.eq(param("note"))).select("id", "note");
  const sealed = seal({ q }, { target: "endpoints" });

  assert.equal(
    refusal(() => createSealedClient(sealed.manifest, { url: "https://gw.example", method: "GET", paramsInBody: true })).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() => createSealedClient(sealed.manifest, { url: "https://gw.example", method: "PUT" as never })).code,
    "E-TYPE",
  );

  // cacheableGet: true buffers response under readonlyProfile: true (no wait_end_of_query) and emits public max-age.
  const seenUpstream: { settings: Record<string, string>; clientMethod: string }[] = [];
  let injectMidStreamError = false;
  const cachedHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    readonlyProfile: true,
    cacheableGet: "buffer",
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      if (injectMidStreamError) {
        const msg = "Code: 164. DB::Exception: readonly failure\n";
        return new Response(
          `\r\n__exception__\r\ntag-1\r\n${msg}${msg.length} tag-1\r\n__exception__\r\n`,
          { status: 200, headers: { "x-clickhouse-exception-tag": "tag-1" } },
        );
      }
      const settings: Record<string, string> = {};
      u.searchParams.forEach((v, k) => {
        settings[k] = v;
      });
      if (init?.body instanceof FormData) {
        // capture form keys if needed
      }
      seenUpstream.push({ settings, clientMethod: "" });
      return new Response(new Uint8Array([0]), {
        status: 200,
        headers: { "x-clickhouse-summary": '{"result_rows":"0"}' },
      });
    }) as typeof globalThis.fetch,
  });

  // Note: handler must pass log_comment ONLY when !readonlyProfile: test default readonly=0 gateway captures clientComment safely!
  const capturedGatewayComments: Record<string, unknown>[] = [];
  const commentHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    cacheableGet: "buffer",
    fetch: (async (input) => {
      const u = new URL(String(input));
      const lc = u.searchParams.get("log_comment");
      if (lc) capturedGatewayComments.push(JSON.parse(lc) as Record<string, unknown>);
      if (injectMidStreamError) {
        const msg = "Code: 62. DB::Exception: late failure\n";
        return new Response(
          `{"data":[]}\r\n__exception__\r\ntag1-\r\n${msg}${msg.length} tag1-\r\n__exception__\r\n`,
          { status: 200, headers: { "x-clickhouse-exception-tag": "tag1-" } },
        );
      }
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  const sentHttpMethods: string[] = [];
  const autoClient = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    arrow: false,
    cache: false,
    method: "auto",
    fetch: (async (input, init) => {
      sentHttpMethods.push(init?.method ?? "GET");
      return commentHandler(new Request(input, init));
    }) as typeof globalThis.fetch,
  });

  await autoClient.run("q", { note: "short" }, { logComment: "dashboard-tile" });
  await autoClient.run("q", { note: "x".repeat(2000) });
  assert.deepEqual(sentHttpMethods, ["GET", "POST"], "auto picks GET for short URLs and POST when URL > 1800 bytes");
  assert.equal(capturedGatewayComments[0]?.["chdf"], "sealed");
  assert.equal(capturedGatewayComments[0]?.["endpoint"], "q");
  assert.equal(capturedGatewayComments[0]?.["clientComment"], "dashboard-tile");
  assert.equal(capturedGatewayComments[1]?.["clientComment"], undefined);

  // Direct GET verify Cache-Control: public, max-age=120 when clean, and HTTP 502 no-store on mid-stream exception!
  const ep = JSON.parse(sealed.serverArtifact)[0] as { route: string };
  const cleanGet = await cachedHandler(new Request(`https://gw.example${ep.route}?param_note=hi`, { method: "GET" }));
  assert.equal(cleanGet.status, 200);
  assert.equal(cleanGet.headers.get("cache-control"), "public, max-age=120");

  injectMidStreamError = true;
  const poisonedGet = await commentHandler(new Request(`https://gw.example${ep.route}?param_note=hi`, { method: "GET" }));
  assert.equal(poisonedGet.status, 502);
  assert.equal(poisonedGet.headers.get("cache-control"), "no-store");

  // Multiline logComment refused synchronously.
  await refusalAsync(() => autoClient.run("q", { note: "a" }, { logComment: "bad\nline" }));
});

test("L10, L11 [fixture]: issue #535 lazy WebCrypto Ed25519 verification across PEM/base64/hex/Uint8Array, EndpointSpec 0.5 migration & optionRefs, and multi-target seal()", async () => {
  const events = tableRef("db", "ev", { sym: t.String, qty: t.Int64 });
  const symOpts = events.distinctValues("sym").limit(10);
  const bySym = events.filter((r) => r.sym.eq(param("sym"))).select("sym", "qty");
  const rollup = events.groupBy("sym").agg((r) => ({ totalQty: r.qty.sum() }));

  // Multi-target seal() without parameterOptions: non-mv primary manifest stays endpoints, artifacts merged cleanly.
  const multi = seal(
    { rollup },
    { targets: ["endpoints", "views", "mv"], mvDatabase: "rollups", stripGovernance: true, signKey: "hmac-secret", signKeyId: "k1" },
  );
  assert.equal(multi.manifest.target, "endpoints");
  assert.ok(multi.outputs?.endpoints && multi.outputs?.views && multi.outputs?.mv);
  assert.equal(multi.outputs.views.manifest.target, "views");
  assert.equal(multi.outputs.mv.manifest.target, "direct");
  assert.ok(multi.artifacts?.["endpoints.json"]);
  assert.ok(multi.artifacts?.["views.sql"]);
  assert.ok(multi.artifacts?.["mv.sql"]);
  assert.ok(multi.artifacts?.["mv-reads.sql"]);
  assert.ok(multi.artifacts?.["mv-catalog.json"]);
  assert.ok(multi.signature);

  // Also test target array including handlers & parameterOptions on single-query unparameterized or mv last.
  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
  const spkiB64 = Buffer.from(spkiDer).toString("base64");
  const pemPub = `-----BEGIN PUBLIC KEY-----\n${spkiB64.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
  const hexPub = Buffer.from(rawPub).toString("hex");
  const b64UrlPub = Buffer.from(rawPub).toString("base64url");

  const epSeal = seal({ bySym }, { target: "endpoints", parameterOptions: { bySym: { sym: symOpts } } });
  const edManifestSig = await signManifestAsync(epSeal.manifest, { alg: "ed25519", privateKey: kp.privateKey, keyId: "ed1" });

  // verifyManifestSignatureAsync handles PEM, hex, base64url, raw Uint8Array, and CryptoKey.
  for (const pk of [kp.publicKey, pemPub, hexPub, b64UrlPub, rawPub, spkiDer]) {
    assert.equal(await verifyManifestSignatureAsync(epSeal.manifest, edManifestSig, { publicKey: pk, keyId: "ed1" }), true);
  }
  const kp2 = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const wrongRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp2.publicKey));
  assert.equal(await verifyManifestSignatureAsync(epSeal.manifest, edManifestSig, { publicKey: wrongRaw, keyId: "ed1" }), false);

  // Legacy "0.5" EndpointSpec array signed before runtime normalization migrates cleanly & rejects tampered or dangling optionRefs.
  const parsedSpecs = JSON.parse(epSeal.serverArtifact) as Record<string, unknown>[];
  const legacySpecs = parsedSpecs.map((s) => ({ ...s, schemaVersion: "0.5" as const }));
  const edEpSig = await signManifestAsync(legacySpecs as never, { alg: "ed25519", privateKey: kp.privateKey, keyId: "ed-ep" });

  let observedEndpointSpec: Record<string, unknown> | undefined;
  const handler = createSealedHandler(legacySpecs as never, {
    url: "https://ch.invalid",
    publicKey: pemPub,
    signature: edEpSig,
    keyId: "ed-ep",
    authorize: (_req, ep) => {
      observedEndpointSpec = ep as unknown as Record<string, unknown>;
      return undefined;
    },
    fetch: (async () => new Response(new Uint8Array([0]), { status: 200 })) as typeof globalThis.fetch,
  });

  // Constructor stays synchronous/L10-pure; runtime client with wrong publicKey throws E-MANIFEST on first run().
  const badClient = createSealedClient(epSeal.manifest, {
    url: "https://gw.example",
    publicKey: wrongRaw,
    signature: edManifestSig,
    keyId: "ed1",
    fetch: (async (input, init) => handler(new Request(input, init))) as typeof globalThis.fetch,
  });
  const clientErr = await refusalAsync(() => badClient.run("bySym", { sym: "AAPL" }));
  assert.equal(clientErr.code, "E-MANIFEST");

  const goodClient = createSealedClient(epSeal.manifest, {
    url: "https://gw.example",
    arrow: false,
    publicKey: hexPub,
    signature: edManifestSig,
    keyId: "ed1",
    fetch: (async (input, init) => handler(new Request(input, init))) as typeof globalThis.fetch,
  });
  await goodClient.run("bySym", { sym: "AAPL" });
  assert.equal(observedEndpointSpec?.["schemaVersion"], "1.0");
  assert.equal(observedEndpointSpec?.["migratedFrom"], "0.5");

  // Tampered endpoint spec triggers E-MANIFEST on first handler request (failing closed!).
  const tamperedHandler = createSealedHandler(
    legacySpecs.map((s, idx) => (idx === 0 ? { ...s, alias: "hijacked" } : s)) as never,
    { url: "https://ch.invalid", publicKey: pemPub, signature: edEpSig, keyId: "ed-ep" },
  );
  const badHandlerErr = await refusalAsync(() => tamperedHandler(new Request("https://gw.example/q/none")));
  assert.equal(badHandlerErr.code, "E-MANIFEST");

  // Missing optionRef endpoint hash is rejected by verifyEndpointSpecs (E-IR).
  const dangling = parsedSpecs.filter((s) => s["alias"] === "bySym");
  assert.equal(refusal(() => createSealedHandler(dangling as never, { url: "https://ch.invalid" })).code, "E-IR");
});

test("§12.2, L8, L9, L10 [fixture]: SealedClient.cache stats/invalidate/clear, ExecOptions.cache, detach subtraction, tenant/endpoint scoping, and buffered E-STREAM-TRUNCATED retry", async () => {
  const rbPayload = (val: number): Uint8Array => {
    const buf = new Uint8Array(1 + 1 + 1 + 1 + 5 + 4);
    const enc = new TextEncoder();
    const nBytes = enc.encode("n");
    const tBytes = enc.encode("Int32");
    let o = 0;
    buf[o++] = 1;
    buf[o++] = nBytes.length;
    buf.set(nBytes, o); o += nBytes.length;
    buf[o++] = tBytes.length;
    buf.set(tBytes, o); o += tBytes.length;
    new DataView(buf.buffer).setInt32(o, val, true);
    return buf;
  };
  const arrowTbl = await (async () => {
    const tblRef = tableRef("default", "nums", { n: t.Int32 });
    const c = seal({ q: tblRef.select("n") }, { target: "endpoints" });
    return c.manifest;
  })();
  const qProto = arrowTbl.queries[0]!;
  const manifest = {
    sealVersion: "1.0" as const,
    target: "endpoints" as const,
    queries: [
      { ...qProto, hash: "a".repeat(64), planHash: "1".repeat(64), alias: "qA", cacheTtlSeconds: 60, route: `/q/${"a".repeat(64)}` },
      { ...qProto, hash: "b".repeat(64), planHash: "2".repeat(64), alias: "qB", cacheTtlSeconds: 60, route: `/q/${"b".repeat(64)}` },
      { ...qProto, hash: "c".repeat(64), planHash: "3".repeat(64), alias: "qC", cacheTtlSeconds: 60, route: `/q/${"c".repeat(64)}` },
    ],
  };

  let seq = 0;
  let fetchCalls = 0;
  const fullArrow = encodeArrowStream(fromRows([{ n: 42 }], { columns: { n: t.Int32 } }));
  const truncatedArrow = fullArrow.subarray(0, fullArrow.length - 8);
  let mode: "rb" | "503" | "trunc-then-ok" | "trunc-stream" = "rb";
  let attemptInMode = 0;

  const mockFetch: typeof globalThis.fetch = async (input) => {
    fetchCalls++;
    attemptInMode++;
    const u = String(input);
    if (mode === "503") return new Response("busy", { status: 503 });
    if (mode === "trunc-then-ok") {
      const payload = attemptInMode === 1 ? truncatedArrow : fullArrow;
      return new Response(Buffer.from(payload), {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream" },
      });
    }
    if (mode === "trunc-stream") {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(truncatedArrow);
          ctrl.error(new Error("stream dropped mid-body"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream" },
      });
    }
    const base = u.includes("b".repeat(64)) ? 200 : u.includes("c".repeat(64)) ? 300 : 100;
    return new Response(Buffer.from(rbPayload(base + (++seq))), { status: 200 });
  };

  // 1. SealedClient.cache stats, ExecOptions.cache ("bypass", false, "refresh"), detach subtraction, invalidate({ alias, planHash }), clear().
  const client = createSealedClient(manifest, {
    url: "https://gw.example.invalid",
    auth: { token: () => "tok-a" },
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    fetch: mockFetch,
    arrow: false,
  });

  assert.deepEqual(client.cache.stats(), {
    hits: 0,
    misses: 0,
    entries: 0,
    bytes: 0,
    maxBytes: 16 * 1024 * 1024,
    persistentEnabled: false,
  });

  const a1 = await client.run("qA");
  const b1 = await client.run("qB");
  assert.equal(a1.meta.cache, "none");
  assert.equal(b1.meta.cache, "none");
  assert.equal(fetchCalls, 2);
  assert.equal(client.cache.stats().misses, 2);
  assert.equal(client.cache.stats().hits, 0);
  assert.equal(client.cache.stats().entries, 2);
  const bytesTwo = client.cache.stats().bytes;
  assert.ok(bytesTwo > 0);

  const aHit = await client.run("qA");
  assert.equal(aHit.meta.cache, "memory");
  assert.equal(aHit.col("n").get(0), a1.col("n").get(0));
  assert.equal(fetchCalls, 2);
  assert.equal(client.cache.stats().hits, 1);

  // bypass and false skip both read AND write (never insert qC into cache).
  const cBypass = await client.run("qC", undefined, { cache: "bypass" });
  const cFalse = await client.run("qC", undefined, { cache: false });
  assert.equal(cBypass.meta.cache, "none");
  assert.equal(cFalse.meta.cache, "none");
  assert.equal(fetchCalls, 4);
  assert.equal(client.cache.stats().entries, 2);

  // refresh skips read, executes fresh query, and updates cached entry.
  const aRefreshed = await client.run("qA", undefined, { cache: "refresh" });
  assert.equal(aRefreshed.meta.cache, "none");
  assert.notEqual(aRefreshed.col("n").get(0), a1.col("n").get(0));
  assert.equal(fetchCalls, 5);
  const aHitNew = await client.run("qA");
  assert.equal(aHitNew.meta.cache, "memory");
  assert.equal(aHitNew.col("n").get(0), aRefreshed.col("n").get(0));

  // Detaching cached table immediately subtracts bytes and evicts entry without breaking peer handles (M-06).
  const preDetachBytes = client.cache.stats().bytes;
  const refreshedVal = aRefreshed.col("n").get(0);
  const hitBufs = aHitNew.detach();
  structuredClone(hitBufs, { transfer: [...hitBufs] });
  assert.ok(client.cache.stats().bytes < preDetachBytes);
  assert.equal(client.cache.stats().entries, 1);
  assert.equal(aRefreshed.col("n").get(0), refreshedVal, "detaching a cache hit must not detach peer handle");

  // Selective invalidate by alias and by planHash; detaching stale aRefreshed must not evict newly cached qA.
  await client.run("qA");
  assert.equal(client.cache.stats().entries, 2);
  aRefreshed.detach();
  assert.equal(client.cache.stats().entries, 2, "detaching stale handle must not evict refreshed cache entry");
  assert.equal(client.cache.invalidate({ alias: "qA" }), 1);
  assert.equal(client.cache.stats().entries, 1);
  assert.equal((await client.run("qB")).meta.cache, "memory");
  assert.equal(client.cache.invalidate({ planHash: "2".repeat(64) }), 1);
  assert.equal(client.cache.stats().entries, 0);

  // Tenant / header isolation via per-call headers + per-client url/auth/identity scoping.
  await client.run("qA", undefined, { headers: { "x-tenant": "alpha" } });
  await client.run("qA", undefined, { headers: { "x-tenant": "beta" } });
  assert.equal(client.cache.stats().entries, 2);
  client.cache.clear();
  assert.equal(client.cache.stats().entries, 0);
  assert.equal(client.cache.stats().bytes, 0);

  // Different url / auth / identity clients isolate completely.
  const clientTenantB = createSealedClient(manifest, {
    url: "https://gw-b.example.invalid",
    auth: { token: () => "tok-b" },
    cache: { identity: "tenant-b" },
    fetch: mockFetch,
    arrow: false,
  });
  await client.run("qA");
  assert.equal((await clientTenantB.run("qA")).meta.cache, "none");

  // 2. ExecOptions.retry: false disables retry; buffered Arrow run() retries mid-body E-STREAM-TRUNCATED; stream() never retries mid-body!
  mode = "503";
  fetchCalls = 0;
  await assert.rejects(
    () => client.run("qC", undefined, { cache: "bypass", retry: false }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER",
  );
  assert.equal(fetchCalls, 1, "ExecOptions.retry: false must prevent retries on SealedClient.run()");

  const arrowClient = createSealedClient(manifest, {
    url: "https://gw-arrow.example.invalid",
    retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    fetch: mockFetch,
    cache: false,
  });
  mode = "trunc-then-ok";
  attemptInMode = 0;
  const retryEvents: [string, number][] = [];
  const retriedTbl = await arrowClient.run("qA", undefined, {
    retry: {
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 2,
      retryOn: (err, attempt) => {
        retryEvents.push([err.code, attempt]);
        return err.code === "E-STREAM-TRUNCATED";
      },
    },
  });
  assert.equal(retriedTbl.col("n").get(0), 42);
  assert.equal(attemptInMode, 2);
  assert.deepEqual(retryEvents, [["E-STREAM-TRUNCATED", 1]]);

  mode = "trunc-stream";
  attemptInMode = 0;
  await assert.rejects(
    async () => {
      for await (const _b of arrowClient.stream("qA", undefined, { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 } })) {
        /* consume */
      }
    },
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.equal(attemptInMode, 1, "SealedClient.stream() must not retry after mid-body chunk error");
});

test("L10 [fixture]: (decision 0185, #579) SealedClient.one/maybeOne/scalar, SealOutput.endpoints, and unified FixedDurationInput timeouts", async () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    side: t.Enum("buy", "sell"),
    qty: t.Float64,
  });
  const byId = orders.filter((r) => r.id.eq(param("id"))).select("id", "qty").cached("1m");
  const totalCount = orders.agg(() => ({ total: count() })).cached("1m");

  // 1. SealOutput.endpoints exposed on single-target and multi-target endpoints builds, omitted otherwise
  const singleEp = seal({ byId, totalCount }, { target: "endpoints" });
  assert.ok(Array.isArray(singleEp.endpoints));
  assert.ok(Object.isFrozen(singleEp.endpoints));
  assert.deepEqual(singleEp.endpoints, JSON.parse(singleEp.serverArtifact));
  assert.equal(singleEp.endpoints.length, 2);

  const multiEp = seal({ byId, totalCount }, { targets: ["handlers", "endpoints"] });
  assert.ok(Array.isArray(multiEp.endpoints));
  assert.deepEqual(multiEp.endpoints, multiEp.outputs?.endpoints?.endpoints);
  assert.deepEqual(multiEp.endpoints, JSON.parse(multiEp.outputs!.endpoints!.serverArtifact));

  const handlersOnly = seal({ byId }, { target: "handlers" });
  assert.equal(handlersOnly.endpoints, undefined);

  // sealed.endpoints directly accepted by createSealedHandler() and signManifest() without JSON.parse
  const endpoints = singleEp.endpoints!;
  const epSig = signManifest(endpoints, { key: "ep-secret" });
  const handler = createSealedHandler(endpoints, {
    url: "https://ch.invalid",
    timeout: "5s",
    headerTimeout: "2s",
    idleTimeout: "3s",
    signature: epSig,
    verifyKey: "ep-secret",
    fetch: (async () =>
      new Response(
        fromRows([{ id: 7, qty: 12.5 }], { columns: { id: t.UInt32, qty: t.Float64 } }).toArrow() as BodyInit,
        { status: 200, headers: { "x-clickhouse-format": "ArrowStream" } },
      )) as typeof globalThis.fetch,
  });
  const byIdRoute = endpoints.find((e) => e.alias === "byId")!.route;
  const gwRes = await handler(new Request(`https://gw.example${byIdRoute}?id=7`, { method: "GET" }));
  assert.equal(gwRes.status, 200);

  // 2. Unified FixedDurationInput timeouts and conflict refusals across client, transport, and handler
  const epTransport = createEndpointTransport({
    manifest: singleEp.manifest,
    url: "https://gw.example",
    timeout: "10s",
    headerTimeout: "3s",
    idleTimeout: "5s",
  });
  assert.equal(typeof epTransport.execute, "function");

  assert.equal(
    refusal(() =>
      createEndpointTransport({
        manifest: singleEp.manifest,
        url: "https://gw.example",
        idleTimeout: "5s",
        idleTimeoutMs: 5000,
      }),
    ).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() =>
      createSealedClient(singleEp.manifest, {
        url: "https://gw.example",
        idleTimeout: "5s",
        idleTimeoutMs: 5000,
      }),
    ).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() =>
      createSealedHandler(endpoints, {
        url: "https://ch.invalid",
        timeout: "5s",
        timeoutMs: 5000,
      }),
    ).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() =>
      createSealedHandler(endpoints, {
        url: "https://ch.invalid",
        headerTimeout: "2s",
        headerTimeoutMs: 2000,
      }),
    ).code,
    "E-TYPE",
  );
  assert.equal(
    refusal(() =>
      createSealedHandler(endpoints, {
        url: "https://ch.invalid",
        idleTimeout: "2s",
        idleTimeoutMs: 2000,
      }),
    ).code,
    "E-TYPE",
  );
  // Invalid duration string fails synchronously with E-TYPE
  assert.equal(
    refusal(() =>
      createSealedHandler(endpoints, {
        url: "https://ch.invalid",
        timeout: "not-a-duration" as never,
      }),
    ).code,
    "E-TYPE",
  );
  // Deprecated *Ms aliases still work cleanly for backward compatibility
  const legacyHandler = createSealedHandler(endpoints, {
    url: "https://ch.invalid",
    timeoutMs: 5000,
    headerTimeoutMs: 2000,
    idleTimeoutMs: 3000,
  });
  assert.equal(typeof legacyHandler, "function");

  // 3. SealedClient.one(), .maybeOne(), and .scalar() semantics + caching + early manifest validation
  const encodeRows = (rows: readonly Record<string, unknown>[], cols: Record<string, unknown>): Uint8Array =>
    fromRows(rows, { columns: cols as never }).toArrow();

  let rowMode: "zero" | "one" | "two" = "one";
  let fetchCount = 0;
  const client = createSealedClient(singleEp.manifest, {
    url: "https://gw.example",
    timeout: "10s",
    headerTimeout: "3s",
    idleTimeout: "5s",
    cache: { maxBytes: 1024 * 1024 },
    fetch: (async (input) => {
      fetchCount++;
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isTotal = urlStr.includes(endpoints.find((e) => e.alias === "totalCount")!.route);
      const bytes = isTotal
        ? rowMode === "zero"
          ? encodeRows([], { total: t.UInt64 })
          : rowMode === "one"
            ? encodeRows([{ total: 42n }], { total: t.UInt64 })
            : encodeRows([{ total: 42n }, { total: 43n }], { total: t.UInt64 })
        : rowMode === "zero"
          ? encodeRows([], { id: t.UInt32, qty: t.Float64 })
          : rowMode === "one"
            ? encodeRows([{ id: 7, qty: 12.5 }], { id: t.UInt32, qty: t.Float64 })
            : encodeRows(
                [
                  { id: 7, qty: 12.5 },
                  { id: 8, qty: 9.0 },
                ],
                { id: t.UInt32, qty: t.Float64 },
              );
      return new Response(bytes as BodyInit, {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream", "x-clickhouse-format": "ArrowStream" },
      });
    }) as typeof globalThis.fetch,
  });

  // Single-row happy path + cache reuse across .one(), .maybeOne(), and .scalar()
  rowMode = "one";
  const r1 = await client.one("byId", { id: 7 });
  assert.deepEqual({ ...r1 }, { id: 7, qty: 12.5 });
  assert.equal(fetchCount, 1);

  const r1Maybe = await client.maybeOne("byId", { id: 7 });
  assert.deepEqual(r1Maybe ? { ...r1Maybe } : undefined, { id: 7, qty: 12.5 });
  assert.equal(fetchCount, 1, "maybeOne() must reuse cached result from one()");

  const qtyVal = await client.scalar("byId", { id: 7 }, { column: "qty" });
  assert.equal(qtyVal, 12.5);
  assert.equal(fetchCount, 1, "scalar() must reuse cached result");

  const totVal = await client.scalar("totalCount");
  assert.equal(totVal, 42n);
  assert.equal(fetchCount, 2);

  // Manifest-level column errors reject BEFORE making a network call
  const callsBeforeErr = fetchCount;
  assert.equal((await refusalAsync(() => client.scalar("byId", { id: 99 }))).code, "E-TYPE");
  assert.equal((await refusalAsync(() => client.scalar("byId", { id: 99 }, { column: "missing" }))).code, "E-NAME");
  assert.equal(fetchCount, callsBeforeErr, "invalid scalar column must fail before fetching");

  // 0 rows: one() -> E-LAW, maybeOne() -> undefined, scalar() -> null, scalar(strict) -> E-LAW
  rowMode = "zero";
  client.cache.clear();
  assert.equal((await refusalAsync(() => client.one("byId", { id: 7 }))).code, "E-LAW");
  assert.equal(await client.maybeOne("byId", { id: 7 }), undefined);
  assert.equal(await client.scalar("totalCount"), null);
  assert.equal((await refusalAsync(() => client.scalar("totalCount", undefined, { strict: true }))).code, "E-LAW");

  // 2 rows: one() -> E-LAW, maybeOne() -> E-LAW, scalar() -> first row, scalar(strict) -> E-LAW
  rowMode = "two";
  client.cache.clear();
  assert.equal((await refusalAsync(() => client.one("byId", { id: 7 }))).code, "E-LAW");
  assert.equal((await refusalAsync(() => client.maybeOne("byId", { id: 7 }))).code, "E-LAW");
  assert.equal(await client.scalar("totalCount"), 42n);
  assert.equal((await refusalAsync(() => client.scalar("totalCount", undefined, { strict: true }))).code, "E-LAW");
});

test("L10 [fixture]: (decision 0185, #579) sealedTypesOf() + SealedClient.one/maybeOne/scalar compile under exactOptionalPropertyTypes on TS 5.0 and TS 7.0", async () => {
  const orders = tableRef("shop", "orders", {
    side: t.Enum("buy", "sell"),
    qty: t.Float64,
    price: t.Float64,
  });
  const bySide = orders
    .filter((r) => [r.side.eq(param("side")), r.qty.ge(param.optional("minQty"))])
    .select("side", "qty", "price");
  const totalCount = orders.agg(() => ({ total: count() }));
  const sealed = seal({ bySide, totalCount }, { target: "endpoints" });
  const dts = sealedTypesOf(sealed.manifest, "MySealed", join(process.cwd(), "spec/contracts.ts"));

  const tmp = mkdtempSync(join(tmpdir(), "chdf-sealed-exactopt-"));
  try {
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    writeFileSync(join(tmp, "queries.d.ts"), dts, "utf8");
    writeFileSync(
      join(tmp, "check.ts"),
      `import type { createSealedClient } from ${JSON.stringify(join(process.cwd(), "spec/contracts.ts"))};
import type { MySealed } from "./queries.d.ts";

declare const makeClient: typeof createSealedClient;
const client = makeClient<MySealed>(
  null as never,
  { url: "/api/chdf", timeout: "10s", headerTimeout: "3s", idleTimeout: "5s" },
);

// Passing explicitly-typed T | undefined optional param works under exactOptionalPropertyTypes: true
const maybeMinQty: number | undefined = undefined;
const pRun = client.run("bySide", { side: "buy", minQty: maybeMinQty });
const pOne = client.one("bySide", { side: "buy", minQty: maybeMinQty });
const pMaybe = client.maybeOne("bySide", { side: "sell" });
const pScalarCol = client.scalar("bySide", { side: "buy" }, { column: "qty" });
const pScalarColStrict = client.scalar("bySide", { side: "buy" }, { column: "price", strict: true });
const pScalarSingle = client.scalar("totalCount");
const pScalarSingleStrict = client.scalar("totalCount", undefined, { strict: true });

async function checkTypes() {
  const row: { readonly side: "buy" | "sell"; readonly qty: number; readonly price: number } = await pOne;
  const maybeRow: { readonly side: "buy" | "sell"; readonly qty: number; readonly price: number } | undefined = await pMaybe;
  const qty: number | null = await pScalarCol;
  const priceStrict: number | null = await pScalarColStrict;
  const total: bigint | null = await pScalarSingle;
  const totalStrict: bigint | null = await pScalarSingleStrict;
  return [row, maybeRow, qty, priceStrict, total, totalStrict, pRun];
}

// @ts-expect-error unknown column name rejected statically in scalar()
client.scalar("bySide", { side: "buy" }, { column: "nope" });
// @ts-expect-error missing required param rejected statically in one()
client.one("bySide", { minQty: 5 });
// @ts-expect-error unknown param rejected statically in maybeOne()
client.maybeOne("totalCount", { extra: 1 });

void checkTypes;
`,
      "utf8",
    );
    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          strict: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          noUnusedLocals: true,
        },
        files: ["check.ts", "queries.d.ts"],
      }),
      "utf8",
    );
    const { execFileSync } = await import("node:child_process");
    for (const tscBin of [
      join(process.cwd(), "node_modules/typescript/bin/tsc"),
      join(process.cwd(), "node_modules/ts-floor/bin/tsc"),
    ]) {
      execFileSync(process.execPath, [tscBin, "-p", join(tmp, "tsconfig.json")], { stdio: "pipe" });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("L8, L10 [fixture]: SealedClient[Symbol.asyncDispose](), inline execOptions.params, static token & concise user/password auth, and compiler-free Table.toLocal() E-CAPABILITY isolation (#575, decision 0186)", async () => {
  const { spawnSync } = await import("node:child_process");
  const tbl = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String });
  const q = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id").cached("60s");
  const sealed = seal({ q }, { target: "endpoints" });

  // Encode 1-row RowBinaryWithNamesAndTypes (id: UInt32 = 99)
  const enc = new TextEncoder();
  const strBytes = (s: string) => {
    const b = enc.encode(s);
    return [b.length, ...b];
  };
  const rb = new Uint8Array([1, ...strBytes("id"), ...strBytes("UInt32"), 99, 0, 0, 0]);

  let closed = false;
  let execCount = 0;
  const mockTransport = {
    kind: "endpoint" as const,
    probe: async () => { throw new Error("unused"); },
    execute: async (req: { readonly query: unknown }) => {
      execCount++;
      const call = req.query as { readonly params: readonly { readonly name: string; readonly value: unknown }[] };
      assert.equal(call.params.find((p) => p.name === "tenant")?.value, "acme");
      async function* batches() { yield rb; }
      return Object.freeze({ codec: "row_binary" as const, batches: batches() });
    },
    close: async () => { closed = true; },
  };

  const client = createSealedClient(sealed.manifest, { transport: mockTransport });
  // Inline execOptions.params works on run() and stream()
  const r1 = await client.run("q", undefined, { params: { tenant: "acme" } });
  assert.equal(r1.one().id, 99);
  assert.equal(client.cache.stats().entries, 1);

  const streamedIds: number[] = [];
  for await (const b of client.stream("q", undefined, { params: { tenant: "acme" } })) {
    streamedIds.push(b.first()!.id as number);
  }
  assert.deepEqual(streamedIds, [99]);
  assert.equal(execCount, 2);

  // Symbol.asyncDispose clears cache AND closes transport
  await client[Symbol.asyncDispose]();
  assert.equal(closed, true);
  assert.equal(client.cache.stats().entries, 0);

  // Static token & concise { user, password } auth work on createSealedClient
  let authHeader: string | undefined;
  let unauthAttempts = 0;
  const tokClient = createSealedClient(sealed.manifest, {
    url: "https://sealed-tok.example.invalid",
    auth: { token: "sealed-static-jwt" },
    retry: false,
    fetch: (async (_input: unknown, init?: RequestInit) => {
      authHeader = (init?.headers as Record<string, string>)["authorization"];
      unauthAttempts++;
      return new Response("unauthorized", { status: 401 });
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(() => tokClient.run("q", { tenant: "acme" }), (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER");
  assert.equal(authHeader, "Bearer sealed-static-jwt");
  assert.equal(unauthAttempts, 1, "static bearer token must not retry 401 on SealedClient");

  let basicHeader: string | undefined;
  const basicClient = createSealedClient(sealed.manifest, {
    url: "https://sealed-basic.example.invalid",
    auth: { user: "u1", password: "p1" },
    retry: false,
    fetch: (async (_input: unknown, init?: RequestInit) => {
      basicHeader = (init?.headers as Record<string, string>)["authorization"];
      return new Response(rb, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const basicRes = await basicClient.run("q", { tenant: "acme" });
  assert.equal(basicRes.one().id, 99);
  assert.equal(basicHeader, `Basic ${Buffer.from("u1:p1", "utf8").toString("base64")}`);

  // Isolated subprocess loading ONLY src/sealed.ts: Table.toLocal() must throw E-CAPABILITY (local.ts never pulled into sealed!)
  const probeScript = `
    import { createSealedClient } from "./src/sealed.ts";
    const manifest = ${JSON.stringify(sealed.manifest)};
    const rb = new Uint8Array(${JSON.stringify([...rb])});
    const client = createSealedClient(manifest, {
      url: "https://iso.example.invalid",
      fetch: async () => new Response(rb, { status: 200 }),
      retry: false,
    });
    const tbl = await client.run("q", { tenant: "acme" });
    const row = tbl.one();
    let errCode = "none";
    try { tbl.toLocal(); } catch (e) { errCode = e?.code ?? "unknown"; }
    console.log(JSON.stringify({ id: row.id, isEmpty: tbl.isEmpty, errCode }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const parsed = JSON.parse(child.stdout.trim()) as { id: number; isEmpty: boolean; errCode: string };
  assert.deepEqual(parsed, { id: 99, isEmpty: false, errCode: "E-CAPABILITY" });
});

test("L6 [fixture]: (decision 0195, #595) sealed client reports complete 'unknown' by default, honors assumeThrowOverflow, and emits/verifies sealVersion 1.1 approximate columns", async () => {
  const tbl = tableRef("shop", "ticks", { id: t.UInt64, v: t.Float64, sym: t.String });
  const exactQ = tbl.select("id", "v");
  const approxQ = tbl.agg((r) => ({
    med_v: r.v.median({ approx: true }),
    uniq_sym: r.sym.nunique({ approx: true }),
    exact_n: count(),
  }));

  // Exact-only manifest stays at sealVersion "1.0" with no `approximate` key.
  const exactSealed = seal({ exactQ }, { target: "direct" });
  assert.equal(exactSealed.manifest.sealVersion, "1.0");
  assert.equal("approximate" in exactSealed.manifest.queries[0]!, false);

  // Recommended settings profiles include result_overflow_mode = 'throw' and timeout_overflow_mode = 'throw'.
  const viewsSealed = seal({ exactQ }, { target: "views" });
  assert.match(viewsSealed.serverArtifact, /result_overflow_mode = 'throw'/);
  assert.match(viewsSealed.serverArtifact, /timeout_overflow_mode = 'throw'/);
  assert.match(exactSealed.serverArtifact, /result_overflow_mode = 'throw'/);
  assert.match(exactSealed.serverArtifact, /timeout_overflow_mode = 'throw'/);

  // Mixed exact + approximate manifest bumps to sealVersion "1.1" and sets approximate only on the approx entry.
  const secret = "test-v11-hmac-secret";
  const mixedSealed = seal(
    { exactQ, approxQ },
    { target: "direct", signKey: secret, signKeyId: "k-11" },
  );
  assert.equal(mixedSealed.manifest.sealVersion, "1.1");
  assert.ok(mixedSealed.signature);
  const byAlias = new Map(mixedSealed.manifest.queries.map((q) => [q.alias, q]));
  const exactEntry = byAlias.get("exactQ")!;
  const approxEntry = byAlias.get("approxQ")!;
  assert.equal("approximate" in exactEntry, false);
  assert.deepEqual(approxEntry.approximate, ["med_v", "uniq_sym"]);
  assert.ok(Object.isFrozen(approxEntry.approximate));

  // Round-trip verifyManifest preserves sealVersion "1.1" and approximate.
  const roundTripped = verifyManifest(mixedSealed.manifest, {
    signature: mixedSealed.signature,
    verifyKey: secret,
    keyId: "k-11",
  });
  assert.equal(roundTripped.sealVersion, "1.1");
  assert.deepEqual(roundTripped.queries.find((q) => q.alias === "approxQ")?.approximate, ["med_v", "uniq_sym"]);

  // Tampering approximate or downgrading sealVersion fails HMAC verification with E-MANIFEST.
  const tamperedApprox = JSON.parse(JSON.stringify(mixedSealed.manifest));
  tamperedApprox.queries.find((q: { alias: string }) => q.alias === "approxQ").approximate = ["med_v"];
  assert.equal(
    refusal(() => verifyManifest(tamperedApprox, { signature: mixedSealed.signature, verifyKey: secret, keyId: "k-11" })).code,
    "E-MANIFEST",
  );
  const downgraded = JSON.parse(JSON.stringify(mixedSealed.manifest));
  downgraded.sealVersion = "1.0";
  assert.equal(
    refusal(() => verifyManifest(downgraded, { signature: mixedSealed.signature, verifyKey: secret, keyId: "k-11" })).code,
    "E-MANIFEST",
  );

  // Ed25519 signing and tamper detection for sealVersion "1.1".
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const edSig = await signManifestAsync(mixedSealed.manifest, { alg: "ed25519", privateKey: kp.privateKey, keyId: "ed-11" });
  assert.equal(await verifyManifestSignatureAsync(mixedSealed.manifest, edSig, { publicKey: kp.publicKey, keyId: "ed-11" }), true);
  assert.equal(await verifyManifestSignatureAsync(tamperedApprox, edSig, { publicKey: kp.publicKey, keyId: "ed-11" }), false);

  // migratedFrom is rejected on sealVersion "1.1".
  assert.equal(
    refusal(() => verifyManifest({ sealVersion: "1.1", migratedFrom: "0.5", target: "endpoints", queries: [] })).code,
    "E-MANIFEST",
  );

  // `approximate` is rejected with E-IR on "1.0" and "0.5" manifests.
  const epExact = seal({ exactQ }, { target: "endpoints" });
  const rawV10WithApprox = JSON.parse(JSON.stringify(epExact.manifest));
  rawV10WithApprox.queries[0].approximate = ["id"];
  assert.equal(refusal(() => verifyManifest(rawV10WithApprox)).code, "E-IR");
  const rawV05WithApprox = { ...rawV10WithApprox, sealVersion: "0.5" };
  assert.equal(refusal(() => verifyManifest(rawV05WithApprox)).code, "E-IR");

  // Invalid `approximate` shapes on "1.1" fail with E-IR.
  const epApprox = seal({ approxQ }, { target: "endpoints" });
  for (const bad of ["med_v", [""], ["med_v", "med_v"], ["no_such_col"], [123]]) {
    const raw = JSON.parse(JSON.stringify(epApprox.manifest));
    raw.queries[0].approximate = bad;
    assert.equal(refusal(() => verifyManifest(raw)).code, "E-IR", `bad approximate ${JSON.stringify(bad)}`);
  }
  // Empty array on "1.1" is valid and round-trips frozen.
  const rawEmptyApprox = JSON.parse(JSON.stringify(epApprox.manifest));
  rawEmptyApprox.queries[0].approximate = [];
  const verifiedEmpty = verifyManifest(rawEmptyApprox);
  assert.equal(verifiedEmpty.sealVersion, "1.1");
  assert.deepEqual(verifiedEmpty.queries[0]!.approximate, []);
  assert.ok(Object.isFrozen(verifiedEmpty.queries[0]!.approximate));

  // Invalid assumeThrowOverflow type fails with E-TYPE.
  for (const bad of ["true", 1, null, {}]) {
    assert.equal(
      refusal(() => createSealedClient(mixedSealed.manifest, { url: "https://ch.invalid", assumeThrowOverflow: bad as never })).code,
      "E-TYPE",
    );
  }

  // Build Arrow payloads matching exactQ and approxQ for offline run() and stream() checks.
  const approxArrow = new Uint8Array(encodeArrowStream(fromRows([{ med_v: 2.5, uniq_sym: 3n, exact_n: 5n }])));
  const exactArrow = new Uint8Array(encodeArrowStream(fromRows([{ id: 1n, v: 2.5 }])));

  const mkClient = (extra: Record<string, unknown> = {}) =>
    createSealedClient(mixedSealed.manifest, {
      url: "https://sealed-l6.example.invalid",
      retry: false,
      fetch: (async (_input: unknown, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const isApprox = body.includes("approxQ") || body.includes("med_v");
        return new Response(isApprox ? approxArrow : exactArrow, {
          status: 200,
          headers: { "content-type": "application/vnd.apache.arrow.stream" },
        });
      }) as typeof globalThis.fetch,
      ...extra,
    });

  // Default: complete is "unknown", incomplete is { reason: "unverified" }, approximate propagates.
  const defaultClient = mkClient();
  const rExact = await defaultClient.run("exactQ");
  assert.equal(rExact.meta.complete, "unknown");
  assert.deepEqual(rExact.meta.incomplete, { reason: "unverified" });
  assert.deepEqual(rExact.meta.approximate, []);

  const rApprox = await defaultClient.run("approxQ");
  assert.equal(rApprox.meta.complete, "unknown");
  assert.deepEqual(rApprox.meta.incomplete, { reason: "unverified" });
  assert.deepEqual(rApprox.meta.approximate, ["med_v", "uniq_sym"]);

  const streamExact = [];
  for await (const batch of defaultClient.stream("exactQ")) streamExact.push(batch);
  assert.equal(streamExact.length, 1);
  assert.equal(streamExact[0]!.meta.complete, "unknown");
  assert.deepEqual(streamExact[0]!.meta.incomplete, { reason: "unverified" });
  assert.deepEqual(streamExact[0]!.meta.approximate, []);

  const streamApprox = [];
  for await (const batch of defaultClient.stream("approxQ")) streamApprox.push(batch);
  assert.equal(streamApprox.length, 1);
  assert.equal(streamApprox[0]!.meta.complete, "unknown");
  assert.deepEqual(streamApprox[0]!.meta.incomplete, { reason: "unverified" });
  assert.deepEqual(streamApprox[0]!.meta.approximate, ["med_v", "uniq_sym"]);

  // Opt-in assumeThrowOverflow: true reports complete: true and omits incomplete, still propagating approximate.
  const throwClient = mkClient({ assumeThrowOverflow: true });
  const rThrowApprox = await throwClient.run("approxQ");
  assert.equal(rThrowApprox.meta.complete, true);
  assert.equal(rThrowApprox.meta.incomplete, undefined);
  assert.deepEqual(rThrowApprox.meta.approximate, ["med_v", "uniq_sym"]);

  const sThrowApprox = [];
  for await (const batch of throwClient.stream("approxQ")) sThrowApprox.push(batch);
  assert.equal(sThrowApprox[0]!.meta.complete, true);
  assert.equal(sThrowApprox[0]!.meta.incomplete, undefined);
  assert.deepEqual(sThrowApprox[0]!.meta.approximate, ["med_v", "uniq_sym"]);
});

test("L6 [fixture]: (decision 0195, #595) live ClickHouse sealed client does not report complete: true under result_overflow_mode = 'break' and propagates approximate", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/?query=SELECT+1`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const tag = `${process.pid}_${Date.now()}`;
  const testDb = `chdf_l6_595_${tag}`;
  const testUser = `chdf_l6_locked_${tag}`;
  const execHttp = async (statement: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: statement });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  };

  try {
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`);
    await execHttp(`DROP USER IF EXISTS ${testUser}`);
    await execHttp(`CREATE DATABASE ${testDb}`);
    await execHttp(`CREATE TABLE ${testDb}.ticks (id UInt64, v Float64) ENGINE = MergeTree ORDER BY id`);
    await execHttp(`INSERT INTO ${testDb}.ticks SELECT number, number * 0.5 FROM numbers(200000)`);
    await execHttp(`CREATE USER ${testUser} IDENTIFIED WITH no_password SETTINGS max_result_rows = 1000 CONST, result_overflow_mode = 'break' CONST, readonly = 1 CONST`);
    await execHttp(`GRANT SELECT ON ${testDb}.* TO ${testUser}`);

    const ticks = tableRef(testDb, "ticks", { id: t.UInt64, v: t.Float64 });
    const sealed = seal(
      {
        all: ticks.select("id"),
        approx: ticks.agg((r) => ({ med_v: r.v.median({ approx: true }), uniq_id: r.id.nunique({ approx: true }) })),
      },
      { target: "direct" },
    );
    assert.equal(sealed.manifest.sealVersion, "1.1");

    const client = createSealedClient(sealed.manifest, {
      url: liveUrl,
      auth: { basic: { user: testUser, password: "" } },
      retry: false,
    });

    const runRes = await client.run("all");
    assert.ok(runRes.numRows < 200000, `expected truncated result, got ${runRes.numRows}`);
    assert.notEqual(runRes.meta.complete, true);
    assert.equal(runRes.meta.complete, "unknown");
    assert.deepEqual(runRes.meta.incomplete, { reason: "unverified" });
    assert.deepEqual(runRes.meta.approximate, []);

    const streamBatches = [];
    for await (const batch of client.stream("all")) streamBatches.push(batch);
    assert.ok(streamBatches.length > 0);
    for (const b of streamBatches) {
      assert.notEqual(b.meta.complete, true);
      assert.equal(b.meta.complete, "unknown");
      assert.deepEqual(b.meta.incomplete, { reason: "unverified" });
    }

    const approxRes = await client.run("approx");
    assert.equal(approxRes.meta.complete, "unknown");
    assert.deepEqual(approxRes.meta.incomplete, { reason: "unverified" });
    assert.deepEqual(approxRes.meta.approximate, ["med_v", "uniq_id"]);
  } finally {
    await execHttp(`DROP USER IF EXISTS ${testUser}`).catch(() => undefined);
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`).catch(() => undefined);
  }
});

test("L8, L10, L11 [fixture]: seal() endpointsSignature, createSealedHandler format/query_id param collisions & 0-param JSON format, cacheableGet maxResponseBytes cap, and nowName collision loop (#616)", async () => {
  // ---- 1. seal() emits endpointsSignature verified by createSealedHandler ----
  const docs = tableRef("app", "docs", {
    id: t.UInt32,
    format: t.String,
    query_id: t.String,
    database: t.String,
    user: t.String,
    password: t.String,
    default_format: t.String,
    _format: t.String,
    ts: t.DateTime64(3, "UTC"),
  }).cached("2m");

  const qSimple = docs.select("id");
  const signedSingle = seal({ qSimple }, { target: "endpoints", signKey: "sec-616", signKeyId: "k-616" });
  assert.ok(signedSingle.signature);
  assert.ok(signedSingle.endpointsSignature);
  assert.ok(signedSingle.endpoints);
  assert.equal(signedSingle.endpointsSignature.alg, "hmac-sha256");
  assert.equal(signedSingle.endpointsSignature.keyId, "k-616");
  assert.notEqual(signedSingle.endpointsSignature.sig, signedSingle.signature.sig, "manifest and endpoints signatures use distinct domain prefixes");
  assert.equal(verifyManifestSignature(signedSingle.endpoints, signedSingle.endpointsSignature, { key: "sec-616", keyId: "k-616" }), true);
  assert.equal(verifyManifest(signedSingle.manifest, { signature: signedSingle.signature, verifyKey: "sec-616", keyId: "k-616" }).queries.length, 1);

  // createSealedHandler verifies out.endpoints + out.endpointsSignature directly, and rejects out.signature or wrong key.
  const verifiedHandler = createSealedHandler(signedSingle.endpoints, {
    url: "https://ch.invalid",
    signature: signedSingle.endpointsSignature,
    verifyKey: "sec-616",
    keyId: "k-616",
    fetch: (async () => new Response(new Uint8Array([0]), { status: 200 })) as typeof globalThis.fetch,
  });
  assert.equal((await verifiedHandler(new Request(`https://gw.example${signedSingle.endpoints[0]!.route}`))).status, 200);
  assert.equal(
    refusal(() =>
      createSealedHandler(signedSingle.endpoints!, {
        url: "https://ch.invalid",
        signature: signedSingle.signature,
        verifyKey: "sec-616",
        keyId: "k-616",
      }),
    ).code,
    "E-MANIFEST",
  );
  assert.equal(
    refusal(() =>
      createSealedHandler(signedSingle.endpoints!, {
        url: "https://ch.invalid",
        signature: signedSingle.endpointsSignature,
        verifyKey: "wrong-key",
        keyId: "k-616",
      }),
    ).code,
    "E-MANIFEST",
  );

  // Multi-target seal() hoists endpointsSignature when endpoints is included, and omits it for non-endpoints or unsigned builds.
  const signedMulti = seal({ qSimple }, { targets: ["handlers", "endpoints"], signKey: "sec-multi", signKeyId: "km1" });
  assert.ok(signedMulti.endpointsSignature);
  assert.deepEqual(signedMulti.endpointsSignature, signedMulti.outputs?.endpoints?.endpointsSignature);
  assert.equal(signedMulti.outputs?.handlers?.endpointsSignature, undefined);
  assert.equal(verifyManifestSignature(signedMulti.endpoints!, signedMulti.endpointsSignature, { key: "sec-multi", keyId: "km1" }), true);
  assert.equal(seal({ qSimple }, { target: "handlers", signKey: "sec-multi" }).endpointsSignature, undefined);
  assert.equal(seal({ qSimple }, { target: "endpoints" }).endpointsSignature, undefined);

  // ---- 2. createSealedHandler format / _format / query_id / transport-param collisions & 0-param POST JSON { format } ----
  const qByFormat = docs.filter((r) => r.format.eq(param("format"))).select("id");
  const qByUnderscoreFormat = docs.filter((r) => r._format.eq(param("_format"))).select("id");
  const qByQueryId = docs.filter((r) => r.query_id.eq(param("query_id"))).select("id");
  const qOptQueryId = docs.filter((r) => r.query_id.eq(param.optional("query_id"))).select("id");
  const qTransportNames = docs
    .filter((r) => [
      r.database.eq(param("database")),
      r.user.eq(param("user")),
      r.password.eq(param("password")),
      r.default_format.eq(param("default_format")),
    ])
    .select("id");
  const qZero = docs.select("id");

  const collisionSealed = seal(
    { qByFormat, qByUnderscoreFormat, qByQueryId, qOptQueryId, qTransportNames, qZero },
    { target: "endpoints" },
  );
  const routeOf = (alias: string): string => collisionSealed.endpoints!.find((e) => e.alias === alias)!.route;

  const chReqs: { url: URL; sql: string; params: Record<string, string> }[] = [];
  const captureChFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const params: Record<string, string> = {};
    for (const [k, v] of u.searchParams.entries()) params[k] = v;
    let bodySql = "";
    if (init?.body instanceof FormData) {
      for (const [k, v] of init.body.entries()) {
        if (k === "query") bodySql = String(v);
        else params[k] = String(v);
      }
    } else if (typeof init?.body === "string") {
      bodySql = init.body;
    }
    chReqs.push({ url: u, sql: bodySql, params });
    const isArrow = /\nFORMAT ArrowStream$/i.test(bodySql);
    return new Response(new Uint8Array([0]), {
      status: 200,
      headers: {
        "x-clickhouse-query-id": params["query_id"] ?? "",
        "x-clickhouse-format": isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
      },
    });
  }) as typeof globalThis.fetch;

  const collisionHandler = createSealedHandler(collisionSealed.endpoints!, {
    url: "https://ch.internal.invalid",
    fetch: captureChFetch,
  });

  // 2a. param("format") via GET ?format=pdf, GET ?format=ArrowStream, GET ?format=pdf&_format=ArrowStream, Accept header, form, multipart, flat JSON, envelope JSON.
  const rFmtGet = await collisionHandler(new Request(`https://gw.example${routeOf("qByFormat")}?format=pdf`));
  assert.equal(rFmtGet.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "pdf");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT RowBinaryWithNamesAndTypes$/);

  const rFmtArrowVal = await collisionHandler(new Request(`https://gw.example${routeOf("qByFormat")}?format=ArrowStream`));
  assert.equal(rFmtArrowVal.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "ArrowStream");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT RowBinaryWithNamesAndTypes$/);

  const rFmtOverride = await collisionHandler(new Request(`https://gw.example${routeOf("qByFormat")}?format=pdf&_format=ArrowStream`));
  assert.equal(rFmtOverride.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "pdf");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT ArrowStream$/);

  const rFmtAccept = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByFormat")}?format=pdf`, {
      headers: { accept: "application/vnd.apache.arrow.stream" },
    }),
  );
  assert.equal(rFmtAccept.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "pdf");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT ArrowStream$/);

  const rFmtForm = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByFormat")}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "format=csv&_format=ArrowStream",
    }),
  );
  assert.equal(rFmtForm.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "csv");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT ArrowStream$/);

  const rFmtFlatJson = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByFormat")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "pdf" }),
    }),
  );
  assert.equal(rFmtFlatJson.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "pdf");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT RowBinaryWithNamesAndTypes$/);

  const rFmtEnvelope = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByFormat")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ params: { format: "pdf" }, format: "ArrowStream" }),
    }),
  );
  assert.equal(rFmtEnvelope.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_format"], "pdf");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT ArrowStream$/);

  // 2b. param("_format") is also collision-free.
  const rUnderFmt = await collisionHandler(new Request(`https://gw.example${routeOf("qByUnderscoreFormat")}?_format=custom`));
  assert.equal(rUnderFmt.status, 200);
  assert.equal(chReqs.at(-1)!.params["param__format"], "custom");

  // 2c. param("query_id") works via friendly ?query_id=..., form, multipart, AND wire ?query_id=client&param_query_id=sql while never forwarding client query_id.
  const rQidFriendly = await collisionHandler(new Request(`https://gw.example${routeOf("qByQueryId")}?query_id=trace-friendly`));
  assert.equal(rQidFriendly.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_query_id"], "trace-friendly");
  assert.notEqual(chReqs.at(-1)!.params["query_id"], "trace-friendly");
  assert.match(chReqs.at(-1)!.params["query_id"] ?? "", /^chdf-s-[0-9a-f]{32}$/);

  const rQidForm = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByQueryId")}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "query_id=trace-form",
    }),
  );
  assert.equal(rQidForm.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_query_id"], "trace-form");
  assert.notEqual(chReqs.at(-1)!.params["query_id"], "trace-form");

  const rQidWire = await collisionHandler(
    new Request(`https://gw.example${routeOf("qByQueryId")}?query_id=attacker-wire&param_query_id=trace-wire`),
  );
  assert.equal(rQidWire.status, 200);
  assert.equal(chReqs.at(-1)!.params["param_query_id"], "trace-wire");
  assert.notEqual(chReqs.at(-1)!.params["query_id"], "attacker-wire");

  // Optional param.optional("query_id") omitted by createSealedClient must stay omitted (not bound from client's wire query_id).
  const sealedClientForCollision = createSealedClient(collisionSealed.manifest, {
    url: "https://gw.example",
    arrow: false,
    cache: false,
    fetch: (async (input, init) => collisionHandler(new Request(input, init))) as typeof globalThis.fetch,
  });
  await sealedClientForCollision.run("qOptQueryId", {});
  assert.equal(chReqs.at(-1)!.params["param__chdf_set_query_id"], "0");
  await sealedClientForCollision.run("qByQueryId", { query_id: "client-sql-qid" });
  assert.equal(chReqs.at(-1)!.params["param_query_id"], "client-sql-qid");
  await sealedClientForCollision.run("qByFormat", { format: "parquet" });
  assert.equal(chReqs.at(-1)!.params["param_format"], "parquet");

  // 2d. User params named database/user/password/default_format are sent strictly as param_* to ClickHouse.
  const rTransport = await collisionHandler(
    new Request(`https://gw.example${routeOf("qTransportNames")}?database=analytics&user=alice&password=secret&default_format=CSV`),
  );
  assert.equal(rTransport.status, 200);
  const trParams = chReqs.at(-1)!.params;
  assert.equal(trParams["param_database"], "analytics");
  assert.equal(trParams["param_user"], "alice");
  assert.equal(trParams["param_password"], "secret");
  assert.equal(trParams["param_default_format"], "CSV");
  assert.equal(trParams["database"], undefined);
  assert.equal(trParams["user"], undefined);
  assert.equal(trParams["password"], undefined);
  assert.equal(trParams["default_format"], undefined);

  // 2e. 0-param POST JSON { format } selects output format instead of E-PARAM, while bad format -> 400 E-TYPE and extra unknown keys -> 400 E-PARAM.
  const rZeroArrow = await collisionHandler(
    new Request(`https://gw.example${routeOf("qZero")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "ArrowStream" }),
    }),
  );
  assert.equal(rZeroArrow.status, 200);
  assert.equal(rZeroArrow.headers.get("x-clickhouse-format"), "ArrowStream");
  assert.match(chReqs.at(-1)!.sql, /\nFORMAT ArrowStream$/);

  const rZeroRbWithQid = await collisionHandler(
    new Request(`https://gw.example${routeOf("qZero")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "RowBinaryWithNamesAndTypes", queryId: "client-ignored-0" }),
    }),
  );
  assert.equal(rZeroRbWithQid.status, 200);
  assert.equal(rZeroRbWithQid.headers.get("x-clickhouse-format"), "RowBinaryWithNamesAndTypes");
  assert.notEqual(chReqs.at(-1)!.params["query_id"], "client-ignored-0");

  const rZeroBadFmt = await collisionHandler(
    new Request(`https://gw.example${routeOf("qZero")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "CSV" }),
    }),
  );
  assert.equal(rZeroBadFmt.status, 400);
  assert.equal((await rZeroBadFmt.json() as { code: string }).code, "E-TYPE");

  const rZeroExtraKey = await collisionHandler(
    new Request(`https://gw.example${routeOf("qZero")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "ArrowStream", evil: 1 }),
    }),
  );
  assert.equal(rZeroExtraKey.status, 400);
  assert.equal((await rZeroExtraKey.json() as { code: string }).code, "E-PARAM");

  const rZeroQidOnly = await collisionHandler(
    new Request(`https://gw.example${routeOf("qZero")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queryId: "only-qid" }),
    }),
  );
  assert.equal(rZeroQidOnly.status, 400);
  assert.equal((await rZeroQidOnly.json() as { code: string }).code, "E-PARAM");

  // ---- 3. cacheableGet: true enforces maxResponseBytes incrementally ----
  for (const badCap of [0, -10, 1.5, Number.POSITIVE_INFINITY, "1024" as never]) {
    assert.equal(
      refusal(() =>
        createSealedHandler(signedSingle.endpoints!, {
          url: "https://ch.invalid",
          maxResponseBytes: badCap,
        }),
      ).code,
      "E-TYPE",
    );
  }

  let streamPulled = 0;
  let streamCancelled = false;
  let killCount = 0;
  let mode: "exact" | "stream-over" | "cl-over" = "exact";
  const capErrors: { status?: number; bytes?: number; code?: string }[] = [];

  const cappedHandler = createSealedHandler(signedSingle.endpoints!, {
    url: "https://ch.internal.invalid",
    readonlyProfile: true,
    cacheableGet: true,
    maxResponseBytes: 1000,
    onError: (ev) => {
      capErrors.push({
        status: ev.status,
        bytes: ev.bytes,
        code: ev.error instanceof ChdfError ? ev.error.code : undefined,
      });
    },
    fetch: (async (_input, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.startsWith("KILL QUERY")) {
        killCount++;
        return new Response("", { status: 200 });
      }
      if (mode === "exact") {
        return new Response(new Uint8Array(1000), { status: 200 });
      }
      if (mode === "cl-over") {
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              streamPulled++;
              controller.enqueue(new Uint8Array(1500));
              controller.close();
            },
            cancel() {
              streamCancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: 200, headers: { "content-length": "1500" } });
      }
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (streamPulled >= 20) {
              controller.close();
              return;
            }
            streamPulled++;
            controller.enqueue(new Uint8Array(600).fill(streamPulled));
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200 });
    }) as typeof globalThis.fetch,
  });

  // 3a. Exact maxResponseBytes boundary (1000 <= 1000) succeeds with cacheable max-age.
  mode = "exact";
  const rExact = await cappedHandler(new Request(`https://gw.example${signedSingle.endpoints[0]!.route}`, { method: "GET" }));
  assert.equal(rExact.status, 200);
  assert.equal(rExact.headers.get("cache-control"), "public, max-age=120");
  assert.equal((await rExact.arrayBuffer()).byteLength, 1000);

  // 3b. Streaming chunk overflow aborts immediately on chunk 2 (1200 > 1000) without pulling chunks 3..20.
  mode = "stream-over";
  streamPulled = 0;
  streamCancelled = false;
  killCount = 0;
  const rStreamOver = await cappedHandler(new Request(`https://gw.example${signedSingle.endpoints[0]!.route}`, { method: "GET" }));
  assert.equal(rStreamOver.status, 413);
  assert.equal(rStreamOver.headers.get("cache-control"), "no-store");
  assert.equal((await rStreamOver.json() as { code: string }).code, "E-BUDGET");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(streamPulled, 2, `must abort on chunk 2 (1200 > 1000), pulled ${streamPulled}`);
  assert.equal(streamCancelled, true);
  assert.equal(killCount, 1);
  assert.equal(capErrors.at(-1)?.status, 413);
  assert.equal(capErrors.at(-1)?.code, "E-BUDGET");
  assert.equal(capErrors.at(-1)?.bytes, 1200);

  // 3c. Content-Length pre-check fast-rejects before pulling chunk 1.
  mode = "cl-over";
  streamPulled = 0;
  streamCancelled = false;
  const rClOver = await cappedHandler(new Request(`https://gw.example${signedSingle.endpoints[0]!.route}`, { method: "GET" }));
  assert.equal(rClOver.status, 413);
  assert.equal(rClOver.headers.get("cache-control"), "no-store");
  assert.equal((await rClOver.json() as { code: string }).code, "E-BUDGET");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(streamPulled, 0, "Content-Length pre-check must cancel before pulling any chunk");
  assert.equal(streamCancelled, true);

  // 3d. POST (non-buffered streaming) is not capped by cacheableGet maxResponseBytes and streams cleanly.
  mode = "stream-over";
  streamPulled = 0;
  const rPostStream = await cappedHandler(new Request(`https://gw.example${signedSingle.endpoints[0]!.route}`, { method: "POST" }));
  assert.equal(rPostStream.status, 200);
  assert.equal(rPostStream.headers.get("cache-control"), "no-store");
  assert.equal((await rPostStream.arrayBuffer()).byteLength, 12000);

  // 3e. createSealedClient fails fast on 413 (no retry storm against ClickHouse).
  mode = "cl-over";
  let clientAttempts = 0;
  const retryClient = createSealedClient(signedSingle.manifest, {
    url: "https://gw.example",
    method: "GET",
    arrow: false,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
    fetch: (async (input, init) => {
      clientAttempts++;
      return cappedHandler(new Request(input, init));
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(() => retryClient.run("qSimple"), (e: unknown) => e instanceof ChdfError && e.httpStatus === 413);
  assert.equal(clientAttempts, 1, "HTTP 413 E-BUDGET must not be retried by createSealedClient");

  // ---- 4. seal() nowName deterministic counter loop when now/as_of/chdf_now collide ----
  const events = tableRef("app", "events", {
    ts: t.DateTime64(3, "UTC"),
    a: t.String,
    b: t.String,
    c: t.String,
    d: t.String,
    e: t.String,
  });

  const qNoCollision = events.filter((r) => r.ts.ge(ago("1h"))).select("a");
  const qNowTaken = events.filter((r) => [r.a.eq(param("now")), r.ts.ge(ago("1h"))]).select("a");
  const qTwoTaken = events.filter((r) => [r.a.eq(param("now")), r.b.eq(param("as_of")), r.ts.ge(ago("1h"))]).select("a");
  const qThreeTaken = events
    .filter((r) => [
      r.a.eq(param("now")),
      r.b.eq(param("as_of")),
      r.c.eq(param("chdf_now")),
      r.ts.ge(ago("1h")),
      r.ts.le(now()),
    ])
    .select("a");
  const qFiveTaken = events
    .filter((r) => [
      r.a.eq(param("now")),
      r.b.eq(param("as_of")),
      r.c.eq(param("chdf_now")),
      r.d.eq(param("chdf_now_1")),
      r.e.eq(param("chdf_now_2")),
      r.ts.ge(ago("1h")),
    ])
    .select("a");

  const nowSealed = seal(
    { qNoCollision, qNowTaken, qTwoTaken, qThreeTaken, qFiveTaken },
    { target: "endpoints" },
  );
  const paramNamesOf = (alias: string): string[] =>
    nowSealed.manifest.queries.find((q) => q.alias === alias)!.parameters.map((p) => p.name);

  assert.deepEqual(paramNamesOf("qNoCollision"), ["now"]);
  assert.deepEqual(paramNamesOf("qNowTaken"), ["now", "as_of"]);
  assert.deepEqual(paramNamesOf("qTwoTaken"), ["now", "as_of", "chdf_now"]);
  assert.deepEqual(paramNamesOf("qThreeTaken"), ["now", "as_of", "chdf_now", "chdf_now_1"]);
  assert.deepEqual(paramNamesOf("qFiveTaken"), ["now", "as_of", "chdf_now", "chdf_now_1", "chdf_now_2", "chdf_now_3"]);

  const epThree = nowSealed.endpoints!.find((e) => e.alias === "qThreeTaken")!;
  assert.match(epThree.sql, /\{chdf_now_1:DateTime64\(9, 'UTC'\)\}/);
  assert.equal(verifyManifest(JSON.parse(JSON.stringify(nowSealed.manifest))).queries.length, 5);
  const boundThree = bindSealedParams(nowSealed.manifest.queries.find((q) => q.alias === "qThreeTaken")!, {
    now: "x",
    as_of: "y",
    chdf_now: "z",
    chdf_now_1: "2026-12-24T12:00:00Z",
  });
  assert.equal(boundThree.params.length, 4);
});

test("L8, L11 [fixture]: live ClickHouse end-to-end verification of signed endpoints, format/query_id params, 0-param JSON format, cacheableGet maxResponseBytes, and chdf_now_1 (#616)", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/?query=SELECT+1`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const tag = `${process.pid}_${Date.now()}`;
  const testDb = `chdf_616_${tag}`;
  const execHttp = async (statement: string): Promise<void> => {
    const res = await fetch(liveUrl, { method: "POST", body: statement });
    if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  };

  try {
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`);
    await execHttp(`CREATE DATABASE ${testDb}`);
    await execHttp(
      `CREATE TABLE ${testDb}.docs (id UInt32, format String, query_id String, payload String, ts DateTime64(3, 'UTC')) ENGINE = MergeTree ORDER BY id`,
    );
    await execHttp(
      `INSERT INTO ${testDb}.docs VALUES (1, 'pdf', 'qid-alpha', 'small', '2026-12-24 11:30:00.000'), (2, 'csv', 'qid-beta', repeat('x', 5000), '2026-12-24 11:45:00.000')`,
    );

    const docs = tableRef(testDb, "docs", {
      id: t.UInt32,
      format: t.String,
      query_id: t.String,
      payload: t.String,
      ts: t.DateTime64(3, "UTC"),
    }).cached("2m");

    const sealed = seal(
      {
        byFormat: docs.filter((r) => r.format.eq(param("format"))).select("id", "format"),
        byQueryId: docs.filter((r) => r.query_id.eq(param("query_id"))).select("id", "query_id"),
        allIds: docs.select("id").sortBy("id"),
        bigPayload: docs.select("id", "payload").sortBy("id"),
        recentColliding: docs
          .filter((r) => [
            r.format.eq(param("now")),
            r.query_id.eq(param("as_of")),
            r.payload.eq(param("chdf_now")),
            r.ts.ge(ago("1h")),
          ])
          .select("id"),
      },
      { target: "endpoints", signKey: "live-616-key", signKeyId: "live1" },
    );

    const handler = createSealedHandler(sealed.endpoints!, {
      url: liveUrl,
      signature: sealed.endpointsSignature,
      verifyKey: "live-616-key",
      keyId: "live1",
      cacheableGet: true,
      maxResponseBytes: 1024,
    });

    const routeOf = (alias: string): string => sealed.endpoints!.find((e) => e.alias === alias)!.route;

    // 1. Friendly GET ?format=pdf against live ClickHouse via signed endpoints.
    const rFmt = await handler(new Request(`https://gw.example${routeOf("byFormat")}?format=pdf`));
    assert.equal(rFmt.status, 200);
    assert.equal(rFmt.headers.get("cache-control"), "public, max-age=120");

    // 2. Friendly GET ?query_id=qid-alpha against live ClickHouse.
    const rQid = await handler(new Request(`https://gw.example${routeOf("byQueryId")}?query_id=qid-alpha`));
    assert.equal(rQid.status, 200);
    assert.notEqual(rQid.headers.get("x-clickhouse-query-id"), "qid-alpha");

    // 3. 0-param POST JSON { format: "ArrowStream" } returns valid ArrowStream from ClickHouse.
    const rArrow = await handler(
      new Request(`https://gw.example${routeOf("allIds")}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "ArrowStream" }),
      }),
    );
    assert.equal(rArrow.status, 200);
    assert.equal(rArrow.headers.get("x-clickhouse-format"), "ArrowStream");
    const arrowBytes = new Uint8Array(await rArrow.arrayBuffer());
    assert.ok(arrowBytes.byteLength > 0);

    // 4. Colliding now/as_of/chdf_now + ago("1h") executes cleanly against ClickHouse with chdf_now_1.
    const client = createSealedClient(sealed.manifest, {
      url: "https://gw.example",
      signature: sealed.signature,
      verifyKey: "live-616-key",
      keyId: "live1",
      fetch: (async (input, init) => handler(new Request(input, init))) as typeof globalThis.fetch,
    });
    const recentTbl = await client.run("recentColliding", {
      now: "pdf",
      as_of: "qid-alpha",
      chdf_now: "small",
      chdf_now_1: "2026-12-24T12:00:00Z",
    });
    assert.equal(recentTbl.numRows, 1);
    assert.equal(recentTbl.col("id").get(0), 1);

    // 5. cacheableGet: true caps oversized ClickHouse payload at maxResponseBytes=1024 with HTTP 413 E-BUDGET.
    const rTooBig = await handler(new Request(`https://gw.example${routeOf("bigPayload")}`, { method: "GET" }));
    assert.equal(rTooBig.status, 413);
    assert.equal(rTooBig.headers.get("cache-control"), "no-store");
    assert.equal((await rTooBig.json() as { code: string }).code, "E-BUDGET");
  } finally {
    await execHttp(`DROP DATABASE IF EXISTS ${testDb}`).catch(() => undefined);
  }
});

test("L5, L10 [fixture]: chdf/sealed decoded Table supports toSerializableRows, toJson, toCsv, toNdjson, and plain Object.prototype rows() (#621, decision 0212)", async () => {
  const q = issues
    .filter({ state: "open" })
    .groupBy("kind")
    .agg(() => ({ n: count() }))
    .sortBy("kind");
  const sealed = seal({ open_by_kind: q }, { target: "endpoints" });
  const payload = encodeArrowStream(
    fromRows(
      [
        { kind: "bug", n: 3n },
        { kind: "package", n: 9_007_199_254_740_993n },
      ],
      { columns: { kind: t.String, n: t.UInt64 } },
    ),
  );
  const handler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async () =>
      new Response(Buffer.from(payload), {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream", "x-clickhouse-format": "ArrowStream" },
      })) as typeof globalThis.fetch,
  });
  const client = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    fetch: (async (input, init) => handler(new Request(input, init))) as typeof globalThis.fetch,
  });

  const tbl = await client.run("open_by_kind");
  assert.equal(tbl.numRows, 2);
  const iterRows = [...tbl.rows()];
  assert.equal(Object.getPrototypeOf(iterRows[0]), Object.prototype);
  assert.deepEqual(iterRows, tbl.toObjects());

  // count() returns bigint -> toObjects() cannot JSON.stringify, while Table serialization methods succeed without importing chdf/io
  assert.equal(typeof tbl.first()!["n"], "bigint");
  assert.throws(() => JSON.stringify(tbl.toObjects()), TypeError);
  const serRows = tbl.toSerializableRows();
  assert.deepEqual(serRows, [
    { kind: "bug", n: 3 },
    { kind: "package", n: "9007199254740993" },
  ]);
  assert.equal(tbl.toJson(), '[{"kind":"bug","n":3},{"kind":"package","n":"9007199254740993"}]');
  assert.equal(tbl.toJson({ bigintAsString: "always" }), '[{"kind":"bug","n":"3"},{"kind":"package","n":"9007199254740993"}]');
  assert.equal(tbl.toCsv(), "kind,n\nbug,3\npackage,9007199254740993");
  assert.equal(tbl.toNdjson(), '{"kind":"bug","n":3}\n{"kind":"package","n":"9007199254740993"}');
});

test("L10 [fixture]: sealedTypesOf() excludes internal __options__ aliases while retaining promoted user aliases sharing an option hash (#626, decision 0217)", () => {
  const tbl = tableRef("mkt", "trades", { sym: t.String, side: t.String, qty: t.Int64 });
  const bySide = tbl.filter((r) => r.side.eq(param("side"))).select("sym", "qty");
  const sideOpts = tbl.distinctValues("side").limit(10);

  // Case A: option query is internal-only -> excluded from top-level SealedQueries, still nested under bySide.options.side
  const s1 = seal({ bySide }, { target: "endpoints", parameterOptions: { bySide: { side: sideOpts } } });
  const dts1 = sealedTypesOf(s1.manifest, "OnlyUser", "@chdf/chdf");
  assert.ok(!dts1.includes("bySide__options__side"), "internal __options__ alias must not appear in SealedQueries");
  assert.match(dts1, /readonly bySide:/);
  assert.match(dts1, /readonly options:\s*\{\s*readonly side:/);

  // Case B: user also exports the exact same frame under `allSides` -> user alias stays top-level AND bySide.options.side resolves
  const s2 = seal({ bySide, allSides: sideOpts }, { target: "endpoints", parameterOptions: { bySide: { side: sideOpts } } });
  const dts2 = sealedTypesOf(s2.manifest, "WithPromoted", "@chdf/chdf");
  assert.match(dts2, /readonly bySide:/);
  assert.match(dts2, /readonly allSides:/);
  assert.match(dts2, /readonly options:\s*\{\s*readonly side:/);
  assert.ok(!dts2.includes("bySide__options__side"));
});

test("L4, L10, L11 [fixture]: #665 (H-29) Arrow-free sealed transport and { arrow: false } send Accept: application/octet-stream and succeed against ArrowStream-sealed createSealedHandler()", async () => {
  const { spawnSync } = await import("node:child_process");
  const tbl = tableRef("app", "items", { id: t.UInt32, label: t.String });
  const q = tbl.filter((r) => r.label.eq(param("label"))).select("id", "label");
  const sealed = seal({ q }, { target: "endpoints", format: "arrow" });
  assert.equal((JSON.parse(sealed.serverArtifact)[0] as { format: string }).format, "ArrowStream");

  const sampleTbl = fromRows(
    [{ id: 10, label: "fast" }, { id: 20, label: "arrow" }],
    { columns: { id: t.UInt32, label: t.String } },
  );
  const arrowBytes = encodeArrowStream(sampleTbl) as Uint8Array<ArrayBuffer>;
  const rbBytes = makeRowBinaryTwoCols([{ id: 10, label: "fast" }, { id: 20, label: "arrow" }]);

  const upstreamFormats: string[] = [];
  const gateway = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    fetch: (async (_input, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const isArrow = /FORMAT\s+ArrowStream\s*$/i.test(bodyStr);
      upstreamFormats.push(isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes");
      return new Response(isArrow ? arrowBytes : rbBytes, {
        status: 200,
        headers: {
          "content-type": isArrow ? "application/vnd.apache.arrow.stream" : "application/octet-stream",
          "x-clickhouse-format": isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
        },
      });
    }) as typeof globalThis.fetch,
  });

  // 1. Client with { arrow: false } explicitly sends Accept: application/octet-stream and negotiates RowBinary from ArrowStream-default gateway.
  const seenAccept: (string | null)[] = [];
  const rowBinaryClient = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    arrow: false,
    cache: false,
    fetch: (async (input, init) => {
      const req = new Request(input, init);
      seenAccept.push(req.headers.get("accept"));
      return gateway(req);
    }) as typeof globalThis.fetch,
  });
  const res = await rowBinaryClient.run("q", { label: "fast" });
  assert.equal(res.numRows, 2);
  assert.equal(res.col("id").get(0), 10);
  assert.equal(res.col("label").get(1), "arrow");
  assert.deepEqual(seenAccept, ["application/octet-stream"]);
  assert.deepEqual(upstreamFormats, ["RowBinaryWithNamesAndTypes"]);

  // 2. Caller-supplied Accept header is preserved even when { arrow: false }.
  const customAccept: (string | null)[] = [];
  const customTransport = createEndpointTransport({
    manifest: sealed.manifest,
    url: "https://gw.example",
    arrow: false,
    headers: { Accept: "application/octet-stream; q=0.9" },
    fetch: (async (input, init) => {
      const req = new Request(input, init);
      customAccept.push(req.headers.get("accept"));
      return gateway(req);
    }) as typeof globalThis.fetch,
  });
  const customClient = createSealedClient(sealed.manifest, { transport: customTransport, cache: false });
  assert.equal((await customClient.run("q", { label: "fast" })).numRows, 2);
  assert.deepEqual(customAccept, ["application/octet-stream; q=0.9"]);

  // 3. Handlers target still does not inject Accept when arrow: false.
  const handlersSealed = seal({ q }, { target: "handlers" });
  const handlerAccept: (string | undefined)[] = [];
  const handlerClient = createSealedClient(handlersSealed.manifest, {
    url: "https://ch.invalid",
    arrow: false,
    fetch: (async (_input, init) => {
      handlerAccept.push((init?.headers as Record<string, string> | undefined)?.["accept"]);
      return new Response(rbBytes, { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.equal((await handlerClient.run("q", { label: "fast" })).numRows, 2);
  assert.deepEqual(handlerAccept, [undefined]);

  // 4. Genuine Arrow-free @chdf/chdf/sealed subprocess (getArrowCodec() === undefined, default arrow: true) succeeds against ArrowStream-sealed gateway.
  const probeScript = `
    import { createSealedClient, createSealedHandler } from "./src/sealed.ts";
    const manifest = ${JSON.stringify(sealed.manifest)};
    const endpoints = ${JSON.stringify(sealed.serverArtifact)};
    const rb = new Uint8Array(${JSON.stringify([...rbBytes])});
    const arrow = new Uint8Array(${JSON.stringify([...arrowBytes])});
    const seen = [];
    const gw = createSealedHandler(endpoints, {
      url: "https://ch.internal.invalid",
      fetch: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        const isArrow = /FORMAT\\s+ArrowStream\\s*$/i.test(body);
        seen.push(isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes");
        return new Response(isArrow ? arrow : rb, {
          status: 200,
          headers: {
            "content-type": isArrow ? "application/vnd.apache.arrow.stream" : "application/octet-stream",
            "x-clickhouse-format": isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
          },
        });
      },
    });
    const accepts = [];
    const client = createSealedClient(manifest, {
      url: "https://gw.example",
      fetch: async (input, init) => {
        const req = new Request(input, init);
        accepts.push(req.headers.get("accept"));
        return gw(req);
      },
    });
    const tbl = await client.run("q", { label: "fast" });
    console.log(JSON.stringify({ rows: tbl.numRows, firstId: tbl.col("id").get(0), accepts, seen }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), {
    rows: 2,
    firstId: 10,
    accepts: ["application/octet-stream"],
    seen: ["RowBinaryWithNamesAndTypes"],
  });
});

test("S15, S23, L5, L11 [fixture]: #665 (H-30) canonicalScalar() matches src/value.ts across DateTime bounds, Date/Date32 precision & pre-1970, ISO .000Z/HH:MMZ instants, Decimal S23, LowCardinality(Nullable(T)), and strict IPv4/IPv6", async () => {
  const { canonical } = await import("../src/value.ts");
  const { t: tImpl } = await import("../src/types.ts");

  const makeEntry = (type: string, many?: true) => ({
    hash: "a".repeat(64),
    planHash: "p1",
    alias: "q",
    compilerVersion: "0.0.0",
    route: `/q/${"a".repeat(64)}`,
    parameters: [{ name: "v", type, required: true, ...(many ? { many } : {}) }],
    columns: [{ name: "n", type: "UInt32" }],
  });
  const bindVal = (type: string, value: unknown, many?: true) =>
    bindSealedParams(makeEntry(type, many) as never, { v: value as never }).params[0]!.value;

  // 1. Out-of-range DateTime and DateTime64 rejected with E-TYPE for strings, Dates, and InstantValues.
  assert.equal(bindVal("DateTime('UTC')", "1970-01-01T00:00:00Z"), "0");
  assert.equal(bindVal("DateTime('UTC')", "2106-02-07T06:28:15Z"), "4294967295");
  assert.equal(bindVal("DateTime('UTC')", new Date("2106-02-07T06:28:15.000Z")), "4294967295");
  for (const badDt of [
    "1969-12-31T23:59:59Z",
    "2106-02-07T06:28:16Z",
    new Date("1969-12-31T23:59:59.000Z"),
    new Date("2106-02-07T06:28:16.000Z"),
  ]) {
    assert.equal(refusal(() => bindVal("DateTime('UTC')", badDt)).code, "E-TYPE", `DateTime must reject ${String(badDt)}`);
  }
  assert.equal(refusal(() => bindVal("DateTime64(9, 'UTC')", "2300-01-01T00:00:00Z")).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime64(9, 'UTC')", "1677-01-01T00:00:00Z")).code, "E-TYPE");

  // 2. No silent ms truncation or pre-1970 rounding toward zero on Date / Date32 / DateTime / DateTime64.
  assert.equal(refusal(() => bindVal("DateTime('UTC')", new Date("2026-10-05T14:30:00.500Z"))).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime64(0, 'UTC')", new Date(-500))).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime64(1, 'UTC')", new Date(-1450))).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime64(1, 'UTC')", new Date("2026-10-05T14:30:00.123Z"))).code, "E-TYPE");
  assert.equal(bindVal("DateTime64(0, 'UTC')", new Date(-1000)), "-1");
  assert.equal(bindVal("DateTime64(1, 'UTC')", new Date(-1500)), "-15");
  assert.equal(bindVal("DateTime64(3, 'UTC')", new Date(-1500)), "-1500");
  assert.equal(bindVal("DateTime64(3, 'UTC')", "1969-12-31T23:59:59.500Z"), "-500");

  assert.equal(bindVal("Date", new Date("2026-10-05T00:00:00.000Z")), "20731");
  assert.equal(bindVal("Date32", new Date("1900-01-01T00:00:00.000Z")), "-25567");
  assert.equal(bindVal("Date32", new Date("1969-12-31T00:00:00.000Z")), "-1");
  for (const [dtType, badDate] of [
    ["Date", new Date("2026-10-05T12:00:00.000Z")],
    ["Date", new Date("2026-10-05T00:00:00.001Z")],
    ["Date", new Date("1969-12-31T00:00:00.000Z")],
    ["Date32", new Date("1969-12-31T23:59:59.500Z")],
    ["Date32", new Date("1899-12-31T00:00:00.000Z")],
    ["Date", "02026-10-05"],
  ] as const) {
    assert.equal(refusal(() => bindVal(dtType, badDate)).code, "E-TYPE", `${dtType} must reject ${String(badDate)}`);
  }

  // 3. Valid ISO instants with .000Z, trailing-zero fractions, HH:MMZ, and ±HHMM match src/value.ts (S15).
  for (const iso of [
    "2026-10-05T14:30:00Z",
    "2026-10-05 14:30:00Z",
    "2026-10-05T16:30:00+02:00",
    "2026-10-05T16:30:00+0200",
    "2026-10-05T14:30Z",
    "2026-10-05T14:30+00:00",
    "2026-10-05T14:30:00.000Z",
  ]) {
    assert.equal(bindVal("DateTime('UTC')", iso), canonical(iso, tImpl.DateTime("UTC").rt), `DateTime parity for ${iso}`);
  }
  for (const iso of [
    "2026-10-05T14:30:00.250Z",
    "2026-10-05T14:30:00.25Z",
    "2026-10-05T09:30:00.2500-0500",
  ]) {
    assert.equal(bindVal("DateTime64(3, 'UTC')", iso), canonical(iso, tImpl.DateTime64(3, "UTC").rt), `DateTime64(3) parity for ${iso}`);
  }
  assert.equal(refusal(() => bindVal("DateTime('UTC')", "2026-10-05T14:30:00.5Z")).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime64(3, 'UTC')", "2026-10-05T14:30:00.0001Z")).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("DateTime('UTC')", "2026-10-05T14:30")).code, "E-TYPE");

  // 4. Decimal enforces S23: rejects floats, unsafe ints, "+1", overflow; normalizes canonical text matching src/value.ts.
  const decVal = { unscaled: -150n, scale: 2, toNumber: () => -1.5, toFixed: () => "-1.50", toJSON: () => "-1.50" };
  for (const okDec of [7, 7n, "1.5", "01.500000", "-0.00", "0.00010", decVal]) {
    assert.equal(bindVal("Decimal(18, 4)", okDec), canonical(okDec, tImpl.Decimal(18, 4).rt), `Decimal parity for ${String(okDec)}`);
  }
  for (const badDec of [1.5, 0.1, 2 ** 53, NaN, Infinity, "+1", "1e3", ".5", "1.", "1.00001", "100000000000000"]) {
    assert.equal(refusal(() => bindVal("Decimal(18, 4)", badDec)).code, "E-TYPE", `Decimal must reject ${String(badDec)}`);
  }

  // 5. LowCardinality(Nullable(T)) accepts null while non-nullable LowCardinality(T) rejects null.
  assert.equal(bindVal("LowCardinality(Nullable(String))", null), null);
  assert.equal(bindVal("LowCardinality(Nullable(String))", "ok"), "ok");
  assert.equal(bindVal("SimpleAggregateFunction(anyLast, Nullable(Int32))", null), null);
  assert.deepEqual(bindVal("Array(LowCardinality(Nullable(String)))", ["a", null, "b"]), ["a", null, "b"]);
  assert.equal(refusal(() => bindVal("LowCardinality(String)", null)).code, "E-TYPE");

  // 6. Strict IPv4 & RFC 5952 IPv6 validation and canonicalization matching src/value.ts.
  for (const okV6 of [
    "2001:db8::1",
    "2001:DB8::1",
    "2001:0db8:0000:0000:0000:0000:0000:0001",
    "0:0:0:0:0:0:0:0",
    "::FFFF:102:304",
    "::ffff:1.2.3.4",
    "64:ff9b::1.2.3.4",
  ]) {
    assert.equal(bindVal("IPv6", okV6), canonical(okV6, tImpl.IPv6.rt), `IPv6 parity for ${okV6}`);
  }
  for (const badV6 of [
    "1.2.3.4",
    "1::2::3",
    ":::",
    "12345::",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7:8::",
    "::ffff:1.2.3.256",
    "::g",
    "::1%eth0",
    "",
  ]) {
    assert.equal(refusal(() => bindVal("IPv6", badV6)).code, "E-TYPE", `IPv6 must reject ${JSON.stringify(badV6)}`);
  }
  assert.equal(bindVal("IPv4", "192.168.0.1"), "192.168.0.1");
  assert.equal(refusal(() => bindVal("IPv4", "001.2.3.4")).code, "E-TYPE");
  assert.equal(refusal(() => bindVal("IPv4", "256.0.0.1")).code, "E-TYPE");

  // Gateway rejects JSON float for Decimal(10, 2) with HTTP 400 E-TYPE and accepts LowCardinality(Nullable(String)) null (both JSON and wire \N)!
  const gwSql = "SELECT `id` FROM `app`.`orders` WHERE `px` <= {px:Decimal(10, 2)} AND (`tag` = {tag:LowCardinality(Nullable(String))} OR (isNull(`tag`) AND isNull({tag:LowCardinality(Nullable(String))})))";
  const gwParams = [
    { name: "px", type: "Decimal(10, 2)", required: true },
    { name: "tag", type: "LowCardinality(Nullable(String))", required: true },
  ] as const;
  const gwHash = sha256Hex(JSON.stringify({ sql: gwSql, parameters: gwParams, settings: [] }));
  const gwRoute = `/q/${gwHash}`;
  const gwSpec = [{ hash: gwHash, alias: "gwQ", route: gwRoute, format: "RowBinaryWithNamesAndTypes", sql: gwSql, parameters: gwParams, settings: [] }];
  const capturedParams: Record<string, string>[] = [];
  const gw = createSealedHandler(gwSpec as never, {
    url: "https://ch.internal.invalid",
    fetch: (async (input) => {
      const u = new URL(String(input));
      const p: Record<string, string> = {};
      for (const [k, v] of u.searchParams.entries()) if (k.startsWith("param_")) p[k.slice(6)] = v;
      capturedParams.push(p);
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const badFloatRes = await gw(
    new Request(`https://app.example${gwRoute}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ px: 1.5, tag: null }),
    }),
  );
  assert.equal(badFloatRes.status, 400);
  assert.equal((await badFloatRes.json() as { code: string }).code, "E-TYPE");

  const okNullRes = await gw(
    new Request(`https://app.example${gwRoute}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ px: "1.5", tag: null }),
    }),
  );
  assert.equal(okNullRes.status, 200);

  const okWireNullRes = await gw(
    new Request(`https://app.example${gwRoute}?param_px=1.5&param_tag=${encodeURIComponent("\\N")}`),
  );
  assert.equal(okWireNullRes.status, 200);
  assert.deepEqual(capturedParams, [
    { px: "1.50", tag: "\\N" },
    { px: "1.50", tag: "\\N" },
  ]);
});

test("L8, L11 [fixture]: #665 (M-24) createSealedHandler() handles Array(String) '[' query values, invokes onError on authorize() 500s, classifies logComment() throws as 500 E-INTERNAL, and blocks reserved key spoofing", async () => {
  const tbl = tableRef("app", "items", {
    id: t.UInt32,
    tag: t.String,
    num: t.UInt32,
    status: t.Enum("open", "closed"),
  });
  const q = tbl
    .filter((r) => [
      r.tag.isIn(param.optional("tags")),
      r.num.isIn(param.optional("nums")),
      r.status.eq(param.optional("status")),
    ])
    .select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const ep = sealed.manifest.queries[0] as { readonly route: string; readonly hash: string };
  const route = ep.route;

  // 1. REST query param for Array(String) starting with '[' falls back to scalar string element when JSON.parse fails.
  const seenUpstream: { params: Record<string, string>; logComment: string | null }[] = [];
  const restHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    logComment: () => ({
      chdf: "SPOOFED_CHDF",
      endpoint: "SPOOFED_EP",
      hash: "0".repeat(64),
      trace: "ok-trace",
    }),
    fetch: (async (input) => {
      const u = new URL(String(input));
      const p: Record<string, string> = {};
      for (const [k, v] of u.searchParams.entries()) if (k.startsWith("param_")) p[k.slice(6)] = v;
      seenUpstream.push({ params: p, logComment: u.searchParams.get("log_comment") });
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  const rBracket = await restHandler(new Request(`https://app.example${route}?tags=${encodeURIComponent("[vip]")}`));
  assert.equal(rBracket.status, 200);
  assert.equal(seenUpstream[0]!.params["tags"], "['[vip]']");

  // Reserved logComment keys chdf, endpoint, hash must NOT be spoofed while safe custom keys survive.
  const lc = JSON.parse(seenUpstream[0]!.logComment!) as Record<string, unknown>;
  assert.equal(lc["chdf"], "sealed");
  assert.equal(lc["endpoint"], "q");
  assert.equal(lc["hash"], ep.hash);
  assert.equal(lc["trace"], "ok-trace");

  // Valid JSON array and repeated params still work; invalid JSON array on non-string Array(UInt32) still fails 400 E-TYPE.
  const rJsonArr = await restHandler(new Request(`https://app.example${route}?tags=${encodeURIComponent('["a","b"]')}`));
  assert.equal(rJsonArr.status, 200);
  assert.equal(seenUpstream[1]!.params["tags"], "['a','b']");

  const rRepeated = await restHandler(new Request(`https://app.example${route}?tags=${encodeURIComponent("[vip]")}&tags=${encodeURIComponent("[pro]")}`));
  assert.equal(rRepeated.status, 200);
  assert.equal(seenUpstream[2]!.params["tags"], "['[vip]','[pro]']");

  const rBadNums = await restHandler(new Request(`https://app.example${route}?nums=${encodeURIComponent("[abc]")}`));
  assert.equal(rBadNums.status, 400);
  assert.equal((await rBadNums.json() as { code: string }).code, "E-TYPE");

  // 2. All authorize() 500 E-INTERNAL defect paths invoke onError (not onResponse) with status 500 and never call ClickHouse.
  const badAuthReturns: unknown[] = [
    "not-an-object",
    JSON.parse('{"__proto__":"evil"}'),
    { undeclared: "SECRET_UNDECLARED" },
    { status: "SECRET_BAD_ENUM" },
  ];
  let leakedUpstreamCalls = 0;
  for (const badReturn of badAuthReturns) {
    const errEvents: unknown[] = [];
    const resEvents: unknown[] = [];
    const badAuthGw = createSealedHandler(sealed.serverArtifact, {
      url: "https://ch.internal.invalid",
      authorize: () => badReturn as never,
      onError: (ev) => errEvents.push(ev),
      onResponse: (ev) => resEvents.push(ev),
      fetch: (async () => {
        leakedUpstreamCalls++;
        return new Response(new Uint8Array([0]), { status: 200 });
      }) as typeof globalThis.fetch,
    });
    const res = await badAuthGw(new Request(`https://app.example${route}`));
    assert.equal(res.status, 500);
    const body = await res.text();
    assert.equal((JSON.parse(body) as { code: string }).code, "E-INTERNAL");
    assert.doesNotMatch(body, /SECRET_UNDECLARED|SECRET_BAD_ENUM/);
    assert.equal(errEvents.length, 1, "authorize() 500 defect must invoke onError");
    assert.equal((errEvents[0] as { status: number; error: unknown }).status, 500);
    assert.ok((errEvents[0] as { error: unknown }).error instanceof Error);
    assert.equal(resEvents.length, 0);
  }

  // 3. Throwing logComment() is classified as 500 E-INTERNAL (NEVER 502 E-NETWORK), invokes onError, sanitizes secrets, and makes 0 upstream calls.
  const lcErrEvents: unknown[] = [];
  const lcThrowGw = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    exposeUpstreamErrors: true, // Must STILL sanitize internal logComment() errors!
    logComment: () => {
      throw new Error("logComment exploded with SECRET_INTERNAL_TOKEN");
    },
    onError: (ev) => lcErrEvents.push(ev),
    fetch: (async () => {
      leakedUpstreamCalls++;
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const rLcThrow = await lcThrowGw(new Request(`https://app.example${route}`));
  assert.equal(rLcThrow.status, 500);
  const lcBody = await rLcThrow.text();
  assert.deepEqual(JSON.parse(lcBody), { code: "E-INTERNAL", message: "Failed to build log comment." });
  assert.doesNotMatch(lcBody, /SECRET_INTERNAL_TOKEN|Upstream/);
  assert.equal(lcErrEvents.length, 1);
  assert.equal((lcErrEvents[0] as { status: number; error: Error }).status, 500);
  assert.match((lcErrEvents[0] as { error: Error }).error.message, /SECRET_INTERNAL_TOKEN/);
  assert.equal(leakedUpstreamCalls, 0);
});

test("L9, L11 [fixture]: #665 (L-10) createSealedHandler({ cacheableGet: 'wait' }) scopes wait_end_of_query=1 strictly to cacheable GET requests", async () => {
  const tbl = tableRef("app", "events", { id: t.UInt32 });
  const cachedQ = tbl.select("id").cached("2m");
  const uncachedQ = tbl.select("id").limit(5);
  const sealed = seal({ cachedQ, uncachedQ }, { target: "endpoints" });
  const cachedRoute = (sealed.manifest.queries.find((q) => q.alias === "cachedQ") as { readonly route: string }).route;
  const uncachedRoute = (sealed.manifest.queries.find((q) => q.alias === "uncachedQ") as { readonly route: string }).route;

  const seenWait: (string | null)[] = [];
  const gw = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.internal.invalid",
    cacheableGet: "wait",
    fetch: (async (input) => {
      const u = new URL(String(input));
      seenWait.push(u.searchParams.get("wait_end_of_query"));
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  // 1. Cacheable GET (has cacheTtlSeconds > 0): sends wait_end_of_query=1 and emits max-age.
  const r1 = await gw(new Request(`https://app.example${cachedRoute}`, { method: "GET" }));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "public, max-age=120");

  // 2. Non-cacheable GET (no cacheTtlSeconds): must NOT send wait_end_of_query=1 and emits no-store.
  const r2 = await gw(new Request(`https://app.example${uncachedRoute}`, { method: "GET" }));
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("cache-control"), "no-store");

  // 3. POST to cacheable endpoint: must NOT send wait_end_of_query=1 and emits no-store.
  const r3 = await gw(new Request(`https://app.example${cachedRoute}`, { method: "POST" }));
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("cache-control"), "no-store");

  // 4. POST to non-cacheable endpoint: must NOT send wait_end_of_query=1 and emits no-store.
  const r4 = await gw(new Request(`https://app.example${uncachedRoute}`, { method: "POST" }));
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("cache-control"), "no-store");

  assert.deepEqual(seenWait, ["1", null, null, null]);
});

test("L5, L10, L11 [fixture]: (#667 M-21, L-09) sealedTypesOf() preserves Array(Nullable(T)) nullability, named Tuple fields, and DateValue/InstantValue/DecimalValue; pruneHashes() validates non-array inputs with E-TYPE", () => {
  const rich = tableRef("fin", "quotes", {
    day: t.Date,
    ts: t.DateTime64(3, "UTC"),
    price: t.Decimal(18, 4),
    tags: t.Array(t.Nullable(t.String)),
    ids: t.Array(t.Nullable(t.Int64)),
    lcTags: t.Array(t.LowCardinality(t.Nullable(t.String))),
    pair: t.Tuple(t.Int32, t.String),
  });
  const qRich = rich
    .filter((r) => [
      r.day.ge(param("sinceDay")),
      r.ts.ge(param("sinceTs")),
      r.price.ge(param("minPrice")),
      r.tags.eq(param("tags")),
      r.ids.eq(param("ids")),
      r.lcTags.eq(param("lcTags")),
    ])
    .select("day", "ts", "price", "pair");

  const sealed = seal({ qRich }, { target: "endpoints" });
  if (sealed.manifest.target !== "endpoints") throw new Error("expected endpoints manifest");
  const baseEntry = sealed.manifest.queries[0]!;
  // Augment manifest entry with a named Tuple column and nested Array(Array(Nullable(Int32))) param to verify all M-21 shapes.
  const enrichedManifest = {
    ...sealed.manifest,
    queries: [
      {
        ...baseEntry,
        parameters: [
          ...baseEntry.parameters,
          {
            name: "matrix" as (typeof baseEntry.parameters)[number]["name"],
            type: "Array(Array(Nullable(Int32)))" as (typeof baseEntry.parameters)[number]["type"],
            required: true,
          },
        ],
        columns: [
          ...baseEntry.columns,
          {
            name: "namedPair",
            type: "Tuple(code Int32, label Nullable(String))" as (typeof baseEntry.columns)[number]["type"],
          },
        ],
      },
    ],
  };

  const dts = sealedTypesOf(enrichedManifest, "RichQueries", "@chdf/chdf");
  // DateValue, InstantValue, DecimalValue imported and included in param types
  assert.match(dts, /import type \{[^}]*\bDateValue\b[^}]*\bDecimalValue\b[^}]*\bInstantValue\b[^}]*\} from "@chdf\/chdf";/);
  assert.match(dts, /readonly sinceDay: string \| Date \| DateValue;/);
  assert.match(dts, /readonly sinceTs: string \| Date \| InstantValue;/);
  assert.match(dts, /readonly minPrice: string \| number \| bigint \| DecimalValue;/);
  // Array(Nullable(T)) preserves `| null` on elements (including LowCardinality and nested Array)
  assert.match(dts, /readonly tags: readonly \(string \| null\)\[\];/);
  assert.match(dts, /readonly ids: readonly \(bigint \| number \| null\)\[\];/);
  assert.match(dts, /readonly lcTags: readonly \(string \| null\)\[\];/);
  assert.match(dts, /readonly matrix: readonly \(readonly \(number \| bigint \| null\)\[\]\)\[\];/);
  // Named Tuple preserves named field record while unnamed Tuple stays positional
  assert.match(
    dts,
    /readonly namedPair: ColType<TTuple<readonly \[ColType<TInt<32, true>, false>, ColType<TStr, true>\], \{ readonly code: ColType<TInt<32, true>, false>; readonly label: ColType<TStr, true> \}>, false>;/,
  );
  assert.match(
    dts,
    /readonly pair: ColType<TTuple<readonly \[ColType<TInt<32, true>, false>, ColType<TStr, false>\]>, false>;/,
  );

  // L-09: pruneHashes() validates non-array inputs and non-string deployedHashes elements with E-TYPE
  for (const bad of [null, undefined, {}, "abc", 123]) {
    assert.equal(refusal(() => pruneHashes(bad as never, [])).code, "E-TYPE");
    assert.equal(refusal(() => pruneHashes([sealed.manifest], bad as never)).code, "E-TYPE");
  }
  assert.equal(refusal(() => pruneHashes([sealed.manifest], [123 as never])).code, "E-TYPE");
  assert.equal(refusal(() => pruneHashes([sealed.manifest], [null as never])).code, "E-TYPE");
});

test("§12.2, §12.4, L10, L11 [fixture]: nextjs-sealed-gateway and cloudflare-worker examples emit and verify endpoints.sig instead of manifest.sig (#670: H-40)", async () => {
  const rootDir = resolve(import.meta.dirname, "..");
  const indexUrl = pathToFileURL(join(rootDir, "src/index.ts")).href;
  const sealUrl = pathToFileURL(join(rootDir, "src/seal.ts")).href;
  const sealedUrl = pathToFileURL(join(rootDir, "src/sealed.ts")).href;
  const rewriteExampleImports = (src: string): string =>
    src
      .replaceAll('"@chdf/chdf/sealed"', JSON.stringify(sealedUrl))
      .replaceAll('"@chdf/chdf/seal"', JSON.stringify(sealUrl))
      .replaceAll('"@chdf/chdf"', JSON.stringify(indexUrl));

  const wranglerToml = readFileSync(join(rootDir, "examples/cloudflare-worker/wrangler.toml"), "utf8");
  assert.match(wranglerToml, /\bSEALED_ENDPOINTS_SIG\b/);
  assert.doesNotMatch(wranglerToml, /\bSEALED_MANIFEST_SIG\b/);

  const workDir = mkdtempSync(join(tmpdir(), "chdf-ex-sig-670-"));
  try {
    const sealCopy = join(workDir, "seal.ts");
    const routeCopy = join(workDir, "route.ts");
    const workerCopy = join(workDir, "worker.ts");
    writeFileSync(sealCopy, rewriteExampleImports(readFileSync(join(rootDir, "examples/nextjs-sealed-gateway/seal.ts"), "utf8")), "utf8");
    writeFileSync(routeCopy, rewriteExampleImports(readFileSync(join(rootDir, "examples/nextjs-sealed-gateway/route.ts"), "utf8")), "utf8");
    writeFileSync(workerCopy, rewriteExampleImports(readFileSync(join(rootDir, "examples/cloudflare-worker/worker.ts"), "utf8")), "utf8");

    const signKey = "example-gateway-secret-670";
    execFileSync(process.execPath, [sealCopy], {
      cwd: workDir,
      env: { ...process.env, CHDF_SEAL_KEY: signKey },
      encoding: "utf8",
    });

    assert.equal(existsSync(join(workDir, "manifest.json")), true);
    assert.equal(existsSync(join(workDir, "endpoints.json")), true);
    assert.equal(existsSync(join(workDir, "manifest.sig")), true);
    assert.equal(existsSync(join(workDir, "endpoints.sig")), true);

    const endpointsJson = readFileSync(join(workDir, "endpoints.json"), "utf8");
    const manifestSigJson = readFileSync(join(workDir, "manifest.sig"), "utf8");
    const endpointsSigJson = readFileSync(join(workDir, "endpoints.sig"), "utf8");
    assert.notEqual(endpointsSigJson, manifestSigJson);

    // 1. Next.js sealed gateway route verifies endpoints.sig and rejects manifest.sig with E-MANIFEST
    const routeMod = (await import(pathToFileURL(routeCopy).href)) as {
      createNextSealedRoute(config: {
        readonly endpoints: string;
        readonly signature?: string;
        readonly verifyKey?: string;
        readonly clickhouseUrl: string;
        readonly verifySessionToken: (token: string) => Promise<{ readonly tenantId: string } | null>;
      }): { GET(req: Request): Promise<Response>; POST(req: Request): Promise<Response> };
    };
    const nextRoute = routeMod.createNextSealedRoute({
      endpoints: endpointsJson,
      signature: endpointsSigJson,
      verifyKey: signKey,
      clickhouseUrl: "https://ch.internal.invalid",
      verifySessionToken: async () => null,
    });
    const unauthResp = await nextRoute.GET(new Request("https://app.example/api/chdf/q/missing"));
    assert.equal(unauthResp.status, 404);

    const badNextErr = refusal(() =>
      routeMod.createNextSealedRoute({
        endpoints: endpointsJson,
        signature: manifestSigJson,
        verifyKey: signKey,
        clickhouseUrl: "https://ch.internal.invalid",
        verifySessionToken: async () => null,
      }),
    );
    assert.equal(badNextErr.code, "E-MANIFEST");

    // 2. Cloudflare Worker verifies SEALED_ENDPOINTS_SIG (endpoints.sig), rejects manifest.sig, and fails closed if key set without sig
    const workerMod = (await import(pathToFileURL(workerCopy).href)) as {
      default: {
        fetch(
          request: Request,
          env: {
            readonly CLICKHOUSE_URL: string;
            readonly SEALED_ENDPOINTS_JSON: string;
            readonly SEALED_ENDPOINTS_SIG?: string;
            readonly CHDF_SEAL_VERIFY_KEY?: string;
            readonly API_SHARED_SECRET?: string;
          },
        ): Promise<Response>;
      };
    };
    const workerResp = await workerMod.default.fetch(new Request("https://worker.example/api/chdf/q/missing"), {
      CLICKHOUSE_URL: "https://ch.internal.invalid",
      SEALED_ENDPOINTS_JSON: endpointsJson,
      SEALED_ENDPOINTS_SIG: endpointsSigJson,
      CHDF_SEAL_VERIFY_KEY: signKey,
    });
    assert.equal(workerResp.status, 404);

    const badWorkerErr = await refusalAsync(() =>
      workerMod.default.fetch(new Request("https://worker.example/api/chdf/q/missing"), {
        CLICKHOUSE_URL: "https://ch.internal.invalid",
        SEALED_ENDPOINTS_JSON: endpointsJson,
        SEALED_ENDPOINTS_SIG: manifestSigJson,
        CHDF_SEAL_VERIFY_KEY: signKey,
      }),
    );
    assert.equal(badWorkerErr.code, "E-MANIFEST");

    const missingSigWorkerErr = await refusalAsync(() =>
      workerMod.default.fetch(new Request("https://worker.example/api/chdf/q/missing"), {
        CLICKHOUSE_URL: "https://ch.internal.invalid",
        SEALED_ENDPOINTS_JSON: endpointsJson,
        CHDF_SEAL_VERIFY_KEY: signKey,
      }),
    );
    assert.equal(missingSigWorkerErr.code, "E-MANIFEST");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("L8, L10, L11 [fixture]: #675 (decision 0227) serverParams / serverOnly client omission, non-spoofable authorize() override, SealedAuthorizeResult vary/cache, and tenant-isolated gateway LRU cache", async () => {
  const events = tableRef("app", "events", {
    id: t.UInt32,
    tenant: t.String,
    region: t.String,
    status: t.Enum("open", "closed"),
    label: t.String,
  });
  const q = events
    .filter((r) => [
      r.tenant.eq(param("tenant")),
      r.region.eq(param.optional("region")),
      r.status.eq(param("status")),
    ])
    .select("id", "label")
    .cached("2m");

  // 1. seal() validation for serverParams
  assert.equal(refusal(() => seal({ q }, { target: "handlers", serverParams: ["tenant"] })).code, "E-CAPABILITY");
  assert.equal(refusal(() => seal({ q }, { target: "endpoints", serverParams: ["missingParam"] })).code, "E-PARAM");
  assert.equal(refusal(() => seal({ q }, { target: "endpoints", serverParams: [""] })).code, "E-NAME");
  assert.equal(
    refusal(() =>
      seal(
        { q },
        {
          target: "endpoints",
          serverParams: ["tenant"],
          parameterOptions: { q: { tenant: events.distinctValues("tenant") } },
        },
      ),
    ).code,
    "E-TYPE",
  );

  // 2. Seal with required + optional serverParams and verify manifest, endpoints, hash tamper, and generated types
  const sealed = seal({ q }, { target: "endpoints", serverParams: ["tenant", "region"] });
  const verified = verifyManifest(sealed.manifest);
  const entry = verified.queries[0]!;
  assert.equal(entry.parameters.find((p) => p.name === "tenant")?.serverOnly, true);
  assert.equal(entry.parameters.find((p) => p.name === "region")?.serverOnly, true);
  assert.equal(entry.parameters.find((p) => p.name === "status")?.serverOnly, undefined);
  assert.equal(sealed.endpoints![0]!.parameters.find((p) => p.name === "tenant")?.serverOnly, true);

  // Tampering with serverOnly breaks SHA-256 endpoint hash; serverOnly on non-endpoints manifest is rejected
  const tamperedEp = JSON.parse(sealed.serverArtifact) as Record<string, unknown>[];
  const epParams = tamperedEp[0]!["parameters"] as Record<string, unknown>[];
  delete epParams[0]!["serverOnly"];
  assert.equal(refusal(() => createSealedHandler(tamperedEp as never, { url: "https://ch.invalid", authorize: () => ({}) })).code, "E-IR");

  const nonEpManifest = { ...sealed.manifest, target: "handlers" as const };
  assert.equal(refusal(() => verifyManifest(nonEpManifest)).code, "E-IR");

  // searchParam targeting a serverOnly param is rejected by verifyManifest
  const badSearchManifest = {
    ...sealed.manifest,
    queries: [{ ...entry, searchParam: "tenant" }],
  };
  assert.equal(refusal(() => verifyManifest(badSearchManifest)).code, "E-IR");

  // sealedTypesOf() omits serverOnly params so TS callers never pass dummy tenant values
  const dts = sealedTypesOf(verified, "TenantQueries", "@chdf/chdf");
  assert.match(dts, /readonly status: "open" \| "closed";/);
  assert.doesNotMatch(dts, /\btenant\b/);
  assert.doesNotMatch(dts, /\bregion\b/);

  // 3. bindSealedParams + createSealedClient omit serverOnly params from client requirements and wire payload, and reject client spoofing
  const call = bindSealedParams(entry, { status: "open" });
  assert.deepEqual(call.params.map((p) => p.name), ["status"]);
  assert.equal(refusal(() => bindSealedParams(entry, { tenant: "evil", status: "open" })).code, "E-PARAM");
  assert.equal(refusal(() => bindSealedParams(entry, { region: "eu", status: "open" })).code, "E-PARAM");

  // 4. createSealedHandler requires authorize when any endpoint declares serverOnly params
  assert.equal(refusal(() => createSealedHandler(sealed.endpoints!, { url: "https://ch.invalid" })).code, "E-TYPE");

  // 5. End-to-end gateway: structured SealedAuthorizeResult, non-spoofable override, tenant-isolated LRU cache, Vary, no-store
  const chCalls: { url: string; body: string }[] = [];
  const auditErrors: { status?: number; error?: unknown }[] = [];
  const handler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.internal.invalid",
    cache: { maxEntries: 8, maxBytes: 1_048_576 },
    onError: (ev) => auditErrors.push({ status: ev.status, error: ev.error }),
    authorize: (req) => {
      const key = req.headers.get("x-api-key");
      if (key === "key-a") return { params: { tenant: "acme" }, vary: ["X-API-Key"], cache: "private" };
      if (key === "key-b") return { params: { tenant: "beta", region: "us" }, vary: ["X-API-Key"] };
      if (key === "key-nostore") return { params: { tenant: "gamma" }, vary: ["X-API-Key"], cache: "no-store" };
      if (key === "key-missing") return { vary: ["X-API-Key"] };
      if (key === "key-undef") return undefined;
      if (key === "key-bad-vary") return { params: { tenant: "acme" }, vary: ["Bad\r\nHeader"] };
      if (key === "key-bad-cache") return { params: { tenant: "acme" }, cache: "public" as never };
      return new Response("forbidden", { status: 403 });
    },
    fetch: (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      chCalls.push({ url, body });
      const u = new URL(url);
      const tVal = u.searchParams.get("param_tenant") ?? "none";
      const rFlag = u.searchParams.get("param__chdf_set_region") ?? "missing";
      const rVal = u.searchParams.get("param_region") ?? "";
      return new Response(
        makeRowBinaryTwoCols([{ id: chCalls.length, label: `${tVal}:${rFlag}:${rVal}` }]),
        { status: 200, headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } },
      );
    }) as typeof globalThis.fetch,
  });

  // Client round-trip WITHOUT dummy tenant param (using GET so gateway LRU cache applies)
  const sentUrls: string[] = [];
  const makeClient = (apiKey: string) =>
    createSealedClient(verified, {
      url: "https://gw.example",
      method: "GET",
      arrow: false,
      cache: false,
      headers: { "X-API-Key": apiKey },
      fetch: (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        sentUrls.push(req.url);
        return handler(req);
      }) as typeof globalThis.fetch,
    });

  const clientA = makeClient("key-a");
  const clientB = makeClient("key-b");
  const resA1 = await clientA.run("q", { status: "open" });
  assert.equal(resA1.col("label").get(0), "acme:0:");
  assert.equal(sentUrls[0]!.includes("tenant"), false, "client must never send dummy tenant param");
  assert.equal(sentUrls[0]!.includes("region"), false, "client must never send optional serverOnly param");
  assert.equal(chCalls.length, 1);

  // Tenant B calls exact same URL with zero client tenant params -> isolated cache miss!
  const resB1 = await clientB.run("q", { status: "open" });
  assert.equal(resB1.col("label").get(0), "beta:1:us");
  assert.equal(chCalls.length, 2, "tenant B must never collide with tenant A's gateway cache");

  // Repeat calls for A and B hit gateway LRU cache without touching ClickHouse!
  const resA2 = await clientA.run("q", { status: "open" });
  const resB2 = await clientB.run("q", { status: "open" });
  assert.equal(resA2.col("label").get(0), "acme:0:");
  assert.equal(resB2.col("label").get(0), "beta:1:us");
  assert.equal(chCalls.length, 2, "repeat tenant GETs must serve from gateway LRU cache");

  // Verify Vary, Cache-Control, and x-chdf-cache headers on direct gateway calls (including spoofing attempts!)
  const route = sealed.endpoints![0]!.route;
  const rSpoof = await handler(
    new Request(`https://gw.example${route}?status=open&tenant=evil&param__chdf_set_region=1&region=eu`, {
      method: "GET",
      headers: { "X-API-Key": "key-a", accept: "application/octet-stream" },
    }),
  );
  assert.equal(rSpoof.status, 200);
  assert.equal(rSpoof.headers.get("x-chdf-cache"), "hit");
  assert.equal(rSpoof.headers.get("cache-control"), "private, max-age=120");
  assert.equal(rSpoof.headers.get("vary"), "Accept, Authorization, Cookie, X-API-Key");
  assert.equal(chCalls.length, 2, "spoofed tenant/region query params must be ignored and map to tenant A");

  // POST JSON spoofing attempt also overridden cleanly
  const rPostSpoof = await handler(
    new Request(`https://gw.example${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-Key": "key-a" },
      body: JSON.stringify({ tenant: "evil", region: "eu", status: "open" }),
    }),
  );
  assert.equal(rPostSpoof.status, 200);
  assert.equal(chCalls.length, 3);
  assert.equal(new URL(chCalls[2]!.url).searchParams.get("param_tenant"), "acme");
  assert.equal(new URL(chCalls[2]!.url).searchParams.get("param__chdf_set_region"), "0");

  // cache: "no-store" bypasses gateway cache and sets Cache-Control: no-store
  const rNs1 = await handler(
    new Request(`https://gw.example${route}?status=open`, { headers: { "X-API-Key": "key-nostore" } }),
  );
  const rNs2 = await handler(
    new Request(`https://gw.example${route}?status=open`, { headers: { "X-API-Key": "key-nostore" } }),
  );
  assert.equal(rNs1.status, 200);
  assert.equal(rNs1.headers.get("cache-control"), "no-store");
  assert.equal(rNs1.headers.get("x-chdf-cache"), null);
  assert.equal(rNs2.status, 200);
  assert.equal(chCalls.length, 5, 'authorize().cache: "no-store" must bypass gateway LRU cache');

  // Missing required serverOnly param or invalid authorize() metadata fails closed with 500 E-INTERNAL + onError
  const beforeFailCalls = chCalls.length;
  for (const key of ["key-missing", "key-undef", "key-bad-vary", "key-bad-cache"]) {
    const beforeErrs = auditErrors.length;
    const rFail = await handler(new Request(`https://gw.example${route}?status=open`, { headers: { "X-API-Key": key } }));
    assert.equal(rFail.status, 500, `expected 500 for ${key}`);
    assert.equal(((await rFail.json()) as { code: string }).code, "E-INTERNAL");
    assert.equal(auditErrors.length, beforeErrs + 1, `onError must fire for ${key}`);
  }
  assert.equal(chCalls.length, beforeFailCalls, "failed serverOnly authorize() must never contact ClickHouse");

  // Query declaring a literal `cache` parameter does NOT collide with flat authorize() return
  const qWithCacheParam = tableRef("app", "flags", { id: t.UInt32, cache: t.Bool, label: t.String })
    .filter((r) => r.cache.eq(param("cache")))
    .select("id", "label");
  const sealedCacheParam = seal({ qWithCacheParam }, { target: "endpoints" });
  let seenCacheParam: string | null = null;
  const cacheParamHandler = createSealedHandler(sealedCacheParam.endpoints!, {
    url: "https://ch.internal.invalid",
    authorize: () => ({ cache: true }),
    fetch: (async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenCacheParam = new URL(url).searchParams.get("param_cache");
      return new Response(makeRowBinaryTwoCols([{ id: 1, label: "ok" }]), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  const rCacheParam = await cacheParamHandler(new Request(`https://gw.example${sealedCacheParam.endpoints![0]!.route}`));
  assert.equal(rCacheParam.status, 200);
  assert.equal(seenCacheParam, "true");
});

test("L10, L11 [fixture]: #675 (decision 0227) SealedClient.scalar() supports options-first, column-first, and strict mode parity with Frame.scalar()", async () => {
  const items = tableRef("app", "items", { id: t.UInt32, label: t.String, strict: t.Bool });
  const total = items.agg(() => ({ n: count() }));
  const multi = items.select("id", "label");
  const byId = items.filter((r) => r.id.eq(param("id"))).select("id", "label");
  const byStrictParam = items.filter((r) => r.strict.eq(param("strict"))).agg(() => ({ n: count() }));

  const sealed = seal({ total, multi, byId, byStrictParam }, { target: "endpoints" });
  const routeByAlias = new Map(sealed.endpoints!.map((e) => [e.alias, e.route] as const));
  let mode: "one" | "empty" | "two" = "one";
  let lastUrl = "";
  const makeCountRb = (vals: bigint[]) => {
    const chunks: Uint8Array[] = [new Uint8Array([1, 1, 0x6e, 6, 0x55, 0x49, 0x6e, 0x74, 0x36, 0x34])];
    for (const v of vals) {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, v, true);
      chunks.push(b);
    }
    const len = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(len);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  };

  const client = createSealedClient(sealed.manifest, {
    url: "https://gw.example",
    arrow: false,
    cache: false,
    fetch: (async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      lastUrl = url;
      const pathname = new URL(url).pathname;
      if (pathname === routeByAlias.get("total") || pathname === routeByAlias.get("byStrictParam")) {
        const vals = mode === "one" ? [42n] : mode === "empty" ? [] : [42n, 99n];
        return new Response(makeCountRb(vals), { status: 200 });
      }
      const rows = mode === "one"
        ? [{ id: 7, label: "alpha" }]
        : mode === "empty"
          ? []
          : [{ id: 7, label: "alpha" }, { id: 8, label: "beta" }];
      return new Response(makeRowBinaryTwoCols(rows), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  // Options-first strict & non-strict on 0-param single-column query
  mode = "one";
  assert.equal(await client.scalar("total", { strict: true }), 42n);
  assert.equal(await client.scalar("total", { strict: false }), 42n);
  mode = "empty";
  assert.equal(await client.scalar("total", { strict: false }), null);
  assert.equal((await refusalAsync(() => client.scalar("total", { strict: true }))).code, "E-LAW");
  mode = "two";
  assert.equal(await client.scalar("total", { strict: false }), 42n);
  assert.equal((await refusalAsync(() => client.scalar("total", { strict: true }))).code, "E-LAW");

  // Column-first and options-first with column on multi-column query
  mode = "one";
  assert.equal(await client.scalar("multi", "label"), "alpha");
  assert.equal(await client.scalar("multi", "label", { strict: true }), "alpha");
  assert.equal(await client.scalar("multi", { column: "label", strict: true }), "alpha");
  assert.equal((await refusalAsync(() => client.scalar("multi", "label", { column: "id" } as never))).code, "E-TYPE");
  mode = "empty";
  assert.equal(await client.scalar("multi", "label"), null);
  assert.equal((await refusalAsync(() => client.scalar("multi", "label", { strict: true }))).code, "E-LAW");

  // Parameterized query via options-first { params } and column-first + { params }
  mode = "one";
  assert.equal(await client.scalar("byId", { column: "label", strict: true, params: { id: 7 } }), "alpha");
  assert.match(lastUrl, /param_id=7/);
  assert.equal(await client.scalar("byId", "label", { strict: true, params: { id: 7 } }), "alpha");

  // Query declaring a literal `strict` param binds the param (not options-first strict mode)
  mode = "empty";
  assert.equal(await client.scalar("byStrictParam", { strict: true }), null);
  assert.match(lastUrl, /param_strict=true/);

  // Unknown key on 0-param query still fails with E-PARAM
  assert.equal((await refusalAsync(() => client.scalar("total", { unknownOpt: 1 } as never))).code, "E-PARAM");
});

test("L8, L11 [fixture]: #675 (decision 0227) seal() permits credential-safe namedCollection and iamRole external sources without allowRaw while refusing inline secrets and raw SQL", () => {
  const columns = { id: t.UInt32, label: t.String };
  const safeQueries = {
    s3Nc: s3({ namedCollection: "lake_s3", columns }).select("id", "label"),
    s3Iam: s3({ url: "https://bucket.s3.amazonaws.com/data.parquet", auth: { kind: "iamRole", roleArn: "arn:aws:iam::123456789012:role/chdf" }, columns }).select("id", "label"),
    r2Nc: r2({ accountId: "acct1234", bucket: "lake", key: "events/*.parquet", namedCollection: "r2_nc", columns }).select("id", "label"),
    pgNc: postgres({ namedCollection: "pg_nc", table: "users", columns }).select("id", "label"),
    myNc: mysql({ namedCollection: "my_nc", table: "users", columns }).select("id", "label"),
    iceNc: iceberg({ namedCollection: "ice_nc", columns }).select("id", "label"),
    iceIam: iceberg({ url: "https://bucket.s3.amazonaws.com/iceberg/", auth: { kind: "iamRole", roleArn: "arn:aws:iam::123456789012:role/chdf" }, columns }).select("id", "label"),
    dlNc: deltaLake({ namedCollection: "dl_nc", columns }).select("id", "label"),
    s3Tbl: s3Tables({ database: "lake", namespace: "analytics", table: "events", enableTableNamespaces: true, columns }).select("id", "label"),
  };

  // All credential-safe sources seal cleanly with default allowRaw: false!
  const sealed = seal(safeQueries, { target: "endpoints" });
  assert.equal(sealed.manifest.queries.length, Object.keys(safeQueries).length);

  // Inline static keys are still refused without allowUnsafeStaticKeys + allowRaw
  const qStatic = s3({
    url: "https://bucket.s3.amazonaws.com/data.parquet",
    auth: { kind: "staticKeys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    columns,
  }).select("id");
  assert.equal(refusal(() => seal({ qStatic }, { target: "endpoints" })).code, "E-IR");
  assert.equal(refusal(() => seal({ qStatic }, { target: "endpoints", allowRaw: true })).code, "E-IR");

  // iamRole with sensitive Authorization header is still refused!
  const qHeaderSecret = s3({
    url: "https://bucket.s3.amazonaws.com/data.parquet",
    auth: { kind: "iamRole", roleArn: "arn:aws:iam::123456789012:role/chdf" },
    extraHeaders: { Authorization: "Bearer super-secret-token" },
    columns,
  }).select("id");
  assert.equal(refusal(() => seal({ qHeaderSecret }, { target: "endpoints" })).code, "E-IR");

  // Inline postgres / mysql passwords are still refused without allowRaw
  const qPgInline = postgres({ host: "127.0.0.1:5432", database: "app", table: "users", user: "u", password: "secret", columns }).select("id");
  const qMyInline = mysql({ host: "127.0.0.1:3306", database: "app", table: "users", user: "u", password: "secret", columns }).select("id");
  assert.equal(refusal(() => seal({ qPgInline }, { target: "endpoints" })).code, "E-IR");
  assert.equal(refusal(() => seal({ qMyInline }, { target: "endpoints" })).code, "E-IR");

  // nosign s3 still requires allowRaw (not credential-managed)
  const qNosign = s3({ url: "https://bucket.s3.amazonaws.com/public.parquet", auth: { kind: "nosign" }, columns }).select("id");
  assert.equal(refusal(() => seal({ qNosign }, { target: "endpoints" })).code, "E-IR");

  // Safe namedCollection source combined with arbitrary raw sql`...` is STILL refused!
  const qSafePlusRaw = s3({ namedCollection: "lake_s3", columns })
    .assign(() => ({ x: sql`1 + 1`.as(t.Int32) }))
    .select("id", "x");
  assert.equal(refusal(() => seal({ qSafePlusRaw }, { target: "endpoints" })).code, "E-IR");
});

test("L4, L8, L11 [fixture]: #675 (decision 0227) seal({ target: 'handlers', format: 'negotiated' }) emits Accept-header ArrowStream + RowBinary rules and transport negotiates both", async () => {
  const tbl = tableRef("app", "events", { id: t.UInt32, label: t.String });
  const q = tbl.select("id", "label");

  const neg = seal({ q }, { target: "handlers", format: "negotiated" });
  const xml = neg.serverArtifact;
  const rules = xml.match(/<rule>[\s\S]*?<\/rule>/g) ?? [];
  assert.equal(rules.length, 2, "negotiated handlers target must emit two ordered <rule> blocks per route");
  assert.match(rules[0]!, /<headers>\s*<Accept>regex:\(\?i\)\.\*application\/vnd\\\.apache\\\.arrow\\\.stream\.\*<\/Accept>\s*<\/headers>/);
  assert.match(rules[0]!, /FORMAT ArrowStream/);
  assert.doesNotMatch(rules[0]!, /<content_type>/, "predefined_query_handler must not emit unsupported <content_type>");
  assert.doesNotMatch(rules[1]!, /<headers>/, "fallback RowBinary rule must match requests without Arrow Accept");
  assert.match(rules[1]!, /FORMAT RowBinaryWithNamesAndTypes/);

  // Explicit single formats remain single-rule
  const rbOnly = seal({ q }, { target: "handlers", format: "row_binary" });
  assert.equal((rbOnly.serverArtifact.match(/<rule>/g) ?? []).length, 1);
  assert.match(rbOnly.serverArtifact, /FORMAT RowBinaryWithNamesAndTypes/);
  const arrowOnly = seal({ q }, { target: "handlers", format: "arrow" });
  assert.equal((arrowOnly.serverArtifact.match(/<rule>/g) ?? []).length, 1);
  assert.match(arrowOnly.serverArtifact, /FORMAT ArrowStream/);

  // Simulate ClickHouse <http_handlers> rule dispatch matching the emitted Accept regex
  const arrowAcceptRe = /application\/vnd\.apache\.arrow\.stream/i;
  const arrowTable = fromRows([{ id: 1, label: "arrow_row" }], { columns: { id: t.UInt32, label: t.String } });
  const arrowBytes = encodeArrowStream(arrowTable) as Uint8Array<ArrayBuffer>;
  const rbBytes = makeRowBinaryTwoCols([{ id: 2, label: "rb_row" }]);
  const seenAccepts: (string | undefined)[] = [];
  const dispatchFetch = (async (_input: unknown, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    const accept = hdrs["accept"];
    seenAccepts.push(accept);
    if (accept && arrowAcceptRe.test(accept)) {
      return new Response(arrowBytes, {
        status: 200,
        headers: { "content-type": "application/vnd.apache.arrow.stream", "x-clickhouse-format": "ArrowStream" },
      });
    }
    return new Response(rbBytes, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
    });
  }) as typeof globalThis.fetch;

  // Arrow-enabled client negotiates ArrowStream via Accept header
  const arrowClient = createSealedClient(neg.manifest, { url: "https://ch.handlers.invalid", fetch: dispatchFetch });
  const tArrow = await arrowClient.run("q");
  assert.equal(tArrow.col("label").get(0), "arrow_row");
  assert.equal(seenAccepts[0], "application/vnd.apache.arrow.stream, application/octet-stream");

  // arrow: false client omits Accept and falls through to the RowBinary rule
  const rbClient = createSealedClient(neg.manifest, { url: "https://ch.handlers.invalid", arrow: false, fetch: dispatchFetch });
  const tRb = await rbClient.run("q");
  assert.equal(tRb.col("label").get(0), "rb_row");
  assert.equal(seenAccepts[1], undefined);
});

test("L8, L11 [fixture]: #675 (decision 0227) createSealedHandler() redacts ClickHouse sorting-key advice from external HTTP 413 E-BUDGET responses while passing full ChdfError to onError", async () => {
  const tbl = tableRef("app", "events", { id: t.UInt32, label: t.String });
  const q = tbl.select("id", "label").cached("2m");
  const sealed = seal({ q }, { target: "endpoints" });
  const route = sealed.endpoints![0]!.route;

  const auditErrors: { status: number | undefined; error: unknown }[] = [];
  const handler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.internal.invalid",
    maxBodyBytes: 32,
    maxResponseBytes: 64,
    cacheableGet: true,
    onError: (ev) => auditErrors.push({ status: ev.status, error: ev.error }),
    fetch: (async () =>
      new Response(new Uint8Array(128), {
        status: 200,
        headers: { "content-length": "128" },
      })) as typeof globalThis.fetch,
  });

  const assertRedacted413 = async (res: Response, expectedSubstr: string): Promise<void> => {
    assert.equal(res.status, 413);
    const body = (await res.json()) as { code: string; message: string };
    assert.equal(body.code, "E-BUDGET");
    assert.ok(body.message.includes(expectedSubstr), `expected ${expectedSubstr} in ${body.message}`);
    assert.doesNotMatch(body.message, /sorting-key|Filter on|ClickHouse/i, `413 leaked internal advice: ${body.message}`);
    const lastErr = auditErrors.at(-1);
    assert.ok(lastErr !== undefined);
    assert.equal(lastErr.status, 413);
    assert.ok(lastErr.error instanceof ChdfError);
    assert.equal(lastErr.error.code, "E-BUDGET");
    assert.equal(lastErr.error.httpStatus, 413);
    assert.ok(lastErr.error.suggestion.length > 0, "server-side onError must still receive full ChdfError details");
  };

  // 1. maxBodyBytes via JSON Content-Length pre-check
  await assertRedacted413(
    await handler(
      new Request(`https://gw.example${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "500" },
        body: "{}",
      }),
    ),
    "Request body exceeds maximum size of 32 bytes.",
  );

  // 2. maxBodyBytes via empty Content-Type Content-Length pre-check
  await assertRedacted413(
    await handler(
      new Request(`https://gw.example${route}`, {
        method: "POST",
        headers: { "content-length": "500" },
      }),
    ),
    "Request body exceeds maximum size of 32 bytes.",
  );

  // 3. maxBodyBytes via streaming chunk overflow (no Content-Length)
  const bigBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(`{"a":"${"x".repeat(40)}"}`));
      ctrl.close();
    },
  });
  await assertRedacted413(
    await handler(
      new Request(`https://gw.example${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bigBody,
        duplex: "half",
      } as RequestInit),
    ),
    "Request body exceeds maximum size of 32 bytes.",
  );

  // 4. maxResponseBytes via cacheableGet Content-Length overflow
  await assertRedacted413(
    await handler(new Request(`https://gw.example${route}`, { method: "GET" })),
    "Buffered response exceeds maximum size of 64 bytes.",
  );
});

test("§12.2 [fixture]: (decision 0225, #673) SealedClient.scalar({ strict: true }) returns actionable E-LAW suggestions for 0-row and multi-row results", async () => {
  const tbl = tableRef("app", "items", { id: t.UInt32 });
  const q = tbl.select("id");
  const sealed = seal({ q }, { target: "endpoints" });

  const makePayload = (ids: readonly number[]): Uint8Array => {
    const enc = new TextEncoder();
    const nameB = enc.encode("id");
    const typeB = enc.encode("UInt32");
    const buf = new Uint8Array(1 + 1 + nameB.length + 1 + typeB.length + ids.length * 4);
    let off = 0;
    buf[off++] = 1;
    buf[off++] = nameB.length;
    buf.set(nameB, off); off += nameB.length;
    buf[off++] = typeB.length;
    buf.set(typeB, off); off += typeB.length;
    const view = new DataView(buf.buffer);
    for (const id of ids) {
      view.setUint32(off, id, true);
      off += 4;
    }
    return buf;
  };

  let nextPayload: Uint8Array = makePayload([]);
  const client = createSealedClient(sealed.manifest, {
    url: "https://sealed.example.invalid",
    arrow: false,
    retry: false,
    fetch: (async () => new Response(nextPayload as Uint8Array<ArrayBuffer>, { status: 200 })) as typeof globalThis.fetch,
  });

  // 0 rows -> E-LAW with suggestion
  const zeroErr = await refusalAsync(() => client.scalar("q", {}, { strict: true }));
  assert.equal(zeroErr.code, "E-LAW");
  assert.match(zeroErr.suggestion, /strict: true/);

  // >1 rows -> E-LAW with suggestion mentioning .limit(1) and scalar() without strict: true
  nextPayload = makePayload([1, 2]);
  const multiErr = await refusalAsync(() => client.scalar("q", {}, { strict: true }));
  assert.equal(multiErr.code, "E-LAW");
  assert.match(multiErr.suggestion, /\.limit\(1\)/);
  assert.match(multiErr.suggestion, /strict: true/);

  // 1 row -> succeeds
  nextPayload = makePayload([7]);
  assert.equal(await client.scalar("q", {}, { strict: true }), 7);
});

test("L8, L10, S8 [fixture]: #659 sealedTypesOf() preserves TMap value nullability and nested Array parameter types, and bindSealedParams() validates 2D/nullable arrays", () => {
  const tbl = tableRef("mkt", "nested_659", {
    id: t.Int32,
    m: t.Map(t.String, t.Nullable(t.Int32)),
    mat: t.Array(t.Array(t.Int32)),
  });
  const q = tbl
    .filter((r) => r.mat.eq(param("mat", t.Array(t.Array(t.Int32)))))
    .select((r) => ({ id: r.id, m: r.m, vals: r.m.map.values() }));
  const sealed = seal({ q }, { target: "endpoints" });
  const dts = sealedTypesOf(sealed.manifest, "Nested659", "@chdf/chdf");
  assert.match(dts, /readonly m: ColType<TMap<TStr, TInt<32, true>, true>, false>/);
  assert.match(dts, /readonly vals: ColType<TArray<TInt<32, true>, true>, false>/);
  assert.match(dts, /readonly mat: readonly \(readonly \(number \| bigint\)\[\]\)\[\]/);

  const entry = sealed.manifest.queries[0]!;
  const call = bindSealedParams(entry, { mat: [[1, 2], [3]] });
  assert.deepEqual(call.params, [{ name: "mat", type: "Array(Array(Int32))", value: [["1", "2"], ["3"]] }]);
  assert.throws(() => bindSealedParams(entry, { mat: [1, 2] as never }), { code: "E-TYPE" });
});

test("L8, L11 [fixture]: #703 createSealedHandler() partitions gwCache by authVary and credentialed Authorization/Cookie headers", async () => {
  const tbl = tableRef("app", "prices_703", { id: t.UInt32, label: t.String });
  const q = tbl.select("id", "label").cached("2m");
  const sealed = seal({ q }, { target: "endpoints" });
  const route = sealed.endpoints![0]!.route;

  // 1. authorize().vary header values (including absent vs empty "", and case-insensitive/deduplicated/sorted normalization)
  let varyCalls = 0;
  let varyList: readonly string[] = ["X-Currency"];
  const varyHandler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.internal.invalid",
    cache: { maxEntries: 16, maxBytes: 1_048_576 },
    authorize: () => ({ vary: varyList }),
    fetch: (async (_input, _init) => {
      varyCalls += 1;
      return new Response(
        makeRowBinaryTwoCols([{ id: varyCalls, label: `c-${varyCalls}` }]),
        { status: 200, headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } },
      );
    }) as typeof globalThis.fetch,
  });

  const getBody = async (res: Response): Promise<string> => new TextDecoder().decode(await res.arrayBuffer());

  // USD vs EUR -> independent entries and distinct responses
  const rUsd1 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "X-Currency": "USD" } }));
  const rEur1 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "X-Currency": "EUR" } }));
  assert.equal(rUsd1.status, 200);
  assert.equal(rEur1.status, 200);
  assert.equal(rUsd1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rEur1.headers.get("x-chdf-cache"), "miss");
  assert.equal(varyCalls, 2);
  const usdBody = await getBody(rUsd1);
  const eurBody = await getBody(rEur1);
  assert.notEqual(usdBody, eurBody);

  // Repeat USD and EUR hit their respective cache entries
  const rUsd2 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "x-currency": "USD" } }));
  const rEur2 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "X-CURRENCY": "EUR" } }));
  assert.equal(rUsd2.headers.get("x-chdf-cache"), "hit");
  assert.equal(rEur2.headers.get("x-chdf-cache"), "hit");
  assert.equal(await getBody(rUsd2), usdBody);
  assert.equal(await getBody(rEur2), eurBody);
  assert.equal(varyCalls, 2);

  // Absent X-Currency (null) vs empty X-Currency ("") must NOT collide with each other or with USD/EUR
  const rAbsent1 = await varyHandler(new Request(`https://gw.example${route}`));
  const rEmpty1 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "X-Currency": "" } }));
  assert.equal(rAbsent1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rEmpty1.headers.get("x-chdf-cache"), "miss");
  assert.equal(varyCalls, 4);
  const absentBody = await getBody(rAbsent1);
  const emptyBody = await getBody(rEmpty1);
  assert.notEqual(absentBody, emptyBody);
  assert.notEqual(absentBody, usdBody);
  assert.notEqual(emptyBody, usdBody);

  const rAbsent2 = await varyHandler(new Request(`https://gw.example${route}`));
  const rEmpty2 = await varyHandler(new Request(`https://gw.example${route}`, { headers: { "X-Currency": "" } }));
  assert.equal(rAbsent2.headers.get("x-chdf-cache"), "hit");
  assert.equal(rEmpty2.headers.get("x-chdf-cache"), "hit");
  assert.equal(await getBody(rAbsent2), absentBody);
  assert.equal(await getBody(rEmpty2), emptyBody);
  assert.equal(varyCalls, 4);

  // Case-insensitive, deduplicated, deterministically sorted vary header lists share cache entry
  varyList = ["X-Region", "X-Currency", "x-currency"];
  const rNorm1 = await varyHandler(
    new Request(`https://gw.example${route}`, { headers: { "X-Currency": "GBP", "X-Region": "eu" } }),
  );
  assert.equal(rNorm1.headers.get("x-chdf-cache"), "miss");
  const normBody = await getBody(rNorm1);
  varyList = ["x-CURRENCY", "x-region"];
  const rNorm2 = await varyHandler(
    new Request(`https://gw.example${route}`, { headers: { "X-Currency": "GBP", "X-Region": "eu" } }),
  );
  assert.equal(rNorm2.headers.get("x-chdf-cache"), "hit");
  assert.equal(await getBody(rNorm2), normBody);
  assert.equal(varyCalls, 5);

  // 2. Credentialed requests without authorize() partition by Authorization and Cookie (and absent vs empty "")
  let authCalls = 0;
  const noAuthHandler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.internal.invalid",
    cache: { maxEntries: 16, maxBytes: 1_048_576 },
    fetch: (async () => {
      authCalls += 1;
      return new Response(
        makeRowBinaryTwoCols([{ id: authCalls, label: `a-${authCalls}` }]),
        { status: 200, headers: { "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } },
      );
    }) as typeof globalThis.fetch,
  });

  // Uncredentialed baseline
  const rPub1 = await noAuthHandler(new Request(`https://gw.example${route}`));
  assert.equal(rPub1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rPub1.headers.get("cache-control"), "public, max-age=120");
  const pubBody = await getBody(rPub1);

  // Distinct Authorization headers never share gwCache with each other or with uncredentialed
  const rAuthA1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { authorization: "Bearer alice" } }));
  const rAuthB1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { authorization: "Bearer bob" } }));
  const rAuthEmpty1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { authorization: "" } }));
  assert.equal(rAuthA1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rAuthB1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rAuthEmpty1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rAuthA1.headers.get("cache-control"), "private, max-age=120");
  assert.equal(authCalls, 4);
  const authABody = await getBody(rAuthA1);
  const authBBody = await getBody(rAuthB1);
  const authEmptyBody = await getBody(rAuthEmpty1);
  assert.notEqual(authABody, authBBody);
  assert.notEqual(authABody, pubBody);
  assert.notEqual(authEmptyBody, pubBody);

  // Distinct Cookie headers (including absent vs empty "") never share gwCache
  const rCkA1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { cookie: "sid=1" } }));
  const rCkB1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { cookie: "sid=2" } }));
  const rCkEmpty1 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { cookie: "" } }));
  assert.equal(rCkA1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rCkB1.headers.get("x-chdf-cache"), "miss");
  assert.equal(rCkEmpty1.headers.get("x-chdf-cache"), "miss");
  assert.equal(authCalls, 7);
  const ckABody = await getBody(rCkA1);
  const ckBBody = await getBody(rCkB1);
  assert.notEqual(ckABody, ckBBody);

  // Repeat Authorization/Cookie requests hit their isolated entries without leaking x-chdf-cache
  const rAuthA2 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { authorization: "Bearer alice" } }));
  const rCkB2 = await noAuthHandler(new Request(`https://gw.example${route}`, { headers: { cookie: "sid=2" } }));
  assert.equal(rAuthA2.headers.get("x-chdf-cache"), "hit");
  assert.equal(rCkB2.headers.get("x-chdf-cache"), "hit");
  assert.equal(await getBody(rAuthA2), authABody);
  assert.equal(await getBody(rCkB2), ckBBody);
  assert.equal(authCalls, 7);
});

test("L8, L10, L11 [fixture]: #703 invalid string options throw E-TYPE while malformed manifest/endpoint strings throw E-IR", () => {
  const tbl = tableRef("app", "opts_703", { id: t.UInt32 });
  const q = tbl.select("id");
  const sealed = seal({ q }, { target: "endpoints" });

  // User-facing option errors throw E-TYPE (never E-IR with catalog snapshot boilerplate)
  for (const badBasePath of ["", "/api\nbad", "/api\0bad", 123 as never]) {
    const err = refusal(() =>
      createSealedHandler(sealed.endpoints!, { url: "https://ch.invalid", basePath: badBasePath }),
    );
    assert.equal(err.code, "E-TYPE", `expected E-TYPE for basePath=${JSON.stringify(badBasePath)}`);
    assert.doesNotMatch(err.suggestion, /catalog snapshot/i);
  }
  assert.equal(refusal(() => createSealedHandler(sealed.endpoints!, { url: "" })).code, "E-TYPE");
  assert.equal(refusal(() => createSealedHandler(sealed.endpoints!, { url: "https://ch.invalid", headers: { "": "v" } })).code, "E-TYPE");
  assert.equal(refusal(() => createSealedClient(sealed.manifest, { url: "" })).code, "E-TYPE");
  assert.equal(refusal(() => createSealedClient(sealed.manifest, { url: "https://ch.invalid", headers: { "": "v" } })).code, "E-TYPE");
  assert.equal(refusal(() => createEndpointTransport({ manifest: sealed.manifest, url: "" })).code, "E-TYPE");
  assert.equal(
    refusal(() => createEndpointTransport({ manifest: sealed.manifest, url: "https://ch.invalid", headers: { "": "v" } })).code,
    "E-TYPE",
  );

  // Malformed manifest/endpoint artifact strings still throw E-IR
  const badManifest = {
    ...sealed.manifest,
    queries: [{ ...sealed.manifest.queries[0]!, alias: "" }],
  };
  assert.equal(refusal(() => verifyManifest(badManifest as never)).code, "E-IR");

  const badEndpoint = [{ ...sealed.endpoints![0]!, alias: "" }];
  assert.equal(refusal(() => createSealedHandler(badEndpoint as never, { url: "https://ch.invalid" })).code, "E-IR");
});

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}

function encodeRbString(s: string): number[] {
  const b = new TextEncoder().encode(s);
  return [...encodeVarint(b.length), ...b];
}

function makeRbSamplePayload(rows: readonly (readonly [bigint, string | null, bigint])[]): {
  readonly header: Uint8Array;
  readonly rowBytes: readonly Uint8Array[];
  readonly full: Uint8Array;
} {
  const h: number[] = [
    ...encodeVarint(3),
    ...encodeRbString("id"),
    ...encodeRbString("label"),
    ...encodeRbString("dec"),
    ...encodeRbString("UInt64"),
    ...encodeRbString("Nullable(String)"),
    ...encodeRbString("Decimal(18, 2)"),
  ];
  const header = new Uint8Array(h);
  const rowBytes = rows.map(([id, label, dec]) => {
    const idBuf = new ArrayBuffer(8);
    new DataView(idBuf).setBigUint64(0, id, true);
    const decBuf = new ArrayBuffer(8);
    new DataView(decBuf).setBigInt64(0, dec, true);
    const parts: number[] = [...new Uint8Array(idBuf)];
    if (label === null) {
      parts.push(1);
    } else {
      parts.push(0, ...encodeRbString(label));
    }
    parts.push(...new Uint8Array(decBuf));
    return new Uint8Array(parts);
  });
  const total = header.length + rowBytes.reduce((a, b) => a + b.length, 0);
  const full = new Uint8Array(total);
  full.set(header, 0);
  let off = header.length;
  for (const r of rowBytes) {
    full.set(r, off);
    off += r.length;
  }
  return { header, rowBytes, full };
}

test("L4, L5, L8, L10 [fixture]: (#717) createSealedHandler negotiates lossless JSON/NDJSON REST with Vary: Accept, isolated gwCache, maxResponseBytes, and streaming NDJSON", async () => {
  const sample = makeRbSamplePayload([
    [9007199254740993n, "alpha", 12345n],
    [9007199254740994n, null, -50n],
  ]);
  const q = tableRef("default", "metrics", { id: t.UInt64, label: t.Nullable(t.String), dec: t.Decimal(18, 2) })
    .select("id", "label", "dec")
    .cached("60s");
  const sealed = seal({ metrics: q }, { target: "endpoints" });
  const route = sealed.endpoints![0]!.route;

  let upstreamCalls = 0;
  const mockFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    upstreamCalls++;
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (bodyText.includes("FORMAT ArrowStream")) {
      const tbl = fromRows([{ id: 1n, label: "a", dec: "1.00" }], { columns: { id: t.UInt64, label: t.Nullable(t.String), dec: t.String } });
      return new Response(Buffer.from(encodeArrowStream(tbl as never)), { status: 200, headers: { "content-type": "application/vnd.apache.arrow.stream" } });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(sample.header);
        ctrl.enqueue(sample.rowBytes[0]!);
        ctrl.enqueue(sample.rowBytes[1]!);
        ctrl.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
    });
  };

  const handler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.invalid",
    fetch: mockFetch as typeof globalThis.fetch,
    cacheableGet: true,
    cache: true,
  });

  // 1. Accept: application/json -> lossless JSON envelope with BigInt/Decimal strings!
  const rJson1 = await handler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/json" } }));
  assert.equal(rJson1.status, 200);
  assert.match(rJson1.headers.get("content-type") ?? "", /^application\/json/);
  assert.match(rJson1.headers.get("vary") ?? "", /\bAccept\b/);
  assert.equal(rJson1.headers.get("x-chdf-format"), "json");
  assert.equal(rJson1.headers.get("x-chdf-cache"), "miss");
  const jsonBody = (await rJson1.json()) as { columns: unknown[]; rows: Record<string, unknown>[]; rowCount: number; meta: Record<string, unknown> };
  assert.equal(jsonBody.rowCount, 2);
  assert.equal(jsonBody.columns.length, 3);
  assert.equal(jsonBody.rows[0]!["id"], "9007199254740993");
  assert.equal(jsonBody.rows[0]!["dec"], "123.45");
  assert.equal(jsonBody.rows[1]!["label"], null);
  assert.equal(jsonBody.rows[1]!["dec"], "-0.50");
  assert.equal(jsonBody.meta["format"], "json");

  // 2. Second JSON GET hits gwCache.
  const rJson2 = await handler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/json" } }));
  assert.equal(rJson2.headers.get("x-chdf-cache"), "hit");
  assert.equal(upstreamCalls, 1);

  // 3. Accept: application/x-ndjson misses JSON cache entry (gwCache keyed by responseFormat!) and returns NDJSON!
  const rNd = await handler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/x-ndjson" } }));
  assert.equal(rNd.status, 200);
  assert.match(rNd.headers.get("content-type") ?? "", /^application\/x-ndjson/);
  assert.match(rNd.headers.get("vary") ?? "", /\bAccept\b/);
  assert.equal(rNd.headers.get("x-chdf-cache"), "miss");
  assert.equal(upstreamCalls, 2);
  const ndLines = (await rNd.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(ndLines.length, 2);
  assert.equal(ndLines[0]!["id"], "9007199254740993");
  assert.equal(ndLines[1]!["id"], "9007199254740994");

  // 4. q-value negotiation: Accept: application/json;q=0.4, application/x-ndjson;q=0.9 -> ndjson!
  const rQ = await handler(new Request(`https://app.invalid${route}?format=ndjson`, { method: "GET" }));
  assert.match(rQ.headers.get("content-type") ?? "", /^application\/x-ndjson/);
  const rQHdr = await handler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/json;q=0.4, application/x-ndjson;q=0.9" } }));
  assert.match(rQHdr.headers.get("content-type") ?? "", /^application\/x-ndjson/);

  // 5. RowBinary GET misses JSON/NDJSON cache entries.
  const rRb = await handler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/octet-stream" } }));
  assert.match(rRb.headers.get("content-type") ?? "", /^application\/octet-stream/);
  assert.equal(upstreamCalls, 3);

  // 6. maxResponseBytes enforced on encoded JSON payload.
  const tightHandler = createSealedHandler(sealed.endpoints!, {
    url: "https://ch.invalid",
    fetch: mockFetch as typeof globalThis.fetch,
    maxResponseBytes: 120,
  });
  const r413 = await tightHandler(new Request(`https://app.invalid${route}`, { method: "GET", headers: { accept: "application/json" } }));
  assert.equal(r413.status, 413);

  // 7. Cursor helpers exported directly from compiler-free chdf/sealed.
  assert.deepEqual(decodeCursor(encodeCursor({ id: 9007199254740993n })), { id: 9007199254740993n });
});

test("L4, L5 [fixture]: (#717) SealedClient.stream() decodes multi-chunk RowBinary progressively before final chunk arrives, handles 1-byte splits, and detects truncation", async () => {
  const sample = makeRbSamplePayload([
    [1n, "first", 100n],
    [2n, null, 200n],
    [3n, "third", 300n],
  ]);

  // 1. 1-byte split test across header + Nullable(String) + Decimal(18, 2).
  const oneByteDecoder = createRowBinaryDecoder({
    queryId: "rb-1b",
    planHash: "p",
    complete: true,
    order: "arbitrary",
    approximate: [],
    cache: "none",
    advice: [],
    ledger: { laws: [], entries: [] },
  });
  const oneByteRows: Record<string, unknown>[] = [];
  for (let i = 0; i < sample.full.length; i++) {
    for (const tbl of oneByteDecoder.push(sample.full.subarray(i, i + 1))) {
      oneByteRows.push(...tbl.toObjects());
    }
  }
  oneByteDecoder.finish();
  assert.equal(oneByteRows.length, 3);
  assert.equal(oneByteRows[0]!["id"], 1n);
  assert.equal(oneByteRows[1]!["label"], null);
  assert.equal(String(oneByteRows[2]!["dec"]), "3.00");

  // 2. Truncated mid-row payload throws E-STREAM-TRUNCATED on finish().
  const truncDecoder = createRowBinaryDecoder({
    queryId: "rb-tr",
    planHash: "p",
    complete: true,
    order: "arbitrary",
    approximate: [],
    cache: "none",
    advice: [],
    ledger: { laws: [], entries: [] },
  });
  truncDecoder.push(sample.full.subarray(0, sample.full.length - 3));
  assert.throws(() => truncDecoder.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // 3. True progressive streaming: first Table batch MUST arrive BEFORE the final byte chunk is enqueued!
  const q = tableRef("default", "metrics", { id: t.UInt64, label: t.Nullable(t.String), dec: t.Decimal(18, 2) }).select("id", "label", "dec");
  const sealed = seal({ metrics: q }, { target: "endpoints" });
  let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let finalChunkEnqueued = false;
  const progressiveFetch = async (): Promise<Response> =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamCtrl = ctrl;
          ctrl.enqueue(sample.header);
          ctrl.enqueue(sample.rowBytes[0]!);
        },
      }),
      { status: 200, headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" } },
    );

  const client = createSealedClient(sealed.manifest, {
    url: "https://ch.invalid",
    fetch: progressiveFetch as typeof globalThis.fetch,
    arrow: false,
  });

  const gotBatches: number[] = [];
  let sawFirstBeforeFinal = false;
  for await (const batch of client.stream("metrics")) {
    gotBatches.push(batch.numRows);
    if (gotBatches.length === 1) {
      sawFirstBeforeFinal = !finalChunkEnqueued;
      streamCtrl.enqueue(sample.rowBytes[1]!);
      streamCtrl.enqueue(sample.rowBytes[2]!);
      finalChunkEnqueued = true;
      streamCtrl.close();
    }
  }
  assert.equal(sawFirstBeforeFinal, true, "first Table batch must yield before final chunk is enqueued");
  assert.deepEqual(gotBatches, [1, 1, 1]);
});
