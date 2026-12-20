// Offline metadata inspection via frame.info() and catalog.info() (issue #36; spec §4.4, §8.1; L10).

import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, count, t, tableRef } from "../src/index.ts";
import { versionOf } from "../src/catalog.ts";
import { snapshot } from "../fixtures/discovery.ts";

type Any = any;
const model = catalog(snapshot) as Any;
const orders = model.db.discovery.orders;
const venues = model.db.discovery.venues;
const fields = (frame: Any) => Object.fromEntries(frame.info().fields.map((field: Any) => [field.name, field]));
const from = (frame: Any) => Object.fromEntries(frame.info().fields.map((field: Any) => [field.name, field.origin ? `${field.origin.table}.${field.origin.column}` : null]));

test("L12, S25 [fixture]: frame.info() exposes catalog types, roles, domains, origins, and unrecognised constraints", () => {
  const info = orders.info();
  assert.deepEqual(info.fields.map((field: Any) => field.name), ["id", "status", "tier", "region", "venue_id", "qty", "note"]);
  const by = fields(orders);
  assert.deepEqual(by.status, {
    name: "status",
    typeText: "Enum8('new' = 1, 'filled' = 2, 'cancelled' = 3)",
    dtype: snapshot.tables[0]!.columns[1]!.dtype,
    nullable: false,
    roles: ["dimension"],
    domain: { list: { standing: "closed", sources: ["type"], values: [{ value: "new" }, { value: "filled" }, { value: "cancelled" }] } },
    origin: { database: "discovery", table: "orders", column: "status" },
    keys: { sorting: false, primary: false, partition: false, sampling: false },
  });
  // Recognised CHECK constraint yields a declared (advisory, non-closed) list domain (S25).
  assert.deepEqual(by.tier.domain, { list: { standing: "declared", sources: ["constraint"], values: [{ value: "gold" }, { value: "silver" }, { value: "bronze" }] } });
  assert.deepEqual(by.note.domain, { length: { standing: "declared", max: 16, sources: ["constraint"] } });
  assert.equal(by.region.typeText, "LowCardinality(String)");
  assert.deepEqual(info.constraints.map((one: Any) => one.name), ["qty_positive"]);
  assert.match(info.text, /^column +type +roles +domain +from +comment\nid +UInt32 +orders\.id\nstatus +Enum8\('new' = 1, 'filled' = 2, 'cancelled' = 3\) +dimension +closed: new, filled, cancelled +orders\.status/);
  for (const field of info.fields) assert.ok(Object.isFrozen(field), field.name);
});

test("L12 [fixture]: frame.info() preserves column origins across pass-through verbs and drops them on computed columns (§8.1)", () => {
  const chain = orders
    .filter((r: Any) => r.qty.gt(0))
    .select((r: Any) => ({ id: r.id, state: r.status, tier: r.tier, big: r.qty.gt(5), twice: r.qty.mul(2) }))
    .rename({ tier: "level" })
    .assign((r: Any) => ({ id: r.id.add(1), copy: r.state }))
    .sortBy("level")
    .limit(5);
  assert.deepEqual(from(chain), { id: null, state: "orders.status", level: "orders.tier", big: null, twice: null, copy: "orders.status" });
  const by = fields(chain);
  assert.deepEqual(by.level.domain.list.values.map((one: Any) => one.value), ["gold", "silver", "bronze"]);
  assert.deepEqual(by.big.domain, { list: { standing: "closed", sources: ["type"], values: [{ value: "true" }, { value: "false" }] } }, "Bool has a closed domain by type");
  assert.deepEqual(by.twice.domain, {});
  assert.equal(by.twice.dtype, undefined);
  // groupBy preserves key origins while measures have none; valueCounts/distinctValues preserve origin on `value`.
  assert.deepEqual(from(orders.groupBy(["region", "status"]).agg((r: Any) => ({ n: count(), total: r.qty.sum() }))), { region: "orders.region", status: "orders.status", n: null, total: null });
  assert.deepEqual(from(orders.valueCounts("tier")), { value: "orders.tier", count: null });
  assert.deepEqual(fields(orders.distinctValues("tier", { search: "g" })).value.domain.list.standing, "declared");
  // drop, distinct, and withRoles preserve remaining column origins.
  assert.deepEqual(from(orders.drop("note").distinct().withRoles({ entityKeys: ["id"] }).select("id", "qty")), { id: "orders.id", qty: "orders.qty" });
  assert.deepEqual(fields(orders.withRoles({ entityKeys: ["id"] })).id.roles, ["entityKey"]);
});

test("S9, L12 [fixture]: frame.info() tracks column origins and nullability across inner, left, and semi joins", () => {
  const inner = orders.join(venues.rename({ id: "venue_id" }), { on: "venue_id" });
  assert.deepEqual(from(inner), { id: "orders.id", status: "orders.status", tier: "orders.tier", region: "orders.region", venue_id: "orders.venue_id", qty: "orders.qty", note: "orders.note", name: "venues.name" });
  const left = orders.join(orders, { on: "id", how: "left", suffix: "_o" });
  const by = fields(left);
  assert.equal(by.tier_o.origin.column, "tier");
  assert.equal(by.tier_o.typeText, "Nullable(String)");
  assert.equal(by.tier_o.dtype, undefined, "nullable join column drops non-nullable catalog dtype");
  assert.equal(by.tier_o.nullable, true);
  assert.deepEqual(Object.keys(fields(orders.join(venues, { on: "id", how: "semi" }))), ["id", "status", "tier", "region", "venue_id", "qty", "note"]);
});

test("L10, L12 [fixture]: offline tableRef frames report plan origins and type domains without catalog metadata", () => {
  const offline = tableRef("db", "l", { k: t.UInt32, e: t.Enum("a", "b"), s: t.Nullable(t.String) });
  const info = offline.info();
  assert.deepEqual(info.fields.map((field: Any) => [field.name, field.typeText, field.nullable, field.origin?.column, field.keys, field.comment, field.dtype]), [
    ["k", "UInt32", false, "k", undefined, undefined, undefined],
    ["e", "Enum8('a' = 1, 'b' = 2)", false, "e", undefined, undefined, undefined],
    ["s", "Nullable(String)", true, "s", undefined, undefined, undefined],
  ]);
  assert.deepEqual(info.fields[1]!.domain.list!.values.map((one: Any) => one.value), ["a", "b"]);
  assert.deepEqual(info.constraints, []);
});

test("L10 [fixture]: catalog.info() lists all tables and dictionaries offline", () => {
  const info = model.info();
  assert.deepEqual(info.tables.map((one: Any) => [one.database, one.table, one.engine, one.columns, one.opened]), [["discovery", "orders", "Memory", 7, true], ["discovery", "venues", "Memory", 2, true]]);
  assert.deepEqual(info.dictionaries.map((one: Any) => [one.database, one.name, one.keys, one.attributes]), [["discovery", "venue_names", [["id", "UInt8"]], [["name", "String"]]]]);
  assert.match(info.text, /^table +engine +sorting key +rows +columns +comment\ndiscovery\.orders +Memory +7\ndiscovery\.venues +Memory +2$/);
  assert.throws(() => model.info("orders"), /E-TYPE/);
});

test("R1, L12, §8.5 [fixture]: frame.info() lists inferred facts with sources and omits overridden annotations (decisions/0092)", async () => {
  // On fixtures/discovery: Enum status and LowCardinality region are inferred dimensions with their type sources.
  const discInfo = orders.info();
  assert.deepEqual(discInfo.inferred, [
    { fact: "dimension", columns: ["status"], source: "type: Enum" },
    { fact: "dimension", columns: ["region"], source: "type: LowCardinality" },
  ]);
  assert.match(discInfo.text, /\ninferred:\n  dimension \(status\): type: Enum\n  dimension \(region\): type: LowCardinality$/);

  // Replacing an inferred dimension with an annotation removes it from info().inferred.
  const overriddenDisc = orders.withRoles({ dimensions: [["region", { values: ["EU", "US", "APAC"] }]] }).info();
  assert.deepEqual(overriddenDisc.inferred, [{ fact: "dimension", columns: ["status"], source: "type: Enum" }]);

  // Richer catalog snapshot exercising eventTime (sortingKey + partitionKey), entityKeys, SummingMergeTree, and SimpleAggregateFunction(sum).
  const richSnap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-01T00:00:00Z",
    catalogVersion: "",
    tables: [
      {
        database: "analytics",
        table: "metrics",
        engine: "SummingMergeTree",
        sortingKey: ["service", "ts"],
        primaryKey: ["service", "ts"],
        columns: [
          { name: "service", position: 1, typeText: "LowCardinality(String)", dtype: { kind: "lowCardinality" as const, inner: { kind: "string" as const } }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
          { name: "ts", position: 2, typeText: "DateTime('UTC')", dtype: { kind: "datetime" as const, timezone: "UTC" }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
          { name: "ts_alt", position: 3, typeText: "DateTime('UTC')", dtype: { kind: "datetime" as const, timezone: "UTC" }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "bytes", position: 4, typeText: "UInt64", dtype: { kind: "int" as const, bits: 64 as const, signed: false }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "extra", position: 5, typeText: "SimpleAggregateFunction(sum, UInt64)", dtype: { kind: "simpleAggregateFunction" as const, fn: "sum", inner: { kind: "int" as const, bits: 64 as const, signed: false } }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
        ],
        constraints: [],
        roles: {
          inferred: {
            entityKeys: ["service"],
            eventTime: "ts",
            measures: [
              ["bytes", { kind: "additive" }],
              ["extra", { kind: "additive" }],
            ] as const,
            dimensions: [["service", {}]] as const,
          },
          annotated: {},
        },
      },
    ],
    dictionaries: [],
  };
  const { versionOf } = await import("../src/catalog.ts");
  richSnap.catalogVersion = versionOf(richSnap.tables);
  const cat = catalog(richSnap) as Any;
  const metrics = cat.db.analytics.metrics;

  // All inferred facts appear with their exact catalog sources.
  const info = metrics.info();
  assert.deepEqual(info.inferred, [
    { fact: "eventTime", columns: ["ts"], source: "sortingKey" },
    { fact: "entityKeys", columns: ["service"], source: "sortingKey prefix before eventTime" },
    { fact: "measure", columns: ["bytes"], source: "SummingMergeTree" },
    { fact: "measure", columns: ["extra"], source: "SimpleAggregateFunction(sum)" },
    { fact: "dimension", columns: ["service"], source: "type: LowCardinality" },
  ]);
  assert.match(info.text, /eventTime \(ts\): sortingKey/);
  assert.match(info.text, /measure \(bytes\): SummingMergeTree/);
  assert.match(info.text, /measure \(extra\): SimpleAggregateFunction\(sum\)/);

  // Inferred eventTime sets default `on` of `last("1h")` and writes it into the plan, but is NEVER evidence for total order or causality (§8.5).
  const recentSql = metrics.last("1h").sql({ now: "2026-12-01T12:00:00Z" }).sql;
  assert.match(recentSql, /`ts` >= \{_chdf_ago0/);
  assert.throws(() => metrics.assign((r: Any) => ({ prev: r.bytes.shift(1) })).sql(), /E-ORDER/, "inferred entityKeys/eventTime never prove a total order");
  assert.equal(metrics.assign((r: Any) => ({ tot: r.bytes.sum().over() })).checkCausal().ok, false, "unbounded over() fails checkCausal()");

  // Annotating eventTime, entityKeys, or a measure replaces the inferred fact and removes it from info().inferred.
  const annotated = metrics.withRoles({ eventTime: "ts_alt", entityKeys: ["service"], measures: [["bytes", { kind: "snapshot", entityKey: ["service"] }]] });
  const annInfo = annotated.info();
  assert.deepEqual(annInfo.inferred, [
    { fact: "measure", columns: ["extra"], source: "SimpleAggregateFunction(sum)" },
    { fact: "dimension", columns: ["service"], source: "type: LowCardinality" },
  ]);
  assert.equal(annotated.roles().roles.eventTime, "ts_alt");
});

test("§4.1, §4.4, L10 [fixture]: frame.info() and catalog.info() surface View and RMV lineage across agg, join, and offline tableRef", async () => {
  const { versionOf } = await import("../src/catalog.ts");
  const cols = [
    { name: "id", position: 1, typeText: "UInt64", dtype: { kind: "int" as const, bits: 64 as const, signed: false }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
    { name: "val", position: 2, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
  ];
  const baseRoles = { inferred: {}, annotated: {} };
  const rawTables = [
    {
      database: "warehouse",
      table: "raw_events",
      engine: "MergeTree",
      sortingKey: ["id"],
      primaryKey: ["id"],
      columns: cols,
      constraints: [],
      roles: baseRoles,
    },
    {
      database: "warehouse",
      table: "events_view",
      engine: "View",
      sortingKey: [],
      primaryKey: [],
      columns: cols,
      constraints: [],
      roles: baseRoles,
      isView: true,
      viewKind: "view" as const,
      viewMeta: { sources: [{ database: "warehouse", table: "raw_events" }] },
    },
    {
      database: "warehouse",
      table: "hourly_rmv",
      engine: "MaterializedView",
      sortingKey: [],
      primaryKey: [],
      columns: cols,
      constraints: [],
      roles: baseRoles,
      isView: true,
      viewKind: "refreshable" as const,
      viewMeta: {
        target: { database: "warehouse", table: "hourly_agg" },
        sources: [{ database: "warehouse", table: "events_view" }],
        refresh: { mode: "every" as const, interval: "1 HOUR", append: true },
      },
    },
    {
      database: "warehouse",
      table: "hourly_agg",
      engine: "MergeTree",
      sortingKey: ["id"],
      primaryKey: ["id"],
      columns: cols,
      constraints: [],
      roles: baseRoles,
      rmvSourceView: {
        database: "warehouse",
        view: "hourly_rmv",
        cadence: "EVERY 1 HOUR",
        append: true,
        sources: [{ database: "warehouse", table: "events_view" }],
      },
    },
  ];
  const snap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-16T00:00:00Z",
    catalogVersion: versionOf(rawTables),
    tables: rawTables,
    dictionaries: [],
  };

  const cat = catalog(snap) as Any;
  const catInfo = cat.info();
  assert.deepEqual(
    catInfo.tables.map((tb: Any) => ({
      table: tb.table,
      isView: tb.isView,
      viewKind: tb.viewKind,
      rmv: tb.rmvSourceView?.view,
    })),
    [
      { table: "raw_events", isView: undefined, viewKind: undefined, rmv: undefined },
      { table: "events_view", isView: true, viewKind: "view", rmv: undefined },
      { table: "hourly_rmv", isView: true, viewKind: "refreshable", rmv: undefined },
      { table: "hourly_agg", isView: undefined, viewKind: undefined, rmv: "hourly_rmv" },
    ],
  );
  assert.match(catInfo.text, /views & rmvs:\n/);
  assert.match(catInfo.text, /events_view: view; from warehouse\.raw_events/);
  assert.match(catInfo.text, /hourly_agg: populated by RMV warehouse\.hourly_rmv \(EVERY 1 HOUR, APPEND\)/);

  // Plain table frame has sources[] metadata without altering plain text table format.
  const rawInfo = cat.db.warehouse.raw_events.select("id").info();
  assert.deepEqual(rawInfo.sources, [{ database: "warehouse", table: "raw_events", engine: "MergeTree" }]);
  assert.doesNotMatch(rawInfo.text, /\nsources:/);

  // Stacked View frame surfaces viewKind & concise sources: block.
  const viewInfo = cat.db.warehouse.events_view.info();
  assert.deepEqual(viewInfo.sources, [{ database: "warehouse", table: "events_view", engine: "View", isView: true, viewKind: "view" }]);
  assert.match(viewInfo.text, /\nsources:\n  warehouse\.events_view \(view\)$/);

  // Keyless agg() over RMV target retains scanned source metadata even when no origin columns pass through.
  const aggInfo = cat.db.warehouse.hourly_agg.agg(() => ({ n: count() })).info();
  assert.deepEqual(aggInfo.sources, [
    {
      database: "warehouse",
      table: "hourly_agg",
      engine: "MergeTree",
      rmvSourceView: rawTables[3]!.rmvSourceView,
    },
  ]);
  assert.match(aggInfo.text, /\nsources:\n  warehouse\.hourly_agg \(MergeTree; populated by RMV warehouse\.hourly_rmv \(EVERY 1 HOUR, APPEND\)\)$/);

  // Join between View and RMV target exposes both sources cleanly.
  const joinInfo = cat.db.warehouse.events_view.join(cat.db.warehouse.hourly_agg, { on: ["id"] }).info();
  assert.equal(joinInfo.sources.length, 2);
  assert.deepEqual(joinInfo.sources.map((s: Any) => s.table), ["events_view", "hourly_agg"]);

  // Offline tableRef frame has no catalog descriptor, so sources is omitted.
  const offline = tableRef("warehouse", "ad_hoc", { id: t.UInt64 });
  assert.equal(offline.info().sources, undefined);
});

test("L12 [fixture]: (§8.1) frame.info() reports FieldRole 'recordedAt' and updates it across rename, join({ recordedAt: 'later' }), overwrite, and drop", () => {
  const left = tableRef("m", "l_rec", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    ingested_at: t.DateTime64(3, "UTC"),
    px: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", recordedAt: { column: "ingested_at" } });
  const right = tableRef("m", "r_rec", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_ingested: t.DateTime64(3, "UTC"),
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", recordedAt: { column: "r_ingested" } });

  assert.deepEqual(fields(left).ingested_at.roles, ["recordedAt"]);
  assert.deepEqual(fields(left.rename({ ingested_at: "rec_at" })).rec_at.roles, ["recordedAt"]);
  assert.deepEqual(fields(left.leftJoin(right, { on: "sym", recordedAt: "later", suffix: "_r" })).ingested_at.roles, ["recordedAt"]);
  assert.deepEqual(fields(left.assign((r) => ({ ingested_at: r.ts }))).ingested_at.roles, []);
  assert.equal(fields(left.drop("ingested_at")).ingested_at, undefined);
});

test("§4.2, §4.4, §8.5 [fixture]: frame.info() formats exclusive range bounds, Domain.pattern, and inferred prefix identifiers (#513)", () => {
  const tables = [
    {
      database: "fin",
      table: "loans",
      engine: "MergeTree",
      sortingKey: ["fund_id"],
      primaryKey: ["fund_id"],
      constraints: [],
      columns: [
        { name: "fund_id", position: 1, typeText: "String", dtype: { kind: "string" as const }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: { pattern: { standing: "declared" as const, regex: "^fund:[a-z0-9_.-]+$", sources: ["constraint" as const] } } },
        { name: "rate", position: 2, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: { range: { standing: "declared" as const, min: "0", max: "0.25", minExclusive: true } } },
      ],
      roles: { inferred: { identifiers: [["fund_id", { scheme: "fund" }]] as const }, annotated: {} },
    },
  ];
  const snap = { ...snapshot, tables, catalogVersion: versionOf(tables) };
  const cat = catalog(snap as never) as Any;
  const info = cat.db.fin.loans.info();
  assert.match(info.text, /\(0\.\.0\.25\]/);
  assert.match(info.text, /\/\^fund:/);
  assert.equal(info.inferred.length, 1);
  assert.deepEqual(info.inferred[0], { fact: "identifier", columns: ["fund_id"], source: "CHECK match constraint" });
});

test("L10, L12 [fixture]: (§4.4, §8.5) frame.info() and catalog.info() surface identifier schemes, concordance, projections, skipIndexes, and RMV viewMeta cadence (#538)", () => {
  const tables = [
    {
      database: "fin",
      table: "concordance_map",
      engine: "MergeTree",
      sortingKey: ["canonical_id"],
      primaryKey: ["canonical_id"],
      constraints: [],
      columns: [
        { name: "canonical_id", position: 1, typeText: "String", dtype: { kind: "string" as const }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
        { name: "figi", position: 2, typeText: "String", dtype: { kind: "string" as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
      ],
      projections: [{ name: "by_figi", orderBy: ["figi"] }],
      skipIndexes: [{ name: "idx_figi", type: "bloom_filter", expression: "figi", granularity: 4 }],
      roles: { inferred: {}, annotated: { concordance: true, identifiers: [["figi", { scheme: "figi" }]] as const } },
    },
    {
      database: "fin",
      table: "hourly_rmv",
      engine: "MaterializedView",
      sortingKey: [],
      primaryKey: [],
      constraints: [],
      columns: [
        { name: "figi", position: 1, typeText: "String", dtype: { kind: "string" as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
      ],
      isView: true,
      viewKind: "refreshable" as const,
      viewMeta: {
        target: { database: "fin", table: "concordance_map" },
        sources: [{ database: "fin", table: "raw_sec" }],
        refresh: { mode: "every" as const, interval: "30 MINUTE", append: false },
      },
      roles: { inferred: {}, annotated: {} },
    },
  ];
  const snap = { ...snapshot, tables, catalogVersion: versionOf(tables) };
  const cat = catalog(snap as never) as Any;

  const fInfo = cat.db.fin.concordance_map.info();
  assert.equal(fInfo.concordance, true);
  assert.equal(fInfo.fields.find((f: Any) => f.name === "figi")?.identifierScheme, "figi");
  assert.deepEqual(fInfo.sources?.[0]?.projections, [{ name: "by_figi", orderBy: ["figi"] }]);
  assert.deepEqual(fInfo.sources?.[0]?.skipIndexes, [{ name: "idx_figi", type: "bloom_filter", expression: "figi", granularity: 4 }]);
  assert.match(fInfo.text, /identifier\(figi\)/);
  assert.match(fInfo.text, /concordance: true/);
  assert.match(fInfo.text, /projections: by_figi/);
  assert.match(fInfo.text, /skip indexes: idx_figi\(bloom_filter\)/);

  const rmvInfo = cat.db.fin.hourly_rmv.info();
  assert.deepEqual(rmvInfo.sources?.[0]?.viewMeta?.refresh, { mode: "every", interval: "30 MINUTE", append: false });
  assert.match(rmvInfo.text, /EVERY 30 MINUTE/);

  const catInfo = cat.info();
  const mapSummary = catInfo.tables.find((tb: Any) => tb.table === "concordance_map");
  assert.equal(mapSummary.concordance, true);
  assert.deepEqual(mapSummary.identifiers, [["figi", "figi"]]);
  assert.equal(mapSummary.projections?.length, 1);
  assert.equal(mapSummary.skipIndexes?.length, 1);
  assert.match(catInfo.text, /metadata:/);
  assert.match(catInfo.text, /concordance/);
  assert.match(catInfo.text, /identifiers: figi=figi/);
  assert.match(catInfo.text, /projections: by_figi/);
  assert.match(catInfo.text, /skip indexes: idx_figi\(bloom_filter\)/);
  const rmvSummary = catInfo.tables.find((tb: Any) => tb.table === "hourly_rmv");
  assert.equal(rmvSummary.viewMeta?.refresh?.interval, "30 MINUTE");
});

