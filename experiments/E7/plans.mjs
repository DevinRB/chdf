// E7: plans to hash, built through the library's own verbs so that the bytes are
// the bytes a user's chain produces. Everything is driven by a seeded generator:
// the same seed gives the same plans in Node and in a browser.
//
// A chain is returned with the steps that built it. Each step is a closure over
// the values that were drawn, so replaying the steps rebuilds the same chain
// without the generator, which is how the cost of the verbs alone is timed.

/** mulberry32: a small seeded generator. Not part of what is measured. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "GOOG", "META", "NYSE", "ARCA", "BATS", "IEX", "momentum", "mean-reversion", "carry", "été", "日本", "desk-7"];
const OPS = ["eq", "ne", "lt", "le", "gt", "ge"];
const MATH = ["add", "sub", "mul", "div"];
const KERNELS = ["sum", "mean", "min", "max", "count", "nunique", "median"];

export function table(lib) {
  const { t } = lib;
  return lib.tableRef("market", "trades", {
    symbol: t.LowCardinality(t.String),
    side: t.Enum("BUY", "SELL"),
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
    fee: t.Nullable(t.Float64),
    venue: t.Nullable(t.String),
    account: t.String,
    strategy: t.String,
    pnl: t.Float64,
    lots: t.Int32,
    notional: t.Float64,
  });
}

/**
 * Draws one verb for `frame` and returns it as a replayable step, or null when
 * the draw does not apply to this frame (the caller draws again).
 */
function draw(lib, frame, random, serial) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  const int = (below) => Math.floor(random() * below);
  const cols = frame.cols;
  const numeric = cols.filter((c) => c.rt.kind === "float" || c.rt.kind === "int").map((c) => c.name);
  const floats = cols.filter((c) => c.rt.kind === "float").map((c) => c.name);
  const strings = cols.filter((c) => c.rt.kind === "string").map((c) => c.name);
  const names = cols.map((c) => c.name);
  const r = random();

  if (r < 0.3) {
    const kind = random();
    if (kind < 0.35 && floats.length) {
      const [col, op, value] = [pick(floats), pick(OPS), int(100000) / 100];
      return (f) => f.filter((row) => row[col][op](value));
    }
    if (kind < 0.5 && numeric.length > 1) {
      const [a, b, op] = [pick(numeric), pick(numeric), pick(OPS)];
      return (f) => f.filter((row) => row[a][op](row[b]));
    }
    if (kind < 0.65 && strings.length) {
      const [col, value] = [pick(strings), pick(WORDS)];
      return (f) => f.filter((row) => row[col].eq(value));
    }
    if (kind < 0.78 && strings.length) {
      const col = pick(strings);
      const values = Array.from({ length: 2 + int(4) }, () => pick(WORDS));
      return (f) => f.filter((row) => row[col].isIn(values));
    }
    if (kind < 0.86 && strings.length) {
      const [col, name] = [pick(strings), `p${int(8)}`];
      return (f) => f.filter((row) => row[col].eq(lib.param(name)));
    }
    if (kind < 0.93 && floats.length > 1) {
      const [a, b, lo, hi] = [pick(floats), pick(floats), int(1000), 1000 + int(1000)];
      return (f) => f.filter((row) => row[a].ge(lo).and(row[b].lt(hi)).or(row[a].isNull()));
    }
    const col = pick(names);
    return (f) => f.filter((row) => row[col].notNull());
  }
  if (r < 0.5) {
    if (!floats.length) return null;
    const [name, a, op] = [`d${serial}`, pick(floats), pick(MATH)];
    if (random() < 0.5) {
      const b = pick(floats);
      return (f) => f.assign((row) => ({ [name]: row[a][op](row[b]) }));
    }
    const value = 1 + int(5000) / 8;
    return (f) => f.assign((row) => ({ [name]: row[a][op](value) }));
  }
  if (r < 0.62) {
    const keys = Array.from({ length: 1 + int(2) }, () => ({ by: pick(names), dir: pick(["asc", "desc"]), nulls: pick(["first", "last"]) }));
    return (f) => f.sortBy(...keys);
  }
  if (r < 0.72) {
    const [n, offset] = [1 + int(10000), random() < 0.3 ? int(500) : 0];
    return (f) => f.limit(n, { offset });
  }
  if (r < 0.77) return (f) => f.distinct();
  if (r < 0.85) {
    const [from, to] = [pick(names), `r${serial}`];
    return (f) => f.rename({ [from]: to });
  }
  if (r < 0.91) {
    if (names.length < 9) return null;
    const gone = pick(names);
    return (f) => f.drop(gone);
  }
  if (r < 0.96) {
    if (names.length < 9) return null;
    const kept = names.filter(() => random() < 0.8);
    if (kept.length < 6) return null;
    return (f) => f.select(...kept);
  }
  // An aggregate replaces the schema, so it is drawn only where the chain can go on afterwards.
  if (floats.length < 3 || names.length < 9) return null;
  const keys = [...new Set(Array.from({ length: 1 + int(3) }, () => pick(names)))];
  const measures = Array.from({ length: 6 + int(3) }, (_, i) => [`m${serial}_${i}`, pick(floats), pick(KERNELS)]);
  return (f) => f.groupBy(keys).agg((row) => Object.fromEntries(measures.map(([name, col, kernel]) => [name, row[col][kernel]()])));
}

/** A chain of `verbs` verbs over the table: `verbs + 1` plan nodes, counting the scan. */
export function chain(lib, random, verbs, start = table(lib)) {
  let frame = start;
  const steps = [];
  for (let serial = 0; steps.length < verbs; serial++) {
    const step = draw(lib, frame, random, serial);
    if (!step) continue;
    let next;
    try {
      next = step(frame);
    } catch (error) {
      // A draw the library refuses (an Enum has no order, say) is drawn again. Anything else is a bug here.
      if (error?.name !== "ChdfError") throw error;
      continue;
    }
    if (next === frame) continue;
    frame = next;
    steps.push(step);
  }
  return { frame, steps, start };
}

/** Replays recorded steps: the verbs alone, with no generator in the way. */
export function replay(start, steps) {
  let frame = start;
  for (const step of steps) frame = step(frame);
  return frame;
}

/** The plan nodes of a chain, scan first. */
export function nodesOf(root) {
  const nodes = [];
  for (let node = root; node; node = node.source) nodes.push(node);
  return nodes.reverse();
}
