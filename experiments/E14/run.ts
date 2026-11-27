// E14: a `not` over a presence flag, and what the drawn trees of the S26 fixture met beside it.
//
//   node --no-warnings experiments/E14/run.ts embedded                      the embedded engine alone
//   NODE_USE_ENV_PROXY=1 node --no-warnings experiments/E14/run.ts hosted   8 statements to the Cloud service, 11 to play
//
// Nothing is read: every statement is an `EXPLAIN indexes = 1`, which says what the primary key would select.
// Nothing is created on the hosted services.
//
//   not         three spellings of "the rows where NOT (key >= a)" with the parameter given: the specialised query;
//               the flag under the `not`, as decisions 0018 and 0030 wrote it; and the `not` on the criterion, behind
//               the flag. Then the same for a `not` over an `and` of two optional criteria.
//   redundant   a comparison on a key column beside another that implies it, which the drawn trees of
//               test/engine.test.ts met: the server's own pass on redundant comparisons, and what it leaves the key.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
// @ts-expect-error a module of plain JavaScript
import { HOSTED, ask, sent } from "../E12/hosted.mjs";

const [F, FA, FB] = ["{_chdf_set_a:UInt8}", "{_chdf_set_a:UInt8}", "{_chdf_set_b:UInt8}"];
interface Form { readonly id: string; readonly where: (key: string) => string; readonly params: Record<string, unknown>; readonly like?: string }
/** `lo` and `hi` are two values of the key: the forms ask for what is below `lo`, or outside `lo` to `hi`. */
const forms = (lo: string, hi: string): readonly Form[] => [
  { id: "specialised: NOT (key >= a)", where: (k) => `(NOT (${k} >= {a:String}))`, params: { a: lo } },
  { id: "the flag under the not: NOT (flag = 1 AND key >= a)", where: (k) => `(NOT (${F} = 1 AND (${k} >= {a:String})))`, params: { _chdf_set_a: 1, a: lo }, like: "specialised: NOT (key >= a)" },
  { id: "the not on the criterion: (flag = 0 OR NOT (key >= a))", where: (k) => `(${F} = 0 OR (NOT (${k} >= {a:String})))`, params: { _chdf_set_a: 1, a: lo }, like: "specialised: NOT (key >= a)" },
  { id: "specialised: NOT (key >= a AND key <= b)", where: (k) => `(NOT ((${k} >= {a:String}) AND (${k} <= {b:String})))`, params: { a: lo, b: hi } },
  {
    id: "the flags under the not: NOT (guarded and)",
    where: (k) => `(NOT ((${FA} = 1 OR ${FB} = 1) AND ((${FA} = 0 OR (${k} >= {a:String})) AND (${FB} = 0 OR (${k} <= {b:String})))))`,
    params: { _chdf_set_a: 1, a: lo, _chdf_set_b: 1, b: hi },
    like: "specialised: NOT (key >= a AND key <= b)",
  },
  {
    id: "the not on the criteria: guarded or of the negated",
    where: (k) => `((${FA} = 0 AND ${FB} = 0) OR ((${FA} = 1 AND (NOT (${k} >= {a:String}))) OR (${FB} = 1 AND (NOT (${k} <= {b:String})))))`,
    params: { _chdf_set_a: 1, a: lo, _chdf_set_b: 1, b: hi },
    like: "specialised: NOT (key >= a AND key <= b)",
  },
];
const redundant = (eq: string, le: string): readonly Form[] => [
  { id: "key = a", where: (k) => `(${k} = {a:String})`, params: { a: eq } },
  { id: "key = a AND key <= b, which the first implies", where: (k) => `((${k} = {a:String}) AND (${k} <= {b:String}))`, params: { a: eq, b: le }, like: "key = a" },
];

/** What EXPLAIN says of the primary key: the condition it was given and the granules it selects. */
function keyUse(text: string): { condition: string; granules: string } {
  const at = text.indexOf("PrimaryKey");
  if (at < 0) return { condition: "(no index step)", granules: "(no index step)" };
  const rest = text.slice(at);
  return { condition: /Condition: (.*)/.exec(rest)?.[1]?.trim() ?? "(none)", granules: /Granules: (\d+\/\d+)/.exec(rest)?.[1] ?? "(none)" };
}

function embedded(): unknown {
  const db = new Engine({ profile: {}, reset: false });
  db.exec("CREATE DATABASE IF NOT EXISTS e14");
  const out: unknown[] = [];
  for (const [table, type] of [["s", "String"], ["lc", "LowCardinality(String)"]] as const) {
    // 64 symbols K00 to K63, one granule each: the table of the S26 fixture.
    db.exec(`CREATE TABLE e14.${table} (sym ${type}, qty UInt32) ENGINE = MergeTree ORDER BY sym SETTINGS index_granularity = 1`);
    db.exec(`INSERT INTO e14.${table} SELECT concat('K', leftPad(toString(number), 2, '0')), number FROM numbers(64)`);
    const explain = (form: Form, settings: string): { condition: string; granules: string } =>
      keyUse(db.query(`EXPLAIN indexes = 1 SELECT sum(qty) FROM e14.${table} WHERE ${form.where("sym")} SETTINGS ${settings}`, form.params).map((line) => Object.values(line)[0]).join("\n"));
    for (const analyzer of [0, 1]) {
      for (const form of forms("K10", "K12")) out.push({ section: "not", key: type, analyzer, id: form.id, like: form.like ?? null, ...explain(form, `enable_analyzer = ${analyzer}`) });
      for (const pass of [1, 0]) for (const form of redundant("K07", "K50")) out.push({ section: "redundant", key: type, analyzer, optimize_redundant_comparisons: pass, id: form.id, like: form.like ?? null, ...explain(form, `enable_analyzer = ${analyzer}, optimize_redundant_comparisons = ${pass}`) });
    }
  }
  return { version: db.version(), table: "64 rows, one granule each, ordered by sym", forms: out };
}

async function hosted(): Promise<unknown> {
  // The currency-pair table of E12 is on both services: 11.58 billion rows ordered by (base, quote, datetime), base a
  // LowCardinality(String). On play one more table is asked, whose key is a plain String.
  const tables: Record<string, readonly { table: string; key: string; type: string; sum: string; lo: string; hi: string; eq: string; le: string }[]> = {
    play: [
      { table: "blogs.forex", key: "base", type: "LowCardinality(String)", sum: "bid", lo: "EUR", hi: "GBP", eq: "EUR", le: "USD" },
      { table: "default.dns", key: "domain", type: "String", sum: "length(domain)", lo: "clickhouse.com.", hi: "google.com.", eq: "clickhouse.com.", le: "google.com." },
    ],
    cloud: [{ table: "forex.forex_v2", key: "base", type: "LowCardinality(String)", sum: "bid", lo: "EUR", hi: "GBP", eq: "EUR", le: "USD" }],
  };
  const found: Record<string, unknown> = {};
  for (const server of HOSTED as { id: string }[]) {
    const out: unknown[] = [];
    for (const at of tables[server.id]!) {
      const explain = async (form: Form): Promise<object> => {
        const got = await ask(server, `EXPLAIN indexes = 1 SELECT sum(${at.sum}) FROM ${at.table} WHERE ${form.where(at.key)}`, { params: form.params, format: "TabSeparatedRaw" });
        return got.ok ? keyUse(got.text) : { code: got.code, error: got.error };
      };
      // The String-keyed table is asked the three forms of a `not` over one criterion, which is where the spellings part.
      const asked = at.type === "String" ? forms(at.lo, at.hi).slice(0, 3) : [...forms(at.lo, at.hi), ...redundant(at.eq, at.le)];
      for (const form of asked) out.push({ section: form.id.startsWith("key = a") ? "redundant" : "not", table: at.table, key: `${at.key} ${at.type}`, id: form.id, like: form.like ?? null, params: form.params, ...(await explain(form)) });
    }
    found[server.id] = out;
  }
  return { statements: { ...sent }, servers: found };
}

const asked = process.argv.slice(2);
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const save = (name: string, value: unknown): void => writeFileSync(new URL(`./results/${name}.json`, import.meta.url), `${JSON.stringify({ ranAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), ...(value as object) }, null, 1)}\n`);
if (asked.includes("embedded")) save("embedded", embedded());
if (asked.includes("hosted")) save("hosted", await hosted());
