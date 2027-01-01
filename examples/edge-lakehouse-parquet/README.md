# Pure-JS Edge Lakehouse, Parquet, Dual Execution & Contracts

Offline runnable example combining:
- [`@chdf/chdf/parquet`](../../docs/object-storage-and-iceberg.md): pure-JS `writeParquet()`, `readParquetMetadata()`, and `parquetToLocal()`.
- [`@chdf/chdf/lake`](../../docs/object-storage-and-iceberg.md): pure-JS `openIcebergTable()` and `adaptiveExecute()` (local edge execution + ClickHouse escalation preview) with zero runtime dependencies and zero Wasm.
- Core dual execution: `externalTable()` and `Frame.joinLocal()` SQL compilation.
- [`@chdf/chdf/ossie`](https://devinrb.github.io/chdf/api/ossie) & [`@chdf/chdf/contracts`](https://devinrb.github.io/chdf/api/contracts): `toOssie()`/`fromOssie()` and ODCS v3.2 `toOdcs()`/`fromOdcs()` + single-`SELECT` `compileDataChecks()`.

## Run locally

```bash
node examples/edge-lakehouse-parquet/index.ts
```
