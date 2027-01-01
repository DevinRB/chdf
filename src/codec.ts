// Thin codec registry (spec §9.3; decision 0097). Core `chdf` imports `src/arrow.ts`
// to register ArrowStream automatically; `chdf/sealed` stays Arrow-free by default and
// uses RowBinaryWithNamesAndTypes unless the app opts into `chdf/arrow`.

import type { LocalFrame, LocalFrameOptions, ResultColumn, ResultMeta, Schema, Table } from "../spec/contracts.ts";

export interface ArrowBatchDecoder {
  push(chunk: Uint8Array): readonly Table[];
  finish(): void;
}

export interface ArrowRowCounter {
  push(chunk: Uint8Array): number;
}

export interface ArrowCodec {
  readonly decode: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly decodeFile?: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly encode: (table: Table) => Uint8Array;
  readonly encodeFile?: (table: Table) => Uint8Array;
  readonly checkFraming: (bytes: Uint8Array) => string | null;
  readonly supportsCompression?: (kind: "lz4" | "zstd") => boolean;
  readonly createBatchDecoder?: (meta: ResultMeta, expected?: readonly ResultColumn[]) => ArrowBatchDecoder;
  readonly createRowCounter?: () => ArrowRowCounter;
}

let arrowCodec: ArrowCodec | undefined;

export function registerArrowCodec(codec: ArrowCodec): void {
  arrowCodec = codec;
}

export function getArrowCodec(): ArrowCodec | undefined {
  return arrowCodec;
}

export type ToLocalFactory = <S extends Schema>(table: Table<S>, options?: LocalFrameOptions) => LocalFrame<S>;

let toLocalFactory: ToLocalFactory | undefined;

export function registerToLocal(factory: ToLocalFactory): void {
  toLocalFactory = factory;
}

export function getToLocal(): ToLocalFactory | undefined {
  return toLocalFactory;
}
