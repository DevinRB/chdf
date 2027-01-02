// Wave I2 (#821 + #820 Items 1 & 7b): Lossless binary Table receipts, Null/NaN-safe geo.haversineM,
// DDL/pull expression-key normalization & overlay cardinality, safe bakedLiteralSql, and typed/scoped checkMvLatencyGuard.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { connectLocal } from "../src/chdb.ts";
import { connectionSnapshot } from "../src/connect.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/cursor.ts";
import { defineTable, executeDdlStatements, planMigration, snapshotFromTables } from "../src/ddl.ts";
import { ChdfError } from "../src/errors.ts";
import { spatialAccessibility, spatialJoin, toWkb } from "../src/geo.ts";
import { catalog, count, geo, lit, param, t, tableRef, toLocal } from "../src/index.ts";
import { bakedLiteralSql, checkMvLatencyGuard, inlineSqlParams, synthesizeMv } from "../src/mv.ts";
import { fromDdl, parseOverlay, snapshotOf } from "../src/pull.ts";
import {
  createTableReceipt,
  createTableReceiptAsync,
  hashPayload,
  verifyTableReceipt,
  verifyTableReceiptAsync,
} from "../src/receipt.ts";

function isErrCode(code: string): (err: unknown) => boolean {
  return (err: unknown) => err instanceof ChdfError && err.code === code;
}

// ============================================================================
// 1. Lossless Binary Table Receipt Hashing (`src/receipt.ts`, #821 Item 1)
// ============================================================================

describe("Wave I2 (#821 Item 1): Lossless binary Table receipt hashing", () => {
  test("L5, L10 [fixture]: createTableReceipt/verifyTableReceipt (sync & Ed25519) hash binary WKB/MVT/FixedString/Nullable/LowCardinality/SimpleAggregateFunction losslessly, detect 1-byte tampering, and preserve UTF-8/BOM compatibility", async () => {
    // Subpath isolation check: src/receipt.ts preserves ["no-node", "no-compiler", "no-arrow", "no-lake"]
    const receiptSrc = readFileSync("src/receipt.ts", "utf8");
    assert.doesNotMatch(receiptSrc, /from\s+["']node:/);
    assert.doesNotMatch(receiptSrc, /from\s+["']\.\/(?:compile|sql|bind|plan|arrow|lake|parquet)\.ts["']/);

    // 1a. Backward compatibility on valid UTF-8 tables — including leading UTF-8 BOM (\uFEFF) without stripping!
    const utf8Tbl = toLocal(
      [
        { id: 1, text: "\uFEFFbom-prefixed", tag: "alpha", opt: "\uFEFFopt-bom" },
        { id: 2, text: "plain-utf8-🌍", tag: "beta", opt: null },
      ],
      {
        id: t.Int32,
        text: t.String,
        tag: t.LowCardinality(t.String),
        opt: t.Nullable(t.String),
      },
    ).collect();

    const utf8Receipt = createTableReceipt(utf8Tbl, {
      issuedAt: "2027-01-02T16:00:00Z",
      algorithm: "hmac-sha256",
      key: "i2-hmac-secret",
      keyId: "k-utf8",
    });
    assert.equal(utf8Receipt.payload.rowsHash, hashPayload(utf8Tbl.toObjects()));
    assert.equal(verifyTableReceipt(utf8Receipt, utf8Tbl, { key: "i2-hmac-secret", requireSignature: true }).ok, true);

    // 1b. Live ClickHouse binary WKB/MVT/FixedString/Nullable/LowCardinality/SimpleAggregateFunction columns
    // Two binary payloads with non-UTF-8 bytes that BOTH decode to identical "\u0001\uFFFD\uFFFD@" in lenient UTF-8!
    const wkbPointA = toWkb({ type: "Point", coordinates: [-122.4194, 37.7749] });
    const mvtBytesA = new Uint8Array([0x1a, 0x06, 0xff, 0xfe, 0x80, 0x40]);
    const mvtBytesB = new Uint8Array([0x1a, 0x06, 0xfe, 0xff, 0x81, 0x40]); // 3 tampered non-UTF-8 bytes, identical lenient UTF-8 length/replacement!
    const fixedA = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x11, 0x22]);
    const fixedB = new Uint8Array([0xde, 0xad, 0xbe, 0xee, 0x00, 0xff, 0x11, 0x22]); // 1-byte tamper at index 3!

    const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

    const conn = await connectLocal({ databases: ["i2_rcpt"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS i2_rcpt");
      for (const [tblName, mvtHex, fixHex] of [
        ["bin_a", toHex(mvtBytesA), toHex(fixedA)],
        ["bin_b", toHex(mvtBytesB), toHex(fixedB)],
      ] as const) {
        await conn.exec(`DROP TABLE IF EXISTS i2_rcpt.${tblName}`);
        await conn.exec(`
          CREATE TABLE i2_rcpt.${tblName} (
            id UInt32,
            wkb String,
            mvt Nullable(String),
            fix FixedString(8),
            lc LowCardinality(Nullable(String)),
            saf SimpleAggregateFunction(anyLast, String),
            bom String
          ) ENGINE = MergeTree ORDER BY id
        `);
        await conn.exec(`
          INSERT INTO i2_rcpt.${tblName} VALUES
            (1, unhex('${toHex(wkbPointA)}'), unhex('${mvtHex}'), unhex('${fixHex}'), unhex('${mvtHex}'), unhex('${mvtHex}'), concat(unhex('efbbbf'), 'keep-bom')),
            (2, 'valid-utf8', NULL, '12345678', NULL, 'plain', 'ascii')
        `);
      }
      await conn.refresh();

      const tblA = await conn.db["i2_rcpt"]!["bin_a"]!.sortBy("id").collect();
      const tblB = await conn.db["i2_rcpt"]!["bin_b"]!.sortBy("id").collect();

      // Verify BOM string was preserved and non-UTF-8 bytes in toObjects() collapsed to identical replacement chars
      assert.equal((tblA.toObjects()[0] as Record<string, unknown>)["bom"], "\uFEFFkeep-bom");
      assert.equal(
        (tblA.toObjects()[0] as Record<string, unknown>)["fix"],
        (tblB.toObjects()[0] as Record<string, unknown>)["fix"],
        "lenient UTF-8 toObjects() collapses 0xef vs 0xee after 0xbe into identical U+FFFD strings",
      );

      // Lossless receipts MUST distinguish tblA from tblB (1-byte tamper detection)!
      const hmacA = createTableReceipt(tblA, {
        issuedAt: "2027-01-02T16:05:00Z",
        algorithm: "hmac-sha256",
        key: "i2-bin-key",
        keyId: "bin-k1",
      });
      const hmacB = createTableReceipt(tblB, {
        issuedAt: "2027-01-02T16:05:00Z",
        algorithm: "hmac-sha256",
        key: "i2-bin-key",
        keyId: "bin-k1",
      });
      assert.notEqual(hmacA.payload.rowsHash, hmacB.payload.rowsHash);
      assert.equal(verifyTableReceipt(hmacA, tblA, { key: "i2-bin-key", requireSignature: true }).ok, true);

      const tamperSync = verifyTableReceipt(hmacA, tblB, { key: "i2-bin-key", requireSignature: true });
      assert.equal(tamperSync.ok, false);
      assert.ok(tamperSync.errors.some((e) => e.includes("rowsHash mismatch")));

      // Async WebCrypto Ed25519 verification catches the exact same 1-byte binary tamper!
      const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const edA = await createTableReceiptAsync(tblA, {
        issuedAt: "2027-01-02T16:06:00Z",
        algorithm: "ed25519",
        privateKey: kp.privateKey,
        keyId: "ed-bin-1",
      });
      const edVerifyOk = await verifyTableReceiptAsync(edA, tblA, {
        publicKey: kp.publicKey,
        keyId: "ed-bin-1",
        requireSignature: true,
      });
      assert.equal(edVerifyOk.ok, true);
      assert.equal(edVerifyOk.signatureValid, true);

      const edVerifyTamper = await verifyTableReceiptAsync(edA, tblB, {
        publicKey: kp.publicKey,
        keyId: "ed-bin-1",
        requireSignature: true,
      });
      assert.equal(edVerifyTamper.ok, false);
      assert.ok(edVerifyTamper.errors.some((e) => e.includes("rowsHash mismatch")));
    } finally {
      await conn.disconnect();
    }
  });
});

// ============================================================================
// 2. Null & NaN-Safe `geo.haversineM` & Spatial Left-Join Parity (`src/geo-ops.ts`, #821 Item 2)
// ============================================================================

describe("Wave I2 (#821 Item 2): Null & NaN-safe geo.haversineM and spatial left-join parity", () => {
  test("L4, S8 [fixture]: geo.haversineM preserves NULL, NaN, antipodal clamping, and non-nullable Float64 across chdb (default + JIT) and LocalFrame, including spatialJoin/spatialAccessibility left joins", async () => {
    const ptsSchema = {
      id: t.Int32,
      lon1: t.Nullable(t.Float64),
      lat1: t.Nullable(t.Float64),
      lon2: t.Float64,
      lat2: t.Float64,
    };
    const ptsRows = [
      { id: 1, lon1: null, lat1: 37.7749, lon2: -122.4194, lat2: 37.7749 }, // NULL arg -> NULL
      { id: 2, lon1: -122.4194, lat1: null, lon2: -122.4194, lat2: 37.7749 }, // NULL arg -> NULL
      { id: 3, lon1: Number.NaN, lat1: 37.7749, lon2: -122.4194, lat2: 37.7749 }, // NaN arg -> NaN
      { id: 4, lon1: 0, lat1: 0, lon2: 180, lat2: 0 }, // Antipodal equator -> pi * R
      { id: 5, lon1: -122.4194, lat1: 37.7749, lon2: 57.5806, lat2: -37.7749 }, // Antipodal oblique -> pi * R (clamped <= 1.0)
      { id: 6, lon1: -122.4194, lat1: 37.7749, lon2: -122.2712, lat2: 37.8044 }, // SF -> Oakland (~13.4 km)
    ];

    const originsSchema = { oid: t.String, olon: t.Float64, olat: t.Float64 };
    const originsRows = [
      { oid: "sf", olon: -122.4194, olat: 37.7749 },
      { oid: "lonely_island", olon: -150.0, olat: -10.0 }, // zero reachable destinations!
    ];
    const destsSchema = { did: t.String, dlon: t.Float64, dlat: t.Float64, jobs: t.Float64 };
    const destsRows = [
      { did: "ferry", dlon: -122.3937, dlat: 37.7955, jobs: 100 },
      { did: "oak", dlon: -122.2712, dlat: 37.8044, jobs: 250 },
    ];

    const localPts = toLocal(ptsRows, ptsSchema)
      .select((r) => ({
        id: r.id,
        d_null: geo.haversineM(r.lon1, r.lat1, r.lon2, r.lat2),
        d_nonnull: geo.haversineM(r.lon2, r.lat2, 0, 0),
      }))
      .sortBy("id")
      .collect();
    assert.equal(localPts.columns.find((c) => c.name === "d_nonnull")?.typeText, "Float64");

    const localOrigins = toLocal(originsRows, originsSchema);
    const localDests = toLocal(destsRows, destsSchema);
    const localJoined = spatialJoin(localOrigins, localDests, {
      mode: "withinDistance",
      how: "left",
      leftLon: "olon",
      leftLat: "olat",
      rightLon: "dlon",
      rightLat: "dlat",
      maxDistanceM: 20_000,
    })
      .sortBy("oid", "did")
      .collect();
    const localAccess = spatialAccessibility(localOrigins, localDests, {
      mode: "withinDistance",
      how: "left",
      originKey: "oid",
      leftLon: "olon",
      leftLat: "olat",
      rightLon: "dlon",
      rightLat: "dlat",
      maxDistanceM: 20_000,
      massCol: "jobs",
    })
      .sortBy("oid")
      .collect();

    const conn = await connectLocal({ databases: ["i2_geo"] });
    try {
      await conn.loadTable("pts", ptsRows, { database: "i2_geo", columns: ptsSchema });
      await conn.loadTable("origins", originsRows, { database: "i2_geo", columns: originsSchema });
      await conn.loadTable("dests", destsRows, { database: "i2_geo", columns: destsSchema });
      await conn.refresh();

      const chPtsTbl = conn.db["i2_geo"]!["pts"]!;
      const chOrigins = conn.db["i2_geo"]!["origins"]!;
      const chDests = conn.db["i2_geo"]!["dests"]!;

      for (const settings of [undefined, { min_count_to_compile_expression: 0 }] as const) {
        const execOpts = settings ? { settings } : undefined;
        const chPts = await chPtsTbl
          .select((r: any) => ({
            id: r.id,
            d_null: geo.haversineM(r.lon1, r.lat1, r.lon2, r.lat2),
            d_nonnull: geo.haversineM(r.lon2, r.lat2, 0, 0),
          }))
          .sortBy("id")
          .collect(execOpts);

        // Non-nullable inputs retain non-nullable Float64
        assert.equal(chPts.columns.find((c) => c.name === "d_nonnull")?.typeText, "Float64");

        const lRows = localPts.toObjects() as Record<string, unknown>[];
        const cRows = chPts.toObjects() as Record<string, unknown>[];
        assert.equal(cRows.length, 6);
        assert.equal(cRows[0]!["d_null"], null);
        assert.equal(cRows[1]!["d_null"], null);
        assert.equal(Number.isNaN(cRows[2]!["d_null"] as number), true);
        assert.equal(Number.isNaN(lRows[2]!["d_null"] as number), true);

        const halfCircumferenceM = Math.PI * 6_371_007.180_918_475;
        for (const idx of [3, 4, 5]) {
          const cv = cRows[idx]!["d_null"] as number;
          const lv = lRows[idx]!["d_null"] as number;
          assert.equal(Number.isFinite(cv), true, `row ${idx} must be finite, got ${cv}`);
          assert.ok(Math.abs(cv - lv) < 1e-6, `row ${idx} mismatch: ch=${cv} vs local=${lv}`);
          if (idx === 3 || idx === 4) {
            assert.ok(Math.abs(cv - halfCircumferenceM) < 1e-5);
          }
        }

        // Spatial left join parity (both default H3 strategy and grid strategy)
        for (const strategy of ["h3", "grid"] as const) {
          const chJoined = await spatialJoin(chOrigins as any, chDests as any, {
            mode: "withinDistance",
            how: "left",
            strategy,
            leftLon: "olon",
            leftLat: "olat",
            rightLon: "dlon",
            rightLat: "dlat",
            maxDistanceM: 20_000,
          })
            .sortBy("oid", "did")
            .collect(execOpts);

          const cjRows = chJoined.toObjects() as Record<string, unknown>[];
          const ljRows = localJoined.toObjects() as Record<string, unknown>[];
          assert.equal(cjRows.length, ljRows.length);
          const lonelyCh = cjRows.find((r) => r["oid"] === "lonely_island")!;
          const lonelyLoc = ljRows.find((r) => r["oid"] === "lonely_island")!;
          assert.equal(lonelyCh["distance_m"], null);
          assert.equal(lonelyLoc["distance_m"], null);
        }

        // Spatial accessibility left join parity
        const chAccess = await spatialAccessibility(chOrigins as any, chDests as any, {
          mode: "withinDistance",
          how: "left",
          originKey: "oid",
          leftLon: "olon",
          leftLat: "olat",
          rightLon: "dlon",
          rightLat: "dlat",
          maxDistanceM: 20_000,
          massCol: "jobs",
        })
          .sortBy("oid")
          .collect(execOpts);

        const caRows = chAccess.toObjects() as Record<string, unknown>[];
        const laRows = localAccess.toObjects() as Record<string, unknown>[];
        assert.equal(caRows.length, 2);
        assert.equal(caRows[0]!["oid"], "lonely_island");
        assert.equal(caRows[0]!["reachable_count"], 0n);
        assert.equal(caRows[0]!["accessibility"], laRows[0]!["accessibility"]);
        assert.equal(caRows[1]!["oid"], "sf");
        assert.equal(caRows[1]!["reachable_count"], 2n);
        assert.ok(Math.abs((caRows[1]!["accessibility"] as number) - (laRows[1]!["accessibility"] as number)) < 1e-6);
      }
    } finally {
      await conn.disconnect();
    }
  });
});

// ============================================================================
// 3. `fromDdl`, `defineTable`, `planMigration`, & `parseOverlay` (`src/pull.ts`, `src/ddl.ts`, #821 Item 3 & #820 Item 7b)
// ============================================================================

describe("Wave I2 (#821 Item 3 & #820 Item 7b): DDL expression keys, live migration parity, and overlay cardinality", () => {
  test("L8, L10 [fixture]: fromDdl unwraps tuple()/tuple(a, b), defineTable handles ::Type/CAST/EXTRACT/TRIM/lambdas with colliding column names, planMigration has zero false drift on chdb, and parseOverlay round-trips 1:m/m:n cardinality", async () => {
    // 3a. fromDdl unwraps ORDER BY tuple(), ORDER BY (), and ORDER BY tuple(a, b)
    const ddlSnap = fromDdl(`
      CREATE TABLE app.unkeyed_tuple (id UInt64, payload String) ENGINE = MergeTree ORDER BY tuple();
      CREATE TABLE app.unkeyed_parens (id UInt64, payload String) ENGINE = MergeTree ORDER BY ();
      CREATE TABLE app.tuple_pair (
        a UInt32,
        b String,
        Date String,
        x Int32,
        arr Array(Int32)
      ) ENGINE = MergeTree
      ORDER BY tuple(a, b)
      PRIMARY KEY tuple(a);
    `);
    const byName = new Map(ddlSnap.tables.map((tb) => [tb.table, tb]));
    assert.deepEqual(byName.get("unkeyed_tuple")!.sortingKey, []);
    assert.deepEqual(byName.get("unkeyed_tuple")!.primaryKey, []);
    assert.equal(byName.get("unkeyed_tuple")!.columns.every((c) => !c.keys.sorting && !c.keys.primary), true);

    assert.deepEqual(byName.get("unkeyed_parens")!.sortingKey, []);
    assert.deepEqual(byName.get("unkeyed_parens")!.primaryKey, []);

    const pairTbl = byName.get("tuple_pair")!;
    assert.deepEqual(pairTbl.sortingKey, ["a", "b"]);
    assert.deepEqual(pairTbl.primaryKey, ["a"]);
    const pairCols = new Map(pairTbl.columns.map((c) => [c.name, c]));
    assert.equal(pairCols.get("a")!.keys.sorting, true);
    assert.equal(pairCols.get("a")!.keys.primary, true);
    assert.equal(pairCols.get("b")!.keys.sorting, true);
    assert.equal(pairCols.get("b")!.keys.primary, false);
    assert.equal(pairCols.get("Date")!.keys.sorting, false);

    // 3b. defineTable with columns named Date, YEAR, and x + complex SQL expression keys
    const exprTbl = defineTable({
      database: "i2_ddl",
      name: "expr_keys",
      engine: "MergeTree",
      columns: {
        a: t.String,
        Date: t.String,
        YEAR: t.UInt16,
        x: t.Int32,
        ts: t.DateTime("UTC"),
        arr: t.Array(t.Int32),
        arr2: t.Array(t.Int32),
      },
      partitionBy: "EXTRACT(YEAR FROM ts)",
      orderBy: [
        "CAST(a AS Nullable(Date))",
        "a::FixedString(8)",
        "(x + 1)::Int64",
        "EXTRACT(WEEK FROM ts)",
        "EXTRACT(DAY FROM ts)",
        "TRIM(BOTH ' ' FROM a)",
        "TRIM(LEADING 'x' FROM Date)",
        "TRIM(TRAILING 'y' FROM a)",
        "TRIM(a)",
        "arrayMap(x -> x + 1, arr)",
        "arrayMap((x, y) -> x + y, arr, arr2)",
      ],
      settings: { allow_nullable_key: 1 },
    });

    const renderedDdl = exprTbl.toDDL({ ifNotExists: true });
    // Column names `Date`, `YEAR`, and `x` must NEVER be misquoted when appearing as types, EXTRACT units, or lambda params!
    assert.match(renderedDdl, /PARTITION BY EXTRACT\(YEAR FROM `ts`\)/);
    assert.match(renderedDdl, /CAST\(`a` AS Nullable\(Date\)\)/);
    assert.match(renderedDdl, /`a`::FixedString\(8\)/);
    assert.match(renderedDdl, /\(`x` \+ 1\)::Int64/);
    assert.match(renderedDdl, /TRIM\(LEADING 'x' FROM `Date`\)/);
    assert.match(renderedDdl, /arrayMap\(x -> x \+ 1, `arr`\)/);
    assert.match(renderedDdl, /arrayMap\(\(x, y\) -> x \+ y, `arr`, `arr2`\)/);

    const unkeyedDef = defineTable({
      database: "i2_ddl",
      name: "unkeyed_logs",
      engine: "MergeTree",
      columns: { id: t.UInt64, msg: t.String },
      orderBy: [],
    });

    // Rejections: unscoped FROM, invalid tuple lambda params, unknown column inside lambda or CAST
    const badBase = {
      database: "i2_ddl",
      name: "bad_expr",
      engine: "MergeTree" as const,
      columns: { a: t.String, arr: t.Array(t.Int32), ts: t.DateTime("UTC") },
    };
    assert.throws(() => defineTable({ ...badBase, orderBy: "a FROM secret_tbl" }), isErrCode("E-NAME"));
    assert.throws(() => defineTable({ ...badBase, orderBy: "arrayMap((x + 1, y) -> x, arr)" }), isErrCode("E-TYPE"));
    assert.throws(() => defineTable({ ...badBase, orderBy: "arrayMap(x -> x + missing_col, arr)" }), isErrCode("E-NAME"));
    assert.throws(() => defineTable({ ...badBase, orderBy: "CAST(missing_col AS Date)" }), isErrCode("E-NAME"));

    // 3c. Live execution on chdb + planMigration zero false drift!
    const conn = await connectLocal({ databases: ["i2_ddl"] });
    try {
      const targetSnap = snapshotFromTables([exprTbl, unkeyedDef]);
      const initPlan = planMigration(
        snapshotOf({ tables: [], columns: [], serverVersion: "26.8.1.1", pulledAt: "1970-01-01T00:00:00Z" }),
        targetSnap,
      );
      await executeDdlStatements(conn, initPlan.statements);
      await conn.refresh();

      const liveSnap = connectionSnapshot(conn)!;
      assert.ok(liveSnap);

      const driftVsDefine = planMigration(liveSnap, targetSnap);
      assert.equal(
        driftVsDefine.hasChanges,
        false,
        `Expected zero drift vs defineTable, got advisories=${JSON.stringify(driftVsDefine.advisories)} statements=${JSON.stringify(driftVsDefine.statements)}`,
      );
      assert.deepEqual(driftVsDefine.advisories, []);

      const ddlParsedSnap = fromDdl(`${exprTbl.toDDL()}\n;\n${unkeyedDef.toDDL()}`, { database: "i2_ddl" });
      const driftVsFromDdl = planMigration(liveSnap, ddlParsedSnap);
      assert.equal(
        driftVsFromDdl.hasChanges,
        false,
        `Expected zero drift vs fromDdl, got advisories=${JSON.stringify(driftVsFromDdl.advisories)}`,
      );
      assert.deepEqual(driftVsFromDdl.advisories, []);
    } finally {
      await conn.disconnect();
    }

    // 3d. parseOverlay accepts cardinality: "1:1" | "m:1" | "1:m" | "m:n" and round-trips through snapshotOf/catalog
    const overlayDoc = {
      schema_version: "core-chdf-overlay/v1",
      semantics: [
        {
          database: "shop",
          table: "customers",
          relations: [
            {
              name: "orders",
              to: { database: "shop", table: "orders" },
              kind: "equi",
              on: [["cust_id", "cust_id"]],
              cardinality: "1:m",
              how: "left",
            },
            {
              name: "tags",
              to: { database: "shop", table: "customer_tags" },
              kind: "equi",
              on: [["cust_id", "cust_id"]],
              cardinality: "m:n",
              how: "inner",
            },
          ],
        },
      ],
    };
    const parsedOverlay = parseOverlay(JSON.stringify(overlayDoc));
    assert.equal(parsedOverlay.semantics?.length, 1);
    const rels = parsedOverlay.semantics![0]!.relations as readonly { readonly cardinality?: string }[];
    assert.equal(rels[0]!.cardinality, "1:m");
    assert.equal(rels[1]!.cardinality, "m:n");

    const catSnap = snapshotOf({
      serverVersion: "26.11.1.1",
      pulledAt: "2027-01-02T00:00:00Z",
      tables: [
        { database: "shop", name: "customers", engine: "MergeTree", sorting_key: "cust_id", primary_key: "cust_id" },
        { database: "shop", name: "orders", engine: "MergeTree", sorting_key: "order_id", primary_key: "order_id" },
        { database: "shop", name: "customer_tags", engine: "MergeTree", sorting_key: "cust_id", primary_key: "cust_id" },
      ],
      columns: [
        { database: "shop", table: "customers", name: "cust_id", ordinal: "1", type: "UInt64", sorting: "1", primary: "1" },
        { database: "shop", table: "orders", name: "order_id", ordinal: "1", type: "UInt64", sorting: "1", primary: "1" },
        { database: "shop", table: "orders", name: "cust_id", ordinal: "2", type: "UInt64", sorting: "0", primary: "0" },
        { database: "shop", table: "customer_tags", name: "cust_id", ordinal: "1", type: "UInt64", sorting: "1", primary: "1" },
      ],
      semantics: parsedOverlay.semantics,
    });
    const hydratedCat = catalog(catSnap);
    assert.ok(hydratedCat);

    assert.throws(
      () =>
        parseOverlay({
          semantics: [
            {
              database: "shop",
              table: "customers",
              relations: [{ name: "bad", to: { table: "orders" }, cardinality: "2:3" }],
            },
          ],
        }),
      isErrCode("E-TYPE"),
    );
  });
});

// ============================================================================
// 4. Safe `bakedLiteralSql` & Typed/Scoped `checkMvLatencyGuard` (`src/mv.ts`, #820 Item 1 & #821 Item 4)
// ============================================================================

describe("Wave I2 (#820 Item 1 & #821 Item 4): Safe bakedLiteralSql and typed/scoped checkMvLatencyGuard", () => {
  test("L8, L9 [fixture]: bakedLiteralSql blocks Array(Tuple(...)) SQL-injection strings with E-TYPE and executes bound Point, Polygon, Tuple, Map, and Array(Tuple(...)) on chdb", async () => {
    // 4a. Reject SQL injection strings & malformed canonical literals with E-TYPE
    assert.throws(
      () => bakedLiteralSql("Array(Tuple(Int32, String))", "[(1, 'a')] ) AS x FROM system.one; DROP TABLE evil --" as never),
      isErrCode("E-TYPE"),
    );
    assert.throws(() => bakedLiteralSql("Geometry", ["-122.4", "37.7"] as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("Tuple(Int32, String)", ["1"] as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("Map(String, Int32)", [["only_key"]] as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("UInt64", "1; DROP TABLE x" as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("UInt8", "999" as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("Float64", "1.0 + sleep(3)" as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("Decimal(18, 2)", "12.34; SELECT 1" as never), isErrCode("E-TYPE"));
    assert.throws(() => bakedLiteralSql("Bool", "1" as never), isErrCode("E-TYPE"));

    // 4b. Execute bound Point, Polygon, Tuple, Map, and Array(Tuple(...)) literals on live chdb
    const ptSql = bakedLiteralSql("Point", ["-122.4", "37.7"]);
    const polySql = bakedLiteralSql("Polygon", [
      [
        ["-123.0", "37.0"],
        ["-122.0", "37.0"],
        ["-122.0", "38.0"],
        ["-123.0", "38.0"],
        ["-123.0", "37.0"],
      ],
    ]);
    const tupSql = bakedLiteralSql("Tuple(k String, v Int64)", ["alpha", "9007199254740993"]);
    const mapSql = bakedLiteralSql("Map(String, Decimal(18, 2))", [
      ["fee", "12.50"],
      ["tax", "3.25"],
    ]);
    const arrTupSql = bakedLiteralSql("Array(Tuple(String, UInt64))", [
      ["x", "18446744073709551615"],
      ["y", "42"],
    ]);

    const inlinedSelect = inlineSqlParams(
      "SELECT {p:Point} AS pt, pointInPolygon({p:Point}, {poly:Polygon}) AS inside, {tup:Tuple(k String, v Int64)} AS tup, {m:Map(String, Decimal(18, 2))}['fee'] AS fee, {at:Array(Tuple(String, UInt64))} AS at",
      [
        { name: "p", type: "Point", value: ["-122.4", "37.7"] },
        {
          name: "poly",
          type: "Polygon",
          value: [
            [
              ["-123.0", "37.0"],
              ["-122.0", "37.0"],
              ["-122.0", "38.0"],
              ["-123.0", "38.0"],
              ["-123.0", "37.0"],
            ],
          ],
        },
        { name: "tup", type: "Tuple(k String, v Int64)", value: ["alpha", "9007199254740993"] },
        {
          name: "m",
          type: "Map(String, Decimal(18, 2))",
          value: [
            ["fee", "12.50"],
            ["tax", "3.25"],
          ],
        },
        {
          name: "at",
          type: "Array(Tuple(String, UInt64))",
          value: [
            ["x", "18446744073709551615"],
            ["y", "42"],
          ],
        },
      ],
    );
    assert.ok(ptSql.startsWith("CAST(tuple("));
    assert.ok(polySql.startsWith("CAST([[tuple("));
    assert.ok(tupSql.startsWith("CAST(tuple("));
    assert.ok(mapSql.startsWith("CAST(map("));
    assert.ok(arrTupSql.startsWith("CAST([tuple("));

    const conn = await connectLocal({ databases: ["i2_mv_lit"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS i2_mv_lit");
      await conn.exec(`CREATE OR REPLACE TABLE i2_mv_lit.lit_eval ENGINE = Memory AS ${inlinedSelect}`);
      await conn.refresh();
      const evalTbl = await conn.db["i2_mv_lit"]!["lit_eval"]!.collect();
      const row = evalTbl.one() as Record<string, unknown>;
      assert.deepEqual(row["pt"], [-122.4, 37.7]);
      assert.equal(row["inside"], 1);
      assert.deepEqual(row["tup"], ["alpha", 9007199254740993n]);
      assert.equal((row["fee"] as DecimalValueImpl).toFixed(), "12.50");
      assert.deepEqual(row["at"], [
        ["x", 18446744073709551615n],
        ["y", 42n],
      ]);

      // Also verify refreshable synthesizeMv with a bound composite Point + Polygon filter parameter executes DDL on chdb!
      await conn.exec("CREATE TABLE i2_mv_lit.pings (id UInt64, pt Point) ENGINE = MergeTree ORDER BY id");
      const pPoly = param("zone", t.Polygon);
      const pingsRef = tableRef("i2_mv_lit", "pings", { id: t.UInt64, pt: t.Point });
      const mvPlan = pingsRef
        .filter((r) => geo.pointInPolygon(r.pt, pPoly))
        .agg(() => ({ hits: count() }))
        .bind({
          zone: [
            [
              [-123.0, 37.0],
              [-122.0, 37.0],
              [-122.0, 38.0],
              [-123.0, 38.0],
              [-123.0, 37.0],
            ],
          ],
        });
      const rmv = synthesizeMv(mvPlan, {
        mode: "refreshable",
        refresh: { every: "1 HOUR", empty: true },
        database: "i2_mv_lit",
        tableName: "zone_hits_tgt",
        viewName: "zone_hits_mv",
      });
      await conn.exec(rmv.tableDdl);
      await conn.exec(rmv.viewDdl);
    } finally {
      await conn.disconnect();
    }
  });

  test("L8, L9 [fixture]: checkMvLatencyGuard preserves exact Decimal/UInt64/Int64/InstantValue/DateValue/empty Array/binary sampleRows and scopes CTE/EXTRACT/secondary subqueries", async () => {
    // 4c. Mock fakeConn must receive ONLY the single guard probe query (zero DESCRIBE TABLE calls)
    const seenFakeSql: string[] = [];
    const fakeConn = {
      async queryAsync(q: string) {
        seenFakeSql.push(q);
        return JSON.stringify({ data: [{ _chdf_ok: 1 }] });
      },
    };
    const fakeGuard = await checkMvLatencyGuard(
      fakeConn,
      { viewSelectSql: "SELECT sym, length(tags) AS n FROM app.events" },
      [{ sym: "AAPL", tags: [] }],
    );
    assert.equal(fakeGuard.ok, true);
    assert.equal(seenFakeSql.length, 1);
    assert.match(seenFakeSql[0]!, /Array\(String\)/);

    // 4d. Live chdb execution with typed MV_SOURCE_SCHEMA + { viewSelectSql } CTE, EXTRACT, TRIM, binary Uint8Array, and secondary whitelist subquery
    const conn = await connectLocal({ databases: ["i2_guard"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS i2_guard");
      await conn.exec("DROP TABLE IF EXISTS i2_guard.whitelist");
      await conn.exec("CREATE TABLE i2_guard.whitelist (sym String) ENGINE = MergeTree ORDER BY sym");
      await conn.exec("INSERT INTO i2_guard.whitelist VALUES ('AAPL'), ('NVDA')");

      // Synthesized MV over a phantom table (not created in ClickHouse!) using Decimal(18, 4), UInt64 > MAX_SAFE_INTEGER,
      // Int64, DateTime64(6, 'UTC'), Date, Array(String) (empty []), Map(String, Int64), and binary String!
      const ledgerRef = tableRef("i2_guard", "phantom_ledger", {
        ts: t.DateTime64(6, "UTC"),
        trade_date: t.Date,
        sym: t.String,
        big_u64: t.UInt64,
        signed_i64: t.Int64,
        amount: t.Decimal(18, 4),
        tags: t.Array(t.String),
        attrs: t.Map(t.String, t.Int64),
        payload: t.String,
      });
      const synthMv = synthesizeMv(
        ledgerRef
          .filter((r) =>
            r.big_u64
              .gt(lit(18_446_744_073_709_551_600n, t.UInt64))
              .and(r.signed_i64.lt(lit(-9_007_199_254_740_991n, t.Int64)))
              .and(r.tags.arr.len().eq(0))
              .and(r.payload.bytes.len().eq(4)),
          )
          .groupBy("sym", "trade_date")
          .agg((r) => ({
            n: count(),
            total_amt: r.amount.sum(),
          })),
      );

      const sampleRows = [
        {
          ts: new InstantValueImpl(1_798_893_296_123_456n, 6, "UTC"),
          trade_date: new DateValueImpl(20_821),
          sym: "AAPL",
          big_u64: 18_446_744_073_709_551_610n,
          signed_i64: -9_007_199_254_740_993n,
          amount: new DecimalValueImpl(123_456_789n, 4),
          tags: [],
          attrs: new Map<string, bigint>([["lot", 100n]]),
          payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        },
        {
          ts: new InstantValueImpl(1_798_893_300_000_000n, 6, "UTC"),
          trade_date: new DateValueImpl(20_821),
          sym: "MSFT",
          big_u64: 42n, // filtered out by MV predicate
          signed_i64: -1n,
          amount: new DecimalValueImpl(50_000n, 4),
          tags: [],
          attrs: new Map<string, bigint>(),
          payload: new Uint8Array([0x00, 0xff]),
        },
      ];

      const synthGuard = await checkMvLatencyGuard(conn, synthMv, sampleRows, {
        maxRows: 10,
        maxElapsedMs: 30_000,
        maxThreads: 1,
      });
      assert.equal(synthGuard.ok, true, synthGuard.violations.join("; "));
      assert.equal(synthGuard.rowsEvaluated, 2);

      // { viewSelectSql } mode with:
      // 1) Top-level `WITH cleaned AS (...)` CTE reading `i2_guard.events` (table exists on server so DESCRIBE/snapshot resolves exact types, or even before table creation!),
      // 2) `EXTRACT(YEAR FROM ts)` and `TRIM(BOTH ' ' FROM sym)` (scalar FROM must NOT be rewritten!),
      // 3) Secondary subquery `WHERE TRIM(BOTH ' ' FROM sym) IN (SELECT sym FROM i2_guard.whitelist)` (must NOT rewrite `i2_guard.whitelist`!).
      // Furthermore, trigger maxRows = 1 when 2 whitelisted symbols ('AAPL' and 'NVDA') survive vs pass maxRows = 2 when 'MSFT' is filtered out by real `i2_guard.whitelist`!
      const cteViewSelectSql = `
        WITH cleaned AS (
          SELECT
            EXTRACT(YEAR FROM ts) AS yr,
            TRIM(BOTH ' ' FROM sym) AS clean_sym,
            amount,
            tags,
            raw_bin
          FROM i2_guard.nonexistent_events
          WHERE TRIM(BOTH ' ' FROM sym) IN (SELECT sym FROM i2_guard.whitelist)
            AND length(tags) = 0
            AND hex(raw_bin) = 'FF00FE'
        )
        SELECT yr, clean_sym, sum(amount) AS total
        FROM cleaned
        GROUP BY yr, clean_sym
      `;

      // Pass 2 input rows ('  AAPL  ' and '  MSFT  '), maxRows: 2, and fan-out surviving rows by 3 via ARRAY JOIN range(3)
      // If `i2_guard.whitelist` WAS mistakenly rewritten to `_chdf_mv_sample`, BOTH 'AAPL' and 'MSFT' would match (2 * 3 = 6 > 4 output rows -> violation!).
      // Because `i2_guard.whitelist` is untouched, ONLY 'AAPL' matches the real whitelist (1 * 3 = 3 <= 4 output rows -> ok: true!).
      const fanoutCteSelectSql = `
        WITH cleaned AS (
          SELECT
            EXTRACT(YEAR FROM ts) AS yr,
            TRIM(BOTH ' ' FROM sym) AS clean_sym,
            amount,
            tags,
            raw_bin
          FROM i2_guard.nonexistent_events
          WHERE TRIM(BOTH ' ' FROM sym) IN (SELECT sym FROM i2_guard.whitelist)
            AND length(tags) = 0
            AND hex(raw_bin) = 'FF00FE'
        )
        SELECT yr, clean_sym, sum(amount) AS total, k
        FROM cleaned
        ARRAY JOIN range(3) AS k
        GROUP BY yr, clean_sym, k
      `;

      const cteSample = [
        {
          ts: new InstantValueImpl(1_798_893_296_000n, 3, "UTC"),
          sym: "  AAPL  ",
          amount: new DecimalValueImpl(999_500n, 4),
          tags: [],
          raw_bin: new Uint8Array([0xff, 0x00, 0xfe]),
        },
        {
          ts: new InstantValueImpl(1_798_893_296_000n, 3, "UTC"),
          sym: "  MSFT  ", // NOT in i2_guard.whitelist!
          amount: new DecimalValueImpl(100_000n, 4),
          tags: [],
          raw_bin: new Uint8Array([0xff, 0x00, 0xfe]),
        },
      ];

      const cteGuardOk = await checkMvLatencyGuard(
        conn,
        { viewSelectSql: fanoutCteSelectSql },
        cteSample,
        { maxRows: 4, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(cteGuardOk.ok, true, `Expected real whitelist filtering (3 <= 4 rows), got: ${cteGuardOk.violations.join("; ")}`);

      // Now pass '  AAPL  ' and '  NVDA  ' (BOTH in real i2_guard.whitelist -> 2 * 3 = 6 > 4 output rows -> trips maxRows: 4!)
      const cteGuardTrip = await checkMvLatencyGuard(
        conn,
        { viewSelectSql: fanoutCteSelectSql },
        [
          cteSample[0]!,
          { ...cteSample[1]!, sym: "  NVDA  " },
        ],
        { maxRows: 4, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(cteGuardTrip.ok, false);
      assert.ok(cteGuardTrip.violations.some((v) => v.includes("exceeds maxRows (4)")));

      // Also verify regular non-fanout CTE query succeeds cleanly
      const plainCteGuard = await checkMvLatencyGuard(
        conn,
        { viewSelectSql: cteViewSelectSql },
        cteSample,
        { maxRows: 10, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(plainCteGuard.ok, true);

      // Verify connectionSnapshot(conn) ColumnInfo.typeText resolves exact column types (e.g. UInt64 vs inferred Int64)
      await conn.exec("CREATE TABLE i2_guard.snap_typed (u UInt64, price Decimal(18, 4)) ENGINE = MergeTree ORDER BY u");
      await conn.refresh();
      const snapTypedGuard = await checkMvLatencyGuard(
        conn,
        {
          viewSelectSql:
            "SELECT u, k FROM i2_guard.snap_typed ARRAY JOIN range(5) AS k WHERE toTypeName(u) = 'UInt64' AND toTypeName(price) = 'Decimal(18, 4)'",
        },
        [{ u: 7, price: "12.3400" }],
        { maxRows: 3, maxElapsedMs: 30_000, maxThreads: 1 },
      );
      assert.equal(snapTypedGuard.ok, false, "toTypeName(u)='UInt64' && toTypeName(price)='Decimal(18, 4)' must match and fan out 5 > 3 rows");
    } finally {
      await conn.disconnect();
    }
  });
});
