// E1: what run.mjs bundles. The library, its expression class and the benchmark
// in one script, so the same bytes run in Node, Chromium and Firefox.
import * as lib from "../../src/index.ts";
import { Ex } from "../../src/expr.ts";
import { runBench } from "./bench.mjs";
import { columns, makeDb, makeDesigns, newProbe } from "./designs.mjs";
import { subjects } from "./subjects.mjs";

globalThis.E1 = { lib, Ex, runBench: (options) => runBench(lib, Ex, options), columns, makeDb, makeDesigns, newProbe, subjects: () => subjects(lib, Ex) };
