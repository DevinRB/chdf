// reductions.json is data established by a run (spec §5.3, decision 0041): the cells as derived on this engine, under this
// run's profile, are the cells the file holds, and pass 1 compiles a reduction exactly where its cell is `ok`. The conformance
// matrix runs this file on every server and profile (tools/conformance.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, denseRank, rank, rowNumber, t, tableRef } from "../src/index.ts";
import { derive, DATABASE } from "../tools/reductions.ts";
import type { ReductionsFile } from "../tools/data.ts";

const file = JSON.parse(readFileSync(new URL("../spec/data/reductions.json", import.meta.url), "utf8")) as ReductionsFile;
const id = (cell: { kernel: string; combinators: readonly string[]; scope: string }): string => `${cell.kernel} [${cell.combinators.join(", ")}] ${cell.scope}`;

test("§5.3 [property]: every cell of reductions.json is what running the SQL chdf writes for it gives on this engine, held to the reference interpreter", () => {
  const derived = derive();
  assert.deepEqual(derived.problems, [], `on ${derived.server}`);
  assert.deepEqual(derived.cells.map((cell) => [id(cell), cell.result]), file.cells.map((cell) => [id(cell), cell.result]), `on ${derived.server}: the cells derived here are not the cells reductions.json holds`);
  assert.deepEqual(derived.unknown.map((cell) => [id(cell), cell.waits]), file.unknown.map((cell) => [id(cell), cell.waits]));
  // The cells of scope none, of over since #253, of cum since #254, and of roll.rows since #255, of 18 kernels since #256.
  assert.equal(file.cells.length, 288);
  assert.ok(file.servers.length >= 3, `established on ${file.servers.join(", ")}`);
});

test("§5.3 [fixture]: pass 1 compiles a reduction of scope none exactly where its cell is ok, and refuses it by name where the cell is not established", () => {
  // An event time and a tie-break, so that first, last and ewm have a total order (S1), which the builder writes into the plan.
  const table = tableRef(DATABASE, "reductions", { x: t.Nullable(t.Float64), y: t.Float64, k: t.UInt8, ts: t.DateTime64(3, "UTC"), seq: t.UInt64 }).withRoles({ eventTime: "ts", tieBreakSeq: "seq" });
  const kernel = (name: string, r: any): any => {
    switch (name) {
      case "cov": case "corr": case "wavg": return r.x[name](r.y);
      case "quantile": return r.x.quantile(0.5);
      case "ewm": return r.x.ewm({ halflife: { rows: 2 } });
      case "rowNumber": case "rank": case "denseRank": return ({ rowNumber, rank, denseRank } as any)[name]();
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
    if (result === "ok") assert.equal(refused, undefined, `${cell} is ok in reductions.json, and pass 1 refuses it: ${refused?.message}`);
    else if (result === "unknown") assert.equal(refused?.code, "E-CAPABILITY", `${cell} is not established, and pass 1 ${refused ? `refuses it with ${refused.code}` : "compiles it"}`);
    else assert.equal(refused?.code, (result as { error: string }).error, cell);
  }
  assert.equal(asked, 72);
});
