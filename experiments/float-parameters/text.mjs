// Which floats survive as query parameters? usage: node probe.mjs <port> <Float64|Float32> [n]
const [port, type = "Float64", nArg = "40000", extra = ""] = process.argv.slice(2);
const N = Number(nArg);
const url = `http://127.0.0.1:${port}/`;
const wide = type === "Float64";

// mulberry32: deterministic.
let seed = 0x9e3779b9;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0);
};
const buf = new DataView(new ArrayBuffer(8));
const fromBits64 = (b) => (buf.setBigUint64(0, b), buf.getFloat64(0));
const bits64 = (x) => (buf.setFloat64(0, x), buf.getBigUint64(0));
const fromBits32 = (b) => (buf.setUint32(0, b), buf.getFloat32(0));
const bits32 = (x) => (buf.setFloat32(0, x), BigInt(buf.getUint32(0)));
const bits = wide ? bits64 : bits32;

const values = new Map(); // bits -> [value, class]
const add = (x, cls) => {
  if (!Number.isFinite(x)) return;
  if (!wide) x = Math.fround(x);
  if (!Number.isFinite(x)) return;
  const b = bits(x);
  if (!values.has(b)) values.set(b, [x, cls]);
};
// boundaries
if (wide) {
  for (let i = 1n; i <= 64n; i++) add(fromBits64(i), "denormal-low");
  for (let i = 0n; i < 64n; i++) add(fromBits64(0x000fffffffffffffn - i), "denormal-high");
  for (let i = 0n; i < 64n; i++) add(fromBits64(0x0010000000000000n + i), "min-normal");
  for (let i = 0n; i < 64n; i++) add(fromBits64(0x7fefffffffffffffn - i), "near-max");
  for (let e = -1074; e <= 1023; e++) add(2 ** e, "pow2");
  for (let e = -323; e <= 308; e++) add(Number(`1e${e}`), "pow10");
  for (let e = -323; e <= 308; e++) add(Number(`9.999999999999999e${e}`), "pow10-below");
  for (let i = 0; i < 2000; i++) add(fromBits64(BigInt(rnd()) * 4294967296n % 0x0010000000000000n + BigInt(rnd())), "denormal-random");
  for (let i = 0; i < 2000; i++) add(fromBits64(0x7fe0000000000000n + ((BigInt(rnd()) << 20n) | BigInt(rnd() & 0xfffff))), "top-binade");
  for (let i = 0; i < 3000; i++) add(2 ** 53 + rnd() * 2 ** 20 + rnd(), "int>2^53");
  for (let i = 0; i < 3000; i++) add((rnd() / 4294967296) * 10 ** (rnd() % 40 - 20), "mid-random");
  for (let i = 0; i < 3000; i++) add(Number(`${rnd() % 100000}e${(rnd() % 600) - 300}`), "short-decimal");
  for (let i = 0; i < 2000; i++) add(Number(`${rnd() % 1000}.${rnd() % 1000}`), "short-decimal");
  while (values.size < N) add(fromBits64((BigInt(rnd()) << 32n) | BigInt(rnd())), "random-bits");
} else {
  for (let i = 1; i <= 64; i++) add(fromBits32(i), "denormal-low");
  for (let i = 0; i < 64; i++) add(fromBits32(0x007fffff - i), "denormal-high");
  for (let i = 0; i < 64; i++) add(fromBits32(0x00800000 + i), "min-normal");
  for (let i = 0; i < 64; i++) add(fromBits32(0x7f7fffff - i), "near-max");
  for (let e = -149; e <= 127; e++) add(2 ** e, "pow2");
  for (let e = -45; e <= 38; e++) add(Number(`1e${e}`), "pow10");
  for (let i = 0; i < 2000; i++) add(fromBits32(rnd() & 0x007fffff), "denormal-random");
  for (let i = 0; i < 2000; i++) add(fromBits32(0x7f000000 + (rnd() & 0x7fffff)), "top-binade");
  for (let i = 0; i < 3000; i++) add(Number(`${rnd() % 100000}e${(rnd() % 80) - 45}`), "short-decimal");
  for (let i = 0; i < 2000; i++) add(Number(`${rnd() % 1000}.${rnd() % 1000}`), "short-decimal");
  while (values.size < N) add(fromBits32(rnd()), "random-bits");
}
// both signs
for (const [, [x, cls]] of [...values]) if (rnd() % 4 === 0) add(-x, cls);

// The shortest text that reads back at the width (the library's canonical text).
const canon = (x) => {
  let n = x;
  if (!wide) for (let d = 1; d <= 9; d++) { n = Number(x.toPrecision(d)); if (Math.fround(n) === x) break; }
  return Object.is(x, -0) ? "-0" : String(n);
};
// The exact decimal expansion of a double.
const exact = (x) => {
  const b = bits64(x);
  const neg = b >> 63n;
  const e = Number((b >> 52n) & 0x7ffn);
  let m = b & 0xfffffffffffffn;
  let p;
  if (e === 0) p = -1074; else { m |= 1n << 52n; p = e - 1075; }
  let s;
  if (p >= 0) s = (m << BigInt(p)).toString();
  else {
    const k = -p; // m / 2^k = m * 5^k / 10^k
    const digits = (m * 5n ** BigInt(k)).toString().padStart(k + 1, "0");
    s = `${digits.slice(0, -k)}.${digits.slice(-k)}`.replace(/\.?0+$/, "");
  }
  return (neg ? "-" : "") + s;
};
const forms = {
  canonical: canon,
  p17: (x) => x.toExponential(wide ? 16 : 8),
  plain: (x) => { // canonical digits, no exponent
    const c = canon(x); const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(c);
    if (!m) return c;
    const [, sign, d, f = "", e] = m; const exp = Number(e); const all = d + f;
    return sign + (exp < 0 ? `0.${"0".repeat(-exp - 1)}${all}` : all.padEnd(exp + 1, "0"));
  },
  exact,
  noplus: (x) => canon(x).replace("e+", "e"),
};
const want = (extra || "canonical,p17,plain,exact").split(",");

const all = [...values.entries()];
console.log(`${type} on :${port}: ${all.length} values`);
const version = await (await fetch(url, { method: "POST", body: "SELECT version()" })).text();
console.log("server", version.trim());
const B = 150;
for (const form of want) {
  const text = forms[form];
  const bad = new Map();
  let errors = 0, firstError = "";
  for (let at = 0; at < all.length; at += B) {
    const batch = all.slice(at, at + B);
    const ask = async (items) => {
      const sql = `SELECT ${items.map((_, i) => `reinterpretAsUInt${wide ? 64 : 32}({p${i}:${type}})`).join(", ")} FORMAT TSV`;
      const q = items.map(([, [x]], i) => `param_p${i}=${encodeURIComponent(text(x))}`).join("&");
      const r = await fetch(`${url}?${process.env.SET ? process.env.SET + "&" : ""}${q}`, { method: "POST", body: sql });
      return [r.status, await r.text()];
    };
    let [status, body] = await ask(batch);
    let rows;
    if (status !== 200) {
      // one by one
      rows = [];
      for (const item of batch) {
        const [s, b] = await ask([item]);
        if (s !== 200) { errors++; firstError ||= `${text(item[1][0]).slice(0, 60)} -> ${b.slice(0, 160)}`; rows.push("ERR"); } else rows.push(b.trim());
      }
    } else rows = body.trim().split("\t");
    batch.forEach(([b, [x, cls]], i) => {
      if (rows[i] === "ERR") { (bad.get(cls + " (refused)") ?? bad.set(cls + " (refused)", []).get(cls + " (refused)")).push([x, 0n]); return; }
      const got = BigInt(rows[i]);
      if (got !== b) (bad.get(cls) ?? bad.set(cls, []).get(cls)).push([x, got - b]);
    });
  }
  const total = [...bad.values()].reduce((a, v) => a + v.length, 0);
  console.log(`\n== form ${form}: ${total} of ${all.length} did not arrive as sent (${errors} refused)${firstError ? ` e.g. ${firstError}` : ""}`);
  for (const [cls, list] of bad) {
    const mags = list.map(([x]) => Math.abs(x)).sort((a, b) => a - b);
    const deltas = {};
    for (const [, d] of list) { const k = d > 8n || d < -8n ? "far" : String(d); deltas[k] = (deltas[k] ?? 0) + 1; }
    console.log(`  ${cls}: ${list.length}; |x| from ${mags[0]} to ${mags.at(-1)}; bit deltas ${JSON.stringify(deltas)}; e.g. ${list.slice(0, 3).map(([x, d]) => `${text(x).slice(0, 40)} (${d})`).join(", ")}`);
  }
}
