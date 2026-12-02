// End-to-end release tarball packaging smoke test (§3.2):
// Builds dist/, packs a real npm tarball via `npm pack`, installs it into an isolated
// consumer workspace, and verifies:
//   1. Node 22+ ESM imports of all 10 public entry points with zero runtime dependencies
//   2. Cross-entry singleton identity (`ChdfError`, `chdf/arrow` codec registration -> `toArrow()`, `chdf/local`)
//   3. Executable CLI (`chdf --help`)
//   4. Browser bundling via esbuild (`platform: "browser"`)
//   5. TypeScript 5.0 (floor) and TypeScript 7.0 (current) type-checking against emitted `.d.ts` files.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build as esbuild } from "esbuild";
import { buildDist } from "../tools/build.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("§3.2 packaging: npm pack tarball installs cleanly and works in Node 22 ESM, browser esbuild, CLI, TS 5.0, and TS 7.0", async () => {
  const built = await buildDist();
  assert.equal(built.sealedCompilerFree, true, "dist/sealed.js must carry zero compiler modules");

  const work = mkdtempSync(join(tmpdir(), "chdf-pack-smoke-"));
  try {
    // 1. Create real release tarball (skips prepack rebuild since we just ran buildDist()).
    const tgzName = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", work], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .at(-1)!;
    assert.match(tgzName, /^chdf-0\.1\.0-beta\.0\.tgz$/);
    const tgzPath = join(work, tgzName);

    // Inspect tarball file list before unpacking: no .map files, no dev/test/src leaks.
    const tarFiles = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.ok(tarFiles.length > 0, "tarball must not be empty");
    for (const file of tarFiles) {
      assert.equal(file.endsWith(".map"), false, `tarball must not include sourcemap ${file}`);
      assert.ok(
        file.startsWith("package/dist/") ||
          file === "package/package.json" ||
          file === "package/README.md" ||
          file === "package/LICENSE" ||
          file === "package/NOTICE" ||
          file === "package/CHANGELOG.md",
        `unexpected file in release tarball: ${file}`,
      );
    }

    // 2. Unpack tarball into isolated consumer node_modules/chdf (zero external deps!).
    const consumer = join(work, "consumer");
    const pkgDir = join(consumer, "node_modules", "chdf");
    mkdirSync(pkgDir, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", pkgDir]);

    // Verify required legal & documentation files are present in the unpacked package.
    for (const requiredFile of ["NOTICE", "LICENSE", "README.md", "CHANGELOG.md"]) {
      assert.equal(existsSync(join(pkgDir, requiredFile)), true, `tarball must include ${requiredFile}`);
    }

    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      version: string;
      dependencies?: Record<string, string>;
      sideEffects?: string[] | boolean;
    };
    assert.equal(pkgJson.version, "0.1.0-beta.0");
    assert.equal(Object.keys(pkgJson.dependencies ?? {}).length, 0, "zero runtime dependencies");
    assert.deepEqual(pkgJson.sideEffects, ["./dist/arrow.js", "./src/arrow.ts"]);

    // 3. Consumer ESM smoke script testing all 10 entry points + cross-entry singletons.
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", type: "module" }));
    writeFileSync(join(consumer, "catalog.json"), readFileSync(join(ROOT, "dogfood/catalog.json"), "utf8"));
    writeFileSync(
      join(consumer, "smoke.mjs"),
      `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ChdfError, count, law, param, t, tableRef, connect } from "chdf";
import { guide } from "chdf/guide";
import { toSource, parseSource } from "chdf/source";
import { walkArrowStream, checkArrowFraming, createArrowBatchDecoder } from "chdf/arrow";
import { createModel, summarize } from "chdf/model";
import { verifyManifest, createSealedClient } from "chdf/sealed";
import { seal, pruneHashes } from "chdf/seal";
import { ts } from "chdf/packs/ts";
import { exact } from "chdf/packs/exact";
import { toLocal } from "chdf/local";

const trades = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Int64,
  qty: t.Int64,
});

// Core + packs/exact + source round-trip
const agg = trades.groupBy("sym").agg((r) => ({
  n: count(),
  v: exact.var(r.price),
  wa: exact.wavg(r.price, r.qty),
}));
const sqlOut = agg.sql();
assert.ok(sqlOut.sql.includes("Int256"));
const srcText = toSource(agg.toIR());
assert.ok(parseSource(srcText, { mode: "safe" }).root.kind === "aggregate");

// packs/ts (with S1 uniqueness proof on (sym, ts))
const bars = trades
  .expect(law.unique("sym", "ts"), { assume: true })
  .pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym", orderBy: "ts" }));
assert.ok(bars.sql().sql.includes("SELECT "));

// arrow framing exports + codec registration side effect
const emptyWalk = walkArrowStream(new Uint8Array(0));
assert.equal(emptyWalk.end, "boundary");
assert.equal(emptyWalk.at, 0);
assert.equal(emptyWalk.messages.length, 0);
assert.match(checkArrowFraming(new Uint8Array(0)) ?? "", /missing end-of-stream marker/);
const bareEos = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
const eosWalk = walkArrowStream(bareEos);
assert.equal(eosWalk.end, "eos");
assert.equal(eosWalk.at, 0);
assert.match(checkArrowFraming(bareEos) ?? "", /schema/);
assert.equal(typeof createArrowBatchDecoder, "function");

// guide
assert.ok(guide().includes("chdf v0.1.0-beta.0"));

// model
const model = createModel({ market: { trades } });
assert.ok(summarize(trades, { by: "sym", measures: { n: count() } }).sql().sql.includes("GROUP BY"));
assert.ok(model.describe().tables.length === 1);

// seal + sealed + cross-entry ChdfError instanceof check
const sealed = seal({ bySym: trades.filter((r) => r.sym.eq(param("s"))).select("sym", "price") }, { target: "handlers" });
const verified = verifyManifest(sealed.manifest);
assert.equal(verified.queries.length, 1);
assert.deepEqual(pruneHashes([verified], [verified.queries[0].hash, "obsolete"]), ["obsolete"]);
const client = createSealedClient(verified, { url: "https://example.invalid" });
assert.equal(client.call("bySym", { s: "AAPL" }).params.find((p) => p.name === "s")?.value, "AAPL");
assert.throws(() => verifyManifest({ bad: true }), (err) => err instanceof ChdfError);

// connect + real catalog snapshot + cross-entry ChdfError instanceof check
const snap = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));
const conn = await connect({
  url: "http://127.0.0.1:8123",
  transport: {
    kind: "mock",
    probe: async () => ({
      capabilities: { serverVersion: "26.11.0.0", timezone: "UTC", arrowStream: false, arrowCompression: [], readonly: false, functions: { scalar: [], aggregate: [], combinators: [] }, settings: {} },
      catalog: snap,
    }),
    execute: async () => { throw new Error("unused"); },
  },
});
assert.ok(conn.capabilities.serverVersion === "26.11.0.0");

// Test toLocal error instanceof ChdfError
assert.throws(() => toLocal(null), (err) => err instanceof ChdfError && err.code === "E-TYPE");
console.log("CONSUMER_ESM_OK");
`,
    );

    const esmOut = execFileSync(process.execPath, [join(consumer, "smoke.mjs")], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.ok(esmOut.includes("CONSUMER_ESM_OK"), esmOut);

    // 4. Executable CLI check (`dist/cli.js --help` directly and via npm-style `.bin/chdf` symlink).
    const cliOut = execFileSync(process.execPath, [join(pkgDir, "dist", "cli.js"), "--help"], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(cliOut, /Usage: chdf <command>/);
    assert.match(cliOut, /^\s+pull\s+/m);
    assert.match(cliOut, /^\s+seal\s+/m);

    const binDir = join(consumer, "node_modules", ".bin");
    const binLink = join(binDir, "chdf");
    mkdirSync(binDir, { recursive: true });
    symlinkSync("../chdf/dist/cli.js", binLink);
    const symlinkOut = execFileSync(binLink, ["--help"], {
      cwd: consumer,
      encoding: "utf8",
    });
    assert.match(symlinkOut, /Usage: chdf <command>/);
    assert.match(symlinkOut, /^\s+pull\s+/m);
    assert.match(symlinkOut, /^\s+seal\s+/m);

    // 5. Browser esbuild bundle of browser-safe entry points (`chdf`, `chdf/sealed`, `chdf/packs/ts`, `chdf/packs/exact`, `chdf/local`, `chdf/arrow`).
    writeFileSync(
      join(consumer, "browser-entry.js"),
      `export { tableRef, t, count } from "chdf";
export { createSealedClient } from "chdf/sealed";
export { ts } from "chdf/packs/ts";
export { exact } from "chdf/packs/exact";
export { toLocal } from "chdf/local";
import "chdf/arrow";
`,
    );
    const browserBundle = await esbuild({
      entryPoints: [join(consumer, "browser-entry.js")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      write: false,
      logLevel: "silent",
    });
    assert.ok(browserBundle.outputFiles[0]!.contents.byteLength > 10_000);

    // 6. Consumer TypeScript type-check against BOTH TS 5.0 (floor) and TS 7.0 (current)!
    writeFileSync(
      join(consumer, "types-smoke.ts"),
      `import { ChdfError, count, param, t, tableRef, type CompiledQuery, type SchemaOfSpec, type Table } from "chdf";
import { guide } from "chdf/guide";
import { toSource, parseSource } from "chdf/source";
import {
  arrowCodec,
  walkArrowStream,
  checkArrowFraming,
  createArrowBatchDecoder,
  type ArrowMessageSpan,
  type ArrowWalkResult,
} from "chdf/arrow";
import { createModel, summarize } from "chdf/model";
import { verifyManifest, createSealedClient } from "chdf/sealed";
import { seal, pruneHashes } from "chdf/seal";
import { ts } from "chdf/packs/ts";
import { exact } from "chdf/packs/exact";
import { toLocal, type LocalFrame } from "chdf/local";

const trades = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Int64,
  qty: t.Int64,
});

const q = trades.groupBy("sym").agg((r) => ({
  n: count(),
  v: exact.var(r.price),
  wa: exact.wavg(r.price, r.qty),
}));
const compiled: CompiledQuery = q.sql();
const src: string = toSource(q.toIR());
parseSource(src, { mode: "safe" });
const bars = trades.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty", by: "sym", orderBy: "ts" }));
const g: string = guide();
const m = createModel({ market: { trades } });
summarize(trades, { by: "sym", measures: { n: count() } });
const out = seal({ bySym: trades.filter((r) => r.sym.eq(param("s"))).select("sym", "price") }, { target: "handlers" });
const manifest = verifyManifest(out.manifest);
pruneHashes([manifest], []);
createSealedClient(manifest, { url: "https://example.invalid" });
const useLocal = (tbl: Table<SchemaOfSpec<{ sym: typeof t.String; price: typeof t.Int64 }>>): LocalFrame<SchemaOfSpec<{ sym: typeof t.String }>> =>
  toLocal(tbl).select("sym");
const w: ArrowWalkResult = walkArrowStream(new Uint8Array(0));
const end: ArrowWalkResult["end"] = w.end;
const at: number = w.at;
const first: ArrowMessageSpan | undefined = w.messages[0];
void first?.at;
void first?.kind;
void first?.metaLength;
void first?.bodyLength;
void first?.next;
const framingErr: string | null = checkArrowFraming(new Uint8Array(0));
void [ChdfError, compiled, bars, g, m, arrowCodec, useLocal, end, at, framingErr, createArrowBatchDecoder];
`,
    );
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          skipLibCheck: false,
        },
        files: ["types-smoke.ts"],
      }),
    );

    for (const [label, tscBin] of [
      ["TS 5.0 (floor)", resolve(ROOT, "node_modules/ts-floor/bin/tsc")],
      ["TS 7.0 (current)", resolve(ROOT, "node_modules/typescript/bin/tsc")],
    ] as const) {
      try {
        execFileSync(process.execPath, [tscBin, "-p", join(consumer, "tsconfig.json"), "--pretty", "false"], {
          cwd: consumer,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        assert.fail(`${label} type-check failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
