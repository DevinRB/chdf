// @chdf/chdf/guide/packs: optional domain pack documentation catalog (decision 0139).
//
// Importing this subpath automatically registers pack docs (`qf.*`, `macro.*`, `futures.*`,
// `otel.*`, `analytics.*`, `genai.*`, `ops.*`) into `@chdf/chdf/guide` (`guide()`, `functionDocs()`,
// `lookupDoc()`, `searchDocs()`, `help()`) so core `@chdf/chdf/guide` stays well under its bundle
// budget while CLI (`chdf guide`), IDE hovers (`@chdf/chdf/ts-plugin`), and the Playground have full pack docs.

import rawPackDocs from "../spec/data/pack-docs.json" with { type: "json" };
import { setPackDocs, type PackDocEntry } from "./guide-registry.ts";

export type { PackDocEntry };

/** Frozen map of plain-English documentation entries for all optional domain packs. */
export const packDocs: Readonly<Record<string, PackDocEntry>> = Object.freeze(
  rawPackDocs.packs as Readonly<Record<string, PackDocEntry>>,
);

/** Register optional domain pack documentation into `@chdf/chdf/guide`. Called automatically on import. */
export function registerPackDocs(extra?: Readonly<Record<string, PackDocEntry>>): void {
  setPackDocs(extra ? Object.freeze({ ...packDocs, ...extra }) : packDocs);
}

registerPackDocs();
