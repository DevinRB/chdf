// Persistent OPFS cache tests (§11.2, #49; L5, L6, L10) and #51 (`__proto__` guard & `.d.ts` quoting).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryEvent, Transport, TransportRequest } from "../spec/contracts.ts";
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

test("L10, L11 [fixture]: CacheHandle stats/invalidate/clear, ExecOptions.cache bypass/refresh/false, detach subtraction, bounded schema/estimate caches, and OPFS warning (§11.2)", async () => {
  await withMockOpfs(async (opfs) => {
    const engine = getOpfsEngine();

    // 1. Token auth + persistent: true without cache.identity disables OPFS AND emits warning via onEvent & doctor().
    const warnEvents: QueryEvent[] = [];
    const warnConn = await connect({
      url: "http://opfs-warn-test.invalid",
      auth: { token: () => "jwt-token-secret" },
      transport: engine.transport(),
      databases: ["opfs_test"],
      cache: { persistent: true },
      onEvent: (e) => warnEvents.push(e),
    });
    assert.equal(warnConn.cache.stats().persistentEnabled, false);
    assert.ok(
      warnEvents.some((e) => e.type === "warning" && /identity/i.test(e.message ?? "")),
      "expected onEvent warning when token auth omits cache.identity with persistent: true",
    );
    const doc = await warnConn.doctor();
    assert.ok((doc.warnings ?? []).some((w) => /identity/i.test(w)), "doctor().warnings must include missing identity diagnostic");
    assert.match(doc.text, /identity/i);
    assert.equal(opfs.rootNode.children.has("chdf-cache-v1"), false);
    await warnConn.disconnect();

    // 2. CacheHandle stats/invalidate/clear, ExecOptions.cache ("bypass", false, "refresh"), detach() accounting, and bounded schema/estimate caches.
    const counted = countingTransport(engine.transport());
    const conn = await connect({
      url: "http://opfs-test.invalid",
      transport: counted.transport,
      databases: ["opfs_test"],
      cache: { persistent: true, identity: "acct-main", memoryBytes: 1024 * 1024 },
    });
    const items = conn.db["opfs_test"]!["items"]!;
    const q1 = items.filter((r) => r["sym"]!.eq("AAPL")).sortBy("id").cached("60s");
    const q2 = items.filter((r) => r["sym"]!.eq("MSFT")).sortBy("id").cached("60s");
    const q3 = items.filter((r) => r["sym"]!.eq("NVDA")).sortBy("id").cached("60s");

    assert.deepEqual(conn.cache.stats().entries, 0);
    assert.equal(conn.cache.stats().persistentEnabled, true);
    assert.equal(conn.cache.stats().hits, 0);
    assert.equal(conn.cache.stats().misses, 0);

    counted.reset();
    const r1 = await q1.collect();
    const r2 = await q2.collect();
    assert.equal(r1.meta.cache, "none");
    assert.equal(r2.meta.cache, "none");
    assert.equal(counted.count, 2);
    assert.equal(conn.cache.stats().entries, 2);
    assert.equal(conn.cache.stats().misses, 2);
    assert.equal(conn.cache.stats().hits, 0);
    const twoEntryBytes = conn.cache.stats().bytes;
    assert.ok(twoEntryBytes > 0);

    // Hit checks stats & zero transport calls.
    const r1Hit = await q1.collect();
    assert.equal(r1Hit.meta.cache, "memory");
    assert.equal(counted.count, 2);
    assert.equal(conn.cache.stats().hits, 1);

    // cache: "bypass" and cache: false skip both read AND write!
    const bypassRes = await q3.collect({ cache: "bypass" });
    const falseRes = await q3.collect({ cache: false });
    assert.equal(bypassRes.meta.cache, "none");
    assert.equal(falseRes.meta.cache, "none");
    assert.equal(counted.count, 4);
    assert.equal(conn.cache.stats().entries, 2, "bypass/false must not populate cache");

    // cache: "refresh" skips read, re-executes, AND updates memory/OPFS cache!
    const refreshed = await q1.collect({ cache: "refresh" });
    assert.equal(refreshed.meta.cache, "none");
    assert.equal(counted.count, 5);
    const r1AfterRefresh = await q1.collect();
    assert.equal(r1AfterRefresh.meta.cache, "memory");
    assert.equal(counted.count, 5);

    // Detaching cached table immediately subtracts its bytes and removes entry from MemoryCache!
    const bytesBeforeDetach = conn.cache.stats().bytes;
    assert.ok(bytesBeforeDetach > 0);
    r1AfterRefresh.detach();
    assert.ok(conn.cache.stats().bytes < bytesBeforeDetach, "detach() must immediately subtract table bytes from CacheHandle.stats()");
    assert.equal(conn.cache.stats().entries, 1, "detach() must immediately evict entry from memory cache");

    // Re-populate q1 (from OPFS or transport) then test selective invalidate({ planHash }) across BOTH memory and OPFS!
    await q1.collect();
    assert.equal(conn.cache.stats().entries, 2);
    const removed = conn.cache.invalidate({ planHash: r1.meta.planHash });
    assert.ok(removed >= 1);
    assert.equal(conn.cache.stats().entries, 1);

    // After reload with same identity, invalidated q1 misses OPFS while untouched q2 STILL hits OPFS!
    const countedReload = countingTransport(engine.transport());
    const connReload = await connect({
      url: "http://opfs-test.invalid",
      transport: countedReload.transport,
      databases: ["opfs_test"],
      cache: { persistent: true, identity: "acct-main", memoryBytes: 1024 * 1024 },
    });
    const q1Reload = connReload.db["opfs_test"]!["items"]!.filter((r) => r["sym"]!.eq("AAPL")).sortBy("id").cached("60s");
    const q2Reload = connReload.db["opfs_test"]!["items"]!.filter((r) => r["sym"]!.eq("MSFT")).sortBy("id").cached("60s");
    countedReload.reset();
    assert.equal((await q2Reload.collect()).meta.cache, "persistent");
    assert.equal((await q1Reload.collect()).meta.cache, "none", "invalidate({ planHash }) must also evict matching OPFS entry");
    assert.equal(countedReload.count, 1);
    await connReload.cache.clear();
    await connReload.disconnect();

    // Bounded schemaCache & estimateCache (max 256 entries) cleared by cache.clear() & disconnect().
    const metaConn = await connect({
      url: "http://opfs-meta-bound.invalid",
      budget: { maxScanRows: 1_000_000, guardMode: "preflight" },
      transport: {
        kind: "mock",
        probe: async () => {
          const p = await engine.transport().probe();
          return { ...p, capabilities: { ...p.capabilities, codec: "row_binary" as const } };
        },
        execute: async (req) => {
          const wireSql = "wireSql" in req.query ? req.query.wireSql : "";
          if (wireSql.startsWith("DESCRIBE")) {
            return {
              codec: "row_binary",
              batches: (async function* () {
                yield encodeEmptySchemaPayload();
              })(),
            };
          }
          if (wireSql.startsWith("EXPLAIN ESTIMATE")) {
            return {
              codec: "row_binary",
              batches: (async function* () {
                yield encodeEmptyEstimatePayload();
              })(),
            };
          }
          if (wireSql.includes("FROM `opfs_test`.`items`")) {
            return {
              codec: "row_binary",
              batches: (async function* () {
                yield new Uint8Array([1, ...encodeRbStr("id"), ...encodeRbStr("Int64")]);
              })(),
            };
          }
          return engine.transport().execute(req);
        },
      },
      databases: ["opfs_test"],
    });
    const metaItems = metaConn.db["opfs_test"]!["items"]!;
    for (let i = 0; i < 262; i++) {
      const f = metaItems.filter((r) => r["id"]!.eq(i)).select("id");
      await f.schema();
      await f.head(1);
    }
    assert.equal(metaConn.cache.stats().schemaEntries, 256, "schemaCache must be bounded at 256 entries");
    assert.equal(metaConn.cache.stats().estimateEntries, 256, "estimateCache must be bounded at 256 entries");
    await metaConn.cache.clear();
    assert.equal(metaConn.cache.stats().schemaEntries, 0);
    assert.equal(metaConn.cache.stats().estimateEntries, 0);
    await metaConn.disconnect();
    await conn.disconnect();
  });
});

function encodeRbStr(s: string): number[] {
  const b = new TextEncoder().encode(s);
  const out: number[] = [];
  let n = b.length >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return [...out, ...b];
}

function encodeEmptySchemaPayload(): Uint8Array {
  return new Uint8Array([
    2,
    ...encodeRbStr("name"), ...encodeRbStr("type"),
    ...encodeRbStr("String"), ...encodeRbStr("String"),
    ...encodeRbStr("id"), ...encodeRbStr("Int64"),
  ]);
}

function encodeEmptyEstimatePayload(): Uint8Array {
  const z = new Array(8).fill(0);
  return new Uint8Array([
    5,
    ...encodeRbStr("database"), ...encodeRbStr("table"), ...encodeRbStr("parts"), ...encodeRbStr("rows"), ...encodeRbStr("marks"),
    ...encodeRbStr("String"), ...encodeRbStr("String"), ...encodeRbStr("UInt64"), ...encodeRbStr("UInt64"), ...encodeRbStr("UInt64"),
    ...encodeRbStr("opfs_test"), ...encodeRbStr("items"), ...z, ...z, ...z,
  ]);
}

test("L5, L6, L11 [fixture]: persistent OPFS cache serves scalar(), count(), exists(), stream(), toArrow(), and budget-bounded head(n) on cold connections (#615)", async () => {
  await withMockOpfs(async () => {
    const engine = getOpfsEngine();
    const auth = { basic: { user: "alice", password: "pw" } } as const;

    // Warm OPFS from Connection 1.
    const c1 = countingTransport(engine.transport());
    const conn1 = await connect({
      url: "http://opfs615.invalid",
      auth,
      transport: c1.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    const base1 = conn1.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    assert.equal(await base1.select("val").scalar("val"), 101.25);
    assert.equal(await base1.count(), 4n);
    assert.equal(await base1.exists(), true);
    const liveArrow = await base1.toArrow();
    assert.ok(liveArrow.byteLength > 0);
    let liveStreamRows = 0;
    for await (const b of base1.stream()) liveStreamRows += b.numRows;
    assert.equal(liveStreamRows, 4);
    const liveHead2 = await base1.head(2, { budget: { maxResultRows: 2 } });
    assert.equal(liveHead2.numRows, 2);
    assert.equal(liveHead2.meta.complete, false);

    // Cold Connection 2 (fresh in-memory LRU, same endpoint + identity): ALL 6 must hit OPFS with ZERO transport calls!
    const c2 = countingTransport(engine.transport());
    const events2: QueryEvent[] = [];
    const conn2 = await connect({
      url: "http://opfs615.invalid",
      auth,
      transport: c2.transport,
      databases: ["opfs_test"],
      cache: { persistent: true },
      onEvent: (ev) => events2.push(ev),
    });
    c2.reset();
    events2.length = 0;

    const base2 = conn2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    assert.equal(await base2.select("val").scalar("val"), 101.25);
    assert.equal(await base2.count(), 4n);
    assert.equal(await base2.exists(), true);
    const persistedArrow = await base2.toArrow();
    assert.equal(persistedArrow.byteLength, liveArrow.byteLength);
    let persistedStreamRows = 0;
    let streamCacheTier: string | undefined;
    for await (const b of base2.stream()) {
      persistedStreamRows += b.numRows;
      streamCacheTier = b.meta.cache;
    }
    assert.equal(persistedStreamRows, 4);
    assert.equal(streamCacheTier, "persistent");

    // Truncated head(2) restored from OPFS (3 raw rows in payload) MUST succeed with budget.maxResultRows = 2!
    const persistedHead2 = await base2.head(2, { budget: { maxResultRows: 2 } });
    assert.equal(persistedHead2.numRows, 2);
    assert.equal(persistedHead2.meta.cache, "persistent");
    assert.equal(persistedHead2.meta.complete, false);

    assert.equal(c2.count, 0, "all 6 cold reads must hit persistent OPFS cache with zero transport calls");
    const endEvents = events2.filter((e) => e.type === "end");
    assert.equal(endEvents.length, 6);
    assert.ok(endEvents.every((e) => e.cache === "persistent"));

    await conn2.disconnect();
  });
});

test("L11 [fixture]: M-05 PersistentCache serializes concurrent identity switches without stale cross-wipes and queues expired get() eviction against concurrent set() (#656)", async () => {
  // 1. Deterministic stale-#dirPromise / concurrent identity switch test (with deferred OPFS write hook).
  await withMockOpfs(async (opfs) => {
    const alice = new PersistentCache("alice-race", 4096);
    const bob = new PersistentCache("bob-race", 4096);

    await alice.set("shared", { owner: "alice" }, new Uint8Array([1, 2, 3]), 99_999);
    // Bob switches identity -> wipes Alice and writes Bob's entry.
    await bob.set("shared", { owner: "bob" }, new Uint8Array([4, 5, 6]), 99_999);

    // Stale Alice attempts late set(), get(), invalidate(), and clear() (disconnect):
    // MUST NOT leak Bob's entry, write into Bob's directory, or cross-wipe Bob's directory!
    await alice.set("alice-late", { owner: "alice" }, new Uint8Array([9, 9]), 99_999);
    assert.equal(await alice.get("shared", 100), undefined, "superseded identity must never read active identity's entry");
    await alice.invalidate({ planHash: "any" });
    await alice.clear();

    const dir = opfs.rootNode.children.get("chdf-cache-v1");
    assert.ok(dir && dir.kind === "directory", "stale Alice clear() must NOT cross-wipe Bob's OPFS directory");
    const entryFiles = [...dir.children.keys()].filter((k) => k.startsWith("e_"));
    assert.equal(entryFiles.length, 1, "stale Alice set() must NOT write entries into Bob's directory");
    const bobHit = await bob.get<{ owner: string }>("shared", 100);
    assert.equal(bobHit?.meta.owner, "bob");
    assert.deepEqual([...bobHit!.payload], [4, 5, 6]);
    await bob.clear();
  });

  // 2. Concurrent cold initialization race + expired get() vs concurrent set() race with deterministic async gates!
  const files = new Map<string, { data: Uint8Array; mtime: number }>();
  let dirExists = false;
  let mSeq = 1;
  let onIdWritePause: { hit: () => void; wait: Promise<void> } | undefined;
  let onEntryReadPause: { hit: () => void; wait: Promise<void> } | undefined;

  const makeFile = (name: string) => ({
    kind: "file" as const,
    name,
    async getFile() {
      const rec = files.get(name);
      if (!rec) throw new Error(`NotFoundError: ${name}`);
      const copy = new Uint8Array(rec.data);
      return {
        size: copy.byteLength,
        lastModified: rec.mtime,
        async arrayBuffer() {
          if (name.startsWith("e_") && onEntryReadPause) {
            const gate = onEntryReadPause;
            onEntryReadPause = undefined;
            gate.hit();
            await gate.wait;
          }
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
          if (name === "identity.txt" && onIdWritePause) {
            const gate = onIdWritePause;
            onIdWritePause = undefined;
            gate.hit();
            await gate.wait;
          }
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
          files.set(name, { data: merged, mtime: ++mSeq });
        },
        async abort() {},
      };
    },
  });

  const makeDir = () => ({
    kind: "directory" as const,
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      if (name !== "chdf-cache-v1") throw new Error("NotFoundError");
      if (!dirExists) {
        if (!opts?.create) throw new Error("NotFoundError");
        dirExists = true;
      }
      return makeDir();
    },
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!opts?.create) throw new Error("NotFoundError");
        files.set(name, { data: new Uint8Array(0), mtime: ++mSeq });
      }
      return makeFile(name);
    },
    async removeEntry(name: string) {
      if (name === "chdf-cache-v1") {
        dirExists = false;
        files.clear();
      } else {
        files.delete(name);
      }
    },
    async *entries(): AsyncIterableIterator<[string, unknown]> {
      for (const k of files.keys()) yield [k, makeFile(k)];
    },
  });

  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { storage: { getDirectory: async () => makeDir() } },
  });
  try {
    // 2a. Pause Alice mid-way through identity.txt write while Bob switches identity and Alice queues a second write.
    let releaseIdWrite!: () => void;
    let idWriteHit!: () => void;
    const idWriteHitPromise = new Promise<void>((r) => {
      idWriteHit = r;
    });
    onIdWritePause = {
      hit: idWriteHit,
      wait: new Promise<void>((r) => {
        releaseIdWrite = r;
      }),
    };

    const alice2 = new PersistentCache("alice-concurrent", 4096);
    const bob2 = new PersistentCache("bob-concurrent", 4096);
    const pAlice1 = alice2.set("k-alice", { who: "a1" }, new Uint8Array([1]), 99_999);
    await idWriteHitPromise;
    const pBob = bob2.set("k-bob", { who: "b1" }, new Uint8Array([2, 3]), 99_999);
    const pAlice2 = alice2.set("k-alice-2", { who: "a2" }, new Uint8Array([4]), 99_999);
    releaseIdWrite();
    await Promise.all([pAlice1, pBob, pAlice2]);

    assert.equal(await alice2.get("k-alice", 100), undefined);
    assert.equal(await alice2.get("k-alice-2", 100), undefined);
    assert.equal(await alice2.get("k-bob", 100), undefined);
    const bobRead = await bob2.get<{ who: string }>("k-bob", 100);
    assert.equal(bobRead?.meta.who, "b1");
    assert.deepEqual([...bobRead!.payload], [2, 3]);
    assert.equal([...files.keys()].filter((k) => k.startsWith("e_")).length, 1, "only Bob's entry must remain");

    // 2b. Expired get() pauses mid-read while concurrent set() writes a fresh value for the SAME key!
    // Eviction MUST be serialized so the expired get() never deletes the freshly written entry!
    await bob2.set("hot-key", { gen: 1 }, new Uint8Array([1, 1]), 1000);
    let releaseRead!: () => void;
    let readHit!: () => void;
    const readHitPromise = new Promise<void>((r) => {
      readHit = r;
    });
    onEntryReadPause = {
      hit: readHit,
      wait: new Promise<void>((r) => {
        releaseRead = r;
      }),
    };

    const pExpiredGet = bob2.get<{ gen: number }>("hot-key", 2000);
    await readHitPromise;
    const pFreshSet = bob2.set("hot-key", { gen: 2 }, new Uint8Array([7, 8, 9]), 99_999);
    releaseRead();
    const [expiredRes] = await Promise.all([pExpiredGet, pFreshSet]);
    assert.equal(expiredRes, undefined, "expired get() must return undefined");

    const afterRace = await bob2.get<{ gen: number }>("hot-key", 2000);
    assert.ok(afterRace, "fresh set() must survive concurrent expired get() eviction");
    assert.equal(afterRace.meta.gen, 2);
    assert.deepEqual([...afterRace.payload], [7, 8, 9]);
    await bob2.clear();
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, "navigator", prevDesc);
    else delete (globalThis as unknown as { navigator?: unknown }).navigator;
  }
});

test("§9.7, §11.2, L6 [fixture]: M-06 detaching a persistent-promoted Table does not break peer MemoryCache hits (#656)", async () => {
  await withMockOpfs(async () => {
    const engine = getOpfsEngine();
    const auth = { basic: { user: "carol", password: "pw" } } as const;
    const conn1 = await connect({
      url: "http://opfs-m06.invalid",
      auth,
      transport: engine.transport(),
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    await conn1.db["opfs_test"]!["items"]!.sortBy("id").cached("60s").collect();

    const conn2 = await connect({
      url: "http://opfs-m06.invalid",
      auth,
      transport: engine.transport(),
      databases: ["opfs_test"],
      cache: { persistent: true },
    });
    const q = conn2.db["opfs_test"]!["items"]!.sortBy("id").cached("60s");
    const tPersistent = await q.collect();
    const tMem = await q.collect();
    assert.equal(tPersistent.meta.cache, "persistent");
    assert.equal(tMem.meta.cache, "memory");

    const bufs = tPersistent.detach();
    structuredClone(bufs, { transfer: [...bufs] });
    assert.throws(() => tPersistent.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
    assert.equal(tMem.numRows, 4);
    assert.deepEqual(tMem.col("id").toArray(), [1n, 2n, 3n, 4n]);

    await conn2.disconnect();
    await conn1.disconnect();
  });
});

