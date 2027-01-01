# Connecting to S3, Cloudflare R2, S3 Tables, and Iceberg

Because `chdf` compiles directly to ClickHouse SQL, you can query external Parquet files and Apache Iceberg lakehouses in place—without ingesting them into `MergeTree` first—while keeping full column pruning, predicate pushdown, L8 literal escaping, and typed query composition via `@chdf/chdf/sources`.

> **Security note:** Never hardcode static AWS or R2 secrets in committed queries or client-side code. Prefer ClickHouse Named Collections (`CREATE NAMED COLLECTION`) or host IAM Roles (`extra_credentials(role_arn = '...')` / `hostChain`). `seal()` refuses frames built with `staticKeys` even when `allowRaw: true` unless `allowUnsafeStaticKeys: true` is explicitly passed for local development.

## Target Connection Matrix

Separating file-level object storage from catalog-managed Iceberg tables is essential—especially for Amazon S3 Tables, where Parquet is the underlying file format but access goes through the Iceberg REST endpoint rather than raw `s3()` object paths.

| Target | ClickHouse Primitive | Auth Best Practice | Key Gotcha |
| :-- | :-- | :-- | :-- |
| **Files in Amazon S3** (Parquet, CSV, JSON) | `s3()` table function or `ENGINE = S3` | `namedCollection`, `hostChain` (IAM instance profile), or `iamRole` (`extra_credentials(role_arn = ...)`) | Files named `*.parquet.snappy` or `*.parquet.zstd` need `compression = 'none'` so ClickHouse does not double-decompress already-framed Parquet files (`s3()` handles this automatically). |
| **Files in Cloudflare R2** | `s3()` / `ENGINE = S3` against `https://<account_id>.r2.cloudflarestorage.com/...` | R2 S3 API Access Key + Secret via `namedCollection` | R2 speaks the S3 API; `r2()` compiles to `s3()`. For managed Iceberg on R2, use R2 Data Catalog via `DataLakeCatalog` (`catalog_type = 'rest'`) + `catalogTable()`. |
| **Parquet on Amazon S3 Tables** | `DataLakeCatalog` with `catalog_type = 's3tables'` | Host AWS credential chain (`hostChain`, no inline keys) | S3 Tables stores Parquet under managed Iceberg; `namespace.table` is a single ClickHouse identifier and requires backticks (``db.`ns.table` ``) unless `enable_table_namespaces = 1` is enabled. |
| **Apache Iceberg on S3** | `icebergS3()` / `ENGINE = IcebergS3` (direct) or `DataLakeCatalog` (`glue` / `rest`) | `namedCollection`, `iamRole` (`extra_credentials`), or Glue/REST catalog auth | Direct `icebergS3()` reads S3 metadata without a catalog; time travel hoists `iceberg_snapshot_id` or `iceberg_timestamp_ms` into query `SETTINGS`. |

---

## 1. Parquet & Files in Amazon S3

ClickHouse reads S3 objects directly via the `s3()` table function (ad hoc) or a persistent `ENGINE = S3` table. Both support globs (`*`, `**`, `{a,b}`, `{1..10}`) and Hive-style partition columns.

### One-Time Credential Setup (Recommended)

```sql
CREATE NAMED COLLECTION s3_analytics AS
    access_key_id = '***',
    secret_access_key = '***';
```

Or omit credentials (`auth: { kind: "hostChain" }`) when running on EC2/EKS with an attached IAM role, or assume a role via `auth: { kind: "iamRole", roleArn: "arn:aws:iam::123456789012:role/ClickHouseS3Read" }`.

### Querying Hive-Partitioned Parquet in S3

```ts
import { t } from "@chdf/chdf";
import { s3 } from "@chdf/chdf/sources";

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

const summary = loans
  .filter((r) => r.date.ge("2026-01-01"), (r) => r.region.eq("US-NE"))
  .groupBy(["date", "region"])
  .agg((r) => ({
    total_notional: r.notional.sum(),
    source_files: r._file.nunique(),
  }));

const compiled = summary.sql();
// compiled.settings => [["use_hive_partitioning", "1"]]
```

### Common S3 Parquet Gotchas

- **Double-decompression error (`TOO_LARGE_COMPRESSED_BLOCK` / `ZSTD_DECODER_FAILED`):** If files end in `.parquet.snappy`, `.parquet.zstd`, `.parquet.gz`, or `.parquet.lz4`, ClickHouse must be told `compression = 'none'` because Parquet metadata already tracks per-column compression. `s3()` and `r2()` detect these suffixes automatically and emit `compression = 'none'`.
- **Public buckets:** Pass `auth: { kind: "nosign" }` (emits `NOSIGN`).
- **Virtual columns:** Pass `includeVirtualColumns: true` to expose typed `_path`, `_file`, `_size`, `_time`, and `_etag` columns on `r` for lineage or incremental filtering.

---

## 2. Files in Cloudflare R2

Cloudflare R2 implements the S3 API, so ClickHouse queries R2 Parquet files using the same `s3()` primitive pointed at your account's R2 endpoint (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com/<bucket>/<key>`). The `r2()` builder normalizes the endpoint (including optional `jurisdiction: "eu" | "fedramp"`) and compiles to the exact same `s3()` SQL expression.

### Named Collection Setup

```sql
CREATE NAMED COLLECTION r2_lake AS
    access_key_id = '<R2_ACCESS_KEY_ID>',
    secret_access_key = '<R2_SECRET_ACCESS_KEY>';
```

### Querying Parquet on Cloudflare R2

```ts
import { count, t } from "@chdf/chdf";
import { r2 } from "@chdf/chdf/sources";

const r2Events = r2({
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

const dailyEvents = r2Events
  .groupBy("event_date")
  .agg({ events: count() });
```

> **Note on R2 Data Catalog (managed Iceberg on R2):** Enable the catalog (`npx wrangler r2 bucket catalog enable <bucket>`) and mount its REST catalog URI + warehouse with `ENGINE = DataLakeCatalog(...)` using `catalog_type = 'rest'`, then query it with `catalogTable()` just like the Iceberg REST example in Section 4.

---

## 3. Parquet on Amazon S3 Tables

Amazon S3 Tables stores datasets as Parquet files managed in the Apache Iceberg format inside an S3 table bucket, with AWS handling compaction and snapshot maintenance automatically.

Instead of reading raw Parquet object keys with `s3()`, mount the table bucket once in ClickHouse via `DataLakeCatalog` with `catalog_type = 's3tables'`. ClickHouse resolves Iceberg metadata and applies Parquet column and row-group pruning automatically.

### Step 1: Mount the S3 Table Bucket in ClickHouse

You can generate the exact L8-quoted DDL with `s3TablesCatalogDDL()`:

```sql
-- Needed on older ClickHouse versions where the catalog engine / writes are gated
SET allow_database_iceberg = 1;
-- Optional: required if writing back into S3 Tables
SET allow_insert_into_iceberg = 1;

CREATE DATABASE `retail_s3tables`
ENGINE = DataLakeCatalog('https://s3tables.us-east-1.amazonaws.com/iceberg')
SETTINGS
    catalog_type = 's3tables',
    region = 'us-east-1',
    warehouse = 'arn:aws:s3tables:us-east-1:123456789012:bucket/retail-analytics';
```

### Step 2: Query Tables (Backticked `namespace.table` Identifier)

S3 Tables uses namespaces, and ClickHouse represents `namespace.table` as a **single table identifier** inside the catalog database—meaning it must be backtick-quoted as `` `retail_s3tables`.`retail.purchases` `` (unless `enable_table_namespaces = 1` is set). `s3Tables()` emits this two-part quoted identifier by default, and because it compiles to a standard `scan` node, it works directly with `seal()` without `allowRaw: true`.

```ts
import { t } from "@chdf/chdf";
import { s3Tables } from "@chdf/chdf/sources";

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

const dailySales = purchases
  .filter((r) => r.purchased_at.ge("2026-01-01T00:00:00Z"))
  .groupBy((r) => ({
    perf_date: r.purchased_at.dt.floor("1d"),
    product_id: r.product_id,
  }))
  .agg((r) => ({ gross_sales: r.sales_amount.sum() }));
```

If your server has `enable_table_namespaces = 1`, pass `enableTableNamespaces: true` to emit a three-part identifier (`` `retail_s3tables`.`retail`.`purchases` ``).

---

## 4. Apache Iceberg on Amazon S3

You can query Apache Iceberg tables on S3 in two ways: directly by S3 path (no catalog required) or through a catalog (AWS Glue or Iceberg REST).

### Option A: Direct Iceberg on S3 (`icebergS3()`)

Ideal for ad hoc queries or self-managed Iceberg tables on S3 where you know the table root prefix. `icebergS3()` enables `use_iceberg_partition_pruning = 1` by default and enforces compile-time mutual exclusion between `snapshotId` and `timestampMs` time travel:

```ts
import { t } from "@chdf/chdf";
import { icebergS3 } from "@chdf/chdf/sources";

const positions = icebergS3({
  url: "https://my-lakehouse.s3.us-east-1.amazonaws.com/warehouse/positions/",
  auth: {
    kind: "iamRole",
    roleArn: "arn:aws:iam::123456789012:role/ClickHouseIcebergRead",
  },
  timeTravel: { timestampMs: 1764633600000 }, // or { snapshotId: 4938271650123456789n }
  columns: {
    as_of_date: t.Date,
    account_id: t.String,
    balance: t.Decimal(18, 2),
  },
});

const asOfDec1 = positions
  .filter((r) => r.as_of_date.eq("2026-12-01"))
  .groupBy("account_id")
  .agg((r) => ({ total_balance: r.balance.sum() }));

const compiled = asOfDec1.sql();
// compiled.settings => [["iceberg_timestamp_ms", "1764633600000"], ["use_iceberg_partition_pruning", "1"]]
```

When executing against a live connection via `.collect({ settings: { use_iceberg_partition_pruning: 0 } })`, explicit per-call `settings` override source-hoisted defaults non-destructively.

### Option B: Catalog-Backed Iceberg (AWS Glue, Polaris, Lakekeeper, Nessie, R2 Data Catalog)

Mount the catalog once in ClickHouse, then reference any table with `catalogTable()`:

```sql
-- AWS Glue Data Catalog (enabled by default in ClickHouse 26.12+; earlier: SET allow_database_glue_catalog = 1)
CREATE DATABASE glue_lake
ENGINE = DataLakeCatalog
SETTINGS
    catalog_type = 'glue',
    region = 'us-east-1';

-- Generic Iceberg REST Catalog (Polaris, Lakekeeper, Nessie, R2 Data Catalog)
CREATE DATABASE rest_lake
ENGINE = DataLakeCatalog('https://<catalog-endpoint>/v1', '<user>', '<password>')
SETTINGS
    catalog_type = 'rest',
    warehouse = '<warehouse-name>';
```

```ts
import { count, t } from "@chdf/chdf";
import { catalogTable } from "@chdf/chdf/sources";

const events = catalogTable({
  database: "glue_lake",
  namespace: "analytics",
  table: "events",
  columns: { event_id: t.UInt64, event_date: t.Date },
});

const total = events.agg({ n: count() });
```

## 5. Pure-JS Edge & Browser Iceberg Engine (`@chdf/chdf/lake`)

For zero-server analytics in Cloudflare Workers, Deno Deploy, browsers, and Node.js, `@chdf/chdf/lake` reads Apache Iceberg v1–v3 tables directly over HTTP Range requests with manifest, partition, min/max bounds, column projection, and Parquet row-group pruning — using zero runtime dependencies, zero `node:*` imports, and zero Wasm codecs:

```ts
import { openIcebergTable, adaptiveExecute } from "@chdf/chdf/lake";

// Edge-first Iceberg read with lossless 64-bit time travel:
const table = await openIcebergTable("https://lake.example.com/warehouse/events/metadata/v3.metadata.json", {
  timeTravel: { snapshotId: 4938271650123456789n },
  auth: { kind: "bearer", token: env.ICEBERG_TOKEN }, // or sigv4 / oauth2 / vended REST creds
  maxFiles: 16,
  maxBytes: 64 * 1024 * 1024,
  maxRows: 500_000,
});

// Adaptive execution: runs locally on edge within budget, or escalates transparently to ClickHouse icebergS3()/s3Tables()
const res = await adaptiveExecute(
  {
    metadataUrl: "https://lake.example.com/warehouse/events/metadata/v3.metadata.json",
    s3Url: "s3://my-lake/warehouse/events/",
  },
  (f) => f.filter((r) => r.event_date.eq("2026-12-01")).limit(100),
  { connection: ch, onEscalate: "clickhouse" },
);
```

- Supports REST catalogs with vended S3 credentials, WebCrypto AWS SigV4 / Bearer / OAuth2 authentication, lossless `bigint` snapshot IDs, and automatic `HEAD` fallback when object stores return `403`/`405`/`501`.
- Default edge budgets (`maxFiles: 16`, `maxBytes: 64 MiB`, `maxRows: 500k`) raise `E-BUDGET` unless `adaptiveExecute()` escalates cleanly to ClickHouse with hoisted Iceberg settings.
- Deflate-compressed Avro manifests (raw RFC 1951 or GZIP-wrapped RFC 1952) and synchronous GZIP Parquet pages decode purely in JS (`src/compress.ts`, zero Wasm, zero `node:*`, with `maxOutputBytes` zip-bomb bounds checks). Unsupported codecs such as `BROTLI` Parquet pages or `snappy` Avro manifests throw `E-CAPABILITY` and escalate cleanly via `adaptiveExecute()`.

## 6. Pure-JS Parquet I/O (`@chdf/chdf/parquet`) & REST Catalog Pull

Read, inspect, and write Apache Parquet files purely in JavaScript with zero server or `chdb` requirement:

```ts
import { parquetToLocal, readParquet, readParquetMetadata, writeParquet } from "@chdf/chdf/parquet";

const bytes = writeParquet(myTable, { codec: "SNAPPY" });
const meta = await readParquetMetadata(bytes);
const local = await parquetToLocal(bytes);
const roundTripped = await readParquet(bytes);
```

To pull catalog schemas directly from an Iceberg REST catalog into `catalog.json` / `catalog.ts`:

```bash
npx @chdf/chdf pull --iceberg-rest https://catalog.example.com/v1 --warehouse analytics --out catalog.json
```

## 7. Federated Scan Advisories

`advise()` and `chdf check` emit dedicated advisories for object-storage and Iceberg queries:

| Advisory | Trigger | Fix |
| :-- | :-- | :-- |
| `A-FEDERATED-JOIN` | Join combines heterogeneous remote/external sources (or remote + local ClickHouse) without semi-join or pre-aggregation | Pre-aggregate or filter the remote side, or use `semiJoin`/`antiJoin` before joining across heterogeneous external or local sources |
| `A-REMOTE-PUSHDOWN` | Filter over a federated `postgresql`, `mysql`, or `sqlite` source uses an expression ClickHouse cannot push down | Replace ClickHouse-specific functions or expressions with simple column comparisons (`eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `isIn`, `isNull`) |
| `A-HIVE-PRUNING-MISSED` | Hive-partitioned S3/R2/URL or Iceberg/Delta Lake source scanned without partition pruning enabled or without a pruning filter | Enable `hivePartitioning: true` (`use_hive_partitioning = 1`) or `partitionPruning: true` (`use_iceberg_partition_pruning = 1`) and add a filter predicate on the partition column |

## Runnable Examples

See the offline CI-typechecked examples in [`examples/object-storage/`](../examples/object-storage) and [`examples/edge-lakehouse-parquet/`](../examples/edge-lakehouse-parquet), or try presets interactively in the [Playground](https://devinrb.github.io/chdf/play/).
