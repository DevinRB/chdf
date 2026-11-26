// E1: the objects a completer is asked about, and the instruments that say what
// completing them did. Bundled by common.mjs, so every runtime gets the same ones.
//
//   f<w>    a frame of w columns from the library's tableRef; eight of the columns
//           are the names of law L2: constructor, __proto__, then, ts, c, filter,
//           http.route, 2024
//   c<w>    its column namespace: the design under test
//   g<w>    the same columns as frozen own getters   (designs.mjs)
//   p<w>    the same columns as a frozen Proxy       (designs.mjs)
//   pl<w>   the same columns as a Proxy that lists its keys, and so is not frozen
//   db<n>   `db` with n tables of 20 columns in one database, every table a library frame.
//           Built here, as spec §4.1 describes it: src/ has no catalog yet.
//   pdb<n>  the same as Proxies that build a table on first read
//
// Instruments:
//
//   probes  per g, p, pl and pdb subject: how often a getter or a trap ran, and how many
//           expressions or tables were built
//   env     how often the page's ways out were called: fetch, XMLHttpRequest, WebSocket,
//           sendBeacon; and the clock, randomness and timers of law L10
//   state   per c and db subject: still frozen, still without a prototype, every property
//           still a data property, and every value still the object it was

import { TABLES, WIDTHS } from "./bench.mjs";
import { columns, makeDb, makeDesigns, newProbe } from "./designs.mjs";

export const L2_NAMES = ["constructor", "__proto__", "then", "ts", "c", "filter", "http.route", "2024"];

export function subjects(lib, Ex, global = globalThis) {
  const designs = makeDesigns(Ex);
  const values = {};
  const probes = {};
  const names = {};
  for (const w of WIDTHS) {
    const frame = lib.tableRef("bench", `wide_${w}`, columns(lib.t, w, true));
    const all = frame.cols.map((col) => col.name);
    values[`f${w}`] = frame;
    values[`c${w}`] = frame.c;
    values[`g${w}`] = designs.getters(frame.cols, undefined, (probes[`g${w}`] = newProbe()));
    values[`p${w}`] = designs.proxy(frame.cols, undefined, (probes[`p${w}`] = newProbe()));
    values[`pl${w}`] = designs.proxyListing(frame.cols, undefined, (probes[`pl${w}`] = newProbe()));
    for (const id of ["c", "g", "p", "pl"]) names[`${id}${w}`] = all;
  }
  for (const n of TABLES) {
    values[`db${n}`] = makeDb(lib, n, 20, "eager");
    values[`pdb${n}`] = makeDb(lib, n, 20, "proxy", (probes[`pdb${n}`] = newProbe()));
    names[`db${n}.db_00`] = names[`pdb${n}.db_00`] = Object.keys(values[`db${n}`].db_00);
  }

  // ---- the ways out -------------------------------------------------------------
  const env = { fetch: 0, xhr: 0, webSocket: 0, beacon: 0, clock: 0, random: 0, timer: 0 };
  const wrap = (owner, key, counter) => {
    const original = owner?.[key];
    if (typeof original !== "function") return;
    try {
      const counted = function (...args) {
        env[counter]++;
        return new.target ? Reflect.construct(original, args, new.target) : Reflect.apply(original, this, args);
      };
      if (original.prototype) counted.prototype = original.prototype;
      owner[key] = counted;
    } catch {
      // A runtime that will not let it be replaced.
    }
  };
  wrap(global, "fetch", "fetch");
  wrap(global.XMLHttpRequest?.prototype, "open", "xhr");
  wrap(global, "WebSocket", "webSocket");
  wrap(global.navigator, "sendBeacon", "beacon");
  wrap(global.Date, "now", "clock");
  wrap(global.Math, "random", "random");
  wrap(global, "setTimeout", "timer");
  wrap(global, "setInterval", "timer");

  // ---- the state of the plain namespaces ------------------------------------------
  const plain = {};
  for (const w of WIDTHS) plain[`c${w}`] = values[`c${w}`];
  for (const n of TABLES) {
    plain[`db${n}`] = values[`db${n}`];
    plain[`db${n}.db_00`] = values[`db${n}`].db_00;
    plain[`db${n}.db_00.table_0001.c`] = values[`db${n}`].db_00.table_0001.c;
  }
  const original = {};
  for (const [id, ns] of Object.entries(plain)) original[id] = Object.keys(ns).map((key) => [key, ns[key]]);
  const state = () => {
    const out = {};
    for (const [id, ns] of Object.entries(plain)) {
      const descriptors = Object.getOwnPropertyDescriptors(ns);
      const keys = Reflect.ownKeys(ns);
      out[id] =
        Object.isFrozen(ns) &&
        Object.getPrototypeOf(ns) === null &&
        keys.length === original[id].length &&
        original[id].every(([key, value], i) => keys[i] === key && "value" in descriptors[key] && descriptors[key].value === value && !descriptors[key].writable && !descriptors[key].configurable);
    }
    return out;
  };

  /** Everything the instruments say, as JSON text: read before and after a completion. */
  const reading = () => JSON.stringify({ probes, env, state: state() });
  /** Shows that the instruments can see a side effect: reads one column of each lazy subject. */
  const touch = () => {
    let seen = 0;
    for (const w of WIDTHS) for (const id of ["g", "p", "pl"]) seen += values[`${id}${w}`].col_0000 === undefined ? 0 : 1;
    return seen;
  };
  return { values, names, reading, touch };
}

/** What a reading changed by: the counters that moved, and the namespaces whose state is no longer intact. */
export function difference(beforeText, afterText) {
  const before = JSON.parse(beforeText);
  const after = JSON.parse(afterText);
  const moved = {};
  for (const [id, probe] of Object.entries(after.probes)) {
    for (const [counter, value] of Object.entries(probe)) if (value !== before.probes[id][counter]) (moved[id] ??= {})[counter] = value - before.probes[id][counter];
  }
  const env = {};
  for (const [counter, value] of Object.entries(after.env)) if (value !== before.env[counter]) env[counter] = value - before.env[counter];
  const broken = Object.entries(after.state).filter(([, intact]) => !intact).map(([id]) => id);
  return { probes: moved, env, broken };
}

/** The dot-completable names: what a completer may offer after `x.`. */
export const isIdentifier = (name) => /^[$_\p{ID_Start}][$_‌‍\p{ID_Continue}]*$/u.test(name);

/** Compares what was offered with what is there. */
export function verdict(offered, expected) {
  const have = new Set(offered);
  const want = new Set(expected);
  const missing = expected.filter((name) => !have.has(name));
  const extra = offered.filter((name) => !want.has(name));
  return { names: expected.length, offered: offered.length - extra.length, missing: missing.length, missingSample: missing.slice(0, 4), extra: extra.length, extraSample: extra.slice(0, 4) };
}

/** The questions, the same in every runtime. `[subject, text after the subject, the names expected]`. */
export function questions(names) {
  const out = [];
  for (const [subject, all] of Object.entries(names)) {
    const dot = all.filter(isIdentifier);
    out.push({ subject, text: `${subject}.`, form: "dot", expected: dot });
    if (/^(c|db)\d/.test(subject)) {
      const prefix = subject.startsWith("c") ? "col_00" : "table_00";
      out.push({ subject, text: `${subject}.${prefix}`, form: "dot, prefix", expected: dot.filter((name) => name.startsWith(prefix)) });
      out.push({ subject, text: `${subject}[`, form: "bracket", expected: all });
      out.push({ subject, text: `${subject}["`, form: "bracket, quoted", expected: all });
    }
  }
  return out;
}
