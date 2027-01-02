// Pure client-side & browser Table I/O (`@chdf/chdf/io`, #362, decision 0121).
//
// Zero-dependency, synchronous (L10), browser- and Node-compatible readers and writers
// for immutable `chdf` `Table` values:
// - Readers -> `Table`: `fromArrow`, `fromRows`, `fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`
// - Writers <- `Table`: `toCsv`, `toTsv`, `toJson`, `toNdjson`
// - Schema <- Query: `toJsonSchema`
//
// Preserves exact `DecimalValue`, `InstantValue`, `DateValue`, and wide `bigint` values without
// IEEE-754 float precision loss (L5). Every returned `Table` works directly with `toLocal()`,
// `table.toArrow()`, `table.col()`, `table.rows()`, and `table.detach()`.

import type {
  AnyTable,
  ChDtype,
  DelimitedHeaderSchema,
  DelimitedWriteOptions,
  DynamicSchema,
  InferredInlineSchema,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  JsonWriteOptions,
  QueryJsonSchema,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  SerializableRowsOptions,
  Table,
} from "../spec/contracts.ts";
import "./arrow.ts";
import { getArrowCodec } from "./codec.ts";
import { fail, notYet } from "./errors.ts";
import { formatTableMarkdown, type TableMarkdownOptions } from "./format.ts";
import { toJsonSchema } from "./jsonschema.ts";
import { buildColumn } from "./local.ts";
import {
  PROJECT_COLUMNS,
  TableImpl,
  formatTableDelimited,
  formatTableJson,
  formatTableNdjson,
  serializeTableRows,
  type ColumnInit,
} from "./result.ts";
import { LOCAL_IO_META, buildTableFromRawColumns, coerceValue, isTypeSpec, resolveSchemaSpec, rowsToTable } from "./rows.ts";
import { atMost, given, isPlainObject } from "./takes.ts";

export { toJsonSchema };
export type {
  DelimitedWriteOptions,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  JsonWriteOptions,
  QueryJsonSchema,
  SerializableRowsOptions,
  TableMarkdownOptions,
};

// ---- Public option types ----------------------------------------------------

export interface DelimitedReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Field delimiter character (default `","` for `fromCsv`, `"\t"` for `fromTsv`). */
  readonly delimiter?: string;
  /**
   * Column headers:
   * - `true` (default): first row supplies column names,
   * - `false`: auto-generate `c1`, `c2`, ... and treat the first row as data,
   * - `readonly string[]`: use these column names and treat the first row as data.
   */
  readonly header?: boolean | readonly string[];
  /**
   * Unquoted field tokens interpreted as SQL `NULL` (default `["", "NULL", "null", "\\N"]`).
   * Pass `[]` to keep every empty field as `""`.
   */
  readonly nullValues?: readonly string[];
  /** Optional explicit static schema spec (`t.*`); skips inference and types the returned `Table`. */
  readonly columns?: Spec;
  /** Infer ClickHouse scalar types from values when `columns` is omitted (default `true`). */
  readonly infer?: boolean;
  /** Trim leading/trailing ASCII spaces and tabs around unquoted fields (default `false`). */
  readonly trim?: boolean;
}

export interface RowsReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Optional explicit static schema spec (`t.*`); skips inference and types the returned `Table`. */
  readonly columns?: Spec;
}

export interface FromArrowOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Optional explicit static schema spec (`t.*`); validates Arrow fields (`E-NAME` / `E-TYPE`) and aligns column order. */
  readonly columns?: Spec;
}

// ---- RFC-4180 CSV / TSV parser ----------------------------------------------

function isDefaultNullToken(raw: string): boolean {
  const len = raw.length;
  if (len === 0) return true;
  if (len === 2) return raw.charCodeAt(0) === 92 && raw.charCodeAt(1) === 78; // "\\N"
  if (len === 4) return raw === "NULL" || raw === "null";
  return false;
}

/**
 * Zero-`ParsedCell` RFC-4180 CSV/TSV scanner using `charCodeAt`.
 * Invokes `onField(colIdx, value, quoted)` for each field and `onRowEnd(fieldCount, wasBlank)` after each record.
 */
function scanDelimited(
  input: string,
  delimiter: string,
  trim: boolean,
  onField: (colIdx: number, value: string, quoted: boolean) => void,
  onRowEnd: (fieldCount: number, wasBlank: boolean) => void,
): void {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    fail("E-TYPE", `Delimiter must be a single character other than quote or newline, got ${JSON.stringify(delimiter)}.`);
  }
  const delimCode = delimiter.charCodeAt(0);
  const startOffset = input.length > 0 && input.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = input.length;
  if (startOffset === len) return;

  let i = startOffset;
  let recordNum = 1;
  let colIdx = 0;
  let rowSingleUnquotedEmpty = true;

  while (i < len) {
    let fieldStart = i;
    if (trim) {
      while (fieldStart < len) {
        const c = input.charCodeAt(fieldStart);
        if ((c === 32 || c === 9) && c !== delimCode) fieldStart++;
        else break;
      }
    }

    if (fieldStart < len && input.charCodeAt(fieldStart) === 34) {
      // Quoted field: slice contiguous runs between quotes instead of char-by-char concatenation.
      i = fieldStart + 1;
      let segStart = i;
      let parts: string[] | undefined;
      let closed = false;
      while (i < len) {
        if (input.charCodeAt(i) === 34) {
          if (i + 1 < len && input.charCodeAt(i + 1) === 34) {
            if (!parts) parts = [input.slice(segStart, i)];
            else parts.push(input.slice(segStart, i));
            i += 2;
            segStart = i;
          } else {
            const endSeg = input.slice(segStart, i);
            const value = parts ? (parts.push(endSeg), parts.join('"')) : endSeg;
            i++;
            closed = true;
            if (trim) {
              while (i < len) {
                const c = input.charCodeAt(i);
                if ((c === 32 || c === 9) && c !== delimCode) i++;
                else break;
              }
            }
            onField(colIdx++, value, true);
            rowSingleUnquotedEmpty = false;
            if (i < len) {
              const next = input.charCodeAt(i);
              if (next === delimCode) {
                i++;
                if (i === len) {
                  onField(colIdx++, "", false);
                  onRowEnd(colIdx, false);
                }
              } else if (next === 13 || next === 10) {
                if (next === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
                else i++;
                onRowEnd(colIdx, false);
                recordNum++;
                colIdx = 0;
                rowSingleUnquotedEmpty = true;
              } else {
                fail("E-TYPE", `Malformed delimited input: unexpected character ${JSON.stringify(input[i]!)} after closing quote on record ${recordNum}.`);
              }
            } else {
              onRowEnd(colIdx, false);
            }
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) {
        fail("E-TYPE", `Malformed delimited input: unclosed quoted field on record ${recordNum}.`);
      }
    } else {
      // Unquoted field
      const start = i;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === delimCode || c === 13 || c === 10) break;
        i++;
      }
      let fs = start;
      let fe = i;
      if (trim) {
        while (fs < fe) {
          const c = input.charCodeAt(fs);
          if ((c === 32 || c === 9) && c !== delimCode) fs++;
          else break;
        }
        while (fe > fs) {
          const c = input.charCodeAt(fe - 1);
          if ((c === 32 || c === 9) && c !== delimCode) fe--;
          else break;
        }
      }
      const value = fs === fe ? "" : input.slice(fs, fe);
      if (colIdx === 0) rowSingleUnquotedEmpty = value.length === 0;
      else rowSingleUnquotedEmpty = false;
      onField(colIdx++, value, false);

      if (i < len) {
        const next = input.charCodeAt(i);
        if (next === delimCode) {
          i++;
          if (i === len) {
            onField(colIdx++, "", false);
            onRowEnd(colIdx, false);
          }
        } else {
          if (next === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
          else i++;
          onRowEnd(colIdx, colIdx === 1 && rowSingleUnquotedEmpty);
          recordNum++;
          colIdx = 0;
          rowSingleUnquotedEmpty = true;
        }
      } else {
        onRowEnd(colIdx, colIdx === 1 && rowSingleUnquotedEmpty);
      }
    }
  }
}

// ---- Readers -> Table -------------------------------------------------------

/**
 * Decode an Apache Arrow IPC stream (`ArrowStream`) or Arrow IPC File (`.arrow` / `.feather`, `ARROW1` magic)
 * into an immutable `chdf` `Table`. Pass `{ columns }` to validate Arrow fields (`E-NAME` / `E-TYPE`)
 * and align column order zero-copy into `Table<SchemaOfSpec<Spec>>`. Pure and synchronous (L10).
 */
export function fromArrow<Spec extends SchemaSpec>(
  bytes: Uint8Array | ArrayBuffer,
  options: FromArrowOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromArrow<S extends Schema = DynamicSchema>(
  bytes: Uint8Array | ArrayBuffer,
  options?: FromArrowOptions<undefined>,
): Table<S>;
export function fromArrow(
  bytes: Uint8Array | ArrayBuffer,
  options?: FromArrowOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromArrow", 2, arguments.length);
  const columns = validateRowsReadOptions(options, "fromArrow");
  const expected = columns ? resolveSchemaSpec(columns) : undefined;
  const u8 = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : fail("E-TYPE", "fromArrow() expects a Uint8Array or ArrayBuffer.");
  const codec = getArrowCodec();
  if (!codec) notYet("fromArrow()", 'Import "@chdf/chdf/arrow" to enable ArrowStream decoding.');
  const isArrowFile =
    u8.byteLength >= 6 &&
    u8[0] === 0x41 &&
    u8[1] === 0x52 &&
    u8[2] === 0x52 &&
    u8[3] === 0x4f &&
    u8[4] === 0x57 &&
    u8[5] === 0x31;
  let decoded: Table;
  if (isArrowFile) {
    if (!codec.decodeFile) {
      fail("E-CAPABILITY", "Arrow IPC File (.arrow/.feather) decoding is not supported by the registered Arrow codec.", {
        suggestion: 'Import "@chdf/chdf/arrow" or pass an Arrow IPC Stream (ArrowStream) buffer.',
      });
    }
    decoded = codec.decodeFile(u8, LOCAL_IO_META, expected);
  } else {
    const err = codec.checkFraming(u8);
    if (err) fail("E-STREAM-TRUNCATED", err);
    decoded = codec.decode(u8, LOCAL_IO_META, expected);
  }
  if (!expected) return decoded;
  const byName = new Map(decoded.columns.map((c) => [c.name, c]));
  for (const exp of expected) {
    if (!byName.has(exp.name)) {
      fail("E-NAME", `fromArrow({ columns }) column ${JSON.stringify(exp.name)} not found in Arrow schema (available: ${decoded.columns.map((c) => c.name).join(", ") || "none"}).`, {
        suggestion: "Check column names in { columns } against the Arrow schema.",
      });
    }
  }
  const drift = decoded.meta.schemaDrift;
  if (drift && drift.length > 0) {
    const summary = drift.map((d) => `${d.column} (expected ${d.expected}, got ${d.actual})`).join(", ");
    fail("E-TYPE", `fromArrow({ columns }) schema mismatch: ${summary}.`, {
      suggestion: "Align { columns } types with the Arrow schema.",
    });
  }
  if (decoded instanceof TableImpl) {
    const names = expected.map((c) => c.name);
    const aligned =
      decoded.columns.length === names.length &&
      names.every((n, i) => decoded.columns[i]!.name === n);
    return aligned ? decoded : decoded[PROJECT_COLUMNS](names);
  }
  return decoded;
}

function validateRowsReadOptions(options: unknown, what: string): SchemaSpec | undefined {
  if (options === undefined) return undefined;
  if (isPlainObject(options)) {
    const keys = Object.keys(options);
    if (keys.some((k) => k !== "columns" && isTypeSpec(options[k]))) {
      fail("E-TYPE", `${what}() takes an options object { columns: schema }, not a bare column schema as its second argument.`, {
        suggestion: `Wrap the schema in { columns }: ${what}(rows, { columns: { ... } }).`,
      });
    }
    if ("columns" in options && isTypeSpec(options["columns"])) {
      fail("E-TYPE", `${what}({ columns }) expects a schema object mapping column names to type specs from t, not a single TypeSpec.`, {
        suggestion: `Wrap the schema in { columns }: ${what}(rows, { columns: { columns: ... } }).`,
      });
    }
  }
  const opts = given(options, what, "columns");
  if (opts["columns"] !== undefined) {
    if (!isPlainObject(opts["columns"])) {
      fail("E-TYPE", `${what}({ columns }) must be a plain object mapping column names to type specs from t.`, {
        suggestion: `Pass e.g. ${what}(rows, { columns: { id: t.Int64 } }).`,
      });
    }
    return opts["columns"] as SchemaSpec;
  }
  return undefined;
}

/** Build an immutable `chdf` `Table` from JavaScript row objects with automatic or explicit schema. */
export function fromRows<Spec extends SchemaSpec>(
  rows: readonly object[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromRows<const Row extends object>(
  rows: readonly Row[],
  options?: RowsReadOptions<undefined>,
): Table<InferredInlineSchema<Row>>;
export function fromRows<S extends Schema = DynamicSchema>(
  rows: readonly object[],
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromRows(
  rows: readonly object[],
  options?: RowsReadOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromRows", 2, arguments.length);
  const columns = validateRowsReadOptions(options, "fromRows");
  return rowsToTable(rows, buildColumn, {
    ...(columns ? { columns } : {}),
    what: "fromRows()",
  });
}

function readDelimited(
  text: string,
  defaultDelimiter: string,
  rawOptions: DelimitedReadOptions<SchemaSpec | undefined> | undefined,
  what: string,
): Table<DynamicSchema> {
  if (typeof text !== "string") fail("E-TYPE", `${what}() expects a string input.`);
  const options = given(
    rawOptions,
    what,
    "delimiter",
    "header",
    "nullValues",
    "columns",
    "infer",
    "trim",
  ) as DelimitedReadOptions<SchemaSpec | undefined>;
  if (options.columns !== undefined && (!isPlainObject(options.columns) || isTypeSpec(options.columns))) {
    fail("E-TYPE", `${what}({ columns }) must be a plain object mapping column names to type specs from t.`, {
      suggestion: `Pass e.g. ${what}(text, { columns: { id: t.Int64 } }).`,
    });
  }
  const delimiter = options.delimiter ?? defaultDelimiter;
  const headerOpt = options.header ?? true;
  const hasCustomNulls = options.nullValues !== undefined;
  const nullSet = hasCustomNulls ? new Set(options.nullValues!) : undefined;
  const isNullToken = hasCustomNulls ? (raw: string): boolean => nullSet!.has(raw) : isDefaultNullToken;
  const emptyIsNull = isNullToken("");
  const infer = options.infer ?? true;
  const trim = options.trim ?? false;

  const emptyResult = (): Table<DynamicSchema> => {
    if (options.columns) {
      return buildTableFromRawColumns([], [], 0, buildColumn, { columns: options.columns, parseStrings: true, infer });
    }
    if (Array.isArray(headerOpt)) {
      return buildTableFromRawColumns(headerOpt, headerOpt.map(() => []), 0, buildColumn, { parseStrings: true, infer: false });
    }
    return new TableImpl(0, [], LOCAL_IO_META) as unknown as Table<DynamicSchema>;
  };

  const dedupeNames = (rawNames: string[]): string[] => {
    const usedNames = new Set<string>();
    for (let i = 0; i < rawNames.length; i++) {
      let candidate = rawNames[i]!;
      if (usedNames.has(candidate)) {
        let suffix = 2;
        while (usedNames.has(`${candidate}_${suffix}`)) suffix++;
        candidate = `${candidate}_${suffix}`;
        rawNames[i] = candidate;
      }
      usedNames.add(candidate);
    }
    return rawNames;
  };

  // Fast path: header row (`true`) or explicit header names (`string[]`) stream straight into columns.
  if (headerOpt === true || Array.isArray(headerOpt)) {
    let names: string[] | undefined = Array.isArray(headerOpt) ? dedupeNames([...headerOpt]) : undefined;
    let numCols = names ? names.length : 0;
    let seenAnyNonBlank = false;
    let seenAnyRecord = false;
    let headerCaptured = Array.isArray(headerOpt);
    let headerDraft: string[] | undefined = headerOpt === true ? [] : undefined;
    let rawCols: (string | null)[][] | undefined;

    // Explicit schema fast path: coerce mapped columns directly and drop unmapped CSV columns.
    const infos = options.columns ? resolveSchemaSpec(options.columns) : undefined;
    let targetOfCol: Int32Array | undefined;
    let missingTargets: number[] | undefined;
    let schemaNames: string[] | undefined;
    let schemaDtypes: ChDtype[] | undefined;
    let coercedCols: unknown[][] | undefined;

    const initColumnBuffers = (resolvedNames: string[]): void => {
      numCols = resolvedNames.length;
      if (infos) {
        const sLen = infos.length;
        schemaNames = new Array<string>(sLen);
        schemaDtypes = new Array<ChDtype>(sLen);
        coercedCols = new Array(sLen);
        const mapped = new Uint8Array(sLen);
        const nameToTarget = new Map<string, number>();
        for (let i = 0; i < sLen; i++) {
          const info = infos[i]!;
          schemaNames[i] = info.name;
          schemaDtypes[i] = info.dtype;
          coercedCols[i] = [];
          nameToTarget.set(info.name, i);
        }
        targetOfCol = new Int32Array(numCols);
        for (let c = 0; c < numCols; c++) {
          const t = nameToTarget.get(resolvedNames[c]!) ?? -1;
          targetOfCol[c] = t;
          if (t >= 0) mapped[t] = 1;
        }
        const missing: number[] = [];
        for (let t = 0; t < sLen; t++) if (mapped[t] === 0) missing.push(t);
        missingTargets = missing;
      } else {
        rawCols = new Array(numCols);
        for (let c = 0; c < numCols; c++) rawCols[c] = [];
      }
    };

    if (names) initColumnBuffers(names);

    let pendingBlanks = 0;
    let rowIdx = 0;
    let writtenCols = 0;

    const flushPendingBlanks = (): void => {
      if (pendingBlanks === 0) return;
      const blankFirst = emptyIsNull ? null : "";
      if (infos && coercedCols && targetOfCol) {
        const sLen = infos.length;
        const firstTarget = numCols > 0 ? targetOfCol[0]! : -1;
        while (pendingBlanks > 0) {
          pendingBlanks--;
          const r = rowIdx++;
          for (let t = 0; t < sLen; t++) {
            coercedCols[t]![r] = t === firstTarget ? blankFirst : null;
          }
        }
      } else if (rawCols) {
        while (pendingBlanks > 0) {
          pendingBlanks--;
          const r = rowIdx++;
          if (numCols > 0) rawCols[0]![r] = blankFirst;
          for (let c = 1; c < numCols; c++) rawCols[c]![r] = null;
        }
      }
    };

    const fillMissingInRow = (r: number, count: number): void => {
      if (infos && targetOfCol && coercedCols && missingTargets) {
        for (let c = count; c < numCols; c++) {
          const t = targetOfCol[c]!;
          if (t >= 0) coercedCols[t]![r] = null;
        }
        for (let i = 0; i < missingTargets.length; i++) {
          coercedCols[missingTargets[i]!]![r] = null;
        }
      } else if (rawCols) {
        for (let c = count; c < numCols; c++) {
          rawCols[c]![r] = null;
        }
      }
    };

    let deferredFirstField: string | null = null;
    let hasDeferredFirst = false;

    scanDelimited(
      text,
      delimiter,
      trim,
      (colIdx, value, quoted) => {
        if (!headerCaptured) {
          headerDraft!.push(value.length > 0 ? value : `c${colIdx + 1}`);
          return;
        }
        if (colIdx >= numCols) return;
        const val = !quoted && isNullToken(value) ? null : value;
        if (colIdx === 0 && numCols > 1 && !quoted && value.length === 0) {
          // Defer writing until we know whether this is a blank multi-column line (possibly trailing EOF blank).
          deferredFirstField = val;
          hasDeferredFirst = true;
          writtenCols = 1;
          return;
        }
        if (pendingBlanks > 0) flushPendingBlanks();
        if (hasDeferredFirst) {
          hasDeferredFirst = false;
          if (infos && targetOfCol && coercedCols) {
            const t0 = targetOfCol[0]!;
            if (t0 >= 0) coercedCols[t0]![rowIdx] = deferredFirstField;
          } else if (rawCols) {
            rawCols[0]![rowIdx] = deferredFirstField;
          }
          deferredFirstField = null;
        }
        if (infos && targetOfCol && coercedCols) {
          const t = targetOfCol[colIdx]!;
          if (t >= 0) coercedCols[t]![rowIdx] = val;
        } else if (rawCols) {
          rawCols[colIdx]![rowIdx] = val;
        }
        writtenCols = colIdx + 1;
      },
      (fieldCount, wasBlank) => {
        seenAnyRecord = true;
        if (!wasBlank) seenAnyNonBlank = true;
        if (!headerCaptured) {
          headerCaptured = true;
          names = dedupeNames(headerDraft!);
          headerDraft = undefined;
          initColumnBuffers(names);
          writtenCols = 0;
          return;
        }
        // Buffer blank lines on multi-column inputs so trailing EOF blanks are discarded without coercing.
        if (wasBlank && numCols > 1) {
          hasDeferredFirst = false;
          deferredFirstField = null;
          pendingBlanks++;
          writtenCols = 0;
          return;
        }
        if (pendingBlanks > 0) flushPendingBlanks();
        const r = rowIdx++;
        if (hasDeferredFirst) {
          hasDeferredFirst = false;
          if (infos && targetOfCol && coercedCols) {
            const t0 = targetOfCol[0]!;
            if (t0 >= 0) coercedCols[t0]![r] = deferredFirstField;
          } else if (rawCols) {
            rawCols[0]![r] = deferredFirstField;
          }
          deferredFirstField = null;
        } else if (wasBlank && numCols === 1) {
          if (infos && targetOfCol && coercedCols) {
            const t0 = targetOfCol[0]!;
            if (t0 >= 0) coercedCols[t0]![r] = emptyIsNull ? null : "";
          } else if (rawCols) {
            rawCols[0]![r] = emptyIsNull ? null : "";
          }
        }
        const count = wasBlank && numCols === 1 ? 1 : Math.min(writtenCols, fieldCount);
        if (count < numCols || (missingTargets && missingTargets.length > 0)) {
          fillMissingInRow(r, count);
        }
        writtenCols = 0;
      },
    );

    if (!seenAnyRecord || (!seenAnyNonBlank && (!Array.isArray(headerOpt) || headerOpt.length > 1))) {
      return emptyResult();
    }

    if (infos && coercedCols && schemaDtypes && schemaNames) {
      // Coerce homogeneously column-by-column so V8 keeps each loop monomorphic.
      const sLen = infos.length;
      const inits = new Array<ColumnInit>(sLen);
      for (let i = 0; i < sLen; i++) {
        const col = coercedCols[i]!;
        const dt = schemaDtypes[i]!;
        const name = schemaNames[i]!;
        for (let r = 0; r < rowIdx; r++) {
          col[r] = coerceValue(col[r], dt, name);
        }
        inits[i] = buildColumn(infos[i]!, col);
      }
      return new TableImpl(rowIdx, inits, LOCAL_IO_META) as unknown as Table<DynamicSchema>;
    }

    return buildTableFromRawColumns(names!, rawCols!, rowIdx, buildColumn, {
      parseStrings: true,
      infer,
    });
  }

  // `header: false`: collect zero-ParsedCell row arrays so width = max(row.length).
  const rows: (string | null)[][] = [];
  const blanks: boolean[] = [];
  let curRow: (string | null)[] = [];
  let width = 0;
  let allBlank = true;

  scanDelimited(
    text,
    delimiter,
    trim,
    (_colIdx, value, quoted) => {
      curRow.push(!quoted && isNullToken(value) ? null : value);
    },
    (fieldCount, wasBlank) => {
      if (!wasBlank) allBlank = false;
      if (fieldCount > width) width = fieldCount;
      rows.push(curRow);
      blanks.push(wasBlank);
      curRow = [];
    },
  );

  if (rows.length === 0 || allBlank) return emptyResult();

  const names = Array.from({ length: width }, (_, idx) => `c${idx + 1}`);
  let recordEnd = rows.length;
  if (width > 1) {
    while (recordEnd > 0 && blanks[recordEnd - 1]) recordEnd--;
  }
  const rawCols: (string | null)[][] = names.map(() => new Array<string | null>(recordEnd));
  for (let r = 0; r < recordEnd; r++) {
    const rec = rows[r]!;
    for (let c = 0; c < width; c++) {
      rawCols[c]![r] = c < rec.length ? rec[c]! : null;
    }
  }
  return buildTableFromRawColumns(names, rawCols, recordEnd, buildColumn, {
    ...(options.columns ? { columns: options.columns } : {}),
    parseStrings: true,
    infer,
  });
}

/** Parse RFC-4180 CSV text into an immutable `chdf` `Table`. */
export function fromCsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromCsv<const Text extends string>(
  text: Text,
  options?: DelimitedReadOptions<undefined> & { readonly header?: true; readonly delimiter?: "," },
): Table<DelimitedHeaderSchema<Text, ",">>;
export function fromCsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;
export function fromCsv(
  text: string,
  options?: DelimitedReadOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromCsv", 2, arguments.length);
  return readDelimited(text, ",", options, "fromCsv");
}

/** Parse tab-separated (TSV) text into an immutable `chdf` `Table`. */
export function fromTsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromTsv<const Text extends string>(
  text: Text,
  options?: DelimitedReadOptions<undefined> & { readonly header?: true; readonly delimiter?: "\t" },
): Table<DelimitedHeaderSchema<Text, "\t">>;
export function fromTsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;
export function fromTsv(
  text: string,
  options?: DelimitedReadOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromTsv", 2, arguments.length);
  return readDelimited(text, "\t", options, "fromTsv");
}

/** Parse a JSON array of row objects (string or already parsed array) into an immutable `chdf` `Table`. */
export function fromJson<Spec extends SchemaSpec>(
  input: string | readonly object[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromJson<const Row extends object>(
  input: readonly Row[],
  options?: RowsReadOptions<undefined>,
): Table<InferredInlineSchema<Row>>;
export function fromJson<S extends Schema = DynamicSchema>(
  input: string | readonly object[],
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromJson(
  input: string | readonly object[],
  options?: RowsReadOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromJson", 2, arguments.length);
  const columns = validateRowsReadOptions(options, "fromJson");
  let parsed: unknown;
  if (typeof input === "string") {
    const trimmed = input.startsWith("\uFEFF") ? input.slice(1).trim() : input.trim();
    if (trimmed === "") {
      return rowsToTable([], buildColumn, { ...(columns ? { columns } : {}), what: "fromJson()" });
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      fail("E-TYPE", `fromJson() failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = input;
  }
  if (!Array.isArray(parsed)) {
    fail("E-TYPE", "fromJson() expects a JSON array of row objects (use fromNdjson() for newline-delimited JSON).");
  }
  return rowsToTable(parsed as readonly object[], buildColumn, {
    ...(columns ? { columns } : {}),
    what: "fromJson()",
  });
}

/** Parse newline-delimited JSON (NDJSON / JSONEachRow) into an immutable `chdf` `Table`. */
export function fromNdjson<Spec extends SchemaSpec>(
  text: string,
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromNdjson<S extends Schema = DynamicSchema>(
  text: string,
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromNdjson(
  text: string,
  options?: RowsReadOptions<SchemaSpec | undefined>,
): unknown {
  atMost("fromNdjson", 2, arguments.length);
  const columns = validateRowsReadOptions(options, "fromNdjson");
  if (typeof text !== "string") fail("E-TYPE", "fromNdjson() expects a string.");
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      fail("E-TYPE", `fromNdjson() invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      fail("E-TYPE", `fromNdjson() line ${i + 1} must be a JSON object.`);
    }
    rows.push(obj as Record<string, unknown>);
  }
  return rowsToTable(rows, buildColumn, {
    ...(columns ? { columns } : {}),
    what: "fromNdjson()",
  });
}

// ---- Writers <- Table -------------------------------------------------------

/** Serialize an immutable `chdf` `Table` or `AnyTable` to RFC-4180 CSV text without float precision loss (L5, L10). */
export function toCsv(table: AnyTable, options?: DelimitedWriteOptions): string {
  return formatTableDelimited(table, ",", options, "toCsv()");
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to TSV text without float precision loss (L5, L10). */
export function toTsv(table: AnyTable, options?: DelimitedWriteOptions): string {
  return formatTableDelimited(table, "\t", options, "toTsv()");
}

/** Convert a `chdf` `Table` or `AnyTable` into plain JSON-safe row objects suitable for `Response.json(...)` or `JSON.stringify(...)` (L5, L10). */
export function toSerializableRows(table: AnyTable, options?: SerializableRowsOptions): Record<string, unknown>[] {
  return serializeTableRows(table, options, "toSerializableRows()");
}

/** Format an immutable `chdf` `Table` or `AnyTable` as a GitHub-Flavored Markdown table (L10). */
export function toMarkdown(table: AnyTable, options?: TableMarkdownOptions): string {
  atMost("toMarkdown", 2, arguments.length);
  if (table === null || typeof table !== "object" || !Array.isArray(table.columns) || typeof table.numRows !== "number" || typeof table.col !== "function") {
    fail("E-TYPE", "toMarkdown() expects a chdf Table.");
  }
  const opts = given(options, "toMarkdown", "maxRows") as TableMarkdownOptions;
  if (opts.maxRows !== undefined) {
    if (typeof opts.maxRows !== "number" || !Number.isInteger(opts.maxRows) || opts.maxRows < 0) {
      fail("E-TYPE", "toMarkdown() maxRows must be a non-negative integer.");
    }
  }
  if (typeof table.toMarkdown === "function") return table.toMarkdown(opts);
  return formatTableMarkdown(table as never, opts);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to a JSON array string without precision loss (L5, L10). */
export function toJson(table: AnyTable, options?: JsonWriteOptions): string {
  return formatTableJson(table, options);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to newline-delimited JSON (NDJSON / JSONEachRow) (L5, L10). */
export function toNdjson(table: AnyTable, options?: SerializableRowsOptions): string {
  return formatTableNdjson(table, options);
}

