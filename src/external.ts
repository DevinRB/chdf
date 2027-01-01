// In-memory external temporary tables and `frame.joinLocal()` dual execution (ADR 0247).
import type { ResultColumn, SchemaSpec, Table as ResultTable } from "../spec/contracts.ts";
import { typeText } from "./classify.ts";
import { inferInlineSpecs } from "./connect.ts";
import { isValidUtf8, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import { Fr, isFrame, sourceFrame } from "./frame.ts";
import { encodeJsonEachRow, isResultTable, validateAndPackRows } from "./insert.ts";
import { typeOf } from "./load.ts";
import { hash128 } from "./plan.ts";
import { unwrapDtype } from "./result.ts";
import { encodeRowBinary } from "./rowbinary.ts";
import { isTypeSpec, resolveSchemaSpec } from "./rows.ts";
import { localFrameData, registerLocalFrameData } from "./semantics.ts";
import { getExternalTableNode, quote, registerExternalPartTable, registerExternalTableNode, userName, type ExternalTablePart } from "./sql.ts";
import { given, isPlainObject } from "./takes.ts";
import { checkExternalBudgets, validateExternalCap, validateExternalTableName } from "./wire.ts";

const ENC = new TextEncoder();
export const JOIN_LOCAL_OPTS =
  "how kind schema name suffix nullsEqual where select expect validate knownAt recordedAt time direction allowExact tolerance tieBreak validateMatch maxExternalBytes maxExternalRows";

function needsRowBinaryExternal(tbl: ResultTable, info: readonly ResultColumn[]): boolean {
  for (let c = 0; c < info.length; c++) {
    const base = unwrapDtype(info[c]!.dtype);
    if (base.kind === "geo") return true;
    if (base.kind === "string") {
      const col = tbl.col(info[c]!.name as never);
      const st = col.storage;
      if (st.kind === "utf8") {
        if (st.bytes.byteLength > 0 && !isValidUtf8(st.bytes)) return true;
      } else if (st.kind === "dictionary" && st.dictionary.kind === "utf8") {
        if (st.dictionary.bytes.byteLength > 0 && !isValidUtf8(st.dictionary.bytes)) return true;
      } else {
        for (let r = 0; r < tbl.numRows; r++) {
          const b = col.getBytes(r);
          if (b && b.byteLength > 0 && !isValidUtf8(b)) return true;
        }
      }
    }
  }
  return false;
}

/** Build an external table `Fr` backed by an encoded `JSONEachRow` (or lossless `RowBinary`) payload + local `Table`. */
export function buildExternalTable(name: string | undefined, raw: unknown, schema?: SchemaSpec, rawOpts?: unknown): Fr {
  const o = rawOpts === undefined ? {} : given(rawOpts, "externalTable", "maxExternalBytes", "maxExternalRows");
  const maxB = o["maxExternalBytes"] === undefined ? undefined : validateExternalCap(o["maxExternalBytes"], "maxExternalBytes");
  const maxR = o["maxExternalRows"] === undefined ? undefined : validateExternalCap(o["maxExternalRows"], "maxExternalRows");

  if (isFrame(raw) && getExternalTableNode((raw as Fr).node)) {
    if (name === undefined && !schema && rawOpts === undefined) return raw as Fr;
    const extLfd = localFrameData(raw)!;
    raw = extLfd.collect ? extLfd.collect() : extLfd.run();
  }
  const rawLfd = localFrameData(raw);
  const src = rawLfd ? (rawLfd.collect ? rawLfd.collect() : rawLfd.run()) : raw;
  const isTbl = isResultTable(src);
  if (!isTbl && !Array.isArray(src)) fail("E-TYPE", "externalTable() expects a Table, LocalFrame, or row array.");
  const rawLen = isTbl ? src.numRows : src.length;
  if (maxR !== undefined && rawLen > maxR) fail("E-BUDGET", `External table rows (${rawLen}) > ${maxR}.`);

  let rawCols: readonly ResultColumn[];
  if (isTbl) {
    if (schema !== undefined) fail("E-TYPE", "Cannot override schema for a Table or LocalFrame.");
    rawCols = src.columns;
  } else {
    rawCols = schema !== undefined
      ? resolveSchemaSpec(schema)
      : Object.entries(inferInlineSpecs(src, "externalTable()")).map(([n, sp]) => ({ name: n, typeText: sp.text, dtype: parseDtype(sp.text) }));
  }
  if (!rawCols.length) fail("E-TYPE", "externalTable() requires at least one column.");
  const info = rawCols.map((c) => Object.freeze({ name: userName(c.name, "Column"), typeText: typeText(c.typeText), dtype: c.dtype }));
  const names = info.map((c) => c.name);

  let tbl: ResultTable;
  let arrs: readonly unknown[][];
  if (isTbl) {
    tbl = src;
    arrs = names.map((n) => { const ch = tbl.col(n as never); return Array.from({ length: rawLen }, (_, r) => ch.get(r)); });
  } else {
    const lbl = name ?? "ext";
    const p = validateAndPackRows(src, { table: lbl, label: name ?? "externalTable()", sqlName: quote(lbl), schemaCols: info }, names);
    tbl = p.table;
    arrs = p.normalizedCols;
  }

  const useRowBinary = needsRowBinaryExternal(tbl, info);
  const format = useRowBinary ? "RowBinary" : "JSONEachRow";
  const body = useRowBinary ? encodeRowBinary(tbl) : encodeJsonEachRow(names, arrs, rawLen, info.map((c) => c.dtype));
  const structure = info.map((c) => `${quote(c.name)} ${c.typeText}`).join(", ");
  const hdr = ENC.encode(`${structure}\0${useRowBinary ? "RowBinary\0" : ""}`);
  const buf = new Uint8Array(hdr.byteLength + body.byteLength);
  buf.set(hdr);
  buf.set(body, hdr.byteLength);
  const hash = hash128(buf);
  const extName = name === undefined ? `ext_${hash.slice(0, 12)}` : validateExternalTableName(name);
  const part: ExternalTablePart = Object.freeze({ name: extName, structure, format, body, rowCount: rawLen, hash });
  checkExternalBudgets([part], maxB, maxR);
  registerExternalPartTable(part, tbl);

  const cols = info.map((c) => Object.freeze({ name: c.name, rt: typeOf(c.typeText) }));
  const scanNode = Object.freeze({ kind: "scan" as const, database: "_temporary_and_external_tables", table: extName, final: false });
  registerExternalTableNode(scanNode, part);
  const frame = sourceFrame(scanNode, cols, new Map());
  registerLocalFrameData(frame, { cols, atMostOneRow: false, run: () => tbl });
  return frame;
}

/** Public `externalTable(name, data, schemaOrOptions?, options?)` constructor (ADR 0247). */
export function externalTable(name: unknown, data: unknown, third?: unknown, fourth?: unknown): Fr {
  const n = validateExternalTableName(name);
  if (third !== undefined && !isPlainObject(third)) fail("E-TYPE", "externalTable() expects a schema or options object.");
  const asOpts = fourth === undefined && third !== undefined && Object.keys(third).every((k) => !isTypeSpec(third[k]));
  return buildExternalTable(n, data, asOpts ? undefined : third as SchemaSpec | undefined, asOpts ? third : fourth);
}

/** Shared `joinLocal()` dispatch for both `Frame` and `LocalFrame` (ADR 0247). */
export function dispatchJoinLocal<T extends { join: Function; semiJoin: Function; antiJoin: Function; crossJoin: Function; asofJoin: Function }>(
  target: T,
  localData: unknown,
  on: unknown,
  rawOpts: unknown,
  resolveRight: (data: unknown, opts: Record<string, unknown>) => unknown,
): unknown {
  const o = rawOpts === undefined ? {} : given(rawOpts, "joinLocal", ...JOIN_LOCAL_OPTS.split(" "));
  const right = resolveRight(localData, o);
  const { how, kind, schema: _s, name: _n, maxExternalBytes: _b, maxExternalRows: _r, ...rest } = o;
  if (kind === "asof") return target.asofJoin(right, { ...rest, on, how: how ?? "left" });
  const h = kind ?? how ?? "left";
  return h === "semi" ? target.semiJoin(right, { ...rest, on })
    : h === "anti" ? target.antiJoin(right, { ...rest, on })
    : h === "cross" ? target.crossJoin(right, rest)
    : target.join(right, { ...rest, on, how: h });
}

/** Fluent `frame.joinLocal(localData, on, options?)` over an external table frame (ADR 0247). */
export const joinLocalImpl = (frame: Fr, localData: unknown, on: unknown, rawOpts?: unknown): Fr =>
  dispatchJoinLocal(frame, localData, on, rawOpts, (d, o) =>
    buildExternalTable(
      o["name"] as string | undefined,
      d,
      o["schema"] as SchemaSpec | undefined,
      o["maxExternalBytes"] !== undefined || o["maxExternalRows"] !== undefined
        ? { maxExternalBytes: o["maxExternalBytes"], maxExternalRows: o["maxExternalRows"] }
        : undefined,
    ),
  ) as Fr;
