# 0077: Wire transport, capability probe, RowBinary results, and dynamic/view/inline/rawQuery sources (W1 + W2)

2026-11-30 · accepted · issues #41, #42

**Context.** M1B completed the offline language and split `chdf/source` to reclaim core bundle headroom (decision 0076). M1C builds the wire and result layers: `W1` (#41: probe, `connect()`, `direct` and `mock` transports, dynamic `tableRef(db, table)`, `DynamicAccessors`, `connection.view`, `connection.inline`, `connection.query`, parameter encoding on the wire) and `W2` (#42: `RowBinaryWithNamesAndTypes` lossless decoder, `Table`, `Column`, `DecimalValue`, `InstantValue`, `DateValue`, `toFloat64Array`, `detach()`).

**Decision.**

1. **Canonical source grammar (`spec/source.ebnf`).** Because `view`, `inline` and `rawQuery` are now built plan source nodes accepted by `loadPlan`, `spec/source.ebnf` extends `plan` with three source leaves beside `scan(db, table)`:
   - `view(db, name, arg: value, ...)`
   - `inline(param, col: 'Type', ...)`
   - `rawQuery('SELECT ...', ...)`
   `safe` mode in `loadPlan` refuses `rawQuery` alongside `raw` (L11).
2. **Stage 5 transport projection (`sql()`).** The default `codec` reported by `sql()` moves from `"json_compact"` to `"row_binary"` (completing decision 0029's removal of JSON as a result codec; `"json_compact"` remains accepted as a deprecated option for compatibility). Opaque output columns are wrapped in `toString(...)` in `wireSql` while `sql` remains untouched (§9.3).
3. **`inline` lowering.** `connection.inline(rows, columns)` validates every cell via `canonical()` (S23), encodes the rows as a single bound `Array(Tuple(...))` parameter (`{inline_N:Array(Tuple(...))}`), and lowers to `SELECT _r.1 AS col1, ... FROM (SELECT arrayJoin({inline_N:Array(Tuple(...))}) AS _r)`. No user value is ever spliced into SQL (L8).
4. **RowBinary storage layout.** `src/rowbinary.ts` decodes all 41 ClickHouse types into bit-packed LSB-first `validity` bitmaps (matching `spec/contracts.ts` and Arrow IPC), typed arrays, little-endian 64-bit limbs for 128/256-bit integers/decimals, flat UTF-8 `offsets` + `bytes` with batched `stringsFromOffsets` decoding (experiments/E2), and exact `DecimalValue`/`InstantValue`/`DateValue` objects (L5). Every varint and byte copy is bounds-checked and throws `E-STREAM-TRUNCATED` on truncation.
5. **Zero-dependency core & browser safety.** All wire encoding, base64/latin1 decoding, and calendar arithmetic use pure integer math and standard Web APIs (`TextDecoder`, `TextEncoder`, `FormData`, `atob`/`btoa`, `fetch`) with zero Node-only imports and zero runtime dependencies; all decoders are lazily instantiated so importing `chdf` satisfies L10 with globals removed.

**Evidence.**

- Live ClickHouse 26.11.6.4 empirical verification of `system.settings` (`readonly` column), `RowBinaryWithNamesAndTypes` wire layout across all 41 types (including UUID two-half byte-reversal, LE IPv4, RFC 5952 IPv6, Int128/UInt256, Decimal32–256, Date/Date32, DateTime/DateTime64, Enum8/16, Nullable, LowCardinality, Array, Map, Tuple), `JSONEachPacketBase64` framing packets, and `arrayJoin(Array(Tuple(...)))` inline lowering.
- `L5 [fixture]`, `L8/wire [property]` (fuzz corpus wire round-trip), and W1/W2 tests pinned in `tools/laws-checked.txt` and verified by `npm run gates`.

**Consequences.**

- `connect()`, `Connection`, `Table`, `Column`, `DecimalValue`, `InstantValue`, `DateValue`, `DynamicAccessors`, and `tableRef(db, table)` are built and verified end-to-end against both mock transports and live ClickHouse 26.11.
- `chdf/arrow` (W3, #43) and the remaining terminals / runtime law checks / dogfood native transport (W4 #44, D1 #45) plug directly into `src/codec.ts` and `FrameExecutor` in the next PR.
