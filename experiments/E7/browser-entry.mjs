// E7: what run.mjs bundles. The library and the benchmark in one script, so the
// same bytes run in Node and in Chromium.
import * as lib from "../../src/index.ts";
import { runBench } from "./bench.mjs";

globalThis.E7 = (options) => runBench(lib, options);
