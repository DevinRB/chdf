// E20: the results of run.ts on each engine, as the table of the README.
//
//   node experiments/E20/read.ts
//
// One row for each form: how many rows it was right in on each engine, how many failed as they were due to, how many are
// past what 256 bits hold, and how many were wrong, with the first few of those. Reads results/<engine>.json and nothing else.

import { readFileSync } from "node:fs";

interface Example { readonly types: string; readonly a: string; readonly b: string; readonly due: string; readonly got: string; readonly where: string }
interface Cell { readonly section: string; readonly op: string; readonly form: string; readonly proposed: boolean; readonly statements: number; readonly rows: Record<string, number>; readonly examples: readonly Example[]; readonly refused: number }
interface Run { readonly engine: string; readonly date: string; readonly profiles: readonly string[]; readonly cells: readonly Cell[] }

const FILES = ["embedded", "26.8.49.6", "26.11.4.11"];
const runs = FILES.map((name) => JSON.parse(readFileSync(new URL(`results/${name}.json`, import.meta.url), "utf8")) as Run);
const count = (cell: Cell, test: (what: string) => boolean): number => Object.entries(cell.rows).reduce((n, [what, rows]) => n + (test(what) ? rows : 0), 0);
const number = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, " ");

console.log(`| Engine | Profiles | Statements | Rows compared |\n| :-- | :-- | --: | --: |`);
for (const run of runs) console.log(`| ${run.engine} | ${run.profiles.length}: ${run.profiles.join("; ")} | ${number(run.cells.reduce((n, c) => n + c.statements, 0))} | ${number(run.cells.reduce((n, c) => n + count(c, () => true), 0))} |`);
console.log("");
console.log(`| Operator | Form | ${runs.map((run) => run.engine).join(" | ")} | What was not right |\n| :-- | :-- | ${runs.map(() => "--:").join(" | ")} | :-- |`);
for (const first of runs[0]!.cells) {
  const each = runs.map((run) => run.cells.find((c) => c.section === first.section && c.op === first.op && c.form === first.form));
  const told = each.map((cell) => {
    if (!cell) return "not asked";
    const wrong = count(cell, (what) => what.startsWith("WRONG"));
    const total = count(cell, () => true);
    const [right, fails, past] = [count(cell, (what) => what === "right"), count(cell, (what) => what.startsWith("fails")), count(cell, (what) => what.startsWith("past 256 bits"))];
    return wrong ? `**${number(wrong)} wrong of ${number(total)}**` : `${number(right)} right${fails ? `, ${number(fails)} fail as due` : ""}${past ? `, ${number(past)} past 256 bits` : ""}`;
  });
  // What was wrong, by kind, with one example of each kind from the first engine that has it.
  const kinds = new Map<string, string>();
  each.forEach((cell, i) => {
    for (const [what, rows] of Object.entries(cell?.rows ?? {})) {
      if (!what.startsWith("WRONG")) continue;
      const kind = what.replace(/^WRONG( TYPE)?: /, "").replace(/-?\d[\d.]{12,}/g, "a value");
      const example = cell!.examples.find((e) => (what.includes("error") ? e.got.startsWith("error") : !e.got.startsWith("error")));
      if (!kinds.has(kind)) kinds.set(kind, example ? `${kind}, as ${example.types}: ${example.a.slice(0, 44)} and ${example.b.slice(0, 44)} gave ${example.got.slice(0, 44)} where ${example.due.slice(0, 44)} is due (${runs[i]!.engine})` : kind);
      void rows;
    }
  });
  console.log(`| ${first.section} ${first.op} | ${first.proposed ? "**proposed** " : ""}${first.form.replace(/^proposed: /, "")} | ${told.join(" | ")} | ${[...kinds.values()].slice(0, 3).join("; ")} |`);
}
