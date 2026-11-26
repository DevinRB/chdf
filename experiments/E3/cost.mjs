// E3: what each way of closing a gap costs the server and the wire, on one larger result.
//
//   node experiments/E3/cost.mjs        # about a minute; writes results/cost.json
//
// 2 000 000 rows of (UInt64, String, Float64). Memory is the server's own figure
// (memory_usage in system.query_log), which does not depend on this machine's load.
// The two times are wall-clock on a shared machine and are there for their order of
// magnitude only: the median of three runs.

import { rawRequest, SERVERS } from "./wire.mjs";
import { FORMATS, FRAMING } from "./detect.mjs";
import { machine, save } from "../lib/ch.mjs";

const ROWS = 2_000_000;
const T = `SELECT number AS n, toString(cityHash64(number)) AS s, number / 7 AS f FROM numbers(${ROWS})`;
const WAYS = {
  "streamed, as §9.3 prefers": { sql: T, params: {} },
  "wait_end_of_query=1": { sql: T, params: { wait_end_of_query: 1 } },
  "a count column: count() OVER ()": { sql: `SELECT *, count() OVER () AS _n FROM (${T})`, params: {} },
  [`framing_output_format=${FRAMING}`]: { sql: T, params: { framing_output_format: FRAMING } },
};
const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const qs = (params) => Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

const out = { machine: machine(), rows: ROWS, runs: [] };
for (const server of SERVERS.filter((s) => s.id !== "older"))
  for (const codec of ["arrow", "rowbinary"])
    for (const [way, { sql, params }] of Object.entries(WAYS)) {
      const first = [];
      const total = [];
      const memory = [];
      let wire = 0;
      let status = 0;
      for (let i = 0; i < 3; i++) {
        const queryId = `e3cost-${process.pid}-${server.id}-${codec}-${Object.keys(WAYS).indexOf(way)}-${i}`;
        const r = await rawRequest({ port: server.port, path: `/?${qs({ query_id: queryId, max_threads: 1, ...(codec === "arrow" ? { output_format_arrow_compression_method: "none" } : {}), ...params })}`, body: `${sql} FORMAT ${FORMATS[codec]}` });
        status = r.status;
        wire = r.body.length;
        first.push(r.headersAtMs);
        total.push(r.endAtMs);
        await rawRequest({ port: server.port, path: "/", body: "SYSTEM FLUSH LOGS" });
        const log = await rawRequest({ port: server.port, path: "/", body: `SELECT memory_usage FROM system.query_log WHERE query_id = '${queryId}' AND type = 'QueryFinish' AND event_date >= yesterday() FORMAT TabSeparated` });
        memory.push(Number(log.body.toString().trim()));
      }
      const run = { server: server.id, codec, way, status, wireBytes: wire, serverMemoryBytes: median(memory), msToHeaders: Math.round(median(first)), msToEnd: Math.round(median(total)) };
      out.runs.push(run);
      console.log(JSON.stringify(run));
    }
save(new URL("./results/cost.json", import.meta.url).pathname, out);
