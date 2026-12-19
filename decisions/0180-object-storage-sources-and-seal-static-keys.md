# 0180. Object-storage & Iceberg source builders, source settings hoisting, and `SealOptions.allowUnsafeStaticKeys`

**Status:** Accepted  
**Date:** 2026-12-20  
**Related:** #556, decision 0120

## Context

`@chdf/chdf/sources` (decision 0120) provides typed source builders for external files and object storage. Extending it with first-class typed builders for Amazon S3 (`s3()`), Cloudflare R2 (`r2()`), Amazon S3 Tables (`s3Tables()`, `catalogTable()`, `s3TablesCatalogDDL()`), and Apache Iceberg on S3 (`icebergS3()`) introduces two cross-cutting safety and compilation requirements:

1. **Inline static credentials must never seal silently:** Dev-only `auth: { kind: "staticKeys", accessKeyId, secretAccessKey }` is useful for local prototyping, but passing `allowRaw: true` to `seal()` for a raw source expression should not accidentally embed static cloud credentials into a production `SealManifest`.
2. **Per-source ClickHouse query settings must hoist cleanly and affect `planHash`:** Hive partitioning (`use_hive_partitioning`), Iceberg partition pruning (`use_iceberg_partition_pruning`), and Iceberg time travel (`iceberg_snapshot_id`, `iceberg_timestamp_ms`) are ClickHouse query settings rather than SQL clauses. They must hoist into `Compiled.settings`, participate in `planHash`, yield to explicit user `ExecOptions.settings` overrides (in both query execution and `.explain()`), and fail with `E-IR` if two sources in the same plan hoist conflicting values for the same setting.

## Decision

1. Add `readonly allowUnsafeStaticKeys?: boolean` to `SealOptions` in `spec/contracts.ts`. `seal()` refuses any plan containing a `staticKeys` source node (including inside joins, unions, or subqueries) with `E-IR` even when `allowRaw: true`, unless `allowUnsafeStaticKeys: true` is explicitly passed.
2. Track per-source hoisted settings via an internal `WeakMap` in `src/sql.ts`, collect them deterministically into `Compiled.settings` (failing with `E-IR` on conflicting values across sources in one plan), and include non-empty hoisted settings in the `planHash` payload (preserving identical hashes for plans without hoisted settings).
3. Merge settings in both `buildSettings()` and `executeExplain()` in `src/connect.ts` with precedence: `compiled.settings` (lowest) < user `execOptions.settings` < safety/index guards (highest).
