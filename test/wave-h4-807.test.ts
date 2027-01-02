// Wave H4 (#807): Cryptographic receipts, Feldera/DBSP incrementalization, and MV latency guard / VDE correctness.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.ts";
import { resolveEd25519CryptoKey } from "../src/crypto-shared.ts";
import { executeDdlStatements } from "../src/ddl.ts";
import { after, type Fr } from "../src/frame.ts";
import {
  ChdfError,
  count,
  createModel,
  desc,
  law,
  lit,
  param,
  rowNumber,
  t,
  tableRef,
} from "../src/index.ts";
import { connectLocal } from "../src/chdb.ts";
import { createMcpServer, MCP_RECEIPTS_RESOURCE_URI } from "../src/mcp.ts";
import {
  canonicalJson,
  createReceipt,
  createReceiptAsync,
  createReceiptLedger,
  hashPayload,
  verifyReceipt,
  verifyReceiptAsync,
  verifyReceiptChain,
  verifyReceiptChainAsync,
} from "../src/receipt.ts";
import {
  checkMvLatencyGuard,
  emitFelderaSql,
  type IncrementalizationRoute,
  planIncrementalization,
  planMvVde,
  seal,
  synthesizeMv,
} from "../src/seal.ts";

function refusal(fn: () => unknown): ChdfError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `Expected ChdfError, got ${String(err)}`);
    return err;
  }
  assert.fail("Expected ChdfError to be thrown");
}

async function refusalAsync(fn: () => Promise<unknown>): Promise<ChdfError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `Expected ChdfError, got ${String(err)}`);
    return err;
  }
  assert.fail("Expected ChdfError to be rejected");
}

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (s: string) => { out.push(s); },
      stderr: (s: string) => { err.push(s); },
    },
  };
}

describe("Wave H4 (#807): cryptographic receipts, Ed25519 key validation, and MCP receipt bindings", () => {
  test("L8, L10 [fixture]: resolveEd25519CryptoKey rejects private keys, non-Ed25519 CryptoKeys, and arbitrary non-JWK objects", async () => {
    const edPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const hmacKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign", "verify"]);
    const ecdsaPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;

    // Valid Ed25519 public CryptoKey resolves cleanly.
    const resolvedValid = await resolveEd25519CryptoKey(edPair.publicKey, crypto.subtle);
    assert.equal(resolvedValid, edPair.publicKey);

    // Private Ed25519 CryptoKey, non-Ed25519 CryptoKeys, and forged/arbitrary objects must return null.
    assert.equal(await resolveEd25519CryptoKey(edPair.privateKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey(hmacKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey(ecdsaPair.publicKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey({ foo: "bar" } as unknown as CryptoKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey({ type: "public", algorithm: { name: "RSA-PSS" }, usages: ["verify"] } as unknown as CryptoKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey({ type: "public", algorithm: { name: "Ed25519" }, usages: ["sign"] } as unknown as CryptoKey, crypto.subtle), null);
    assert.equal(await resolveEd25519CryptoKey(new Map() as unknown as CryptoKey, crypto.subtle), null);

    // verifyReceiptAsync fails closed when handed a private key or arbitrary object as publicKey.
    const signed = await createReceiptAsync({
      payload: { ok: true },
      issuedAt: "2027-01-01T00:00:00.000Z",
      algorithm: "ed25519",
      privateKey: edPair.privateKey,
      keyId: "ed-k1",
    });
    assert.equal((await verifyReceiptAsync(signed, { publicKey: edPair.privateKey })).ok, false);
    assert.equal((await verifyReceiptAsync(signed, { publicKey: { fake: true } as unknown as CryptoKey })).ok, false);
    assert.equal((await verifyReceiptAsync(signed, { publicKey: ecdsaPair.publicKey })).ok, false);
  });

  test("L8, L10 [fixture]: v1.1 receipts bind algorithm into receiptHash, reject downgrade/signature stripping, reject keyId on none, and enforce expectedAlgorithm", async () => {
    const hmacSecret = "h4-hmac-secret";
    const signed = createReceipt({
      payload: { metric: "revenue", total: 100 },
      issuedAt: "2027-01-01T00:00:00.000Z",
      algorithm: "hmac-sha256",
      key: hmacSecret,
      keyId: "k-prod-1",
    });
    assert.equal(signed.receiptVersion, "1.1");
    assert.equal(verifyReceipt(signed, { key: hmacSecret, expectedAlgorithm: "hmac-sha256" }).ok, true);

    // Reject v1.0 receiptVersion.
    const oldVer = { ...signed, receiptVersion: "1.0" };
    const oldVerRes = verifyReceipt(oldVer, { key: hmacSecret });
    assert.equal(oldVerRes.ok, false);
    assert.ok(oldVerRes.errors.some((e) => e.includes('expected "1.1"')));

    // Algorithm downgrade / signature stripping MUST invalidate receiptHash even WITHOUT requireSignature!
    const stripped = {
      receiptVersion: signed.receiptVersion,
      issuedAt: signed.issuedAt,
      prevHash: signed.prevHash,
      payload: signed.payload,
      payloadHash: signed.payloadHash,
      receiptHash: signed.receiptHash,
      algorithm: "none" as const,
    };
    const strippedRes = verifyReceipt(stripped);
    assert.equal(strippedRes.ok, false);
    assert.ok(strippedRes.errors.some((e) => e.includes("receiptHash mismatch")));

    // Chain link must also break if an attacker strips signature from entry 0.
    const r2 = createReceipt({
      payload: { step: 2 },
      issuedAt: "2027-01-01T00:01:00.000Z",
      prevHash: signed.receiptHash,
      algorithm: "hmac-sha256",
      key: hmacSecret,
    });
    const chainDowngraded = verifyReceiptChain([stripped, r2]);
    assert.equal(chainDowngraded.ok, false);
    assert.equal(chainDowngraded.failures[0]?.index, 0);

    // keyId on algorithm: "none" rejected at creation (sync & async) and verification.
    const errSync = refusal(() =>
      createReceipt({ payload: { a: 1 }, issuedAt: "2027-01-01T00:00:00Z", algorithm: "none", keyId: "bad-kid" }),
    );
    assert.equal(errSync.code, "E-TYPE");

    const errAsync = await refusalAsync(() =>
      createReceiptAsync({ payload: { a: 1 }, issuedAt: "2027-01-01T00:00:00Z", algorithm: "none", keyId: "bad-kid" }),
    );
    assert.equal(errAsync.code, "E-TYPE");

    const unsigned = createReceipt({ payload: { a: 1 }, issuedAt: "2027-01-01T00:00:00Z" });
    const withForgedKeyId = { ...unsigned, keyId: "spoofed-kid" };
    const kidRes = verifyReceipt(withForgedKeyId);
    assert.equal(kidRes.ok, false);
    assert.ok(kidRes.errors.some((e) => e.includes("keyId")));

    // expectedAlgorithm enforcement across single & chain sync/async verifiers.
    assert.equal(verifyReceipt(unsigned, { expectedAlgorithm: "none" }).ok, true);
    assert.equal(verifyReceipt(unsigned, { expectedAlgorithm: "hmac-sha256" }).ok, false);
    assert.equal(verifyReceipt(signed, { key: hmacSecret, expectedAlgorithm: "ed25519" }).ok, false);
    assert.equal((await verifyReceiptAsync(signed, { key: hmacSecret, expectedAlgorithm: "none" })).ok, false);
    assert.equal(verifyReceiptChain([signed, r2], { key: hmacSecret, expectedAlgorithm: "hmac-sha256" }).ok, true);
    assert.equal(verifyReceiptChain([signed, r2], { key: hmacSecret, expectedAlgorithm: "none" }).ok, false);
    assert.equal((await verifyReceiptChainAsync([signed, r2], { key: hmacSecret, expectedAlgorithm: "ed25519" })).ok, false);
  });

  test("L8, L10 [fixture]: verifyReceiptAsync, verifyReceiptChainAsync, and CLI verify-receipt reject dual HMAC+Ed25519 keys and handle invalid keys without throwing", async () => {
    const edPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const edPubJwk = await crypto.subtle.exportKey("jwk", edPair.publicKey);
    const hmacSecret = "dual-key-secret";

    const hmacReceipt = createReceipt({
      payload: { kind: "hmac" },
      issuedAt: "2027-01-01T00:00:00Z",
      algorithm: "hmac-sha256",
      key: hmacSecret,
    });
    const edReceipt = await createReceiptAsync({
      payload: { kind: "ed" },
      issuedAt: "2027-01-01T00:00:01Z",
      algorithm: "ed25519",
      privateKey: edPair.privateKey,
    });

    // Dual { key, publicKey } fails closed in verifyReceiptAsync and verifyReceiptChainAsync.
    const dualSingle = await verifyReceiptAsync(hmacReceipt, { key: hmacSecret, publicKey: edPair.publicKey });
    assert.equal(dualSingle.ok, false);
    assert.ok(dualSingle.errors.some((e) => e.includes("both") || e.includes("ambiguous")));

    const dualEd = await verifyReceiptAsync(edReceipt, { key: hmacSecret, publicKey: edPair.publicKey });
    assert.equal(dualEd.ok, false);

    const dualChain = await verifyReceiptChainAsync([hmacReceipt], { key: hmacSecret, publicKey: edPair.publicKey });
    assert.equal(dualChain.ok, false);

    // Non-throwing empty / invalid key validation in verifyReceipt & verifyReceiptAsync.
    for (const badKey of ["", new Uint8Array(0), 123 as unknown as string]) {
      const syncRes = verifyReceipt(hmacReceipt, { key: badKey });
      assert.equal(syncRes.ok, false);
      assert.equal(syncRes.signatureValid, false);
      const asyncRes = await verifyReceiptAsync(hmacReceipt, { key: badKey });
      assert.equal(asyncRes.ok, false);
      assert.equal(asyncRes.signatureValid, false);
    }

    // CLI chdf verify-receipt rejects combining HMAC and Ed25519 flags simultaneously.
    const dir = mkdtempSync(join(tmpdir(), "chdf-h4-cli-"));
    try {
      const receiptPath = join(dir, "r.json");
      const pubPath = join(dir, "pub.jwk.json");
      writeFileSync(receiptPath, JSON.stringify(hmacReceipt), "utf8");
      writeFileSync(pubPath, JSON.stringify(edPubJwk), "utf8");

      const cap1 = captureIo();
      const code1 = await runCli(
        ["verify-receipt", receiptPath, "--hmac-key", hmacSecret, "--public-key", JSON.stringify(edPubJwk)],
        cap1.io,
      );
      assert.equal(code1, 1);
      assert.ok(cap1.err.join("").includes("Cannot combine HMAC") && cap1.err.join("").includes("Ed25519"));

      const envKey = "CHDF_H4_TEST_HMAC_KEY";
      process.env[envKey] = hmacSecret;
      try {
        const cap2 = captureIo();
        const code2 = await runCli(
          ["verify-receipt", receiptPath, "--hmac-key-env", envKey, "--public-key-file", pubPath],
          cap2.io,
        );
        assert.equal(code2, 1);
        assert.ok(cap2.err.join("").includes("Cannot combine HMAC"));
      } finally {
        delete process.env[envKey];
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("L8, L10 [fixture]: strict ISO-8601 issuedAt parser rejects malformed/invalid dates and enforces exact nanosecond monotonicity across offsets", async () => {
    const invalidDates = [
      "1",
      "2027",
      "2027-01-01",
      "2027-01-01 00:00:00Z",
      "2027-02-29T00:00:00Z", // non-leap year
      "2027-02-31T00:00:00Z",
      "2027-04-31T00:00:00Z",
      "2027-13-01T00:00:00Z",
      "2027-01-01T24:00:00Z",
      "2027-01-01T00:60:00Z",
      "2027-01-01T00:00:60Z",
      "2027-01-01T00:00:00+25:00",
      "2027-01-01T00:00:00-00:60",
      "2027-01-01T00:00:00", // missing timezone offset
    ];
    for (const bad of invalidDates) {
      const err = refusal(() => createReceipt({ payload: { ok: 1 }, issuedAt: bad }));
      assert.equal(err.code, "E-VALUE", `expected E-VALUE for ${JSON.stringify(bad)}`);
    }

    // Valid leap-year timestamp with 9 fractional digits and positive timezone offset.
    const leap = createReceipt({ payload: { leap: true }, issuedAt: "2028-02-29T23:59:59.123456789+05:30" });
    assert.equal(verifyReceipt(leap).ok, true);

    // Exact nanosecond monotonicity across timezone offsets:
    // 2027-01-01T02:00:00.000000002+02:00 == 2027-01-01T00:00:00.000000002Z
    // 2027-01-01T00:00:00.000000001Z is 1 ns EARLIER (must fail requireMonotonicTime!).
    const t1 = createReceipt({ payload: { step: 1 }, issuedAt: "2027-01-01T02:00:00.000000002+02:00" });
    const t2Earlier = createReceipt({
      payload: { step: 2 },
      issuedAt: "2027-01-01T00:00:00.000000001Z",
      prevHash: t1.receiptHash,
    });
    const t2Later = createReceipt({
      payload: { step: 2 },
      issuedAt: "2027-01-01T00:00:00.000000003Z",
      prevHash: t1.receiptHash,
    });

    assert.equal(verifyReceiptChain([t1, t2Earlier], { requireMonotonicTime: true }).ok, false);
    assert.equal(verifyReceiptChain([t1, t2Later], { requireMonotonicTime: true }).ok, true);
    assert.equal((await verifyReceiptChainAsync([t1, t2Earlier], { requireMonotonicTime: true })).ok, false);
    assert.equal((await verifyReceiptChainAsync([t1, t2Later], { requireMonotonicTime: true })).ok, true);
  });

  test("L5, L8, L10 [fixture]: lossless ClickHouse L5 canonical serialization round-trips JSON and live chdb Table.toObjects()", async () => {
    const decVal = { unscaled: 12345n, scale: 2, toFixed: () => "123.45", toString: () => "123.45" };
    const instVal = { ticks: 1700000000123456n, precision: 6, tz: "UTC", epochMs: 1700000000123.456, toISOString: () => "2023-11-14T22:13:20.123456Z" };
    const dateVal = { days: 20089, toISOString: () => "2025-01-01" };
    const mapA = new Map<unknown, unknown>([["b", 2n], ["a", new Uint8Array([1, 2, 3])]]);
    const mapB = new Map<unknown, unknown>([["a", new Uint8Array([1, 2, 3])], ["b", 2n]]);

    // Map serialization is insertion-order independent.
    assert.equal(canonicalJson(mapA), canonicalJson(mapB));

    // Invalid Date still fails with E-VALUE.
    const badDateErr = refusal(() => canonicalJson(new Date(Number.NaN)));
    assert.equal(badDateErr.code, "E-VALUE");

    // Circular Map fails with E-VALUE.
    const cycMap = new Map<unknown, unknown>();
    cycMap.set("self", cycMap);
    assert.equal(refusal(() => canonicalJson(cycMap)).code, "E-VALUE");

    const richPayload = {
      big: 9007199254740993n,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      ninf: Number.NEGATIVE_INFINITY,
      jsDate: new Date("2027-01-02T03:04:05.678Z"),
      bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      dec: decVal,
      inst: instVal,
      d: dateVal,
      m: mapA,
    };
    const r = createReceipt({ payload: richPayload, issuedAt: "2027-01-02T00:00:00Z", algorithm: "hmac-sha256", key: "l5-key" });
    assert.equal(r.payloadHash, hashPayload(richPayload));
    assert.equal(verifyReceipt(r, { key: "l5-key" }).ok, true);

    // JSON.stringify + JSON.parse round-trip MUST verify cleanly with identical payloadHash!
    const roundTripped = JSON.parse(JSON.stringify(r)) as unknown;
    const rtCheck = verifyReceipt(roundTripped, { key: "l5-key" });
    assert.equal(rtCheck.ok, true, rtCheck.errors.join("; "));
    assert.equal(rtCheck.payloadHash, r.payloadHash);

    // Live chDB Table.toObjects() with UInt64 (bigint), Decimal, DateTime64, Date, Map, Float64 NaN/Inf.
    const conn = await connectLocal({ databases: ["h4_l5"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS h4_l5");
      await conn.exec("DROP TABLE IF EXISTS h4_l5.samples");
      await conn.exec(`CREATE TABLE h4_l5.samples (
        id UInt64,
        d Date,
        ts DateTime64(6, 'UTC'),
        amt Decimal(10, 2),
        score Float64,
        tags Map(String, Int64)
      ) ENGINE = MergeTree ORDER BY id`);
      await conn.exec(`INSERT INTO h4_l5.samples VALUES
        (9007199254740995, '2027-01-02', '2027-01-02 03:04:05.123456', 1234.56, nan, {'k2': 2, 'k1': 1}),
        (9007199254740996, '2027-01-03', '2027-01-03 04:05:06.654321', -9.05, inf, {'a': 10})`);
      await conn.refresh();
      const tbl = await conn.table("h4_l5", "samples").open();
      const rows = (await tbl.sortBy("id").collect()).toObjects();
      assert.equal(rows.length, 2);

      const liveReceipt = createReceipt({
        payload: { rows },
        issuedAt: "2027-01-03T00:00:00Z",
        algorithm: "hmac-sha256",
        key: "l5-live-key",
      });
      assert.equal(verifyReceipt(liveReceipt, { key: "l5-live-key" }).ok, true);
      assert.equal(verifyReceipt(JSON.parse(JSON.stringify(liveReceipt)), { key: "l5-live-key" }).ok, true);
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });

  test("L8, L10 [fixture]: ledger.append(null) fails with E-TYPE and chain verification never advances headHash past unverified entries", async () => {
    const ledger = createReceiptLedger({ key: "chain-k" });
    assert.equal(refusal(() => ledger.append(null as never)).code, "E-TYPE");
    assert.equal(refusal(() => ledger.append({ issuedAt: "2027-01-01T00:00:00Z" } as never)).code, "E-TYPE");
    assert.equal((await refusalAsync(() => ledger.appendAsync(null as never))).code, "E-TYPE");
    assert.equal((await refusalAsync(() => ledger.appendAsync({ issuedAt: "2027-01-01T00:00:00Z" } as never))).code, "E-TYPE");

    const r1 = ledger.append({ payload: { step: 1 }, issuedAt: "2027-01-01T00:00:00Z" });
    const r2 = ledger.append({ payload: { step: 2 }, issuedAt: "2027-01-01T00:01:00Z" });
    const r3 = ledger.append({ payload: { step: 3 }, issuedAt: "2027-01-01T00:02:00Z" });

    // Tamper r2's payload and forge a chain where r3 points to a forged receiptHash at index 1.
    const forgedHash = "f".repeat(64);
    const forgedR2 = { ...r2, payload: { step: 999 }, receiptHash: forgedHash };
    const chainedToForgedR3 = createReceipt({
      payload: { step: 3 },
      issuedAt: "2027-01-01T00:02:00Z",
      prevHash: forgedHash,
      algorithm: "hmac-sha256",
      key: "chain-k",
    });

    const syncRes = verifyReceiptChain([r1, forgedR2, chainedToForgedR3], { key: "chain-k" });
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.headHash, r1.receiptHash, "headHash must remain at last verified receipt r1");
    assert.deepEqual(syncRes.failures.map((f) => f.index), [1, 2]);

    const asyncRes = await verifyReceiptChainAsync([r1, forgedR2, chainedToForgedR3], { key: "chain-k" });
    assert.equal(asyncRes.ok, false);
    assert.equal(asyncRes.headHash, r1.receiptHash);
    assert.deepEqual(asyncRes.failures.map((f) => f.index), [1, 2]);

    // Original untampered chain stays valid and ends at r3.
    const okRes = verifyReceiptChain([r1, r2, r3], { key: "chain-k" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.headHash, r3.receiptHash);
  });

  test("L8, L10, L11 [fixture]: MCP server binds paramsHash, rowsHash (post-redaction), asOf, settingsHash, ledgerHash and attaches compact receipt to all 4 audited tool responses", async () => {
    const conn = await connectLocal({ databases: ["h4_mcp"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS h4_mcp");
      await conn.exec("DROP TABLE IF EXISTS h4_mcp.trades");
      await conn.exec("CREATE TABLE h4_mcp.trades (sym LowCardinality(String), price Float64, qty UInt32, secret_note String) ENGINE = MergeTree ORDER BY sym");
      await conn.exec("INSERT INTO h4_mcp.trades VALUES ('AAPL', 150.0, 10, 'top-secret-1'), ('MSFT', 320.0, 5, 'top-secret-2')");
      await conn.refresh();

      const tradesRef = tableRef("h4_mcp", "trades", {
        sym: t.LowCardinality(t.String),
        price: t.Float64,
        qty: t.UInt32,
        secret_note: t.String,
      });
      const model = createModel(
        {
          db: { h4_mcp: { trades: tradesRef } },
          table: () => tradesRef,
          catalogVersion: "h4-mcp-test",
        } as never,
        {
          h4_mcp: {
            trades: {
              measures: (r: any) => ({
                trades: count(),
                volume: r.qty.sum(),
              }),
            },
          },
        },
      );

      const sealedFrame = tradesRef
        .filter((r) => r.sym.eq(param("sym")))
        .groupBy("sym")
        .agg((r) => ({ n: count(), vol: r.qty.sum() }));
      const sealedDirect = seal({ by_sym: sealedFrame }, { target: "direct" });
      const sealedEndpoints = seal({ by_sym: sealedFrame }, { target: "endpoints" });

      let tick = 0;
      const clock = () => `2027-01-02T12:00:0${tick++}.000Z`;
      const asOfIso = "2027-01-02T11:59:00.000Z";
      const hmacKey = "h4-mcp-hmac";

      // Server without receipts must NOT attach receipt field.
      const noReceiptSrv = createMcpServer({ model, conn });
      const plainRes = await noReceiptSrv.callTool("query_semantic_model", {
        request: { from: "h4_mcp.trades", by: ["sym"], measures: ["trades"] },
      });
      const plainParsed = JSON.parse(plainRes.content[0]!.text) as Record<string, unknown>;
      assert.equal("receipt" in plainParsed, false);

      const server = createMcpServer({
        model,
        conn,
        manifest: sealedDirect.manifest,
        allowSafePlans: true,
        maxRows: 50,
        redactColumns: ["secret_note"],
        now: () => asOfIso,
        receipts: {
          algorithm: "hmac-sha256",
          key: hmacKey,
          keyId: "mcp-h4",
          clock,
        },
      });

      const extractToolJson = (res: { readonly content: readonly { readonly text: string }[] }): Record<string, unknown> =>
        JSON.parse(res.content[0]!.text) as Record<string, unknown>;

      // 1. query_semantic_model
      const semRes = await server.callTool("query_semantic_model", {
        request: { from: "h4_mcp.trades", by: ["sym"], measures: ["trades", "volume"] },
      });
      assert.equal(semRes.isError, undefined);
      const semJson = extractToolJson(semRes);
      const semRec = semJson["receipt"] as Record<string, unknown>;
      assert.equal(typeof semRec?.["receiptHash"], "string");
      assert.equal(semRec?.["algorithm"], "hmac-sha256");
      assert.equal(semRec?.["keyId"], "mcp-h4");
      assert.equal(typeof (semRec?.["signature"] as Record<string, unknown>)?.["sig"], "string");

      // 2. run_sealed_query (direct target executing live against conn with settingsHash)
      const sealRes = await server.callTool("run_sealed_query", { query: "by_sym", params: { sym: "AAPL" } });
      assert.equal(sealRes.isError, undefined);
      const sealJson = extractToolJson(sealRes);
      assert.ok(sealJson["receipt"], "run_sealed_query must include compact receipt");

      // 3. query_safe_plan
      const safeIr = tradesRef.groupBy("sym").agg((r) => ({ vol: r.qty.sum() })).toIR();
      const safeRes = await server.callTool("query_safe_plan", { plan: safeIr });
      assert.equal(safeRes.isError, undefined);
      const safeJson = extractToolJson(safeRes);
      assert.ok(safeJson["receipt"], "query_safe_plan must include compact receipt");

      // 4. chdf_app_drilldown
      const ddRes = await server.callTool("chdf_app_drilldown", {
        request: { from: "h4_mcp.trades", by: ["sym"], measures: ["trades"] },
        dimension: "sym",
        value: "MSFT",
      });
      assert.equal(ddRes.isError, undefined);
      const ddJson = extractToolJson(ddRes);
      assert.ok(ddJson["receipt"], "chdf_app_drilldown must include compact receipt");

      // Inspect full ledger chain and verify bindings + cryptographic validity.
      const chainDoc = JSON.parse(server.readResource(MCP_RECEIPTS_RESOURCE_URI).text) as {
        receipts: Array<{
          tool: string;
          receiptHash: string;
          payload: Record<string, unknown>;
        }>;
        verification: { ok: boolean; count: number };
      };
      assert.equal(chainDoc.verification.ok, true);
      assert.equal(chainDoc.receipts.length, 4);

      for (const rec of chainDoc.receipts) {
        assert.match(String(rec.payload["paramsHash"]), /^[0-9a-f]{64}$/, `${rec.tool} missing paramsHash`);
        assert.match(String(rec.payload["rowsHash"]), /^[0-9a-f]{64}$/, `${rec.tool} missing rowsHash`);
        assert.match(String(rec.payload["settingsHash"]), /^[0-9a-f]{64}$/, `${rec.tool} missing settingsHash`);
      }

      // query_semantic_model, query_safe_plan, chdf_app_drilldown all pass through runFrameWithGuardrails -> bind asOf & ledgerHash.
      const rSem = chainDoc.receipts[0]!;
      const rSeal = chainDoc.receipts[1]!;
      const rSafe = chainDoc.receipts[2]!;
      const rDd = chainDoc.receipts[3]!;
      assert.equal(rSem.payload["asOf"], asOfIso);
      assert.match(String(rSem.payload["ledgerHash"]), /^[0-9a-f]{64}$/);
      assert.equal(rSafe.payload["asOf"], asOfIso);
      assert.match(String(rSafe.payload["ledgerHash"]), /^[0-9a-f]{64}$/);
      assert.equal(rDd.payload["asOf"], asOfIso);
      assert.match(String(rDd.payload["ledgerHash"]), /^[0-9a-f]{64}$/);
      const directSettings =
        sealedDirect.manifest.target === "direct" ? sealedDirect.manifest.queries[0]!.settings : [];
      assert.equal(
        rSeal.payload["settingsHash"],
        hashPayload([
          ...directSettings,
          ["max_result_rows", "51"],
          ["result_overflow_mode", "break"],
        ]),
      );
      assert.equal(rSeal.payload["paramsHash"], hashPayload([{ name: "sym", type: "String", value: "AAPL" }]));
      assert.notEqual(rSeal.payload["paramsHash"], hashPayload([{ name: "sym", type: "String", value: "MSFT" }]));
      assert.equal(rSeal.payload["rowsHash"], hashPayload(sealJson["rows"]));
      assert.notEqual(rSem.payload["rowsHash"], rDd.payload["rowsHash"], "different result rows must yield different rowsHash");

      // Also verify sealedExecutor endpoint redaction: rowsHash hashes POST-REDACTION rows (never raw secret_note).
      const epServer = createMcpServer({
        model,
        conn,
        manifest: sealedEndpoints.manifest,
        sealedExecutor: async (_entry, params) => [{ sym: String(params["sym"] ?? "AAPL"), n: 1, vol: 10, secret_note: "raw-secret" }],
        redactColumns: ["secret_note"],
        receipts: { algorithm: "hmac-sha256", key: hmacKey, clock },
      });
      const epRes = await epServer.callTool("run_sealed_query", { query: "by_sym", params: { sym: "AAPL" } });
      assert.equal(epRes.isError, undefined);
      const epChain = JSON.parse(epServer.readResource(MCP_RECEIPTS_RESOURCE_URI).text) as {
        receipts: Array<{ payload: Record<string, unknown> }>;
      };
      assert.equal(epChain.receipts[0]!.payload["rowsHash"], hashPayload([{ sym: "AAPL", n: 1, vol: 10, secret_note: "[REDACTED]" }]));
      assert.notEqual(epChain.receipts[0]!.payload["rowsHash"], hashPayload([{ sym: "AAPL", n: 1, vol: 10, secret_note: "raw-secret" }]));

      // Tool response compact receipt hashes match the ledger receipt hashes.
      assert.equal((semJson["receipt"] as Record<string, unknown>)["receiptHash"], rSem.receiptHash);
      assert.equal((sealJson["receipt"] as Record<string, unknown>)["receiptHash"], rSeal.receiptHash);
      assert.equal((safeJson["receipt"] as Record<string, unknown>)["receiptHash"], rSafe.receiptHash);
      assert.equal((ddJson["receipt"] as Record<string, unknown>)["receiptHash"], rDd.receiptHash);

      // Verify exported chain externally with expectedAlgorithm.
      const extVerify = verifyReceiptChain(chainDoc.receipts, { key: hmacKey, expectedAlgorithm: "hmac-sha256" });
      assert.equal(extVerify.ok, true);
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });
});

describe("Wave H4 (#807): Feldera/DBSP incrementalization fixes", () => {
  const trades = tableRef("mkt", "trades", {
    id: t.UInt64,
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    ts_null: t.Nullable(t.DateTime64(3, "UTC")),
    rec_at: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.Int64,
    fee: t.Nullable(t.Float64),
    dec: t.Decimal(10, 2),
    big_dec: t.Decimal(76, 40),
    code: t.FixedString(16),
  }).withRoles({ entityKeys: ["id"], eventTime: "ts" });

  const quotes = tableRef("mkt", "quotes", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    bid: t.Float64,
    ask: t.Float64,
  }).withRoles({ eventTime: "ts", lateness: "2m" });

  const unannotated = tableRef("ref", "notes", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    note: t.String,
  });

  test("L10 [fixture]: planIncrementalization returns route 'blocked' when every engine is blocked", () => {
    const blockedFrame = trades.filter((r) => r.sym.eq(param("sym")));
    const plan = planIncrementalization(blockedFrame);
    const route: IncrementalizationRoute = plan.route;
    assert.equal(route, "blocked");
    assert.equal(plan.clickhouseMvSql, undefined);
    assert.equal(plan.felderaSql, undefined);
    assert.ok(plan.blockers.some((b) => b.engine === "clickhouse-refreshable-mv"));

    const prefRefBlocked = planIncrementalization(blockedFrame, { prefer: "clickhouse-refreshable" });
    assert.equal(prefRefBlocked.route, "blocked");
    assert.equal(prefRefBlocked.clickhouseMvSql, undefined);

    const prefFelderaBlocked = planIncrementalization(blockedFrame, { prefer: "feldera-dbsp" });
    assert.equal(prefFelderaBlocked.route, "blocked");
    assert.equal(prefFelderaBlocked.felderaSql, undefined);
    assert.ok(prefFelderaBlocked.blockers.some((b) => b.engine === "feldera-dbsp"));
  });

  test("S4, S14, L10 [fixture]: dt.diff normalizes all chdf units, dt.dayOfWeek emits ISODOW, sum honors S4/minCount+distinct, and DIV/INT_DIV_OR_NULL/MOD_OR_NULL honor S14", () => {
    const units = [
      ["s", "TIMESTAMPDIFF(SECOND,"],
      ["m", "TIMESTAMPDIFF(MINUTE,"],
      ["h", "TIMESTAMPDIFF(HOUR,"],
      ["d", "TIMESTAMPDIFF(DAY,"],
      ["w", "TIMESTAMPDIFF(WEEK,"],
      ["mo", "TIMESTAMPDIFF(MONTH,"],
      ["q", "TIMESTAMPDIFF(QUARTER,"],
      ["y", "TIMESTAMPDIFF(YEAR,"],
      ["ms", "TIMESTAMPDIFF(MICROSECOND,"],
      ["us", "TIMESTAMPDIFF(MICROSECOND,"],
      ["ns", "TIMESTAMPDIFF(MICROSECOND,"],
    ] as const;

    for (const [unit, expectedFrag] of units) {
      const f = trades.assign((r) => ({ delta: r.ts.dt.diff(r.rec_at, unit) })).select("delta");
      const prog = emitFelderaSql(f);
      assert.ok(prog.viewDdl.includes(expectedFrag), `unit ${unit}: ${prog.viewDdl}`);
      if (unit === "ns") {
        assert.ok(prog.warnings.some((w) => w.includes("microsecond")));
      }
    }

    // dt.dayOfWeek -> EXTRACT(ISODOW FROM ...)
    const dowProg = emitFelderaSql(trades.assign((r) => ({ dow: r.ts.dt.dayOfWeek() })).select("dow"));
    assert.ok(dowProg.viewDdl.includes("EXTRACT(ISODOW FROM"), dowProg.viewDdl);
    assert.ok(!dowProg.viewDdl.includes("EXTRACT(DOW FROM"), dowProg.viewDdl);

    // S4 sum() COALESCE(..., 0) & minCount + distinct uses COUNT(DISTINCT ...)
    const aggProg = emitFelderaSql(
      trades.groupBy("sym").agg((r) => ({
        s_plain: r.fee.sum(),
        s_min_dist: r.fee.sum({ minCount: 2 }).distinct(),
      })),
    );
    assert.ok(aggProg.viewDdl.includes("COALESCE(SUM("), aggProg.viewDdl);
    assert.ok(aggProg.viewDdl.includes("COUNT(DISTINCT "), aggProg.viewDdl);
    assert.ok(aggProg.viewDdl.includes(">= 2"), aggProg.viewDdl);

    // S14 DIV, floordiv (INT_DIV_OR_NULL), mod (MOD_OR_NULL) for int and float types.
    const arithProg = emitFelderaSql(
      trades.assign((r) => ({
        d_int: r.qty.div(2),
        fd_int: r.qty.floordiv(2),
        fd_flt: r.price.floordiv(2.5),
        fd_cast: r.qty.cast(t.Float64).floordiv(2.5),
        m_int: r.qty.mod(3),
        m_flt: r.price.mod(2.5),
        m_cast: r.qty.cast(t.Float64).mod(2.5),
      })).select("d_int", "fd_int", "fd_flt", "fd_cast", "m_int", "m_flt", "m_cast"),
    );
    assert.ok(arithProg.viewDdl.includes("CAST(") && arithProg.viewDdl.includes("AS DOUBLE) / NULLIF(CAST("), arithProg.viewDdl);
    assert.ok(arithProg.viewDdl.includes("WHEN 2 = 0 THEN NULL ELSE CAST(FLOOR("), arithProg.viewDdl);
    assert.ok(arithProg.viewDdl.includes("WHEN 2.5 = 0 THEN NULL ELSE FLOOR(CAST("), arithProg.viewDdl);
    assert.ok(arithProg.viewDdl.includes("WHEN 3 = 0 THEN NULL WHEN MOD("), arithProg.viewDdl);
    assert.ok(arithProg.viewDdl.includes("WHEN 2.5 = 0 THEN NULL ELSE (CAST("), arithProg.viewDdl);
  });

  test("S17, L10 [fixture]: composite window expressions push OVER to leaf aggs, LAST_VALUE gets unbounded frame, windowed where uses IGNORE NULLS, and roll honors minPeriods/closed/NULL time", () => {
    // 1. Composite window expression: (mean(price) - min(price)) OVER (PARTITION BY sym), sum(price) / count() OVER (...)
    const compProg = emitFelderaSql(
      trades.assign((r) => ({
        spread: r.price.mean().sub(r.price.min()).over({ by: "sym" }),
        avg_ratio: r.price.sum().div(count()).over({ by: "sym" }),
      })).select("spread", "avg_ratio"),
    );
    assert.ok(compProg.viewDdl.includes('AVG("_chdf_p0"."price") OVER (PARTITION BY "_chdf_p0"."sym")'), compProg.viewDdl);
    assert.ok(compProg.viewDdl.includes('MIN("_chdf_p0"."price") OVER (PARTITION BY "_chdf_p0"."sym")'), compProg.viewDdl);
    assert.ok(compProg.viewDdl.includes('COALESCE(SUM("_chdf_p0"."price") OVER (PARTITION BY "_chdf_p0"."sym"), 0)'), compProg.viewDdl);
    assert.ok(compProg.viewDdl.includes('COUNT(*) OVER (PARTITION BY "_chdf_p0"."sym")'), compProg.viewDdl);
    assert.ok(!compProg.viewDdl.includes(")) OVER ("), "OVER must attach to leaf aggs, never outer binary op");

    // 2. over() with first/last + S1 total orderBy appends unbounded frame; where() on nullable fee emits IGNORE NULLS warning.
    const uniqueTrades = trades.expect(law.unique("id"), { assume: true });
    const flProg = emitFelderaSql(
      uniqueTrades.assign((r) => ({
        last_px: r.price.last({ orderBy: ["ts", "id"] }).over({ by: "sym" }),
        first_fee: r.fee.first({ orderBy: ["ts", "id"] }).where(r.qty.gt(0)).over({ by: "sym" }),
      })).select("last_px", "first_fee"),
    );
    assert.ok(flProg.viewDdl.includes("ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING"), flProg.viewDdl);
    assert.ok(flProg.viewDdl.includes("FIRST_VALUE((CASE WHEN"), flProg.viewDdl);
    assert.ok(flProg.viewDdl.includes("IGNORE NULLS OVER ("), flProg.viewDdl);
    assert.ok(flProg.warnings.some((w) => w.includes("IGNORE NULLS")), flProg.warnings.join("; "));
    // Non-nullable price with where() should NOT warn when bound cleanly.
    const nonNullFl = emitFelderaSql(
      uniqueTrades.assign((r) => ({
        first_px: r.price.first({ orderBy: ["ts", "id"] }).where(r.qty.gt(0)).over({ by: "sym" }),
      })).select("first_px"),
    );
    assert.equal(nonNullFl.warnings.some((w) => w.includes("IGNORE NULLS")), false);

    // 3. S17 rolling windows: minPeriods, closed: "right" vs "both", and nullable time key guard.
    const rollRight = emitFelderaSql(
      trades.assign((r) => ({
        ma_right: r.price.mean().roll({ on: "ts_null", window: "10s", by: ["sym"], closed: "right", minPeriods: 3 }),
      })).select("ma_right"),
    );
    assert.ok(rollRight.viewDdl.includes('"_chdf_p0"."ts_null" IS NOT NULL'), rollRight.viewDdl);
    assert.ok(rollRight.viewDdl.includes("IS NULL THEN 1 ELSE 0 END"), rollRight.viewDdl);
    assert.ok(rollRight.viewDdl.includes(">= 3"), rollRight.viewDdl);
    // DateTime64(3) has 1ms tick: closed: "right" on 10s -> 9.999s (9999000 microseconds) PRECEDING.
    assert.ok(rollRight.viewDdl.includes("9999000") || rollRight.viewDdl.includes("9.999"), rollRight.viewDdl);

    const rollBoth = emitFelderaSql(
      trades.assign((r) => ({
        ma_both: r.price.mean().roll({ on: "ts", window: "10s", by: ["sym"], closed: "both", minPeriods: 1 }),
      })).select("ma_both"),
    );
    assert.ok(rollBoth.viewDdl.includes("INTERVAL '10' SECOND PRECEDING"), rollBoth.viewDdl);
  });

  test("S20, L10 [fixture]: asofJoin keeps single-inequality MATCH_CONDITION, handles recordedAt cutoff/refusal, applies post-join S20 tolerance, and emits validateMatch statusAs", () => {
    // 1. Left ASOF JOIN with tolerance + validateMatch + recordedAt cutoff + downstream filter on statusAs.
    const asofLeft = trades
      .asofJoin(quotes, {
        on: "sym",
        time: "ts",
        how: "left",
        tolerance: "5s",
        tieBreak: "unique",
        recordedAt: { right: "r_rec", cutoff: lit(new Date("2027-01-01T00:00:00Z"), t.DateTime64(3, "UTC")), allowExact: true },
        validateMatch: { valid: (r) => r.ask.gt(r.bid), as: "match_status" },
      })
      .filter((r) => r.match_status.eq("valid"));
    const leftProg = emitFelderaSql(asofLeft);
    // MATCH_CONDITION must contain ONLY the single primary inequality (no AND).
    const mcMatch = /MATCH_CONDITION \(([^)]+)\)/.exec(leftProg.viewDdl);
    assert.ok(mcMatch, `Expected MATCH_CONDITION in ${leftProg.viewDdl}`);
    assert.ok(!mcMatch[1]!.includes("AND"), `MATCH_CONDITION must be a single inequality, got: ${mcMatch[1]}`);
    // recordedAt cutoff applied as right-subquery WHERE pre-filter.
    assert.ok(leftProg.viewDdl.includes("WHERE TIMESTAMP '2027-01-01 00:00:00.000' >="), leftProg.viewDdl);
    // Left join tolerance applied via CASE WHEN nullification (preserves left rows per S20).
    assert.ok(leftProg.viewDdl.includes("INTERVAL '5' SECOND)) THEN"), leftProg.viewDdl);
    // validateMatch statusAs emitted and referenced by downstream filter.
    assert.ok(leftProg.viewDdl.includes("'unmatched'"), leftProg.viewDdl);
    assert.ok(leftProg.viewDdl.includes("'valid'"), leftProg.viewDdl);
    assert.ok(leftProg.viewDdl.includes("'invalid'"), leftProg.viewDdl);
    assert.ok(leftProg.viewDdl.includes('AS "match_status"'), leftProg.viewDdl);
    assert.ok(leftProg.viewDdl.includes('"match_status" = \'valid\''), leftProg.viewDdl);

    // 2. Inner ASOF JOIN with tolerance applies WHERE post-join filter (not inside MATCH_CONDITION).
    const asofInner = trades.asofJoin(quotes, {
      on: "sym",
      time: "ts",
      how: "inner",
      tolerance: "10s",
      tieBreak: "unique",
    });
    const innerProg = emitFelderaSql(asofInner);
    const mcInner = /MATCH_CONDITION \(([^)]+)\)/.exec(innerProg.viewDdl);
    assert.ok(mcInner && !mcInner[1]!.includes("AND"), innerProg.viewDdl);
    assert.ok(innerProg.viewDdl.includes("WHERE (") && innerProg.viewDdl.includes("INTERVAL '10' SECOND"), innerProg.viewDdl);

    // 3. Per-row bitemporal recordedAt { left, right } fails cleanly with E-CAPABILITY.
    const asofBitemp = trades.asofJoin(quotes, {
      on: "sym",
      time: "ts",
      how: "left",
      tieBreak: "unique",
      recordedAt: { left: "rec_at", right: "r_rec" },
    });
    assert.equal(refusal(() => emitFelderaSql(asofBitemp)).code, "E-CAPABILITY");
  });

  test("L10 [fixture]: inferLateness preserves source role.lateness, attaches per-scan LATENESS only to annotated tables, handles empty partition keys, strict Decimal/FixedString DDL, and collision-free table names", () => {
    // 1. Per-scan LATENESS & preserved role.lateness across join with unannotated table sharing column `ts`.
    const j = trades
      .join(quotes, { on: "sym", how: "inner" })
      .join(unannotated, { on: "sym", how: "left", suffix: "_n" });
    const prog = emitFelderaSql(j);
    assert.equal(prog.inferredLateness.source, "role.lateness");
    assert.equal(prog.inferredLateness.seconds, 120);

    const quotesTbl = prog.tables.find((tb) => tb.table === "quotes")!;
    const notesTbl = prog.tables.find((tb) => tb.table === "notes")!;
    const tradesTbl = prog.tables.find((tb) => tb.table === "trades")!;
    assert.equal(quotesTbl.latenessColumn, "ts");
    assert.equal(quotesTbl.latenessInterval, "INTERVAL '2' MINUTE");
    assert.ok(quotesTbl.ddl.includes("LATENESS INTERVAL '2' MINUTE"));
    assert.equal(tradesTbl.latenessColumn, "ts");
    assert.equal(notesTbl.latenessColumn, undefined, "unannotated table sharing column `ts` must NOT get LATENESS");
    assert.ok(!notesTbl.ddl.includes("LATENESS"), notesTbl.ddl);

    // 2. Empty by in limitBy and empty key in latestBy IR nodes omit PARTITION BY cleanly (plus qualify works cleanly).
    const sortedFr = trades.sortBy(desc("price")) as unknown as Fr;
    const emptyLbFrame = after(
      sortedFr,
      { kind: "limitBy", source: sortedFr.node, n: 3, offset: 0, by: [] },
      sortedFr.cols,
    );
    const lbEmptyProg = emitFelderaSql(emptyLbFrame as never);
    assert.ok(!lbEmptyProg.viewDdl.includes("PARTITION BY"), lbEmptyProg.viewDdl);
    assert.ok(lbEmptyProg.viewDdl.includes("ROW_NUMBER() OVER (ORDER BY"), lbEmptyProg.viewDdl);

    const latestFr = trades.latestBy({ key: "sym", orderBy: "ts" }) as unknown as Fr;
    const emptyLtFrame = after(
      trades as unknown as Fr,
      { ...(latestFr.node as Extract<Fr["node"], { kind: "latestBy" }>), key: [] },
      latestFr.cols,
    );
    const ltEmptyProg = emitFelderaSql(emptyLtFrame as never);
    assert.ok(!ltEmptyProg.viewDdl.includes("PARTITION BY"), ltEmptyProg.viewDdl);
    assert.ok(ltEmptyProg.viewDdl.includes("ROW_NUMBER() OVER (ORDER BY"), ltEmptyProg.viewDdl);

    const qualProg = emitFelderaSql(trades.qualify((r) => rowNumber({ orderBy: desc(r.ts) }).over({ by: "sym" }).eq(1)));
    assert.ok(qualProg.viewDdl.includes("ROW_NUMBER() OVER (PARTITION BY"), qualProg.viewDdl);

    // 3. Strict Decimal(P, S), clamped Decimal(76, 40) warning, and FixedString(16) -> BINARY(16).
    const ddlProg = emitFelderaSql(trades.select("dec", "big_dec", "code"));
    const ddl = ddlProg.tables[0]!.ddl;
    assert.ok(ddl.includes('"dec" DECIMAL(10, 2) NOT NULL'), ddl);
    assert.ok(ddl.includes('"big_dec" DECIMAL(38, 38) NOT NULL'), ddl);
    assert.ok(ddl.includes('"code" BINARY(16) NOT NULL'), ddl);
    assert.ok(ddlProg.warnings.some((w) => w.includes("DECIMAL(38")), ddlProg.warnings.join("; "));

    // 4. Collision-free DDL table disambiguation: db1.a_b vs db1_a.b vs default.db1_a_b.
    const t1 = tableRef("db1", "a_b", { k: t.Int64, v1: t.Int64 });
    const t2 = tableRef("db1_a", "b", { k: t.Int64, v2: t.Int64 });
    const t3 = tableRef("default", "db1_a_b", { k: t.Int64, v3: t.Int64 });
    const colProg = emitFelderaSql(t1.join(t2, { on: "k" }).join(t3, { on: "k" }));
    const ddlNames = colProg.tables.map((tb) => tb.name);
    assert.equal(new Set(ddlNames).size, 3, `Expected 3 unique DDL table names, got ${JSON.stringify(ddlNames)}`);
  });
});

describe("Wave H4 (#807): MV latency guard comment/probe accuracy & schema-independent VDE rollback", () => {
  test("L8, L10 [fixture]: checkMvLatencyGuard comment-aware assertSingleSelectSql blocks comment-smuggled multi-statement SQL and allows leading comments & quoted identifiers", async () => {
    const fakeConn = {
      queryAsync: async () => JSON.stringify({ data: [{ _chdf_ok: 1 }] }),
    };
    const mvSpec = { viewSelectSql: "SELECT 1 AS a" };

    // Multi-statement smuggling hidden behind single-line or block comments must be rejected.
    const hostileProbes = [
      "SELECT 1 -- '\n; DROP TABLE evil",
      "SELECT 1 /* ' */; DROP TABLE evil",
      "/* comment */ DROP TABLE evil",
      "SELECT 1 /* unclosed comment",
      "SELECT 'unclosed string",
      "SELECT 1; SELECT 2",
    ];
    for (const probe of hostileProbes) {
      const err = await refusalAsync(() => checkMvLatencyGuard(fakeConn, mvSpec, probe));
      assert.ok(err.code === "E-TYPE" || err.code === "E-IR", `Unexpected code ${err.code} for ${probe}`);
    }

    // Also validate viewSelectSql itself against comment-smuggled statements.
    await refusalAsync(() => checkMvLatencyGuard(fakeConn, { viewSelectSql: "SELECT 1 -- '\n; DROP TABLE evil" }, [{ a: 1 }]));

    // Leading comments and double-quoted identifiers containing semicolons are valid single SELECTs.
    const okLead = await checkMvLatencyGuard(fakeConn, mvSpec, "/* probe */ -- header\nSELECT 1 AS \"col;name\"");
    assert.equal(okLead.ok, true);
  });

  test("L8, L9 [fixture]: checkMvLatencyGuard executes mvSpec over local sampleRows without touching source table and evaluates SQL probes through mvSpec on chdb", async () => {
    const conn = await connectLocal({ databases: ["h4_guard"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS h4_guard");

      // 1. Source table `nonexistent_live_tbl` DOES NOT EXIST in ClickHouse!
      // Local sampleRows must feed `_chdf_mv_sample` into `mvSpec` without touching the missing table.
      const phantomRef = tableRef("h4_guard", "nonexistent_live_tbl", {
        sym: t.String,
        amount: t.Float64,
      });
      const phantomMv = synthesizeMv(
        phantomRef.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() })),
      );

      const localOk = await checkMvLatencyGuard(
        conn,
        phantomMv,
        [
          { sym: "AAPL", amount: 10 },
          { sym: "AAPL", amount: 20 },
          { sym: "MSFT", amount: 5 },
        ],
        { maxRows: 10, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(localOk.ok, true, localOk.violations.join("; "));
      assert.equal(localOk.rowsEvaluated, 3);

      // 2. Local sampleRows with an exploding MV (arrayJoin producing > maxRows output rows from 1 input row) trips maxRows guard!
      const fanoutSpec = {
        viewSelectSql: "SELECT sym, x FROM `h4_guard`.`nonexistent_live_tbl` ARRAY JOIN range(10) AS x",
      };
      const fanoutRes = await checkMvLatencyGuard(
        conn,
        fanoutSpec,
        [{ sym: "AAPL" }],
        { maxRows: 5, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(fanoutRes.ok, false);
      assert.ok(fanoutRes.violations.some((v) => v.includes("exceeds maxRows (5)")));

      // 3. SQL probe actually feeds mvSpec's GROUP BY query (3 input rows -> 2 grouped output rows).
      const probeOk = await checkMvLatencyGuard(
        conn,
        phantomMv,
        "SELECT 'AAPL' AS sym, 10.0 AS amount UNION ALL SELECT 'AAPL' AS sym, 20.0 AS amount UNION ALL SELECT 'MSFT' AS sym, 5.0 AS amount",
        { maxRows: 10, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(probeOk.ok, true);
      assert.equal(probeOk.rowsEvaluated, 2);

      // 4. SQL probe missing a column required by mvSpec MUST fail (proving mvSpec actually executes over probe!).
      const missingColErr = await refusalAsync(() =>
        checkMvLatencyGuard(conn, phantomMv, "SELECT 'AAPL' AS sym", { maxRows: 10, maxElapsedMs: 30_000 }),
      );
      assert.equal(missingColErr.code, "E-SERVER");
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });

  test("L8, L9, L10 [fixture]: planMvVde rejects self-rollback hash and executes schema-changing V1 -> V2 -> rollback -> cleanup end-to-end on chdb", async () => {
    const conn = await connectLocal({ databases: ["h4_vde"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS h4_vde");
      await conn.exec("DROP TABLE IF EXISTS h4_vde.events");
      await conn.exec("CREATE TABLE h4_vde.events (ts DateTime, sym String, amount Float64) ENGINE = MergeTree ORDER BY (sym, ts)");

      const ev = tableRef("h4_vde", "events", { ts: t.DateTime(), sym: t.String, amount: t.Float64 });
      const v1Frame = ev.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() }));
      // V2 has a COMPLETELY DIFFERENT schema (avg_amount, max_amount; drops n and total!).
      const v2Frame = ev.groupBy("sym").agg((r) => ({ avg_amount: r.amount.mean(), max_amount: r.amount.max() }));

      const vde1 = planMvVde(v1Frame, { name: "orders_roll", alias: "orders_live", database: "h4_vde" });
      assert.equal(vde1.statements.length, 4);
      assert.ok(vde1.readViewDdl.includes(vde1.fqVersionedReadView));
      assert.ok(vde1.promoteSql.includes(`SELECT * FROM ${vde1.fqVersionedReadView}`));

      // Reject previousHash matching active version hash8.
      assert.equal(
        refusal(() => planMvVde(v1Frame, { name: "orders_roll", alias: "orders_live", database: "h4_vde", previousHash: vde1.hash })).code,
        "E-IR",
      );
      assert.equal(
        refusal(() => planMvVde(v1Frame, { name: "orders_roll", alias: "orders_live", database: "h4_vde", previousHash: vde1.hash8.toUpperCase() })).code,
        "E-IR",
      );

      // Deploy V1 (table, MV, versioned read view, alias view) and insert live data.
      await executeDdlStatements(conn, vde1.statements);
      await conn.exec("INSERT INTO h4_vde.events VALUES ('2027-01-01 00:00:00', 'AAPL', 100), ('2027-01-01 00:01:00', 'AAPL', 200), ('2027-01-01 00:02:00', 'MSFT', 50)");
      await conn.refresh();

      const v1Rows = (await (await conn.table("h4_vde", "orders_live").open()).sortBy("sym").collect()).toObjects();
      assert.equal(v1Rows.length, 2);
      assert.equal(v1Rows[0]!["sym"], "AAPL");
      assert.equal(Number(v1Rows[0]!["n"]), 2);
      assert.equal(Number(v1Rows[0]!["total"]), 300);
      assert.equal(v1Rows[1]!["sym"], "MSFT");
      assert.equal(Number(v1Rows[1]!["n"]), 1);
      assert.equal(Number(v1Rows[1]!["total"]), 50);

      // Deploy V2 (different schema!), backfill V2 target, and promote alias to V2.
      const vde2 = planMvVde(v2Frame, {
        name: "orders_roll",
        alias: "orders_live",
        database: "h4_vde",
        previousHash: vde1.hash,
      });
      assert.ok(vde2.rollbackSql?.includes(`SELECT * FROM ${vde1.fqVersionedReadView}`));
      await executeDdlStatements(conn, [vde2.tableDdl, vde2.viewDdl, vde2.readViewDdl, vde2.mv.backfillSql, vde2.promoteSql]);
      await conn.refresh();

      const v2Rows = (await (await conn.table("h4_vde", "orders_live").open()).sortBy("sym").collect()).toObjects();
      assert.equal(v2Rows.length, 2);
      assert.equal(v2Rows[0]!["sym"], "AAPL");
      assert.equal(Number(v2Rows[0]!["avg_amount"]), 150);
      assert.equal(Number(v2Rows[0]!["max_amount"]), 200);
      assert.equal("total" in v2Rows[0]!, false);

      // Atomic schema-independent rollback to V1!
      await executeDdlStatements(conn, [vde2.rollbackSql!]);
      await conn.refresh();

      const rolledBack = (await (await conn.table("h4_vde", "orders_live").open()).sortBy("sym").collect()).toObjects();
      assert.equal(rolledBack.length, 2);
      assert.equal(rolledBack[0]!["sym"], "AAPL");
      assert.equal(Number(rolledBack[0]!["n"]), 2);
      assert.equal(Number(rolledBack[0]!["total"]), 300);
      assert.equal("avg_amount" in rolledBack[0]!, false);

      // Cleanup retired V2 drops all 3 versioned objects (read view, MV, target table).
      const cleanupPlan = planMvVde(v1Frame, {
        name: "orders_roll",
        alias: "orders_live",
        database: "h4_vde",
        retireHashes: [vde2.hash],
      });
      assert.equal(cleanupPlan.cleanupSql.length, 3);
      assert.ok(cleanupPlan.cleanupSql[0]!.includes(vde2.fqVersionedReadView));
      assert.ok(cleanupPlan.cleanupSql[1]!.includes(vde2.fqVersionedView));
      assert.ok(cleanupPlan.cleanupSql[2]!.includes(vde2.fqVersionedTable));
      await executeDdlStatements(conn, cleanupPlan.cleanupSql);
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });
});
