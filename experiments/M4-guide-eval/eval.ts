// Harness for the M4 Guide Evaluation (#48, O-19).
//
// Usage:
//   node experiments/M4-guide-eval/eval.ts --prompt [out.md]       Emit blind agent prompt packet (guide() + info() + tasks)
//   node experiments/M4-guide-eval/eval.ts --check-reference       Verify reference solutions pass 12/12
//   node experiments/M4-guide-eval/eval.ts --check <module.ts>     Grade a blind agent's solutions module

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import type { AnyFrame, Catalog, CausalCertificate, Connection } from "../../spec/contracts.ts";
import * as chdf from "../../src/index.ts";
import { guide } from "../../src/guide.ts";
import { EVAL_TASKS, bootMarketFixture, referenceSolutions } from "./tasks.ts";

function normalizeValue(v: unknown): unknown {
  if (typeof v === "bigint") return `${v}n`;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "number") return Object.is(v, -0) ? 0 : Number.isFinite(v) ? Number(v.toFixed(6)) : String(v);
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = normalizeValue(val);
    return out;
  }
  return v;
}

async function runFrame(
  conn: Connection,
  frame: AnyFrame,
  bindings?: Readonly<Record<string, unknown>>,
): Promise<readonly Record<string, unknown>[]> {
  const ready = bindings && Object.keys(bindings).length > 0 ? (frame as never as { bind(b: Record<string, unknown>): AnyFrame }).bind({ ...bindings }) : frame;
  const attached = conn.attach(ready as never);
  const table = await attached.collect();
  return [...table.rows()].map((row) => normalizeValue(row) as Record<string, unknown>);
}

function buildPromptPacket(conn: Connection): string {
  const g = guide();
  const catInfo = conn.info();
  const tableInfos = {
    "market.trades": conn.db["market"]!["trades"]!.info(),
    "market.quotes": conn.db["market"]!["quotes"]!.info(),
    "market.venues_src": conn.db["market"]!["venues_src"]!.info(),
  };

  const lines: string[] = [
    "# chdf M4 Guide Evaluation — Blind Task Packet",
    "",
    "You are being evaluated on whether `guide()` and catalog/table `info()` are sufficient to write correct `chdf` queries on the first pass.",
    "",
    "## Rules",
    "1. Use ONLY the `guide()` reference and `info()` metadata in this document. Do NOT read any other repository files (`src/`, `spec/`, `test/`, `dogfood/`, etc.).",
    "2. Write a TypeScript module exporting:",
    "   ```ts",
    "   export function solutions(cat: any, chdf: any): Record<string, () => any> {",
    "     // Return an object mapping T01..T12 to a zero-arg function returning the required Frame (or CausalCertificate for T06).",
    "   }",
    "   ```",
    "3. All core exports from `@chdf/chdf` are passed on the `chdf` argument (e.g. `chdf.count`, `chdf.asc`, `chdf.desc`, `chdf.param`, `chdf.t`, `chdf.dictGet`, `chdf.lit`, `chdf.when`, etc.), and the connected catalog is passed as `cat` (`cat.db.market.trades`, `cat.db.market.quotes`, `cat.db.market.venues_src`).",
    "4. Do NOT import from `../../src/...` or run the harness to iterate — write your best single-pass solution from this prompt packet alone.",
    "",
    "## Tasks (12)",
    "",
    ...EVAL_TASKS.map((task) => `- **${task.id} (${task.title}):** ${task.prompt}`),
    "",
    "## Catalog & Table Metadata (`info()`)",
    "",
    "### `cat.info()`",
    "```json",
    JSON.stringify(catInfo, null, 2),
    "```",
    "",
    "### Per-table `table.info()`",
    "```json",
    JSON.stringify(tableInfos, null, 2),
    "```",
    "",
    "## Complete `guide()` Output",
    "",
    g,
    "",
  ];
  return lines.join("\n");
}

function isCausalCert(x: unknown): x is CausalCertificate {
  return Boolean(x && typeof x === "object" && "ok" in x && "violations" in x && "granularity" in x);
}

type SubmittedMap = Record<string, AnyFrame | CausalCertificate | (() => AnyFrame | CausalCertificate)>;

async function gradeSolutions(conn: Connection, submitted: SubmittedMap): Promise<{ passed: number; total: number }> {
  const expected = referenceSolutions(conn);
  let passed = 0;

  for (const task of EVAL_TASKS) {
    const exp = expected[task.id];
    const entry = submitted[task.id];
    if (!entry) {
      console.log(`FAIL ${task.id} (${task.title}): missing solution`);
      continue;
    }

    try {
      const got = typeof entry === "function" ? entry() : entry;
      if (task.kind === "causal") {
        if (!isCausalCert(got)) {
          console.log(`FAIL ${task.id} (${task.title}): expected CausalCertificate, got ${typeof got}`);
          continue;
        }
        const expCert = exp as CausalCertificate;
        if (got.ok === expCert.ok && got.violations.length === expCert.violations.length) {
          passed++;
          console.log(`PASS ${task.id} (${task.title}) [ok=${got.ok}, granularity=${got.granularity}]`);
        } else {
          console.log(
            `FAIL ${task.id} (${task.title}): expected ok=${expCert.ok} (${expCert.violations.length} violations), got ok=${got.ok} (${got.violations.length} violations)`,
          );
        }
        continue;
      }

      const bindingSets = task.paramBindings ?? [{}];
      let allMatch = true;
      for (const bindings of bindingSets) {
        const expRows = await runFrame(conn, exp as AnyFrame, bindings);
        const gotRows = await runFrame(conn, got as AnyFrame, bindings);
        const expJson = JSON.stringify(expRows);
        const gotJson = JSON.stringify(gotRows);
        if (expJson !== gotJson) {
          allMatch = false;
          console.log(`FAIL ${task.id} (${task.title}) [bindings=${JSON.stringify(bindings)}]:`);
          console.log(`  expected: ${expJson}`);
          console.log(`  actual:   ${gotJson}`);
          break;
        }
      }
      if (allMatch) {
        passed++;
        console.log(`PASS ${task.id} (${task.title})`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`FAIL ${task.id} (${task.title}): threw ${msg}`);
    }
  }

  return { passed, total: EVAL_TASKS.length };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0];

  const { conn } = await bootMarketFixture();

  const g = guide();
  const guideGzip = gzipSync(Buffer.from(g, "utf8")).length;
  const estTokens = Math.round(g.length / 4);

  if (mode === "--prompt") {
    const packet = buildPromptPacket(conn);
    const outPath = args[1];
    if (outPath) {
      writeFileSync(outPath, packet, "utf8");
      console.log(
        `Wrote blind prompt packet to ${outPath} (${packet.length} chars; guide=${g.length} chars / ~${estTokens} tokens / ${guideGzip} B gzip)`,
      );
    } else {
      process.stdout.write(packet);
    }
    return;
  }

  if (mode === "--check-reference") {
    console.log(`guide(): ${g.length} chars (~${estTokens} tokens), ${guideGzip} B gzip\n`);
    const res = await gradeSolutions(conn, referenceSolutions(conn));
    console.log(`\nReference scorecard: ${res.passed}/${res.total}`);
    if (res.passed !== res.total) process.exit(1);
    return;
  }

  if (mode === "--check") {
    const modPath = args[1];
    if (!modPath) {
      console.error("Usage: node experiments/M4-guide-eval/eval.ts --check <solutions.ts>");
      process.exit(1);
    }
    const mod = (await import(pathToFileURL(resolve(modPath)).href)) as {
      solutions?: (cat: Catalog, api: typeof chdf) => SubmittedMap;
    };
    if (typeof mod.solutions !== "function") {
      console.error(`Module ${modPath} must export function solutions(cat, chdf)`);
      process.exit(1);
    }
    console.log(`guide(): ${g.length} chars (~${estTokens} tokens), ${guideGzip} B gzip\n`);
    let submitted: SubmittedMap;
    try {
      submitted = mod.solutions(conn, chdf);
    } catch (err) {
      console.error(`solutions() threw while building frames: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const res = await gradeSolutions(conn, submitted);
    console.log(`\nBlind agent scorecard: ${res.passed}/${res.total} (${Math.round((res.passed / res.total) * 100)}%)`);
    return;
  }

  console.error("Usage: node experiments/M4-guide-eval/eval.ts --prompt [out.md] | --check-reference | --check <solutions.ts>");
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
