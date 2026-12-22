// Columnar results and exact JavaScript values (spec §6.3, §9.3, §9.7; L5).
// No non-float value ever passes through an IEEE double unless the caller
// explicitly opts in via `toFloat64Array({ allowPrecisionLoss: true })`.

import type {
  ChDtype,
  ColType,
  Column,
  ColumnStorage,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  DynamicSchema,
  InstantValue,
  JsOf,
  LocalFrame,
  LocalFrameOptions,
  ResultColumn,
  ResultMeta,
  RowJs,
  Schema,
  Table,
} from "../spec/contracts.ts";
import { getArrowCodec, getToLocal } from "./codec.ts";
import { fail, notYet } from "./errors.ts";
import { strict } from "./takes.ts";
import { civilDate, instantISO } from "./dtype.ts";
import { INSPECT, formatColumnPreview, formatTableMarkdown, formatTablePreview, type TableMarkdownOptions, type TablePreviewOptions } from "./format.ts";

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

function formatDecimal(unscaled: bigint, scale: number): string {
  if (scale <= 0) return unscaled.toString();
  const neg = unscaled < 0n;
  const digits = (neg ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const split = digits.length - scale;
  return `${neg ? "-" : ""}${digits.slice(0, split)}.${digits.slice(split)}`;
}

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

export class ColumnImpl<C extends ColType = ColType> implements Column<C> {
  readonly #info: ResultColumn;
  readonly #length: number;
  readonly #nullCount: number;
  readonly #storage: ColumnStorage;
  readonly #validity?: Uint8Array;
  readonly #read: (row: number) => unknown;
  readonly #state: DetachState;
  readonly #extraBuffers: readonly ArrayBuffer[];

  constructor(init: ColumnInit, state: DetachState) {
    this.#info = Object.freeze({ ...init.info });
    this.#length = init.length;
    this.#nullCount = init.nullCount;
    this.#storage = init.storage;
    this.#validity = init.validity;
    this.#read = init.readValue;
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
}

strict(ColumnImpl.prototype, { get: 1, toFloat64Array: "1 allowPrecisionLoss", toArray: 0 });

export const WITH_META = Symbol("withMeta");
export const SLICE = Symbol("slice");
export const IS_DETACHED = Symbol("isDetached");
export const BYTE_SIZE = Symbol("byteSize");
export const ON_DETACH = Symbol("onDetach");

function sliceStorage(storage: ColumnStorage, limit: number): ColumnStorage {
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
      return { kind: storage.kind, values: storage.values.subarray(0, limit) } as ColumnStorage;
    case "bool":
      return { kind: "bool", bits: storage.bits.subarray(0, (limit + 7) >> 3) };
    case "wide":
      return {
        kind: "wide",
        limbs: storage.limbs.subarray(0, limit * storage.limbsPerValue),
        limbsPerValue: storage.limbsPerValue,
        signed: storage.signed,
      };
    case "utf8":
      return { kind: "utf8", offsets: storage.offsets.subarray(0, limit + 1), bytes: storage.bytes };
    case "dictionary":
      return { kind: "dictionary", codes: storage.codes.subarray(0, limit), dictionary: storage.dictionary };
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

  constructor(numRows: number, colInits: readonly ColumnInit[], meta: ResultMeta, state: DetachState = { detached: false }) {
    this.#state = state;
    this.#inits = colInits;
    this.#numRows = numRows;
    this.#cols = colInits.map((init) => new ColumnImpl(init, this.#state));
    this.#columns = Object.freeze(this.#cols.map((c) => c.info));
    this.#byName = new Map(this.#cols.map((c) => [c.info.name, c]));
    this.#meta = Object.freeze(meta);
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

  /** @internal Return a view over the same buffers and detach state with updated metadata (e.g. cache: "inflight"). */
  [WITH_META](patch: Partial<ResultMeta>): TableImpl<S> {
    checkDetached(this.#state);
    return new TableImpl<S>(this.#numRows, this.#inits, { ...this.#meta, ...patch }, this.#state);
  }

  /** @internal Zero-copy prefix view over the first `limit` rows, sharing buffers and detach state (§9.5, L6). */
  [SLICE](limit: number, metaPatch?: Partial<ResultMeta>): TableImpl<S> {
    checkDetached(this.#state);
    const n = Math.max(0, Math.min(limit, this.#numRows));
    const sliced: ColumnInit[] = this.#inits.map((init) => {
      let nullCount = 0;
      let validity: Uint8Array | undefined;
      if (init.validity) {
        for (let i = 0; i < n; i++) if (!isValidBit(init.validity, i)) nullCount++;
        if (nullCount > 0) validity = init.validity.subarray(0, (n + 7) >> 3);
      }
      return {
        info: init.info,
        length: n,
        nullCount,
        storage: sliceStorage(init.storage, n),
        ...(validity ? { validity } : {}),
        readValue: init.readValue,
        ...(init.extraBuffers ? { extraBuffers: init.extraBuffers } : {}),
      };
    });
    return new TableImpl<S>(n, sliced, metaPatch ? { ...this.#meta, ...metaPatch } : this.#meta, this.#state);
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
    const cols = this.#cols;
    const names = cols.map((c) => c.info.name);
    for (let r = 0; r < n; r++) {
      checkDetached(this.#state);
      const obj: Record<string, unknown> = Object.create(null);
      for (let c = 0; c < cols.length; c++) obj[names[c]!] = cols[c]!.get(r);
      yield obj as RowJs<S>;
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
    const cols = this.#cols;
    const names = cols.map((c) => c.info.name);
    const out: RowJs<S>[] = new Array(n);
    for (let r = 0; r < n; r++) {
      const row: Record<string, unknown> = {};
      for (let c = 0; c < cols.length; c++) {
        Object.defineProperty(row, names[c]!, {
          value: cols[c]!.get(r),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      out[r] = row as RowJs<S>;
    }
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

  toMarkdown(options?: TableMarkdownOptions): string {
    checkDetached(this.#state);
    if (options?.maxRows !== undefined) {
      if (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0) {
        fail("E-TYPE", "toMarkdown() maxRows must be a non-negative integer.");
      }
    }
    return formatTableMarkdown(this as never, options);
  }

  toArrow(): Uint8Array {
    checkDetached(this.#state);
    const codec = getArrowCodec();
    if (!codec) notYet("Table.toArrow()", 'Import "@chdf/chdf/arrow" to enable ArrowStream encoding and decoding.');
    return codec.encode(this as unknown as Table);
  }

  detach(): readonly ArrayBuffer[] {
    checkDetached(this.#state);
    const buffers = new Set<ArrayBuffer>();
    for (const c of this.#cols) c.collectBuffers(buffers);
    this.#state.detached = true;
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
    return Object.freeze([...buffers]);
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
  toLocal: "1 now",
  toObjects: 0,
  toArrays: 0,
  toMarkdown: "1 maxRows",
  toArrow: 0,
  detach: 0,
  toString: "1 maxRows maxColWidth",
});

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
