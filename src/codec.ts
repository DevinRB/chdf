// Thin codec registry (spec §9.3). Core ships RowBinaryWithNamesAndTypes;
// `chdf/arrow` registers ArrowStream decode/encode when imported, so core
// carries zero Arrow bytes until Arrow is requested.

import type { ResultColumn, ResultMeta, Table } from "../spec/contracts.ts";

export interface ArrowCodec {
  readonly decode: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly encode: (table: Table) => Uint8Array;
  readonly checkFraming: (bytes: Uint8Array) => string | null;
  readonly supportsCompression?: (kind: "lz4" | "zstd") => boolean;
}

let arrowCodec: ArrowCodec | undefined;

export function registerArrowCodec(codec: ArrowCodec): void {
  arrowCodec = codec;
}

export function getArrowCodec(): ArrowCodec | undefined {
  return arrowCodec;
}
