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
} from "./result.ts";
import { LOCAL_IO_META, buildTableFromRawColumns, isTypeSpec, resolveSchemaSpec, rowsToTable } from "./rows.ts";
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

const DEFAULT_NULL_TOKENS: readonly string[] = Object.freeze(["", "NULL", "null", "\\N"]);

// ---- RFC-4180 CSV / TSV parser ----------------------------------------------

interface ParsedCell {
  readonly value: string;
  readonly quoted: boolean;
}

function parseDelimitedRecords(input: string, delimiter: string, trim = false): ParsedCell[][] {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    fail("E-TYPE", `Delimiter must be a single character other than quote or newline, got ${JSON.stringify(delimiter)}.`);
  }
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (text.length === 0) return [];

  const isTrimSpace = (ch: string): boolean => ch !== delimiter && (ch === " " || ch === "\t");
  const records: ParsedCell[][] = [];
  let row: ParsedCell[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    let fieldStart = i;
    if (trim) {
      while (fieldStart < len && isTrimSpace(text[fieldStart]!)) fieldStart++;
    }
    if (fieldStart < len && text[fieldStart] === '"') {
      // Quoted field (allowing leading/trailing ASCII spaces/tabs outside quotes when trim is enabled)
      i = fieldStart + 1;
      let field = "";
      let closed = false;
      while (i < len) {
        const ch = text[i]!;
        if (ch === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            field += '"';
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          field += ch;
          i++;
        }
      }
      if (!closed) {
        fail("E-TYPE", `Malformed delimited input: unclosed quoted field on record ${records.length + 1}.`);
      }
      if (trim) {
        while (i < len && isTrimSpace(text[i]!)) i++;
      }
      row.push({ value: field, quoted: true });
      if (i < len) {
        const next = text[i]!;
        if (next === delimiter) {
          i++;
          if (i === len) {
            row.push({ value: "", quoted: false });
            records.push(row);
            row = [];
          }
        } else if (next === "\r" || next === "\n") {
          if (next === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
          else i++;
          records.push(row);
          row = [];
        } else {
          fail("E-TYPE", `Malformed delimited input: unexpected character ${JSON.stringify(next)} after closing quote on record ${records.length + 1}.`);
        }
      } else {
        records.push(row);
        row = [];
      }
    } else {
      // Unquoted field
      const start = i;
      while (i < len) {
        const ch = text[i]!;
        if (ch === delimiter || ch === "\r" || ch === "\n") break;
        i++;
      }
      row.push({ value: text.slice(start, i), quoted: false });
      if (i < len) {
        const next = text[i]!;
        if (next === delimiter) {
          i++;
          if (i === len) {
            row.push({ value: "", quoted: false });
            records.push(row);
            row = [];
          }
        } else {
          if (next === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
          else i++;
          records.push(row);
          row = [];
        }
      } else {
        records.push(row);
        row = [];
      }
    }
  }

  return records;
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
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): Table<DynamicSchema> {
  if (typeof text !== "string") fail("E-TYPE", "Expected a string input.");
  const delimiter = options.delimiter ?? defaultDelimiter;
  const headerOpt = options.header ?? true;
  const nullSet = new Set(options.nullValues ?? DEFAULT_NULL_TOKENS);
  const infer = options.infer ?? true;
  const trim = options.trim ?? false;

  const isBlankRecord = (rec: readonly ParsedCell[]): boolean =>
    rec.length === 1 && !rec[0]!.quoted && (trim ? rec[0]!.value.trim() : rec[0]!.value) === "";

  const records = parseDelimitedRecords(text, delimiter, trim);
  const allBlank = records.length > 0 && records.every(isBlankRecord) && (!Array.isArray(headerOpt) || headerOpt.length > 1);
  if (records.length === 0 || allBlank) {
    if (options.columns) {
      return buildTableFromRawColumns([], [], 0, buildColumn, { columns: options.columns, parseStrings: true, infer });
    }
    if (Array.isArray(headerOpt)) {
      return buildTableFromRawColumns(headerOpt, headerOpt.map(() => []), 0, buildColumn, { parseStrings: true, infer: false });
    }
    return new TableImpl(0, [], LOCAL_IO_META) as unknown as Table<DynamicSchema>;
  }

  let names: string[];
  let dataStart: number;
  if (headerOpt === true) {
    names = records[0]!.map((cell, idx) => {
      const n = !cell.quoted && trim ? cell.value.trim() : cell.value;
      return n.length > 0 ? n : `c${idx + 1}`;
    });
    dataStart = 1;
  } else if (headerOpt === false) {
    const width = records.reduce((max, r) => Math.max(max, r.length), 0);
    names = Array.from({ length: width }, (_, idx) => `c${idx + 1}`);
    dataStart = 0;
  } else {
    names = [...headerOpt];
    dataStart = 0;
  }

  // Ensure unique column names
  const usedNames = new Set<string>();
  for (let i = 0; i < names.length; i++) {
    let candidate = names[i]!;
    if (usedNames.has(candidate)) {
      let suffix = 2;
      while (usedNames.has(`${candidate}_${suffix}`)) suffix++;
      candidate = `${candidate}_${suffix}`;
      names[i] = candidate;
    }
    usedNames.add(candidate);
  }

  // Strip trailing blank lines on multi-column inputs so extra EOF newlines do not emit phantom null rows
  // (1-column CSVs preserve trailing empty lines as RFC-4180 trailing null records, matching toCsv()).
  let recordEnd = records.length;
  if (names.length > 1) {
    while (recordEnd > dataStart && isBlankRecord(records[recordEnd - 1]!)) recordEnd--;
  }

  const numRows = recordEnd - dataStart;
  const rawCols: unknown[][] = names.map(() => new Array<unknown>(numRows));

  for (let r = 0; r < numRows; r++) {
    const rec = records[dataStart + r]!;
    for (let c = 0; c < names.length; c++) {
      const cell = rec[c];
      if (!cell) {
        rawCols[c]![r] = null;
        continue;
      }
      const rawText = !cell.quoted && trim ? cell.value.trim() : cell.value;
      if (!cell.quoted && nullSet.has(rawText)) {
        rawCols[c]![r] = null;
      } else {
        rawCols[c]![r] = rawText;
      }
    }
  }

  return buildTableFromRawColumns(names, rawCols, numRows, buildColumn, {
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
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): unknown {
  return readDelimited(text, ",", options);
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
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): unknown {
  return readDelimited(text, "\t", options);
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
  if (table === null || typeof table !== "object" || !Array.isArray(table.columns) || typeof table.numRows !== "number" || typeof table.col !== "function") {
    fail("E-TYPE", "toMarkdown() expects a chdf Table.");
  }
  if (options?.maxRows !== undefined) {
    if (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0) {
      fail("E-TYPE", "toMarkdown() maxRows must be a non-negative integer.");
    }
  }
  if (typeof table.toMarkdown === "function") return table.toMarkdown(options);
  return formatTableMarkdown(table as never, options);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to a JSON array string without precision loss (L5, L10). */
export function toJson(table: AnyTable, options?: JsonWriteOptions): string {
  return formatTableJson(table, options);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to newline-delimited JSON (NDJSON / JSONEachRow) (L5, L10). */
export function toNdjson(table: AnyTable, options?: SerializableRowsOptions): string {
  return formatTableNdjson(table, options);
}

