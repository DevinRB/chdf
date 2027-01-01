// Unit & SQL snapshot tests for S3, Cloudflare R2, Amazon S3 Tables, catalogTable,
// and Apache Iceberg on S3 source builders (`@chdf/chdf/sources`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, count, t, tableRef } from "../src/index.ts";
import { seal } from "../src/seal.ts";
import {
  catalogTable,
  detectFileFormat,
  icebergS3,
  icebergS3Expr,
  r2,
  r2Expr,
  s3,
  s3Expr,
  s3Tables,
  s3TablesCatalogDDL,
  S3_VIRTUAL_COLUMNS,
  type IcebergTimeTravel,
} from "../src/sources.ts";

test("L8, L10 [fixture]: s3Expr and s3() support all ExternalAuth variants, extraHeaders, Hive partitioning, virtual columns, and Parquet compression guard", () => {
  // 1. Named collection + Hive partitioning
  const namedDesc = s3Expr({
    auth: { kind: "namedCollection", name: "s3_analytics" },
    url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/date=*/region=*/*.parquet",
    format: "Parquet",
    hivePartitioning: true,
  });
  assert.equal(
    namedDesc.sql,
    "s3(s3_analytics, url = 'https://my-bucket.s3.us-east-1.amazonaws.com/loans/date=*/region=*/*.parquet', format = 'Parquet')",
  );
  assert.deepEqual(namedDesc.settings, [["use_hive_partitioning", "1"]]);
  assert.equal(namedDesc.advisory, undefined);
  assert.equal(namedDesc.hasStaticKeys, undefined);

  // 2. IAM role via extra_credentials(role_arn = ..., external_id = ...)
  const roleDesc = s3Expr({
    url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/*.parquet",
    auth: {
      kind: "iamRole",
      roleArn: "arn:aws:iam::123456789012:role/ClickHouseS3Read",
      externalId: "ext-123",
    },
  });
  assert.equal(
    roleDesc.sql,
    "s3('https://my-bucket.s3.us-east-1.amazonaws.com/loans/*.parquet', 'Parquet', extra_credentials(role_arn = 'arn:aws:iam::123456789012:role/ClickHouseS3Read', external_id = 'ext-123'))",
  );
  assert.equal(roleDesc.advisory, undefined);

  // 3. hostChain (EC2/EKS instance profile — no inline keys)
  const hostDesc = s3Expr({
    url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/*.parquet",
    auth: { kind: "hostChain" },
  });
  assert.equal(hostDesc.sql, "s3('https://my-bucket.s3.us-east-1.amazonaws.com/loans/*.parquet', 'Parquet')");

  // 4. nosign (public bucket)
  const publicDesc = s3Expr({
    url: "https://public-bucket.s3.amazonaws.com/events/*.parquet",
    auth: { kind: "nosign" },
  });
  assert.equal(publicDesc.sql, "s3('https://public-bucket.s3.amazonaws.com/events/*.parquet', NOSIGN, 'Parquet')");

  // 5. staticKeys (dev-only — redacted in displaySql, sets advisory + hasStaticKeys)
  const staticDesc = s3Expr({
    url: "https://dev-bucket.s3.amazonaws.com/events/*.parquet",
    auth: { kind: "staticKeys", accessKeyId: "AKIA_DEV_KEY", secretAccessKey: "SECRET_DEV_VALUE" },
  });
  assert.equal(
    staticDesc.sql,
    "s3('https://dev-bucket.s3.amazonaws.com/events/*.parquet', 'AKIA_DEV_KEY', 'SECRET_DEV_VALUE', 'Parquet')",
  );
  assert.ok(!staticDesc.displaySql.includes("SECRET_DEV_VALUE"));
  assert.ok(staticDesc.displaySql.includes("'***'"));
  assert.equal(staticDesc.hasStaticKeys, true);
  assert.match(staticDesc.advisory ?? "", /namedCollection/);

  // 6. Double-decompression guard on *.parquet.snappy / *.parquet.zstd / *.parquet.gz / *.parquet.lz4
  assert.deepEqual(detectFileFormat("https://b.s3.amazonaws.com/part-0.parquet.zstd"), { format: "Parquet", compression: "none" });
  assert.deepEqual(detectFileFormat("https://b.s3.amazonaws.com/part-0.parquet.snappy"), { format: "Parquet", compression: "none" });
  assert.deepEqual(detectFileFormat("https://b.s3.amazonaws.com/part-0.parquet.gz"), { format: "Parquet", compression: "none" });
  assert.deepEqual(detectFileFormat("https://b.s3.amazonaws.com/part-0.parquet.lz4"), { format: "Parquet", compression: "none" });
  assert.deepEqual(detectFileFormat("https://b.s3.amazonaws.com/part-0.vortex?sig=1"), { format: "Vortex" });
  assert.equal(s3Expr("https://b.s3.amazonaws.com/part-0.vortex", { nosign: true, format: "Vortex" }).format, "Vortex");
  assert.equal(
    s3Expr({ url: "https://b.s3.amazonaws.com/part-0.parquet.zstd", auth: { kind: "nosign" } }).sql,
    "s3('https://b.s3.amazonaws.com/part-0.parquet.zstd', NOSIGN, 'Parquet', 'auto', 'none')",
  );
  assert.equal(
    s3Expr({
      auth: { kind: "namedCollection", name: "s3_analytics" },
      url: "https://b.s3.amazonaws.com/part-0.parquet.snappy",
      format: "Parquet",
    }).sql,
    "s3(s3_analytics, url = 'https://b.s3.amazonaws.com/part-0.parquet.snappy', format = 'Parquet', compression = 'none')",
  );

  // 7. Offline typed Frame with Hive partitioning + virtual columns
  const loans = s3({
    auth: { kind: "namedCollection", name: "s3_analytics" },
    url: "https://my-bucket.s3.us-east-1.amazonaws.com/loans/date=*/region=*/*.parquet",
    format: "Parquet",
    hivePartitioning: true,
    includeVirtualColumns: true,
    columns: {
      date: t.Date,
      region: t.String,
      notional: t.Decimal(18, 2),
    },
  });
  assert.deepEqual(Object.keys(S3_VIRTUAL_COLUMNS), ["_path", "_file", "_size", "_time", "_etag"]);

  const compiled = loans
    .filter((r) => r.date.ge("2026-01-01"), (r) => r.region.eq("US-NE"))
    .groupBy(["date", "region"])
    .agg((r) => ({ total_notional: r.notional.sum(), source_files: r._file.nunique() }))
    .sql();

  assert.match(
    compiled.sql,
    /FROM \(SELECT \*, `_path`, `_file`, `_size`, `_time`, `_etag` FROM s3\(s3_analytics, url = 'https:\/\/my-bucket\.s3\.us-east-1\.amazonaws\.com\/loans\/date=\*\/region=\*\/\*\.parquet', format = 'Parquet'\)\)/,
  );
  assert.match(compiled.sql, /uniqExact\(_chdf_1\.`_file`\)/);
  assert.deepEqual(compiled.settings, [["use_hive_partitioning", "1"]]);
});

test("L8, L10 [fixture]: r2Expr and r2() normalize Cloudflare R2 URLs, strip leading slashes, and support jurisdictions", () => {
  const defaultR2 = r2Expr({
    accountId: "abc123def456",
    bucket: "my-bucket",
    key: "/events/2026/*/*.parquet",
    auth: { kind: "namedCollection", name: "r2_lake" },
    format: "Parquet",
  });
  assert.equal(defaultR2.kind, "s3");
  assert.equal(
    defaultR2.sql,
    "s3(r2_lake, url = 'https://abc123def456.r2.cloudflarestorage.com/my-bucket/events/2026/*/*.parquet', format = 'Parquet')",
  );

  const euR2 = r2Expr({
    accountId: "abc123def456",
    bucket: "eu-warehouse",
    key: "sales/*.parquet",
    jurisdiction: "eu",
    auth: { kind: "hostChain" },
  });
  assert.equal(
    euR2.sql,
    "s3('https://abc123def456.eu.r2.cloudflarestorage.com/eu-warehouse/sales/*.parquet', 'Parquet')",
  );

  const fedrampR2 = r2Expr({
    accountId: "gov999",
    bucket: "audit-logs",
    key: "2026/*.parquet",
    jurisdiction: "fedramp",
    auth: { kind: "namedCollection", name: "r2_gov" },
  });
  assert.match(fedrampR2.sql, /https:\/\/gov999\.fedramp\.r2\.cloudflarestorage\.com\/audit-logs\/2026\/\*\.parquet/);

  // Offline typed R2 frame
  const events = r2({
    accountId: "abc123def456",
    bucket: "my-bucket",
    key: "events/2026/*/*.parquet",
    auth: { kind: "namedCollection", name: "r2_lake" },
    format: "Parquet",
    columns: {
      event_date: t.Date,
      user_id: t.UInt64,
    },
  });
  const compiled = events.groupBy("event_date").agg({ events: count() }).sql();
  assert.match(compiled.sql, /r2\.cloudflarestorage\.com\/my-bucket\/events\/2026\/\*\/\*\.parquet/);

  // Rejects invalid accountId / bucket / empty key
  assert.throws(
    () => r2Expr({ accountId: "bad/id", bucket: "b", key: "a.parquet" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  assert.throws(
    () => r2Expr({ accountId: "acc1", bucket: "bad/bucket", key: "a.parquet" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  assert.throws(
    () => r2Expr({ accountId: "acc1", bucket: "b", key: "///" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L8, L10 [fixture]: s3Tables(), catalogTable(), tableRef(), and s3TablesCatalogDDL() preserve backtick-quoted dotted identifiers", () => {
  // 1. tableRef() itself preserves dotted table names as a single quoted identifier
  const rawRef = tableRef("retail_s3tables", "retail.purchases", {
    product_id: t.String,
    sales_amount: t.Decimal(18, 2),
  });
  assert.match(rawRef.sql().sql, /FROM `retail_s3tables`\.`retail\.purchases`/);

  // 2. s3Tables() emits two-part `db`.`namespace.table` by default
  const purchases = s3Tables({
    database: "retail_s3tables",
    namespace: "retail",
    table: "purchases",
    columns: {
      purchased_at: t.DateTime64(3, "UTC"),
      product_id: t.String,
      sales_amount: t.Decimal(18, 2),
    },
  });
  const compiled = purchases
    .filter((r) => r.purchased_at.ge("2026-01-01T00:00:00Z"))
    .groupBy("product_id")
    .agg((r) => ({ gross_sales: r.sales_amount.sum() }))
    .sql();
  assert.match(compiled.sql, /FROM `retail_s3tables`\.`retail\.purchases`/);

  // 3. s3Tables() with enableTableNamespaces: true emits three-part `db`.`namespace`.`table`
  const threePart = s3Tables({
    database: "retail_s3tables",
    namespace: "retail",
    table: "purchases",
    enableTableNamespaces: true,
    columns: {
      product_id: t.String,
      sales_amount: t.Decimal(18, 2),
    },
  });
  assert.match(threePart.select("product_id").sql().sql, /FROM `retail_s3tables`\.`retail`\.`purchases`/);

  // 4. Embedded backticks are safely escaped (L8)
  const backtickRef = catalogTable({
    database: "glue_lake",
    namespace: "ana`lytics",
    table: "events",
    columns: { id: t.UInt64 },
  });
  assert.match(backtickRef.sql().sql, /FROM `glue_lake`\.`ana\\`lytics\.events`/);

  // 5. s3TablesCatalogDDL()
  const ddl = s3TablesCatalogDDL({
    database: "retail_s3tables",
    region: "us-east-1",
    warehouseArn: "arn:aws:s3tables:us-east-1:123456789012:bucket/retail-analytics",
    includeAllowSettings: true,
    allowInserts: true,
  });
  assert.match(ddl, /SET allow_database_iceberg = 1;/);
  assert.match(ddl, /SET allow_insert_into_iceberg = 1;/);
  assert.match(ddl, /CREATE DATABASE `retail_s3tables`/);
  assert.match(ddl, /ENGINE = DataLakeCatalog\('https:\/\/s3tables\.us-east-1\.amazonaws\.com\/iceberg'\)/);
  assert.match(ddl, /catalog_type = 's3tables'/);
  assert.match(ddl, /warehouse = 'arn:aws:s3tables:us-east-1:123456789012:bucket\/retail-analytics'/);
});

test("L8, L10 [fixture]: icebergS3Expr() and icebergS3() emit IAM roles, partition pruning, and mutually exclusive time travel", () => {
  // 1. IAM role + timestampMs time travel (number)
  const positions = icebergS3({
    url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
    auth: { kind: "iamRole", roleArn: "arn:aws:iam::123456789012:role/ClickHouseIcebergRead" },
    timeTravel: { timestampMs: 1764633600000 },
    columns: {
      as_of_date: t.Date,
      account_id: t.String,
      balance: t.Decimal(18, 2),
    },
  });
  const compiledTs = positions
    .filter((r) => r.as_of_date.eq("2026-12-01"))
    .groupBy("account_id")
    .agg((r) => ({ total_balance: r.balance.sum() }))
    .sql();

  assert.match(
    compiledTs.sql,
    /icebergS3\('https:\/\/my-lakehouse\.s3\.us-east-1\.amazonaws\.com\/warehouse\/positions\/', extra_credentials\(role_arn = 'arn:aws:iam::123456789012:role\/ClickHouseIcebergRead'\)\)/,
  );
  assert.deepEqual(compiledTs.settings, [
    ["iceberg_timestamp_ms", "1764633600000"],
    ["use_iceberg_partition_pruning", "1"],
  ]);

  // 2. snapshotId time travel (bigint) + partitionPruning: false
  const snapDesc = icebergS3Expr({
    url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
    auth: { kind: "namedCollection", name: "iceberg_prod" },
    partitionPruning: false,
    timeTravel: { snapshotId: 4938271650123456789n },
  });
  assert.equal(
    snapDesc.sql,
    "icebergS3(iceberg_prod, url = 'https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/')",
  );
  assert.deepEqual(snapDesc.settings, [["iceberg_snapshot_id", "4938271650123456789"]]);

  // 3. Date object for timestampMs
  const dateDesc = icebergS3Expr({
    url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
    timeTravel: { timestampMs: new Date("2026-12-01T00:00:00.000Z") },
  });
  assert.deepEqual(dateDesc.settings, [
    ["use_iceberg_partition_pruning", "1"],
    ["iceberg_timestamp_ms", String(Date.parse("2026-12-01T00:00:00.000Z"))],
  ]);

  // 4. Runtime mutual-exclusion check for both snapshotId and timestampMs
  assert.throws(
    () =>
      icebergS3Expr({
        url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
        timeTravel: { snapshotId: "123", timestampMs: 1764633600000 } as unknown as IcebergTimeTravel,
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L8 [fixture]: seal() refuses sources with staticKeys even when allowRaw: true unless allowUnsafeStaticKeys: true", () => {
  const staticFrame = s3({
    url: "https://dev-bucket.s3.amazonaws.com/events/*.parquet",
    auth: { kind: "staticKeys", accessKeyId: "AKIA_DEV", secretAccessKey: "SUPER_SECRET" },
    columns: { id: t.UInt64 },
  }).select("id");

  // Refused even when allowRaw: true
  assert.throws(
    () => seal({ devQuery: staticFrame }, { target: "direct", allowRaw: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-IR" && /static object-storage credentials/i.test(e.message),
  );

  // Allowed when allowUnsafeStaticKeys: true is explicitly passed alongside allowRaw: true
  const devSealed = seal(
    { devQuery: staticFrame },
    { target: "direct", allowRaw: true, allowUnsafeStaticKeys: true } as never,
  );
  assert.equal(devSealed.manifest.queries.length, 1);

  // s3Tables() uses a clean scan node and seals cleanly WITHOUT allowRaw!
  const s3TableFrame = s3Tables({
    database: "retail_s3tables",
    namespace: "retail",
    table: "purchases",
    columns: { product_id: t.String, sales_amount: t.Decimal(18, 2) },
  })
    .groupBy("product_id")
    .agg((r) => ({ total: r.sales_amount.sum() }));

  const sealedTable = seal({ dailySales: s3TableFrame }, { target: "direct" });
  assert.equal(sealedTable.manifest.queries.length, 1);
  const entry = sealedTable.manifest.queries[0]!;
  assert.ok("sql" in entry);
  assert.match(entry.sql, /FROM `retail_s3tables`\.`retail\.purchases`/);
});


test("L8, L10 [fixture]: nested staticKeys refusal, join hoisted settings & conflicts, explicit compression override, planHash differentiation, and header redaction", () => {
  const staticLeft = s3({
    url: "https://bucket.s3.us-east-1.amazonaws.com/a.parquet",
    auth: { kind: "staticKeys", accessKeyId: "AKIA_NESTED", secretAccessKey: "SECRET_NESTED_999" },
    columns: { id: t.UInt64, amount: t.Float64 },
  });
  const safeRight = s3({
    url: "https://bucket.s3.us-east-1.amazonaws.com/b.parquet",
    auth: { kind: "nosign" },
    columns: { id: t.UInt64, label: t.String },
  });

  // Nested staticKeys inside a join must still be refused by seal() even with allowRaw: true
  const joinedStatic = safeRight.join(staticLeft, { on: "id" });
  assert.throws(
    () => seal({ joinedStatic }, { target: "direct", allowRaw: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-IR" && /static object-storage credentials/i.test(e.message),
  );

  // Explicit compression overrides the Parquet double-decompression guard
  const explicitComp = s3Expr({
    url: "https://bucket.s3.us-east-1.amazonaws.com/part.parquet.gz",
    auth: { kind: "nosign" },
    compression: "gzip",
  });
  assert.match(explicitComp.sql, /'Parquet'/);
  assert.match(explicitComp.sql, /'gzip'/);

  // extraHeaders redaction masks sensitive values in displaySql
  const withAuthHeader = s3Expr({
    url: "https://bucket.s3.us-east-1.amazonaws.com/data.parquet",
    auth: { kind: "nosign" },
    extraHeaders: { Authorization: "Bearer super-secret-token" },
  });
  assert.match(withAuthHeader.sql, /super-secret-token/);
  assert.ok(!withAuthHeader.displaySql.includes("super-secret-token"));
  assert.match(withAuthHeader.displaySql, /'\*\*\*'/);

  // Two icebergS3 frames with different timeTravel targets produce distinct planHash values
  const snapA = icebergS3({
    url: "https://lake.s3.us-east-1.amazonaws.com/warehouse/ledger/",
    auth: { kind: "nosign" },
    columns: { id: t.UInt64, bal: t.Float64 },
    timeTravel: { snapshotId: "111111111111" },
  });
  const snapB = icebergS3({
    url: "https://lake.s3.us-east-1.amazonaws.com/warehouse/ledger/",
    auth: { kind: "nosign" },
    columns: { id: t.UInt64, bal: t.Float64 },
    timeTravel: { snapshotId: "222222222222" },
  });
  assert.notEqual(snapA.sql().planHash, snapB.sql().planHash);

  // Joining two sources with conflicting hoisted settings fails cleanly with E-IR
  assert.throws(
    () => snapA.join(snapB, { on: "id" }).sql(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-IR" && /Conflicting hoisted source settings/i.test(e.message),
  );

  // Joining two sources with compatible hoisted settings preserves both
  const hiveS3 = s3({
    url: "https://bucket.s3.us-east-1.amazonaws.com/dt=*/data.parquet",
    auth: { kind: "nosign" },
    hivePartitioning: true,
    columns: { id: t.UInt64, dt: t.String },
  });
  const mergedCompiled = hiveS3.join(snapA, { on: "id" }).sql();
  assert.deepEqual(mergedCompiled.settings, [
    ["iceberg_snapshot_id", "111111111111"],
    ["use_hive_partitioning", "1"],
    ["use_iceberg_partition_pruning", "1"],
  ]);
});

test("L8, L10 [fixture]: (decision 0185, #579) s3() URL string shorthand and symmetric connected s3Tables/catalogTable overloads", async () => {
  // 1. s3Expr(url, opts?) and offline s3(url, opts?) string shorthand
  const urlStr = "https://bucket.s3.us-east-1.amazonaws.com/events/*.parquet";
  const shortExpr = s3Expr(urlStr, { auth: { kind: "nosign" }, hivePartitioning: true });
  const objExpr = s3Expr({ url: urlStr, auth: { kind: "nosign" }, hivePartitioning: true });
  assert.equal(shortExpr.sql, objExpr.sql);
  assert.deepEqual(shortExpr.settings, objExpr.settings);

  const offlineS3 = s3(urlStr, {
    auth: { kind: "nosign" },
    columns: { id: t.UInt64, amount: t.Float64 },
  });
  assert.equal(typeof (offlineS3 as unknown as PromiseLike<unknown>).then, "undefined", "1-arg s3(url) must be synchronous and pure");
  const s3Compiled = offlineS3.filter((r) => r.amount.gt(10)).sql();
  assert.match(s3Compiled.sql, /FROM s3\('https:\/\/bucket\.s3\.us-east-1\.amazonaws\.com\/events\/\*\.parquet', NOSIGN, 'Parquet'\)/);

  // Bare 1-arg s3(url) with default options works offline
  const bareS3 = s3("https://bucket.s3.us-east-1.amazonaws.com/raw.parquet");
  assert.match(bareS3.sql().sql, /FROM s3\('https:\/\/bucket\.s3\.us-east-1\.amazonaws\.com\/raw\.parquet', 'Parquet'\)/);

  // Passing duplicate url in options object with string shorthand fails cleanly with E-TYPE
  assert.throws(
    () => s3Expr(urlStr, { url: urlStr } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => s3(urlStr, { url: urlStr } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 2. Connected 2-arg s3(conn, url, opts?), s3Tables(conn, opts), and catalogTable(conn, opts)
  const { connectLocal } = await import("../src/chdb.ts");
  const ch = await connectLocal();
  try {
    // Connected s3(conn, url, { columns }) skips DESCRIBE and attaches cleanly
    const connS3 = await s3(ch, urlStr, {
      auth: { kind: "nosign" },
      columns: { id: t.UInt64, amount: t.Float64 },
    });
    assert.match(connS3.sql().sql, /FROM s3\('https:\/\/bucket\.s3\.us-east-1\.amazonaws\.com\/events\/\*\.parquet', NOSIGN, 'Parquet'\)/);

    // Create a local ClickHouse table using the exact DataLakeCatalog naming convention (`db`.`ns.table`)
    // to exercise connected s3Tables(conn, opts) and catalogTable(conn, opts) both with and without explicit columns!
    await ch.exec("CREATE DATABASE IF NOT EXISTS retail_s3tables");
    await ch.exec(
      "CREATE TABLE retail_s3tables.`retail.purchases` (product_id String, sales_amount Float64) ENGINE = Memory",
    );
    await ch.exec(
      "INSERT INTO retail_s3tables.`retail.purchases` VALUES ('sku-1', 12.5), ('sku-1', 7.5), ('sku-2', 30.0)",
    );

    const typedS3Table = await s3Tables(ch, {
      database: "retail_s3tables",
      namespace: "retail",
      table: "purchases",
      columns: { product_id: t.String, sales_amount: t.Float64 },
    });
    const typedRows = await typedS3Table
      .groupBy("product_id")
      .agg((r) => ({ total: r.sales_amount.sum() }))
      .sortBy("product_id")
      .collect();
    assert.deepEqual(
      [...typedRows.rows()].map((r) => ({ ...r })),
      [
        { product_id: "sku-1", total: 20 },
        { product_id: "sku-2", total: 30 },
      ],
    );

    // Auto-discovered columns via DESCRIBE on connected catalogTable(conn, opts)
    const discoveredCat = await catalogTable(ch, {
      database: "retail_s3tables",
      namespace: "retail",
      table: "purchases",
      enableTableNamespaces: false,
    });
    const discoveredInfo = discoveredCat.info();
    assert.deepEqual(
      discoveredInfo.fields.map((c) => c.name),
      ["product_id", "sales_amount"],
    );
    const totalSales = await discoveredCat.agg((r) => ({ s: r.sales_amount!.sum() })).scalar();
    assert.equal(totalSales, 50);

    await ch.exec("DROP DATABASE IF EXISTS retail_s3tables");
  } finally {
    await ch.disconnect();
  }
});

test("L8, L10 [fixture]: openSource(), describeSource(), frame.schema(), and frame.estimate() forward source.settings and partition schemaCache (#615)", async () => {
  const { buildConnection } = await import("../src/connect.ts");
  const { defaultCapabilities } = await import("../src/probe.ts");
  const { versionOf } = await import("../src/catalog.ts");
  const { describeSource, openSource } = await import("../src/sources.ts");
  type CompiledQuery = import("../spec/contracts.ts").CompiledQuery;
  type Transport = import("../spec/contracts.ts").Transport;

  const encStr = (s: string): number[] => {
    const b = new TextEncoder().encode(s);
    const out: number[] = [];
    let n = b.length >>> 0;
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    out.push(n);
    return [...out, ...b];
  };
  const makeSchemaPayload = (cols: readonly (readonly [string, string])[]): Uint8Array =>
    new Uint8Array([
      2,
      ...encStr("name"), ...encStr("type"),
      ...encStr("String"), ...encStr("String"),
      ...cols.flatMap(([name, type]) => [...encStr(name), ...encStr(type)]),
    ]);
  const makeEstimatePayload = (): Uint8Array => {
    const z = new Array(8).fill(0);
    return new Uint8Array([
      5,
      ...encStr("database"), ...encStr("table"), ...encStr("parts"), ...encStr("rows"), ...encStr("marks"),
      ...encStr("String"), ...encStr("String"), ...encStr("UInt64"), ...encStr("UInt64"), ...encStr("UInt64"),
      ...encStr("default"), ...encStr("s3"), ...z, ...z, ...z,
    ]);
  };

  const calls: { readonly sql: string; readonly settings: readonly (readonly [string, string])[] }[] = [];
  const caps = defaultCapabilities({
    codec: "row_binary",
    settings: [Object.freeze({ name: "readonly", value: "0", changeable: false })],
  });
  const transport: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: caps }),
    execute: async (req) => {
      const q = req.query as CompiledQuery;
      calls.push({ sql: q.sql, settings: q.settings });
      const settingsMap = new Map(q.settings);
      let payload: Uint8Array;
      if (q.sql.startsWith("DESCRIBE (")) {
        if (settingsMap.get("use_hive_partitioning") === "1") {
          payload = makeSchemaPayload([["id", "UInt64"], ["dt", "String"], ["region", "String"]]);
        } else if (settingsMap.get("iceberg_snapshot_id") === "111") {
          payload = makeSchemaPayload([["id", "UInt64"], ["v1_col", "String"]]);
        } else if (settingsMap.get("iceberg_snapshot_id") === "222") {
          payload = makeSchemaPayload([["id", "UInt64"], ["v2_col", "Float64"]]);
        } else {
          payload = makeSchemaPayload([["id", "UInt64"]]);
        }
      } else if (q.sql.startsWith("EXPLAIN ESTIMATE ")) {
        payload = makeEstimatePayload();
      } else {
        payload = new Uint8Array([1, ...encStr("id"), ...encStr("UInt64")]);
      }
      return {
        codec: "row_binary",
        batches: (async function* () {
          yield payload;
        })(),
      };
    },
  };

  const snap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "26.12.0.0",
    pulledAt: "2026-12-24T00:00:00Z",
    catalogVersion: versionOf([]),
    tables: [],
    dictionaries: [],
  };
  const conn = buildConnection(snap, caps, transport);
  try {
    // 1. describeSource() & openSource() / s3(conn, ...) with hivePartitioning: true forward use_hive_partitioning = 1!
    const hiveDesc = s3Expr({
      url: "https://bucket.s3.us-east-1.amazonaws.com/events/dt=*/region=*/*.parquet",
      auth: { kind: "nosign" },
      hivePartitioning: true,
    });
    const describedCols = await describeSource(conn, hiveDesc);
    assert.deepEqual(describedCols.map((c) => c.name), ["id", "dt", "region"]);
    assert.ok(
      calls.at(-1)!.settings.some(([k, v]) => k === "use_hive_partitioning" && v === "1"),
      "describeSource() must forward source.settings (use_hive_partitioning=1)",
    );

    const openedS3 = await s3(conn, {
      url: "https://bucket.s3.us-east-1.amazonaws.com/events/dt=*/region=*/*.parquet",
      auth: { kind: "nosign" },
      hivePartitioning: true,
    });
    assert.deepEqual(openedS3.info().fields.map((f) => f.name), ["id", "dt", "region"]);

    // frame.schema({ cache: "refresh" }) and frame.estimate() on the opened frame forward use_hive_partitioning = 1!
    await openedS3.schema({ cache: "refresh" });
    assert.ok(
      calls.at(-1)!.sql.startsWith("DESCRIBE (") &&
        calls.at(-1)!.settings.some(([k, v]) => k === "use_hive_partitioning" && v === "1"),
      "frame.schema() must forward hoisted source.settings",
    );
    await openedS3.estimate();
    assert.ok(
      calls.at(-1)!.sql.startsWith("EXPLAIN ESTIMATE ") &&
        calls.at(-1)!.settings.some(([k, v]) => k === "use_hive_partitioning" && v === "1"),
      "frame.estimate() must forward hoisted source.settings",
    );

    // 2. icebergS3() with timeTravel: { snapshotId } forwards iceberg_snapshot_id & use_iceberg_partition_pruning,
    //    and distinct snapshots do NOT collide in schemaCache!
    const ice1 = await openSource(
      conn,
      icebergS3Expr({
        url: "https://lake.s3.us-east-1.amazonaws.com/warehouse/orders/",
        auth: { kind: "nosign" },
        timeTravel: { snapshotId: "111" },
      }),
    );
    assert.deepEqual(ice1.info().fields.map((f) => f.name), ["id", "v1_col"]);
    assert.ok(calls.at(-1)!.settings.some(([k, v]) => k === "iceberg_snapshot_id" && v === "111"));
    assert.ok(calls.at(-1)!.settings.some(([k, v]) => k === "use_iceberg_partition_pruning" && v === "1"));

    const ice2 = await icebergS3(conn, {
      url: "https://lake.s3.us-east-1.amazonaws.com/warehouse/orders/",
      auth: { kind: "nosign" },
      timeTravel: { snapshotId: "222" },
    });
    assert.deepEqual(ice2.info().fields.map((f) => f.name), ["id", "v2_col"]);
    assert.ok(calls.at(-1)!.settings.some(([k, v]) => k === "iceberg_snapshot_id" && v === "222"));

    await ice2.estimate();
    assert.ok(
      calls.at(-1)!.sql.startsWith("EXPLAIN ESTIMATE ") &&
        calls.at(-1)!.settings.some(([k, v]) => k === "iceberg_snapshot_id" && v === "222") &&
        calls.at(-1)!.settings.some(([k, v]) => k === "use_iceberg_partition_pruning" && v === "1"),
      "icebergS3 frame.estimate() must forward timeTravel and partitionPruning settings",
    );

    // 3. Per-call ExecOptions.settings on schema() and estimate() are forwarded and partition schemaCache.
    const plainS3 = await s3(conn, {
      url: "https://bucket.s3.us-east-1.amazonaws.com/plain/*.parquet",
      auth: { kind: "nosign" },
      columns: { id: t.UInt64 },
    });
    const noHiveSchema = await plainS3.schema();
    assert.deepEqual(noHiveSchema.map((c) => c.name), ["id"]);
    const withHiveSchema = await plainS3.schema({ settings: { use_hive_partitioning: 1 } });
    assert.deepEqual(withHiveSchema.map((c) => c.name), ["id", "dt", "region"]);
  } finally {
    await conn.disconnect();
  }
});

test("L8, L10 [fixture]: (#655 H-08, L-01) includeVirtualColumns projects L8-quoted virtual columns on file/url/s3/r2, refuses RDBMS sources, and every sources.* entry point rejects invalid arguments with structured E-TYPE", async () => {
  const sources = await import("../src/sources.ts");
  const isEType = (e: unknown): boolean => e instanceof ChdfError && e.code === "E-TYPE";

  // 1. Offline file(), url(), s3(), r2() with includeVirtualColumns: true project all 5 L8-quoted virtual columns
  const fVirt = sources.file("/data/trades.parquet", {
    columns: { id: t.UInt64 },
    includeVirtualColumns: true,
  });
  assert.match(
    fVirt.select("id", "_path", "_file", "_size", "_time", "_etag").sql().sql,
    /FROM \(SELECT \*, `_path`, `_file`, `_size`, `_time`, `_etag` FROM file\('\/data\/trades\.parquet', 'Parquet'\)\)/,
  );

  const uVirt = sources.url("https://example.com/events.csv.gz", {
    columns: { id: t.UInt64 },
    includeVirtualColumns: true,
  });
  assert.match(
    uVirt.select("id", "_file", "_etag").sql().sql,
    /FROM \(SELECT \*, `_path`, `_file`, `_size`, `_time`, `_etag` FROM url\('https:\/\/example\.com\/events\.csv\.gz', 'CSVWithNames', 'auto', 'gzip'\)\)/,
  );

  const r2Virt = sources.r2({
    accountId: "acct123",
    bucket: "lake",
    key: "events/*.parquet",
    auth: { kind: "nosign" },
    columns: { id: t.UInt64 },
    includeVirtualColumns: true,
  });
  assert.match(
    r2Virt.select("id", "_path").sql().sql,
    /FROM \(SELECT \*, `_path`, `_file`, `_size`, `_time`, `_etag` FROM s3\('https:\/\/acct123\.r2\.cloudflarestorage\.com\/lake\/events\/\*\.parquet', NOSIGN, 'Parquet'\)\)/,
  );

  // Without columns, includeVirtualColumns: true exposes the 5 virtual columns and projects them explicitly
  const s3VirtOnly = sources.s3("https://bucket.s3.amazonaws.com/raw/*.parquet", {
    auth: { kind: "nosign" },
    includeVirtualColumns: true,
  });
  assert.match(
    s3VirtOnly.select("_path", "_file").sql().sql,
    /FROM \(SELECT \*, `_path`, `_file`, `_size`, `_time`, `_etag` FROM s3\(/,
  );

  // RDBMS table functions (sqlite, postgres, mysql) refuse includeVirtualColumns: true with E-TYPE
  assert.throws(
    () => sources.frameFromSource(sources.sqliteExpr("/tmp/app.db", "users"), { includeVirtualColumns: true }),
    isEType,
  );
  assert.throws(
    () =>
      sources.frameFromSource(
        sources.postgresExpr({ namedCollection: "pg_ro", table: "users" }),
        { includeVirtualColumns: true },
      ),
    isEType,
  );
  assert.throws(
    () =>
      sources.frameFromSource(
        sources.mysqlExpr({ namedCollection: "my_ro", table: "users" }),
        { includeVirtualColumns: true },
      ),
    isEType,
  );

  // 2. L-01: every synchronous sources.* entry point throws structured E-TYPE (never raw TypeError) on invalid/missing args
  const badValues: readonly unknown[] = [undefined, null, 42, true, [], new Date()];
  for (const bad of badValues) {
    assert.throws(() => sources.s3(bad as never), isEType, `s3(${String(bad)})`);
    assert.throws(() => sources.s3Expr(bad as never), isEType, `s3Expr(${String(bad)})`);
    assert.throws(() => sources.r2(bad as never), isEType, `r2(${String(bad)})`);
    assert.throws(() => sources.r2Expr(bad as never), isEType, `r2Expr(${String(bad)})`);
    assert.throws(() => sources.file(bad as never), isEType, `file(${String(bad)})`);
    assert.throws(() => sources.fileExpr(bad as never), isEType, `fileExpr(${String(bad)})`);
    assert.throws(() => sources.url(bad as never), isEType, `url(${String(bad)})`);
    assert.throws(() => sources.urlExpr(bad as never), isEType, `urlExpr(${String(bad)})`);
    assert.throws(() => sources.sqlite(bad as never, "t"), isEType, `sqlite(${String(bad)}, "t")`);
    assert.throws(() => sources.sqlite("/a.db", bad as never), isEType, `sqlite("/a.db", ${String(bad)})`);
    assert.throws(() => sources.sqliteExpr(bad as never, "t"), isEType, `sqliteExpr(${String(bad)}, "t")`);
    assert.throws(() => sources.postgres(bad as never), isEType, `postgres(${String(bad)})`);
    assert.throws(() => sources.postgresExpr(bad as never), isEType, `postgresExpr(${String(bad)})`);
    assert.throws(() => sources.mysql(bad as never), isEType, `mysql(${String(bad)})`);
    assert.throws(() => sources.mysqlExpr(bad as never), isEType, `mysqlExpr(${String(bad)})`);
    assert.throws(() => sources.iceberg(bad as never), isEType, `iceberg(${String(bad)})`);
    assert.throws(() => sources.icebergExpr(bad as never), isEType, `icebergExpr(${String(bad)})`);
    assert.throws(() => sources.icebergS3(bad as never), isEType, `icebergS3(${String(bad)})`);
    assert.throws(() => sources.icebergS3Expr(bad as never), isEType, `icebergS3Expr(${String(bad)})`);
    assert.throws(() => sources.deltaLake(bad as never), isEType, `deltaLake(${String(bad)})`);
    assert.throws(() => sources.deltaLakeExpr(bad as never), isEType, `deltaLakeExpr(${String(bad)})`);
    assert.throws(() => sources.s3Tables(bad as never), isEType, `s3Tables(${String(bad)})`);
    assert.throws(() => sources.catalogTable(bad as never), isEType, `catalogTable(${String(bad)})`);
    assert.throws(() => sources.s3TablesCatalogDDL(bad as never), isEType, `s3TablesCatalogDDL(${String(bad)})`);
    assert.throws(() => sources.frameFromSource(bad as never), isEType, `frameFromSource(${String(bad)})`);
    assert.throws(() => sources.detectFileFormat(bad as never), isEType, `detectFileFormat(${String(bad)})`);
    assert.throws(() => sources.redactSourceSql(bad as never), isEType, `redactSourceSql(${String(bad)})`);
  }

  // Bad secondary options objects, auth, headers, extraHeaders, timeTravel, columns, booleans
  assert.throws(() => sources.s3("https://bucket.s3.amazonaws.com/a.parquet", null as never), isEType);
  assert.throws(() => sources.s3("https://bucket.s3.amazonaws.com/a.parquet", 123 as never), isEType);
  assert.throws(() => sources.s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", auth: null as never }), isEType);
  assert.throws(() => sources.s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", auth: { kind: "bogus" } as never }), isEType);
  assert.throws(() => sources.s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", extraHeaders: null as never }), isEType);
  assert.throws(() => sources.s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", includeVirtualColumns: "yes" as never }), isEType);
  assert.throws(() => sources.file("/tmp/a.parquet", null as never), isEType);
  assert.throws(() => sources.file("/tmp/a.parquet", { columns: null as never }), isEType);
  assert.throws(() => sources.file("/tmp/a.parquet", { columns: {} as never, includeVirtualColumns: true }), isEType);
  assert.throws(() => sources.url("https://example.com/a.csv", null as never), isEType);
  assert.throws(() => sources.url("https://example.com/a.csv", { headers: null as never }), isEType);
  assert.throws(() => sources.sqlite("/tmp/a.db", "users", null as never), isEType);
  assert.throws(() => sources.icebergS3({ url: "https://bucket.s3.amazonaws.com/ice", timeTravel: null as never }), isEType);
  assert.throws(() => sources.icebergS3({ url: "https://bucket.s3.amazonaws.com/ice", timeTravel: {} as never }), isEType);
  assert.throws(() => sources.redactSourceSql("SELECT 1", null as never), isEType);
  assert.throws(() => sources.frameFromSource(sources.fileExpr("/tmp/a.parquet"), null as never), isEType);

  // Connected async overloads reject with structured E-TYPE (never raw TypeError)
  const { connectLocal } = await import("../src/chdb.ts");
  const ch = await connectLocal();
  try {
    await assert.rejects(sources.s3(ch, undefined as never), isEType);
    await assert.rejects(sources.s3(ch, "https://bucket.s3.amazonaws.com/a.parquet", null as never), isEType);
    await assert.rejects(sources.r2(ch, undefined as never), isEType);
    await assert.rejects(sources.file(ch, undefined as never), isEType);
    await assert.rejects(sources.file(ch, "/tmp/a.parquet", null as never), isEType);
    await assert.rejects(sources.url(ch, undefined as never), isEType);
    await assert.rejects(sources.sqlite(ch, undefined as never, "t"), isEType);
    await assert.rejects(sources.postgres(ch, undefined as never), isEType);
    await assert.rejects(sources.mysql(ch, undefined as never), isEType);
    await assert.rejects(sources.iceberg(ch, undefined as never), isEType);
    await assert.rejects(sources.icebergS3(ch, undefined as never), isEType);
    await assert.rejects(sources.deltaLake(ch, undefined as never), isEType);
    await assert.rejects(sources.s3Tables(ch, undefined as never), isEType);
    await assert.rejects(sources.catalogTable(ch, undefined as never), isEType);
    await assert.rejects(sources.openSource(undefined as never, sources.fileExpr("/tmp/a.parquet")), isEType);
    await assert.rejects(sources.openSource(ch, undefined as never), isEType);
    await assert.rejects(sources.openSource(ch, sources.sqliteExpr("/tmp/a.db", "t"), { includeVirtualColumns: true }), isEType);
    await assert.rejects(sources.describeSource(undefined as never, sources.fileExpr("/tmp/a.parquet")), isEType);
    await assert.rejects(sources.describeSource(ch, undefined as never), isEType);
    await assert.rejects(sources.snapshotFromSource(undefined as never, sources.fileExpr("/tmp/a.parquet"), { table: "t" }), isEType);
    await assert.rejects(sources.snapshotFromSource(ch, undefined as never, { table: "t" }), isEType);
    await assert.rejects(sources.snapshotFromSource(ch, sources.fileExpr("/tmp/a.parquet"), undefined as never), isEType);
  } finally {
    await ch.disconnect();
  }
});

