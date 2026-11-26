// E1: the timing benchmark. One script, bundled once by run.mjs, and the same
// bytes run in Node, in headless Chromium and in headless Firefox.
//
// What is timed, each as nanoseconds per operation, at 50, 400 and 1 600 columns:
//
//   tableRef/<w>               the library's tableRef() on a ready column record: one frame and its `c`
//   verb/<verb>/<w>            one verb of the library on that frame, whole
//   chain/<w>                  ten verbs of the library, two of them schema-changing
//   sql/<w>                    for scale: compiling that chain with sql()
//   ns/<design>/fresh/<w>      the namespace alone, from a schema, nothing to reuse
//   ns/<design>/plus1/<w>      the namespace alone after a verb that added one column
//   ns/<design>/…+read3        the same, and then three columns read, as a callback would
//   ns/<design>/fresh+readAll  the same, and then every column read
//   read/<design>/<w>          one column read from a namespace whose every column was read before
//
// and for `db`, at 300 and 3 000 tables in one database:
//
//   db/eager20/<n>, db/eager100/<n>   every table a library frame of 20 or 100 columns
//   db/handles/<n>                    every table a name-only handle
//   db/proxy/<n>                      a Proxy, nothing built
//
// Method: as E7. Every task is calibrated to a batch of at least `batchMs`, which
// also warms it up; then `rounds` rounds run every task once, in an order rotated
// per round. A cell is the median round. Results go into a sink.

import { columns, makeDb, makeDesigns } from "./designs.mjs";

export const WIDTHS = [50, 400, 1600];
export const TABLES = [300, 3000];
export const DESIGNS = ["share", "copy", "getters", "proxy"];
export const VERBS = ["filter", "sortBy", "limit", "assign", "rename", "drop", "select3", "selectFn3"];

/** The verbs, as the library is called. `i` varies what a verb is given so that no call is a constant. */
export const verbs = {
  filter: (f, i) => f.filter((r) => r.col_0000.gt(i)),
  sortBy: (f) => f.sortBy("col_0002"),
  limit: (f, i) => f.limit(i & 1023),
  assign: (f, i) => f.assign((r) => ({ added: r.col_0000.add(i) })),
  rename: (f) => f.rename({ col_0002: "renamed" }),
  drop: (f) => f.drop("col_0003"),
  select3: (f) => f.select("col_0000", "col_0001", "col_0002"),
  selectFn3: (f) => f.select((r) => ({ a: r.col_0000, b: r.col_0001, c: r.col_0002 })),
};
export const PRESERVING = ["filter", "sortBy", "limit"];

export const chain = (f, i) =>
  f
    .filter((r) => r.col_0000.gt(i))
    .assign((r) => ({ added: r.col_0000.mul(r.col_0006) }))
    .filter((r) => r.added.lt(1000))
    .sortBy("col_0002")
    .rename({ col_0002: "renamed" })
    .filter((r) => r.col_0001.eq("x"))
    .sortBy({ by: "added", dir: "desc" })
    .distinct()
    .filter((r) => r.col_0012.ge(0))
    .limit(100);

/** What two frames share, by identity. */
export function sharing(before, after) {
  const names = Object.keys(after.c);
  let shared = 0;
  for (const name of names) if (after.c[name] === before.c[name]) shared++;
  return { columns: names.length, sameNamespace: after.c === before.c, sharedExpressions: shared, newExpressions: names.length - shared, colsArrayReused: after.cols === before.cols, colRecordsReused: after.cols.filter((col) => before.cols.includes(col)).length };
}

export function runBench(lib, Ex, options = {}) {
  const batchMs = options.batchMs ?? 120;
  const rounds = options.rounds ?? 9;
  const widths = options.widths ?? WIDTHS;
  const tables = options.tables ?? TABLES;
  const designs = makeDesigns(Ex);
  let sink = 0;

  const tasks = [];
  const add = (id, run) => tasks.push({ id, run, iterations: 1, samples: [] });
  const checks = {};

  for (const w of widths) {
    const record = columns(lib.t, w);
    const frame = lib.tableRef("bench", `wide_${w}`, record);
    const cols = frame.cols;
    const names = cols.map((col) => col.name);
    const plus = Object.freeze([...cols, Object.freeze({ name: "added", rt: lib.t.Float64.rt })]);
    const three = [names[0], names[1], names[2]];

    add(`tableRef/${w}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= lib.tableRef("bench", `wide_${w}`, record).cols.length;
    });
    for (const [name, verb] of Object.entries(verbs)) {
      add(`verb/${name}/${w}`, (n) => {
        for (let i = 0; i < n; i++) sink ^= verb(frame, i).cols.length;
      });
    }
    add(`chain/${w}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= chain(frame, i).cols.length;
    });
    const built = chain(frame, 1);
    add(`sql/${w}`, (n) => {
      for (let i = 0; i < n; i++) sink ^= built.sql().sql.length;
    });

    for (const design of DESIGNS) {
      const make = designs[design];
      const base = make(cols);
      const warm = make(cols);
      for (const name of names) sink ^= warm[name].grain.length;
      add(`ns/${design}/fresh/${w}`, (n) => {
        for (let i = 0; i < n; i++) sink ^= make(cols) === base ? 1 : 2;
      });
      add(`ns/${design}/plus1/${w}`, (n) => {
        for (let i = 0; i < n; i++) sink ^= make(plus, base) === base ? 1 : 2;
      });
      add(`ns/${design}/fresh+read3/${w}`, (n) => {
        for (let i = 0; i < n; i++) {
          const c = make(cols);
          sink ^= c[three[0]].grain.length + c[three[1]].grain.length + c[three[2]].grain.length;
        }
      });
      add(`ns/${design}/plus1+read3/${w}`, (n) => {
        for (let i = 0; i < n; i++) {
          const c = make(plus, base);
          sink ^= c[three[0]].grain.length + c[three[1]].grain.length + c.added.grain.length;
        }
      });
      add(`ns/${design}/fresh+readAll/${w}`, (n) => {
        for (let i = 0; i < n; i++) {
          const c = make(cols);
          for (let k = 0; k < names.length; k++) sink ^= c[names[k]].grain.length;
        }
      });
      add(`read/${design}/${w}`, (n) => {
        for (let i = 0; i < n; i++) sink ^= warm[names[i % names.length]].grain.length;
      });
    }

    // Not timed: what is shared, by identity, and that `share` here is the library's namespace.
    const mine = designs.share(cols);
    checks[w] = {
      shareIsTheLibrarys:
        Object.getPrototypeOf(mine) === null && Object.isFrozen(mine) && Object.keys(mine).join() === Object.keys(frame.c).join() && Object.keys(mine).every((k) => mine[k].rt === frame.c[k].rt && mine[k].node.name === frame.c[k].node.name),
      verbs: Object.fromEntries(Object.entries(verbs).map(([name, verb]) => [name, sharing(frame, verb(frame, 1))])),
      chain: sharing(frame, chain(frame, 1)),
    };
  }

  for (const n of tables) {
    for (const [id, kind, per] of [["eager20", "eager", 20], ["eager100", "eager", 100], ["handles", "handles", 0], ["proxy", "proxy", 20]]) {
      add(`db/${id}/${n}`, (iterations) => {
        for (let i = 0; i < iterations; i++) sink ^= makeDb(lib, n, per, kind) === null ? 1 : 2;
      });
    }
  }

  // ---- measurement -----------------------------------------------------------
  const time = (task) => {
    const started = performance.now();
    task.run(task.iterations);
    return performance.now() - started;
  };
  for (const task of tasks) {
    for (;;) {
      const ms = time(task);
      if (ms >= batchMs) break;
      task.iterations = Math.max(task.iterations * 2, Math.ceil((task.iterations * batchMs * 1.2) / Math.max(ms, 0.5)));
    }
  }
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[(i + round * 7) % tasks.length];
      task.samples.push((time(task) * 1e6) / task.iterations);
    }
  }

  const results = {};
  for (const task of tasks) {
    const s = [...task.samples].sort((a, b) => a - b);
    results[task.id] = { median: s[s.length >> 1], min: s[0], max: s[s.length - 1], iterations: task.iterations };
  }
  return { options: { batchMs, rounds, widths, tables }, checks, sink, results };
}
