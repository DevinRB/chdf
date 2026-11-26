// E1: four ways to build a column namespace, and three ways to build `db`.
//
// `share` is a copy of `namespace()` in src/frame.ts as this experiment left it, kept here so
// that it can be timed alone and beside the alternatives. bench.mjs checks that
// it and the library produce the same thing. The other three are the designs the
// measurement has to be able to prefer:
//
//   copy     frozen own data properties, every expression rebuilt at every
//            schema-changing verb. What §5.1's sharing is supposed to beat.
//   getters  frozen own accessor properties that build the expression on first
//            read. The "pure getters" of O-1. A verb copies the descriptors of
//            the columns it did not change, so those share one memo.
//   proxy    a Proxy over an empty frozen object. Building one is constant work;
//            the first read builds an index of names, and each read its expression.
//            Nothing is an own property of anything.
//
// Every design takes an optional `probe`, a record of counters, and counts on it
// each time code of the namespace runs: a getter, a trap, or an expression being
// built. That is how completion is shown to have no side effects, and how the
// probe is shown to be able to see one.

export const newProbe = () => ({ made: 0, getter: 0, get: 0, has: 0, ownKeys: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, other: 0 });

export function makeDesigns(Ex) {
  const ref = (col, probe) => {
    if (probe) probe.made++;
    return new Ex(Object.freeze({ kind: "col", name: col.name }), "row", col.rt);
  };

  /** src/frame.ts, as it is. */
  function share(cols, reuse, probe) {
    const c = Object.create(null);
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      if (col.name in c) throw new Error(`The result names ${JSON.stringify(col.name)} twice.`);
      const before = reuse?.[col.name];
      c[col.name] = before && before.rt === col.rt && before.node.kind === "col" ? before : ref(col, probe);
    }
    return Object.freeze(c);
  }

  function copy(cols, _reuse, probe) {
    const c = Object.create(null);
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      if (col.name in c) throw new Error(`The result names ${JSON.stringify(col.name)} twice.`);
      c[col.name] = ref(col, probe);
    }
    return Object.freeze(c);
  }

  // The schema a getter namespace was built from, so that a later verb can tell
  // an unchanged column without running its getter.
  const schemaOf = new WeakMap();

  function getters(cols, reuse, probe) {
    const c = Object.create(null);
    const before = reuse ? schemaOf.get(reuse) : undefined;
    const types = new Map();
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      if (types.has(col.name)) throw new Error(`The result names ${JSON.stringify(col.name)} twice.`);
      types.set(col.name, col.rt);
      if (before !== undefined && before.get(col.name) === col.rt) {
        Object.defineProperty(c, col.name, Object.getOwnPropertyDescriptor(reuse, col.name));
        continue;
      }
      let made;
      Object.defineProperty(c, col.name, {
        enumerable: true,
        get() {
          if (probe) probe.getter++;
          return (made ??= ref(col, probe));
        },
      });
    }
    schemaOf.set(c, types);
    return Object.freeze(c);
  }

  const EMPTY = Object.freeze(Object.create(null));
  const stateOf = new WeakMap();

  // As lazy as it can be made: building one is constant work, and the first read pays for the
  // index of names. (A duplicate name would be found there too; nothing here looks for one.)
  function proxy(cols, reuse, probe) {
    const before = reuse ? stateOf.get(reuse) : undefined;
    let byName;
    const made = new Map();
    const index = () => {
      byName = new Map();
      for (let i = 0; i < cols.length; i++) byName.set(cols[i].name, cols[i]);
      return byName;
    };
    const read = (name) => {
      const col = (byName ?? index()).get(name);
      if (col === undefined) return undefined;
      let ex = made.get(name);
      if (ex === undefined) {
        ex = before?.type(name) === col.rt ? before.read(name) : ref(col, probe);
        made.set(name, ex);
      }
      return ex;
    };
    const type = (name) => (byName ?? index()).get(name)?.rt;
    const count = (trap) => {
      if (probe) probe[trap]++;
    };
    const p = new Proxy(EMPTY, {
      get: (_, key) => (count("get"), typeof key === "string" ? read(key) : undefined),
      // The target is frozen and empty, so the invariants of a Proxy forbid reporting any key
      // as present: `has` may not say yes and `ownKeys` must return exactly the target's keys,
      // which are none. A Proxy over an extensible target could list names (`proxyListing`
      // below), and then it is not frozen (L2).
      has: () => (count("has"), false),
      ownKeys: () => (count("ownKeys"), []),
      getOwnPropertyDescriptor: () => (count("getOwnPropertyDescriptor"), undefined),
      getPrototypeOf: () => (count("getPrototypeOf"), null),
      set: () => (count("other"), false),
      defineProperty: () => (count("other"), false),
      deleteProperty: () => (count("other"), false),
    });
    stateOf.set(p, { read, type });
    return p;
  }

  /**
   * A Proxy that does list its names, which means an extensible target and so not a frozen
   * object. It exists to find out what a completer does with one.
   */
  function proxyListing(cols, _reuse, probe) {
    const byName = new Map();
    for (const col of cols) byName.set(col.name, col);
    const made = new Map();
    const names = cols.map((col) => col.name);
    const count = (trap) => {
      if (probe) probe[trap]++;
    };
    const read = (name) => {
      const col = byName.get(name);
      if (col === undefined) return undefined;
      let ex = made.get(name);
      if (ex === undefined) made.set(name, (ex = ref(col, probe)));
      return ex;
    };
    return new Proxy(Object.create(null), {
      get: (_, key) => (count("get"), typeof key === "string" ? read(key) : undefined),
      has: (_, key) => (count("has"), typeof key === "string" && byName.has(key)),
      ownKeys: () => (count("ownKeys"), names),
      getOwnPropertyDescriptor: (_, key) => (count("getOwnPropertyDescriptor"), typeof key === "string" && byName.has(key) ? { value: read(key), writable: false, enumerable: true, configurable: true } : undefined),
      getPrototypeOf: () => (count("getPrototypeOf"), null),
      set: () => (count("other"), false),
      defineProperty: () => (count("other"), false),
      deleteProperty: () => (count("other"), false),
    });
  }

  return { share, copy, getters, proxy, proxyListing };
}

/** `width` columns of mixed types, named so that they sort in order. `special` adds the names of law L2. */
export function columns(t, width, special = false) {
  const types = [t.Float64, t.String, t.UInt32, t.DateTime64(3, "UTC"), t.Int64, t.Bool];
  const out = {};
  const odd = special ? ["constructor", "__proto__", "then", "ts", "c", "filter", "http.route", "2024"] : [];
  // `2024` is defined first here, and still enumerates first: integer-like keys always do.
  for (const name of odd) Object.defineProperty(out, name, { value: t.String, enumerable: true, writable: true, configurable: true });
  for (let i = 0; i < width - odd.length; i++) out[`col_${String(i).padStart(4, "0")}`] = types[i % types.length];
  return out;
}

/**
 * `db`, as spec §4.1 and the contracts describe it and as nothing in src/ builds yet: a frozen
 * null-prototype object of databases, each a frozen null-prototype object of tables.
 *
 *   eager     every table is a frame from the library's own `tableRef`: the eager scope
 *   handles   every table is a name-only handle with an empty `c`: outside the eager scope
 *   proxy     `db` and each database are Proxies that build a frame on first read
 */
export function makeDb(lib, tables, columnsPerTable, kind, probe, databases = 1) {
  const schema = columns(lib.t, columnsPerTable);
  const tableName = (i) => `table_${String(i).padStart(4, "0")}`;
  const dbName = (d) => `db_${String(d).padStart(2, "0")}`;
  const perDb = Math.ceil(tables / databases);
  const noColumns = Object.freeze(Object.create(null));
  const build = (database, table) =>
    kind === "handles" ? Object.freeze({ database, table, c: noColumns }) : lib.tableRef(database, table, schema);
  if (kind === "proxy") {
    const count = (trap) => {
      if (probe) probe[trap]++;
    };
    const lazy = (names, make) => {
      const made = new Map();
      const set = new Set(names);
      return new Proxy(Object.create(null), {
        get: (_, key) => {
          count("get");
          if (typeof key !== "string" || !set.has(key)) return undefined;
          let value = made.get(key);
          if (value === undefined) {
            if (probe) probe.made++;
            made.set(key, (value = make(key)));
          }
          return value;
        },
        has: (_, key) => (count("has"), typeof key === "string" && set.has(key)),
        ownKeys: () => (count("ownKeys"), names),
        getOwnPropertyDescriptor(_, key) {
          count("getOwnPropertyDescriptor");
          return typeof key === "string" && set.has(key) ? { value: this.get(_, key), writable: false, enumerable: true, configurable: true } : undefined;
        },
        getPrototypeOf: () => (count("getPrototypeOf"), null),
      });
    };
    const dbs = Array.from({ length: databases }, (_, d) => dbName(d));
    return lazy(dbs, (database) => {
      const d = dbs.indexOf(database);
      const names = [];
      for (let i = d * perDb; i < Math.min(tables, (d + 1) * perDb); i++) names.push(tableName(i));
      return lazy(names, (table) => build(database, table));
    });
  }
  const db = Object.create(null);
  for (let d = 0; d < databases; d++) {
    const one = Object.create(null);
    for (let i = d * perDb; i < Math.min(tables, (d + 1) * perDb); i++) one[tableName(i)] = build(dbName(d), tableName(i));
    db[dbName(d)] = Object.freeze(one);
  }
  return Object.freeze(db);
}
