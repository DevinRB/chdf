// Regression suite for Wave I1 Issue #820 (ADR 0265):
// - L8/L11 canonical `Array(Tuple(...))` `inline` bindings & `RAW_WIRE`-free frozen `wireParams()`
// - `tenantRlsPlugin` enforcement across `seedCatalog`, `loadTable`, `insertInto`+`exec`, and `sourceKey`/`tableRef`/opened tables
// - `SemanticModel` `RequestPolicy.requiredFilters` propagation across all relation cardinalities & `1:m` `how: "inner"`
// - `TH3Index` (`"h3"`) scalar parity (`explode({ outer: true })`, `nthValue`, `isNull`/`notNull`, nullable `dictGet`)
// - `LocalFrame` `Uint8Array` binary parity (`bytes.*`, `str.*`, `join`, `fullJoin`, `groupBy`, `distinct`, `union`, `cast`)
// - Lossless `{ $chdf: "bytes", base64 }` static JSON sealing & `Table.nextCursor()` string cursor tokens

import assert from "node:assert/strict";
import { test } from "node:test";
import "../src/arrow.ts";
import { connectLocal } from "../src/chdb.ts";
import { createLocalFetchAdapter } from "../src/dev.ts";
import {
  ChdfError,
  build,
  count,
  createModel,
  encodeCursor,
  lit,
  loadPlan,
  nthValue,
  param,
  parseSource,
  t,
  tableRef,
  tenantRlsPlugin,
  toLocal,
  toSource,
  wireParams,
} from "../src/index.ts";
import { checkDictLookup } from "../src/expr.ts";
import { requestToSearchParams, searchParamsToRequest } from "../src/mosaic.ts";
import { seal } from "../src/seal.ts";
import { createSealedClient, createSealedHandler, createStaticSealedClient } from "../src/sealed.ts";
import { t as tInternal } from "../src/types.ts";
import { paramText } from "../src/wire.ts";
import type { CatalogSnapshot, StaticSealBundle } from "../spec/contracts.ts";

const SF_H3_A = 0x872830828ffffffn;
const SF_H3_B = 0x872830829ffffffn;

test("L8, L11 [fixture]: inline plan nodes canonicalize Array(Tuple(...)) rows, block SQL injection, and reject param name collisions (#820)", async () => {
  const conn = await connectLocal({ databases: ["default"] });
  try {
    const irVersion = "0.5.0";
    // 1. Safe-mode loadPlan & parseSource reject raw SQL injection strings & non-arrays on inline params
    const rawInlinePlan = {
      irVersion,
      root: {
        kind: "inline",
        param: "rows_p",
        columns: [
          ["id", "Int32"],
          ["label", "String"],
        ],
      },
    };
    const safeLoaded = loadPlan(rawInlinePlan, { mode: "safe" });
    const safeFrame = conn.frame(safeLoaded);
    assert.throws(
      () => safeFrame.bind({ rows_p: "[(1, 'a')]) UNION ALL SELECT 1, currentUser() --" }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => safeFrame.bind({ rows_p: null }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    const srcText = toSource(safeLoaded);
    const safeParsed = conn.frame(parseSource(srcText, { mode: "safe" }));
    assert.throws(
      () => safeParsed.bind({ rows_p: "[(1, 'injected')]" }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // Valid object rows AND positional tuple rows canonicalize cleanly and execute safely on ClickHouse
    const boundFromPlan = safeParsed.bind({
      rows_p: [
        { id: 1, label: "a'b\\c\nd\te\0f" } as never,
        [2, "positional_ok"],
      ],
    });
    const compiledPlan = boundFromPlan.sql();
    assert.deepEqual(compiledPlan.params[0]!.value, [
      ["1", "a'b\\c\nd\te\0f"],
      ["2", "positional_ok"],
    ]);
    const livePlanRes = await boundFromPlan.sortBy("id").collect();
    assert.deepEqual(livePlanRes.toObjects(), [
      { id: 1, label: "a'b\\c\nd\te\0f" },
      { id: 2, label: "positional_ok" },
    ]);

    // 2. Collision between inline param name and expression param name fails with E-TYPE in either traversal order
    const inlineVsExprPlan = {
      irVersion,
      root: {
        kind: "filter",
        predicates: [
          {
            kind: "bin",
            op: "EQ",
            lhs: { kind: "col", name: "id" },
            rhs: { kind: "param", name: "shared_p", type: "Int32" },
          },
        ],
        source: {
          kind: "inline",
          param: "shared_p",
          columns: [["id", "Int32"]],
        },
      },
    };
    assert.throws(
      () => conn.frame(loadPlan(inlineVsExprPlan, { mode: "safe" })).bind({ shared_p: [{ id: 1 } as never] }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // Reverse traversal order: expression param registered on left branch before inline node on right branch
    const exprBeforeInlinePlan = {
      irVersion,
      root: {
        kind: "union",
        inputs: [
          {
            kind: "filter",
            predicates: [
              {
                kind: "bin",
                op: "EQ",
                lhs: { kind: "col", name: "id" },
                rhs: { kind: "param", name: "collide_p", type: "Int32" },
              },
            ],
            source: {
              kind: "inline",
              param: "other_p",
              columns: [["id", "Int32"]],
            },
          },
          {
            kind: "inline",
            param: "collide_p",
            columns: [["id", "Int32"]],
          },
        ],
      },
    };
    assert.throws(
      () => conn.frame(loadPlan(exprBeforeInlinePlan, { mode: "safe" })).bind({ other_p: [[1]], collide_p: [[2]] }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // Conflicting inline declarations of the same param name fail with E-TYPE
    const conflictingInlinePlan = {
      irVersion,
      root: {
        kind: "join",
        how: "inner",
        on: ["id"],
        where: [],
        nullsEqual: false,
        rightSuffix: "_r",
        expect: "m:m",
        validate: false,
        left: { kind: "inline", param: "dup_inl", columns: [["id", "Int32"]] },
        right: { kind: "inline", param: "dup_inl", columns: [["id", "Int32"], ["x", "String"]] },
      },
    };
    assert.throws(
      () => conn.frame(loadPlan(conflictingInlinePlan, { mode: "safe" })).bind({ dup_inl: [[1]] }).sql(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // 3. conn.inline() executes hostile Tuple strings, omitted nullable named Tuple fields, UTF-8 Uint8Array, and non-UTF-8 binary on chdb
    const rawBin = new Uint8Array([0xff, 0x00, 0xfe, 0x80]);
    const utf8Bytes = new TextEncoder().encode("utf8-ok");
    const richInline = await conn
      .inline(
        [
          {
            id: 1,
            tup: [10, "a'b\\c\nd\te\0f"] as const,
            named: { a: 7 } as unknown as { readonly a: number; readonly b: string | null },
            txt: utf8Bytes as unknown as string,
            bin: rawBin as unknown as string,
          },
        ],
        {
          id: t.Int32,
          tup: t.Tuple(t.Int32, t.String),
          named: t.Tuple({ a: t.Int32, b: t.Nullable(t.String) }),
          txt: t.FixedString(8),
          bin: t.String,
        },
      )
      .collect();
    assert.deepEqual(richInline.col("tup").get(0), [10, "a'b\\c\nd\te\0f"]);
    assert.deepEqual(richInline.col("named").get(0), [7, null]);
    assert.equal(richInline.col("txt").get(0), "utf8-ok\0");
    assert.deepEqual(richInline.col("bin").getBytes(0), rawBin);
  } finally {
    await conn.disconnect();
  }
});

test("L8/wire, L10 [fixture]: wireParams() returns frozen plain wire values without RAW_WIRE and bridges chdf dev local fetch (#820)", async () => {
  const ref = tableRef("default", "geo_events", {
    id: t.Int32,
    pt: t.Point,
    meta: t.Tuple(t.Int32, t.String),
    tags: t.Map(t.String, t.Int32),
    opt: t.String,
  });
  const q = ref
    .filter((r) => [
      r.pt.eq(param("p_pt", t.Point)),
      r.meta.eq(param("p_meta", t.Tuple(t.Int32, t.String))),
      r.tags.eq(param("p_tags", t.Map(t.String, t.Int32))),
      r.opt.eq(param.optional("p_opt", t.String)),
    ])
    .bind({
      p_pt: [12.5, -34.25],
      p_meta: [42, "x'y\\z\n"],
      p_tags: { alpha: 1, "b'c": 2 } as never,
    })
    .sql();

  const wp = wireParams(q);
  assert.equal(Object.isFrozen(wp), true);
  assert.equal(typeof wp["p_pt"], "string");
  assert.equal(wp["p_pt"], "(12.5,-34.25)");
  assert.equal(typeof wp["p_meta"], "string");
  assert.equal(wp["p_meta"], "(42,'x''y\\z\n')");
  assert.equal(paramText(wp["p_meta"]), "(42,'x''y\\\\z\\n')");
  assert.equal(typeof wp["p_tags"], "string");
  assert.equal(wp["p_tags"], "{'alpha':1,'b''c':2}");
  assert.equal(wp["_chdf_set_p_opt"], "0");
  for (const val of Object.values(wp)) {
    assert.equal(val === null || typeof val === "string" || Array.isArray(val), true);
  }

  // Forged object or malformed composite shape passed to wireParams() fails closed with E-TYPE
  const forgedSym = Symbol("rawWire");
  assert.throws(
    () =>
      wireParams({
        params: [{ name: "bad", type: "Tuple(Int32, String)", value: { [forgedSym]: "1) OR 1=1 --" } as never }],
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () =>
      wireParams({
        params: [{ name: "bad_arity", type: "Tuple(Int32, String)", value: ["1"] }],
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () =>
      wireParams({
        params: [{ name: "bad_arr_str", type: "Array(Tuple(Int32, String))", value: "[(1,'a')]" }],
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // Verify createLocalFetchAdapter (`chdf dev` local mode) executes composite & scalar params without RAW_WIRE
  const conn = await connectLocal({ databases: ["default"] });
  try {
    const devItems = await conn.loadTable(
      "dev_items",
      [
        { id: 1, day: "2026-02-01", note: "a'b\\c\nd" },
        { id: 2, day: "2026-02-02", note: "other" },
      ],
      { columns: { id: t.Int32, day: t.Date, note: t.String } },
    );
    const sealed = seal(
      {
        byDay: devItems.filter((r) => [
          r.day.eq(param("d", t.Date)),
          r.note.eq(param("n", t.String)),
        ]),
      },
      { target: "endpoints" },
    );
    const localFetch = createLocalFetchAdapter(conn);
    const handler = createSealedHandler(sealed.endpoints!, {
      url: "http://127.0.0.1:8123",
      fetch: localFetch,
    });
    const client = createSealedClient(sealed.manifest, {
      url: "http://chdf.local",
      fetch: (input, init) => handler(new Request(input, init)),
    });
    const res = await client.run("byDay", { d: "2026-02-01", n: "a'b\\c\nd" });
    assert.equal(res.numRows, 1);
    assert.equal(res.col("id").get(0), 1);
  } finally {
    await conn.disconnect();
  }
});

test("L8, L9, L11 [fixture]: tenantRlsPlugin guards seedCatalog, loadTable, tableRef/opened tables, and insertInto + exec (#820)", async () => {
  const admin = await connectLocal({ databases: ["default"] });
  try {
    await admin.exec("CREATE DATABASE IF NOT EXISTS app");
    await admin.exec("CREATE DATABASE IF NOT EXISTS lazy_db");
    await admin.exec("CREATE TABLE app.orders (id UInt32, amount Int32, note String, tenant_id String) ENGINE = MergeTree ORDER BY id");
    await admin.exec("CREATE TABLE app.dest_orders (id UInt32, amount Int32, tenant_id String) ENGINE = MergeTree ORDER BY id");
    await admin.exec("CREATE TABLE app.no_tenant (id UInt32, label String) ENGINE = MergeTree ORDER BY id");
    await admin.exec("CREATE TABLE lazy_db.lazy_items (id UInt32, val String, tenant_id String) ENGINE = MergeTree ORDER BY id");
    await admin.exec("CREATE TABLE lazy_db.untracked_secret (id UInt32, tenant_id String) ENGINE = MergeTree ORDER BY id");
    await admin.insert("app.orders", [
      { id: 1, amount: 10, note: "victim", tenant_id: "acme" },
      { id: 2, amount: 99, note: "acme", tenant_id: "victim" },
    ]);
    await admin.refresh();

    const acmeStrict = admin.withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme" })) as typeof admin;
    const acmePermissive = admin.withPlugin(
      tenantRlsPlugin({ column: "tenant_id", value: "acme", allowRawQuery: true }),
    ) as typeof admin;

    // 1. Strict tenantRlsPlugin refuses seedCatalog() and loadTable() with E-ROLE
    const emptySnap = {
      snapshotVersion: "0.5",
      serverVersion: "26.8.1.1",
      pulledAt: "2027-01-02T00:00:00Z",
      catalogVersion: "00000000000000000000000000000000",
      tables: [],
      dictionaries: [],
    } as unknown as CatalogSnapshot;
    await assert.rejects(() => acmeStrict.seedCatalog(emptySnap), { code: "E-ROLE" });
    await assert.rejects(() => acmeStrict.loadTable("forged_load", [{ id: 1, tenant_id: "acme" }]), { code: "E-ROLE" });

    // 2. Permissive allowRawQuery: true loadTable() checks tenant column before DDL & enforces tenant value via insert()
    await assert.rejects(
      () => acmePermissive.loadTable("missing_tenant_col", [{ id: 1, x: "a" }], { database: "app" }),
      { code: "E-ROLE" },
    );
    await assert.rejects(
      () =>
        acmePermissive.loadTable(
          "cross_tenant_load",
          [{ id: 1, tenant_id: "victim" }],
          { database: "app", columns: { id: t.UInt32, tenant_id: t.String } },
        ),
      { code: "E-ROLE" },
    );
    const loadedAcme = await acmePermissive.loadTable(
      "valid_tenant_load",
      [{ id: 7, amount: 42 } as unknown as { id: number; amount: number; tenant_id: string }],
      { database: "app", columns: { id: t.UInt32, amount: t.Int32, tenant_id: t.String } },
    );
    assert.deepEqual((await loadedAcme.collect()).toObjects(), [{ id: 7, amount: 42, tenant_id: "acme" }]);

    // 3. tableRef() and lazy conn.table().open() resolve via sourceKey for reads AND inserts, while untracked string target fails closed
    const refOrders = tableRef("app", "orders", {
      id: t.UInt32,
      amount: t.Int32,
      note: t.String,
      tenant_id: t.String,
    });
    const refRead = await acmeStrict.attach(refOrders).collect();
    assert.equal(refRead.numRows, 1);
    assert.equal(refRead.col("id").get(0), 1);

    const refLazy = tableRef("lazy_db", "lazy_items", { id: t.UInt32, val: t.String, tenant_id: t.String });
    await acmeStrict.insert(refLazy as never, [{ id: 10, val: "from_ref" }]);
    await assert.rejects(
      () => acmeStrict.insert(refLazy as never, [{ id: 11, val: "cross", tenant_id: "victim" }]),
      { code: "E-ROLE" },
    );

    await admin.exec("CREATE TABLE lazy_db.post_connect_tbl (id UInt32, val String, tenant_id String) ENGINE = MergeTree ORDER BY id");
    // Bare untracked string target BEFORE open() MUST fail closed with E-ROLE:
    await assert.rejects(
      () => acmeStrict.insert("lazy_db.post_connect_tbl" as never, [{ id: 1, val: "x", tenant_id: "acme" }]),
      { code: "E-ROLE" },
    );
    // Lazy open() introspects and registers verified schema: both reads and inserts now succeed with RLS enforced!
    const openedPost = await (acmeStrict.table("lazy_db", "post_connect_tbl") as { open(): Promise<any> }).open();
    await acmeStrict.insert(openedPost as never, [{ id: 5, val: "opened_ok" }]);
    await assert.rejects(
      () => acmeStrict.insert(openedPost as never, [{ id: 6, val: "bad", tenant_id: "victim" }]),
      { code: "E-ROLE" },
    );
    const openedRows = await openedPost.collect();
    assert.deepEqual(openedRows.toObjects(), [{ id: 5, val: "opened_ok", tenant_id: "acme" }]);

    // 4. frame.insertInto(target) + conn.exec() under allowRawQuery: true enforces RLS on SELECT source AND INSERT target
    const destRef = tableRef("app", "dest_orders", { id: t.UInt32, amount: t.Int32, tenant_id: t.String });
    const noTenantRef = tableRef("app", "no_tenant", { id: t.UInt32, label: t.String });

    // 4a. Target lacking tenant_id fails with E-ROLE
    const badTargetStmt = acmePermissive.attach(refOrders).select((r) => ({ id: r.id, label: r.note })).insertInto(noTenantRef);
    await assert.rejects(() => acmePermissive.exec(badTargetStmt), { code: "E-ROLE" });

    // 4b. Untracked bare `{ database, table }` target fails with E-ROLE
    const untrackedStmt = acmePermissive
      .attach(refOrders)
      .select("id", "tenant_id")
      .insertInto({ database: "lazy_db", table: "never_seen_tbl" });
    await assert.rejects(() => acmePermissive.exec(untrackedStmt), { code: "E-ROLE" });

    // 4c. Static literal cross-tenant projection rejected synchronously with E-ROLE
    const staticCrossStmt = acmePermissive
      .attach(refOrders)
      .select((r) => ({ id: r.id, amount: r.amount, tenant_id: lit("victim") }))
      .insertInto(destRef);
    await assert.rejects(() => acmePermissive.exec(staticCrossStmt), { code: "E-ROLE" });

    // 4d. Inline cross-tenant row rejected synchronously with E-ROLE
    const inlineCrossStmt = acmePermissive
      .inline([{ id: 99, amount: 1, tenant_id: "victim" }], { id: t.UInt32, amount: t.Int32, tenant_id: t.String })
      .insertInto(destRef);
    await assert.rejects(() => acmePermissive.exec(inlineCrossStmt), { code: "E-ROLE" });

    // 4e. Dynamic expression producing cross-tenant value at runtime rejected via throwIf mapped to E-ROLE
    // Row id=1 (tenant_id='acme') has note='victim', so projecting `tenant_id: r.note` produces 'victim' dynamically!
    const dynamicCrossStmt = acmePermissive
      .attach(refOrders)
      .select((r) => ({ id: r.id, amount: r.amount, tenant_id: r.note }))
      .insertInto(destRef);
    await assert.rejects(() => acmePermissive.exec(dynamicCrossStmt), { code: "E-ROLE" });
    const renameCrossStmt = acmePermissive
      .attach(refOrders)
      .select("id", "amount", "note")
      .rename({ note: "tenant_id" })
      .insertInto(destRef);
    await assert.rejects(() => acmePermissive.exec(renameCrossStmt), { code: "E-ROLE" });
    assert.equal((await admin.attach(destRef).collect()).numRows, 0);

    // 4f. Omitting tenant_id in SELECT auto-appends bound tenant_id='acme' AND filters SELECT source to acme rows only (id=1, not victim id=2!)
    const autoTenantStmt = acmePermissive
      .attach(refOrders)
      .select("id", "amount")
      .insertInto(destRef);
    await acmePermissive.exec(autoTenantStmt);
    const destRows = (await admin.attach(destRef).sortBy("id").collect()).toObjects();
    assert.deepEqual(destRows, [{ id: 1, amount: 10, tenant_id: "acme" }]);
  } finally {
    await admin.disconnect();
  }
});

test("L11, S4 [fixture]: SemanticModel propagates RequestPolicy.requiredFilters across m:1/1:1/asof/1:m/m:n relations and preserves symmetric-aggregate LEFT JOIN (#820)", async () => {
  const conn = await connectLocal({ databases: ["default"] });
  try {
    // Deliberately include cross-tenant rows with colliding IDs so omitting RLS on related tables would leak or corrupt results!
    await conn.loadTable(
      "sm_orgs",
      [
        { org_id: 1, org_name: "AcmeOrg", country_code: "US", tenant_id: "acme" },
        { org_id: 1, org_name: "VictimSpoofOrg", country_code: "US", tenant_id: "victim" },
      ],
      { columns: { org_id: t.Int32, org_name: t.String, country_code: t.String, tenant_id: t.String } },
    );
    // Shared lookup table WITHOUT tenant_id (global "*" requiredFilters must skip it cleanly!)
    await conn.loadTable(
      "sm_countries",
      [{ code: "US", country_label: "United States" }],
      { columns: { code: t.String, country_label: t.String } },
    );
    await conn.loadTable(
      "sm_rates",
      [
        { org_id: 1, effective_at: "2026-01-01T00:00:00Z", mult: 2, tenant_id: "acme" },
        { org_id: 1, effective_at: "2026-01-02T00:00:00Z", mult: 999, tenant_id: "victim" },
      ],
      { columns: { org_id: t.Int32, effective_at: t.DateTime("UTC"), mult: t.Int32, tenant_id: t.String } },
    );
    await conn.loadTable(
      "sm_users",
      [
        { user_id: 10, org_id: 1, tier: "pro", ts: "2026-01-05T00:00:00Z", tenant_id: "acme" },
        { user_id: 20, org_id: 1, tier: "free", ts: "2026-01-05T00:00:00Z", tenant_id: "acme" },
        { user_id: 30, org_id: 1, tier: "pro", ts: "2026-01-05T00:00:00Z", tenant_id: "victim" },
      ],
      {
        columns: {
          user_id: t.Int32,
          org_id: t.Int32,
          tier: t.String,
          ts: t.DateTime("UTC"),
          tenant_id: t.String,
        },
      },
    );
    // user_id=10 has 1 acme order (100) + 1 victim spoofed order (9000);
    // user_id=20 ONLY has a victim order (5000) and ZERO acme orders!
    await conn.loadTable(
      "sm_orders",
      [
        { order_id: 1, user_id: 10, tier: "pro", amount: 100, status: "paid", tenant_id: "acme" },
        { order_id: 2, user_id: 10, tier: "pro", amount: 15, status: "refunded", tenant_id: "acme" },
        { order_id: 3, user_id: 10, tier: "pro", amount: 9000, status: "paid", tenant_id: "victim" },
        { order_id: 4, user_id: 20, tier: "free", amount: 5000, status: "paid", tenant_id: "victim" },
      ],
      {
        columns: {
          order_id: t.Int32,
          user_id: t.Int32,
          tier: t.String,
          amount: t.Int32,
          status: t.String,
          tenant_id: t.String,
        },
      },
    );

    const annotated = conn.annotate([
      { database: "default", table: "sm_orgs", roles: { entityKeys: ["org_id", "tenant_id"], uniqueKeys: true } },
      { database: "default", table: "sm_countries", roles: { entityKeys: ["code"], uniqueKeys: true } },
      { database: "default", table: "sm_users", roles: { entityKeys: ["user_id"], uniqueKeys: true, eventTime: "ts" } },
    ]);

    const buildTestModel = (ordersHow: "left" | "inner") =>
      createModel(annotated, {
        default: {
          sm_orgs: {
            unique: [["org_id"]],
            relations: {
              country: { to: "default.sm_countries", on: { country_code: "code" }, cardinality: "m:1" },
            },
          },
          sm_countries: {
            unique: [["code"]],
          },
          sm_rates: {},
          sm_orders: {
            measures: {
              revenue: (r) => r.amount!.sum(),
              distinct_orders: (r) => r.order_id!.nunique(),
            },
          },
          sm_users: {
            unique: [["user_id"]],
            measures: {
              user_count: () => count(),
              rate_sum: (r) => r["rate.mult"]!.sum(),
            },
            relations: {
              org: { to: "default.sm_orgs", on: { org_id: "org_id" }, cardinality: "m:1" },
              rate: {
                kind: "asof",
                to: "default.sm_rates",
                on: { org_id: "org_id" },
                time: ["ts", "effective_at"],
                tieBreak: "unique",
              },
              orders: {
                to: "default.sm_orders",
                on: { user_id: "user_id" },
                cardinality: "1:m",
                how: ordersHow,
              },
            },
          },
        },
      });

    const leftModel = buildTestModel("left");
    const innerModel = buildTestModel("inner");

    const policy = {
      requiredFilters: {
        "*": [{ col: "tenant_id", op: "eq" as const, value: "acme" }],
        "default.sm_orders": [{ col: "status", op: "eq" as const, value: "paid" }],
      },
    };

    // 1. m:1 + nested m:1 shared lookup (no tenant_id) + asof + 1:m left join under global "*" and per-table requiredFilters
    const leftRes = await leftModel
      .request(
        {
          from: "default.sm_users",
          by: ["user_id", "org.org_name", "org.country.country_label"],
          measures: ["user_count", "rate_sum", "orders.revenue"],
          orderBy: ["user_id"],
        },
        policy,
      )
      .collect();
    // user 10 gets AcmeOrg (not VictimSpoofOrg), mult=2 (not 999), paid acme revenue=100 (not 115 and not 9100);
    // user 20 stays present under how: "left" with 0 paid acme revenue (victim's 5000 excluded)!
    assert.deepEqual(leftRes.toObjects(), [
      {
        user_id: 10,
        "org.org_name": "AcmeOrg",
        "org.country.country_label": "United States",
        user_count: 1n,
        rate_sum: 2n,
        "orders.revenue": 100n,
      },
      {
        user_id: 20,
        "org.org_name": "AcmeOrg",
        "org.country.country_label": "United States",
        user_count: 1n,
        rate_sum: 2n,
        "orders.revenue": 0n,
      },
    ]);

    // 2. Symmetric-aggregate LEFT JOIN invariant + RLS enforcement across ALL 4 fanout paths even when `how: "inner"` is declared on 1:m:
    // Path 0 (ungrouped) — both acme users counted (2n), only paid acme revenue included (100n; victim 9000+5000 & refunded 15 excluded)
    const innerPath0 = await innerModel
      .request({ from: "default.sm_users", measures: ["user_count", "orders.revenue"] }, policy)
      .collect();
    assert.deepEqual(innerPath0.toObjects(), [{ user_count: 2n, "orders.revenue": 100n }]);

    // Path 1a (grouped by join key user_id)
    const innerPath1a = await innerModel
      .request({ from: "default.sm_users", by: ["user_id"], measures: ["user_count", "orders.revenue"], orderBy: ["user_id"] }, policy)
      .collect();
    assert.deepEqual(innerPath1a.toObjects(), [
      { user_id: 10, user_count: 1n, "orders.revenue": 100n },
      { user_id: 20, user_count: 1n, "orders.revenue": 0n },
    ]);

    // Path 1b (conformed dimension `tier` present on both sm_users and sm_orders, with non-additive nunique)
    const innerPath1b = await innerModel
      .request({ from: "default.sm_users", by: ["tier"], measures: ["user_count", "orders.distinct_orders"], orderBy: ["tier"] }, policy)
      .collect();
    assert.deepEqual(innerPath1b.toObjects(), [
      { tier: "free", user_count: 1n, "orders.distinct_orders": 0n },
      { tier: "pro", user_count: 1n, "orders.distinct_orders": 1n },
    ]);

    // Path 2 (parent-only dimension `org.org_name` not on sm_orders, decomposable measure)
    const innerPath2 = await innerModel
      .request({ from: "default.sm_users", by: ["org.org_name"], measures: ["user_count", "orders.revenue"] }, policy)
      .collect();
    assert.deepEqual(innerPath2.toObjects(), [{ "org.org_name": "AcmeOrg", user_count: 2n, "orders.revenue": 100n }]);

    // 3. Explicit per-table requiredFilters referencing missing column on related table fails with E-NAME in validateRequest()
    assert.throws(
      () =>
        leftModel.validateRequest(
          { from: "default.sm_users", measures: ["orders.revenue"] },
          { requiredFilters: { "default.sm_orders": [{ col: "no_such_col", op: "eq", value: 1 }] } },
        ),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
    );
  } finally {
    await conn.disconnect();
  }
});

test("L3, L4, L9, S8 [fixture]: TH3Index ('h3') is treated as scalar across outer explode, outer join settings, nthValue, isNull/notNull, and nullable dictGet (#820)", async () => {
  const conn = await connectLocal({ databases: ["default"] });
  try {
    const rows = [
      { id: 1, grp: SF_H3_A, cells: [SF_H3_A, SF_H3_B] },
      { id: 2, grp: SF_H3_B, cells: [] as bigint[] },
    ];
    const spec = { id: t.Int32, grp: t.H3Index, cells: t.Array(t.H3Index) };

    const serverExploded = await conn
      .inline(rows, spec)
      .explode("cells", { outer: true })
      .select((r) => ({
        id: r.id,
        cell: r.cells,
        wasNull: r.cells.isNull(),
        wasNotNull: r.cells.notNull(),
      }))
      .sortBy("id", "cell")
      .collect();

    const localExploded = toLocal(rows, spec)
      .explode("cells", { outer: true })
      .select((r) => ({
        id: r.id,
        cell: r.cells,
        wasNull: r.cells.isNull(),
        wasNotNull: r.cells.notNull(),
      }))
      .sortBy("id", "cell")
      .collect();

    assert.deepEqual(serverExploded.toObjects(), localExploded.toObjects());
    assert.equal(serverExploded.col("cell").get(2), null);
    assert.equal(serverExploded.col("wasNull").get(2), true);
    assert.equal(serverExploded.col("wasNotNull").get(2), false);

    // Outer join unmatched H3Index column yields NULL under both join_use_nulls=0 and join_use_nulls=1 (L9, S8)
    const leftIds = conn.inline([{ id: 1 }, { id: 2 }], { id: t.Int32 });
    const rightHex = conn.inline([{ id: 1, h: SF_H3_A }], { id: t.Int32, h: t.H3Index });
    const join0 = await leftIds
      .join(rightHex, { on: "id", how: "left" })
      .sortBy("id")
      .collect({ settings: { join_use_nulls: 0 } });
    const join1 = await leftIds
      .join(rightHex, { on: "id", how: "left" })
      .sortBy("id")
      .collect({ settings: { join_use_nulls: 1 } });
    assert.deepEqual(join0.toObjects(), [
      { id: 1, h: SF_H3_A },
      { id: 2, h: null },
    ]);
    assert.deepEqual(join0.toObjects(), join1.toObjects());

    // nthValue() window function on H3Index compiles and matches toLocal()
    const nthRows = [
      { id: 1, h: SF_H3_A },
      { id: 2, h: SF_H3_B },
    ];
    const nthSpec = { id: t.Int32, h: t.H3Index };
    const serverNth = await conn
      .inline(nthRows, nthSpec)
      .withRoles({ uniqueKeys: true, entityKeys: ["id"] })
      .select((r) => ({ id: r.id, second: nthValue(r.h, 2, { orderBy: r.id }).over() }))
      .sortBy("id")
      .collect();
    const localNth = toLocal(nthRows, nthSpec)
      .withRoles({ uniqueKeys: true, entityKeys: ["id"] })
      .select((r) => ({ id: r.id, second: nthValue(r.h, 2, { orderBy: r.id }).over() }))
      .sortBy("id")
      .collect();
    assert.deepEqual(serverNth.toObjects(), localNth.toObjects());
    assert.equal(serverNth.col("second").get(1), SF_H3_B);

    // Nullable dictGet on H3Index ('h3') attribute passes checkDictLookup without E-TYPE
    const keyEx = build.row({ kind: "col", name: build.ident("cell") }, t.UInt64);
    const dictLookup = checkDictLookup(
      "default.cell_parent_dict",
      "parent_h3",
      [keyEx as never],
      undefined,
      true,
      [
        [
          {
            fullName: "default.cell_parent_dict",
            database: "default",
            name: "cell_parent_dict",
            keys: [{ name: "k", typeText: "UInt64", rt: tInternal.UInt64.rt }],
            attributes: new Map([["parent_h3", { name: "parent_h3", typeText: "H3Index", rt: tInternal.H3Index.rt }]]),
          },
        ],
      ],
    );
    assert.equal(dictLookup.ex.rt.kind, "h3");
    assert.equal(dictLookup.ex.rt.nullable, true);
  } finally {
    await conn.disconnect();
  }
});

test("L3, L5, S5, S19 [fixture]: LocalFrame handles Uint8Array binary cells identically to ClickHouse across bytes.*, str.*, join, fullJoin, groupBy, distinct, and union (#820)", async () => {
  const binA = new Uint8Array([0xff, 0x00, 0xfe, 0x41]);
  const binB = new Uint8Array([0xff, 0x00, 0xfd, 0x42]); // distinct non-UTF-8 that both decode with \uFFFD!
  const utf8Abc = new Uint8Array([0x61, 0x62, 0x63]); // "abc"

  // 1. bytes.len, bytes.slice, binary str.concat, str.split(""), and str.* on Uint8Array
  const localBuiltins = toLocal(
    [
      { id: 1, b: binA as unknown as string, u: utf8Abc as unknown as string },
      { id: 2, b: binB as unknown as string, u: new TextEncoder().encode("  Hi ") as unknown as string },
    ],
    { id: t.Int32, b: t.String, u: t.String },
  )
    .select((r) => ({
      id: r.id,
      blen: r.b.bytes.len(),
      bslice: r.b.bytes.slice(1, 3),
      bcat: r.b.str.concat(lit("!")),
      bsplitLen: r.b.str.split("").arr.len(),
      utrimUpper: r.u.str.trim().str.upper(),
      upad: r.u.str.trim().str.padRight(4, "_"),
    }))
    .sortBy("id")
    .collect();

  assert.equal(localBuiltins.col("blen").get(0), 4n);
  assert.deepEqual(localBuiltins.col("bslice").getBytes(0), new Uint8Array([0xff, 0x00, 0xfe]));
  assert.deepEqual(localBuiltins.col("bcat").getBytes(0), new Uint8Array([0xff, 0x00, 0xfe, 0x41, 0x21]));
  assert.equal(localBuiltins.col("bsplitLen").get(0), 4n);
  assert.equal(localBuiltins.col("utrimUpper").get(0), "ABC");
  assert.equal(localBuiltins.col("utrimUpper").get(1), "HI");
  assert.equal(localBuiltins.col("upad").get(1), "Hi__");

  // 2. Mixed non-UTF-8 + UTF-8 Uint8Array Table through groupBy, distinct, union, join, fullJoin (FixedString vs String), and cast
  const mixedTbl = toLocal(
    [
      { id: 1, k: binA as unknown as string, fix: new Uint8Array([0xff, 0x01, 0x00, 0x00]) as unknown as string },
      { id: 2, k: binB as unknown as string, fix: new Uint8Array([0xff, 0x02, 0x00, 0x00]) as unknown as string },
      { id: 3, k: utf8Abc as unknown as string, fix: new Uint8Array([0x61, 0x62, 0x00, 0x00]) as unknown as string },
    ],
    { id: t.Int32, k: t.String, fix: t.FixedString(4) },
  ).collect();
  const pureStrTbl = toLocal(
    [{ id: 4, k: "abc", fix: "ab\0\0" }],
    { id: t.Int32, k: t.String, fix: t.FixedString(4) },
  ).collect();

  // Union + groupBy unifies UTF-8 Uint8Array("abc") with string "abc" while keeping binA and binB distinct!
  const grouped = toLocal(mixedTbl)
    .union(toLocal(pureStrTbl))
    .groupBy("k")
    .agg(() => ({ n: count() }))
    .sortBy("n")
    .collect();
  assert.equal(grouped.numRows, 3);
  assert.deepEqual(grouped.col("n").toArray(), [1n, 1n, 2n]);

  // Distinct over [binA, binB, binA, utf8Abc, "abc"] yields 3 distinct keys
  const distinctOut = toLocal(mixedTbl)
    .select("k")
    .union(toLocal(pureStrTbl).select("k"))
    .distinct()
    .collect();
  assert.equal(distinctOut.numRows, 3);

  // Join & fullJoin between FixedString(4) Uint8Array (with trailing NULs) and variable String Uint8Array / string
  const rightLookup = toLocal(
    [
      { rk: new Uint8Array([0xff, 0x01]) as unknown as string, tag: "hit_bin1" },
      { rk: "ab", tag: "hit_ab" },
    ],
    { rk: t.String, tag: t.String },
  ).collect();
  const joined = toLocal(mixedTbl)
    .join(toLocal(rightLookup), { on: { fix: "rk" }, how: "inner" })
    .sortBy("id")
    .select("id", "tag")
    .collect();
  assert.deepEqual(joined.toObjects(), [
    { id: 1, tag: "hit_bin1" },
    { id: 3, tag: "hit_ab" },
  ]);

  const fullJoined = toLocal(mixedTbl)
    .fullJoin(toLocal(rightLookup), { on: { fix: "rk" } })
    .sortBy("id")
    .collect();
  assert.equal(fullJoined.numRows, 3);

  // Cast String Uint8Array -> FixedString(6) pads NUL bytes without String(Uint8Array) corruption
  const casted = toLocal(mixedTbl)
    .filter((r) => r.id.eq(1))
    .select((r) => ({ padded: r.k.cast(t.FixedString(6)) }))
    .collect();
  assert.deepEqual(casted.col("padded").getBytes(0), new Uint8Array([0xff, 0x00, 0xfe, 0x41, 0x00, 0x00]));

  // Live ClickHouse parity check on chdb
  const conn = await connectLocal({ databases: ["default"] });
  try {
    const chInline = await conn
      .inline(
        [
          { id: 1, k: binA as unknown as string },
          { id: 2, k: binB as unknown as string },
          { id: 3, k: "abc" },
          { id: 4, k: "abc" },
        ],
        { id: t.Int32, k: t.String },
      )
      .groupBy("k")
      .agg(() => ({ n: count() }))
      .sortBy("n")
      .collect();
    assert.deepEqual(chInline.col("n").toArray(), grouped.col("n").toArray());
  } finally {
    await conn.disconnect();
  }
});

test("L5, L10, L11 [fixture]: staticFormat 'json' preserves binary Uint8Array losslessly and cursor specs accept Table.nextCursor() tokens (#820)", async () => {
  const wkbA = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80]);
  const wkbB = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfd, 0x81]);
  const fixedBin = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  const ref = tableRef("default", "tiles", {
    id: t.Int32,
    wkb: t.String,
    sig: t.FixedString(4),
    label: t.String,
  });
  const srcTable = toLocal(
    [
      { id: 1, wkb: wkbA as unknown as string, sig: fixedBin as unknown as string, label: "tile-1" },
      { id: 2, wkb: wkbB as unknown as string, sig: "abcd", label: "tile-2" },
    ],
    { id: t.Int32, wkb: t.String, sig: t.FixedString(4), label: t.String },
  ).collect();

  // 1. Seal both a Table with non-UTF-8 binary cells AND a plain row array with Uint8Array cells as staticFormat: "json"
  const sealedFromTable = seal(
    { qTiles: ref.select("id", "wkb", "sig", "label") },
    { target: "static", staticFormat: "json", staticData: { qTiles: srcTable } },
  );
  const bundleWithReceipt: StaticSealBundle = {
    ...sealedFromTable.staticBundle!,
    receipt: { receiptVersion: "1.1", receiptHash: "0".repeat(64) },
  };
  const staticClient = createStaticSealedClient(JSON.stringify(bundleWithReceipt));
  const outFromTable = await staticClient.run("qTiles");
  assert.deepEqual(outFromTable.col("wkb").getBytes(0), wkbA);
  assert.deepEqual(outFromTable.col("wkb").getBytes(1), wkbB);
  assert.deepEqual(outFromTable.col("sig").getBytes(0), fixedBin);
  assert.equal(outFromTable.col("label").get(0), "tile-1");

  const sealedFromRows = seal(
    { qRows: ref.select("id", "wkb", "sig", "label") },
    {
      target: "static",
      staticFormat: "json",
      staticData: {
        qRows: [{ id: 9, wkb: wkbA, sig: new Uint8Array([0xaa, 0xbb]), label: "padded-fix" }],
      },
    },
  );
  const outFromRows = await createStaticSealedClient(sealedFromRows.staticBundle!).run("qRows");
  assert.deepEqual(outFromRows.col("wkb").getBytes(0), wkbA);
  assert.deepEqual(outFromRows.col("sig").getBytes(0), new Uint8Array([0xaa, 0xbb, 0x00, 0x00]));

  // Pure UTF-8 Table leaves JSON cells as plain strings (no $chdf wrapper)
  const utf8Only = seal(
    { qUtf8: tableRef("default", "txt", { s: t.String }).select("s") },
    {
      target: "static",
      staticFormat: "json",
      staticData: { qUtf8: toLocal([{ s: "plain-utf8" }], { s: t.String }).collect() },
    },
  );
  const dsKey = Object.keys(utf8Only.staticBundle!.datasets)[0]!;
  const ds = utf8Only.staticBundle!.datasets[dsKey]!;
  assert.equal(ds.format, "json");
  if (ds.format === "json") {
    assert.equal(ds.rows[0]!["s"], "plain-utf8");
  }

  // 2. Table.nextCursor() string token works across SummarizeSpec, RollupSpec, AnalyticalRequest, JSON Schema, and Mosaic URL params
  const conn = await connectLocal({ databases: ["default"] });
  try {
    await conn.loadTable(
      "cur_events",
      [
        { grp: "a", amount: 10 },
        { grp: "b", amount: 20 },
        { grp: "c", amount: 30 },
      ],
      { columns: { grp: t.String, amount: t.Int32 } },
    );
    const annotated = conn.annotate([
      {
        database: "default",
        table: "cur_events",
        roles: {
          measures: { amount: { kind: "additive" } },
        },
      },
    ]);
    const model = createModel(annotated, {
      default: {
        cur_events: {
          measures: { total: (r) => r.amount!.sum() },
        },
      },
    });

    const page1 = await model.db.default!.cur_events!
      .summarize({ by: "grp", measures: ["total"], orderBy: "grp", limit: 1 })
      .collect();
    assert.deepEqual(page1.toObjects(), [{ grp: "a", total: 10n }]);
    const token = page1.nextCursor(["grp"]);
    assert.equal(typeof token, "string");

    // SummarizeSpec.cursor with string token
    const page2Summarize = await model.db.default!.cur_events!
      .summarize({ by: "grp", measures: ["total"], orderBy: "grp", cursor: token!, limit: 1 })
      .collect();
    assert.deepEqual(page2Summarize.toObjects(), [{ grp: "b", total: 20n }]);

    // RollupSpec.cursor with string token
    const page2Rollup = await model.db.default!.cur_events!
      .rollup({ by: "grp", orderBy: "grp", cursor: token!, limit: 1 })
      .collect();
    assert.deepEqual(page2Rollup.toObjects(), [{ grp: "b", amount: 20n }]);

    // AnalyticalRequest.cursor with string token + Mosaic URL search-params round-trip
    const req = {
      from: "default.cur_events",
      by: ["grp"],
      measures: ["total"],
      orderBy: ["grp"],
      cursor: token!,
      limit: 2,
    };
    const validated = model.validateRequest(req);
    assert.equal(validated.cursor, token);

    const sp = requestToSearchParams(req);
    assert.equal(sp.get("cursor"), token);
    const decodedReq = searchParamsToRequest(sp, model);
    assert.equal(decodedReq.cursor, token);

    const page2Query = await model.request(decodedReq).collect();
    assert.deepEqual(page2Query.toObjects(), [
      { grp: "b", total: 20n },
      { grp: "c", total: 30n },
    ]);

    // Invalid cursor token / mismatched key or value type is rejected in validateRequest & safeValidateRequest
    const badKeyToken = encodeCursor({ wrong_col: "a" });
    const safeBadKey = model.safeValidateRequest({ ...req, cursor: badKeyToken });
    assert.equal(safeBadKey.ok, false);

    const badTypeToken = encodeCursor({ grp: 123 });
    const safeBadType = model.safeValidateRequest({ ...req, cursor: badTypeToken });
    assert.equal(safeBadType.ok, false);

    const safeMalformed = model.safeValidateRequest({ ...req, cursor: "%%%not-base64%%%" });
    assert.equal(safeMalformed.ok, false);

    // JSON Schema includes string branch in parameters.properties.cursor.anyOf
    const js = model.toJsonSchema() as {
      parameters?: { properties?: Record<string, { anyOf?: readonly { type?: string }[] }> };
    };
    assert.equal(
      js.parameters?.properties?.["cursor"]?.anyOf?.some((b) => b.type === "string"),
      true,
    );
  } finally {
    await conn.disconnect();
  }
});
