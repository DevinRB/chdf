// Optional `chdf/arrow` entry point tests (spec §3.2, §9.3, §9.4 rule 6; L4, L5; decisions 0011, 0029, 0078).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { Session } from "chdb";
import type {
  AnyTable,
  CatalogSnapshot,
  Codec,
  ResultColumn,
  ResultMeta,
  Table,
  Transport,
} from "../spec/contracts.ts";
import {
  checkArrowFraming,
  createArrowBatchDecoder,
  decodeArrowStream,
  decompressZstd,
  walkArrowStream,
} from "../src/arrow.ts";
import { versionOf } from "../src/catalog.ts";
import { getArrowCodec } from "../src/codec.ts";
import { buildConnection } from "../src/connect.ts";
import {
  ChdfError,
  connect,
  sql,
  t,
  tableRef,
  toLocal,
  wireParams,
} from "../src/index.ts";
import { fromArrow, fromRows } from "../src/io.ts";
import { buildCapabilities } from "../src/probe.ts";
import { DecimalValueImpl, TableImpl } from "../src/result.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import { bundleEntry, wkGeoJsonStubPlugin } from "../tools/budgets.ts";
import { asked, built, fixtures } from "../fixtures/index.ts";
import { ddl } from "../fixtures/shape.ts";
import { toEngine } from "./fixtures.ts";
import { cellSql, joinSample, sample, tableData, underNull } from "./differential.ts";
import { DATABASE, REFERENCE_NOW, bindingsOf, frameOf } from "./generate.ts";
import { parseType } from "./reference.ts";

const META: ResultMeta = {
  queryId: "test-arrow",
  planHash: "test-plan",
  complete: true,
  order: "arbitrary",
  approximate: [],
  cache: "none",
  advice: [],
  ledger: { laws: [], entries: [] },
};

/** Exact L4 cell equality: floats compared with Object.is (NaN === NaN, -0 !== 0). */
function cellsEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => cellsEqual(x, b[i]));
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !cellsEqual(v, b.get(k))) return false;
    }
    return true;
  }
  if ("unscaled" in a && "unscaled" in b) {
    const da = a as { unscaled: bigint; scale: number };
    const db = b as { unscaled: bigint; scale: number };
    return da.unscaled === db.unscaled && da.scale === db.scale;
  }
  if ("ticks" in a && "ticks" in b) {
    const ia = a as { ticks: bigint; precision: number; tz?: string };
    const ib = b as { ticks: bigint; precision: number; tz?: string };
    return ia.ticks === ib.ticks && ia.precision === ib.precision && ia.tz === ib.tz;
  }
  if ("days" in a && "days" in b) {
    return (a as { days: number }).days === (b as { days: number }).days;
  }
  return false;
}

function cellKey(v: unknown): string {
  if (v === null) return "N";
  if (typeof v === "number") return Number.isNaN(v) ? "F:NaN" : Object.is(v, -0) ? "F:-0" : `F:${v}`;
  if (typeof v === "bigint") return `B:${v}`;
  if (typeof v === "boolean") return v ? "T" : "F";
  if (typeof v === "string") return `S:${JSON.stringify(v)}`;
  if (Array.isArray(v)) return `[${v.map(cellKey).join(",")}]`;
  if (v instanceof Map) return `{${[...v.entries()].map(([k, val]) => `${cellKey(k)}=>${cellKey(val)}`).sort().join(",")}}`;
  if (typeof v === "object") {
    if ("unscaled" in v) {
      const d = v as { unscaled: bigint; scale: number };
      return `D:${d.unscaled}/${d.scale}`;
    }
    if ("ticks" in v) {
      const inst = v as { ticks: bigint; precision: number; tz?: string };
      return `I:${inst.ticks}/${inst.precision}/${inst.tz ?? ""}`;
    }
    if ("days" in v) return `DT:${(v as { days: number }).days}`;
  }
  return String(v);
}

/** Assert L4 equality of two Tables (columns name/order/typeText, numRows, every cell via get). */
function assertTablesEqual(label: string, expected: AnyTable, actual: AnyTable, ordered = true): void {
  assert.equal(actual.numRows, expected.numRows, `${label}: numRows`);
  assert.equal(actual.columns.length, expected.columns.length, `${label}: column count`);
  for (let c = 0; c < expected.columns.length; c++) {
    assert.equal(actual.columns[c]!.name, expected.columns[c]!.name, `${label}: col ${c} name`);
    assert.equal(actual.columns[c]!.typeText, expected.columns[c]!.typeText, `${label}: col ${expected.columns[c]!.name} typeText`);
  }
  if (ordered) {
    for (let c = 0; c < expected.columns.length; c++) {
      const name = expected.columns[c]!.name;
      const colA = expected.col(name);
      const colB = actual.col(name);
      for (let r = 0; r < expected.numRows; r++) {
        const va = colA.get(r);
        const vb = colB.get(r);
        if (!cellsEqual(va, vb)) {
          assert.fail(`${label}: col ${name} row ${r}: expected ${cellKey(va)}, got ${cellKey(vb)}`);
        }
      }
    }
    return;
  }
  // Unordered multiset comparison.
  const rowsOf = (tbl: AnyTable): string[] => {
    const out: string[] = [];
    for (let r = 0; r < tbl.numRows; r++) {
      out.push(tbl.columns.map((c) => cellKey(tbl.col(c.name).get(r))).join("\x1f"));
    }
    return out.sort();
  };
  assert.deepEqual(rowsOf(actual), rowsOf(expected), `${label}: multiset rows differ`);
}

// ---- Binary query runner (embedded chdb, or HTTP when CHDF_ENGINE_URL is set)

const LIVE_URL = process.env["CHDF_ENGINE_URL"];
const tick = (name: string): string => "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";

class BinaryRunner {
  readonly #session?: Session;
  readonly #url?: string;

  constructor(url?: string) {
    if (url) this.#url = url;
    else this.#session = new Session();
  }

  async exec(sql: string): Promise<void> {
    if (this.#url) {
      const res = await fetch(this.#url, { method: "POST", body: sql });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      return;
    }
    this.#session!.query(sql, "Null");
  }

  async queryBytes(
    sql: string,
    format: "RowBinaryWithNamesAndTypes" | "ArrowStream",
    params: Record<string, unknown> = {},
    settings: Record<string, string> = {},
  ): Promise<Uint8Array> {
    if (this.#url) {
      const u = new URL(this.#url);
      for (const [k, v] of Object.entries(settings)) u.searchParams.set(k, v);
      for (const [k, v] of Object.entries(params)) {
        const txt = Array.isArray(v)
          ? `[${v.map((x) => (x === null ? "NULL" : `'${String(x).replace(/[\\\t\n\r\0\b\f']/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f", "'": "\\'" })[c]!)}'`)).join(",")}]`
          : v === null
            ? "\\N"
            : String(v).replace(/[\\\t\n\r\0\b\f]/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f" })[c]!);
        u.searchParams.set(`param_${k}`, txt);
      }
      const res = await fetch(u.toString(), { method: "POST", body: `${sql} FORMAT ${format}` });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      return new Uint8Array(await res.arrayBuffer());
    }
    const entries = Object.entries(settings);
    const tail = entries.length
      ? ` SETTINGS ${entries.map(([k, v]) => `${k} = ${/^-?\d+$/.test(v) ? v : `'${v}'`}`).join(", ")}`
      : "";
    const full = `${sql}${tail}`;
    const res = Object.keys(params).length
      ? await this.#session!.queryBindAsync(full, params, { format })
      : await this.#session!.queryAsync(full, { format });
    return res.bytes();
  }
}

const ALL_43_TYPES: readonly (readonly [string, string])[] = [
  ["u8", "toUInt8(number % 256)"],
  ["i8", "toInt8((number % 255) - 128)"],
  ["u16", "toUInt16(number * 13)"],
  ["i16", "toInt16(number * 13 - 1000)"],
  ["u32", "toUInt32(cityHash64(number, 1))"],
  ["i32", "toInt32(cityHash64(number, 2))"],
  ["u64", "if(number = 0, toUInt64(18446744073709551615), cityHash64(number, 3))"],
  ["i64", "if(number = 0, toInt64(-9223372036854775808), reinterpretAsInt64(cityHash64(number, 4)))"],
  ["i128", "toInt128(reinterpretAsInt64(cityHash64(number, 5))) * toInt128(cityHash64(number, 6))"],
  ["u128", "toUInt128(cityHash64(number, 7)) * toUInt128(cityHash64(number, 8))"],
  ["i256", "toInt256(reinterpretAsInt64(cityHash64(number, 9))) * toInt256(cityHash64(number, 10)) * toInt256(cityHash64(number, 11))"],
  ["u256", "toUInt256(cityHash64(number, 12)) * toUInt256(cityHash64(number, 13)) * toUInt256(cityHash64(number, 14))"],
  ["f32", "multiIf(number = 0, toFloat32(nan), number = 1, toFloat32(inf), number = 2, toFloat32(-inf), toFloat32(number) / 3)"],
  ["f64", "multiIf(number = 0, toFloat64(nan), number = 1, toFloat64(inf), number = 2, toFloat64(-inf), number = 3, toFloat64(-0.), toFloat64(number) / 3)"],
  ["d9", "reinterpret(toInt32(cityHash64(number, 15) % 1999999999) - 999999999, 'Decimal(9, 2)')"],
  ["d18", "reinterpret(toInt64(cityHash64(number, 16) % 1999999999999999999) - 999999999999999999, 'Decimal(18, 6)')"],
  ["d38", "reinterpret(toInt128(reinterpretAsInt64(cityHash64(number, 17))) * toInt128(cityHash64(number, 18) % 1000000000000000000), 'Decimal(38, 10)')"],
  ["d76", "reinterpret(toInt256(reinterpretAsInt64(cityHash64(number, 19))) * toInt256(cityHash64(number, 20)) * toInt256(cityHash64(number, 21)), 'Decimal(76, 20)')"],
  ["s", "multiIf(number = 0, '', number = 1, 'tab\\there\\nline', number = 2, 'nul\\0in', number = 3, '😀 δ', concat('s-', toString(number)))"],
  ["fs", "toFixedString(substring(toString(cityHash64(number, 22)), 1, number % 6), 5)"],
  ["uuid", "reinterpretAsUUID(concat(reinterpretAsString(cityHash64(number, 23)), reinterpretAsString(cityHash64(number, 24))))"],
  ["ip4", "toIPv4(toUInt32(cityHash64(number, 25)))"],
  ["ip6", "toIPv6(concat('2001:db8::', lower(hex(toUInt16(cityHash64(number, 26))))))"],
  ["date", "toDate(number % 60000)"],
  ["date32", "toDate32(toInt32(number * 100) - 25000)"],
  ["dt", "toDateTime(toUInt32(cityHash64(number, 27) % 4000000000), 'UTC')"],
  ["dt64ms", "fromUnixTimestamp64Milli(toInt64(cityHash64(number, 28) % 4000000000000) - 1000000000000, 'UTC')"],
  ["dt64ns", "fromUnixTimestamp64Nano(toInt64(cityHash64(number, 29) % 4000000000000000000), 'Europe/Berlin')"],
  ["dt64p2", "toDateTime64('2024-06-15 12:34:56.12', 2, 'UTC')"],
  ["e8", "CAST([-2, 0, 100][number % 3 + 1], 'Enum8(''a'' = -2, ''it\\\\''s, b'' = 0, ''c)'' = 100)')"],
  ["e16", "CAST([-1000, 1000][number % 2 + 1], 'Enum16(''x'' = -1000, ''y'' = 1000)')"],
  ["b", "CAST(number % 2, 'Bool')"],
  ["n_i32", "if(number % 3 = 0, NULL, toInt32(number))"],
  ["n_s", "if(number % 3 = 0, NULL, toString(number))"],
  ["n_d38", "if(number % 3 = 0, NULL, reinterpret(toInt128(cityHash64(number, 30)), 'Decimal(38, 10)'))"],
  ["lc", "toLowCardinality(concat('lc-', toString(number % 9)))"],
  ["lc_n", "toLowCardinality(if(number % 4 = 0, NULL, concat('lc-', toString(number % 9))))"],
  ["a_i32", "arrayMap(i -> toInt32(cityHash64(number, i)), range(number % 5))"],
  ["a_n_i64", "arrayMap(i -> if(i % 2 = 1, NULL, reinterpretAsInt64(cityHash64(number, i))), range(number % 5))"],
  ["a_a_i16", "arrayMap(i -> arrayMap(j -> toInt16(cityHash64(number, i, j)), range(i)), range(number % 4))"],
  ["t_named", "CAST((toInt32(number), toString(number), if(number % 2 = 0, NULL, toUInt8(number))), 'Tuple(a Int32, b String, c Nullable(UInt8))')"],
  ["t_anon", "(toInt32(number), toString(number))"],
  ["m", "CAST(arrayMap(i -> (toString(i), cityHash64(number, i)), range(number % 4)), 'Map(String, UInt64)')"],
];

const runner = new BinaryRunner(LIVE_URL);

// ---- L4 [property]: Codec transparency --------------------------------------

test("L4 [property]: codec transparency (§9.3): row_binary, arrow_uncompressed, arrow_lz4_worker, and Table.toArrow() produce equal Tables on generated plans, every computable fixture, and the 43-type matrix", async () => {
  // 1. 43-type matrix: multi-batch (55 rows, block size 13), LZ4 frame, dict=0, and 0 rows.
  for (const rowCount of [55, 0]) {
    const sql = `SELECT ${ALL_43_TYPES.map(([n, e]) => `${e} AS ${n}`).join(", ")} FROM numbers(${rowCount})`;
    const rbBytes = await runner.queryBytes(sql, "RowBinaryWithNamesAndTypes");
    const rbTable = decodeRowBinary(rbBytes, META);
    assert.equal(rbTable.numRows, rowCount);

    for (const [label, settings] of [
      ["arrow_uncompressed", { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1", max_block_size: "13" }],
      ["arrow_lz4_worker", { output_format_arrow_compression_method: "lz4_frame", output_format_arrow_low_cardinality_as_dictionary: "1", max_block_size: "13" }],
      ["arrow_no_dict", { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "0" }],
    ] as const) {
      const arBytes = await runner.queryBytes(sql, "ArrowStream", {}, settings);
      assert.equal(checkArrowFraming(arBytes), null, `${label} (${rowCount} rows) framing`);
      const arTable = decodeArrowStream(arBytes, META, rbTable.columns);
      assertTablesEqual(`43-types/${rowCount}/${label}`, rbTable, arTable, true);

      // Table.toArrow() round-trip without passing expected columns.
      const rtFromArrow = decodeArrowStream(arTable.toArrow(), META);
      assertTablesEqual(`43-types/${rowCount}/${label}/toArrow`, rbTable, rtFromArrow, true);
    }
    const rtFromRb = decodeArrowStream(rbTable.toArrow(), META);
    assertTablesEqual(`43-types/${rowCount}/rb->toArrow`, rbTable, rtFromRb, true);
  }

  // 2. Every computable fixture in fixtures/.
  let fixtureCases = 0;
  for (const fixture of fixtures) {
    const dbName = fixture.inputs.database;
    if (LIVE_URL) await runner.exec(`DROP DATABASE IF EXISTS ${tick(dbName)} SYNC`);
    await runner.exec(`CREATE DATABASE IF NOT EXISTS ${tick(dbName)}`);
    for (const stmt of ddl(fixture.inputs)) await runner.exec(stmt);
    for (const [tblName, declared] of Object.entries(fixture.inputs.tables)) {
      if (!declared.rows.length) continue;
      const jsonLines = declared.rows
        .map((row) =>
          JSON.stringify(
            Object.fromEntries(
              Object.entries(declared.columns).map(([col, spec]) => [col, toEngine(row[col] ?? null, spec.text)]),
            ),
          ),
        )
        .join("\n");
      await runner.exec(`INSERT INTO ${tick(dbName)}.${tick(tblName)} FORMAT JSONEachRow\n${jsonLines}`);
    }

    for (const one of fixture.cases.filter(asked)) {
      if (one.params.as !== undefined) continue;
      const made = built(one.params);
      if ("refused" in made) continue;
      const compiled = made.frame.sql();
      const params = wireParams(compiled as never);
      const rbBytes = await runner.queryBytes(compiled.sql, "RowBinaryWithNamesAndTypes", params);
      const rbTable = decodeRowBinary(rbBytes, META);
      const arBytes = await runner.queryBytes(compiled.sql, "ArrowStream", params, {
        output_format_arrow_compression_method: "none",
        output_format_arrow_low_cardinality_as_dictionary: "1",
      });
      const arLz4Bytes = await runner.queryBytes(compiled.sql, "ArrowStream", params, {
        output_format_arrow_compression_method: "lz4_frame",
        output_format_arrow_low_cardinality_as_dictionary: "1",
      });
      const arTable = decodeArrowStream(arBytes, META, rbTable.columns);
      const arLz4Table = decodeArrowStream(arLz4Bytes, META, rbTable.columns);
      const ordered = compiled.sql.includes("ORDER BY");
      assertTablesEqual(`fixture/${fixture.name}/${one.name}/arrow`, rbTable, arTable, ordered);
      assertTablesEqual(`fixture/${fixture.name}/${one.name}/lz4`, rbTable, arLz4Table, ordered);
      assertTablesEqual(`fixture/${fixture.name}/${one.name}/toArrow`, rbTable, decodeArrowStream(arTable.toArrow(), META), ordered);
      fixtureCases++;
    }
  }
  assert.ok(fixtureCases >= 25, `checked ${fixtureCases} fixture cases across codecs`);

  // 3. Generated plans (single-table + joins) across 40 seeds.
  if (LIVE_URL) await runner.exec(`DROP DATABASE IF EXISTS ${tick(DATABASE)} SYNC`);
  await runner.exec(`CREATE DATABASE IF NOT EXISTS ${tick(DATABASE)}`);
  const loadGenTable = async (c: { readonly table: string; readonly columns: readonly (readonly [string, string])[]; readonly rows: readonly (readonly unknown[])[] }) => {
    const fullName = `${tick(DATABASE)}.${tick(c.table)}`;
    await runner.exec(`DROP TABLE IF EXISTS ${fullName}`);
    await runner.exec(`CREATE TABLE ${fullName} (${c.columns.map(([n, ty]) => `${tick(n)} ${ty}`).join(", ")}) ENGINE = Memory`);
    if (!c.rows.length) return;
    const types = c.columns.map(([, ty]) => parseType(ty));
    const data = tableData(c as never);
    const selects = data.rows.map((row) =>
      `SELECT ${row.map((cell, i) => {
        const fullTy = c.columns[i]![1];
        const under = underNull(types[i]!);
        const expr = cell === null && under !== null
          ? `if(toUInt8(1) = 1, CAST(NULL AS ${fullTy}), ${cellSql(under, types[i]!)})`
          : cell === null
            ? `CAST(NULL AS ${fullTy})`
            : types[i]!.nullable
              ? `toNullable(${cellSql(cell, types[i]!)})`
              : cellSql(cell, types[i]!);
        return `${expr} AS _c${i}`;
      }).join(", ")}`,
    );
    await runner.exec(`INSERT INTO ${fullName} ${selects.join(" UNION ALL ")}`);
  };

  let generatedChecked = 0;
  for (let seed = 1; seed <= 40; seed++) {
    for (const c of [sample(seed), joinSample(seed)]) {
      if (!c) continue;
      await loadGenTable(c);
      if ("right" in c && c.right) await loadGenTable(c.right as never);
      const frame = frameOf(c);
      const bound = bindingsOf(c);
      const boundFrame = bound.size ? frame.bind(Object.fromEntries(bound) as never) : frame;
      let compiled;
      try {
        compiled = boundFrame.sql({ now: REFERENCE_NOW });
      } catch {
        continue;
      }
      if (compiled.unbound.some((p) => p.required)) continue;
      const params = wireParams(compiled as never);
      let rbBytes: Uint8Array;
      let arBytes: Uint8Array;
      try {
        rbBytes = await runner.queryBytes(compiled.wireSql, "RowBinaryWithNamesAndTypes", params);
        arBytes = await runner.queryBytes(compiled.wireSql, "ArrowStream", params, {
          output_format_arrow_compression_method: "none",
          output_format_arrow_low_cardinality_as_dictionary: "1",
        });
      } catch {
        // Expected runtime overflow/div-by-zero in generated stress plan; both codecs reject the query.
        continue;
      }
      const rbTable = decodeRowBinary(rbBytes, META);
      const arTable = decodeArrowStream(arBytes, META, rbTable.columns);
      const isOrdered = compiled.sql.includes("ORDER BY");
      assertTablesEqual(`gen/seed=${seed}/arrow`, rbTable, arTable, isOrdered);
      assertTablesEqual(`gen/seed=${seed}/toArrow`, rbTable, decodeArrowStream(arTable.toArrow(), META), isOrdered);
      generatedChecked++;
    }
  }
  assert.ok(generatedChecked >= 50, `checked ${generatedChecked} generated plans across codecs`);
});

// ---- §9.4 rule 6: ArrowStream framing walk & truncation detection -----------

test("arrow §9.4 rule 6: framing walk detects missing EOS, partial messages, trailing junk, bare EOS, and spoofed 0xFFFFFFFF00000000", async () => {
  const full = await runner.queryBytes(
    "SELECT number AS n, toUInt64(4294967295) AS spoof, toString(number) AS s FROM numbers(40)",
    "ArrowStream",
    {},
    { output_format_arrow_compression_method: "none", max_block_size: "12" },
  );

  const walk = walkArrowStream(full);
  assert.equal(walk.end, "eos");
  assert.ok(walk.messages.length >= 4, `expected schema + >=3 batches, got ${walk.messages.length}`);
  assert.equal(walk.messages[0]!.kind, "schema");
  assert.equal(checkArrowFraming(full), null);

  // Cut right before EOS marker (exact message boundary) -> "boundary", E-STREAM-TRUNCATED.
  const withoutEos = full.subarray(0, full.length - 8);
  assert.equal(walkArrowStream(withoutEos).end, "boundary");
  assert.throws(() => decodeArrowStream(withoutEos, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // Cut right after every message boundary -> "boundary", E-STREAM-TRUNCATED.
  for (const msg of walk.messages) {
    const cut = full.subarray(0, msg.next);
    assert.equal(walkArrowStream(cut).end, "boundary");
    assert.throws(() => decodeArrowStream(cut, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  }

  // Cut inside message headers, metadata, bodies, and EOS marker -> "partial", E-STREAM-TRUNCATED.
  for (const cutAt of [1, 4, 7, 12, walk.messages[0]!.next + 4, walk.messages[1]!.next - 10, full.length - 4, full.length - 1]) {
    const cut = full.subarray(0, cutAt);
    const w = walkArrowStream(cut);
    assert.equal(w.end, "partial", `cut at ${cutAt}`);
    assert.throws(() => decodeArrowStream(cut, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  }

  // Trailing junk after EOS -> "invalid", E-STREAM-TRUNCATED.
  const trailing = new Uint8Array(full.length + 1);
  trailing.set(full);
  trailing[full.length] = 0x20;
  assert.equal(walkArrowStream(trailing).end, "invalid");
  assert.throws(() => decodeArrowStream(trailing, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // Empty payload and bare 8-byte EOS marker with no schema -> E-STREAM-TRUNCATED.
  assert.throws(() => decodeArrowStream(new Uint8Array(0), META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
  const bareEos = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
  assert.match(checkArrowFraming(bareEos) ?? "", /schema/);
  assert.throws(() => decodeArrowStream(bareEos, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // Decision 0011 spoof: locate 0xFFFFFFFF 0x00000000 inside the UInt64(4294967295) column body and cut right after it.
  let spoofEnd = -1;
  for (let i = walk.messages[0]!.next; i < full.length - 16; i++) {
    if (
      full[i] === 0xff && full[i + 1] === 0xff && full[i + 2] === 0xff && full[i + 3] === 0xff &&
      full[i + 4] === 0 && full[i + 5] === 0 && full[i + 6] === 0 && full[i + 7] === 0
    ) {
      spoofEnd = i + 8;
      break;
    }
  }
  assert.ok(spoofEnd > 0, "found 4294967295n bytes inside batch body");
  const spoofedCut = full.subarray(0, spoofEnd);
  assert.equal(walkArrowStream(spoofedCut).end, "partial");
  assert.throws(() => decodeArrowStream(spoofedCut, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
});

// ---- §3.2 Bundle isolation --------------------------------------------------

test("arrow §3.2: core chdf auto-registers arrowCodec, chdf/arrow pulls zero compiler/rowbinary code, and chdf/sealed pulls zero compiler or Arrow/Flechette code", async () => {
  // 1. Fresh process importing ONLY core `src/index.ts` (no `src/arrow.ts` import) must auto-register arrowCodec.
  const autoReg = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import "./src/index.ts"; import { getArrowCodec } from "./src/codec.ts"; const c = getArrowCodec(); if (!c || typeof c.decode !== "function" || typeof c.encode !== "function") process.exit(1); console.log("AUTO_ARROW_OK");',
    ],
    { encoding: "utf8" },
  );
  assert.ok(autoReg.includes("AUTO_ARROW_OK"), `core chdf must auto-register arrowCodec on import: ${autoReg}`);

  const coreBundle = await bundleEntry("core");
  const coreInputs = Object.keys(coreBundle.metafile.inputs);
  assert.ok(coreInputs.some((p) => p.includes("src/arrow.ts")), "core bundles src/arrow.ts for automatic ArrowStream registration");

  // 2. Standalone chdf/arrow pulls zero compiler/rowbinary code and bundles Flechette.
  const arrowBundle = await bundleEntry("arrow");
  const arrowInputs = Object.keys(arrowBundle.metafile.inputs);
  assert.equal(arrowInputs.some((p) => /src\/(sql|expr|load|rowbinary|evidence|plan|wire)\.ts$/.test(p)), false, `arrow pulled compiler/rowbinary: ${arrowInputs.join(", ")}`);
  assert.ok(arrowInputs.some((p) => p.includes("flechette")), "arrow bundles Flechette");

  // 3. chdf/sealed pulls zero compiler code AND zero Arrow/Flechette code.
  const sealedBundle = await bundleEntry("sealed");
  const sealedInputs = Object.keys(sealedBundle.metafile.inputs);
  assert.equal(sealedInputs.some((p) => /src\/(sql|expr|bind|frame|formula|load|catalog|roles|evidence|rewrite|model|source|local)\.ts$/.test(p)), false, `sealed pulled compiler: ${sealedInputs.join(", ")}`);
  assert.equal(sealedInputs.some((p) => p.includes("src/arrow.ts") || p.includes("flechette") || p.includes("wk-geojson")), false, `sealed pulled Arrow/Flechette: ${sealedInputs.join(", ")}`);
});

// ---- Codec selection, schemaDrift, detach, L5, and Frame.toArrow ------------

test("arrow §9.1, §9.3, §6.2, L5: probe codec selection (uncompressed / lz4 / zstd fallback), schemaDrift, detach, Frame.toArrow, and exact numerics", async () => {
  assert.ok(getArrowCodec(), "chdf/arrow registered its ArrowCodec on import");

  // 1. Probe codec selection under different output_format_arrow_compression_method states.
  const probeBytesFor = async (compVal: string, readonlyFlag: number) =>
    runner.queryBytes(
      `SELECT '26.8.0' AS server_version, 'UTC' AS server_timezone, [('output_format_arrow_compression_method', '${compVal}', toUInt8(${readonlyFlag})), ('output_format_arrow_low_cardinality_as_dictionary', '0', toUInt8(${readonlyFlag}))] AS settings_list`,
      "RowBinaryWithNamesAndTypes",
    );

  const capsUncomp = buildCapabilities(await probeBytesFor("lz4_frame", 0), { headersReadable: true, exceptionTag: true, summaryReadable: true });
  assert.equal(capsUncomp.codec, "arrow_uncompressed");

  const capsLz4 = buildCapabilities(await probeBytesFor("lz4_frame", 1), { headersReadable: true, exceptionTag: true, summaryReadable: true });
  assert.equal(capsLz4.codec, "arrow_lz4_worker");

  const capsZstd = buildCapabilities(await probeBytesFor("zstd", 1), { headersReadable: true, exceptionTag: true, summaryReadable: true });
  assert.equal(capsZstd.codec, "arrow_zstd_worker");

  // 2. Schema drift detection on ArrowStream (Int32 -> Int64, Int32 -> Nullable(Int32)), while LowCardinality(String) vs String is NOT drift.
  const driftBytes = await runner.queryBytes(
    "SELECT toInt64(9007199254740993) AS id, toLowCardinality('ok') AS tag, CAST(42, 'Nullable(Int32)') AS score",
    "ArrowStream",
    {},
    { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1" },
  );
  const expected: readonly ResultColumn[] = [
    { name: "id", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } },
    { name: "tag", typeText: "String", dtype: { kind: "string" } },
    { name: "score", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } },
  ];
  const drifted = decodeArrowStream(driftBytes, META, expected);
  assert.deepEqual(drifted.meta.schemaDrift, [
    { column: "id", expected: "Int32", actual: "Int64" },
    { column: "score", expected: "Int32", actual: "Nullable(Int32)" },
  ]);
  // L5: exact Int64 above 2^53 preserved as bigint; toFloat64Array throws E-CODEC-LOSSY without opt-in.
  assert.equal(drifted.col("id").get(0), 9007199254740993n);
  assert.throws(() => drifted.col("id").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.equal(drifted.col("id").toFloat64Array({ allowPrecisionLoss: true })[0], 9007199254740992);

  // 3. detach() transfers underlying buffers and invalidates table.
  const bufs = drifted.detach();
  assert.ok(bufs.length >= 1);
  assert.throws(() => drifted.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // 4. End-to-end Connection.attach + collect() + Frame.toArrow() over an ArrowStream transport.
  const tables: CatalogSnapshot["tables"] = [{
    database: "arrow_demo",
    table: "items",
    engine: "Memory",
    sortingKey: [],
    primaryKey: [],
    rows: "3",
    bytes: "100",
    columns: [
      { name: "id", position: 1, typeText: "Int64", dtype: { kind: "int", bits: 64, signed: true }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
      { name: "state", position: 2, typeText: "Enum8('open' = 1, 'closed' = 2)", dtype: { kind: "enum", bits: 8, members: [["open", 1], ["closed", 2]] }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: { list: { standing: "closed", sources: ["type"], values: [{ value: "open" }, { value: "closed" }] } } },
      { name: "price", position: 3, typeText: "Decimal(18, 4)", dtype: { kind: "decimal", precision: 18, scale: 4 }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
    ],
    constraints: [],
    roles: { inferred: {}, annotated: {} },
  }];
  const snapshot: CatalogSnapshot = {
    snapshotVersion: "0.5",
    serverVersion: "26.8.0",
    pulledAt: "2026-11-30T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };
  await runner.exec("CREATE DATABASE IF NOT EXISTS arrow_demo");
  await runner.exec("DROP TABLE IF EXISTS arrow_demo.items");
  await runner.exec("CREATE TABLE arrow_demo.items (id Int64, state Enum8('open' = 1, 'closed' = 2), price Decimal(18, 4)) ENGINE = Memory");
  await runner.exec("INSERT INTO arrow_demo.items VALUES (9007199254740995, 'open', 12.3456), (-42, 'closed', -0.0001)");

  const seenCodecs: Codec[] = [];
  const transport: Transport = {
    kind: "mock",
    probe: async () => ({ capabilities: capsUncomp, catalog: snapshot }),
    execute: async (req) => {
      const q = req.query as { wireSql: string; codec: Codec; params: readonly { name: string; type: string; value: unknown }[]; unbound: readonly { name: string; type: string; required: boolean }[] };
      seenCodecs.push(q.codec);
      const isArrow = q.codec !== "row_binary" && q.codec !== "json_compact";
      const bytes = await runner.queryBytes(
        q.wireSql,
        isArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes",
        wireParams(q as never),
        isArrow ? { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1" } : {},
      );
      return {
        codec: q.codec,
        batches: (async function* () { yield bytes; })(),
      };
    },
  };
  const conn = buildConnection(snapshot, capsUncomp, transport);
  const frame = conn.attach(
    tableRef("arrow_demo", "items", {
      id: t.Int64,
      state: t.Enum("open", "closed"),
      price: t.Decimal(18, 4),
    }).sortBy("id"),
  );
  const tbl = await frame.collect();
  assert.equal(seenCodecs[0], "arrow_uncompressed");
  assert.equal(tbl.numRows, 2);
  assert.equal(tbl.col("id").get(0), -42n);
  assert.equal(tbl.col("id").get(1), 9007199254740995n);
  assert.equal(tbl.col("state").get(0), "closed");
  assert.equal(tbl.col("state").get(1), "open");
  assert.equal(tbl.col("price").get(1).toString(), "12.3456");

  const arrowBytes = await frame.toArrow();
  assert.equal(checkArrowFraming(arrowBytes), null);
  const decodedDirect = decodeArrowStream(arrowBytes, META, tbl.columns);
  assertTablesEqual("Frame.toArrow", tbl, decodedDirect, true);
  await conn.disconnect();
});

// ---- Live ClickHouse HTTP server test (when CHDF_ENGINE_URL is set) ---------

test("arrow live HTTP: connect() uses arrow_uncompressed over direct transport including multi-block >100k row unbuffered results", { skip: !LIVE_URL }, async () => {
  const conn = await connect({ url: LIVE_URL! });
  assert.equal(conn.capabilities.codec, "arrow_uncompressed");

  const big = await conn.query(
    sql`SELECT number AS n, concat('v', toString(number % 7)) AS s FROM numbers(100000)`,
  ).collect();
  assert.equal(big.numRows, 100000);
  assert.equal(big.col("n").get(0), 0n);
  assert.equal(big.col("n").get(99999), 99999n);
  assert.equal(big.col("s").get(99999), `v${99999 % 7}`);

  // Live direct transport sets output_format_arrow_low_cardinality_as_dictionary=1 (#524).
  const lcDec = await conn.query(
    sql`SELECT
      toLowCardinality(toInt32(number * 10 - 5)) AS lc_i32,
      toLowCardinality(toFloat64(number) * 0.5) AS lc_f64,
      toLowCardinality(if(number % 2 = 0, NULL, toInt64(number * 100))) AS lc_n_i64,
      toDecimal64(if(number = 0, '0.5', if(number = 1, '-0.5', '0.125')), 18) AS d18_exact,
      toDecimal128(if(number = 0, '1.0', '12.5'), 18) AS d38_exact,
      toDecimal128('12345678901234567890.123456789012345678', 18) AS d38_big
    FROM numbers(3)`,
  ).collect();
  assert.equal(lcDec.col("lc_i32").storage.kind, "dictionary");
  assert.deepEqual(Array.from(lcDec.col("lc_i32").toFloat64Array()), [-5, 5, 15]);
  assert.deepEqual(Array.from(lcDec.col("lc_f64").toFloat64Array()), [0, 0.5, 1]);
  const lcNI64 = lcDec.col("lc_n_i64").toFloat64Array();
  assert.ok(Number.isNaN(lcNI64[0]!));
  assert.equal(lcNI64[1], 100);
  assert.ok(Number.isNaN(lcNI64[2]!));
  assert.deepEqual(Array.from(lcDec.col("d18_exact").toFloat64Array()), [0.5, -0.5, 0.125]);
  assert.deepEqual(Array.from(lcDec.col("d38_exact").toFloat64Array()), [1, 12.5, 12.5]);
  assert.throws(() => lcDec.col("d38_big").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.equal(lcDec.col("d38_big").toFloat64Array({ allowPrecisionLoss: true })[0], Number("12345678901234567890.123456789012345678"));

  const rawArrow = await conn.inline([{ a: 1, b: "hello" }, { a: 2, b: "world" }], { a: t.Int32, b: t.String }).toArrow();
  assert.equal(checkArrowFraming(rawArrow), null);
  const decoded = decodeArrowStream(rawArrow, META);
  assert.equal(decoded.numRows, 2);
  assert.equal(decoded.col("a").get(1), 2);
  assert.equal(decoded.col("b").get(1), "world");

  await conn.disconnect();
});

// ---- Pure-TS RFC 8878 Zstd ArrowStream decompression (decision 0139) --------

test("L4, L5, L10 [fixture]: pure-TS RFC 8878 Zstd ArrowStream matches uncompressed Arrow across raw/RLE/FSE+Huffman/multi-batch ClickHouse outputs (decision 0139)", async () => {
  const queries: readonly (readonly [string, string])[] = [
    ["small raw/RLE table", "SELECT toInt32(number) AS id, 'constant' AS tag, toFloat64(number * 0.5) AS x FROM numbers(8)"],
    [
      "large repetitive strings, numbers, nulls, decimals, and arrays (compressed FSE + Huffman)",
      "SELECT toInt64(number) AS id, concat('sym_', toString(number % 17), '_', repeat('abc', toUInt64(number % 5))) AS s, if(number % 4 = 0, NULL, toFloat64(number) / 3.0) AS px, toDecimal64(number * 123, 2) AS amt, [toInt32(number % 7), toInt32(number % 11)] AS arr FROM numbers(4000)",
    ],
    [
      "high-entropy SHA256 hex strings + RLE zero column (raw/compressed mixed blocks)",
      "SELECT toUInt64(number) AS id, hex(SHA256(toString(number))) AS hash, toInt32(0) AS zero_rle FROM numbers(2000)",
    ],
    [
      "multi-batch ArrowStream (small max_block_size)",
      "SELECT toInt32(number) AS id, concat('batch_', toString(number % 23)) AS grp FROM numbers(3500) SETTINGS max_block_size = 500",
    ],
  ];

  for (const [label, q] of queries) {
    const rawBytes = await runner.queryBytes(q, "ArrowStream", {}, { output_format_arrow_compression_method: "none" });
    const zstdBytes = await runner.queryBytes(q, "ArrowStream", {}, { output_format_arrow_compression_method: "zstd" });
    assert.equal(checkArrowFraming(zstdBytes), null, `${label}: Zstd Arrow framing valid`);
    const rawTbl = decodeArrowStream(rawBytes, META);
    const zstdTbl = decodeArrowStream(zstdBytes, META);
    assertTablesEqual(`Zstd ArrowStream (${label})`, rawTbl, zstdTbl, true);
  }
});

test("L4, L10 [fixture]: decompressZstd handles skippable frames, raw/RLE blocks, and rejects corrupted/truncated frames with E-CODEC (decision 0139)", () => {
  // Valid skippable frame (magic 0x184D2A50, length 3, payload 1,2,3) followed by a valid single-block Raw Zstd frame ("hi")
  const skippablePlusRaw = new Uint8Array([
    0x50, 0x2a, 0x4d, 0x18, 0x03, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03,
    0x28, 0xb5, 0x2f, 0xfd, // Zstd magic
    0x20, // single-segment flag, 1-byte FCS
    0x02, // FCS = 2
    0x11, 0x00, 0x00, // lastBlock=1, blockType=0 (Raw), blockSize=2 -> (2 << 3) | 1 = 0x11
    0x68, 0x69, // "hi"
  ]);
  const outRaw = decompressZstd(skippablePlusRaw, 2);
  assert.equal(new TextDecoder().decode(outRaw), "hi");

  // Valid RLE block emitting 5 'A' bytes
  const rleFrame = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd,
    0x20, // single-segment, 1-byte FCS
    0x05, // FCS = 5
    0x2b, 0x00, 0x00, // lastBlock=1, blockType=1 (RLE), blockSize=5 -> (5 << 3) | (1 << 1) | 1 = 0x2b
    0x41, // 'A'
  ]);
  assert.equal(new TextDecoder().decode(decompressZstd(rleFrame, 5)), "AAAAA");

  // Empty 0-byte input decodes to empty when expectedSize is 0 or omitted, and fails when non-zero bytes are expected.
  assert.equal(decompressZstd(new Uint8Array(0), 0).length, 0);

  // Corrupted / truncated frames must fail cleanly with ChdfError (never infinite loop or OOB crash).
  const badInputs: readonly (readonly [string, Uint8Array, number?])[] = [
    ["empty input expecting non-zero bytes", new Uint8Array(0), 1],
    ["bad magic", new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04])],
    ["truncated skippable frame", new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 0x10, 0x00, 0x00, 0x00, 0x01])],
    ["truncated frame header", new Uint8Array([0x28, 0xb5, 0x2f, 0xfd])],
    ["reserved block type 3", new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x01, 0x0f, 0x00, 0x00])],
    ["truncated raw block payload", new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x05, 0x29, 0x00, 0x00, 0x41])],
    ["truncated RLE byte", new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x05, 0x2b, 0x00, 0x00])],
    ["truncated compressed block", new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x10, 0x25, 0x00, 0x00, 0x00])],
    ["expectedSize mismatch", rleFrame, 99],
  ];
  for (const [label, bytes, expectedSize] of badInputs) {
    assert.throws(
      () => decompressZstd(bytes, expectedSize),
      (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED",
      `expected E-STREAM-TRUNCATED for ${label}`,
    );
  }
});

test("L4, L10 [fixture]: H1 P2 createArrowBatchDecoder replaces DictionaryBatch messages by dictionary ID across multi-batch LowCardinality streams (decision 0141)", async () => {
  // ClickHouse emits multiple DictionaryBatch messages when per-block LowCardinality dictionaries differ across blocks.
  const arrowBytes = await runner.queryBytes(
    "SELECT toLowCardinality(concat('b', toString(intDiv(number, 17)), '_', toString(number % 5))) AS sym, toUInt32(number) AS n FROM numbers(200)",
    "ArrowStream",
    {},
    { max_block_size: "17", output_format_arrow_low_cardinality_as_dictionary: "1" },
  );
  const walk = walkArrowStream(arrowBytes);
  const dictCount = walk.messages.filter((m) => m.kind === "dictionary").length;
  const batchCount = walk.messages.filter((m) => m.kind === "batch").length;
  assert.ok(dictCount >= 1 && batchCount >= 2, `expected multi-batch dictionary stream (dicts=${dictCount}, batches=${batchCount})`);

  const decoder = createArrowBatchDecoder(META);
  const tables: Table[] = [];
  // Feed in small chunks to exercise streaming boundary handling + dictionary replacement!
  for (let off = 0; off < arrowBytes.length; off += 64) {
    tables.push(...decoder.push(arrowBytes.subarray(off, Math.min(off + 64, arrowBytes.length))));
  }
  decoder.finish();

  const decodedRows: { sym: string; n: number }[] = [];
  for (const tbl of tables) {
    for (let r = 0; r < tbl.numRows; r++) {
      decodedRows.push({ sym: String(tbl.col("sym").get(r)), n: Number(tbl.col("n").get(r)) });
    }
  }
  assert.equal(decodedRows.length, 200);
  for (let i = 0; i < 200; i++) {
    assert.equal(decodedRows[i]!.n, i);
    assert.equal(decodedRows[i]!.sym, `b${Math.floor(i / 17)}_${i % 5}`);
  }

  // Also test synthetic multi-batch replacement where the dictionary values completely change per batch:
  // if replacement didn't overwrite the old dictionary for id=0, batch 2/3 would decode stale strings!
  const mkDictBatch = (labels: readonly string[]): Promise<Uint8Array> =>
    runner.queryBytes(
      `SELECT toLowCardinality(arrayJoin([${labels.map((s) => `'${s}'`).join(", ")}])) AS s`,
      "ArrowStream",
      {},
      { output_format_arrow_low_cardinality_as_dictionary: "1" },
    );
  const s1 = await mkDictBatch(["alpha", "beta"]);
  const s2 = await mkDictBatch(["gamma", "delta"]);
  const s3 = await mkDictBatch(["epsilon", "zeta"]);
  const w1 = walkArrowStream(s1);
  const w2 = walkArrowStream(s2);
  const w3 = walkArrowStream(s3);
  const m1Schema = s1.subarray(w1.messages[0]!.at, w1.messages[0]!.next);
  const m1Rest = s1.subarray(w1.messages[1]!.at, w1.messages[w1.messages.length - 1]!.next);
  const m2Rest = s2.subarray(w2.messages[1]!.at, w2.messages[w2.messages.length - 1]!.next);
  const m3Rest = s3.subarray(w3.messages[1]!.at, w3.messages[w3.messages.length - 1]!.next);
  const eos = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
  const combined = new Uint8Array(m1Schema.length + m1Rest.length + m2Rest.length + m3Rest.length + eos.length);
  let off = 0;
  for (const part of [m1Schema, m1Rest, m2Rest, m3Rest, eos]) {
    combined.set(part, off);
    off += part.length;
  }

  const d2 = createArrowBatchDecoder(META);
  const out2 = d2.push(combined);
  d2.finish();
  assert.equal(out2.length, 3);
  assert.deepEqual([out2[0]!.col("s").get(0), out2[0]!.col("s").get(1)], ["alpha", "beta"]);
  assert.deepEqual([out2[1]!.col("s").get(0), out2[1]!.col("s").get(1)], ["gamma", "delta"]);
  assert.deepEqual([out2[2]!.col("s").get(0), out2[2]!.col("s").get(1)], ["epsilon", "zeta"]);
});

test("L4, L10, L13 [fixture]: H2 P0-7 Zstd/LZ4 OOM bomb guards, 128 KiB per-block regenerated limit, and skippable-only expectedSize check (#437)", async () => {
  // 1. 9-byte truncated Zstd header claiming frameContentSize = 256 MiB (0x10000000) must fail
  //    with E-STREAM-TRUNCATED WITHOUT eagerly allocating 256 MiB!
  const zstdBombHeader = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd, // Zstd magic
    0xa0, // fcsFlag=2 (4-byte FCS), singleSegment=1 (no window descriptor)
    0x00, 0x00, 0x00, 0x10, // FCS = 268,435,456 (256 MiB)
  ]);
  const beforeAb = process.memoryUsage().arrayBuffers;
  for (let i = 0; i < 8; i++) {
    assert.throws(
      () => decompressZstd(zstdBombHeader),
      (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED",
    );
  }
  const deltaAb = process.memoryUsage().arrayBuffers - beforeAb;
  assert.ok(deltaAb < 32 * 1024 * 1024, `expected bounded lazy pre-allocation, got arrayBuffers delta ${deltaAb}`);

  // 2. Zstd compressed block with 20-bit RLE literal regenSize > 128 KiB (e.g., 200,000 bytes) fails cleanly.
  const regen = 200_000;
  const lh0 = 0x01 | (0x03 << 2) | ((regen & 0x0f) << 4); // litType=1 (RLE), sizeFmt=3 (20-bit)
  const lh1 = (regen >>> 4) & 0xff;
  const lh2 = (regen >>> 12) & 0xff;
  const compPayload = new Uint8Array([lh0, lh1, lh2, 0x41, 0x00]); // RLE 'A' + 0 sequences
  const bh = (compPayload.length << 3) | (2 << 1) | 1; // lastBlock=1, blockType=2 (Compressed)
  const zstdBigRleLit = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd,
    0x00, 0x00, // non-single-segment, no FCS, window descriptor 0
    bh & 0xff, (bh >>> 8) & 0xff, (bh >>> 16) & 0xff,
    ...compPayload,
  ]);
  assert.throws(
    () => decompressZstd(zstdBigRleLit),
    (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED" && /128 KiB/.test(err.message),
  );

  // 3. Zstd compressed block whose sequence output exceeds 128 KiB (RFC 8878 §3.1.1.2) fails cleanly.
  //    2 raw literals ('AA'), 2 sequences with RLE FSE tables: LL=1 (litLen=1, 0 bits), OF=0 (ofVal=1 -> rep[0]=1, 0 bits),
  //    ML=52 (base 65539, 16 extra bits = 0) -> seq 1 emits 1+65539=65540 bytes, seq 2 attempts 1+65539 -> 131080 > 131072!
  const seqBlock = new Uint8Array([
    (2 << 3) | 0, // raw literals, sizeFmt=0, regenSize=2
    0x41, 0x41, // "AA"
    2, // numSeq = 2
    (1 << 6) | (1 << 4) | (1 << 2), // LL=RLE, OF=RLE, ML=RLE
    1, // LL RLE sym = 1 (litLen = 1, 0 bits)
    0, // OF RLE sym = 0 (ofVal = 1 -> rep[0] = 1, 0 bits)
    52, // ML RLE sym = 52 (base 65539, 16 extra bits)
    0, 0, 0, 0, 1, // 32 zero bits (2 * 16 extra bits) + sentinel bit
  ]);
  const bhSeq = (seqBlock.length << 3) | (2 << 1) | 1;
  const zstdBigBlock = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd,
    0x00, 0x00,
    bhSeq & 0xff, (bhSeq >>> 8) & 0xff, (bhSeq >>> 16) & 0xff,
    ...seqBlock,
  ]);
  assert.throws(
    () => decompressZstd(zstdBigBlock),
    (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED" && /128 KiB/.test(err.message),
  );

  // 4. Skippable-only Zstd input must STILL enforce expectedSize (not return early!).
  const skippableOnly = new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 0x02, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
  assert.equal(decompressZstd(skippableOnly).length, 0);
  assert.equal(decompressZstd(skippableOnly, 0).length, 0);
  assert.throws(
    () => decompressZstd(skippableOnly, 100),
    (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED",
  );

  // 5. LZ4 Frame OOM bombs: ensure decodeLz4Frame caps output at 256 MiB (LZ4_MAX_OUT) and rejects forged headers.
  //    Trigger codec registration first via a tiny ArrowStream call, then invoke the registered LZ4_FRAME decoder.
  const { CompressionType, getCompressionCodec } = await import("@uwdata/flechette");
  const lz4Codec = getCompressionCodec(CompressionType.LZ4_FRAME);
  assert.ok(lz4Codec, "LZ4_FRAME codec should be registered");

  // 5a. Forged LZ4 header claiming 512 MiB contentSize
  const lz4HugeHdr = new Uint8Array(15);
  const dv = new DataView(lz4HugeHdr.buffer);
  dv.setUint32(0, 0x184d2204, true); // LZ4 magic
  lz4HugeHdr[4] = 0x48; // FLG: version=01, B.Indep=0, C.Size=1
  lz4HugeHdr[5] = 0x70; // BD
  dv.setBigUint64(6, BigInt(512 * 1024 * 1024), true); // 512 MiB
  lz4HugeHdr[14] = 0x00; // HC
  assert.throws(
    () => lz4Codec.decode(lz4HugeHdr, 512 * 1024 * 1024),
    (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED",
  );

  // 5b. Real LZ4 decompression bomb (small compressed payload expanding > 256 MiB via repeat-offset match loops)
  //     One LZ4 block: 1 literal byte ('A'), then ~4096 match-length 255-extension bytes (4096 * 255 > 1 MiB per sequence),
  //     repeated across 260 blocks -> > 260 MiB output from ~1 MB compressed!
  const seqBytes = new Uint8Array(1 + 1 + 2 + 4120); // token(1 lit, 15+ match) + 'A' + offset=1 + 4120 bytes of 0xFF + 0x00
  seqBytes[0] = 0x1f; // litLen=1, matchLen=15+4
  seqBytes[1] = 0x41; // 'A'
  seqBytes[2] = 0x01; seqBytes[3] = 0x00; // offset = 1
  seqBytes.fill(0xff, 4, 4 + 4119); // 4119 * 255 = 1,050,345 bytes (~1 MiB per block)
  seqBytes[4 + 4119] = 0x00;
  const blockCount = 260;
  const lz4Bomb = new Uint8Array(7 + blockCount * (4 + seqBytes.length) + 4);
  const bdv = new DataView(lz4Bomb.buffer);
  bdv.setUint32(0, 0x184d2204, true);
  lz4Bomb[4] = 0x40; // FLG: no content size, dependent blocks
  lz4Bomb[5] = 0x70;
  lz4Bomb[6] = 0x00;
  let pos = 7;
  for (let i = 0; i < blockCount; i++) {
    bdv.setUint32(pos, seqBytes.length, true);
    pos += 4;
    lz4Bomb.set(seqBytes, pos);
    pos += seqBytes.length;
  }
  bdv.setUint32(pos, 0, true); // end mark
  assert.throws(
    () => lz4Codec.decode(lz4Bomb, 270 * 1024 * 1024),
    (err: unknown) => err instanceof ChdfError && err.code === "E-STREAM-TRUNCATED" && /safety limit/.test(err.message),
  );
});

test("L4, L10 [property]: #453 createArrowBatchDecoder scales linearly in small chunks and preserves multi-batch delta/nested dictionary and §9.4 framing semantics", async () => {
  // Warm up JIT before timing.
  const warmBytes = await runner.queryBytes(
    "SELECT toUInt32(number) AS a FROM numbers(100)",
    "ArrowStream",
    {},
    { output_format_arrow_compression_method: "none" },
  );
  decodeArrowStream(warmBytes, META);
  {
    const d = createArrowBatchDecoder(META);
    d.push(warmBytes);
    d.finish();
  }

  // 1. Large single-batch (1M rows x 3 cols, ~20 MB) fed in 16 KiB chunks must decode in linear time (was ~9-18s O(N^2)).
  const largeBytes = await runner.queryBytes(
    "SELECT toUInt32(number) AS a, toFloat64(number * 0.5) AS b, toInt64(number * 7) AS c FROM numbers(1000000)",
    "ArrowStream",
    {},
    { max_block_size: "1000000", output_format_arrow_compression_method: "none" },
  );
  const t16Start = performance.now();
  const dec16 = createArrowBatchDecoder(META);
  const largeTables: Table[] = [];
  for (let off = 0; off < largeBytes.byteLength; off += 16 * 1024) {
    largeTables.push(...dec16.push(largeBytes.subarray(off, Math.min(off + 16 * 1024, largeBytes.byteLength))));
  }
  dec16.finish();
  const ms16 = performance.now() - t16Start;
  assert.ok(ms16 < 2500, `16 KiB streaming of 1M rows took ${ms16.toFixed(1)} ms (expected linear < 2500 ms)`);
  const largeTotalRows = largeTables.reduce((s, tb) => s + tb.numRows, 0);
  assert.equal(largeTotalRows, 1_000_000);
  assert.equal(largeTables[0]!.col("a").get(0), 0);
  assert.equal(largeTables[0]!.col("c").get(999_999), 6_999_993n);

  // 2. Multi-batch LowCardinality(String) dictionary stream (50 batches, 10k distinct entries) in 16 KiB chunks.
  const dictStream = await runner.queryBytes(
    "SELECT toUInt32(number) AS a, toLowCardinality(concat('dict_prefix_', toString(number % 10000))) AS k, toInt64(number) AS v FROM numbers(100000)",
    "ArrowStream",
    {},
    {
      max_block_size: "2000",
      output_format_arrow_compression_method: "none",
      output_format_arrow_low_cardinality_as_dictionary: "1",
    },
  );
  const tDictStart = performance.now();
  const decDict = createArrowBatchDecoder(META);
  const dictTables: Table[] = [];
  for (let off = 0; off < dictStream.byteLength; off += 16 * 1024) {
    dictTables.push(...decDict.push(dictStream.subarray(off, Math.min(off + 16 * 1024, dictStream.byteLength))));
  }
  decDict.finish();
  const msDict = performance.now() - tDictStart;
  assert.ok(msDict < 2000, `16 KiB streaming of 50-batch dictionary stream took ${msDict.toFixed(1)} ms (expected < 2000 ms)`);
  assert.equal(dictTables.reduce((s, tb) => s + tb.numRows, 0), 100_000);
  assert.equal(dictTables[dictTables.length - 1]!.col("k").get(dictTables[dictTables.length - 1]!.numRows - 1), "dict_prefix_9999");

  // 3. Delta dictionaries + nested Array/Tuple(LowCardinality(String)) + tiny 7-byte splits + zero-length chunks.
  const deltaBytes = await runner.queryBytes(
    "SELECT toLowCardinality(concat('k', toString(number))) AS s, [toLowCardinality(concat('a', toString(number % 7)))] AS arr, tuple(toLowCardinality(concat('t', toString(number % 5))), toUInt32(number)) AS tup FROM numbers(120)",
    "ArrowStream",
    {},
    {
      max_block_size: "30",
      output_format_arrow_compression_method: "none",
      output_format_arrow_low_cardinality_as_dictionary: "1",
    },
  );
  const deltaWalk = walkArrowStream(deltaBytes);
  assert.ok(deltaWalk.messages.filter((m) => m.kind === "dictionary").length >= 2, "expected multiple delta dictionary batches");
  const expectedDelta = decodeArrowStream(deltaBytes, META);
  const decDelta = createArrowBatchDecoder(META);
  const deltaOut: Table[] = [];
  for (let off = 0; off < deltaBytes.byteLength; off += 7) {
    assert.deepEqual(decDelta.push(new Uint8Array(0)), []);
    deltaOut.push(...decDelta.push(deltaBytes.subarray(off, Math.min(off + 7, deltaBytes.byteLength))));
  }
  decDelta.finish();
  let rowIdx = 0;
  for (const batch of deltaOut) {
    for (let r = 0; r < batch.numRows; r++, rowIdx++) {
      assert.equal(batch.col("s").get(r), expectedDelta.col("s").get(rowIdx));
      assert.deepEqual(batch.col("arr").get(r), expectedDelta.col("arr").get(rowIdx));
      assert.deepEqual(batch.col("tup").get(r), expectedDelta.col("tup").get(rowIdx));
    }
    const round = decodeArrowStream(batch.toArrow(), META);
    assert.equal(round.numRows, batch.numRows);
    assert.equal(round.col("s").get(0), batch.col("s").get(0));
  }
  assert.equal(rowIdx, 120);

  // 4. §9.4 rule 6 framing errors preserved cleanly in streaming mode (deferred until finish()).
  // 4a. Missing schema (bare EOS split across chunks).
  const bareEos = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
  const dNoSchema = createArrowBatchDecoder(META);
  assert.deepEqual(dNoSchema.push(bareEos.subarray(0, 3)), []);
  assert.deepEqual(dNoSchema.push(bareEos.subarray(3)), []);
  assert.throws(() => dNoSchema.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED" && /schema/.test(e.message));

  // 4b. Missing EOS marker.
  const withoutEos = warmBytes.subarray(0, warmBytes.byteLength - 8);
  const dNoEos = createArrowBatchDecoder(META);
  let noEosRows = 0;
  for (let off = 0; off < withoutEos.byteLength; off += 17) {
    for (const tb of dNoEos.push(withoutEos.subarray(off, Math.min(off + 17, withoutEos.byteLength)))) noEosRows += tb.numRows;
  }
  assert.equal(noEosRows, 100);
  assert.throws(() => dNoEos.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED" && /end-of-stream/.test(e.message));

  // 4c. Truncated inside batch body.
  const cutMid = warmBytes.subarray(0, warmBytes.byteLength - 40);
  const dMid = createArrowBatchDecoder(META);
  assert.deepEqual(dMid.push(cutMid.subarray(0, 50)), []);
  assert.deepEqual(dMid.push(cutMid.subarray(50)), []);
  assert.throws(() => dMid.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  // 4d. Trailing bytes in same chunk after EOS AND in subsequent push after EOS.
  const trailingSame = new Uint8Array(warmBytes.byteLength + 1);
  trailingSame.set(warmBytes);
  trailingSame[warmBytes.byteLength] = 0x20;
  const dTrailSame = createArrowBatchDecoder(META);
  assert.equal(dTrailSame.push(trailingSame).reduce((s, tb) => s + tb.numRows, 0), 100);
  assert.throws(() => dTrailSame.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  const dTrailNext = createArrowBatchDecoder(META);
  assert.equal(dTrailNext.push(warmBytes).reduce((s, tb) => s + tb.numRows, 0), 100);
  assert.deepEqual(dTrailNext.push(new Uint8Array([0x20])), []);
  assert.throws(() => dTrailNext.finish(), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED" && /trailing bytes/.test(e.message));

  // 4e. Invalid continuation at stream byte offset after valid schema message.
  const schemaSpan = walkArrowStream(warmBytes).messages[0]!;
  const badAfterSchema = new Uint8Array(schemaSpan.next + 12);
  badAfterSchema.set(warmBytes.subarray(0, schemaSpan.next), 0);
  badAfterSchema[schemaSpan.next] = 0x12;
  const dBad = createArrowBatchDecoder(META);
  assert.deepEqual(dBad.push(badAfterSchema.subarray(0, schemaSpan.next)), []);
  assert.deepEqual(dBad.push(badAfterSchema.subarray(schemaSpan.next)), []);
  assert.throws(
    () => dBad.finish(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED" && e.message.includes(`byte ${schemaSpan.next}`),
  );
});


test("L4, S3 [fixture]: §3.2 bundles stub out @uwdata/wk-geojson cleanly, GeoArrow is unreachable through chdf/arrow, and Arrow IPC round-trips without wk-geojson (#455)", async () => {
  // 1. Neither core nor standalone chdf/arrow bundles real `@uwdata/wk-geojson`.
  const [coreBundle, arrowBundle] = await Promise.all([bundleEntry("core"), bundleEntry("arrow")]);
  for (const [label, b] of [["core", coreBundle], ["arrow", arrowBundle]] as const) {
    const inputs = Object.keys(b.metafile.inputs);
    assert.equal(inputs.some((p) => p.includes("node_modules/@uwdata/wk-geojson") || p.includes("node_modules\\@uwdata\\wk-geojson")), false, `${label} pulled real @uwdata/wk-geojson: ${inputs.join(", ")}`);
    assert.ok(inputs.some((p) => p.startsWith("chdf-wk-geojson-stub:")), `${label} should route @uwdata/wk-geojson through wkGeoJsonStubPlugin`);
    const text = Buffer.from(b.code).toString("utf8");
    assert.equal(/Invalid WKT:|Invalid GeoJSON:|GeometryCollection/.test(text), false, `${label} bundle must not retain wk-geojson parser code`);
  }

  // 2. Build both a stubbed `src/arrow.ts` bundle and a direct stub check in an isolated temp directory.
  const { build } = await import("esbuild");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { binary, tableFromArrays, tableToIPC, utf8 } = await import("@uwdata/flechette");

  const dir = mkdtempSync(join(tmpdir(), "chdf-arrow-wk-stub-"));
  try {
    const arrowOut = join(dir, "arrow-stubbed.mjs");
    const wkOut = join(dir, "wk-stub.mjs");
    await Promise.all([
      build({
        entryPoints: ["src/arrow.ts"],
        outfile: arrowOut,
        bundle: true,
        format: "esm",
        target: "es2022",
        platform: "neutral",
        mainFields: ["module", "main"],
        plugins: [wkGeoJsonStubPlugin],
        logLevel: "silent",
      }),
      build({
        stdin: {
          contents: 'export { wkbToGeoJSON, wktToGeoJSON, geoJSONToWKB, geoJSONToWKT } from "@uwdata/wk-geojson";\n',
          resolveDir: process.cwd(),
          loader: "ts",
        },
        outfile: wkOut,
        bundle: true,
        format: "esm",
        target: "es2022",
        platform: "neutral",
        mainFields: ["module", "main"],
        plugins: [wkGeoJsonStubPlugin],
        logLevel: "silent",
      }),
    ]);

    // 3. Direct calls on the stubbed module fail cleanly with a descriptive error.
    const stub = await import(pathToFileURL(wkOut).href) as Record<string, (...args: unknown[]) => unknown>;
    for (const fn of ["wkbToGeoJSON", "wktToGeoJSON", "geoJSONToWKB", "geoJSONToWKT"] as const) {
      assert.throws(() => stub[fn]!("POINT (0 0)"), /GeoArrow \(@uwdata\/wk-geojson\) is not supported/);
    }

    // 4. Stubbed chdf/arrow round-trips encodeArrowStream + decodeArrowStream + createArrowBatchDecoder.
    const arrowMod = await import(pathToFileURL(arrowOut).href) as typeof import("../src/arrow.ts");
    const roundCols: readonly ResultColumn[] = [
      { name: "id", typeText: "Int64", dtype: { kind: "int", bits: 64, signed: true } },
      { name: "tag", typeText: "String", dtype: { kind: "string" } },
      { name: "val", typeText: "Float64", dtype: { kind: "float", bits: 64 } },
    ];
    const raw = tableToIPC(
      tableFromArrays(
        { id: new BigInt64Array([42n, -7n]), tag: ["ok", "hi"], val: new Float64Array([1.5, 0]) },
        { types: { tag: utf8() } },
      ),
      {},
    )!;
    const decoded = arrowMod.decodeArrowStream(raw, META, roundCols);
    assert.equal([...decoded.rows()].length, 2);
    const reencoded = arrowMod.encodeArrowStream(decoded);
    const decoded2 = arrowMod.decodeArrowStream(reencoded, META, roundCols);
    assert.equal([...decoded2.rows()].length, 2);
    assert.equal(decoded2.col("tag").get(0), decoded.col("tag").get(0));
    const batchDec = arrowMod.createArrowBatchDecoder(META, roundCols);
    const streamed = batchDec.push(reencoded);
    batchDec.finish();
    assert.equal(streamed.reduce((n, b) => n + [...b.rows()].length, 0), 2);

    // 5. Payload with GeoArrow extension metadata (`geoarrow.wkb` / `geoarrow.wkt`) never reaches `@uwdata/wk-geojson` because `useGeoJSON` stays off.
    const geoTable = tableFromArrays(
      {
        geom_wkb: [new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
        geom_wkt: ["POINT (1 2)"],
      },
      { types: { geom_wkb: binary(), geom_wkt: utf8() } },
    );
    (geoTable.schema.fields[0] as { metadata: Map<string, string> | null }).metadata = new Map([["ARROW:extension:name", "geoarrow.wkb"]]);
    (geoTable.schema.fields[1] as { metadata: Map<string, string> | null }).metadata = new Map([["ARROW:extension:name", "geoarrow.wkt"]]);
    const geoIpc = tableToIPC(geoTable, {})!;
    const geoDecoded = arrowMod.decodeArrowStream(geoIpc, META);
    assert.equal([...geoDecoded.rows()].length, 1);
    assert.equal(geoDecoded.col("geom_wkt").get(0), "POINT (1 2)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L4, L5 [fixture]: Column.toFloat64Array() converts Arrow dictionary-encoded LowCardinality numerics and high-scale Decimals accurately (#524)", async () => {
  // 1. Live ClickHouse ArrowStream with output_format_arrow_low_cardinality_as_dictionary=1 across ALL numeric types + Nullables.
  const lcSql = `
    SELECT
      toLowCardinality(toInt8(number * 2 - 4)) AS lc_i8,
      toLowCardinality(toInt16(number * 10 - 20)) AS lc_i16,
      toLowCardinality(toInt32(number * 100 - 200)) AS lc_i32,
      toLowCardinality(toUInt8(number + 1)) AS lc_u8,
      toLowCardinality(toUInt16(number * 100)) AS lc_u16,
      toLowCardinality(toUInt32(number * 1000)) AS lc_u32,
      toLowCardinality(toFloat32(number * 0.5)) AS lc_f32,
      toLowCardinality(toFloat64(number * 0.25)) AS lc_f64,
      toLowCardinality(toInt64(number * 1000000)) AS lc_i64,
      toLowCardinality(toUInt64(number * 2000000)) AS lc_u64,
      toLowCardinality(toInt128(number * 3 - 5)) AS lc_i128,
      toLowCardinality(toUInt256(number * 5)) AS lc_u256,
      toLowCardinality(if(number % 2 = 0, NULL, toInt32(number * 10))) AS lc_n_i32,
      toLowCardinality(if(number % 2 = 0, NULL, toFloat64(number) * 0.5)) AS lc_n_f64,
      toLowCardinality(if(number % 2 = 0, NULL, toInt64(number * 100))) AS lc_n_i64,
      toLowCardinality(if(number % 2 = 0, NULL, toInt128(number * 1000))) AS lc_n_i128,
      toLowCardinality(concat('s-', toString(number % 3))) AS lc_str
    FROM numbers(8)
  `;
  const rbLc = decodeRowBinary(await runner.queryBytes(lcSql, "RowBinaryWithNamesAndTypes"), META);
  const arLcBytes = await runner.queryBytes(lcSql, "ArrowStream", {}, {
    output_format_arrow_compression_method: "none",
    output_format_arrow_low_cardinality_as_dictionary: "1",
    max_block_size: "3",
  });
  const arLc = decodeArrowStream(arLcBytes, META, rbLc.columns);
  assert.equal(arLc.numRows, 8);

  for (const name of [
    "lc_i8", "lc_i16", "lc_i32", "lc_u8", "lc_u16", "lc_u32",
    "lc_f32", "lc_f64", "lc_i64", "lc_u64", "lc_i128", "lc_u256",
    "lc_n_i32", "lc_n_f64", "lc_n_i64", "lc_n_i128",
  ]) {
    assert.equal(arLc.col(name).storage.kind, "dictionary", `${name} must use Arrow dictionary storage`);
    const fromArrow = Array.from(arLc.col(name).toFloat64Array());
    const fromRb = Array.from(rbLc.col(name).toFloat64Array());
    assert.equal(fromArrow.length, 8, `${name} length`);
    for (let i = 0; i < 8; i++) {
      assert.ok(Object.is(fromArrow[i], fromRb[i]), `${name}[${i}]: arrow=${fromArrow[i]} rb=${fromRb[i]}`);
    }
  }
  assert.throws(() => arLc.col("lc_str").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // Round-trip through Table.toArrow() preserves dictionary numeric toFloat64Array() and NULLs.
  const rtLc = decodeArrowStream(arLc.toArrow(), META, rbLc.columns);
  assert.ok(Number.isNaN(rtLc.col("lc_n_i64").toFloat64Array()[0]!));
  assert.equal(rtLc.col("lc_n_i64").toFloat64Array()[1], 100);

  // Streaming multi-batch decoder (createArrowBatchDecoder) on dictionary-encoded LowCardinality numerics.
  const dec = createArrowBatchDecoder(META, rbLc.columns);
  const streamedBatches: Table[] = [];
  for (let off = 0; off < arLcBytes.byteLength; off += 64) {
    streamedBatches.push(...dec.push(arLcBytes.subarray(off, Math.min(off + 64, arLcBytes.byteLength))));
  }
  dec.finish();
  assert.ok(streamedBatches.length >= 2);
  let rowBase = 0;
  for (const batch of streamedBatches) {
    const f64 = batch.col("lc_n_i64").toFloat64Array();
    for (let r = 0; r < batch.numRows; r++, rowBase++) {
      const expected = rowBase % 2 === 0 ? Number.NaN : rowBase * 100;
      assert.ok(Object.is(f64[r], expected), `streamed lc_n_i64[${rowBase}]`);
    }
  }
  assert.equal(rowBase, 8);

  // 2. LowCardinality(Int64 / UInt64) > 2^53 enforces E-CODEC-LOSSY without opt-in and converts with allowPrecisionLoss.
  const lcLossySql = `
    SELECT
      toLowCardinality(if(number = 0, toInt64(42), toInt64(9007199254740993))) AS lc_big_i64,
      toLowCardinality(if(number = 0, toUInt64(7), toUInt64(18446744073709551615))) AS lc_big_u64,
      toLowCardinality(if(number = 0, NULL, toInt64(9007199254740993))) AS lc_null_big
    FROM numbers(2)
  `;
  const lcLossyTbl = decodeArrowStream(
    await runner.queryBytes(lcLossySql, "ArrowStream", {}, {
      output_format_arrow_compression_method: "none",
      output_format_arrow_low_cardinality_as_dictionary: "1",
    }),
    META,
  );
  assert.equal(lcLossyTbl.col("lc_big_i64").storage.kind, "dictionary");
  assert.throws(() => lcLossyTbl.col("lc_big_i64").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => lcLossyTbl.col("lc_big_u64").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.throws(() => lcLossyTbl.col("lc_null_big").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.deepEqual(Array.from(lcLossyTbl.col("lc_big_i64").toFloat64Array({ allowPrecisionLoss: true })), [42, 9007199254740992]);
  assert.equal(lcLossyTbl.col("lc_big_u64").toFloat64Array({ allowPrecisionLoss: true })[0], 7);
  assert.ok(Number.isFinite(lcLossyTbl.col("lc_big_u64").toFloat64Array({ allowPrecisionLoss: true })[1]!));

  // 3. Dictionary-level validity in Arrow IPC (dict batch contains NULL with >2^53 payload under null slot, outer validity omitted).
  const { Type, tableToIPC } = await import("@uwdata/flechette");
  const dictType = {
    typeId: Type.Dictionary,
    id: 0,
    dictionary: { typeId: Type.Int, bitWidth: 64, signed: true },
    indices: { typeId: Type.Int, bitWidth: 8, signed: true },
    ordered: false,
  };
  const dictIpc = tableToIPC({
    schema: { fields: [{ name: "v", type: dictType, nullable: true, metadata: null }], metadata: null },
    children: [{
      type: dictType,
      data: [{
        type: dictType,
        length: 4,
        nullCount: 0,
        validity: new Uint8Array(0),
        values: new Int8Array([0, 1, 0, 2]),
        dictionary: {
          type: dictType.dictionary,
          data: [{
            type: dictType.dictionary,
            length: 3,
            nullCount: 1,
            validity: new Uint8Array([0b110]), // index 0 is NULL even though underlying value is > 2^53!
            values: new BigInt64Array([9007199254740993n, 100n, -50n]),
          }],
        },
      }],
    }],
  } as any, { format: "stream" })!;
  const dictValTbl = decodeArrowStream(dictIpc, META);
  assert.equal(dictValTbl.col("v").nullCount, 2);
  assert.deepEqual([0, 1, 2, 3].map((r) => dictValTbl.col("v").get(r)), [null, 100n, null, -50n]);
  const dictValF64 = dictValTbl.col("v").toFloat64Array();
  assert.ok(Number.isNaN(dictValF64[0]!));
  assert.equal(dictValF64[1], 100);
  assert.ok(Number.isNaN(dictValF64[2]!));
  assert.equal(dictValF64[3], -50);
  const dictValRt = decodeArrowStream(dictValTbl.toArrow(), META);
  assert.equal(dictValRt.col("v").nullCount, 2);
  assert.ok(Number.isNaN(dictValRt.col("v").toFloat64Array()[0]!));
  assert.equal(dictValRt.col("v").toFloat64Array()[1], 100);

  // Streaming createArrowBatchDecoder with dictionary-level nulls too.
  const dictStreamDec = createArrowBatchDecoder(META);
  const dictStreamTables = dictStreamDec.push(dictIpc);
  dictStreamDec.finish();
  assert.equal(dictStreamTables.length, 1);
  assert.equal(dictStreamTables[0]!.col("v").nullCount, 2);
  assert.ok(Number.isNaN(dictStreamTables[0]!.col("v").toFloat64Array()[0]!));
  assert.equal(dictStreamTables[0]!.col("v").toFloat64Array()[3], -50);

  // 4. High-scale Decimals across both ArrowStream (wide Decimal128/256) and RowBinary (Decimal64/128/256).
  const decSql = `
    SELECT
      toDecimal64('0.5', 18) AS d18_half,
      toDecimal64('-0.5', 18) AS d18_neg_half,
      toDecimal64('0.0', 18) AS d18_zero,
      toDecimal64('0.500000000000000001', 18) AS d18_lossy,
      toDecimal64('-0.500000000000000001', 18) AS d18_neg_lossy,
      toDecimal64('1.0', 17) AS d17_one,
      toDecimal64('-1.0', 17) AS d17_neg_one,
      toDecimal64('1.00000000000000001', 17) AS d17_lossy,
      toDecimal64('0.5', 8) AS d18_s8_half,
      toDecimal64('0.10', 2) AS d18_point_one,
      toDecimal128('1.0', 18) AS d38_one,
      toDecimal128('1.000000000000000001', 18) AS d38_one_lossy,
      toDecimal128('12.5', 18) AS d38_exact,
      toDecimal128('-12.5', 18) AS d38_neg_exact,
      toDecimal128('9007199254740991.0', 18) AS d38_max_safe,
      toDecimal128('9007199254740993.0', 18) AS d38_past_safe,
      toDecimal128('12345678901234567890.123456789012345678', 18) AS d38_big,
      toDecimal256('0.000000000000000000000000000001', 30) AS d76_tiny,
      toDecimal256('123.45', 30) AS d76_exact,
      if(number = 0, CAST(NULL AS Nullable(Decimal(18, 18))), toDecimal64('0.5', 18)) AS d18_null
    FROM numbers(2)
  `;
  const rbDec = decodeRowBinary(await runner.queryBytes(decSql, "RowBinaryWithNamesAndTypes"), META);
  const arDec = decodeArrowStream(
    await runner.queryBytes(decSql, "ArrowStream", {}, { output_format_arrow_compression_method: "none" }),
    META,
  );
  for (const tbl of [rbDec, arDec]) {
    assert.equal(tbl.col("d18_half").toFloat64Array()[0], 0.5);
    assert.equal(tbl.col("d18_neg_half").toFloat64Array()[0], -0.5);
    assert.equal(tbl.col("d18_zero").toFloat64Array()[0], 0);
    assert.equal(tbl.col("d17_one").toFloat64Array()[0], 1);
    assert.equal(tbl.col("d17_neg_one").toFloat64Array()[0], -1);
    assert.equal(tbl.col("d18_s8_half").toFloat64Array()[0], 0.5);
    assert.equal(tbl.col("d18_point_one").toFloat64Array()[0], 0.1);
    assert.equal(tbl.col("d38_one").toFloat64Array()[0], 1);
    assert.equal(tbl.col("d38_exact").toFloat64Array()[0], 12.5);
    assert.equal(tbl.col("d38_neg_exact").toFloat64Array()[0], -12.5);
    assert.equal(tbl.col("d38_max_safe").toFloat64Array()[0], 9007199254740991);
    assert.equal(tbl.col("d76_tiny").toFloat64Array()[0], 1e-30);
    assert.equal(tbl.col("d76_exact").toFloat64Array()[0], 123.45);
    const nullDec = tbl.col("d18_null").toFloat64Array();
    assert.ok(Number.isNaN(nullDec[0]!));
    assert.equal(nullDec[1], 0.5);

    for (const lossyCol of ["d18_lossy", "d18_neg_lossy", "d17_lossy", "d38_one_lossy", "d38_past_safe", "d38_big"]) {
      assert.throws(() => tbl.col(lossyCol).toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY", lossyCol);
    }
    assert.equal(tbl.col("d18_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], 0.5);
    assert.equal(tbl.col("d18_neg_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], -0.5);
    assert.equal(tbl.col("d17_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], 1);
    assert.equal(tbl.col("d38_one_lossy").toFloat64Array({ allowPrecisionLoss: true })[0], 1);
    assert.equal(tbl.col("d38_past_safe").toFloat64Array({ allowPrecisionLoss: true })[0], 9007199254740992);
    assert.equal(tbl.col("d38_big").toFloat64Array({ allowPrecisionLoss: true })[0], Number("12345678901234567890.123456789012345678"));
  }

  // 5. Direct unit tests for nested dictionaries, -1 sentinel codes, dictionary-backed Decimals, SimpleAggregateFunction, non-numeric storage, and scale > 308.
  const unitTbl = new TableImpl(3, [
    {
      info: { name: "nested_dict", typeText: "LowCardinality(Int32)", dtype: { kind: "lowCardinality", inner: { kind: "int", bits: 32, signed: true } } },
      length: 3,
      nullCount: 0,
      storage: {
        kind: "dictionary",
        codes: new Int8Array([1, -1, 0]),
        dictionary: {
          kind: "dictionary",
          codes: new Int16Array([2, 0]),
          dictionary: { kind: "int32", values: new Int32Array([10, 20, 30]) },
        },
      },
      readValue: () => 0,
    },
    {
      info: { name: "dict_dec", typeText: "LowCardinality(Decimal(18, 18))", dtype: { kind: "lowCardinality", inner: { kind: "decimal", precision: 18, scale: 18 } } },
      length: 2,
      nullCount: 0,
      storage: {
        kind: "dictionary",
        codes: new Int8Array([0, 1]),
        dictionary: { kind: "int64", values: new BigInt64Array([1_000_000_000_000_000_000n, 1_000_000_000_000_000_001n]) },
      },
      readValue: (r) => new DecimalValueImpl(r === 0 ? 1_000_000_000_000_000_000n : 1_000_000_000_000_000_001n, 18),
    },
    {
      info: {
        name: "saf_lc",
        typeText: "SimpleAggregateFunction(anyLast, LowCardinality(Nullable(Int64)))",
        dtype: { kind: "simpleAggregateFunction", fn: "anyLast", inner: { kind: "lowCardinality", inner: { kind: "nullable", inner: { kind: "int", bits: 64, signed: true } } } },
      },
      length: 3,
      nullCount: 1,
      validity: new Uint8Array([0b101]),
      storage: { kind: "dictionary", codes: new Int8Array([0, -1, 1]), dictionary: { kind: "int64", values: new BigInt64Array([-7n, 99n]) } },
      readValue: (r) => (r === 0 ? -7n : r === 2 ? 99n : null),
    },
    {
      info: { name: "bad_dict", typeText: "LowCardinality(Int32)", dtype: { kind: "lowCardinality", inner: { kind: "int", bits: 32, signed: true } } },
      length: 1,
      nullCount: 0,
      storage: { kind: "dictionary", codes: new Int8Array([0]), dictionary: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([65]) } },
      readValue: () => 0,
    },
    {
      info: { name: "huge_scale", typeText: "Decimal(400, 310)", dtype: { kind: "decimal", precision: 400, scale: 310 } },
      length: 2,
      nullCount: 0,
      storage: {
        kind: "wide",
        limbs: (() => {
          const out = new BigUint64Array(8);
          out[0] = 10n; // 10 * 10^-310 = 1e-309 (subnormal; 10 ** 310 would overflow to Infinity)
          out[4] = 0n;
          return out;
        })(),
        limbsPerValue: 4,
        signed: true,
      },
      readValue: () => new DecimalValueImpl(10n, 310),
    },
  ], META);

  const nestedF64 = unitTbl.col("nested_dict").toFloat64Array();
  assert.equal(nestedF64[0], 10);
  assert.ok(Number.isNaN(nestedF64[1]!));
  assert.equal(nestedF64[2], 30);

  assert.throws(() => unitTbl.col("dict_dec").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-CODEC-LOSSY");
  assert.deepEqual(Array.from(unitTbl.col("dict_dec").toFloat64Array({ allowPrecisionLoss: true })), [1, 1]);

  const safF64 = unitTbl.col("saf_lc").toFloat64Array();
  assert.equal(safF64[0], -7);
  assert.ok(Number.isNaN(safF64[1]!));
  assert.equal(safF64[2], 99);

  assert.throws(() => unitTbl.col("bad_dict").toFloat64Array(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.deepEqual(Array.from(unitTbl.col("huge_scale").toFloat64Array()), [1e-309, 0]);
});

test("L4, L5 [fixture]: Table.toArrow() round-trips locally-built IPv4, IPv6, Enum8, Enum16, FixedString(N), UUID, Nullable, and LowCardinality tables (#653 H-02)", async () => {
  const { fromArrow, fromCsv, fromJson, fromNdjson, fromRows } = await import("../src/io.ts");
  const { toLocal } = await import("../src/local.ts");
  const { SLICE } = await import("../src/result.ts");

  const schema = {
    ip4: t.IPv4,
    nip4: t.Nullable(t.IPv4),
    lc_ip4: t.LowCardinality(t.IPv4),
    lc_nip4: t.LowCardinality(t.Nullable(t.IPv4)),
    ip6: t.IPv6,
    nip6: t.Nullable(t.IPv6),
    lc_ip6: t.LowCardinality(t.IPv6),
    lc_nip6: t.LowCardinality(t.Nullable(t.IPv6)),
    e8: t.Enum8({ a: -2, "it's, b": 0, "c)": 100 }),
    ne8: t.Nullable(t.Enum8("open", "closed")),
    e16: t.Enum16({ lo: -1000, hi: 1000 }),
    ne16: t.Nullable(t.Enum16({ x: -500, y: 500 })),
    fs: t.FixedString(4),
    nfs: t.Nullable(t.FixedString(4)),
    lc_fs: t.LowCardinality(t.FixedString(4)),
    lc_nfs: t.LowCardinality(t.Nullable(t.FixedString(4))),
    fs1: t.FixedString(1),
    u: t.UUID,
    nu: t.Nullable(t.UUID),
    lc_u: t.LowCardinality(t.UUID),
    lc_nu: t.LowCardinality(t.Nullable(t.UUID)),
  } as const;

  const inputRows = [
    {
      ip4: "127.0.0.1",
      nip4: null,
      lc_ip4: "127.0.0.1",
      lc_nip4: null,
      ip6: "2001:0db8:0000:0000:0000:0000:0000:0001",
      nip6: null,
      lc_ip6: "::1",
      lc_nip6: null,
      e8: "a",
      ne8: null,
      e16: "lo",
      ne16: null,
      fs: "a",
      nfs: null,
      lc_fs: "a",
      lc_nfs: null,
      fs1: "",
      u: "550e8400-e29b-41d4-a716-446655440000",
      nu: null,
      lc_u: "550e8400-e29b-41d4-a716-446655440000",
      lc_nu: null,
    },
    {
      ip4: "0.0.0.0",
      nip4: "192.168.1.10",
      lc_ip4: "255.255.255.255",
      lc_nip4: "10.0.0.2",
      ip6: "::ffff:192.0.2.1",
      nip6: "::",
      lc_ip6: "2001:db8::",
      lc_nip6: "fe80::1",
      e8: "it's, b",
      ne8: "open",
      e16: "hi",
      ne16: "x",
      fs: "bc",
      nfs: "é",
      lc_fs: "wxyz",
      lc_nfs: "a\0b",
      fs1: "q",
      u: "6BA7B810-9DAD-11D1-80B4-00C04FD430C8",
      nu: "01020304-0506-0708-090a-0b0c0d0e0f10",
      lc_u: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      lc_nu: "01020304-0506-0708-090a-0b0c0d0e0f10",
    },
    {
      ip4: "255.255.255.255",
      nip4: "127.0.0.1",
      lc_ip4: "127.0.0.1",
      lc_nip4: "10.0.0.2",
      ip6: "2001:db8:1:2:3:4:5:6",
      nip6: "2001:db8::8a2e:370:7334",
      lc_ip6: "::1",
      lc_nip6: "fe80::1",
      e8: "c)",
      ne8: "closed",
      e16: "lo",
      ne16: "y",
      fs: "wxyz",
      nfs: "",
      lc_fs: "a",
      lc_nfs: "z",
      fs1: "\0",
      u: "ffffffff-ffff-ffff-ffff-ffffffffffff",
      nu: "550e8400-e29b-41d4-a716-446655440000",
      lc_u: "550e8400-e29b-41d4-a716-446655440000",
      lc_nu: null,
    },
  ];

  // 1. fromRows -> toArrow -> fromArrow
  const tbl = fromRows(inputRows, { columns: schema });
  assert.equal(tbl.col("ip4").storage.kind, "uint32");
  assert.equal(tbl.col("ip6").storage.kind, "wide");
  assert.equal(tbl.col("e8").storage.kind, "int8");
  assert.equal(tbl.col("e16").storage.kind, "int16");
  assert.equal(tbl.col("u").storage.kind, "wide");

  const rtRows = fromArrow(tbl.toArrow());
  assertTablesEqual("fromRows->toArrow->fromArrow", tbl, rtRows, true);
  assert.deepEqual(rtRows.col("ip4").toArray(), ["127.0.0.1", "0.0.0.0", "255.255.255.255"]);
  assert.deepEqual(rtRows.col("nip4").toArray(), [null, "192.168.1.10", "127.0.0.1"]);
  assert.deepEqual(rtRows.col("lc_ip4").toArray(), ["127.0.0.1", "255.255.255.255", "127.0.0.1"]);
  assert.deepEqual(rtRows.col("lc_nip4").toArray(), [null, "10.0.0.2", "10.0.0.2"]);
  assert.deepEqual(rtRows.col("ip6").toArray(), ["2001:db8::1", "::ffff:192.0.2.1", "2001:db8:1:2:3:4:5:6"]);
  assert.deepEqual(rtRows.col("nip6").toArray(), [null, "::", "2001:db8::8a2e:370:7334"]);
  assert.deepEqual(rtRows.col("lc_ip6").toArray(), ["::1", "2001:db8::", "::1"]);
  assert.deepEqual(rtRows.col("lc_nip6").toArray(), [null, "fe80::1", "fe80::1"]);
  assert.deepEqual(rtRows.col("e8").toArray(), ["a", "it's, b", "c)"]);
  assert.deepEqual(rtRows.col("ne8").toArray(), [null, "open", "closed"]);
  assert.deepEqual(rtRows.col("e16").toArray(), ["lo", "hi", "lo"]);
  assert.deepEqual(rtRows.col("ne16").toArray(), [null, "x", "y"]);
  assert.deepEqual(rtRows.col("fs").toArray(), ["a\0\0\0", "bc\0\0", "wxyz"]);
  assert.deepEqual(rtRows.col("nfs").toArray(), [null, "é\0\0", "\0\0\0\0"]);
  assert.deepEqual(rtRows.col("lc_fs").toArray(), ["a\0\0\0", "wxyz", "a\0\0\0"]);
  assert.deepEqual(rtRows.col("lc_nfs").toArray(), [null, "a\0b\0", "z\0\0\0"]);
  assert.deepEqual(rtRows.col("fs1").toArray(), ["\0", "q", "\0"]);
  assert.deepEqual(rtRows.col("u").toArray(), [
    "550e8400-e29b-41d4-a716-446655440000",
    "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ]);
  assert.deepEqual(rtRows.col("lc_nu").toArray(), [null, "01020304-0506-0708-090a-0b0c0d0e0f10", null]);

  // 2. toLocal -> toArrow -> fromArrow (both direct toLocal(rows) and filtered/sorted LocalFrame)
  const localDirect = fromArrow(toLocal(inputRows, schema).toArrow());
  assertTablesEqual("toLocal(rows)->toArrow->fromArrow", tbl, localDirect, true);
  const localQuery = toLocal(tbl).filter((r) => r.e8.ne("it's, b")).sortBy("ip4");
  const localCollected = localQuery.collect();
  const localRt = fromArrow(localQuery.toArrow());
  assertTablesEqual("toLocal(tbl).filter.sortBy->toArrow->fromArrow", localCollected, localRt, true);

  // 3. fromCsv / fromJson / fromNdjson -> toArrow -> fromArrow
  const csvSchema = { ip4: t.IPv4, ip6: t.IPv6, e8: t.Enum8("a", "b"), fs: t.FixedString(4), lc_ip4: t.LowCardinality(t.IPv4) } as const;
  const fromCsvTbl = fromCsv("ip4,ip6,e8,fs,lc_ip4\n127.0.0.1,2001:db8::1,a,hi,10.0.0.1\n192.0.2.5,::1,b,xy,127.0.0.1", { columns: csvSchema });
  assertTablesEqual("fromCsv->toArrow->fromArrow", fromCsvTbl, fromArrow(fromCsvTbl.toArrow()), true);
  const fromJsonTbl = fromJson(JSON.stringify(inputRows), { columns: schema });
  assertTablesEqual("fromJson->toArrow->fromArrow", tbl, fromArrow(fromJsonTbl.toArrow()), true);
  const fromNdjsonTbl = fromNdjson(inputRows.map((r) => JSON.stringify(r)).join("\n"), { columns: schema });
  assertTablesEqual("fromNdjson->toArrow->fromArrow", tbl, fromArrow(fromNdjsonTbl.toArrow()), true);

  // 4. Empty (0-row) table & SLICE prefix table round-trip
  const emptyTbl = fromRows([], { columns: schema });
  assertTablesEqual("empty->toArrow->fromArrow", emptyTbl, fromArrow(emptyTbl.toArrow()), true);
  const slicedTbl = (tbl as unknown as Record<symbol, (n: number) => TableImpl>)[SLICE]!(2) as unknown as AnyTable;
  assertTablesEqual("sliced->toArrow->fromArrow", slicedTbl, fromArrow(slicedTbl.toArrow()), true);

  // 5. Defensive encodeStorage() fallback when TableImpl holds utf8 storage for IPv4/IPv6/Enum/FixedString/UUID (incl. dictionary)
  const encUtf8 = (items: readonly string[]) => {
    const te = new TextEncoder();
    const parts = items.map((s) => te.encode(s));
    const offsets = new Int32Array(items.length + 1);
    let total = 0;
    for (let i = 0; i < parts.length; i++) {
      offsets[i] = total;
      total += parts[i]!.length;
    }
    offsets[items.length] = total;
    const bytes = new Uint8Array(total);
    for (let i = 0; i < parts.length; i++) bytes.set(parts[i]!, offsets[i]!);
    return { kind: "utf8" as const, offsets, bytes };
  };
  const legacyTbl = new TableImpl(2, [
    {
      info: { name: "ip4", typeText: "IPv4", dtype: { kind: "ipv4" } },
      length: 2, nullCount: 0, storage: encUtf8(["127.0.0.1", "10.0.0.5"]),
      readValue: (r) => (r === 0 ? "127.0.0.1" : "10.0.0.5"),
    },
    {
      info: { name: "ip6", typeText: "IPv6", dtype: { kind: "ipv6" } },
      length: 2, nullCount: 0, storage: encUtf8(["2001:db8::1", "::ffff:192.0.2.1"]),
      readValue: (r) => (r === 0 ? "2001:db8::1" : "::ffff:192.0.2.1"),
    },
    {
      info: { name: "e8", typeText: "Enum8('a' = -2, 'b' = 5)", dtype: { kind: "enum", bits: 8, members: [["a", -2], ["b", 5]] } },
      length: 2, nullCount: 0, storage: encUtf8(["a", "b"]),
      readValue: (r) => (r === 0 ? "a" : "b"),
    },
    {
      info: { name: "fs", typeText: "FixedString(4)", dtype: { kind: "string", fixed: 4 } },
      length: 2, nullCount: 0, storage: encUtf8(["a", "bc"]),
      readValue: (r) => (r === 0 ? "a\0\0\0" : "bc\0\0"),
    },
    {
      info: { name: "lc_u", typeText: "LowCardinality(UUID)", dtype: { kind: "lowCardinality", inner: { kind: "uuid" } } },
      length: 2, nullCount: 0,
      storage: { kind: "dictionary", codes: new Int8Array([0, 1]), dictionary: encUtf8(["550e8400-e29b-41d4-a716-446655440000", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"]) },
      readValue: (r) => (r === 0 ? "550e8400-e29b-41d4-a716-446655440000" : "6ba7b810-9dad-11d1-80b4-00c04fd430c8"),
    },
  ], META);
  const legacyRt = decodeArrowStream(legacyTbl.toArrow(), META);
  assertTablesEqual("legacy-utf8-storage->toArrow->decode", legacyTbl as unknown as AnyTable, legacyRt, true);
});

test("L4, L5 [fixture]: Table.toArrow() preserves LowCardinality(UUID), LowCardinality(Nullable(UUID)), and other LowCardinality(T) dictionary values from ClickHouse (#653 H-03)", async () => {
  const lcSql = `
    SELECT
      toLowCardinality(reinterpretAsUUID(concat(reinterpretAsString(cityHash64(number % 5, 11)), reinterpretAsString(cityHash64(number % 5, 12))))) AS lc_uuid,
      toLowCardinality(if(number % 3 = 0, CAST(NULL AS Nullable(UUID)), reinterpretAsUUID(concat(reinterpretAsString(cityHash64(number % 7, 13)), reinterpretAsString(cityHash64(number % 7, 14)))))) AS lc_nuuid,
      toLowCardinality(CAST(NULL AS Nullable(UUID))) AS lc_all_null_uuid,
      toLowCardinality(toIPv4(toUInt32(cityHash64(number % 5, 15)))) AS lc_ip4,
      toLowCardinality(if(number % 4 = 0, NULL, toIPv4(toUInt32(cityHash64(number % 5, 16))))) AS lc_nip4,
      toLowCardinality(toIPv6(concat('2001:db8::', lower(hex(toUInt16(cityHash64(number % 5, 17))))))) AS lc_ip6,
      toLowCardinality(if(number % 4 = 0, NULL, toIPv6(concat('fe80::', lower(hex(toUInt16(cityHash64(number % 5, 18)))))))) AS lc_nip6,
      toLowCardinality(toFixedString(substring(toString(cityHash64(number % 5, 19)), 1, number % 5), 4)) AS lc_fs,
      toLowCardinality(if(number % 3 = 0, NULL, toFixedString(substring(toString(cityHash64(number % 5, 20)), 1, 2), 4))) AS lc_nfs,
      toLowCardinality(toDate(19000 + (number % 5))) AS lc_date,
      toLowCardinality(toDate32(toInt32(number % 5) * 100 - 1000)) AS lc_date32,
      toLowCardinality(toDateTime(1700000000 + (number % 5) * 60, 'UTC')) AS lc_dt
    FROM numbers(25)
  `;

  // 1. Multi-batch and single-batch with dictionary=1, plus dictionary=0 and 0-row table.
  for (const rowCount of [25, 0]) {
    const q = lcSql.replace("numbers(25)", `numbers(${rowCount})`);
    const rbTbl = decodeRowBinary(await runner.queryBytes(q, "RowBinaryWithNamesAndTypes"), META);
    for (const [label, settings] of [
      ["dict_multibatch", { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1", max_block_size: "6" }],
      ["dict_single", { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1" }],
      ["no_dict", { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "0" }],
    ] as const) {
      const arBytes = await runner.queryBytes(q, "ArrowStream", {}, settings);
      const arTbl = decodeArrowStream(arBytes, META, rbTbl.columns);
      if (label !== "no_dict") {
        assert.equal(arTbl.col("lc_uuid").storage.kind, "dictionary", `${label} lc_uuid dictionary storage`);
        assert.equal(arTbl.col("lc_nuuid").storage.kind, "dictionary", `${label} lc_nuuid dictionary storage`);
      }
      assertTablesEqual(`lc/${rowCount}/${label}`, rbTbl, arTbl, true);
      const rtTbl = decodeArrowStream(arTbl.toArrow(), META);
      assertTablesEqual(`lc/${rowCount}/${label}/toArrow`, rbTbl, rtTbl, true);
      if (rowCount > 0) {
        for (let r = 0; r < rowCount; r++) {
          assert.notEqual(rtTbl.col("lc_uuid").get(r), "00000000-0000-0000-0000-000000000000", `${label} row ${r} must not be zeroed`);
          if (r % 3 !== 0) {
            assert.notEqual(rtTbl.col("lc_nuuid").get(r), "00000000-0000-0000-0000-000000000000", `${label} nullable row ${r} must not be zeroed`);
          }
        }
      }
    }
  }

  // 2. Streaming createArrowBatchDecoder with delta dictionaries on LowCardinality(UUID) -> batch.toArrow().
  const deltaBytes = await runner.queryBytes(lcSql, "ArrowStream", {}, {
    output_format_arrow_compression_method: "none",
    output_format_arrow_low_cardinality_as_dictionary: "1",
    max_block_size: "5",
  });
  const rbFull = decodeRowBinary(await runner.queryBytes(lcSql, "RowBinaryWithNamesAndTypes"), META);
  const streamDec = createArrowBatchDecoder(META, rbFull.columns);
  const streamed: Table[] = [];
  for (let off = 0; off < deltaBytes.byteLength; off += 64) {
    streamed.push(...streamDec.push(deltaBytes.subarray(off, Math.min(off + 64, deltaBytes.byteLength))));
  }
  streamDec.finish();
  assert.ok(streamed.length >= 2);
  let rowOff = 0;
  for (const batch of streamed) {
    const rtBatch = decodeArrowStream(batch.toArrow(), META);
    assertTablesEqual(`streamed-lc-batch-${rowOff}`, batch, rtBatch, true);
    for (let r = 0; r < batch.numRows; r++, rowOff++) {
      assert.equal(rtBatch.col("lc_uuid").get(r), rbFull.col("lc_uuid").get(rowOff));
      assert.equal(rtBatch.col("lc_nuuid").get(r), rbFull.col("lc_nuuid").get(rowOff));
    }
  }
  assert.equal(rowOff, 25);

  // 3. Dictionary-encoded Enum8, Decimal(18, 4), and DateTime64(2, 'UTC') via Table.toArrow() round-trip.
  const { Type, TimeUnit, tableToIPC } = await import("@uwdata/flechette");
  const enumDictType = {
    typeId: Type.Dictionary, id: 0,
    dictionary: { typeId: Type.Int, bitWidth: 8, signed: true },
    indices: { typeId: Type.Int, bitWidth: 8, signed: true },
    ordered: false,
  };
  const decDictType = {
    typeId: Type.Dictionary, id: 1,
    dictionary: { typeId: Type.Decimal, precision: 18, scale: 4, bitWidth: 128 },
    indices: { typeId: Type.Int, bitWidth: 8, signed: true },
    ordered: false,
  };
  const tsDictType = {
    typeId: Type.Dictionary, id: 2,
    dictionary: { typeId: Type.Timestamp, unit: TimeUnit.MILLISECOND, timezone: "UTC" },
    indices: { typeId: Type.Int, bitWidth: 8, signed: true },
    ordered: false,
  };
  const decLimbs = new BigUint64Array(4);
  decLimbs[0] = 123450n; decLimbs[1] = 0n;
  const negDec = BigInt.asUintN(128, -50000n);
  decLimbs[2] = BigInt.asUintN(64, negDec); decLimbs[3] = negDec >> 64n;
  const customDictIpc = tableToIPC({
    schema: {
      fields: [
        { name: "e", type: enumDictType, nullable: false, metadata: new Map([["chdf:type", "LowCardinality(Enum8('a' = -2, 'b' = 7))"]]) },
        { name: "d", type: decDictType, nullable: false, metadata: new Map([["chdf:type", "LowCardinality(Decimal(18, 4))"]]) },
        { name: "ts", type: tsDictType, nullable: false, metadata: new Map([["chdf:type", "LowCardinality(DateTime64(2, 'UTC'))"]]) },
      ],
      metadata: null,
    },
    children: [
      {
        type: enumDictType,
        data: [{
          type: enumDictType, length: 2, nullCount: 0, validity: new Uint8Array(0), values: new Int8Array([0, 1]),
          dictionary: { type: enumDictType.dictionary, data: [{ type: enumDictType.dictionary, length: 2, nullCount: 0, validity: new Uint8Array(0), values: new Int8Array([-2, 7]) }] },
        }],
      },
      {
        type: decDictType,
        data: [{
          type: decDictType, length: 2, nullCount: 0, validity: new Uint8Array(0), values: new Int8Array([0, 1]),
          dictionary: { type: decDictType.dictionary, data: [{ type: decDictType.dictionary, length: 2, nullCount: 0, validity: new Uint8Array(0), values: decLimbs }] },
        }],
      },
      {
        type: tsDictType,
        data: [{
          type: tsDictType, length: 2, nullCount: 0, validity: new Uint8Array(0), values: new Int8Array([0, 1]),
          dictionary: { type: tsDictType.dictionary, data: [{ type: tsDictType.dictionary, length: 2, nullCount: 0, validity: new Uint8Array(0), values: new BigInt64Array([1_700_000_000_120n, 1_700_000_001_340n]) }] },
        }],
      },
    ],
  } as any, { format: "stream" })!;
  const customDecoded = decodeArrowStream(customDictIpc, META);
  const customRt = decodeArrowStream(customDecoded.toArrow(), META);
  assertTablesEqual("custom-dict->toArrow->decode", customDecoded, customRt, true);
  assert.deepEqual(customRt.col("e").toArray(), ["a", "b"]);
  assert.deepEqual(customRt.col("d").toArray().map(String), ["12.3450", "-5.0000"]);
  assert.deepEqual(customRt.col("ts").toArray().map(String), ["2023-11-14T22:13:20.12Z", "2023-11-14T22:13:21.34Z"]);
});

test("L4, L5 [fixture]: decodeArrowBatches() accurately decodes sliced Arrow IPC List, LargeList, and Map batches with offsets[0] > 0 (#653 H-04)", async () => {
  const { Type, tableToIPC } = await import("@uwdata/flechette");
  const EMPTY = new Uint8Array(0);
  const te = new TextEncoder();

  const makeUtf8Batch = (strings: readonly string[], validity?: Uint8Array, nullCount = 0) => {
    const parts = strings.map((s) => te.encode(s));
    const offsets = new Int32Array(strings.length + 1);
    let total = 0;
    for (let i = 0; i < parts.length; i++) {
      offsets[i] = total;
      total += parts[i]!.length;
    }
    offsets[strings.length] = total;
    const values = new Uint8Array(total);
    for (let i = 0; i < parts.length; i++) values.set(parts[i]!, offsets[i]!);
    return { type: { typeId: Type.Utf8 }, length: strings.length, nullCount, validity: validity ?? EMPTY, offsets, values };
  };

  const int32Type = { typeId: Type.Int, bitWidth: 32, signed: true };
  const utf8Type = { typeId: Type.Utf8 };
  const boolType = { typeId: Type.Bool };
  const fs4Type = { typeId: Type.FixedSizeBinary, stride: 4 };
  const dec128Type = { typeId: Type.Decimal, precision: 18, scale: 2, bitWidth: 128 };
  const dictStrType = {
    typeId: Type.Dictionary, id: 0,
    dictionary: utf8Type,
    indices: { typeId: Type.Int, bitWidth: 8, signed: true },
    ordered: false,
  };
  const structType = {
    typeId: Type.Struct,
    children: [
      { name: "a", type: int32Type, nullable: false, metadata: null },
      { name: "b", type: utf8Type, nullable: true, metadata: null },
    ],
  };

  const listOf = (itemType: any, itemNullable = false) => ({
    typeId: Type.List,
    children: [{ name: "item", type: itemType, nullable: itemNullable, metadata: null }],
  });
  const largeListOf = (itemType: any, itemNullable = false) => ({
    typeId: Type.LargeList,
    children: [{ name: "item", type: itemType, nullable: itemNullable, metadata: null }],
  });
  const mapOf = (keyType: any, valType: any, valNullable = false) => ({
    typeId: Type.Map,
    keysSorted: false,
    children: [{
      name: "entries",
      type: {
        typeId: Type.Struct,
        children: [
          { name: "key", type: keyType, nullable: false, metadata: null },
          { name: "value", type: valType, nullable: valNullable, metadata: null },
        ],
      },
      nullable: false,
      metadata: null,
    }],
  });

  // 1. Single-batch sliced List (various child types + non-byte-aligned Bool/Nullable offsets), LargeList, and Map.
  const listIntType = listOf(int32Type);
  const listNullIntType = listOf(int32Type, true);
  const listBoolType = listOf(boolType);
  const listStrType = listOf(utf8Type);
  const listFsType = listOf(fs4Type);
  const listDecType = listOf(dec128Type);
  const listDictType = listOf(dictStrType);
  const listStructType = listOf(structType);
  const largeListIntType = largeListOf(int32Type);
  const mapStrIntType = mapOf(utf8Type, int32Type, true);

  // Bool child with 11 bits: [F, T, F, T, F, T, T, F, T, F, T] -> sliced [3, 9) = [T, F, T, T, F, T]
  const boolBits = new Uint8Array([0b01101010, 0b00000101]);
  // Nullable Int32 child with 10 elements: valid bits [0, 1, 0, 1, 0, 1, 1, 0, 1, 0] -> sliced [3, 8) = [30, null, 50, 60, null]
  const nullIntValid = new Uint8Array([0b01101010, 0b00000001]);
  const decBuf = new BigUint64Array(10); // 5 Decimal(18, 2): 100, 200, 300, 400, 500
  for (let i = 0; i < 5; i++) decBuf[i * 2] = BigInt((i + 1) * 100);
  const dictValues = makeUtf8Batch(["d0", "d1", "d2"]);
  const mapValValid = new Uint8Array([0b010110]); // 6 entries: valid at 1, 2, 4; null at 0, 3, 5 -> slice [2, 5) = valid, null, valid

  const singleSlicedIpc = tableToIPC({
    schema: {
      fields: [
        { name: "l_i32", type: listIntType, nullable: true, metadata: null },
        { name: "l_ni32", type: listNullIntType, nullable: false, metadata: null },
        { name: "l_bool", type: listBoolType, nullable: false, metadata: null },
        { name: "l_str", type: listStrType, nullable: false, metadata: null },
        { name: "l_fs", type: listFsType, nullable: false, metadata: null },
        { name: "l_dec", type: listDecType, nullable: false, metadata: null },
        { name: "l_dict", type: listDictType, nullable: false, metadata: null },
        { name: "l_struct", type: listStructType, nullable: false, metadata: null },
        { name: "ll_i32", type: largeListIntType, nullable: false, metadata: null },
        { name: "m_si", type: mapStrIntType, nullable: true, metadata: null },
      ],
      metadata: null,
    },
    children: [
      {
        // 3 rows: [30], null (with non-empty underlying span [3, 4)!), [50, 60] from child [10..80]
        type: listIntType,
        data: [{
          type: listIntType, length: 3, nullCount: 1, validity: new Uint8Array([0b101]),
          offsets: new Int32Array([2, 3, 4, 6]),
          children: [{ type: int32Type, length: 8, nullCount: 0, validity: EMPTY, values: new Int32Array([10, 20, 30, 40, 50, 60, 70, 80]) }],
        }],
      },
      {
        // Sliced at non-byte-aligned startOff = 3, endOff = 8
        type: listNullIntType,
        data: [{
          type: listNullIntType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([3, 5, 5, 8]),
          children: [{ type: int32Type, length: 10, nullCount: 5, validity: nullIntValid, values: new Int32Array([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]) }],
        }],
      },
      {
        // Bool child sliced at non-byte-aligned startOff = 3, endOff = 9
        type: listBoolType,
        data: [{
          type: listBoolType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([3, 5, 6, 9]),
          children: [{ type: boolType, length: 11, nullCount: 0, validity: EMPTY, values: boolBits }],
        }],
      },
      {
        // Utf8 child sliced [2, 5)
        type: listStrType,
        data: [{
          type: listStrType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([2, 3, 5, 5]),
          children: [makeUtf8Batch(["skip0", "skip1", "alpha", "beta", "gamma", "skip5"])],
        }],
      },
      {
        // FixedSizeBinary(4) child sliced [1, 4)
        type: listFsType,
        data: [{
          type: listFsType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([1, 2, 4, 4]),
          children: [{ type: fs4Type, length: 5, nullCount: 0, validity: EMPTY, values: te.encode("0000aaaaBBBBcccc9999") }],
        }],
      },
      {
        // Decimal128 child sliced [2, 4)
        type: listDecType,
        data: [{
          type: listDecType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([2, 3, 4, 4]),
          children: [{ type: dec128Type, length: 5, nullCount: 0, validity: EMPTY, values: decBuf }],
        }],
      },
      {
        // Dictionary child sliced [2, 5)
        type: listDictType,
        data: [{
          type: listDictType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([2, 4, 5, 5]),
          children: [{
            type: dictStrType, length: 6, nullCount: 0, validity: EMPTY, values: new Int8Array([0, 0, 2, 1, 0, 2]),
            dictionary: { type: utf8Type, data: [dictValues] },
          }],
        }],
      },
      {
        // Struct child sliced [1, 4) with nullable nested field
        type: listStructType,
        data: [{
          type: listStructType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([1, 3, 4, 4]),
          children: [{
            type: structType, length: 5, nullCount: 0, validity: EMPTY,
            children: [
              { type: int32Type, length: 5, nullCount: 0, validity: EMPTY, values: new Int32Array([0, 1, 2, 3, 4]) },
              makeUtf8Batch(["s0", "s1", "s2", "s3", "s4"], new Uint8Array([0b11011]), 1), // index 2 is null
            ],
          }],
        }],
      },
      {
        // LargeList with 64-bit offsets starting at 2n
        type: largeListIntType,
        data: [{
          type: largeListIntType, length: 3, nullCount: 0, validity: EMPTY,
          offsets: new BigInt64Array([2n, 4n, 4n, 6n]),
          children: [{ type: int32Type, length: 7, nullCount: 0, validity: EMPTY, values: new Int32Array([0, 1, 200, 300, 400, 500, 600]) }],
        }],
      },
      {
        // Nullable Map with offsets [2, 4, 4, 5] over 6 entries (row 1 is null)
        type: mapStrIntType,
        data: [{
          type: mapStrIntType, length: 3, nullCount: 1, validity: new Uint8Array([0b101]),
          offsets: new Int32Array([2, 4, 4, 5]),
          children: [{
            type: mapStrIntType.children[0]!.type, length: 6, nullCount: 0, validity: EMPTY,
            children: [
              makeUtf8Batch(["k0", "k1", "k2", "k3", "k4", "k5"]),
              { type: int32Type, length: 6, nullCount: 3, validity: mapValValid, values: new Int32Array([0, 10, 20, 30, 40, 50]) },
            ],
          }],
        }],
      },
    ],
  } as any, { format: "stream" })!;

  const sDec = decodeArrowStream(singleSlicedIpc, META);
  assert.deepEqual(sDec.col("l_i32").toArray(), [[30], null, [50, 60]]);
  assert.deepEqual(sDec.col("l_ni32").toArray(), [[30, null], [], [50, 60, null]]);
  assert.deepEqual(sDec.col("l_bool").toArray(), [[true, false], [true], [true, false, true]]);
  assert.deepEqual(sDec.col("l_str").toArray(), [["alpha"], ["beta", "gamma"], []]);
  assert.deepEqual(sDec.col("l_fs").toArray(), [["aaaa"], ["BBBB", "cccc"], []]);
  assert.deepEqual(sDec.col("l_dec").toArray().map((a: any) => a.map(String)), [["3.00"], ["4.00"], []]);
  assert.deepEqual(sDec.col("l_dict").toArray(), [["d2", "d1"], ["d0"], []]);
  assert.deepEqual(sDec.col("l_struct").toArray(), [[[1, "s1"], [2, null]], [[3, "s3"]], []]);
  assert.deepEqual(sDec.col("ll_i32").toArray(), [[200, 300], [], [400, 500]]);
  assert.deepEqual(sDec.col("m_si").get(0), new Map<string, number | null>([["k2", 20], ["k3", null]]));
  assert.equal(sDec.col("m_si").get(1), null);
  assert.deepEqual(sDec.col("m_si").get(2), new Map<string, number | null>([["k4", 40]]));

  // Round-trip through Table.toArrow()
  const sRt = decodeArrowStream(sDec.toArrow(), META);
  assertTablesEqual("sliced-single->toArrow->decode", sDec, sRt, true);

  // 2. Multi-batch stream mixing empty batch, all-empty-lists batch, prefix-slice, mid-slice, suffix-slice (List & Map).
  const mbMapType = mapOf(utf8Type, int32Type, false);
  const multiBatchIpc = tableToIPC({
    schema: {
      fields: [
        { name: "l", type: listIntType, nullable: false, metadata: null },
        { name: "m", type: mbMapType, nullable: false, metadata: null },
      ],
      metadata: null,
    },
    children: [
      {
        type: listIntType,
        data: [
          // Batch 0: empty batch (length 0)
          { type: listIntType, length: 0, nullCount: 0, validity: EMPTY, offsets: new Int32Array([2]), children: [{ type: int32Type, length: 4, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2, 3, 4]) }] },
          // Batch 1: all empty lists starting at offset 3
          { type: listIntType, length: 2, nullCount: 0, validity: EMPTY, offsets: new Int32Array([3, 3, 3]), children: [{ type: int32Type, length: 5, nullCount: 0, validity: EMPTY, values: new Int32Array([9, 9, 9, 9, 9]) }] },
          // Batch 2: prefix slice [0, 2) with trailing unused elements in child (child.length = 5)
          { type: listIntType, length: 1, nullCount: 0, validity: EMPTY, offsets: new Int32Array([0, 2]), children: [{ type: int32Type, length: 5, nullCount: 0, validity: EMPTY, values: new Int32Array([10, 20, 999, 999, 999]) }] },
          // Batch 3: mid slice [2, 5) of 7-elem child
          { type: listIntType, length: 2, nullCount: 0, validity: EMPTY, offsets: new Int32Array([2, 4, 5]), children: [{ type: int32Type, length: 7, nullCount: 0, validity: EMPTY, values: new Int32Array([-1, -2, 30, 40, 50, -3, -4]) }] },
          // Batch 4: suffix slice [1, 3) of 3-elem child
          { type: listIntType, length: 1, nullCount: 0, validity: EMPTY, offsets: new Int32Array([1, 3]), children: [{ type: int32Type, length: 3, nullCount: 0, validity: EMPTY, values: new Int32Array([-9, 60, 70]) }] },
        ],
      },
      {
        type: mbMapType,
        data: [
          { type: mbMapType, length: 0, nullCount: 0, validity: EMPTY, offsets: new Int32Array([1]), children: [{ type: mbMapType.children[0]!.type, length: 2, nullCount: 0, validity: EMPTY, children: [makeUtf8Batch(["x", "y"]), { type: int32Type, length: 2, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2]) }] }] },
          { type: mbMapType, length: 2, nullCount: 0, validity: EMPTY, offsets: new Int32Array([2, 2, 2]), children: [{ type: mbMapType.children[0]!.type, length: 4, nullCount: 0, validity: EMPTY, children: [makeUtf8Batch(["a", "b", "c", "d"]), { type: int32Type, length: 4, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2, 3, 4]) }] }] },
          { type: mbMapType, length: 1, nullCount: 0, validity: EMPTY, offsets: new Int32Array([0, 2]), children: [{ type: mbMapType.children[0]!.type, length: 4, nullCount: 0, validity: EMPTY, children: [makeUtf8Batch(["p0", "p1", "unused0", "unused1"]), { type: int32Type, length: 4, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2, 99, 99]) }] }] },
          { type: mbMapType, length: 2, nullCount: 0, validity: EMPTY, offsets: new Int32Array([2, 3, 5]), children: [{ type: mbMapType.children[0]!.type, length: 6, nullCount: 0, validity: EMPTY, children: [makeUtf8Batch(["u0", "u1", "m0", "m1", "m2", "u5"]), { type: int32Type, length: 6, nullCount: 0, validity: EMPTY, values: new Int32Array([0, 0, 3, 4, 5, 0]) }] }] },
          { type: mbMapType, length: 1, nullCount: 0, validity: EMPTY, offsets: new Int32Array([1, 2]), children: [{ type: mbMapType.children[0]!.type, length: 2, nullCount: 0, validity: EMPTY, children: [makeUtf8Batch(["u0", "s0"]), { type: int32Type, length: 2, nullCount: 0, validity: EMPTY, values: new Int32Array([0, 6]) }] }] },
        ],
      },
    ],
  } as any, { format: "stream" })!;

  const mbDec = decodeArrowStream(multiBatchIpc, META);
  assert.deepEqual(mbDec.col("l").toArray(), [[], [], [10, 20], [30, 40], [50], [60, 70]]);
  assert.deepEqual(mbDec.col("m").toArray(), [
    new Map(),
    new Map(),
    new Map([["p0", 1], ["p1", 2]]),
    new Map([["m0", 3]]),
    new Map([["m1", 4], ["m2", 5]]),
    new Map([["s0", 6]]),
  ]);

  // Streaming createArrowBatchDecoder over multi-batch sliced List & Map
  const mbStreamDec = createArrowBatchDecoder(META);
  const mbBatches: Table[] = [];
  for (let off = 0; off < multiBatchIpc.byteLength; off += 37) {
    mbBatches.push(...mbStreamDec.push(multiBatchIpc.subarray(off, Math.min(off + 37, multiBatchIpc.byteLength))));
  }
  mbStreamDec.finish();
  assert.deepEqual(mbBatches.flatMap((b) => b.col("l").toArray()), [[], [], [10, 20], [30, 40], [50], [60, 70]]);
  assert.deepEqual(mbBatches.flatMap((b) => b.col("m").toArray()), mbDec.col("m").toArray());

  // 3. Nested sliced List<List<Int32>>, List<Map<String, Int32>>, and Map<String, List<Nullable(Int32)>> (BOTH outer and inner sliced!).
  const listListType = listOf(listIntType);
  const listMapType = listOf(mbMapType);
  const mapListType = mapOf(utf8Type, listNullIntType, false);
  const nestedSlicedIpc = tableToIPC({
    schema: {
      fields: [
        { name: "ll", type: listListType, nullable: false, metadata: null },
        { name: "lm", type: listMapType, nullable: false, metadata: null },
        { name: "ml", type: mapListType, nullable: false, metadata: null },
      ],
      metadata: null,
    },
    children: [
      {
        // Outer offsets [1, 2, 4] -> inner [1..4) with inner offsets [10, 12, 13, 13, 15, 18] -> leaf [12..15) = 12, 13, 14
        type: listListType,
        data: [{
          type: listListType, length: 2, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([1, 2, 4]),
          children: [{
            type: listIntType, length: 5, nullCount: 0, validity: EMPTY,
            offsets: new Int32Array([10, 12, 13, 13, 15, 18]),
            children: [{ type: int32Type, length: 20, nullCount: 0, validity: EMPTY, values: Int32Array.from({ length: 20 }, (_, i) => i) }],
          }],
        }],
      },
      {
        // Outer offsets [1, 2, 4] -> inner maps [1..4) with inner offsets [2, 3, 5, 5, 7, 8] -> entries [3..7)
        type: listMapType,
        data: [{
          type: listMapType, length: 2, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([1, 2, 4]),
          children: [{
            type: mbMapType, length: 5, nullCount: 0, validity: EMPTY,
            offsets: new Int32Array([2, 3, 5, 5, 7, 8]),
            children: [{
              type: mbMapType.children[0]!.type, length: 8, nullCount: 0, validity: EMPTY,
              children: [
                makeUtf8Batch(["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7"]),
                { type: int32Type, length: 8, nullCount: 0, validity: EMPTY, values: new Int32Array([0, 1, 2, 30, 40, 50, 60, 7]) },
              ],
            }],
          }],
        }],
      },
      {
        // Outer Map offsets [2, 4, 5] -> entries [2..5) -> value List offsets [1, 3, 5, 7, 7, 10, 11] -> leaf [5..10)
        type: mapListType,
        data: [{
          type: mapListType, length: 2, nullCount: 0, validity: EMPTY,
          offsets: new Int32Array([2, 4, 5]),
          children: [{
            type: mapListType.children[0]!.type, length: 6, nullCount: 0, validity: EMPTY,
            children: [
              makeUtf8Batch(["skip0", "skip1", "a", "b", "c", "skip5"]),
              {
                type: listNullIntType, length: 6, nullCount: 0, validity: EMPTY,
                offsets: new Int32Array([1, 3, 5, 7, 7, 10, 11]),
                children: [{
                  type: int32Type, length: 12, nullCount: 2,
                  validity: new Uint8Array([0b10111111, 0b00001101]), // null at 6 and 9
                  values: Int32Array.from({ length: 12 }, (_, i) => i * 10),
                }],
              },
            ],
          }],
        }],
      },
    ],
  } as any, { format: "stream" })!;

  const nDec = decodeArrowStream(nestedSlicedIpc, META);
  assert.deepEqual(nDec.col("ll").toArray(), [[[12]], [[], [13, 14]]]);
  assert.deepEqual(nDec.col("lm").toArray(), [
    [new Map([["e3", 30], ["e4", 40]])],
    [new Map(), new Map([["e5", 50], ["e6", 60]])],
  ]);
  assert.deepEqual(nDec.col("ml").toArray(), [
    new Map([["a", [50, null]], ["b", []]]),
    new Map([["c", [70, 80, null]]]),
  ]);
  assertTablesEqual("nested-sliced->toArrow->decode", nDec, decodeArrowStream(nDec.toArrow(), META), true);

  // 4. Out-of-bounds and non-monotonic offsets fail cleanly with E-STREAM-TRUNCATED.
  const badOobList = tableToIPC({
    schema: { fields: [{ name: "l", type: listIntType, nullable: false, metadata: null }], metadata: null },
    children: [{
      type: listIntType,
      data: [{
        type: listIntType, length: 1, nullCount: 0, validity: EMPTY,
        offsets: new Int32Array([1, 9]),
        children: [{ type: int32Type, length: 3, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2, 3]) }],
      }],
    }],
  } as any, { format: "stream" })!;
  assert.throws(() => decodeArrowStream(badOobList, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");

  const badNonMonoMap = tableToIPC({
    schema: { fields: [{ name: "m", type: mbMapType, nullable: false, metadata: null }], metadata: null },
    children: [{
      type: mbMapType,
      data: [{
        type: mbMapType, length: 2, nullCount: 0, validity: EMPTY,
        offsets: new Int32Array([2, 1, 3]),
        children: [{
          type: mbMapType.children[0]!.type, length: 3, nullCount: 0, validity: EMPTY,
          children: [makeUtf8Batch(["a", "b", "c"]), { type: int32Type, length: 3, nullCount: 0, validity: EMPTY, values: new Int32Array([1, 2, 3]) }],
        }],
      }],
    }],
  } as any, { format: "stream" })!;
  assert.throws(() => decodeArrowStream(badNonMonoMap, META), (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED");
});

test("L4, L5 [fixture]: Table.toArrow() serializes top-level and nested t.JSON objects cleanly and bounds head()/slice() UTF-8 payloads (#702, decision 0229)", () => {
  const big = 9007199254740993n;
  const rows = [
    {
      id: 1,
      j: { a: 1, b: "x", big },
      arr_j: [{ c: 2 }, { d: "ok" }],
      map_j: new Map<string, unknown>([["m", { e: true }]]),
      tup_j: [{ f: 3 }, "tag"] as const,
      j_str: '{"pre":1}',
    },
    {
      id: 2,
      j: { nested: { z: [1, 2] } },
      arr_j: [],
      map_j: new Map<string, unknown>(),
      tup_j: [{ g: 4 }, "end"] as const,
      j_str: '{"pre":2}',
    },
  ];
  const schema = {
    id: t.Int32,
    j: t.JSON,
    arr_j: t.Array(t.JSON),
    map_j: t.Map(t.String, t.JSON),
    tup_j: t.Tuple(t.JSON, t.String),
    j_str: t.JSON,
  };

  for (const [label, tbl] of [
    ["fromRows", fromRows(rows as never, { columns: schema })],
    ["toLocal", toLocal(rows as never, schema as never).collect()],
  ] as const) {
    const ab = tbl.toArrow();
    const rt = fromArrow(ab);
    assert.equal(rt.numRows, 2, label);
    const out0 = rt.toSerializableRows()[0] as Record<string, any>;
    assert.deepEqual(JSON.parse(out0["j"]), { a: 1, b: "x", big: "9007199254740993" }, `${label} top-level j`);
    assert.deepEqual((out0["arr_j"] as string[]).map((s) => JSON.parse(s)), [{ c: 2 }, { d: "ok" }], `${label} Array(JSON)`);
    assert.deepEqual(JSON.parse(out0["map_j"]["m"]), { e: true }, `${label} Map(String, JSON)`);
    assert.deepEqual(JSON.parse(out0["tup_j"][0]), { f: 3 }, `${label} Tuple(JSON, String)`);
    assert.equal(out0["tup_j"][1], "tag", `${label} Tuple string element`);
    assert.equal(out0["j_str"], '{"pre":1}', `${label} pre-serialized JSON string`);
    assert.equal(new TextDecoder().decode(ab).includes("[object Object]"), false, `${label} no [object Object]`);
  }

  // Nullable(JSON) via toLocal() groupBy/agg also serializes cleanly with NULL preserved.
  const nLoc = toLocal(
    [
      { g: "hit", keep: true, j: { ok: 1 } },
      { g: "miss", keep: false, j: { no: 2 } },
    ],
    { g: t.String, keep: t.Bool, j: t.JSON },
  )
    .groupBy("g")
    .agg((r) => ({ nj: r.j.any().where(r.keep) }))
    .sortBy("g")
    .collect();
  const nRt = fromArrow(nLoc.toArrow()).toSerializableRows() as Record<string, any>[];
  assert.deepEqual(nRt, [
    { g: "hit", nj: '{"ok":1}' },
    { g: "miss", nj: null },
  ]);

  // UTF-8 byte isolation: head(1), slice(0, 1), head(0), slice(1, 2), and direct baseOff === 0 oversized storage.
  const secretTbl = fromRows(
    [
      { id: 1, s: "KEEP_FIRST" },
      { id: 2, s: "SECRET_SECOND_ROW" },
      { id: 3, s: "SECRET_THIRD_ROW" },
    ],
    { columns: { id: t.Int32, s: t.String } },
  );
  const td = new TextDecoder();
  const head1Bytes = secretTbl.head(1).toArrow();
  assert.equal(td.decode(head1Bytes).includes("KEEP_FIRST"), true);
  assert.equal(td.decode(head1Bytes).includes("SECRET_SECOND_ROW"), false);
  assert.equal(td.decode(head1Bytes).includes("SECRET_THIRD_ROW"), false);
  assert.deepEqual(fromArrow(head1Bytes).toSerializableRows(), [{ id: 1, s: "KEEP_FIRST" }]);

  const slice01Bytes = secretTbl.slice(0, 1).toArrow();
  assert.equal(td.decode(slice01Bytes).includes("SECRET_SECOND_ROW"), false);
  assert.equal(td.decode(slice01Bytes).includes("SECRET_THIRD_ROW"), false);

  const head0Bytes = secretTbl.head(0).toArrow();
  assert.equal(td.decode(head0Bytes).includes("KEEP_FIRST"), false);
  assert.equal(td.decode(head0Bytes).includes("SECRET_SECOND_ROW"), false);

  const slice12Bytes = secretTbl.slice(1, 2).toArrow();
  assert.equal(td.decode(slice12Bytes).includes("KEEP_FIRST"), false);
  assert.equal(td.decode(slice12Bytes).includes("SECRET_SECOND_ROW"), true);
  assert.equal(td.decode(slice12Bytes).includes("SECRET_THIRD_ROW"), false);
  assert.deepEqual(fromArrow(slice12Bytes).toSerializableRows(), [{ id: 2, s: "SECRET_SECOND_ROW" }]);

  // Direct TableImpl with baseOff === 0 and oversized offsets/bytes (simulating unsliced storage passed to encodeStorage).
  const rawBytes = new TextEncoder().encode("keepSECRET_OVER");
  const oversizedTbl = new TableImpl(
    1,
    [{
      info: { name: "s", typeText: "String", dtype: { kind: "string" } },
      length: 1,
      nullCount: 0,
      storage: { kind: "utf8", offsets: new Int32Array([0, 4, 15]), bytes: rawBytes },
      readValue: () => "keep",
    }],
    META,
  );
  const oversizedArrow = oversizedTbl.toArrow();
  assert.equal(td.decode(oversizedArrow).includes("keep"), true);
  assert.equal(td.decode(oversizedArrow).includes("SECRET_OVER"), false);
});

test("L4, L5, L10 [fixture]: Arrow IPC File encodeArrowFile/decodeArrowFile/readArrowFileMeta round-trip and clickhouse.opaque preservation (ADR 0245)", async () => {
  const arrowMod = await import("../src/arrow.ts");
  const { binary, tableFromArrays, tableToIPC } = await import("@uwdata/flechette");
  const src = fromRows(
    [
      { id: 1n, name: "alpha", note: "ok" as string | null, score: 1.5 },
      { id: 2n, name: "beta", note: null, score: 2.25 },
      { id: 3n, name: "gamma", note: "hi", score: 3.75 },
    ],
    { columns: { id: t.UInt64, name: t.String, note: t.Nullable(t.String), score: t.Float64 } },
  );

  // 1. encodeArrowFile emits ARROW1 header + trailing footer magic; matches arrowCodec.encodeFile
  const fileBytes = arrowMod.encodeArrowFile(src);
  assert.equal(new TextDecoder().decode(fileBytes.subarray(0, 6)), "ARROW1");
  assert.equal(new TextDecoder().decode(fileBytes.subarray(-6)), "ARROW1");
  assert.deepEqual(arrowMod.arrowCodec.encodeFile?.(src), fileBytes);

  // 2. readArrowFileMeta inspects schema/counts without decoding payloads
  const fileMeta = arrowMod.readArrowFileMeta(fileBytes);
  assert.equal(fileMeta.numRows, 3);
  assert.equal(fileMeta.recordBatchCount, 1);
  assert.equal(fileMeta.dictionaryBatchCount, 0);
  assert.deepEqual(
    fileMeta.columns.map((c) => [c.name, c.typeText, c.nullable]),
    [
      ["id", "UInt64", false],
      ["name", "String", false],
      ["note", "Nullable(String)", true],
      ["score", "Float64", false],
    ],
  );

  // 3. decodeArrowFile round-trips rows losslessly and rejects truncated files
  const decoded = arrowMod.decodeArrowFile(fileBytes, META, [
    { name: "id", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
    { name: "name", typeText: "String", dtype: { kind: "string" } },
    { name: "note", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
    { name: "score", typeText: "Float64", dtype: { kind: "float", bits: 64 } },
  ]);
  assert.equal(decoded.numRows, 3);
  assert.deepEqual(decoded.col("id").toArray(), [1n, 2n, 3n]);
  assert.deepEqual(decoded.col("name").toArray(), ["alpha", "beta", "gamma"]);
  assert.deepEqual(decoded.col("note").toArray(), ["ok", null, "hi"]);
  assert.deepEqual(decoded.col("score").toArray(), [1.5, 2.25, 3.75]);
  assert.equal(decoded.meta.schemaDrift, undefined);
  assert.throws(
    () => arrowMod.decodeArrowFile(fileBytes.subarray(0, fileBytes.length - 8), META),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );
  assert.throws(
    () => arrowMod.readArrowFileMeta(fileBytes.subarray(0, 12)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );

  // 4. Empty table Arrow IPC File round-trip
  const empty = src.head(0);
  const emptyFile = arrowMod.encodeArrowFile(empty);
  assert.equal(arrowMod.readArrowFileMeta(emptyFile).numRows, 0);
  assert.equal(arrowMod.decodeArrowFile(emptyFile, META).numRows, 0);

  // 5. clickhouse.opaque extension metadata preserved without throwing or dropping columns
  const opqTable = tableFromArrays(
    {
      agg_state: [new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0])],
      doc_shared: [new Uint8Array([2, 1, 97, 1])],
      no_meta: [new Uint8Array([9])],
    },
    { types: { agg_state: binary(), doc_shared: binary(), no_meta: binary() } },
  );
  (opqTable.schema.fields[0] as { metadata: Map<string, string> | null; nullable: boolean }).metadata = new Map([
    ["ARROW:extension:name", "clickhouse.opaque"],
    ["ARROW:extension:metadata", "AggregateFunction(sum, UInt64)"],
  ]);
  (opqTable.schema.fields[0] as { nullable: boolean }).nullable = false;
  (opqTable.schema.fields[1] as { metadata: Map<string, string> | null; nullable: boolean }).metadata = new Map([
    ["ARROW:extension:name", "clickhouse.opaque"],
    ["ARROW:extension:metadata", "JSON(SHARED a UInt64, b String)"],
  ]);
  (opqTable.schema.fields[1] as { nullable: boolean }).nullable = true;
  (opqTable.schema.fields[2] as { metadata: Map<string, string> | null; nullable: boolean }).metadata = new Map([
    ["ARROW:extension:name", "clickhouse.opaque"],
  ]);
  (opqTable.schema.fields[2] as { nullable: boolean }).nullable = false;
  const opqFile = tableToIPC(opqTable, { format: "file" })!;
  const opqMeta = arrowMod.readArrowFileMeta(opqFile);
  assert.equal(opqMeta.columns[0]!.extension, "clickhouse.opaque");
  assert.equal(opqMeta.columns[0]!.typeText, "AggregateFunction(sum, UInt64)");
  assert.deepEqual(opqMeta.columns[0]!.dtype, { kind: "opaque", text: "AggregateFunction(sum, UInt64)" });
  assert.equal(opqMeta.columns[1]!.typeText, "Nullable(JSON(SHARED a UInt64, b String))");
  assert.deepEqual(opqMeta.columns[1]!.dtype, { kind: "nullable", inner: { kind: "opaque", text: "JSON(SHARED a UInt64, b String)" } });
  assert.equal(opqMeta.columns[2]!.typeText, "clickhouse.opaque");

  const opqDecoded = arrowMod.decodeArrowFile(opqFile, META, [
    { name: "agg_state", typeText: "AggregateFunction(sum, UInt64)", dtype: { kind: "opaque", text: "AggregateFunction(sum, UInt64)" } },
    { name: "doc_shared", typeText: "Nullable(JSON(SHARED a UInt64, b String))", dtype: { kind: "nullable", inner: { kind: "opaque", text: "JSON(SHARED a UInt64, b String)" } } },
    { name: "no_meta", typeText: "clickhouse.opaque", dtype: { kind: "opaque", text: "clickhouse.opaque" } },
  ]);
  assert.equal(opqDecoded.columns.length, 3);
  assert.equal(opqDecoded.numRows, 1);
  assert.equal(opqDecoded.meta.schemaDrift, undefined);
});

