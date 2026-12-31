# Sealed JSON/NDJSON REST, Keyset Cursors, Streaming & React Adapters

Zero-dependency keyset cursor pagination, sealed JSON/NDJSON content negotiation, incremental `RowBinary` streaming, and framework-agnostic React / TanStack Query / SWR / Suspense adapters (`@chdf/chdf/sealed` + `@chdf/chdf/react`).

## What this example demonstrates

1. **Parameterized keyset cursors (`Frame.after`, `encodeCursor`, `decodeCursor`, `Table.nextCursor`):** Compiles a sorted `.after({ seq: param.optional(...), event_id: param.optional(...) })` frame into standard S2-safe filter + sort SQL that freezes cleanly in `seal()`.
2. **Sealed REST JSON & NDJSON negotiation (`createSealedHandler`):** Serves the exact same sealed endpoint as:
   - Lossless JSON (`Accept: application/json` or `?format=json`) with `UInt64` / `Decimal` strings and `Vary: Accept`
   - Streaming NDJSON (`Accept: application/x-ndjson` or `?format=ndjson`)
   - Compact `RowBinaryWithNamesAndTypes` for `createSealedClient()`
3. **Incremental RowBinary streaming (`SealedClient.stream()`):** Yields `Table` chunks progressively as network chunks arrive.
4. **Zero-dependency React / TanStack Query / SWR descriptors (`@chdf/chdf/react`):**
   - `sealedQueryKey()` — deterministic JSON-safe cache keys (normalizing `bigint` / `Date`)
   - `sealedQueryOptions()` — drop-in descriptor for TanStack Query v5 `useQuery()` and SWR
   - `sealedInfiniteQueryOptions()` — cursor pagination using `table.nextCursor(...)` + `decodeCursor()`
   - `createSealedResource()` — lazy L10-pure resource for React 19 `use()` / `<Suspense>`

## Run offline (Node 22.18+)

Zero React, zero ClickHouse server, and zero external dependencies required:

```bash
node index.ts
```

## Wiring into TanStack Query v5 (in a React app)

```tsx
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { sealedInfiniteQueryOptions, sealedQueryOptions } from "@chdf/chdf/react";

const summary = useQuery(sealedQueryOptions(client, "eventsSummary", undefined, { staleTime: 30_000 }));
const feed = useInfiniteQuery(
  sealedInfiniteQueryOptions(client, "eventsPage", {
    cursorKeys: ["seq", "event_id"],
    mapCursorParams: (token) => {
      if (!token) return undefined;
      const c = decodeCursor(token);
      return { after_seq: c["seq"], after_id: c["event_id"] };
    },
  }),
);
```
