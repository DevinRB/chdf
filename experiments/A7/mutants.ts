// Experiment A7: does the L12 property find a bug in src/roles.ts?
//
// Each mutant is one rule of spec §8.1 made wrong in a copy of the source: a line found and replaced. The copy is run
// through the cases the property draws (test/roles.ts), and a mutant is killed by the first case the oracle refuses.
// A mutant that survives is a rule the property does not hold, or a change that is no bug.
//
//   node experiments/A7/mutants.ts [cases]            writes experiments/A7/results/mutants.json
//   node experiments/A7/mutants.ts [cases] --plain    the cases drawn one verb at a time, with nothing steered and no
//                                                     chain written on purpose: writes results/mutants-plain.json
//
// Nothing in the working tree is changed: the copies are made under the system's temporary directory.

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const plain = process.argv.includes("--plain");
const cases = Number(process.argv.slice(2).find((arg) => /^\d+$/.test(arg)) ?? 3000);

/** A rule made wrong: what it is, the text of src/roles.ts that says it right, and the text that says it wrong. */
const MUTANTS: readonly (readonly [what: string, find: string, replace: string])[] = [
  // When a role lives, and what a column is.
  ["what is about the event time stays when it goes", "    if (!without) continue;\n    drops.push(lost(key, verb, `It is about the ${without}", "    if (without) continue;\n    drops.push(lost(key, verb, `It is about the ${without}"],
  ["what tells rows apart stays when the entity keys go", "IDENTIFY.includes(key) && roles.entityKeys && !out.entityKeys ? \"entity keys\" : undefined", "undefined"],
  ["the tie-break stays when the entity keys go", "IDENTIFY.includes(key) && roles.entityKeys && !out.entityKeys", "key === \"uniqueOrder\" && roles.entityKeys && !out.entityKeys"],
  ["a rename leaves the columns a measure names beside its own", "key === \"measures\" ? moved(value as Measure, made.slice(1)) : value", "value"],
  ["the mark of an inferred measure does not follow a rename", "if (from.inferred.has(mark(key, column))) inferred.add(mark(key, made[0]!));", "if (from.inferred.has(mark(key, column))) inferred.add(mark(key, column));"],
  ["NaN made NULL is another value than the column", "const inner = value?.kind === \"unary\" && value.op === \"NAN_TO_NULL\" ? value.arg : value;", "const inner = value;"],
  // Projections.
  ["a column assigned itself loses its roles", "      if (column !== name) assigned.add(name);", "      assigned.add(name);"],
  ["a column assigned another column keeps its roles", "      if (column !== name) assigned.add(name);", "      if (column === undefined) assigned.add(name);"],
  ["select takes the first output that is the column, not the one of its name", "    } else if (column !== undefined && (!kept.has(column) || name === column)) kept.set(column, name);", "    } else if (column !== undefined && !kept.has(column)) kept.set(column, name);"],
  ["a new column that is a sum of additive measures has no role", "    const sum = value.kind === \"bin\" ? additive(value, before, leaves) : undefined;", "    const sum = value.kind === \"no\" ? additive(value, before, leaves) : undefined;"],
  ["a column that is a measure again is still reported as dropped", "    if (at >= 0) drops.splice(at, 1);", ""],
  ["two units add", "found.unit !== measure.unit || ", ""],
  ["two currencies add", " || found.currency !== measure.currency", ""],
  ["a sum of an annotated measure and an inferred one is inferred, in a projection", "    if (leaves.every((leaf) => from.inferred.has(mark(\"measures\", leaf)))) inferred.add(mark(\"measures\", name));\n    // A column that was that measure", "    if (leaves.some((leaf) => from.inferred.has(mark(\"measures\", leaf)))) inferred.add(mark(\"measures\", name));\n    // A column that was that measure"],
  // An aggregation.
  ["a measure follows a group key", "    (column, role) => (role === \"eventTime\" || role === \"knownAt\" ? `${quote(column)} is not a group key, and no output is its max.` : `${quote(column)} is not a group key.`),\n    \"measures\",\n  );", "    (column, role) => (role === \"eventTime\" || role === \"knownAt\" ? `${quote(column)} is not a group key, and no output is its max.` : `${quote(column)} is not a group key.`),\n  );"],
  ["what is about the event time is kept through its max", "const asKey = bucket === undefined && roles.eventTime !== undefined && kept.has(roles.eventTime);", "const asKey = bucket === undefined;"],
  ["an aggregation keeps appendOnly", "  if (out.appendOnly) {\n    delete out.appendOnly;\n    drops.push(lost(\"appendOnly\", verb, \"A group changes as rows arrive.\"));\n  }", ""],
  ["the min of a clock carries it too", "m.kind === \"agg\" && m.kernel === \"max\" && !m.where", "m.kind === \"agg\" && (m.kernel === \"max\" || m.kernel === \"min\") && !m.where"],
  ["the max of a clock over some rows carries it", "m.kind === \"agg\" && m.kernel === \"max\" && !m.where", "m.kind === \"agg\" && m.kernel === \"max\""],
  ["the sum of a snapshot compiles", "if (measure.kind === \"snapshot\" && kernel === \"sum\") fail(", "if (measure.kind === \"snapshot\" && kernel === \"no\") fail("],
  ["the mean of a ratio compiles", "/^(sum|mean|ewm|wavg)$/.test(kernel)", "/^(sum|ewm|wavg)$/.test(kernel)"],
  ["the ewm of a ratio compiles", "/^(sum|mean|ewm|wavg)$/.test(kernel)", "/^(sum|mean|wavg)$/.test(kernel)"],
  ["the wavg of a ratio by its denominator is refused", "  if (kernel === \"wavg\" && columnOf(weight) === measure.denominator) return;", ""],
  ["the wavg of a ratio by anything compiles", "  if (kernel === \"wavg\" && columnOf(weight) === measure.denominator) return;", "  if (kernel === \"wavg\") return;"],
  ["a weight with NaN made NULL is not the denominator", "columnOf(weight) === measure.denominator", "weight?.kind === \"col\" && weight.name === measure.denominator"],
  ["a measure with NaN made NULL is no measure to a reduction", "    const column = columnOf(arg);\n    const of = column", "    const column = arg?.kind === \"col\" ? arg.name : undefined;\n    const of = column"],
  ["a snapshot stays one without its entity key among the keys", " && of.entityKey.every((key) => kept.has(key))", ""],
  ["the max of a snapshot is a snapshot", "/^(mean|first|last)$/.test(m.kernel)", "/^(mean|first|last|max)$/.test(m.kernel)"],
  ["the mean of the distinct values of a snapshot is a snapshot", "/^(mean|first|last)$/.test(m.kernel) && !m.distinct", "/^(mean|first|last)$/.test(m.kernel)"],
  ["the sum of the distinct values of an additive measure is additive", "m.kernel === \"sum\" && !m.distinct && arg", "m.kernel === \"sum\" && arg"],
  ["the mean of an additive measure is additive", "const sum = m.kernel === \"sum\" && !m.distinct && arg", "const sum = (m.kernel === \"sum\" || m.kernel === \"mean\") && !m.distinct && arg"],
  ["a sum of an annotated measure and an inferred one is inferred, in an aggregation", "    if (leaves.every((leaf) => from.inferred.has(mark(\"measures\", leaf)))) inferred.add(mark(\"measures\", name));\n    for (const leaf of leaves) carried.add(leaf);", "    if (leaves.some((leaf) => from.inferred.has(mark(\"measures\", leaf)))) inferred.add(mark(\"measures\", name));\n    for (const leaf of leaves) carried.add(leaf);"],
  // A join.
  ["a join keeps knownAt with one on each side", "if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== \"anti\") for", "if (false) for"],
  ["an anti join drops knownAt with one on each side", "if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== \"anti\") for", "if (right.roles.knownAt || right.roles.assumedLag) for"],
  ["a semi join keeps knownAt with one on each side", "if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== \"anti\") for", "if ((right.roles.knownAt || right.roles.assumedLag) && !none) for"],
  ["an assumedLag on the right side is no knownAt", "if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== \"anti\") for", "if (right.roles.knownAt && node.how !== \"anti\") for"],
  ["the left side's assumedLag stays beside a knownAt of the right", "for (const key of [\"knownAt\", \"assumedLag\"] as const) go(key, \"Both sides say", "for (const key of [\"knownAt\"] as const) go(key, \"Both sides say"],
  ["a join keeps lateness", "  go(\"lateness\", \"A row of the right side that arrives adds to the rows of any event time, or changes them.\");", ""],
  ["a join that can repeat a row keeps what tells rows apart", "  if (again.left) for (const key of IDENTIFY) go(key, \"The join can repeat a row of its left side.\");", ""],
  ["a join that can repeat a row keeps the tie-break", "  if (again.left) for (const key of IDENTIFY) go(key, \"The join can repeat a row of its left side.\");", "  if (again.left) go(\"uniqueOrder\", \"The join can repeat a row of its left side.\");"],
  ["an as-of join can repeat a left row", "const again = { left: !asof && !none && node.expect", "const again = { left: !none && node.expect"],
  ["a semi join can repeat a left row", "const again = { left: !asof && !none && node.expect", "const again = { left: !asof && node.expect"],
  ["a join expecting 1:m cannot repeat a left row", "left: !asof && !none && node.expect !== \"1:1\" && node.expect !== \"m:1\"", "left: !asof && !none && node.expect !== \"1:1\" && node.expect !== \"m:1\" && node.expect !== \"1:m\""],
  ["a join that can repeat a left row keeps its additive measures", "  out.measures = counted(\"left\", out.measures);", ""],
  ["a join that can repeat a right row keeps its additive measures", "none ? right : { ...right, roles: { ...right.roles, measures: counted(\"right\", right.roles.measures) } },", "right,"],
  ["a join expecting m:1 cannot repeat a right row", "right: asof || (node.expect !== \"1:1\" && node.expect !== \"1:m\")", "right: asof || (node.expect !== \"1:1\" && node.expect !== \"1:m\" && node.expect !== \"m:1\")"],
  ["an as-of join cannot repeat a right row", "right: asof || (node.expect !== \"1:1\" && node.expect !== \"1:m\")", "right: !asof && node.expect !== \"1:1\" && node.expect !== \"1:m\""],
  ["a level of a side that can repeat goes too", "if (!again[side] || measure.kind !== \"additive\") return true;", "if (!again[side]) return true;"],
  ["a left join of two append-only sides is append-only", "const append = !asof && (node.how === \"inner\" || node.how === \"semi\")", "const append = !asof && (node.how === \"inner\" || node.how === \"semi\" || node.how === \"left\")"],
  ["a join is append-only when its left side is", "left.roles.appendOnly === true && right.roles.appendOnly === true", "left.roles.appendOnly === true"],
  ["the right side's columns keep their names", "taken(column) ? column + node.rightSuffix : column", "column"],
  ["a join key takes the right side's role", "(none || node.on.includes(column) ? undefined : taken(column)", "(none ? undefined : taken(column)"],
  ["the right side's clocks go unreported", "  for (const drop of mine.drops) drops.push(", "  for (const drop of mine.drops) if (drop.role === \"measures\" || drop.role === \"dimensions\") drops.push("],
  ["what the right side folded is not folded in the join", "left.bounded, left.folded || right.folded);", "left.bounded, left.folded);"],
  // A union.
  ["a union keeps what tells rows apart", "const agree = !twice && rest.every(", "const agree = rest.every("],
  ["a union keeps the tie-break", "const twice = IDENTIFY.includes(key);", "const twice = key === \"uniqueOrder\";"],
  ["a union keeps what its first input has", "rest.every((input) => same(key === \"knownAt\"", "[].every((input: Facts) => same(key === \"knownAt\""],
  ["a fold in another input of a union is forgotten", "inputs.every((input) => input.bounded), inputs.some((input) => input.folded));", "inputs.every((input) => input.bounded), first.folded);"],
  ["a union is held to an instant where its first input is", "inputs.every((input) => input.bounded), inputs.some((input) => input.folded));", "first.bounded, inputs.some((input) => input.folded));"],
  ["a union of an annotated role and an inferred one is inferred", "      if (inputs.every((input) => input.inferred.has(key))) inferred.add(key);", "      if (inputs.some((input) => input.inferred.has(key))) inferred.add(key);"],
  ["a role of a union has the standing of its first input", "      if (inputs.every((input) => input.inferred.has(key))) inferred.add(key);", "      if (first.inferred.has(key)) inferred.add(key);"],
  ["a measure of a union has the standing of its first input", "          if (inputs.every((input) => input.inferred.has(mark(key, column)))) inferred.add(mark(key, column));", "          if (first.inferred.has(mark(key, column))) inferred.add(mark(key, column));"],
  // The pick of the latest row, a limit, distinct, and the filter that holds knownAt.
  ["latestBy never folds", "from.folded || !(from.roles.knownAt && from.bounded));", "from.folded);"],
  ["latestBy folds whatever was filtered", "from.folded || !(from.roles.knownAt && from.bounded));", "true);"],
  ["a limit and a pick of the latest row keep appendOnly", "const ARRIVING = [\"lateness\", \"appendOnly\"] as const;", "const ARRIVING = [\"lateness\"] as const;"],
  ["a limit and a pick of the latest row keep lateness", "const ARRIVING = [\"lateness\", \"appendOnly\"] as const;", "const ARRIVING = [\"appendOnly\"] as const;"],
  ["a limit keeps how rows arrive", "      return without(\"A limit lets a row go as rows arrive.\");", "      return { ...from, verb };"],
  ["distinct keeps an additive measure", "      if (!sums.length) return { ...from, verb };", "      if (true) return { ...from, verb };"],
  ["distinct loses a level too", "const sums = measures.filter(([, measure]) => measure.kind === \"additive\");", "const sums = measures.filter(([, measure]) => measure.kind !== \"ratio\");"],
  ["a pick of the latest rows of a frame with no role does not fold it", "    return { ...from, folded: node.kind === \"latestBy\" || inputs.some((input) => input.folded), verb };", "    return { ...from, verb };"],
  ["a lower bound holds knownAt to an instant", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : []", "/^(LTE?|EQ|GTE?)$/.test(node.op) ? [node.lhs, node.rhs] : []"],
  ["a bound written the other way round is not seen", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : []", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : []"],
  ["an equality written the other way round is not seen", "if ((i === 0 || node.op === \"EQ\") && bounded.kind", "if (i === 0 && bounded.kind"],
  ["a bound that may be left out holds", "(node.kind === \"param\" && node.optional)) return false;", "false) return false;"],
  ["a bound a row decides holds", "if (node.kind === \"col\" || node.kind === \"agg\"", "if (node.kind === \"agg\""],
  ["a bound under an or holds", "    if (node.op === \"AND\") todo.push(node.lhs, node.rhs);", "    if (node.op === \"AND\" || node.op === \"OR\") todo.push(node.lhs, node.rhs);"],
  ["a bound on another column holds", "bounded.kind === \"col\" && bounded.name === column && fixed(by)", "bounded.kind === \"col\" && fixed(by)"],
  ["a filter forgets that knownAt was held once another filter follows", "bounded: from.bounded || (known !== undefined", "bounded: (known !== undefined"],
  // A declaration.
  ["withRoles keeps what was declared of the earlier event time", "  if (roles.eventTime !== undefined && before.eventTime !== undefined && roles.eventTime !== before.eventTime) for (const key of TIMED) again(key, \"event time\");", ""],
  ["withRoles keeps what told rows apart over other entity keys", "  if (roles.entityKeys && before.entityKeys && canonicalText(roles.entityKeys) !== canonicalText(before.entityKeys)) for (const key of IDENTIFY) again(key, \"entity keys\");", ""],
  ["withRoles keeps the tie-break over other entity keys", "for (const key of IDENTIFY) again(key, \"entity keys\");", "again(\"uniqueOrder\", \"entity keys\");"],
  ["a dimension declared not enabled stays", "if (key === \"dimensions\" && (one as Dimension).enabled === false) list.delete(column);\n        else list.set(column, one);", "list.set(column, one);"],
  ["a role declared false stays", "if (value === undefined || value === false || ", "if (value === undefined || "],
  ["withRoles replaces the whole list of measures", "      const list = new Map<string, Measure | Dimension>(before[key] ?? []);\n      for (const [column, one] of value", "      const list = new Map<string, Measure | Dimension>();\n      for (const [column, one] of value"],
  ["a declared role keeps the mark of an inferred one", "      (out as Record<string, unknown>)[key] = value;\n      inferred.delete(key);", "      (out as Record<string, unknown>)[key] = value;"],
  ["a declared measure keeps the mark of an inferred one", "        inferred.delete(mark(key, column));\n        if (key === \"dimensions\"", "        if (key === \"dimensions\""],
  ["a declaration unfolds a frame", "base.folded || roles.knownAt?.collapsed === true);", "roles.knownAt?.collapsed === true);"],
  ["a knownAt declared collapsed does not fold the frame", "base.folded || roles.knownAt?.collapsed === true);", "base.folded);"],
  ["a filter holds a knownAt declared of another column afterwards", "base.bounded && out.knownAt?.column === before.knownAt?.column,", "base.bounded,"],
  // The report.
  ["a list is inferred when one of its columns is", "roles[key]?.every(([column]) => facts.inferred.has(mark(key, column)))", "roles[key]?.some(([column]) => facts.inferred.has(mark(key, column)))"],
  ["a verb is where the one before it was", "  const verb = from.verb + 1;\n  // Nothing in, nothing out", "  const verb = from.verb;\n  // Nothing in, nothing out"],
  ["a verb over a frame with no role does not count", "    return { ...from, folded: node.kind === \"latestBy\" || inputs.some((input) => input.folded), verb };", "    return from;"],
  ["drops of earlier verbs are forgotten", "dropped: drops.length ? { before: from.dropped, here: drops } : from.dropped", "dropped: drops.length ? { before: null, here: drops } : from.dropped"],
];

const runner = `
import { rng } from "./test/generate.ts";
import { drawCase, violates } from "./test/roles.ts";
const cases = Number(process.argv[2]);
const plain = process.argv[3] === "plain";
for (let seed = 1; seed <= cases; seed++) {
  let wrong;
  try {
    wrong = violates(drawCase(rng(seed), plain));
  } catch (error) {
    wrong = "threw: " + (error instanceof Error ? error.message : String(error));
  }
  if (wrong !== undefined) {
    console.log(JSON.stringify({ seed, wrong: wrong.slice(0, 300) }));
    process.exit(0);
  }
}
console.log(JSON.stringify({ seed: null }));
`;

const source = readFileSync(join(root, "src/roles.ts"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "chdf-a7-"));
for (const part of ["src", "spec", "test", "dogfood", "fixtures", "tools"]) cpSync(join(root, part), join(dir, part), { recursive: true });
symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
writeFileSync(join(dir, "package.json"), readFileSync(join(root, "package.json")));
writeFileSync(join(dir, "runner.ts"), runner);
const run = (): { seed: number | null; wrong?: string } =>
  JSON.parse(execFileSync(process.execPath, ["runner.ts", String(cases), plain ? "plain" : "steered"], { cwd: dir, encoding: "utf8" }).trim().split("\n").at(-1)!) as { seed: number | null; wrong?: string };

const results: { what: string; killedAt: number | null; how?: string }[] = [];
try {
  // The source as it is survives every case: what kills a mutant is the mutant.
  const clean = run();
  if (clean.seed !== null) throw new Error(`the source as it is fails at case ${clean.seed}: ${clean.wrong}`);
  for (const [what, find, replace] of MUTANTS) {
    if (source.split(find).length !== 2) throw new Error(`"${what}": its text is in src/roles.ts ${source.split(find).length - 1} times, and a mutant changes one place`);
    writeFileSync(join(dir, "src/roles.ts"), source.replace(find, () => replace));
    let found: { seed: number | null; wrong?: string };
    try {
      found = run();
    } catch (error) {
      // A mutant that does not load at all is found before any case.
      found = { seed: 0, wrong: `does not run: ${String(error).split("\n").find((line) => /Error/.test(line)) ?? "error"}` };
    }
    results.push({ what, killedAt: found.seed, ...(found.wrong ? { how: found.wrong } : {}) });
    console.log(`${found.seed === null ? "SURVIVED" : `case ${String(found.seed).padStart(5)}`}  ${what}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const survived = results.filter((one) => one.killedAt === null);
const file = `experiments/A7/results/mutants${plain ? "-plain" : ""}.json`;
writeFileSync(join(root, file), `${JSON.stringify({ cases, drawn: plain ? "plain" : "steered", mutants: results.length, killed: results.length - survived.length, survived: survived.map((one) => one.what), results }, null, 2)}\n`);
console.log(`${results.length - survived.length} of ${results.length} mutants killed within ${cases} cases (${plain ? "plain" : "steered"}): ${file}`);
