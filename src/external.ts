// In-memory external temporary tables and `frame.joinLocal()` dual execution (ADR 0247).
import type { ChDtype, ResultColumn, SchemaSpec, Table as ResultTable } from "../spec/contracts.ts";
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

function dtypeContainsGeo(d: ChDtype): boolean {
  const base = unwrapDtype(d);
  if (base.kind === "geo") return true;
  if (base.kind === "array") return dtypeContainsGeo(base.item);
  if (base.kind === "map") return dtypeContainsGeo(base.key) || dtypeContainsGeo(base.value);
  if (base.kind === "tuple") return base.elements.some((el) => dtypeContainsGeo(el.dtype));
  return false;
}

function dtypeContainsString(d: ChDtype): boolean {
  const base = unwrapDtype(d);
  if (base.kind === "string") return true;
  if (base.kind === "array") return dtypeContainsString(base.item);
  if (base.kind === "map") return dtypeContainsString(base.key) || dtypeContainsString(base.value);
  if (base.kind === "tuple") return base.elements.some((el) => dtypeContainsString(el.dtype));
  return false;
}

function valueContainsBinary(v: unknown, d: ChDtype): boolean {
  if (v === null || v === undefined) return false;
  const base = unwrapDtype(d);
  if (base.kind === "string") {
    return v instanceof Uint8Array && v.byteLength > 0 && !isValidUtf8(v);
  }
  if (base.kind === "array" && Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (valueContainsBinary(v[i], base.item)) return true;
    return false;
  }
  if (base.kind === "map") {
    const entries = v instanceof Map ? [...v.entries()] : typeof v === "object" ? Object.entries(v as Record<string, unknown>) : [];
    for (const [k, val] of entries) {
      if (valueContainsBinary(k, base.key) || valueContainsBinary(val, base.value)) return true;
    }
    return false;
  }
  if (base.kind === "tuple" && Array.isArray(v)) {
    for (let i = 0; i < base.elements.length; i++) {
      if (valueContainsBinary(v[i], base.elements[i]!.dtype)) return true;
    }
    return false;
  }
  return false;
}

function needsRowBinaryExternal(tbl: ResultTable, info: readonly ResultColumn[]): boolean {
  const n = tbl.numRows;
  for (let c = 0; c < info.length; c++) {
    const dt = info[c]!.dtype;
    if (dtypeContainsGeo(dt)) return true;
    const base = unwrapDtype(dt);
    if (base.kind === "string") {
      const col = tbl.col(info[c]!.name as never);
      const st = col.storage;
      if (st.kind === "utf8") {
        if (n > 0) {
          const s0 = Number(st.offsets[0]!);
          const s1 = Number(st.offsets[n]!);
          if (s1 > s0 && !isValidUtf8(st.bytes.subarray(s0, s1))) return true;
        }
      } else if (st.kind === "dictionary" && st.dictionary.kind === "utf8") {
        const dOffs = st.dictionary.offsets;
        const dBytes = st.dictionary.bytes;
        const checked = new Set<number>();
        for (let r = 0; r < n; r++) {
          if (col.validity && ((col.validity[r >> 3]! >>> (r & 7)) & 1) === 0) continue;
          const code = st.codes[r]!;
          if (checked.has(code)) continue;
          checked.add(code);
          const s0 = Number(dOffs[code]!);
          const s1 = Number(dOffs[code + 1]!);
          if (s1 > s0 && !isValidUtf8(dBytes.subarray(s0, s1))) return true;
        }
      } else {
        for (let r = 0; r < n; r++) {
          const b = col.getBytes(r);
          if (b && b.byteLength > 0 && !isValidUtf8(b)) return true;
        }
      }
    } else if (dtypeContainsString(dt)) {
      const col = tbl.col(info[c]!.name as never);
      for (let r = 0; r < n; r++) {
        if (valueContainsBinary(col.get(r), dt)) return true;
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
  let arrs: readonly unknown[][] | undefined;
  if (isTbl) {
    tbl = src;
  } else {
    const lbl = name ?? "ext";
    const p = validateAndPackRows(src, { table: lbl, label: name ?? "externalTable()", sqlName: quote(lbl), schemaCols: info }, names);
    tbl = p.table;
    arrs = p.normalizedCols;
  }

  const useRowBinary = needsRowBinaryExternal(tbl, info);
  const format = useRowBinary ? "RowBinary" : "JSONEachRow";
  const body = useRowBinary
    ? encodeRowBinary(tbl)
    : encodeJsonEachRow(
        names,
        arrs ?? names.map((n) => { const ch = tbl.col(n as never); return Array.from({ length: rawLen }, (_, r) => ch.get(r)); }),
        rawLen,
        info.map((c) => c.dtype),
      );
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
  const { how, kind, schema: _s, name: _n, maxExternalBytes: _b, maxExternalRows: _r, ...rest } = o;
  if (kind !== undefined && kind !== "asof" && how !== undefined && kind !== how) {
    fail("E-TYPE", `joinLocal() cannot combine conflicting \`kind\` (${JSON.stringify(kind)}) and \`how\` (${JSON.stringify(how)}).`, {
      suggestion: "Pass either `kind` or `how` (only `kind: \"asof\"` pairs with `how: \"left\" | \"inner\"`).",
    });
  }
  const h = kind === "asof" ? "asof" : (kind ?? how ?? "left");
  if (h === "cross") {
    const isEmptyOn =
      on === undefined ||
      (Array.isArray(on) && on.length === 0) ||
      (isPlainObject(on) && Object.keys(on).length === 0);
    if (!isEmptyOn) {
      fail("E-TYPE", "joinLocal() cross join does not accept non-empty join keys in `on`.", {
        suggestion: "Pass `[]` as `on` for a cross join, or omit `kind: \"cross\"`/`how: \"cross\"` when joining on keys.",
      });
    }
  }
  const right = resolveRight(localData, o);
  if (h === "asof") return target.asofJoin(right, { ...rest, on, how: how ?? "left" });
  return h === "semi" ? target.semiJoin(right, { ...rest, on })
    : h === "anti" ? target.antiJoin(right, { ...rest, on })
    : h === "cross" ? target.crossJoin(right, rest)
    : target.join(right, { ...rest, on, how: h });
}

/** Validate `LocalFrame.joinLocal()` options (`name`, `maxExternalRows`, `maxExternalBytes`, redundant `schema`) with `Frame` parity. */
export function resolveLocalJoinInput(
  data: unknown,
  opts: Record<string, unknown>,
  existing: { collect(): { readonly numRows: number } } | undefined,
): unknown {
  if (opts["name"] !== undefined) validateExternalTableName(opts["name"]);
  const maxR = opts["maxExternalRows"] === undefined ? undefined : validateExternalCap(opts["maxExternalRows"], "maxExternalRows");
  const maxB = opts["maxExternalBytes"] === undefined ? undefined : validateExternalCap(opts["maxExternalBytes"], "maxExternalBytes");
  const isExtFrame = isFrame(data) && Boolean(getExternalTableNode((data as Fr).node));
  if ((existing || isResultTable(data) || isExtFrame) && opts["schema"] !== undefined) {
    fail("E-TYPE", "Cannot override schema for a Table or LocalFrame.");
  }
  if (maxB !== undefined) {
    const ext = buildExternalTable(
      opts["name"] as string | undefined,
      data,
      opts["schema"] as SchemaSpec | undefined,
      { maxExternalBytes: maxB, ...(maxR !== undefined ? { maxExternalRows: maxR } : {}) },
    );
    return existing ? undefined : localFrameData(ext)!.run();
  }
  if (isExtFrame) {
    const tbl = localFrameData(data)!.run() as { readonly numRows: number };
    if (maxR !== undefined && tbl.numRows > maxR) {
      fail("E-BUDGET", `External table exceeds maxExternalRows (${tbl.numRows} > ${maxR}).`);
    }
    return tbl;
  }
  if (maxR !== undefined) {
    const n = Array.isArray(data)
      ? data.length
      : isResultTable(data)
        ? data.numRows
        : existing
          ? existing.collect().numRows
          : -1;
    if (n > maxR) fail("E-BUDGET", `External table exceeds maxExternalRows (${n} > ${maxR}).`);
  }
  return undefined;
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
