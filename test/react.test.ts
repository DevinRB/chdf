import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  decodeCursor,
  encodeCursor,
  tableRef,
  t,
  toLocal,
  type Table,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
} from "../src/react.ts";

test("L10 [fixture]: (#717) @chdf/chdf/react has zero React, node:*, compiler, or Arrow imports", () => {
  const src = readFileSync(resolve("src/react.ts"), "utf8");
  assert.doesNotMatch(src, /from\s+["']react/);
  assert.doesNotMatch(src, /from\s+["']node:/);
  assert.doesNotMatch(src, /from\s+["']\.\/(sql|expr|bind|frame|load|catalog|arrow|local)\.ts["']/);
});

test("L10 [fixture]: (#717) sealedQueryKey normalizes key order, omits undefined, and produces JSON-safe keys for bigint/Date", () => {
  const k1 = sealedQueryKey("ordersByDay", { b: "x", a: 10n, skip: undefined });
  const k2 = sealedQueryKey("ordersByDay", { a: 10n, b: "x" });
  assert.deepEqual(k1, k2);
  assert.deepEqual(JSON.stringify(k1), JSON.stringify(k2));
  assert.deepEqual(Object.keys(k1[3]!), ["a", "b"]);
  assert.deepEqual(sealedQueryKey("ping"), ["chdf", "sealed", "ping"]);
  assert.deepEqual(sealedQueryKey("ping", { skip: undefined }), ["chdf", "sealed", "ping"]);

  const dt = new Date("2026-01-02T03:04:05.000Z");
  const kd = sealedQueryKey("since", { ts: dt });
  assert.deepEqual(kd, ["chdf", "sealed", "since", { ts: { $t: "d", v: "2026-01-02T03:04:05.000Z" } }]);
  assert.equal(Object.isFrozen(k1), true);
  assert.throws(() => sealedQueryKey("", {}), { code: "E-TYPE" });
  assert.throws(() => sealedQueryKey("q", JSON.parse('{"__proto__":{"polluted":true}}')), { code: "E-TYPE" });
  assert.throws(() => sealedQueryKey("q", { n: Number.NaN }), { code: "E-TYPE" });
});

test("L10 [fixture]: (#717) sealedQueryOptions passes AbortSignal and TanStack extras cleanly without mutating params", async () => {
  const calls: { id: string; params: unknown; signal: AbortSignal | undefined; logComment: string | undefined }[] = [];
  const fakeTable = fromRows(
    [{ id: 1n, name: "a" }],
    { columns: { id: t.Int64, name: t.String } },
  );
  const runner = {
    async run(id: string, params?: Readonly<Record<string, unknown>>, options?: { signal?: AbortSignal; logComment?: string }): Promise<Table> {
      calls.push({ id, params, signal: options?.signal, logComment: options?.logComment });
      return fakeTable as unknown as Table;
    },
  };
  const params = { tenant: "acme" };
  const opts = sealedQueryOptions(runner, "users", params, {
    staleTime: 30_000,
    enabled: true,
    execOptions: { logComment: "dash" },
  });
  assert.deepEqual(opts.queryKey, ["chdf", "sealed", "users", { tenant: "acme" }]);
  assert.equal(opts["staleTime"], 30_000);
  assert.equal(opts["enabled"], true);
  assert.equal(calls.length, 0, "sealedQueryOptions must not execute I/O eagerly (L10)");

  const ac = new AbortController();
  const res = await opts.queryFn({ signal: ac.signal });
  assert.equal(res.numRows, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.id, "users");
  assert.deepEqual(calls[0]!.params, { tenant: "acme" });
  assert.equal(calls[0]!.signal, ac.signal);
  assert.equal(calls[0]!.logComment, "dash");
  assert.throws(() => sealedQueryOptions(runner, "users", undefined, { queryKey: ["override"] }), { code: "E-TYPE" });
});

test("L5, L10 [fixture]: (#717) sealedInfiniteQueryOptions paginates with Table.nextCursor and encodeCursor/decodeCursor", async () => {
  const page1 = fromRows(
    [
      { ts: 100n, id: 1n },
      { ts: 100n, id: 2n },
    ],
    { columns: { ts: t.Int64, id: t.Int64 } },
  );
  const page2 = fromRows(
    [{ ts: 101n, id: 3n }],
    { columns: { ts: t.Int64, id: t.Int64 } },
  );
  const emptyPage = fromRows([], { columns: { ts: t.Int64, id: t.Int64 } });
  const received: unknown[] = [];

  const runner = {
    async run(_id: string, params?: Readonly<Record<string, unknown>>): Promise<Table> {
      received.push(params);
      if (!params?.["after_id"]) return page1 as unknown as Table;
      if (params["after_id"] === 2n) return page2 as unknown as Table;
      return emptyPage as unknown as Table;
    },
  };

  const inf = sealedInfiniteQueryOptions(runner, "eventsPage", {
    params: { tenant: "acme" },
    cursorKeys: ["ts", "id"],
    mapCursorParams: (token) => {
      if (!token) return undefined;
      const decoded = decodeCursor(token);
      return { after_ts: decoded["ts"]!, after_id: decoded["id"]! };
    },
  });

  assert.equal(inf.initialPageParam, null);
  assert.deepEqual(inf.queryKey, ["chdf", "sealed", "infinite", "eventsPage", { tenant: "acme" }]);

  const r1 = await inf.queryFn({ pageParam: inf.initialPageParam });
  const c1 = inf.getNextPageParam(r1);
  assert.equal(typeof c1, "string");
  assert.deepEqual(decodeCursor(c1!), { ts: 100n, id: 2n });

  const r2 = await inf.queryFn({ pageParam: c1 });
  const c2 = inf.getNextPageParam(r2);
  assert.deepEqual(decodeCursor(c2!), { ts: 101n, id: 3n });

  const r3 = await inf.queryFn({ pageParam: c2 });
  assert.equal(inf.getNextPageParam(r3), null);
  assert.deepEqual(received, [
    { tenant: "acme" },
    { tenant: "acme", after_ts: 100n, after_id: 2n },
    { tenant: "acme", after_ts: 101n, after_id: 3n },
  ]);
});

test("L10 [fixture]: (#717) createSealedResource is lazy, throws pending Promise for Suspense, caches fulfillment, exposes errors, and resets safely", async () => {
  let runs = 0;
  let shouldFail = false;
  let resolveRun!: (v: Table) => void;
  const fakeTable = fromRows([{ x: 7n }], { columns: { x: t.Int64 } });

  const runner = {
    run(): Promise<Table> {
      runs++;
      if (shouldFail) return Promise.reject(new Error("boom"));
      return new Promise<Table>((res) => {
        resolveRun = res;
      });
    },
  };

  const resource = createSealedResource(runner, "stats", { env: "prod" });
  assert.equal(runs, 0, "constructing resource must not start I/O (L10)");
  assert.equal(resource.status(), "pending");

  let thrown: unknown;
  try {
    resource.read();
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof Promise, "read() while pending must throw a Promise for Suspense/use()");
  await Promise.resolve();
  assert.equal(runs, 1);

  resolveRun(fakeTable as unknown as Table);
  await thrown;
  assert.equal(resource.status(), "fulfilled");
  assert.equal(resource.read().numRows, 1);
  assert.equal(runs, 1);

  resource.reset();
  assert.equal(resource.status(), "pending");
  shouldFail = true;
  let rejectErr: unknown;
  try {
    await resource.preload();
  } catch (e) {
    rejectErr = e;
  }
  assert.match(String(rejectErr), /boom/);
  assert.equal(resource.status(), "rejected");
  assert.throws(() => resource.read(), /boom/);

  // Guard stale-generation race on reset().
  shouldFail = false;
  resource.reset();
  const stalePromise = resource.preload();
  await Promise.resolve();
  const staleResolve = resolveRun;
  resource.reset();
  staleResolve(fakeTable as unknown as Table);
  await stalePromise;
  assert.equal(resource.status(), "pending", "stale resolution from before reset() must not overwrite new generation");

  // Also confirm encodeCursor / tableRef / toLocal interoperate cleanly.
  const q = tableRef("m", "e", { ts: t.Int64, id: t.Int64 });
  assert.equal(encodeCursor({ ts: 1n, id: 2n }).length > 0, true);
  assert.equal(toLocal(fakeTable).count(), 1n);
  assert.ok(q.sortBy("ts", "id").after(encodeCursor({ ts: 1n, id: 2n })).sql().sql.includes("ORDER BY"));
});
