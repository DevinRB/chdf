// The data model the questions are written against: the catalog snapshot that
// `node tools/pull.ts` pulled from the engine (`catalog.json`), loaded with no
// connection (spec §4.1), and typed by what the pull wrote beside it
// (`catalog.d.ts`, spec §4.6). `tables.ts` is what created the tables.

import { catalog, type CatalogSnapshot } from "../src/index.ts";
import type { Chdf } from "./catalog.d.ts";
import snapshot from "./catalog.json" with { type: "json" };

export const model = catalog<Chdf>(snapshot as unknown as CatalogSnapshot);
export const db = model.db;
