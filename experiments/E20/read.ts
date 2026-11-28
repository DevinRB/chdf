// E20: the results of run.ts on each engine, as the table of the README.
//
//   node experiments/E20/read.ts
//
// One row for each form: how many rows it was right in on each engine, how many failed as they were due to, how many are
// past what 256 bits hold, and how many were wrong, with an example of each kind of wrong. Then the timings of timing.ts.
// Reads results/<engine>.json and results/timing-<engine>.json, and nothing else.

import { readFileSync } from "node:fs";

interface Example { readonly types: string; readonly a: string; readonly b: string; readonly due: string; readonly got: string; readonly where: string }
interface Cell { readonly section: string; readonly op: string; readonly form: string; readonly proposed: boolean; readonly statements: number; readonly rows: Record<string, number>; readonly examples: readonly Example[]; readonly refused: number }
interface Run { readonly engine: string; readonly date: string; readonly profiles: readonly string[]; readonly cells: readonly Cell[] }

const FILES = ["embedded", "26.8.49.6", "26.11.4.11"];
const runs = FILES.map((name) => JSON.parse(readFileSync(new URL(`results/${name}.json`, import.meta.url), "utf8")) as Run);
const count = (cell: Cell, test: (what: string) => boolean): number => Object.entries(cell.rows).reduce((n, [what, rows]) => n + (test(what) ? rows : 0), 0);
const number = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, " ");
const short = (text: string): string => (text.length > 44 ? `${text.slice(0, 41)}...` : text);
// The kind of a wrong row, as run.ts names it.
const kindOf = (e: Example): string =>
  e.due === "a failed query" ? "a value where the query is due to fail"
  : e.got.startsWith("error") ? e.got
  : e.due === "NULL" ? "a value where NULL is due"
  : e.got === "NULL" || e.got === "no row" ? "NULL where a value is due"
  : "another value";

const wrongIn = (cell: Cell): number => count(cell, (what) => what.startsWith("WRONG"));
const sum = (cells: readonly Cell[], of: (cell: Cell) => number): number => cells.reduce((n, cell) => n + of(cell), 0);
console.log(`| Engine | Profiles | Statements | Rows compared | Of them by a proposed form | Wrong by a proposed form |\n| :-- | :-- | --: | --: | --: | --: |`);
for (const run of runs) {
  const proposed = run.cells.filter((cell) => cell.proposed);
  console.log(`| ${run.engine} | ${run.profiles.length}: ${run.profiles.map((profile) => (profile === "defaults" ? profile : `\`${profile}\``)).join(", ")} | ${number(sum(run.cells, (c) => c.statements))} | ${number(sum(run.cells, (c) => count(c, () => true)))} | ${number(sum(proposed, (c) => count(c, () => true)))} | ${number(sum(proposed, wrongIn))} |`);
}
console.log(`\nIn all: ${number(sum(runs.flatMap((run) => run.cells), (c) => c.statements))} statements, ${number(sum(runs.flatMap((run) => run.cells), (c) => count(c, () => true)))} rows compared, ${number(sum(runs.flatMap((run) => run.cells.filter((c) => c.proposed)), (c) => count(c, () => true)))} of them by a proposed form, ${number(sum(runs.flatMap((run) => run.cells.filter((c) => c.proposed)), wrongIn))} of those wrong.`);
console.log("");
console.log(`| Operator | Form | ${runs.map((run) => run.engine).join(" | ")} | What was not right |\n| :-- | :-- | ${runs.map(() => "--:").join(" | ")} | :-- |`);
for (const first of runs[0]!.cells) {
  const each = runs.map((run) => run.cells.find((c) => c.section === first.section && c.op === first.op && c.form === first.form));
  const told = each.map((cell) => {
    if (!cell) return "not asked";
    const wrong = count(cell, (what) => what.startsWith("WRONG"));
    const total = count(cell, () => true);
    const [right, fails, guard, past] = [count(cell, (what) => what === "right"), count(cell, (what) => what.startsWith("fails as due")), count(cell, (what) => what.startsWith("fails where its guard digit")), count(cell, (what) => what.startsWith("past 256 bits"))];
    return wrong ? `**${number(wrong)} wrong of ${number(total)}**` : `${number(right)} right${fails ? `, ${number(fails)} fail as due` : ""}${guard ? `, ${number(guard)} fail at the guard digit` : ""}${past ? `, ${number(past)} past 256 bits` : ""}`;
  });
  // What was wrong, by kind, with an example of the kind where a run kept one (each keeps the first forty of a form):
  // one under the defaults where any engine has one. A statement of many rows that failed is counted as its rows are, and
  // it is not a kind of its own here: the rows asked one by one beside it say what the failure was.
  const kinds = new Map<string, string>();
  for (const pass of ["defaults", ""]) {
    each.forEach((cell, i) => {
      for (const what of Object.keys(cell?.rows ?? {})) {
        if (!what.startsWith("WRONG") || what.includes("asked together")) continue;
        const kind = what.replace(/^WRONG( TYPE)?(: )?/, "").replace(/^.* where the query is due to fail$/, "a value where the query is due to fail") || "not what is due";
        if (kinds.get(kind)?.includes(" gave ")) continue;
        const example = cell!.examples.find((e) => (kind === "not what is due" || kindOf(e) === kind) && e.where.startsWith(pass));
        const of = example && (example.b ? `${short(example.a)} and ${short(example.b)}` : example.a);
        kinds.set(kind, example ? `${kind}: ${example.types}, ${of} gave ${short(example.got)} where ${short(example.due)} is due (${runs[i]!.engine.replace("ClickHouse ", "")}, ${example.where})` : kind);
      }
    });
  }
  console.log(`| ${first.section} ${first.op} | ${first.proposed ? "**proposed** " : ""}${first.proposed && first.op.includes("truncated") ? "the same with no guard digit" : first.form.replace(/^proposed: /, "")} | ${told.join(" | ")} | ${[...kinds.values()].sort((a, b) => Number(b.includes(" gave ")) - Number(a.includes(" gave "))).join("; ")} |`);
}

// The timings: seconds for each form over the rows of the table, on each engine, and how many times the form before it
// that is the server's own.
interface Timing { readonly engine: string; readonly rows: number; readonly forms: readonly { readonly group: string; readonly form: string; readonly seconds: number | null }[] }
const timings = FILES.map((name) => JSON.parse(readFileSync(new URL(`results/timing-${name}.json`, import.meta.url), "utf8")) as Timing);
console.log("");
console.log(`Seconds over ${number(timings[0]!.rows)} rows, the best of three.\n`);
console.log(`| | Form | ${timings.map((t) => t.engine).join(" | ")} |\n| :-- | :-- | ${timings.map(() => "--:").join(" | ")} |`);
timings[0]!.forms.forEach((form, at) => console.log(`| ${form.group} | ${form.form} | ${timings.map((t) => t.forms[at]!.seconds?.toFixed(2) ?? "failed").join(" | ")} |`));
