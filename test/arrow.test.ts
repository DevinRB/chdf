// Optional `chdf/arrow` entry point tests (spec §3.2, §9.3, §9.4 rule 6; L4, L5; decisions 0011, 0029, 0078).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { Session } from "chdb";
import type {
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
  wireParams,
} from "../src/index.ts";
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
function assertTablesEqual(label: string, expected: Table, actual: Table, ordered = true): void {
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
  const rowsOf = (tbl: Table): string[] => {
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

