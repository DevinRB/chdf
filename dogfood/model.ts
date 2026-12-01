// The data model the questions are written against: the catalog snapshot that
// `node tools/pull.ts` pulled from the engine (`catalog.json`), loaded with no
// connection (spec §4.1), and typed by what the pull wrote beside it
// (`catalog.d.ts`, spec §4.6). `tables.ts` is what created the tables.

import { catalog, type CatalogSnapshot } from "../src/index.ts";
import { createModel } from "../src/model.ts";
import type { Chdf, ChdfSemantics } from "./catalog.d.ts";
import snapshot from "./catalog.json" with { type: "json" };

export const model = catalog<Chdf>(snapshot as unknown as CatalogSnapshot);
export const db = model.db;

/** Declarative semantic model loaded from the same catalog snapshot (spec §4.3, decision 0082). */
export const semantic = createModel<Chdf, ChdfSemantics>(model, {
  chdf: {
    issues: { unique: ["number"] },
  },
});
export const sdb = semantic.db;
