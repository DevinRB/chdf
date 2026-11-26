// E1: the tables of README.md, from results/*.json.
// Run: node experiments/E1/report.mjs
import { DESIGNS, PRESERVING, TABLES, VERBS, WIDTHS } from "./bench.mjs";
import { readResult } from "./common.mjs";

const bench = readResult("bench.json");
const ab = readResult("ab.json");
const alloc = readResult("alloc.json");
const variants = readResult("variants.json");
const complete = readResult("complete.json");
const editor = readResult("editor.json");

/** Three significant figures, thousands separated. */
const n3 = (value) => (value === undefined || Number.isNaN(value) ? "–" : Number(value.toPrecision(3)).toLocaleString("en-US"));
const micro = (ns) => n3(ns / 1000);
const milli = (ns) => n3(ns / 1e6);
const kB = (bytes) => n3(bytes / 1000);
const row = (cells) => `| ${cells.join(" | ")} |`;
const table = (head, rows, align = head.map((_, i) => (i ? "--:" : ":--"))) => [row(head), row(align), ...rows.map(row)].join("\n");
const title = (text) => console.log(`\n### ${text}\n`);

const runtimes = Object.keys(bench.runtimes ?? {});
const get = (runtime, id, from = bench) => from.runtimes?.[runtime]?.results?.[id]?.median;

console.log(`Machine: ${JSON.stringify(bench.machine)}`);
for (const [name, run] of Object.entries(bench.runtimes ?? {})) console.log(`${name}: ${run.version}; load average after the run ${JSON.stringify(run.load)}`);

title("The library's verbs, whole: µs per call (median of rounds)");
console.log(
  table(
    ["", ...runtimes.flatMap((r) => WIDTHS.map((w) => `${r} ${w}`))],
    [["tableRef", "tableRef"], ...VERBS.map((v) => [`verb/${v}`, `${v}${PRESERVING.includes(v) ? "" : " *"}`]), ["chain", "chain of ten verbs, two *"], ["sql", "sql() on that chain, for scale"]].map(([id, label]) => [
      label,
      ...runtimes.flatMap((r) => WIDTHS.map((w) => micro(get(r, `${id}/${w}`)))),
    ]),
  ),
);
console.log("\n\\* changes the schema.");

title(`What this experiment changed in src/frame.ts: Node, ${ab.base} and now, in the same rounds (ab.mjs)`);
const abCell = (id, which, field) => ab.results?.[`${id}/${which}`]?.[field];
console.log(
  table(
    ["", ...WIDTHS.flatMap((w) => [`µs before ${w}`, `µs after ${w}`]), ...WIDTHS.flatMap((w) => [`kB before ${w}`, `kB after ${w}`])],
    ["tableRef", "filter", "select3", "assign", "rename", "drop", "chain"].map((v) => [
      v,
      ...WIDTHS.flatMap((w) => [micro(abCell(`${v}/${w}`, "before", "ns")?.median), micro(abCell(`${v}/${w}`, "after", "ns")?.median)]),
      ...WIDTHS.flatMap((w) => [kB(abCell(`${v}/${w}`, "before", "bytes")), kB(abCell(`${v}/${w}`, "after", "bytes"))]),
    ]),
  ),
);
console.log("\nObjects allocated per call, before and after:\n");
console.log(
  table(
    ["", ...WIDTHS.flatMap((w) => [`before ${w}`, `after ${w}`])],
    ["tableRef", "filter", "select3", "assign", "rename", "drop", "chain"].map((v) => [v, ...WIDTHS.flatMap((w) => [n3(abCell(`${v}/${w}`, "before", "objects")), n3(abCell(`${v}/${w}`, "after", "objects"))])]),
  ),
);
console.log(`\nLoad average during the run: ${JSON.stringify(ab.load)}. Spread of a round, after/before of the same task: ${["assign", "rename", "drop"].map((v) => `${v} 400 ${(abCell(`${v}/400`, "after", "ns").min / abCell(`${v}/400`, "after", "ns").median).toFixed(2)}–${(abCell(`${v}/400`, "after", "ns").max / abCell(`${v}/400`, "after", "ns").median).toFixed(2)}`).join(", ")}.`);

title("The loop in namespace(), three ways: Node, one column added to w (variants.mjs)");
console.log(
  table(
    ["", ...WIDTHS.flatMap((w) => [`µs ${w}`, `kB ${w}`])],
    ["forOf/frozen", "indexed/frozen", "clone/frozen"].map((id) => [id.replace("/frozen", ""), ...WIDTHS.flatMap((w) => [micro(variants.widths?.[w]?.[id]?.plus1.ns.median), kB(variants.widths?.[w]?.[id]?.plus1.bytes)])]),
  ),
);

title("The namespace alone, by design: µs (median of rounds)");
for (const [id, label] of [["fresh", "built from a schema"], ["plus1", "after a verb that added one column"], ["plus1+read3", "after such a verb, then three columns read"], ["fresh+readAll", "built from a schema, then every column read"]]) {
  console.log(`\n${label}\n`);
  console.log(table(["Design", ...runtimes.flatMap((r) => WIDTHS.map((w) => `${r} ${w}`))], DESIGNS.map((d) => [d, ...runtimes.flatMap((r) => WIDTHS.map((w) => micro(get(r, `ns/${d}/${id}/${w}`))))])));
}
console.log("\none column read, namespace warm: ns\n");
console.log(table(["Design", ...runtimes.flatMap((r) => WIDTHS.map((w) => `${r} ${w}`))], DESIGNS.map((d) => [d, ...runtimes.flatMap((r) => WIDTHS.map((w) => n3(get(r, `read/${d}/${w}`))))])));

title("Allocation in Node, per call of the library");
console.log(
  table(
    ["", ...WIDTHS.flatMap((w) => [`B heap ${w}`, `B sampled ${w}`, `objects ${w}`, `B retained ${w}`])],
    ["tableRef", ...VERBS, "chain"].map((v) => [
      v,
      ...WIDTHS.flatMap((w) => {
        const at = alloc.widths?.[w]?.verbs?.[v];
        return at ? [n3(at.bytes.median), n3(at.sampled.bytes), n3(at.sampled.objects), n3(at.retained.median)] : ["–", "–", "–", "–"];
      }),
    ]),
  ),
);
title("Allocation in Node, the namespace alone, by design");
console.log(
  table(
    ["Design", ...WIDTHS.flatMap((w) => [`fresh B ${w}`, `fresh objects ${w}`, `fresh retained ${w}`, `+1 B ${w}`, `+1 objects ${w}`, `+1 retained ${w}`, `all read, retained ${w}`])],
    DESIGNS.map((d) => [
      d,
      ...WIDTHS.flatMap((w) => {
        const at = alloc.widths?.[w]?.designs?.[d];
        return at ? [n3(at.fresh.bytes.median), n3(at.fresh.sampled.objects), n3(at.fresh.retained.median), n3(at.plus1.bytes.median), n3(at.plus1.sampled.objects), n3(at.plus1.retained.median), n3(at.freshReadAll.retained.median)] : [];
      }),
    ]),
  ),
);
console.log("\nCalibration of the two methods:\n");
console.log(table(["Allocation", "B, heap difference", "B, sampled", "objects, sampled"], Object.entries(alloc.calibration ?? {}).map(([name, c]) => [name, n3(c.heap?.median), n3(c.sampled?.bytes), n3(c.sampled?.objects)])));

title("What is shared, by identity (the same in every runtime)");
const checks = bench.runtimes?.node?.checks ?? {};
console.log(
  table(
    ["Verb", ...WIDTHS.flatMap((w) => [`same c ${w}`, `shared ${w}`, `new ${w}`, `col records reused ${w}`])],
    [...VERBS, "chain"].map((v) => [
      v,
      ...WIDTHS.flatMap((w) => {
        const at = v === "chain" ? checks[w]?.chain : checks[w]?.verbs?.[v];
        return at ? [at.sameNamespace ? "yes" : "no", at.sharedExpressions, at.newExpressions, `${at.colRecordsReused} of ${at.columns}`] : [];
      }),
    ]),
  ),
);
console.log(`\nAgreement between runtimes: ${runtimes.map((r) => `${r} ${JSON.stringify(bench.runtimes[r].checks) === JSON.stringify(checks) ? "same" : "DIFFERENT"}`).join(", ")}. The copy of namespace() in designs.mjs builds what the library builds: ${runtimes.map((r) => WIDTHS.every((w) => bench.runtimes[r].checks[w].shareIsTheLibrarys)).join(", ")}.`);

title("db: one database of n tables");
console.log(
  table(
    ["", ...runtimes.flatMap((r) => TABLES.map((n) => `${r} ms ${n}`)), ...TABLES.map((n) => `Node MB retained ${n}`)],
    [["eager20", "every table a frame, 20 columns"], ["eager100", "every table a frame, 100 columns"], ["handles", "name-only handles"], ["proxy", "Proxy, nothing built"]].map(([id, label]) => [
      label,
      ...runtimes.flatMap((r) => TABLES.map((n) => milli(get(r, `db/${id}/${n}`)))),
      ...TABLES.map((n) => n3((alloc.db?.[n]?.[id]?.retained.median ?? NaN) / 1e6)),
    ]),
  ),
);

title("Spread: fastest and slowest round as a fraction of the median");
const spreadOf = (r, id) => {
  const v = bench.runtimes[r].results[id];
  return v ? `${(v.min / v.median).toFixed(2)}–${(v.max / v.median).toFixed(2)}` : "–";
};
console.log(
  table(
    ["", ...runtimes.flatMap((r) => WIDTHS.map((w) => `${r} ${w}`))],
    ["verb/filter", "verb/assign", "verb/drop", "chain", "ns/share/plus1", "ns/getters/plus1", "ns/proxy/plus1+read3"].map((id) => [id, ...runtimes.flatMap((r) => WIDTHS.map((w) => spreadOf(r, `${id}/${w}`)))]),
  ),
);
const worst = runtimes.map((r) => {
  const all = Object.values(bench.runtimes[r].results).map((v) => v.max / v.median);
  return `${r} ${Math.max(...all).toFixed(2)}`;
});
console.log(`\nSlowest single round of any task, as a multiple of its median: ${worst.join(", ")}.`);

title("Completion");
for (const [name, run] of Object.entries(complete.runtimes ?? {})) {
  console.log(`\n**${name}**: ${run.version}, ${run.how}${run.protocol ? `. Calls: ${run.protocol.dot}` : ""}\n`);
  console.log(
    table(
      ["Typed", "Names there", "Offered", "Missing", "ms, median (range)", "What ran"],
      run.rows.map((r) => [
        `\`${r.text}\``,
        r.names ?? "",
        r.offered,
        r.names === undefined ? "" : r.missing ? `${r.missing}: ${r.missingSample.slice(0, 3).join(", ")}${r.missing > 3 ? ", …" : ""}` : "none",
        `${r.ms.median} (${r.ms.min}–${r.ms.max})`,
        (r.effects === "none" ? "nothing" : JSON.stringify({ ...r.effects.probes, ...(Object.keys(r.effects.env).length ? { env: r.effects.env } : {}), ...(r.effects.broken.length ? { broken: r.effects.broken } : {}) }).replaceAll('"', "")) + (r.refused ? `; refused: ${r.refused.split("\n")[0]}` : "") + (r.unwrapped ? "; Proxy unwrapped to its target" : "") + (r.accessors ? `; ${r.accessors} accessors listed, none called` : ""),
      ]),
      [":--", "--:", "--:", ":--", "--:", ":--"],
    ),
  );
  console.log(`\nPrinted: ${run.printed.map((p) => `\`${p.expression}\` ${p.ms} ms, ${p.effects === "none" ? "nothing ran" : JSON.stringify(p.effects).replaceAll('"', "")}`).join("; ")}.`);
  console.log(`Control (one column of each lazy namespace read on purpose): ${JSON.stringify(run.control.probes).replaceAll('"', "")}.`);
  if (run.typed) console.log(`Typed at a terminal: ${run.typed.keys} left the line as \`${run.typed.line}\`; ${JSON.stringify(run.typed.effects).replaceAll('"', "")}.`);
  const frame = run.rows.find((r) => r.text === "f400.");
  if (frame) console.log(`\`f400.\` offered: ${frame.offeredNames.join(", ")}.`);
}

title("Editor: completions after `f.c.`");
console.log(`floor: ${editor.floor}; current: ${editor.current}\n`);
console.log(
  table(
    ["Columns", "floor offered", "floor cold ms", "floor per keystroke ms (range)", "current offered", "current cold ms", "current per keystroke ms (range)"],
    WIDTHS.map((w) => {
      const at = editor.widths?.[w] ?? {};
      const cells = (c) => (c?.warmMs ? [c.offered, c.coldMs, `${c.warmMs.median} (${c.warmMs.min}–${c.warmMs.max})`] : [c?.notMeasured ?? "–", "–", "–"]);
      return [w, ...cells(at.floor), ...cells(at.current)];
    }),
  ),
);
