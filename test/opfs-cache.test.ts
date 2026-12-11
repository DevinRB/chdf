// Persistent OPFS cache tests (§11.2, #49; L5, L6, L10) and #51 (`__proto__` guard & `.d.ts` quoting).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transport, TransportRequest } from "../spec/contracts.ts";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError, connect, t, tableRef } from "../src/index.ts";
import { PersistentCache, decodeTaggedJson, encodeTaggedJson, identityOfAuth } from "../src/cache.ts";
import { typesOf } from "../src/pull.ts";

// ---------------------------------------------------------------------------
// Spec-compliant in-memory OPFS mock for deterministic Node testing
// ---------------------------------------------------------------------------

interface MockFileNode {
  kind: "file";
  data: Uint8Array;
  lastModified: number;
}
interface MockDirNode {
  kind: "directory";
  children: Map<string, MockFileNode | MockDirNode>;
}

function createMockOpfs() {
  const rootNode: MockDirNode = { kind: "directory", children: new Map() };
  let getDirectoryCalls = 0;
  let mtimeSeq = 1_000;

  const makeFileHandle = (node: MockFileNode) => ({
    kind: "file" as const,
    async getFile() {
      const copy = new Uint8Array(node.data);
      return {
        size: copy.byteLength,
        lastModified: node.lastModified,
        async arrayBuffer() {
          return copy.buffer;
        },
        async text() {
          return new TextDecoder().decode(copy);
        },
      };
    },
    async createWritable() {
      const chunks: Uint8Array[] = [];
      return {
        async write(data: Uint8Array | string) {
          chunks.push(typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));
        },
        async close() {
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          node.data = merged;
          node.lastModified = ++mtimeSeq;
        },
      };
    },
  });

  const makeDirHandle = (dir: MockDirNode) => ({
    kind: "directory" as const,
    async getDirectoryHandle(name: string, options?: { create?: boolean }) {
      const existing = dir.children.get(name);
      if (existing) {
        if (existing.kind !== "directory") throw new Error(`TypeMismatchError: ${name}`);
        return makeDirHandle(existing);
      }
      if (!options?.create) throw new Error(`NotFoundError: ${name}`);
      const next: MockDirNode = { kind: "directory", children: new Map() };
      dir.children.set(name, next);
      return makeDirHandle(next);
    },
    async getFileHandle(name: string, options?: { create?: boolean }) {
      const existing = dir.children.get(name);
      if (existing) {
        if (existing.kind !== "file") throw new Error(`TypeMismatchError: ${name}`);
        return makeFileHandle(existing);
      }
      if (!options?.create) throw new Error(`NotFoundError: ${name}`);
      const next: MockFileNode = { kind: "file", data: new Uint8Array(0), lastModified: ++mtimeSeq };
      dir.children.set(name, next);
      return makeFileHandle(next);
    },
    async removeEntry(name: string, options?: { recursive?: boolean }) {
      const existing = dir.children.get(name);
      if (!existing) throw new Error(`NotFoundError: ${name}`);
      if (existing.kind === "directory" && existing.children.size > 0 && !options?.recursive) {
        throw new Error(`InvalidModificationError: ${name}`);
      }
      dir.children.delete(name);
    },
    async *entries(): AsyncIterableIterator<[string, unknown]> {
      for (const [name, child] of dir.children.entries()) {
        yield [name, child.kind === "file" ? makeFileHandle(child) : makeDirHandle(child)];
      }
    },
  });

  const storage = {
    async getDirectory() {
      getDirectoryCalls++;
      return makeDirHandle(rootNode);
    },
  };

  return {
    rootNode,
    storage,
    get calls() {
      return getDirectoryCalls;
    },
  };
}

async function withMockOpfs<T>(fn: (opfs: ReturnType<typeof createMockOpfs>) => Promise<T>): Promise<T> {
  const opfs = createMockOpfs();
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevNav = (globalThis as unknown as { navigator?: Record<string, unknown> }).navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { ...(prevNav ?? {}), storage: opfs.storage },
  });
  try {
    return await fn(opfs);
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, "navigator", prevDesc);
    else delete (globalThis as unknown as { navigator?: unknown }).navigator;
  }
}

let sharedOpfsEngine: Engine | undefined;
function getOpfsEngine(): Engine {
  if (!sharedOpfsEngine) {
    sharedOpfsEngine = new Engine({ profile: {}, reset: true });
    sharedOpfsEngine.exec("CREATE DATABASE IF NOT EXISTS opfs_test");
    sharedOpfsEngine.exec(`CREATE TABLE opfs_test.items (
      id Int64,
      sym LowCardinality(String),
      side Enum8('buy' = 1, 'sell' = 2),
      val Float64,
      note Nullable(String)
    ) ENGINE = MergeTree() ORDER BY id`);
    sharedOpfsEngine.exec(`INSERT INTO opfs_test.items VALUES
      (1, 'AAPL', 'buy',  101.25, 'first'),
      (2, 'AAPL', 'sell', -0.0,   NULL),
      (3, 'MSFT', 'buy',  nan,    'nan-row'),
      (4, 'NVDA', 'buy',  800.5,  'last')`);
  }
  return sharedOpfsEngine;
}

function countingTransport(inner: Transport): { readonly transport: Transport; count: number; reset(): void } {
  const tracker = {
    count: 0,
    reset() {
      tracker.count = 0;
    },
    transport: {
      kind: inner.kind,
      probe: () => inner.probe(),
      execute: (req: TransportRequest) => {
        tracker.count++;
        return inner.execute(req);
      },
    } as Transport,
  };
  return tracker;
}

// ---------------------------------------------------------------------------
// 1. Persistent OPFS cache (§11.2, #49)
// ---------------------------------------------------------------------------

test("L10 [fixture]: persistent OPFS cache is strictly opt-in and never touches navigator.storage by default (§11.2)", async () => {
  await withMockOpfs(async (opfs) => {
    const engine = getOpfsEngine();
    const counted = countingTransport(engine.transport());
    const conn = await connect({
      url: "http://opfs-test.invalid",
      transport: counted.transport,
      databases: ["opfs_test"],
    });
    const f = conn.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    const t1 = await f.collect();
    assert.equal(t1.meta.cache, "none");
    assert.equal(opfs.calls, 0, "default connection must not touch navigator.storage");
    await conn.disconnect();
    assert.equal(opfs.calls, 0, "disconnect without persistent cache must not touch navigator.storage");
  });
});

test("L5, L6 [fixture]: persistent OPFS cache serves cold connections losslessly across collect, head, values, and describe (§11.2, #49)", async () => {
  await withMockOpfs(async (opfs) => {
    const engine = getOpfsEngine();
    const auth = { basic: { user: "alice", password: "pw" } } as const;

    // Connection 1 populates persistent OPFS cache for collect(), head(), values(), and describe().
    const c1 = countingTransport(engine.transport());
    const conn1 = await connect({
      url: "http://opfs-test.invalid",
      auth,
      transport: c1.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    const base = conn1.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    const liveTable = await base.collect();
    assert.equal(liveTable.meta.cache, "none");
    assert.equal(liveTable.numRows, 4);

    const liveHead = await base.head(2);
    assert.equal(liveHead.meta.cache, "none");
    assert.equal(liveHead.numRows, 2);
    assert.equal(liveHead.meta.complete, false);
    assert.equal(liveHead.meta.incomplete?.reason, "limit");

    const liveVals = await base.values("sym");
    assert.equal(liveVals.meta.cache, "none");
    assert.equal(liveVals.values.length, 3);

    const liveDesc = await base.describe({ columns: ["id", "val"] });
    assert.equal(liveDesc.meta.cache, "none");
    assert.equal(liveDesc.rows, 4n);
    assert.ok(c1.count >= 4);
    assert.ok(opfs.rootNode.children.has("chdf-cache-v1"));

    // Connection 2 (fresh cold memory, same endpoint & identity) must serve ALL four from OPFS with ZERO server calls!
    const c2 = countingTransport(engine.transport());
    const conn2 = await connect({
      url: "http://opfs-test.invalid",
      auth,
      transport: c2.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    // Reset count after connect() introspection so we strictly verify query execution count = 0.
    c2.reset();

    const base2 = conn2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    const persistedTable = await base2.collect();
    assert.equal(c2.count, 0, "cold collect() must hit OPFS with zero transport calls");
    assert.equal(persistedTable.meta.cache, "persistent");
    assert.equal(persistedTable.numRows, 4);
    const rows = [...persistedTable.rows()];
    assert.equal(rows[0]!["id"], 1n);
    assert.equal(rows[0]!["val"], 101.25);
    assert.equal(rows[0]!["note"], "first");
    assert.equal(Object.is(rows[1]!["val"], -0), true, "-0 must round-trip losslessly (L5)");
    assert.equal(rows[1]!["note"], null);
    assert.equal(Number.isNaN(rows[2]!["val"]), true, "NaN must round-trip losslessly (L5)");
    assert.equal(rows[3]!["id"], 4n);

    // Subsequent read on same connection promotes to memory LRU.
    const memHit = await base2.collect();
    assert.equal(memHit.meta.cache, "memory");
    assert.equal(c2.count, 0);

    // head(2) preserves L6 truncation metadata from OPFS.
    const persistedHead = await base2.head(2);
    assert.equal(c2.count, 0);
    assert.equal(persistedHead.meta.cache, "persistent");
    assert.equal(persistedHead.numRows, 2);
    assert.equal(persistedHead.meta.complete, false);
    assert.equal(persistedHead.meta.incomplete?.reason, "limit");

    // values() preserves BigInt counts from OPFS.
    const persistedVals = await base2.values("sym");
    assert.equal(c2.count, 0);
    assert.equal(persistedVals.meta.cache, "persistent");
    assert.equal(persistedVals.values[0]!.value, "AAPL");
    assert.equal(persistedVals.values[0]!.count, 2n);

    // describe() preserves BigInt rowCount and stats from OPFS.
    const persistedDesc = await base2.describe({ columns: ["id", "val"] });
    assert.equal(c2.count, 0);
    assert.equal(persistedDesc.meta.cache, "persistent");
    assert.equal(persistedDesc.rows, 4n);

    // §11.2: disconnect() wipes the persistent OPFS directory.
    await conn2.disconnect();
    assert.equal(opfs.rootNode.children.has("chdf-cache-v1"), false, "disconnect() must clear OPFS cache directory");
  });
});

test("L11 [fixture]: persistent OPFS cache wipes entries on identity change and self-heals on corrupt or expired entries (§11.2, #49)", async () => {
  await withMockOpfs(async (opfs) => {
    const engine = getOpfsEngine();

    // 1. Alice writes a cached entry to OPFS.
    const aliceConn = await connect({
      url: "http://opfs-test.invalid",
      auth: { basic: { user: "alice", password: "pw" } },
      transport: engine.transport(),
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    await aliceConn.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    const cacheDir = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(cacheDir && cacheDir.kind === "directory");
    const aliceEntryCount = [...cacheDir.children.keys()].filter((k) => k.startsWith("e_")).length;
    assert.equal(aliceEntryCount, 1);

    // 2. Bob connects with persistent: true -> identity change IMMEDIATELY wipes Alice's entries!
    const bobTracked = countingTransport(engine.transport());
    const bobConn = await connect({
      url: "http://opfs-test.invalid",
      auth: { basic: { user: "bob", password: "pw" } },
      transport: bobTracked.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    const postSwitchDir = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(postSwitchDir && postSwitchDir.kind === "directory");
    const remainingEntries = [...postSwitchDir.children.keys()].filter((k) => k.startsWith("e_"));
    assert.equal(remainingEntries.length, 0, "identity change must clear prior identity's OPFS entries");

    bobTracked.reset();
    const bobTable = await bobConn.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(bobTable.meta.cache, "none");
    assert.equal(bobTracked.count, 1);

    // 3. Corrupt Bob's stored OPFS file -> next connection self-heals cleanly without throwing.
    const bobDir = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(bobDir && bobDir.kind === "directory");
    for (const [name, node] of bobDir.children.entries()) {
      if (name.startsWith("e_") && node.kind === "file") {
        node.data = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff]);
      }
    }
    const bob2Tracked = countingTransport(engine.transport());
    const bob2 = await connect({
      url: "http://opfs-test.invalid",
      auth: { basic: { user: "bob", password: "pw" } },
      transport: bob2Tracked.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    bob2Tracked.reset();
    const healed = await bob2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(healed.meta.cache, "none", "corrupt OPFS entry must fall back to live transport");
    assert.equal(bob2Tracked.count, 1);
    assert.equal(healed.numRows, 4);

    // 4. Direct unit checks on PersistentCache: TTL expiry, byte-bounded eviction, and tagged JSON fidelity.
    const pc = new PersistentCache("unit-identity", 512);
    await pc.set("k1", { n: 1n }, new Uint8Array(120), 1000);
    const hit1 = await pc.get<{ n: bigint }>("k1", 500);
    assert.ok(hit1);
    assert.equal(hit1.meta.n, 1n);
    assert.equal(hit1.payload.byteLength, 120);
    // Expired read returns undefined and removes entry.
    assert.equal(await pc.get("k1", 1000), undefined);

    // Eviction when exceeding maxBytes.
    await pc.set("a", { idx: 1 }, new Uint8Array(180), 9999);
    await pc.set("b", { idx: 2 }, new Uint8Array(180), 9999);
    await pc.set("c", { idx: 3 }, new Uint8Array(180), 9999);
    assert.equal(await pc.get("a", 500), undefined, "oldest OPFS entry should be evicted past maxBytes");
    assert.ok(await pc.get("c", 500));

    // Lossless tagged JSON round-trip (BigInt, Date, NaN, ±Infinity, -0).
    const sample = { bi: 90071992547409931234n, dt: new Date("2025-05-01T10:00:00.000Z"), nan: Number.NaN, inf: Infinity, ninf: -Infinity, nz: -0 };
    const decoded = decodeTaggedJson<typeof sample>(encodeTaggedJson(sample));
    assert.equal(decoded.bi, sample.bi);
    assert.equal(decoded.dt.getTime(), sample.dt.getTime());
    assert.equal(Number.isNaN(decoded.nan), true);
    assert.equal(decoded.inf, Infinity);
    assert.equal(decoded.ninf, -Infinity);
    assert.equal(Object.is(decoded.nz, -0), true);

    await pc.clear();
  });
});

test("L11 [fixture]: PersistentCache hydrates #trackedSizes and oldest-first eviction order from existing OPFS entries across reloads (§11.2, decision 0134)", async () => {
  await withMockOpfs(async (opfs) => {
    // Session 1: populate two entries (k1 oldest, k2 newer) under a 520-byte budget.
    const session1 = new PersistentCache("reload-identity", 520);
    await session1.set("k1", { v: 1 }, new Uint8Array(120), 99_999);
    await session1.set("k2", { v: 2 }, new Uint8Array(120), 99_999);

    const dirNode = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(dirNode && dirNode.kind === "directory");
    const beforeFiles = [...dirNode.children.keys()].filter((k) => k.startsWith("e_"));
    assert.equal(beforeFiles.length, 2);

    // Session 2 (simulated page reload, brand-new PersistentCache instance, same identity & maxBytes):
    // Hydrates existing file sizes on startup, so adding k3 (which pushes total over 520 B) MUST evict k1 (oldest) while keeping k2 & k3!
    const session2 = new PersistentCache("reload-identity", 520);
    await session2.prepare();
    await session2.set("k3", { v: 3 }, new Uint8Array(120), 99_999);

    assert.equal(await session2.get("k1", 100), undefined, "oldest pre-reload entry must be evicted once hydrated total exceeds maxBytes");
    const hit2 = await session2.get<{ v: number }>("k2", 100);
    const hit3 = await session2.get<{ v: number }>("k3", 100);
    assert.equal(hit2?.meta.v, 2, "newer pre-reload entry k2 must survive");
    assert.equal(hit3?.meta.v, 3, "newly written entry k3 must be present");

    const afterFiles = [...dirNode.children.keys()].filter((k) => k.startsWith("e_"));
    assert.equal(afterFiles.length, 2, "OPFS directory must enforce byte cap across reload instead of growing unbounded");
    assert.ok(dirNode.children.has("identity.txt"), "identity marker must never be evicted");

    // Session 3 (reload with a tighter maxBytes cap): prepare() immediately trims excess oldest entries.
    const singleEntrySize = [...dirNode.children.entries()]
      .filter(([k]) => k.startsWith("e_"))
      .map(([, v]) => (v.kind === "file" ? v.data.byteLength : 0))[0]!;
    const session3 = new PersistentCache("reload-identity", singleEntrySize + 10);
    await session3.prepare();
    const trimmedFiles = [...dirNode.children.keys()].filter((k) => k.startsWith("e_"));
    assert.equal(trimmedFiles.length, 1, "prepare() must evict excess oldest entries when hydrated total exceeds maxBytes");
    assert.equal(await session3.get("k2", 100), undefined, "older k2 should be trimmed under tighter cap");
    assert.equal((await session3.get<{ v: number }>("k3", 100))?.meta.v, 3, "newest k3 should remain");

    await session3.clear();
  });
});

// ---------------------------------------------------------------------------
// 2. #51: `__proto__` column guard in tableRef & quoting in generated `.d.ts`
// ---------------------------------------------------------------------------

test("L2 [fixture]: tableRef refuses custom-prototype column spec from bare __proto__ and typesOf quotes __proto__ (#51)", () => {
  assert.throws(
    () => tableRef("db", "t", { __proto__: t.String } as unknown as Record<string, typeof t.String>),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && /__proto__/.test(err.message),
  );

  // Computed property key works cleanly and preserves the column.
  const ok = tableRef("db", "t", { ["__proto__"]: t.String });
  assert.deepEqual(ok.info().fields.map((f) => f.name), ["__proto__"]);

  // Generated catalog `.d.ts` quotes `__proto__` so it never emits a bare `__proto__` key.
  const dts = typesOf(
    {
      snapshotVersion: "0.5",
      catalogVersion: "v1",
      pulledAt: "2025-05-01T00:00:00Z",
      serverVersion: "26.8.0",
      dictionaries: [],
      tables: [
        {
          database: "default",
          table: "weird",
          engine: "MergeTree",
          sortingKey: [],
          primaryKey: [],
          constraints: [],
          roles: { inferred: {}, annotated: {} },
          columns: [
            { name: "__proto__", position: 1, typeText: "String", dtype: { kind: "string" }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
            { name: "normal", position: 2, typeText: "Int64", dtype: { kind: "int", bits: 64, signed: true }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          ],
        },
      ],
    },
    "WeirdCatalog",
    "@chdf/chdf",
  );
  assert.ok(dts.includes('readonly "__proto__":'), `expected quoted "__proto__" in:\n${dts}`);
  assert.ok(!dts.includes("readonly __proto__:"), "must not emit bare unquoted __proto__");
});

// ---------------------------------------------------------------------------
// 3. Hardening Package H1 (#436, decision 0141): Cross-user OPFS isolation & race fixes
// ---------------------------------------------------------------------------

test("L11 [fixture]: H1 P0-2 token auth never collides across reloads without cache.identity, explicit cache.identity persists safely, and connection headers partition OPFS (decision 0141)", async () => {
  // identityOfAuth({ token }) must never return predictable "token:1" and must produce distinct nonces.
  const idA = identityOfAuth({ token: () => "jwt-A" });
  const idB = identityOfAuth({ token: () => "jwt-B" });
  assert.notEqual(idA, "token:1");
  assert.notEqual(idB, "token:1");
  assert.notEqual(idA, idB);

  await withMockOpfs(async (opfs) => {
    const engine = getOpfsEngine();

    // 1. Token auth WITHOUT cache.identity: User A runs a cached query, then User B connects after reload -> NEVER hits User A's OPFS!
    const cA = countingTransport(engine.transport());
    const connA = await connect({
      url: "http://opfs-test.invalid",
      auth: { token: () => "jwt-user-A" },
      transport: cA.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    cA.reset();
    const resA = await connA.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(resA.meta.cache, "none");
    assert.equal(cA.count, 1);
    assert.equal(opfs.rootNode.children.has("chdf-cache-v1"), false, "unidentified token auth must not write OPFS entries");

    const cB = countingTransport(engine.transport());
    const connB = await connect({
      url: "http://opfs-test.invalid",
      auth: { token: () => "jwt-user-B" },
      transport: cB.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    cB.reset();
    const resB = await connB.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(resB.meta.cache, "none", "User B after reload must never read User A's cache");
    assert.equal(cB.count, 1);

    // 2. Token auth WITH explicit cache.identity: persists across reload for same user, wipes on user switch!
    const cId1 = countingTransport(engine.transport());
    const connId1 = await connect({
      url: "http://opfs-test.invalid",
      auth: { token: () => "jwt-user-123-v1" },
      transport: cId1.transport,
      databases: ["opfs_test"],
      cache: { persistent: true, identity: "user-123" },
    });
    await connId1.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.ok(opfs.rootNode.children.has("chdf-cache-v1"));

    const cId1Reload = countingTransport(engine.transport());
    const connId1Reload = await connect({
      url: "http://opfs-test.invalid",
      auth: { token: () => "jwt-user-123-v2" },
      transport: cId1Reload.transport,
      databases: ["opfs_test"],
      cache: { persistent: true, identity: "user-123" },
    });
    cId1Reload.reset();
    const hitSame = await connId1Reload.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(hitSame.meta.cache, "persistent");
    assert.equal(cId1Reload.count, 0);

    // Different user identity wipes prior OPFS files!
    const cId2 = countingTransport(engine.transport());
    const connId2 = await connect({
      url: "http://opfs-test.invalid",
      auth: { token: () => "jwt-user-456" },
      transport: cId2.transport,
      databases: ["opfs_test"],
      cache: { persistent: true, identity: "user-456" },
    });
    cId2.reset();
    const missOther = await connId2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(missOther.meta.cache, "none");
    assert.equal(cId2.count, 1);

    // 3. Connection-level headers partition OPFS identity seed and wipe on change!
    const connHdr1 = await connect({
      url: "http://opfs-test.invalid",
      headers: { "X-Tenant": "acme" },
      transport: engine.transport(),
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    await connHdr1.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();

    const cHdr2 = countingTransport(engine.transport());
    const connHdr2 = await connect({
      url: "http://opfs-test.invalid",
      headers: { "X-Tenant": "beta" },
      transport: cHdr2.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    cHdr2.reset();
    const missHdr = await connHdr2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();
    assert.equal(missHdr.meta.cache, "none", "different connection-level headers must wipe OPFS");
    assert.equal(cHdr2.count, 1);

    await connHdr2.disconnect();
  });
});

test("L11 [fixture]: H1 P1 PersistentCache serializes set/clear with #epoch, calls writer.abort() on failure, wipes on missing/corrupt identity.txt, and supports iterator fallbacks (decision 0141)", async () => {
  await withMockOpfs(async (opfs) => {
    // 1. Missing identity.txt with pre-existing entry files MUST wipe the directory before reading!
    const pc1 = new PersistentCache("user-alpha", 4096);
    await pc1.set("secret-k", { v: 1 }, new Uint8Array([1, 2, 3]), 99_999);
    const dirNode = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(dirNode && dirNode.kind === "directory");
    dirNode.children.delete("identity.txt"); // Simulate missing identity marker!

    const pc2 = new PersistentCache("user-alpha", 4096);
    assert.equal(await pc2.get("secret-k", 100), undefined, "missing identity.txt must wipe stale OPFS entries");
    const postWipeDir = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(postWipeDir && postWipeDir.kind === "directory");
    assert.ok(postWipeDir.children.has("identity.txt"));
    assert.equal([...postWipeDir.children.keys()].filter((k) => k.startsWith("e_")).length, 0);

    // 2. Race between in-flight set() and clear(): clear() MUST win so set() never resurrects files!
    const pcRace = new PersistentCache("race-user", 4096);
    await pcRace.prepare();
    const pSet = pcRace.set("race-k", { v: 99 }, new Uint8Array(64), 99_999);
    const pClear = pcRace.clear();
    await Promise.all([pSet, pClear]);
    assert.equal(opfs.rootNode.children.has("chdf-cache-v1"), false, "in-flight set() must not resurrect directory after clear()");
    assert.equal(await pcRace.get("race-k", 100), undefined);
  });

  // 3. writer.abort() is invoked on write failure, and directory handles without entries() work via [Symbol.asyncIterator] and values()!
  let abortCalls = 0;
  const customRoot = new Map<string, { data: Uint8Array; mtime: number }>();
  let mSeq = 1;
  let failWrite = true;
  const makeCustomFile = (name: string) => ({
    kind: "file" as const,
    name,
    async getFile() {
      const rec = customRoot.get(name)!;
      const copy = new Uint8Array(rec.data);
      return {
        size: copy.byteLength,
        lastModified: rec.mtime,
        async arrayBuffer() { return copy.buffer; },
        async text() { return new TextDecoder().decode(copy); },
      };
    },
    async createWritable() {
      return {
        async write(data: Uint8Array | string) {
          if (failWrite && name.startsWith("e_")) throw new Error("QuotaExceededError");
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
          customRoot.set(name, { data: bytes, mtime: ++mSeq });
        },
        async close() {},
        async abort() { abortCalls++; },
      };
    },
  });
  let iterMode: "symbol" | "values" = "symbol";
  const makeCustomDir = () => {
    const base = {
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        if (name !== "chdf-cache-v1") throw new Error("NotFound");
        if (!opts?.create && customRoot.size === 0) throw new Error("NotFound");
        return makeCustomDir();
      },
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        if (!customRoot.has(name)) {
          if (!opts?.create) throw new Error("NotFound");
          customRoot.set(name, { data: new Uint8Array(0), mtime: ++mSeq });
        }
        return makeCustomFile(name);
      },
      async removeEntry(name: string) {
        if (name === "chdf-cache-v1") customRoot.clear();
        else customRoot.delete(name);
      },
    };
    if (iterMode === "symbol") {
      return {
        ...base,
        async *[Symbol.asyncIterator](): AsyncIterableIterator<[string, unknown]> {
          for (const k of customRoot.keys()) yield [k, makeCustomFile(k)];
        },
      };
    }
    return {
      ...base,
      async *values(): AsyncIterableIterator<unknown> {
        for (const k of customRoot.keys()) yield makeCustomFile(k);
      },
    };
  };

  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { storage: { getDirectory: async () => makeCustomDir() } },
  });
  try {
    const pc = new PersistentCache("fallback-id", 520);
    await pc.set("fail-k", { v: 1 }, new Uint8Array(100), 99_999);
    assert.equal(abortCalls, 1, "writer.abort() must be called on write failure");

    failWrite = false;
    await pc.set("k1", { v: 1 }, new Uint8Array(120), 99_999);
    await pc.set("k2", { v: 2 }, new Uint8Array(120), 99_999);

    // Hydrate via [Symbol.asyncIterator] (no .entries())
    iterMode = "symbol";
    const pcSym = new PersistentCache("fallback-id", 520);
    await pcSym.set("k3", { v: 3 }, new Uint8Array(120), 99_999);
    assert.equal(await pcSym.get("k1", 100), undefined, "[Symbol.asyncIterator] hydration must evict oldest entry k1");
    assert.ok(await pcSym.get("k3", 100));

    // Hydrate via .values() (no .entries() or [Symbol.asyncIterator])
    iterMode = "values";
    const pcVal = new PersistentCache("fallback-id", 520);
    await pcVal.set("k4", { v: 4 }, new Uint8Array(120), 99_999);
    assert.equal(await pcVal.get("k2", 100), undefined, ".values() hydration must evict oldest entry k2");
    assert.ok(await pcVal.get("k4", 100));
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, "navigator", prevDesc);
    else delete (globalThis as unknown as { navigator?: unknown }).navigator;
  }
});

