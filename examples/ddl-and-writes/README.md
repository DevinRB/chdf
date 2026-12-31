# Schema-as-Code DDL, Typed Writes, Refreshable MVs & Backfills

End-to-end ClickHouse schema lifecycle using `@chdf/chdf/ddl`, typed writes on `Connection` / `LocalConnection`, and Refreshable Materialized View + backfill synthesis from `@chdf/chdf/seal`.

## What this example demonstrates

1. **Schema-as-code tables (`defineTable`):** Declare `analytics.orders` once to get both validated `CREATE TABLE` DDL (`.toDDL()`) and a typed, queryable `Frame` with `roles`, `codecs`, `partitionBy`, and `orderBy`.
2. **Safe migration planning (`planMigration`):** Diffs v1 → v2 schemas, emits safe L8-quoted `ALTER TABLE ... ADD COLUMN` statements, and blocks destructive `DROP COLUMN` changes by default unless `allowDestructive: true` is passed.
3. **Cloud-to-local schema seeding (`snapshotToDdl`, `seedCatalog`, `localConn.seedCatalog`):** Maps ClickHouse Cloud `SharedMergeTree` engines to local `MergeTree` twins and stands them up in embedded `chdb`.
4. **Typed writes (`conn.insert`, `frame.insertInto`, `conn.exec`):** Inserts validated rows into `analytics.orders`, runs a typed `INSERT INTO ... SELECT` into `analytics.daily_region_stats`, and reads results back with `.show()`.
5. **Refreshable MVs & atomic partition backfills (`synthesizeMv`, `synthesizeBackfill`):** Emits `REFRESH EVERY 5 MINUTE` DDL and staging-table `REPLACE PARTITION` backfill scripts deterministically offline.

## Run locally (Node 22.18+)

```bash
node index.ts
```

## Equivalent CLI commands

```bash
npx @chdf/chdf migrate --from prev-catalog.json --to next-catalog.json
npx @chdf/chdf seed --catalog catalog.json --local
```
