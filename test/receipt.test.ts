// Tests for Wave F14 Cryptographic Analytical Receipts (@chdf/chdf/receipt, ADR 0256):
// canonical JSON & prototype-pollution defense, sync L10 unsigned/HMAC receipts, async WebCrypto Ed25519
// (PEM/JWK/raw), tamper detection, ledger chaining & NDJSON export, opt-in MCP audit profile across all 4
// guarded query tools + chdf://receipts/chain, CLI chdf verify-receipt, and zero node:* bundle isolation.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { connectLocal } from "../src/chdb.ts";
import { runCli } from "../src/cli.ts";
import { catalog, count, createModel, param, t, tableRef } from "../src/index.ts";
import { createMcpHandler, createMcpServer, MCP_RECEIPTS_RESOURCE_URI } from "../src/mcp.ts";
import { snapshotOf } from "../src/pull.ts";
import {
  canonicalJson,
  createReceipt,
  createReceiptAsync,
  createReceiptLedger,
  GENESIS_RECEIPT_HASH,
  hashPayload,
  verifyReceipt,
  verifyReceiptAsync,
  verifyReceiptChain,
  verifyReceiptChainAsync,
} from "../src/receipt.ts";
import { seal } from "../src/seal.ts";

const ROOT = resolve(import.meta.dirname, "..");

const tradesSnapshot = snapshotOf({
  tables: [
    {
      database: "analytics",
      name: "trades",
      engine: "MergeTree",
      comment: "Executed trades",
      sorting_key: "symbol, ts",
      primary_key: "symbol",
      partition_key: "",
      total_rows: "3",
    },
  ],
  columns: [
    { database: "analytics", table: "trades", name: "symbol", type: "LowCardinality(String)", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "" },
    { database: "analytics", table: "trades", name: "ts", type: "DateTime64(3, 'UTC')", is_in_sorting_key: "1", is_in_primary_key: "0", comment: "" },
    { database: "analytics", table: "trades", name: "price", type: "Float64", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
    { database: "analytics", table: "trades", name: "qty", type: "UInt32", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
    { database: "analytics", table: "trades", name: "secret_note", type: "String", is_in_sorting_key: "0", is_in_primary_key: "0", comment: "" },
  ],
  pulledAt: "2027-01-01T00:00:00Z",
  serverVersion: "26.11.1.1",
});

function buildModel() {
  const cat = catalog(tradesSnapshot);
  return createModel(cat as any, {
    analytics: {
      trades: {
        roles: { eventTime: "ts", entityKeys: ["symbol"] },
        dimensions: { symbol: (r: any) => r.symbol },
        measures: {
          trades: () => count(),
          volume: (r: any) => r.qty.sum(),
        },
      },
    },
  });
}

async function openTestConn() {
  const conn = await connectLocal({ databases: ["analytics"] });
  await conn.exec("CREATE DATABASE IF NOT EXISTS analytics");
  await conn.exec("DROP TABLE IF EXISTS analytics.trades");
  await conn.exec(`
    CREATE TABLE analytics.trades (
      symbol LowCardinality(String),
      ts DateTime64(3, 'UTC'),
      price Float64,
      qty UInt32,
      secret_note String
    ) ENGINE = MergeTree ORDER BY (symbol, ts)
  `);
  await conn.exec(`
    INSERT INTO analytics.trades VALUES
      ('AAPL', '2026-12-01 10:00:00.000', 190.5, 10, 'internal-a'),
      ('MSFT', '2026-12-01 10:01:00.000', 420.0, 5, 'internal-b'),
      ('NVDA', '2026-12-01 10:02:00.000', 135.25, 20, 'internal-c')
  `);
  await conn.refresh();
  return conn;
}

async function execCli(argv: readonly string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    ...(stdin !== undefined ? { readStdin: () => stdin } : {}),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function derToPem(label: string, bytes: ArrayBuffer): string {
  const b64 = Buffer.from(bytes).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

test("L8, L10 [property]: canonicalJson sorts keys deterministically, normalizes -0, and rejects forbidden keys, cycles, and non-JSON values", () => {
  assert.equal(GENESIS_RECEIPT_HASH, "0".repeat(64));
  assert.equal(canonicalJson({ z: 1, a: { d: true, b: [3, -0, null, "x"] } }), '{"a":{"b":[3,0,null,"x"],"d":true},"z":1}');
  assert.equal(hashPayload({ b: 2, a: 1 }), hashPayload({ a: 1, b: 2 }));

  for (const key of ["__proto__", "constructor", "prototype"]) {
    const raw = JSON.parse(`{"${key}":{"polluted":true}}`);
    assert.throws(
      () => canonicalJson(raw),
      (err: unknown) => (err as { code?: string }).code === "E-VALUE",
      `must reject forbidden key ${key}`,
    );
  }

  const cyclic: Record<string, unknown> = { ok: true };
  cyclic["self"] = cyclic;
  assert.throws(() => canonicalJson(cyclic), (err: unknown) => (err as { code?: string }).code === "E-VALUE");

  assert.equal(canonicalJson(BigInt(42)), '{"$chdf":"bigint","v":"42"}');
  assert.equal(canonicalJson(Number.NaN), '{"$chdf":"float","v":"NaN"}');
  assert.equal(canonicalJson(Number.POSITIVE_INFINITY), '{"$chdf":"float","v":"Infinity"}');
  assert.equal(canonicalJson(new Date("2027-01-01T00:00:00Z")), '{"$chdf":"date","v":"2027-01-01T00:00:00.000Z"}');
  assert.throws(() => canonicalJson(new Date(Number.NaN)), (err: unknown) => (err as { code?: string }).code === "E-VALUE");
  assert.throws(() => canonicalJson([1, undefined, 2]), (err: unknown) => (err as { code?: string }).code === "E-VALUE");
  assert.throws(() => canonicalJson({ fn: () => 1 }), (err: unknown) => (err as { code?: string }).code === "E-VALUE");
  assert.throws(() => canonicalJson(Symbol("x")), (err: unknown) => (err as { code?: string }).code === "E-VALUE");
});

test("L10 [fixture]: createReceipt and verifyReceipt handle unsigned and HMAC-SHA256 deterministically and freeze outputs", () => {
  const inputObj = { nested: { sym: "AAPL", qty: 10 }, ok: true };
  const rUnsigned = createReceipt({
    payload: inputObj,
    issuedAt: "2027-01-01T00:00:00.000Z",
    decision: "ALLOW",
    tool: "query_semantic_model",
    tenantId: "acme",
  });
  // Mutating input object must not affect the frozen receipt.
  inputObj.nested.qty = 999;
  assert.equal((rUnsigned.payload as typeof inputObj).nested.qty, 10);
  assert.equal(Object.isFrozen(rUnsigned), true);
  assert.equal(Object.isFrozen(rUnsigned.payload), true);
  assert.equal(rUnsigned.algorithm, "none");
  assert.equal(rUnsigned.prevHash, GENESIS_RECEIPT_HASH);

  const vUnsigned = verifyReceipt(rUnsigned);
  assert.equal(vUnsigned.ok, true);
  assert.equal(vUnsigned.signed, false);
  assert.equal(vUnsigned.signatureValid, null);

  assert.equal(verifyReceipt(rUnsigned, { requireSignature: true }).ok, false);
  // Providing an HMAC key for an unsigned receipt fails closed (prevents downgrade attacks).
  assert.equal(verifyReceipt(rUnsigned, { key: "secret" }).ok, false);

  // HMAC-SHA256 signing & verification
  const rHmac = createReceipt({
    payload: { a: 1, b: 2 },
    issuedAt: "2027-01-01T00:01:00.000Z",
    prevHash: rUnsigned.receiptHash,
    decision: "REFUSE",
    tool: "run_sealed_query",
    key: "top-secret-key",
    keyId: "hmac-2027-01",
  });
  assert.equal(rHmac.algorithm, "hmac-sha256");
  assert.equal(rHmac.keyId, "hmac-2027-01");
  assert.equal(rHmac.signature?.keyId, "hmac-2027-01");
  assert.equal(verifyReceipt(rHmac, { key: "top-secret-key", keyId: "hmac-2027-01", expectedPrevHash: rUnsigned.receiptHash }).ok, true);
  assert.equal(verifyReceipt(rHmac, { key: "wrong-key" }).ok, false);
  assert.equal(verifyReceipt(rHmac, { key: "top-secret-key", keyId: "wrong-kid" }).ok, false);
  assert.equal(verifyReceipt(rHmac).ok, false, "missing key must fail for hmac-sha256");
  assert.equal(verifyReceipt(rHmac, { key: "top-secret-key", expectedPrevHash: GENESIS_RECEIPT_HASH }).ok, false);

  // Sync API rejects ed25519 cleanly and rejects invalid timestamps
  assert.throws(
    () => createReceipt({ payload: { x: 1 }, issuedAt: "2027-01-01T00:00:00.000Z", algorithm: "ed25519" as any }),
    (err: unknown) => (err as { code?: string }).code === "E-TYPE",
  );
  assert.throws(
    () => createReceipt({ payload: { x: 1 }, issuedAt: "not-a-timestamp" }),
    (err: unknown) => (err as { code?: string }).code === "E-VALUE",
  );
});

test("L10 [fixture]: createReceiptAsync and verifyReceiptAsync support WebCrypto Ed25519 across CryptoKey, PEM, JWK, and raw keys", async () => {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const kpOther = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = await globalThis.crypto.subtle.exportKey("spki", kp.publicKey);
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey));
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", kp.publicKey);
  const pem = derToPem("PUBLIC KEY", spki);

  const receipt = await createReceiptAsync({
    payload: { query: "daily_revenue", rowCount: 42 },
    issuedAt: "2027-01-01T02:00:00.000Z",
    decision: "ALLOW",
    tool: "run_sealed_query",
    algorithm: "ed25519",
    privateKey: kp.privateKey,
    keyId: "ed-1",
  });
  assert.equal(receipt.algorithm, "ed25519");
  assert.equal(receipt.signature?.alg, "ed25519");

  // Sync verification refuses Ed25519
  assert.equal(verifyReceipt(receipt).ok, false);

  // Async verification succeeds across CryptoKey, PEM, raw bytes, JWK object, and JWK JSON string
  for (const pub of [kp.publicKey, pem, raw, jwk, JSON.stringify(jwk)]) {
    const res = await verifyReceiptAsync(receipt, { publicKey: pub as any, keyId: "ed-1", requireSignature: true });
    assert.equal(res.ok, true, `expected valid Ed25519 verification: ${res.errors.join("; ")}`);
    assert.equal(res.signatureValid, true);
  }

  // Wrong key, missing key, private JWK rejected, and algorithm downgrade rejected
  assert.equal((await verifyReceiptAsync(receipt, { publicKey: kpOther.publicKey })).ok, false);
  assert.equal((await verifyReceiptAsync(receipt)).ok, false);
  const privJwk = await globalThis.crypto.subtle.exportKey("jwk", kp.privateKey);
  assert.equal((await verifyReceiptAsync(receipt, { publicKey: privJwk as any })).ok, false);
  const unsigned = createReceipt({ payload: { a: 1 }, issuedAt: "2027-01-01T02:01:00.000Z" });
  assert.equal((await verifyReceiptAsync(unsigned, { publicKey: kp.publicKey })).ok, false);

  // Async chain verification across multiple Ed25519 receipts + tamper detection
  const receipt2 = await createReceiptAsync({
    payload: { query: "weekly_revenue", rowCount: 7 },
    issuedAt: "2027-01-01T02:02:00.000Z",
    prevHash: receipt.receiptHash,
    decision: "ALLOW",
    tool: "run_sealed_query",
    algorithm: "ed25519",
    privateKey: kp.privateKey,
    keyId: "ed-1",
  });
  const okChain = await verifyReceiptChainAsync([receipt, receipt2], {
    publicKey: pem,
    keyId: "ed-1",
    requireSignature: true,
    requireMonotonicTime: true,
  });
  assert.equal(okChain.ok, true, `expected valid Ed25519 chain: ${okChain.failures.map((f) => f.errors.join(";")).join(" | ")}`);
  assert.equal(okChain.headHash, receipt2.receiptHash);
  const badLinkChain = await verifyReceiptChainAsync(
    [receipt, { ...receipt2, prevHash: GENESIS_RECEIPT_HASH }],
    { publicKey: pem, keyId: "ed-1", requireSignature: true },
  );
  assert.equal(badLinkChain.ok, false);
  const badSigChain = await verifyReceiptChainAsync(
    [receipt, { ...receipt2, signature: { ...receipt2.signature!, value: "AAAA" } }],
    { publicKey: pem, keyId: "ed-1", requireSignature: true },
  );
  assert.equal(badSigChain.ok, false);
});

test("L8, L10 [fixture]: tamper detection and createReceiptLedger chaining, monotonicity, and NDJSON export", async () => {
  const key = "ledger-secret";
  const ledger = createReceiptLedger({ algorithm: "hmac-sha256", key, keyId: "k1" });
  const r1 = ledger.append({ payload: { step: 1 }, issuedAt: "2027-01-01T01:00:00.000Z", decision: "ALLOW", tool: "query_semantic_model" });
  const r2 = ledger.append({ payload: { step: 2 }, issuedAt: "2027-01-01T01:01:00.000Z", decision: "REFUSE", tool: "run_sealed_query" });
  const r3 = await ledger.appendAsync({ payload: { step: 3 }, issuedAt: "2027-01-01T01:02:00.000Z", decision: "ALLOW", tool: "query_safe_plan" });

  assert.equal(ledger.count(), 3);
  assert.equal(ledger.headHash(), r3.receiptHash);
  assert.equal(r1.prevHash, GENESIS_RECEIPT_HASH);
  assert.equal(r2.prevHash, r1.receiptHash);
  assert.equal(r3.prevHash, r2.receiptHash);
  assert.equal(ledger.verify({ requireSignature: true, requireMonotonicTime: true }).ok, true);
  assert.equal((await ledger.verifyAsync({ requireSignature: true })).ok, true);

  const ndjson = ledger.toNdjson();
  const parsedLines = ndjson.trim().split("\n").map((l) => JSON.parse(l) as unknown);
  assert.equal(parsedLines.length, 3);
  assert.equal(verifyReceiptChain(parsedLines, { key, requireSignature: true }).ok, true);

  // Tamper payload
  const tamperedPayload = [{ ...r1, payload: { step: 999 } }, r2, r3];
  const tpRes = verifyReceiptChain(tamperedPayload, { key });
  assert.equal(tpRes.ok, false);
  assert.equal(tpRes.failures[0]?.index, 0);

  // Tamper prevHash link
  const tamperedLink = [r1, { ...r2, prevHash: "f".repeat(64) }, r3];
  const tlRes = verifyReceiptChain(tamperedLink, { key });
  assert.equal(tlRes.ok, false);
  assert.equal(tlRes.failures[0]?.index, 1);

  // Tamper signature
  const tamperedSig = [r1, { ...r2, signature: { ...r2.signature!, sig: "a".repeat(64) } }, r3];
  const tsRes = verifyReceiptChain(tamperedSig, { key });
  assert.equal(tsRes.ok, false);
  assert.equal(tsRes.failures[0]?.index, 1);

  // Tamper receiptHash
  const tamperedHash = [{ ...r1, receiptHash: "b".repeat(64) }, r2, r3];
  assert.equal(verifyReceiptChain(tamperedHash, { key }).ok, false);

  // Forbidden key injected inside deserialized receipt
  const polluted = JSON.parse(`{"receiptVersion":"1.1","__proto__":{"x":1},"issuedAt":"2027-01-01T00:00:00Z","prevHash":"${GENESIS_RECEIPT_HASH}","payload":{},"payloadHash":"${hashPayload({})}","receiptHash":"${"0".repeat(64)}","algorithm":"none"}`);
  assert.equal(verifyReceipt(polluted).ok, false);

  // Non-monotonic timestamp check
  const backdated = [
    createReceipt({ payload: { n: 1 }, issuedAt: "2027-01-01T05:00:00.000Z" }),
  ];
  backdated.push(
    createReceipt({ payload: { n: 2 }, issuedAt: "2027-01-01T04:00:00.000Z", prevHash: backdated[0]!.receiptHash }),
  );
  assert.equal(verifyReceiptChain(backdated).ok, true);
  assert.equal(verifyReceiptChain(backdated, { requireMonotonicTime: true }).ok, false);

  // Bounded maxEntries keeps retained anchor valid
  const bounded = createReceiptLedger({ maxEntries: 2, key: "bounded-k" });
  bounded.append({ payload: { i: 1 }, issuedAt: "2027-01-01T00:00:00.000Z" });
  bounded.append({ payload: { i: 2 }, issuedAt: "2027-01-01T00:01:00.000Z" });
  bounded.append({ payload: { i: 3 }, issuedAt: "2027-01-01T00:02:00.000Z" });
  assert.equal(bounded.count(), 2);
  assert.equal(bounded.verify().ok, true);
});

test("L8, L10, L11 [fixture]: live MCP server with receipts enabled emits ALLOW/REFUSE across all 4 query tools and exposes chdf://receipts/chain", async () => {
  const conn = await openTestConn();
  const model = buildModel();
    const tradesRef = tableRef("analytics", "trades", {
      symbol: t.LowCardinality(t.String),
      price: t.Float64,
      qty: t.UInt32,
    });
    const sealedFrame = tradesRef
      .filter((r) => r.symbol.eq(param("sym")))
      .groupBy("symbol")
      .agg((r) => ({ n: count(), vol: r.qty.sum() }));
    const sealedOut = seal({ by_symbol: sealedFrame }, { target: "endpoints" });

    let tick = 0;
    const clock = () => `2027-01-01T12:00:0${tick++}.000Z`;
    const observed: string[] = [];
    const hmacKey = "mcp-audit-hmac-secret";

    // Default server (receipts omitted) does NOT expose chdf://receipts/chain.
    const defaultSrv = createMcpServer({ model, conn });
    assert.equal(defaultSrv.listResources().some((r) => r.uri === MCP_RECEIPTS_RESOURCE_URI), false);
    assert.throws(() => defaultSrv.readResource(MCP_RECEIPTS_RESOURCE_URI));

    const server = createMcpServer({
      model,
      conn,
      manifest: sealedOut.manifest,
      sealedExecutor: async (_entry, params) => [{ symbol: String(params["sym"] ?? "AAPL"), n: 1, vol: 10 }],
      allowSafePlans: true,
      redactColumns: ["secret_note"],
      tenantId: "tenant-alpha",
      receipts: {
        algorithm: "hmac-sha256",
        key: hmacKey,
        keyId: "mcp-k1",
        clock,
        onReceipt: (r) => observed.push(`${r.tool}:${r.decision}`),
      },
    });

    assert.ok(server.listResources().some((r) => r.uri === MCP_RECEIPTS_RESOURCE_URI));

    // 1. query_semantic_model ALLOW
    const semOk = await server.callTool("query_semantic_model", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades", "volume"] },
    });
    assert.equal(semOk.isError, undefined);

    // 2. query_semantic_model REFUSE (invalid request)
    const semBad = await server.callTool("query_semantic_model", {
      request: { from: "analytics.nonexistent", by: ["symbol"], measures: ["trades"] },
    });
    assert.equal(semBad.isError, true);

    // 3. run_sealed_query ALLOW
    const sealOk = await server.callTool("run_sealed_query", { query: "by_symbol", params: { sym: "AAPL" } });
    assert.equal(sealOk.isError, undefined);

    // 4. run_sealed_query REFUSE (unknown query)
    const sealBad = await server.callTool("run_sealed_query", { query: "missing_query" });
    assert.equal(sealBad.isError, true);

    // 5. query_safe_plan ALLOW
    const safeIr = tradesRef.groupBy("symbol").agg((r) => ({ vol: r.qty.sum() })).toIR();
    const safeOk = await server.callTool("query_safe_plan", { plan: safeIr });
    assert.equal(safeOk.isError, undefined);

    // 6. query_safe_plan REFUSE (malformed plan)
    const safeBad = await server.callTool("query_safe_plan", { plan: { bad: true } });
    assert.equal(safeBad.isError, true);

    // 7. chdf_app_drilldown ALLOW
    const ddOk = await server.callTool("chdf_app_drilldown", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      dimension: "symbol",
      value: "MSFT",
    });
    assert.equal(ddOk.isError, undefined);

    // 8. chdf_app_drilldown REFUSE (filtering on redacted column)
    const ddBad = await server.callTool("chdf_app_drilldown", {
      request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] },
      dimension: "secret_note",
      value: "internal-a",
    });
    assert.equal(ddBad.isError, true);

    // Non-query tool (list_tables) must NOT emit a receipt.
    const listOk = await server.callTool("list_tables", {});
    assert.equal(listOk.isError, undefined);

    assert.deepEqual(observed, [
      "query_semantic_model:ALLOW",
      "query_semantic_model:REFUSE",
      "run_sealed_query:ALLOW",
      "run_sealed_query:REFUSE",
      "query_safe_plan:ALLOW",
      "query_safe_plan:REFUSE",
      "chdf_app_drilldown:ALLOW",
      "chdf_app_drilldown:REFUSE",
    ]);

    const chainRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "resources/read",
      params: { uri: MCP_RECEIPTS_RESOURCE_URI },
    });
    const content = (chainRes?.result as { contents: [{ mimeType: string; text: string }] }).contents[0];
    assert.equal(content.mimeType, "application/json");
    const parsed = JSON.parse(content.text) as {
      genesisHash: string;
      headHash: string;
      count: number;
      receipts: unknown[];
      verification: { ok: boolean; count: number; headHash: string };
    };
    assert.equal(parsed.count, 8);
    assert.equal(parsed.receipts.length, 8);
    assert.equal(parsed.verification.ok, true);
    assert.equal(parsed.verification.headHash, parsed.headHash);
    assert.equal(verifyReceiptChain(parsed.receipts, { key: hmacKey, keyId: "mcp-k1", requireSignature: true, requireMonotonicTime: true }).ok, true);

    // Ensure raw SQL / redacted values are never leaked into receipt payloads.
    const textDump = JSON.stringify(parsed.receipts);
    assert.equal(textDump.includes("internal-a"), false);
    assert.equal(textDump.includes("SELECT "), false);

    // createMcpHandler isolates per-tenant ledgers across per-request authorize() contexts (ADR 0262, #801).
    const handler = createMcpHandler({
      model,
      conn,
      receipts: { algorithm: "hmac-sha256", key: hmacKey, clock: () => "2027-01-01T13:00:00.000Z" },
      authorize: (req) => ({ tenantId: req.headers.get("x-tenant") ?? "default" }),
    });
    await handler(
      new Request("https://example.invalid/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "t1" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "query_semantic_model", arguments: { request: { from: "analytics.trades", by: ["symbol"], measures: ["trades"] } } },
        }),
      }),
    );
    await handler(
      new Request("https://example.invalid/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "t2" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "query_semantic_model", arguments: { request: { from: "analytics.trades", by: ["symbol"], measures: ["volume"] } } },
        }),
      }),
    );
    const hReadT2 = await handler(
      new Request("https://example.invalid/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "t2" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: MCP_RECEIPTS_RESOURCE_URI } }),
      }),
    );
    const hBodyT2 = (await hReadT2.json()) as { result: { contents: [{ text: string }] } };
    const hChainT2 = JSON.parse(hBodyT2.result.contents[0].text) as {
      receipts: Array<{ tenantId?: string }>;
      verification: { ok: boolean };
    };
    assert.deepEqual(
      hChainT2.receipts.map((r) => r.tenantId),
      ["t2"],
    );
    assert.equal(hChainT2.verification.ok, true);

    const hReadT1 = await handler(
      new Request("https://example.invalid/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "t1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: MCP_RECEIPTS_RESOURCE_URI } }),
      }),
    );
    const hBodyT1 = (await hReadT1.json()) as { result: { contents: [{ text: string }] } };
    const hChainT1 = JSON.parse(hBodyT1.result.contents[0].text) as {
      receipts: Array<{ tenantId?: string }>;
      verification: { ok: boolean };
    };
    assert.deepEqual(
      hChainT1.receipts.map((r) => r.tenantId),
      ["t1"],
    );
    assert.equal(hChainT1.verification.ok, true);
});

test("L10 [fixture]: CLI chdf verify-receipt validates single JSON, array JSON, ledger export, and NDJSON via file and stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-receipt-cli-"));
  const prevEnv = process.env["CHDF_TEST_RECEIPT_KEY"];
  try {
    const key = "cli-hmac-secret";
    process.env["CHDF_TEST_RECEIPT_KEY"] = key;

    const ledger = createReceiptLedger({ algorithm: "hmac-sha256", key, keyId: "cli-1" });
    const r1 = ledger.append({ payload: { q: "a" }, issuedAt: "2027-01-01T00:00:00.000Z", decision: "ALLOW", tool: "query_semantic_model" });
    const r2 = ledger.append({ payload: { q: "b" }, issuedAt: "2027-01-01T00:01:00.000Z", decision: "REFUSE", tool: "run_sealed_query" });

    const singlePath = join(dir, "single.json");
    const arrayPath = join(dir, "array.json");
    const exportPath = join(dir, "export.json");
    const ndjsonPath = join(dir, "chain.ndjson");
    const tamperedPath = join(dir, "tampered.ndjson");

    writeFileSync(singlePath, JSON.stringify(r1), "utf8");
    writeFileSync(arrayPath, JSON.stringify([r1, r2]), "utf8");
    writeFileSync(exportPath, JSON.stringify(ledger.export()), "utf8");
    writeFileSync(ndjsonPath, ledger.toNdjson(), "utf8");
    writeFileSync(tamperedPath, `${JSON.stringify({ ...r1, payload: { q: "tampered" } })}\n${JSON.stringify(r2)}\n`, "utf8");

    // Single JSON valid
    const singleOk = await execCli(["verify-receipt", singlePath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY", "--require-signature", "--json"]);
    assert.equal(singleOk.code, 0, singleOk.err);
    assert.equal(JSON.parse(singleOk.out).ok, true);
    assert.equal(JSON.parse(singleOk.out).mode, "single");

    // Array JSON valid
    const arrOk = await execCli(["verify-receipt", arrayPath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY"]);
    assert.equal(arrOk.code, 0, arrOk.err);
    assert.match(arrOk.out, /VALID receipt chain \(2 receipt\(s\)/);

    // Ledger export valid
    const expOk = await execCli(["verify-receipt", exportPath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY", "--json"]);
    assert.equal(expOk.code, 0, expOk.err);
    assert.equal(JSON.parse(expOk.out).headHash, r2.receiptHash);

    // NDJSON valid via file & stdin
    const ndOk = await execCli(["verify-receipt", ndjsonPath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY"]);
    assert.equal(ndOk.code, 0, ndOk.err);
    const stdinOk = await execCli(["verify-receipt", "-", "--hmac-key", key, "--json"], ledger.toNdjson());
    assert.equal(stdinOk.code, 0, stdinOk.err);
    assert.match(stdinOk.err, /Warning: --hmac-key/);
    assert.equal(JSON.parse(stdinOk.out).count, 2);

    // Tampered chain fails with exit 1
    const bad = await execCli(["verify-receipt", tamperedPath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY", "--json"]);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.out).ok, false);

    // Wrong expected genesis fails with exit 1
    const badGen = await execCli(["verify-receipt", arrayPath, "--hmac-key-env", "CHDF_TEST_RECEIPT_KEY", "--expected-genesis", "1".repeat(64)]);
    assert.equal(badGen.code, 1);
    assert.match(badGen.err, /INVALID receipt chain/);

    // Missing env var fails with exit 1
    const missingEnv = await execCli(["verify-receipt", singlePath, "--hmac-key-env", "CHDF_UNSET_KEY_XYZ"]);
    assert.equal(missingEnv.code, 1);

    // Ed25519 via --public-key-file and --public-key
    const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pem = derToPem("PUBLIC KEY", await globalThis.crypto.subtle.exportKey("spki", kp.publicKey));
    const pemPath = join(dir, "pub.pem");
    writeFileSync(pemPath, pem, "utf8");
    const edReceipt = await createReceiptAsync({
      payload: { ok: true },
      issuedAt: "2027-01-01T00:05:00.000Z",
      algorithm: "ed25519",
      privateKey: kp.privateKey,
    });
    const edPath = join(dir, "ed.json");
    writeFileSync(edPath, JSON.stringify(edReceipt), "utf8");
    const edOk = await execCli(["verify-receipt", edPath, "--public-key-file", pemPath, "--require-signature"]);
    assert.equal(edOk.code, 0, edOk.err);
    assert.match(edOk.out, /VALID receipt/);
    const edJwk = JSON.stringify(await globalThis.crypto.subtle.exportKey("jwk", kp.publicKey));
    const edJwkOk = await execCli(["verify-receipt", edPath, "--public-key", edJwk, "--require-signature"]);
    assert.equal(edJwkOk.code, 0, edJwkOk.err);
  } finally {
    if (prevEnv === undefined) delete process.env["CHDF_TEST_RECEIPT_KEY"];
    else process.env["CHDF_TEST_RECEIPT_KEY"] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L10 [fixture]: src/receipt.ts, src/crypto-shared.ts, and built dist/receipt.js contain zero node:* imports", () => {
  const srcText = readFileSync(join(ROOT, "src/receipt.ts"), "utf8");
  const sharedText = readFileSync(join(ROOT, "src/crypto-shared.ts"), "utf8");
  assert.doesNotMatch(srcText, /from\s+["']node:/);
  assert.doesNotMatch(sharedText, /from\s+["']node:/);
  assert.doesNotMatch(srcText, /\bDate\.now\s*\(|\bnew Date\s*\(|\bMath\.random\s*\(|\brandomUUID\s*\(/);
  const distPath = join(ROOT, "dist/receipt.js");
  const distText = readFileSync(distPath, "utf8");
  assert.doesNotMatch(distText, /from\s+["']node:/);
});
