// Where on the number line does float text go wrong? usage: node where.mjs <port>
// The shortest text of random Float64 values, by how many significant digits it has and how large its decimal exponent is.
const [port = "18123"] = process.argv.slice(2);
const url = `http://127.0.0.1:${port}/`;
let seed = 0x1234567;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (t ^ (t >>> 14)) >>> 0;
};
const buf = new DataView(new ArrayBuffer(8));
const bits = (x) => (buf.setFloat64(0, x), buf.getBigUint64(0));
const fromBits = (b) => (buf.setBigUint64(0, b), buf.getFloat64(0));

const groups = {
  "random bits (every exponent equally)": () => fromBits(((BigInt(rnd()) << 32n) | BigInt(rnd())) & 0x7fffffffffffffffn),
  "uniform in [0, 1), 53 bits": () => (rnd() * 2 ** 21 + (rnd() >>> 11)) / 2 ** 53,
  "uniform in [0, 1e6), 53 bits": () => ((rnd() * 2 ** 21 + (rnd() >>> 11)) / 2 ** 53) * 1e6,
  "integers below 2^53": () => rnd() * 2 ** 21 + (rnd() >>> 11),
  "integers from 2^53 to 2^63": () => (rnd() * 2 ** 21 + (rnd() >>> 11)) * 2 ** (1 + (rnd() % 10)),
  "1 to 6 digits, exponent -22 to 22": () => Number(`${1 + (rnd() % 999999)}e${(rnd() % 45) - 22}`),
  "1 to 6 digits, any exponent": () => Number(`${1 + (rnd() % 999999)}e${(rnd() % 600) - 305}`),
  "sums of two prices with two decimals": () => (rnd() % 1000000) / 100 + (rnd() % 1000000) / 100,
  "a quantile level, three decimals": () => (rnd() % 1001) / 1000,
};
const digitsOf = (x) => String(x).replace(/e.*/, "").replace(/[-.]/g, "").replace(/^0+/, "").replace(/0+$/, "").length || 1;
const exp10 = (x) => Math.floor(Math.log10(Math.abs(x)));
console.log("server", (await (await fetch(url, { method: "POST", body: "SELECT version()" })).text()).trim());
for (const [name, make] of Object.entries(groups)) {
  const N = 20000;
  const cells = new Map();
  let wrong = 0;
  let worst = 0n;
  for (let at = 0; at < N; at += 200) {
    const xs = Array.from({ length: 200 }, make).filter((x) => Number.isFinite(x) && x !== 0);
    const q = xs.map((x, i) => `param_p${i}=${encodeURIComponent(String(x))}`).join("&");
    const r = await fetch(`${url}?${q}`, { method: "POST", body: `SELECT ${xs.map((_, i) => `reinterpretAsUInt64({p${i}:Float64})`).join(", ")} FORMAT TSV` });
    const got = (await r.text()).trim().split("\t");
    xs.forEach((x, i) => {
      const off = BigInt(got[i]) - bits(x);
      const d = digitsOf(x);
      const e = Math.abs(exp10(x));
      const key = `${d <= 15 ? "up to 15 digits" : `${d} digits`}, |exponent| ${e <= 15 ? "0 to 15" : e <= 22 ? "16 to 22" : e <= 290 ? "23 to 290" : "over 290"}`;
      const cell = cells.get(key) ?? cells.set(key, [0, 0]).get(key);
      cell[0]++;
      if (off !== 0n) {
        cell[1]++;
        wrong++;
        const size = off < 0n ? -off : off;
        if (size > worst) worst = size;
      }
    });
  }
  console.log(`\n${name}: ${wrong} of ${N} wrong${wrong ? `, at most ${worst} units in the last place` : ""}`);
  for (const [key, [n, bad]] of [...cells].sort()) console.log(`  ${key.padEnd(46)} ${String(bad).padStart(6)} of ${String(n).padStart(6)}  ${((100 * bad) / n).toFixed(1)}%`);
}
