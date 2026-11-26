// Do Decimal and DateTime64 fractional parameters arrive exactly?
let seed = 12345;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (t ^ (t >>> 14)) >>> 0; };
const digits = (n) => { let s = ""; while (s.length < n) s += String(rnd()).padStart(10, "0"); return s.slice(0, n); };
for (const port of [18123, 18124]) {
  const ask = async (type, expr, items) => {
    const u = new URL(`http://127.0.0.1:${port}/`);
    items.forEach((v, i) => u.searchParams.set(`param_p${i}`, v));
    const r = await fetch(u, { method: "POST", body: `SELECT ${items.map((_, i) => expr(`{p${i}:${type}}`)).join(", ")} FORMAT TSV` });
    const text = await r.text();
    if (r.status !== 200) throw new Error(text.slice(0, 300));
    return text.trim().split("\t");
  };
  const run = async (label, type, expr, make, N = 20000) => {
    let bad = 0; const examples = [];
    for (let at = 0; at < N; at += 100) {
      const cases = Array.from({ length: 100 }, make);
      const got = await ask(type, expr, cases.map(([sent]) => sent));
      cases.forEach(([sent, want], i) => { if (got[i] !== want) { bad++; if (examples.length < 4) examples.push(`${sent} -> ${got[i]} (want ${want})`); } });
    }
    console.log(`:${port} ${label}: ${bad} of ${N} wrong`, examples.join("; "));
  };
  const trim = (s) => s.replace(/^0+(?=\d)/, "");
  for (const [p, s] of [[9, 4], [18, 4], [18, 18], [38, 10], [38, 38], [76, 38], [76, 0], [76, 76]]) {
    await run(`Decimal(${p}, ${s})`, `Decimal(${p}, ${s})`, (x) => `toString(${x})`, () => {
      const whole = trim(digits(Math.max(1, rnd() % (p - s + 1 || 1)) ) ) ; const w = p - s === 0 ? "0" : whole; const frac = digits(s); const neg = rnd() % 2 ? "-" : "";
      const sent = s ? `${neg}${w}.${frac}` : `${neg}${w}`;
      const f = frac.replace(/0+$/, ""); const want0 = f ? `${w}.${f}` : w; const want = /[1-9]/.test(want0) && neg ? `-${want0}` : want0;
      return [sent, want];
    }, 5000);
  }
  for (const p of [1, 3, 6, 9]) {
    await run(`DateTime64(${p}) epoch seconds with a fraction`, `DateTime64(${p}, 'UTC')`, (x) => `toString(toDecimal128(${x}, 9) * 1000000000)`, () => {
      const neg = rnd() % 3 === 0; const secs = neg ? 1 + (rnd() % 2000000000) : rnd() % 4000000000; const frac = digits(p);
      const sent = `${neg ? "-" : ""}${secs}.${frac}`;
      const ticks = BigInt(secs) * 1000000000n + BigInt(frac.padEnd(9, "0"));
      return [sent, String(neg ? -ticks : ticks)];
    });
  }
}
