// Columnar results and exact JavaScript values (spec §6.3, §9.3, §9.7; L5).
// No non-float value ever passes through an IEEE double unless the caller
// explicitly opts in via `toFloat64Array({ allowPrecisionLoss: true })`.

import type {
  AnyTable,
  ChDtype,
  ColType,
  Column,
  ColumnStorage,
  CursorValue,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  DelimitedWriteOptions,
  DynamicSchema,
  InstantValue,
  JsOf,
  JsonWriteOptions,
  LocalFrame,
  LocalFrameOptions,
  ResultColumn,
  ResultMeta,
  RowJs,
  Schema,
  SerializableRowsOptions,
  Table,
} from "../spec/contracts.ts";
import { getArrowCodec, getToLocal } from "./codec.ts";
import { fail, notYet } from "./errors.ts";
import { strict } from "./takes.ts";
import { civilDate, formatDecimal, instantISO, isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { encodeCursor, registerCursorFactories } from "./cursor.ts";
import { DENO_INSPECT, INSPECT, JUPYTER_DISPLAY, formatColumnPreview, formatTableHtml, formatTableMarkdown, formatTablePreview, jupyterBundle, type TableMarkdownOptions, type TablePreviewOptions } from "./format.ts";

const MAX_SAFE = 9_007_199_254_740_991n;
const MIN_SAFE = -9_007_199_254_740_991n;

// Lazy TextDecoders so importing chdf touches nothing at module load (L10).
let utf8Strict: TextDecoder | undefined;
let utf8Lenient: TextDecoder | undefined;
const strictDecoder = (): TextDecoder => (utf8Strict ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }));
const lenientDecoder = (): TextDecoder => (utf8Lenient ??= new TextDecoder("utf-8", { ignoreBOM: true }));

/**
 * Batched UTF-8 decoding (experiments/E2/strings.mjs): one TextDecoder call over
 * concatenated bytes plus UTF-16 offset slicing when valid UTF-8, falling back per-string.
 */
export function stringsFromOffsets(bytes: Uint8Array, offsets: Int32Array | BigInt64Array, n: number): string[] {
  if (n === 0) return [];
  const off = (i: number): number => Number(offsets[i]!);
  const ends = new Uint32Array(n);
  let units = 0;
  let ok = true;
  for (let i = 0; i < n; i++) {
    const stop = off(i + 1);
    let j = off(i);
    if (j < stop && (bytes[j]! & 0xc0) === 0x80) ok = false;
    for (; j < stop; j++) {
      const c = bytes[j]!;
      units += (c < 0x80 || c >= 0xc0 ? 1 : 0) + (c >= 0xf0 ? 1 : 0);
    }
    ends[i] = units;
  }
  if (ok) {
    try {
      const big = strictDecoder().decode(bytes.subarray(off(0), off(n)));
      const out = new Array<string>(n);
      let from = 0;
      for (let i = 0; i < n; i++) out[i] = big.slice(from, (from = ends[i]!));
      return out;
    } catch {
      // Invalid UTF-8 somewhere: decode each string leniently.
    }
  }
  const dec = lenientDecoder();
  const out = new Array<string>(n);
  for (let i = 0; i < n; i++) out[i] = dec.decode(bytes.subarray(off(i), off(i + 1)));
  return out;
}

/** Decode a single UTF-8 slice lazily. */
export function decodeUtf8Slice(bytes: Uint8Array, start: number, end: number): string {
  return lenientDecoder().decode(bytes.subarray(start, end));
}

// ---- Exact scalar value objects (§6.3, L5) ----------------------------------

export class DecimalValueImpl implements DecimalValue {
  readonly unscaled: bigint;
  readonly scale: number;

  constructor(unscaled: bigint, scale: number) {
    this.unscaled = unscaled;
    this.scale = scale;
    Object.freeze(this);
  }

  toString(): string {
    return formatDecimal(this.unscaled, this.scale);
  }

  toJSON(_key?: string): string {
    return this.toString();
  }

  toNumber(): number {
    return Number(this.toString());
  }

  toFixed(digits?: number): string {
    if (digits === undefined) return this.toString();
    if (typeof digits !== "number" || !Number.isInteger(digits) || digits < 0 || digits > 100) {
      fail("E-TYPE", `toFixed() digits must be an integer between 0 and 100, got ${String(digits)}.`);
    }
    if (digits === this.scale) return formatDecimal(this.unscaled, digits);
    if (digits > this.scale) {
      return formatDecimal(this.unscaled * 10n ** BigInt(digits - this.scale), digits);
    }
    const neg = this.unscaled < 0n;
    const abs = neg ? -this.unscaled : this.unscaled;
    const factor = 10n ** BigInt(this.scale - digits);
    let q = abs / factor;
    if ((abs % factor) * 2n >= factor) q += 1n;
    return formatDecimal(neg && q > 0n ? -q : q, digits);
  }

  [INSPECT](): string {
    return `Decimal(${this.toString()})`;
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this[INSPECT]());
  }
}

export class InstantValueImpl implements InstantValue {
  readonly ticks: bigint;
  readonly precision: DateTimePrecision;
  readonly tz?: string;

  constructor(ticks: bigint, precision: DateTimePrecision, tz?: string) {
    this.ticks = ticks;
    this.precision = precision;
    if (tz !== undefined) this.tz = tz;
    Object.freeze(this);
  }

  get epochMs(): number {
    if (this.precision <= 3) return Number(this.ticks * 10n ** BigInt(3 - this.precision));
    const div = 10n ** BigInt(this.precision - 3);
    let ms = this.ticks / div;
    if (this.ticks % div < 0n) ms -= 1n;
    return Number(ms);
  }

  toDate(): Date {
    return new Date(this.epochMs);
  }

  toISOString(): string {
    return instantISO(this.ticks, this.precision);
  }

  toJSON(_key?: string): string {
    return this.toISOString();
  }

  toString(): string {
    return this.toISOString();
  }

  [INSPECT](): string {
    return `Instant(${this.toISOString()})`;
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this[INSPECT]());
  }
}

export class DateValueImpl implements DateValue {
  readonly days: number;

  constructor(days: number) {
    this.days = days;
    Object.freeze(this);
  }

  get epochMs(): number {
    return this.days * 86_400_000;
  }

  toDate(): Date {
    return new Date(this.epochMs);
  }

  toISOString(): string {
    return civilDate(BigInt(this.days)).text;
  }

  toJSON(_key?: string): string {
    return this.toISOString();
  }

  toString(): string {
    return this.toISOString();
  }

  [INSPECT](): string {
    return `Date(${this.toISOString()})`;
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this[INSPECT]());
  }
}

strict(DecimalValueImpl.prototype, { toString: 0, toJSON: 1, toNumber: 0, toFixed: 1 });
strict(InstantValueImpl.prototype, { toISOString: 0, toString: 0, toDate: 0, toJSON: 1 });
strict(DateValueImpl.prototype, { toISOString: 0, toString: 0, toDate: 0, toJSON: 1 });

/** Read a 128- or 256-bit integer from little-endian 64-bit limbs. */
export function readWide(limbs: BigUint64Array, row: number, limbsPerValue: 2 | 4, signed: boolean): bigint {
  const base = row * limbsPerValue;
  let value = 0n;
  for (let i = limbsPerValue - 1; i >= 0; i--) {
    value = (value << 64n) | limbs[base + i]!;
  }
  return signed ? BigInt.asIntN(limbsPerValue * 64, value) : value;
}

/** Check bit-packed LSB-first validity bitmap. */
export const isValidBit = (validity: Uint8Array | undefined, row: number): boolean =>
  validity === undefined || ((validity[row >> 3]! >> (row & 7)) & 1) === 1;

/** Collect every unique ArrayBuffer owned by a ColumnStorage (and optional validity). */
export function buffersOfStorage(storage: ColumnStorage, out: Set<ArrayBuffer>): void {
  switch (storage.kind) {
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "int64":
    case "uint64":
    case "float32":
    case "float64":
      out.add(storage.values.buffer as ArrayBuffer);
      break;
    case "bool":
      out.add(storage.bits.buffer as ArrayBuffer);
      break;
    case "wide":
      out.add(storage.limbs.buffer as ArrayBuffer);
      break;
    case "utf8":
      out.add(storage.offsets.buffer as ArrayBuffer);
      out.add(storage.bytes.buffer as ArrayBuffer);
      break;
    case "dictionary":
      out.add(storage.codes.buffer as ArrayBuffer);
      buffersOfStorage(storage.dictionary, out);
      break;
    case "nested":
      break;
  }
}

// ---- Column & Table implementations -----------------------------------------

export interface ColumnInit {
  readonly info: ResultColumn;
  readonly length: number;
  readonly nullCount: number;
  readonly storage: ColumnStorage;
  readonly validity?: Uint8Array;
  readonly readValue: (row: number) => unknown;
  /** Optional raw-byte reader for binary/string columns without contiguous `utf8` storage. */
  readonly readBytes?: (row: number) => Uint8Array;
  /** Optional extra buffers (e.g. inside nested children) released on detach(). */
  readonly extraBuffers?: readonly ArrayBuffer[];
}

export interface DetachState {
  detached: boolean;
  listeners?: Set<() => void>;
}

const checkDetached = (state: DetachState): void => {
  if (state.detached) fail("E-DETACHED", "This table has been detached and its buffers transferred.");
};

/** Unwrap Nullable, LowCardinality, and SimpleAggregateFunction to find the semantic scalar dtype. */
export function unwrapDtype(d: ChDtype): ChDtype {
  let cur = d;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") cur = cur.inner;
  return cur;
}

type NumericDtype = Extract<ChDtype, { readonly kind: "int" | "float" | "decimal" }>;

function decimalToFloat64(
  v: bigint,
  scale: number,
  allow: boolean,
  colName: string,
  rowIndex: number,
): number {
  if (v === 0n) return 0;
  if (v <= MAX_SAFE && v >= MIN_SAFE) {
    if (scale <= 0) return Number(v);
    if (scale <= 22) return Number(v) / 10 ** scale;
    return Number(formatDecimal(v, scale));
  }
  let reduced = v;
  let remScale = scale;
  while (remScale >= 9 && reduced % 1_000_000_000n === 0n) {
    reduced /= 1_000_000_000n;
    remScale -= 9;
  }
  while (remScale > 0 && reduced % 10n === 0n) {
    reduced /= 10n;
    remScale--;
  }
  if (reduced > MAX_SAFE || reduced < MIN_SAFE) {
    if (!allow) {
      fail("E-CODEC-LOSSY", `Column ${JSON.stringify(colName)} row ${rowIndex} value ${formatDecimal(v, scale)} exceeds 2^53.`);
    }
    return Number(formatDecimal(reduced, remScale));
  }
  if (remScale <= 0) return Number(reduced);
  if (remScale <= 22) return Number(reduced) / 10 ** remScale;
  return Number(formatDecimal(reduced, remScale));
}

function readNumericStorage(
  st: ColumnStorage,
  index: number,
  base: NumericDtype,
  allow: boolean,
  colName: string,
  rowIndex: number,
): number {
  switch (st.kind) {
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32": {
      const v = st.values[index]!;
      if (base.kind !== "decimal" || base.scale <= 0) return v;
      return base.scale <= 22 ? v / 10 ** base.scale : Number(formatDecimal(BigInt(v), base.scale));
    }
    case "float32":
    case "float64":
      return st.values[index]!;
    case "int64":
    case "uint64": {
      const v = st.values[index]!;
      if (base.kind === "decimal") {
        return decimalToFloat64(v, base.scale, allow, colName, rowIndex);
      }
      if (!allow && (v > MAX_SAFE || v < MIN_SAFE)) {
        fail("E-CODEC-LOSSY", `Column ${JSON.stringify(colName)} row ${rowIndex} value ${v} exceeds 2^53.`);
      }
      return Number(v);
    }
    case "wide": {
      const v = readWide(st.limbs, index, st.limbsPerValue, st.signed);
      if (base.kind === "decimal") {
        return decimalToFloat64(v, base.scale, allow, colName, rowIndex);
      }
      if (!allow && (v > MAX_SAFE || v < MIN_SAFE)) {
        fail("E-CODEC-LOSSY", `Column ${JSON.stringify(colName)} row ${rowIndex} value ${v} exceeds 2^53.`);
      }
      return Number(v);
    }
    case "dictionary": {
      const idx = st.codes[index]!;
      if (idx < 0) return Number.NaN;
      return readNumericStorage(st.dictionary, idx, base, allow, colName, rowIndex);
    }
    default:
      fail("E-TYPE", `toFloat64Array() cannot convert storage kind ${st.kind}.`);
  }
}

let fallbackBytesEnc: TextEncoder | undefined;

export class ColumnImpl<C extends ColType = ColType> implements Column<C> {
  readonly #info: ResultColumn;
  readonly #length: number;
  readonly #nullCount: number;
  readonly #storage: ColumnStorage;
  readonly #validity?: Uint8Array;
  readonly #read: (row: number) => unknown;
  readonly #readBytes?: (row: number) => Uint8Array;
  readonly #state: DetachState;
  readonly #extraBuffers: readonly ArrayBuffer[];

  constructor(init: ColumnInit, state: DetachState) {
    this.#info = Object.freeze({ ...init.info });
    this.#length = init.length;
    this.#nullCount = init.nullCount;
    this.#storage = init.storage;
    this.#validity = init.validity;
    this.#read = init.readValue;
    this.#readBytes = init.readBytes;
    this.#state = state;
    this.#extraBuffers = init.extraBuffers ?? [];
  }

  get info(): ResultColumn { checkDetached(this.#state); return this.#info; }
  get length(): number { checkDetached(this.#state); return this.#length; }
  get nullCount(): number { checkDetached(this.#state); return this.#nullCount; }
  get storage(): ColumnStorage { checkDetached(this.#state); return this.#storage; }
  get validity(): Uint8Array | undefined { checkDetached(this.#state); return this.#validity; }

  get(row: number): JsOf<C> {
    checkDetached(this.#state);
    if (!Number.isSafeInteger(row) || row < 0 || row >= this.#length) {
      fail("E-TYPE", `Row index ${String(row)} is out of bounds for column ${JSON.stringify(this.#info.name)} of length ${this.#length}.`);
    }
    if (!isValidBit(this.#validity, row)) return null as JsOf<C>;
    return this.#read(row) as JsOf<C>;
  }

  #assertBytesCapable(method: string): void {
    if (this.#readBytes) return;
    if (this.#storage.kind === "utf8") return;
    if (this.#storage.kind === "dictionary" && this.#storage.dictionary.kind === "utf8") return;
    const base = unwrapDtype(this.#info.dtype);
    if (base.kind === "string") return;
    fail("E-TYPE", `${method}() requires a String or FixedString column, not ${this.#info.typeText}.`);
  }

  #bytesAt(row: number): Uint8Array | null {
    if (!isValidBit(this.#validity, row)) return null;
    if (this.#readBytes) {
      const b = this.#readBytes(row);
      return b === null || b.constructor === Uint8Array ? b : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
    const st = this.#storage;
    if (st.kind === "utf8") {
      const start = Number(st.offsets[row]!);
      const end = Number(st.offsets[row + 1]!);
      return new Uint8Array(st.bytes.buffer, st.bytes.byteOffset + start, end - start);
    }
    if (st.kind === "dictionary" && st.dictionary.kind === "utf8") {
      const code = st.codes[row]!;
      if (code < 0) return null;
      const dict = st.dictionary;
      const start = Number(dict.offsets[code]!);
      const end = Number(dict.offsets[code + 1]!);
      return new Uint8Array(dict.bytes.buffer, dict.bytes.byteOffset + start, end - start);
    }
    const v = this.#read(row);
    if (v === null || v === undefined) return null;
    if (v instanceof Uint8Array) {
      return v.constructor === Uint8Array ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    }
    return (fallbackBytesEnc ??= new TextEncoder()).encode(String(v));
  }

  getBytes(row: number): Uint8Array | null {
    checkDetached(this.#state);
    this.#assertBytesCapable("getBytes");
    if (!Number.isSafeInteger(row) || row < 0 || row >= this.#length) {
      fail("E-TYPE", `Row index ${String(row)} is out of bounds for column ${JSON.stringify(this.#info.name)} of length ${this.#length}.`);
    }
    return this.#bytesAt(row);
  }

  toBytes(): (Uint8Array | null)[] {
    checkDetached(this.#state);
    this.#assertBytesCapable("toBytes");
    const out = new Array<Uint8Array | null>(this.#length);
    for (let i = 0; i < this.#length; i++) out[i] = this.#bytesAt(i);
    return out;
  }

  toFloat64Array(options?: { readonly allowPrecisionLoss?: boolean }): Float64Array {
    checkDetached(this.#state);
    const allow = options?.allowPrecisionLoss === true;
    const base = unwrapDtype(this.#info.dtype);
    if (base.kind !== "int" && base.kind !== "float" && base.kind !== "decimal") {
      fail("E-TYPE", `toFloat64Array() requires a numeric column, not ${this.#info.typeText}.`);
    }
    const out = new Float64Array(this.#length);
    const st = this.#storage;
    const valid = this.#validity;

    for (let i = 0; i < this.#length; i++) {
      if (!isValidBit(valid, i)) {
        out[i] = Number.NaN;
        continue;
      }
      out[i] = readNumericStorage(st, i, base, allow, this.#info.name, i);
    }
    return out;
  }

  /** @internal Collect buffers for Table.detach(). */
  collectBuffers(out: Set<ArrayBuffer>): void {
    buffersOfStorage(this.#storage, out);
    if (this.#validity) out.add(this.#validity.buffer as ArrayBuffer);
    for (const buf of this.#extraBuffers) out.add(buf);
  }

  toArray(): JsOf<C>[] {
    checkDetached(this.#state);
    const out = new Array<JsOf<C>>(this.#length);
    for (let i = 0; i < this.#length; i++) out[i] = this.get(i);
    return out;
  }

  *[Symbol.iterator](): IterableIterator<JsOf<C>> {
    checkDetached(this.#state);
    for (let i = 0; i < this.#length; i++) yield this.get(i);
  }

  [INSPECT](): string {
    if (this.#state.detached) return `Column<${this.#info.name}: ${this.#info.typeText}> (detached)`;
    return formatColumnPreview(this);
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this[INSPECT]());
  }
}

strict(ColumnImpl.prototype, { get: 1, getBytes: 1, toBytes: 0, toFloat64Array: "1 allowPrecisionLoss", toArray: 0 });

export const WITH_META = Symbol("withMeta");
export const SLICE = Symbol("slice");
export const PROJECT_COLUMNS = Symbol("projectColumns");
export const RENAME_COLUMNS = Symbol("renameColumns");
export const IS_DETACHED = Symbol("isDetached");
export const BYTE_SIZE = Symbol("byteSize");
export const ON_DETACH = Symbol("onDetach");

function sliceBitpacked(src: Uint8Array, fromBit: number, count: number): Uint8Array {
  if (count === 0) return new Uint8Array(0);
  const byteLen = (count + 7) >> 3;
  const byteOff = fromBit >> 3;
  const bitOff = fromBit & 7;
  if (bitOff === 0) return src.subarray(byteOff, byteOff + byteLen);
  const out = new Uint8Array(byteLen);
  const shiftUp = 8 - bitOff;
  for (let i = 0; i < byteLen; i++) {
    const lo = src[byteOff + i] ?? 0;
    const hi = src[byteOff + i + 1] ?? 0;
    out[i] = ((lo >> bitOff) | (hi << shiftUp)) & 0xff;
  }
  const rem = count & 7;
  if (rem !== 0) out[byteLen - 1]! &= (1 << rem) - 1;
  return out;
}

function sliceStorageRange(storage: ColumnStorage, from: number, to: number): ColumnStorage {
  const count = Math.max(0, to - from);
  switch (storage.kind) {
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "int64":
    case "uint64":
    case "float32":
    case "float64":
      return { kind: storage.kind, values: storage.values.subarray(from, to) } as ColumnStorage;
    case "bool":
      return { kind: "bool", bits: sliceBitpacked(storage.bits, from, count) };
    case "wide":
      return {
        kind: "wide",
        limbs: storage.limbs.subarray(from * storage.limbsPerValue, to * storage.limbsPerValue),
        limbsPerValue: storage.limbsPerValue,
        signed: storage.signed,
      };
    case "utf8": {
      if (count === 0) {
        return { kind: "utf8", offsets: new Int32Array(1), bytes: new Uint8Array(0) };
      }
      if (storage.offsets.length <= from) {
        return { kind: "utf8", offsets: storage.offsets, bytes: storage.bytes };
      }
      const slicedOffsets = storage.offsets.subarray(from, to + 1);
      const endByte = slicedOffsets.length > 0 ? Number(slicedOffsets[slicedOffsets.length - 1]!) : 0;
      return {
        kind: "utf8",
        offsets: slicedOffsets,
        bytes: endByte < storage.bytes.byteLength ? storage.bytes.subarray(0, endByte) : storage.bytes,
      };
    }
    case "dictionary":
      return { kind: "dictionary", codes: storage.codes.subarray(from, to), dictionary: storage.dictionary };
    case "nested":
      return storage;
  }
}

export class TableImpl<S extends Schema = DynamicSchema> implements Table<S> {
  readonly #numRows: number;
  readonly #columns: readonly ResultColumn[];
  readonly #meta: ResultMeta;
  readonly #cols: readonly ColumnImpl<ColType>[];
  readonly #byName: ReadonlyMap<string, ColumnImpl<ColType>>;
  readonly #state: DetachState;
  readonly #inits: readonly ColumnInit[];
  readonly #shared: { refs: number };
  readonly #cursorKeys: ReadonlyMap<string, string> | undefined;

  constructor(
    numRows: number,
    colInits: readonly ColumnInit[],
    meta: ResultMeta,
    state: DetachState = { detached: false },
    shared: { refs: number } = { refs: 1 },
    cursorKeys?: ReadonlyMap<string, string>,
  ) {
    this.#state = state;
    this.#shared = shared;
    this.#inits = colInits;
    this.#numRows = numRows;
    this.#cols = colInits.map((init) => new ColumnImpl(init, this.#state));
    this.#columns = Object.freeze(this.#cols.map((c) => c.info));
    this.#byName = new Map(this.#cols.map((c) => [c.info.name, c]));
    this.#meta = Object.freeze(meta);
    this.#cursorKeys = cursorKeys;
  }

  /** @internal True once `detach()` has invalidated this table's buffers (§9.7). */
  [IS_DETACHED](): boolean {
    return this.#state.detached;
  }

  /** @internal Register a callback invoked immediately when this table (or any shared view) detaches. */
  [ON_DETACH](listener: () => void): () => void {
    if (this.#state.detached) {
      try {
        listener();
      } catch {
        // Detach listeners must not break detach flow.
      }
      return () => {};
    }
    const listeners = (this.#state.listeners ??= new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /** @internal Approximate memory footprint in bytes for LRU cache budgeting (§11.2). */
  [BYTE_SIZE](): number {
    if (this.#state.detached) return 0;
    const buffers = new Set<ArrayBuffer>();
    for (const c of this.#cols) c.collectBuffers(buffers);
    let total = 256 + this.#columns.length * 64;
    for (const b of buffers) total += b.byteLength;
    return total;
  }

  /** @internal Return an independent view over the same immutable column buffers with updated metadata and its own DetachState (M-06). */
  [WITH_META](patch: Partial<ResultMeta>): TableImpl<S> {
    checkDetached(this.#state);
    const nextState: DetachState = {
      detached: false,
      ...(this.#state.listeners?.size ? { listeners: new Set(this.#state.listeners) } : {}),
    };
    this.#shared.refs++;
    return new TableImpl<S>(this.#numRows, this.#inits, { ...this.#meta, ...patch }, nextState, this.#shared, this.#cursorKeys);
  }

  #sliceRange(from: number, to: number, metaPatch: Partial<ResultMeta> | undefined, shareDetachState: boolean): TableImpl<S> {
    checkDetached(this.#state);
    const n = Math.max(0, to - from);
    const sliced: ColumnInit[] = this.#inits.map((init) => {
      let nullCount = 0;
      let validity: Uint8Array | undefined;
      if (init.validity) {
        for (let i = from; i < to; i++) if (!isValidBit(init.validity, i)) nullCount++;
        if (nullCount > 0) validity = sliceBitpacked(init.validity, from, n);
      }
      return {
        info: init.info,
        length: n,
        nullCount,
        storage: sliceStorageRange(init.storage, from, to),
        ...(validity ? { validity } : {}),
        readValue: from === 0 ? init.readValue : (row: number) => init.readValue(row + from),
        ...(init.readBytes ? { readBytes: from === 0 ? init.readBytes : (row: number) => init.readBytes!(row + from) } : {}),
        ...(init.extraBuffers ? { extraBuffers: init.extraBuffers } : {}),
      };
    });
    const nextMeta = metaPatch ? { ...this.#meta, ...metaPatch } : this.#meta;
    if (shareDetachState) {
      return new TableImpl<S>(n, sliced, nextMeta, this.#state, this.#shared, this.#cursorKeys);
    }
    this.#shared.refs++;
    return new TableImpl<S>(n, sliced, nextMeta, { detached: false }, this.#shared, this.#cursorKeys);
  }

  /** @internal Zero-copy prefix view over the first `limit` rows, sharing buffers and detach state (§9.5, L6). */
  [SLICE](limit: number, metaPatch?: Partial<ResultMeta>): TableImpl<S> {
    const n = Math.max(0, Math.min(limit, this.#numRows));
    return this.#sliceRange(0, n, metaPatch, true);
  }

  /** @internal Zero-copy column projection and reordering, reusing buffers and detach state. */
  [PROJECT_COLUMNS](names: readonly string[]): TableImpl<S> {
    checkDetached(this.#state);
    const byName = new Map(this.#inits.map((init) => [init.info.name, init]));
    const projected = names.map((name) => {
      const init = byName.get(name);
      if (!init) fail("E-NAME", `Column ${JSON.stringify(name)} not found.`);
      return init;
    });
    let nextCursorKeys: Map<string, string> | undefined;
    if (this.#cursorKeys?.size) {
      nextCursorKeys = new Map();
      for (const name of names) {
        const orig = this.#cursorKeys.get(name);
        if (orig !== undefined) nextCursorKeys.set(name, orig);
      }
    }
    return new TableImpl<S>(
      this.#numRows,
      projected,
      this.#meta,
      this.#state,
      this.#shared,
      nextCursorKeys?.size ? nextCursorKeys : undefined,
    );
  }

  /** @internal Zero-copy column rename preserving readBytes, extraBuffers, validity, storage, and SQL cursor key mapping (ADR 0262). */
  [RENAME_COLUMNS](names: readonly string[]): TableImpl<S> {
    checkDetached(this.#state);
    if (names.length !== this.#inits.length) {
      fail("E-TYPE", `renameColumns expects ${this.#inits.length} column names, got ${names.length}.`);
    }
    const nextCursorKeys = new Map<string, string>();
    const renamed: ColumnInit[] = this.#inits.map((init, i) => {
      const nextName = names[i]!;
      const origName = this.#cursorKeys?.get(init.info.name) ?? init.info.name;
      if (origName !== nextName) nextCursorKeys.set(nextName, origName);
      return {
        ...init,
        info: Object.freeze({ ...init.info, name: nextName }),
      };
    });
    return new TableImpl<S>(
      this.#numRows,
      renamed,
      this.#meta,
      this.#state,
      this.#shared,
      nextCursorKeys.size > 0 ? nextCursorKeys : undefined,
    );
  }

  get numRows(): number { checkDetached(this.#state); return this.#numRows; }
  get isEmpty(): boolean { checkDetached(this.#state); return this.#numRows === 0; }
  get columns(): readonly ResultColumn[] { checkDetached(this.#state); return this.#columns; }
  get meta(): ResultMeta { checkDetached(this.#state); return this.#meta; }

  #rowAt(r: number): RowJs<S> {
    const cols = this.#cols;
    const row: Record<string, unknown> = {};
    for (let c = 0; c < cols.length; c++) {
      Object.defineProperty(row, cols[c]!.info.name, {
        value: cols[c]!.get(r),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return row as RowJs<S>;
  }

  col<K extends keyof S & string>(name: K): ColumnImpl<S[K]> {
    checkDetached(this.#state);
    if (typeof name !== "string") fail("E-TYPE", `col() takes a column name string, not ${typeof name}.`);
    const found = this.#byName.get(name);
    if (!found) fail("E-NAME", `Result table has no column ${JSON.stringify(name)}.`, { suggestion: `Available columns: ${this.#columns.map((c) => c.name).join(", ")}.` });
    return found as ColumnImpl<S[K]>;
  }

  *rows(): IterableIterator<RowJs<S>> {
    checkDetached(this.#state);
    const n = this.#numRows;
    for (let r = 0; r < n; r++) {
      checkDetached(this.#state);
      yield this.#rowAt(r);
    }
  }

  *[Symbol.iterator](): IterableIterator<RowJs<S>> {
    yield* this.rows();
  }

  at(index: number): RowJs<S> | undefined {
    checkDetached(this.#state);
    if (typeof index !== "number" || !Number.isSafeInteger(index)) {
      fail("E-TYPE", `at() takes an integer row index, got ${String(index)}.`);
    }
    const r = index < 0 ? this.#numRows + index : index;
    if (r < 0 || r >= this.#numRows) return undefined;
    return this.#rowAt(r);
  }

  first(): RowJs<S> | undefined {
    checkDetached(this.#state);
    return this.#numRows === 0 ? undefined : this.#rowAt(0);
  }

  last(): RowJs<S> | undefined {
    checkDetached(this.#state);
    return this.#numRows === 0 ? undefined : this.#rowAt(this.#numRows - 1);
  }

  one(): RowJs<S> {
    checkDetached(this.#state);
    if (this.#numRows === 0) fail("E-LAW", "one() expected exactly 1 row, got 0 rows.");
    if (this.#numRows > 1) fail("E-LAW", `one() expected 1 row, got ${this.#numRows} rows.`);
    return this.#rowAt(0);
  }

  maybeOne(): RowJs<S> | undefined {
    checkDetached(this.#state);
    if (this.#numRows === 0) return undefined;
    if (this.#numRows > 1) fail("E-LAW", `maybeOne() expected at most 1 row, got ${this.#numRows} rows.`);
    return this.#rowAt(0);
  }

  map<U>(fn: (row: RowJs<S>, index: number) => U): U[] {
    checkDetached(this.#state);
    if (typeof fn !== "function") fail("E-TYPE", `map() takes a callback function, not ${typeof fn}.`);
    const n = this.#numRows;
    const out = new Array<U>(n);
    for (let r = 0; r < n; r++) {
      checkDetached(this.#state);
      out[r] = fn(this.#rowAt(r), r);
    }
    return out;
  }

  filter(fn: (row: RowJs<S>, index: number) => boolean): RowJs<S>[] {
    checkDetached(this.#state);
    if (typeof fn !== "function") fail("E-TYPE", `filter() takes a callback function, not ${typeof fn}.`);
    const n = this.#numRows;
    const out: RowJs<S>[] = [];
    for (let r = 0; r < n; r++) {
      checkDetached(this.#state);
      const row = this.#rowAt(r);
      if (fn(row, r)) out.push(row);
    }
    return out;
  }

  slice(start?: number, end?: number): TableImpl<S> {
    checkDetached(this.#state);
    if (start !== undefined && (typeof start !== "number" || !Number.isSafeInteger(start))) {
      fail("E-TYPE", `slice() start must be an integer, got ${String(start)}.`);
    }
    if (end !== undefined && (typeof end !== "number" || !Number.isSafeInteger(end))) {
      fail("E-TYPE", `slice() end must be an integer, got ${String(end)}.`);
    }
    const len = this.#numRows;
    const rawStart = start === undefined ? 0 : start;
    const from = rawStart < 0 ? Math.max(len + rawStart, 0) : Math.min(rawStart, len);
    const rawEnd = end === undefined ? len : end;
    const to = rawEnd < 0 ? Math.max(len + rawEnd, 0) : Math.min(rawEnd, len);
    const clampedTo = Math.max(from, to);
    const count = clampedTo - from;
    const metaPatch: Partial<ResultMeta> | undefined =
      count < len
        ? {
            complete: false,
            incomplete:
              this.#meta.complete === false && this.#meta.incomplete
                ? this.#meta.incomplete
                : Object.freeze({ reason: "limit" as const }),
          }
        : undefined;
    return this.#sliceRange(from, clampedTo, metaPatch, false);
  }

  head(n?: number): TableImpl<S> {
    checkDetached(this.#state);
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) {
      fail("E-TYPE", `head() count must be a non-negative integer, got ${String(n)}.`);
    }
    return this.slice(0, n ?? 10);
  }

  tail(n?: number): TableImpl<S> {
    checkDetached(this.#state);
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) {
      fail("E-TYPE", `tail() count must be a non-negative integer, got ${String(n)}.`);
    }
    const count = n ?? 10;
    return this.slice(Math.max(0, this.#numRows - count), this.#numRows);
  }

  toLocal<R extends Schema = S>(this: TableImpl<R>, options?: LocalFrameOptions): LocalFrame<R> {
    checkDetached(this.#state);
    const factory = getToLocal();
    if (!factory) {
      fail("E-CAPABILITY", "Table.toLocal() requires the core @chdf/chdf runtime (not available in compiler-free @chdf/chdf/sealed).", {
        suggestion: 'Import "@chdf/chdf" (or call toLocal(table) directly in tree-shaken bundles) to enable Table.toLocal().',
      });
    }
    return options === undefined ? factory(this as unknown as Table<R>) : factory(this as unknown as Table<R>, options);
  }

  toObjects(): RowJs<S>[] {
    checkDetached(this.#state);
    const n = this.#numRows;
    const out: RowJs<S>[] = new Array(n);
    for (let r = 0; r < n; r++) out[r] = this.#rowAt(r);
    return out;
  }

  toArrays(): unknown[][] {
    checkDetached(this.#state);
    const n = this.#numRows;
    const cols = this.#cols;
    const out: unknown[][] = new Array(n);
    for (let r = 0; r < n; r++) {
      const row = new Array<unknown>(cols.length);
      for (let c = 0; c < cols.length; c++) row[c] = cols[c]!.get(r);
      out[r] = row;
    }
    return out;
  }

  toSerializableRows(options?: SerializableRowsOptions): Record<string, unknown>[] {
    checkDetached(this.#state);
    return serializeTableRows(this as unknown as AnyTable, options);
  }

  toJson(options?: JsonWriteOptions): string {
    checkDetached(this.#state);
    return formatTableJson(this as unknown as AnyTable, options);
  }

  toCsv(options?: DelimitedWriteOptions): string {
    checkDetached(this.#state);
    return formatTableDelimited(this as unknown as AnyTable, ",", options);
  }

  toNdjson(options?: SerializableRowsOptions): string {
    checkDetached(this.#state);
    return formatTableNdjson(this as unknown as AnyTable, options);
  }

  toMarkdown(options?: TableMarkdownOptions): string {
    checkDetached(this.#state);
    if (options?.maxRows !== undefined) {
      if (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0) {
        fail("E-TYPE", "toMarkdown() maxRows must be a non-negative integer.");
      }
    }
    return formatTableMarkdown(this as never, options);
  }

  toHtml(options?: TablePreviewOptions): string {
    checkDetached(this.#state);
    if (options?.maxRows !== undefined && (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0)) {
      fail("E-TYPE", "toHtml() maxRows must be a non-negative integer.");
    }
    if (options?.showTypes !== undefined && typeof options.showTypes !== "boolean") {
      fail("E-TYPE", "toHtml() showTypes must be a boolean.");
    }
    if (options?.maxColWidth !== undefined && (typeof options.maxColWidth !== "number" || !Number.isInteger(options.maxColWidth) || options.maxColWidth < 1)) {
      fail("E-TYPE", "toHtml() maxColWidth must be a positive integer.");
    }
    return formatTableHtml(this as never, options);
  }

  show(options?: TablePreviewOptions): this {
    checkDetached(this.#state);
    if (options?.maxRows !== undefined && (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0)) {
      fail("E-TYPE", "show() maxRows must be a non-negative integer.");
    }
    if (options?.showTypes !== undefined && typeof options.showTypes !== "boolean") {
      fail("E-TYPE", "show() showTypes must be a boolean.");
    }
    if (options?.maxColWidth !== undefined && (typeof options.maxColWidth !== "number" || !Number.isInteger(options.maxColWidth) || options.maxColWidth < 1)) {
      fail("E-TYPE", "show() maxColWidth must be a positive integer.");
    }
    console.log(formatTablePreview(this as never, {
      maxRows: options?.maxRows ?? 20,
      ...(options?.showTypes !== undefined ? { showTypes: options.showTypes } : {}),
      ...(options?.maxColWidth !== undefined ? { maxColWidth: options.maxColWidth } : {}),
    }));
    return this;
  }

  toArrow(): Uint8Array {
    checkDetached(this.#state);
    const codec = getArrowCodec();
    if (!codec) notYet("Table.toArrow()", 'Import "@chdf/chdf/arrow" to enable ArrowStream encoding and decoding.');
    return codec.encode(this as unknown as Table);
  }

  nextCursor(keys: readonly string[]): string | null {
    checkDetached(this.#state);
    if (!Array.isArray(keys) || keys.length === 0) {
      fail("E-TYPE", "Table.nextCursor() requires a non-empty array of sort key column names.");
    }
    const cols: { readonly cursorKey: string; readonly col: Column<ColType> }[] = [];
    for (const k of keys) {
      if (typeof k !== "string" || !k) {
        fail("E-TYPE", `Table.nextCursor() key names must be non-empty strings, got ${String(k)}.`);
      }
      const direct = this.#byName.get(k);
      if (direct) {
        cols.push({ cursorKey: this.#cursorKeys?.get(k) ?? k, col: direct as unknown as Column<ColType> });
        continue;
      }
      let matched: ColumnImpl<ColType> | undefined;
      if (this.#cursorKeys) {
        for (const [renamed, orig] of this.#cursorKeys) {
          if (orig === k) {
            matched = this.#byName.get(renamed);
            break;
          }
        }
      }
      if (matched) {
        cols.push({ cursorKey: k, col: matched as unknown as Column<ColType> });
      } else {
        // Delegate to this.col() to raise the standard E-NAME diagnostic with suggestions.
        cols.push({ cursorKey: k, col: this.col(k as keyof S & string) as unknown as Column<ColType> });
      }
    }
    if (this.#numRows === 0) return null;
    const lastIdx = this.#numRows - 1;
    const cursor: Record<string, CursorValue> = {};
    for (let i = 0; i < cols.length; i++) {
      Object.defineProperty(cursor, cols[i]!.cursorKey, {
        value: cols[i]!.col.get(lastIdx) as CursorValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return encodeCursor(cursor);
  }

  detach(): readonly ArrayBuffer[] {
    checkDetached(this.#state);
    const buffers = new Set<ArrayBuffer>();
    for (const c of this.#cols) c.collectBuffers(buffers);
    this.#state.detached = true;
    const wasShared = this.#shared.refs > 1;
    if (this.#shared.refs > 0) this.#shared.refs--;
    const listeners = this.#state.listeners ? [...this.#state.listeners] : undefined;
    if (this.#state.listeners) this.#state.listeners.clear();
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Detach listeners must not prevent buffer transfer return.
        }
      }
    }
    return Object.freeze(wasShared ? [...buffers].map((b) => b.slice(0)) : [...buffers]);
  }

  toString(options?: TablePreviewOptions): string {
    if (options?.maxRows !== undefined && (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0)) {
      fail("E-TYPE", "toString() maxRows must be a non-negative integer.");
    }
    if (options?.maxColWidth !== undefined && (typeof options.maxColWidth !== "number" || !Number.isInteger(options.maxColWidth) || options.maxColWidth < 1)) {
      fail("E-TYPE", "toString() maxColWidth must be a positive integer.");
    }
    return this.#state.detached
      ? "Table (detached)"
      : formatTablePreview(this as never, {
          maxRows: options?.maxRows ?? 10,
          ...(options?.maxColWidth !== undefined ? { maxColWidth: options.maxColWidth } : {}),
        });
  }

  [INSPECT](): string {
    return this.#state.detached ? "Table (detached)" : formatTablePreview(this as never, { maxRows: 10 });
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    if (this.#state.detached) return jupyterBundle("Table (detached)");
    return jupyterBundle(
      formatTablePreview(this as never, { maxRows: 20 }),
      formatTableHtml(this as never, { maxRows: 20 }),
    );
  }
}

strict(TableImpl.prototype, {
  col: 1,
  rows: 0,
  at: 1,
  first: 0,
  last: 0,
  one: 0,
  maybeOne: 0,
  map: 1,
  filter: 1,
  slice: 2,
  head: 1,
  tail: 1,
  show: "1 maxRows showTypes maxColWidth",
  toLocal: "1 now",
  toObjects: 0,
  toArrays: 0,
  toSerializableRows: "1 bigintAsString",
  toJson: "1 pretty bigintAsString",
  toCsv: "1 delimiter header nullText lineEnding",
  toNdjson: "1 bigintAsString",
  toMarkdown: "1 maxRows",
  toHtml: "1 maxRows showTypes maxColWidth",
  toArrow: 0,
  nextCursor: 1,
  detach: 0,
  toString: "1 maxRows maxColWidth",
});

registerCursorFactories({
  makeDecimal: (unscaled, scale) => new DecimalValueImpl(unscaled, scale),
  makeInstant: (ticks, precision, tz) => new InstantValueImpl(ticks, precision as DateTimePrecision, tz),
  makeDate: (days) => new DateValueImpl(days),
});

// ---- Pure Table serialization helpers (shared by TableImpl and src/io.ts; L5, L10, decision 0212) ----

const DEFAULT_NULL_TOKEN_SET = new Set<string>(["", "NULL", "null", "\\N"]);

/** Convert any chdf result cell value to a JSON-safe value without float precision loss (L5). */
export function toJsonFriendly(value: unknown, bigintMode: "unsafe" | "always"): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    if (bigintMode === "always" || value < MIN_SAFE || value > MAX_SAFE) return value.toString();
    return Number(value);
  }
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (isDecimalValue(value)) return value.toString();
  if (isInstantValue(value)) return value.toISOString();
  if (isDateValue(value)) return value.toISOString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map((item) => toJsonFriendly(item, bigintMode));
  if (value instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of value) {
      Object.defineProperty(obj, String(k), {
        value: toJsonFriendly(v, bigintMode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return obj;
  }
  if (typeof value === "object") {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    const proto = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) {
      const obj: Record<string, unknown> = {};
      for (const k of Object.keys(value as Record<string, unknown>)) {
        Object.defineProperty(obj, k, {
          value: toJsonFriendly((value as Record<string, unknown>)[k], bigintMode),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return obj;
    }
  }
  return value;
}

function assertTableLike(table: unknown, what: string): AnyTable {
  if (
    table === null ||
    typeof table !== "object" ||
    !Array.isArray((table as AnyTable).columns) ||
    typeof (table as AnyTable).numRows !== "number" ||
    typeof (table as AnyTable).col !== "function"
  ) {
    fail("E-TYPE", `${what} expects a chdf Table.`);
  }
  return table as AnyTable;
}

function resolveBigintMode(options: SerializableRowsOptions | undefined, what: string): "unsafe" | "always" {
  const mode = options?.bigintAsString ?? "unsafe";
  if (mode !== "unsafe" && mode !== "always") {
    fail("E-TYPE", `${what} bigintAsString must be "unsafe" or "always", got ${JSON.stringify(mode)}.`);
  }
  return mode;
}

/** Convert a `chdf` `Table` or `AnyTable` into plain JSON-safe row objects suitable for `Response.json()` / `JSON.stringify()` (L5, L10). */
export function serializeTableRows(
  table: AnyTable,
  options?: SerializableRowsOptions,
  what = "toSerializableRows()",
): Record<string, unknown>[] {
  const t = assertTableLike(table, what);
  const mode = resolveBigintMode(options, what);
  const names = t.columns.map((c) => c.name);
  const cols = names.map((name) => t.col(name));
  if (cols.length > 0) void cols[0]!.length;
  const n = t.numRows;
  const out: Record<string, unknown>[] = new Array(n);
  for (let r = 0; r < n; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      Object.defineProperty(obj, names[c]!, {
        value: toJsonFriendly(cols[c]!.get(r), mode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    out[r] = obj;
  }
  return out;
}

/** Serialize a `chdf` `Table` or `AnyTable` to a lossless JSON array string (L5, L10). */
export function formatTableJson(table: AnyTable, options?: JsonWriteOptions): string {
  const t = assertTableLike(table, "toJson()");
  let indent: number | undefined;
  if (options?.pretty !== undefined) {
    if (typeof options.pretty === "boolean") {
      indent = options.pretty ? 2 : undefined;
    } else if (typeof options.pretty === "number" && Number.isInteger(options.pretty) && options.pretty >= 0) {
      indent = options.pretty;
    } else {
      fail("E-TYPE", `toJson() pretty must be a boolean or non-negative integer, got ${String(options.pretty)}.`);
    }
  }
  return JSON.stringify(serializeTableRows(t, options, "toJson()"), null, indent);
}

/** Serialize a `chdf` `Table` or `AnyTable` to newline-delimited JSON (NDJSON / JSONEachRow) (L5, L10). */
export function formatTableNdjson(table: AnyTable, options?: SerializableRowsOptions): string {
  const t = assertTableLike(table, "toNdjson()");
  const mode = resolveBigintMode(options, "toNdjson()");
  const names = t.columns.map((c) => c.name);
  const cols = names.map((name) => t.col(name));
  if (cols.length > 0) void cols[0]!.length;
  const n = t.numRows;
  const lines: string[] = new Array(n);
  for (let r = 0; r < n; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      Object.defineProperty(obj, names[c]!, {
        value: toJsonFriendly(cols[c]!.get(r), mode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    lines[r] = JSON.stringify(obj);
  }
  return lines.join("\n");
}

function formatDelimitedCell(value: unknown, nullText: string): string {
  if (value === null || value === undefined) return nullText;
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Object.is(value, -0) ? "0" : String(value);
  if (isDecimalValue(value)) return value.toString();
  if (isInstantValue(value)) return value.toISOString();
  if (isDateValue(value)) return value.toISOString();
  return JSON.stringify(toJsonFriendly(value, "unsafe"), (_k, v) =>
    typeof v === "number" && !Number.isFinite(v) ? String(v) : v,
  );
}

function quoteDelimitedField(text: string, delimiter: string): string {
  if (text.includes(delimiter) || text.includes('"') || text.includes("\n") || text.includes("\r")) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Serialize a `chdf` `Table` or `AnyTable` to RFC-4180 CSV or TSV text without float precision loss (L5, L10). */
export function formatTableDelimited(
  table: AnyTable,
  defaultDelimiter: string,
  options?: DelimitedWriteOptions,
  what = defaultDelimiter === "\t" ? "toTsv()" : "toCsv()",
): string {
  const t = assertTableLike(table, what);
  const delimiter = options?.delimiter ?? defaultDelimiter;
  if (typeof delimiter !== "string" || delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    fail("E-TYPE", `Delimiter must be a single character other than quote or newline, got ${JSON.stringify(delimiter)}.`);
  }
  const includeHeader = options?.header ?? true;
  if (typeof includeHeader !== "boolean") {
    fail("E-TYPE", `${what} header must be a boolean, got ${typeof includeHeader}.`);
  }
  const nullText = options?.nullText ?? "";
  if (typeof nullText !== "string") {
    fail("E-TYPE", `${what} nullText must be a string, got ${typeof nullText}.`);
  }
  const lineEnding = options?.lineEnding ?? "\n";
  if (lineEnding !== "\n" && lineEnding !== "\r\n") {
    fail("E-TYPE", `${what} lineEnding must be "\\n" or "\\r\\n", got ${JSON.stringify(lineEnding)}.`);
  }

  const cols = t.columns.map((c) => t.col(c.name));
  const lines: string[] = [];
  if (includeHeader) {
    lines.push(t.columns.map((c) => quoteDelimitedField(c.name, delimiter)).join(delimiter));
  }
  const n = t.numRows;
  for (let r = 0; r < n; r++) {
    const cells = new Array<string>(cols.length);
    for (let c = 0; c < cols.length; c++) {
      const val = cols[c]!.get(r);
      const formatted = formatDelimitedCell(val, nullText);
      cells[c] =
        val === null || val === undefined
          ? quoteDelimitedField(formatted, delimiter)
          : formatted === "" || formatted === nullText || DEFAULT_NULL_TOKEN_SET.has(formatted)
            ? `"${formatted.replace(/"/g, '""')}"`
            : quoteDelimitedField(formatted, delimiter);
    }
    lines.push(cells.join(delimiter));
  }
  const out = lines.join(lineEnding);
  // A 1-column CSV whose final row is empty (unquoted nullText === "") needs a trailing lineEnding
  // so RFC-4180 parsers distinguish the final null record from a trailing POSIX newline at EOF.
  if (cols.length === 1 && n > 0 && lines[lines.length - 1] === "") {
    return out + lineEnding;
  }
  return out;
}

/** Strip `LowCardinality(...)` and `SimpleAggregateFunction(f, ...)` recursively so schema drift ignores storage wrappers (§6.2, decision 0110). */
export function stripLowCardinality(typeText: string): string {
  const re = /\b(?:LowCardinality\(|SimpleAggregateFunction\(\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*)/g;
  let cur = typeText;
  for (;;) {
    re.lastIndex = 0;
    const m = re.exec(cur);
    if (!m) return cur;
    const start = m.index;
    const innerStart = start + m[0].length;
    let depth = 1;
    let quoted = false;
    let end = -1;
    for (let i = innerStart; i < cur.length; i++) {
      const ch = cur[i]!;
      if (quoted) {
        if (ch === "\\") i++;
        else if (ch === "'") quoted = false;
      } else if (ch === "'") {
        quoted = true;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        if (--depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) return cur;
    cur = cur.slice(0, start) + cur.slice(innerStart, end) + cur.slice(end + 1);
  }
}

/** Compare expected offline schema with authoritative result columns (§6.2). */
export function computeSchemaDrift(
  expected: readonly ResultColumn[] | undefined,
  actual: readonly ResultColumn[],
): readonly { readonly column: string; readonly expected: string; readonly actual: string }[] | undefined {
  if (!expected) return undefined;
  const byName = new Map(expected.map((c) => [c.name, c]));
  const drift: { readonly column: string; readonly expected: string; readonly actual: string }[] = [];
  for (const col of actual) {
    const exp = byName.get(col.name);
    if (!exp) continue;
    if (stripLowCardinality(exp.typeText) !== stripLowCardinality(col.typeText)) {
      drift.push(Object.freeze({ column: col.name, expected: exp.typeText, actual: col.typeText }));
    }
  }
  return drift.length ? Object.freeze(drift) : undefined;
}
