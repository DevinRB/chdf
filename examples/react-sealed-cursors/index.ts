import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, param, t, tableRef } from "@chdf/chdf";
import { seal } from "@chdf/chdf/seal";
import { createSealedClient, createSealedHandler, decodeCursor, encodeCursor } from "@chdf/chdf/sealed";
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
} from "@chdf/chdf/react";

/**
 * End-to-end sealed cursor pagination, JSON/NDJSON REST negotiation, incremental
 * RowBinary streaming, and zero-dependency `@chdf/chdf/react` adapters.
 */
const eventsTable = tableRef("analytics", "events", {
  seq: t.UInt64,
  event_id: t.UInt64,
  kind: t.String,
});

// 1. Parameterized `.after(...)` compiles to standard filter+sort SQL and seals cleanly (S26).
export const eventsPage = eventsTable
  .select("seq", "event_id", "kind")
  .sortBy("seq", "event_id")
  .after({
    seq: param.optional("after_seq", t.UInt64),
    event_id: param.optional("after_id", t.UInt64),
  })
  .limit(2);

export const eventsSummary = eventsTable
  .groupBy("kind")
  .agg(() => ({ total: count() }))
  .sortBy("kind")
  .cached("60s");

export const sealedBundle = seal(
  { eventsPage, eventsSummary },
  { target: "endpoints", format: "row_binary" },
);

// --- Tiny offline RowBinaryWithNamesAndTypes encoder for zero-server runnable demo ---
interface DemoEventRow {
  readonly seq: bigint;
  readonly event_id: bigint;
  readonly kind: string;
}

const DEMO_EVENTS: readonly DemoEventRow[] = [
  { seq: 100n, event_id: 9007199254740993n, kind: "signup" },
  { seq: 100n, event_id: 9007199254740994n, kind: "click" },
  { seq: 101n, event_id: 9007199254740995n, kind: "purchase" },
  { seq: 102n, event_id: 9007199254740996n, kind: "click" },
];

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}

function encodeRbString(s: string): number[] {
  const bytes = new TextEncoder().encode(s);
  return [...encodeVarint(bytes.length), ...bytes];
}

function encodeUInt64Le(v: bigint): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, v, true);
  return [...new Uint8Array(buf)];
}

function streamEventRowsAsRowBinary(rows: readonly DemoEventRow[]): ReadableStream<Uint8Array> {
  const header = new Uint8Array([
    ...encodeVarint(3),
    ...encodeRbString("seq"),
    ...encodeRbString("event_id"),
    ...encodeRbString("kind"),
    ...encodeRbString("UInt64"),
    ...encodeRbString("UInt64"),
    ...encodeRbString("String"),
  ]);
  const chunks = rows.map(
    (r) => new Uint8Array([...encodeUInt64Le(r.seq), ...encodeUInt64Le(r.event_id), ...encodeRbString(r.kind)]),
  );
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(header);
      for (const chunk of chunks) ctrl.enqueue(chunk);
      ctrl.close();
    },
  });
}

function streamSummaryAsRowBinary(): ReadableStream<Uint8Array> {
  const counts = new Map<string, bigint>();
  for (const row of DEMO_EVENTS) {
    counts.set(row.kind, (counts.get(row.kind) ?? 0n) + 1n);
  }
  const entries = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const header = new Uint8Array([
    ...encodeVarint(2),
    ...encodeRbString("kind"),
    ...encodeRbString("total"),
    ...encodeRbString("String"),
    ...encodeRbString("UInt64"),
  ]);
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(header);
      for (const [kind, total] of entries) {
        ctrl.enqueue(new Uint8Array([...encodeRbString(kind), ...encodeUInt64Le(total)]));
      }
      ctrl.close();
    },
  });
}

function createOfflineUpstreamFetch(): typeof globalThis.fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes("GROUP BY")) {
      return new Response(streamSummaryAsRowBinary(), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
      });
    }
    const rawSeq = reqUrl.searchParams.get("param_after_seq");
    const rawId = reqUrl.searchParams.get("param_after_id");
    const filtered =
      rawSeq !== null && rawId !== null
        ? DEMO_EVENTS.filter((r) => {
            const afterSeq = BigInt(rawSeq);
            const afterId = BigInt(rawId);
            return r.seq > afterSeq || (r.seq === afterSeq && r.event_id > afterId);
          })
        : DEMO_EVENTS;
    return new Response(streamEventRowsAsRowBinary(filtered.slice(0, 2)), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-clickhouse-format": "RowBinaryWithNamesAndTypes" },
    });
  };
}

export async function runOfflineDemo() {
  // Print the parameterized cursor SQL compiled offline.
  const preview = eventsPage.bind({ after_seq: 100n, after_id: 9007199254740994n }).sql();
  console.log("-- Parameterized .after(cursor) SQL:\n");
  console.log(preview.format());

  // Lossless cursor token round-trip (preserves UInt64 bigints beyond Number.MAX_SAFE_INTEGER).
  const sampleToken = encodeCursor({ seq: 100n, event_id: 9007199254740994n });
  const roundTripped = decodeCursor(sampleToken);
  console.log(`\n-- Cursor token: ${sampleToken}`);
  console.log(`-- Decoded seq=${String(roundTripped["seq"])}, event_id=${String(roundTripped["event_id"])}`);

  // 2. Stand up the zero-dependency Web-Fetch sealed gateway.
  const handler = createSealedHandler(sealedBundle.endpoints!, {
    url: "https://clickhouse.internal",
    fetch: createOfflineUpstreamFetch(),
    arrow: false,
    cacheableGet: true,
    cache: true,
  });

  // 3. Direct REST JSON & streaming NDJSON content negotiation (`Accept` / `?format=`).
  const pageRoute = sealedBundle.endpoints!.find((ep) => ep.alias === "eventsPage")!.route;
  const jsonResp = await handler(
    new Request(`https://api.example.com${pageRoute}`, {
      method: "GET",
      headers: { accept: "application/json" },
    }),
  );
  const jsonPayload = (await jsonResp.json()) as { rowCount: number; rows: readonly Record<string, unknown>[] };
  console.log(`\n-- REST JSON (${jsonResp.headers.get("content-type")}, Vary: ${jsonResp.headers.get("vary")}):`);
  console.log(`   rowCount=${jsonPayload.rowCount}, first event_id=${String(jsonPayload.rows[0]?.["event_id"])}`);

  const ndjsonResp = await handler(
    new Request(`https://api.example.com${pageRoute}?format=ndjson`, { method: "GET" }),
  );
  const ndjsonLines = (await ndjsonResp.text()).trim().split("\n");
  console.log(`-- REST NDJSON (${ndjsonResp.headers.get("content-type")}): ${ndjsonLines.length} lines`);

  // 4. Create compiler-free SealedClient routed through the gateway handler.
  const client = createSealedClient(sealedBundle.manifest, {
    url: "https://api.example.com",
    fetch: (input, init) => handler(new Request(input, init)),
  });

  // 5. Incremental RowBinary streaming via `client.stream()`.
  let streamedChunks = 0;
  let streamedRows = 0;
  for await (const chunk of client.stream("eventsPage")) {
    streamedChunks++;
    streamedRows += chunk.numRows;
  }
  console.log(`-- client.stream() yielded ${streamedRows} rows across ${streamedChunks} incremental RowBinary chunk(s)`);

  // 6. `@chdf/chdf/react` structural descriptors (TanStack Query v5 / SWR / React 19 `use()`).
  const summaryKey = sealedQueryKey("eventsSummary");
  const summaryOpts = sealedQueryOptions(client, "eventsSummary", undefined, { staleTime: 30_000 });
  const summaryTable = await summaryOpts.queryFn();
  console.log(`\n-- sealedQueryKey: ${JSON.stringify(summaryKey)}`);
  summaryTable.show();

  const infiniteOpts = sealedInfiniteQueryOptions(client, "eventsPage", {
    cursorKeys: ["seq", "event_id"],
    mapCursorParams: (token) => {
      if (!token) return undefined;
      const decoded = decodeCursor(token);
      return { after_seq: decoded["seq"]!, after_id: decoded["event_id"]! };
    },
  });

  let pageParam = infiniteOpts.initialPageParam;
  let pageNum = 0;
  while (true) {
    const page = await infiniteOpts.queryFn({ pageParam });
    if (page.numRows === 0) break;
    pageNum++;
    console.log(`\n-- Infinite page ${pageNum} (nextCursor=${infiniteOpts.getNextPageParam(page) ?? "null"}):`);
    page.show();
    const next = infiniteOpts.getNextPageParam(page);
    if (!next) break;
    pageParam = next;
  }

  // Lazy Suspense / React 19 `use()` resource (zero I/O until `.preload()` / `.promise` / `.read()`).
  const resource = createSealedResource(client, "eventsSummary");
  await resource.preload();
  console.log(`\n-- createSealedResource status after preload: ${resource.status()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runOfflineDemo();
}
