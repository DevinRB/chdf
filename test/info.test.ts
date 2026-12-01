// What info() reports (issue #36; spec §4.4, §8.1): of a frame, each column's type, roles, domain, comment, key flags and the catalog
// column it came from, traced down the plan; of a catalog, its tables and dictionaries. No request (L10).

import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, count, t, tableRef } from "../src/index.ts";
import { snapshot } from "../fixtures/discovery.ts";

type Any = any;
const model = catalog(snapshot) as Any;
const orders = model.db.discovery.orders;
const venues = model.db.discovery.venues;
const fields = (frame: Any) => Object.fromEntries(frame.info().fields.map((field: Any) => [field.name, field]));
const from = (frame: Any) => Object.fromEntries(frame.info().fields.map((field: Any) => [field.name, field.origin ? `${field.origin.table}.${field.origin.column}` : null]));

test("L12, S25 [fixture]: info() of a catalog's table is its catalog: type, dtype, roles, domain, comment, key flags and origin, and the constraints whose shape is not recognised", () => {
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
  // Declared by the recognised CHECK, and suggested, never closed (S25).
  assert.deepEqual(by.tier.domain, { list: { standing: "declared", sources: ["constraint"], values: [{ value: "gold" }, { value: "silver" }, { value: "bronze" }] } });
  assert.equal(by.region.typeText, "LowCardinality(String)");
  assert.deepEqual(info.constraints.map((one: Any) => one.name), ["note_short", "qty_positive"]);
  assert.match(info.text, /^column +type +roles +domain +from +comment\nid +UInt32 +orders\.id\nstatus +Enum8\('new' = 1, 'filled' = 2, 'cancelled' = 3\) +dimension +closed: new, filled, cancelled +orders\.status/);
  for (const field of info.fields) assert.ok(Object.isFrozen(field), field.name);
});

test("L12 [fixture]: through a chain a column keeps its catalog column while it passes through unchanged, under the name it is given, and a computed one has the domain of its type and no origin (§8.1)", () => {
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
  assert.deepEqual(by.big.domain, { list: { standing: "closed", sources: ["type"], values: [{ value: "true" }, { value: "false" }] } }, "a Bool is closed by its type");
  assert.deepEqual(by.twice.domain, {});
  assert.equal(by.twice.dtype, undefined);
  // A grouping keeps its keys' origins; a measure has none. A value list keeps the column it lists, on `value`.
  assert.deepEqual(from(orders.groupBy(["region", "status"]).agg((r: Any) => ({ n: count(), total: r.qty.sum() }))), { region: "orders.region", status: "orders.status", n: null, total: null });
  assert.deepEqual(from(orders.valueCounts("tier")), { value: "orders.tier", count: null });
  assert.deepEqual(fields(orders.distinctValues("tier", { search: "g" })).value.domain.list.standing, "declared");
  // A drop, a distinct, a role declared: nothing moves.
  assert.deepEqual(from(orders.drop("note").distinct().withRoles({ entityKeys: ["id"] }).select("id", "qty")), { id: "orders.id", qty: "orders.qty" });
  assert.deepEqual(fields(orders.withRoles({ entityKeys: ["id"] })).id.roles, ["entityKey"]);
});

test("S9, L12 [fixture]: through a join each side keeps its catalog columns, the right side's under the names the join gives them; a left join's right side is nullable and still theirs, and a semi join has the left side alone", () => {
  const inner = orders.join(venues.rename({ id: "venue_id" }), { on: "venue_id" });
  assert.deepEqual(from(inner), { id: "orders.id", status: "orders.status", tier: "orders.tier", region: "orders.region", venue_id: "orders.venue_id", qty: "orders.qty", note: "orders.note", name: "venues.name" });
  const left = orders.join(orders, { on: "id", how: "left", suffix: "_o" });
  const by = fields(left);
  assert.equal(by.tier_o.origin.column, "tier");
  assert.equal(by.tier_o.typeText, "Nullable(String)");
  assert.equal(by.tier_o.dtype, undefined, "the catalog's type is not the column's");
  assert.equal(by.tier_o.nullable, true);
  assert.deepEqual(Object.keys(fields(orders.join(venues, { on: "id", how: "semi" }))), ["id", "status", "tier", "region", "venue_id", "qty", "note"]);
});

test("L10, L12 [fixture]: an offline frame has the origin its plan gives and the domain of its types, and nothing the catalog alone knows", () => {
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

test("L10 [fixture]: chdf.info() lists every table with its engine, keys, totals and comment, and every dictionary", () => {
  const info = model.info();
  assert.deepEqual(info.tables.map((one: Any) => [one.database, one.table, one.engine, one.columns, one.opened]), [["discovery", "orders", "Memory", 7, true], ["discovery", "venues", "Memory", 2, true]]);
  assert.deepEqual(info.dictionaries.map((one: Any) => [one.database, one.name, one.keys, one.attributes]), [["discovery", "venue_names", [["id", "UInt8"]], [["name", "String"]]]]);
  assert.match(info.text, /^table +engine +sorting key +rows +columns +comment\ndiscovery\.orders +Memory +7\ndiscovery\.venues +Memory +2$/);
  assert.throws(() => model.info("orders"), /E-TYPE/);
});

test("R1, L12, §8.5 [fixture]: info() shows every inferred fact with its source on fixtures/discovery and MergeTree/SummingMergeTree tables, and annotations replace inferred facts (decisions/0092)", async () => {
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
          { name: "extra", position: 5, typeText: "SimpleAggregateFunction(sum, UInt64)", dtype: { kind: "opaque" as const, text: "SimpleAggregateFunction(sum, UInt64)" }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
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

