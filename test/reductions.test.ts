// Verify reductions.json against live engine execution (spec §5.3, decision 0041):
// every cell matches the current engine and profile, and pass 1 compiles reductions
// exactly where their cell is `ok`. The conformance matrix runs this file across all servers/profiles.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, cumeDist, denseRank, nthValue, ntile, percentRank, rank, rowNumber, t, tableRef, windowFunnel } from "../src/index.ts";
import { derive, DATABASE } from "../tools/reductions.ts";
import type { ReductionsFile } from "../tools/data.ts";

const file = JSON.parse(readFileSync(new URL("../spec/data/reductions.json", import.meta.url), "utf8")) as ReductionsFile;
const id = (cell: { kernel: string; combinators: readonly string[]; scope: string }): string => `${cell.kernel} [${cell.combinators.join(", ")}] ${cell.scope}`;

test("§5.3 [property]: every cell in reductions.json matches engine SQL execution against the reference interpreter", () => {
  const derived = derive();
  assert.deepEqual(derived.problems, [], `on ${derived.server}`);
  assert.deepEqual(derived.cells.map((cell) => [id(cell), cell.result]), file.cells.map((cell) => [id(cell), cell.result]), `on ${derived.server}: derived cells differ from reductions.json`);
  assert.deepEqual(derived.unknown.map((cell) => [id(cell), cell.waits]), file.unknown.map((cell) => [id(cell), cell.waits]));
  // All 5 scopes (none, over, cum, roll.rows, roll.time) across all 32 kernels (616 established, 24 rolling array-returning cells unknown; #531, #580).
  assert.equal(file.cells.length, 616);
  assert.ok(file.servers.length >= 3, `established on ${file.servers.join(", ")}`);
});

test("§5.3 [fixture]: pass 1 compiles unscoped reductions where reductions.json is ok and rejects unestablished cells with E-CAPABILITY", () => {
  // An event time and a tie-break, so that first, last and ewm have a total order (S1), which the builder writes into the plan.
  const table = tableRef(DATABASE, "reductions", { g: t.String, x: t.Nullable(t.Float64), y: t.Float64, k: t.UInt8, ts: t.DateTime64(3, "UTC"), seq: t.UInt64 }).withRoles({ eventTime: "ts", tieBreakSeq: "seq" });
  const kernel = (name: string, r: any): any => {
    switch (name) {
      case "cov": case "corr": case "wavg": case "argMax": case "argMin": return r.x[name](r.y);
      case "quantile": return r.x.quantile(0.5);
      case "quantiles": return r.x.quantiles([0.25, 0.75]);
      case "topK": return r.g.topK(2);
      case "windowFunnel": return windowFunnel("1h", r.ts, r.k.eq(1), r.y.gt(0));
      case "stringAgg": return r.g.stringAgg(",");
      case "ewm": return r.x.ewm({ halflife: { rows: 2 } });
      case "ntile": return ntile(3);
      case "nthValue": return nthValue(r.x, 2);
      case "rowNumber": case "rank": case "denseRank": case "percentRank": case "cumeDist":
        return ({ rowNumber, rank, denseRank, percentRank, cumeDist } as any)[name]();
      default: return r.x[name]();
    }
  };
  const results = new Map<string, unknown>([...file.cells.map((cell) => [id(cell), cell.result] as const), ...file.unknown.map((cell) => [id(cell), "unknown"] as const)]);
  let asked = 0;
  for (const [cell, result] of results) {
    const [name, combinators = "", scope] = /^(\w+) \[(.*)\] (\S+)$/.exec(cell)!.slice(1);
    if (scope !== "none") continue;
    asked++;
    let refused: ChdfError | undefined;
    try {
      // A combination that means nothing is refused where it is built, as first under distinct is (E-COMBO).
      table
        .agg((r: any) => {
          let m = kernel(name!, r);
          if (combinators.includes("where")) m = m.where(r.k.eq(1));
          if (combinators.includes("distinct")) m = m.distinct();
          return { m };
        })
        .sql();
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      refused = error;
    }
    if (result === "ok") assert.equal(refused, undefined, `${cell} is ok in reductions.json, but pass 1 rejected it: ${refused?.message}`);
    else if (result === "unknown") assert.equal(refused?.code, "E-CAPABILITY", `${cell} is unestablished, but pass 1 ${refused ? `rejected it with ${refused.code}` : "compiled it"}`);
    else assert.equal(refused?.code, (result as { error: string }).error, cell);
  }
  assert.equal(asked, 128);
});
