// Plan hashing (spec §3.1, decisions/0009): hash algorithm, Merkle construction,
// determinism, and incremental cost (L13, L15).

import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalize, count, param, planHash, type Plan } from "../src/index.ts";
import { hash128 } from "../src/plan.ts";
import { trades } from "./fixture.ts";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const SCAN = '{"database":"market","final":false,"kind":"scan","table":"trades"}';

test("L15 [fixture]: hash128 matches MurmurHash3_x86_128 (seed 0) reference test vectors", () => {
  // Expected values are from mmh3 5.3.1 (`mmh3_x86_128_digest(data, 0).hex()`), which wraps Appleby's C++.
  // experiments/E7/reference-vectors.json has every tail length; these are the ones that would catch a slip.
  const vectors: [string, string][] = [
    ["", "00000000000000000000000000000000"],
    ["abc", "d1c6cd75a506b0a2a506b0a2a506b0a2"],
    ["The quick brown fox jumps over the lazy dog", "c383152f672ceeec6cf67b5d2c1de9e5"],
    [SCAN, "52c120ff9073b0d665c7fa39907f338c"],
  ];
  for (const [text, expected] of vectors) assert.equal(hash128(utf8(text)), expected, JSON.stringify(text));
  // 256 bytes, 0 to 255: sixteen whole blocks and no tail.
  assert.equal(hash128(Uint8Array.from({ length: 256 }, (_, i) => i)), "8fc8562cdf0345db1ab252d3c0a24c49");
});

test("L15 [fixture]: planHash matches pinned hashes for IR version 0.5.0", () => {
  // A change to the function, to the canonical form or to how nodes are combined moves these.
  // That is an IR version change and a decision record, never a re-pin.
  const pinned: [string, { toIR(): Plan }, string][] = [
    ["a scan", trades, "2cb0b2452c41c38bbf7318cbca4011f1"],
    ["one filter", trades.filter((r) => r.symbol.eq("SPY")), "1c4ddb171105763842af195c5ea69111"],
    ["text outside ASCII", trades.filter((r) => r.venue.eq("été 日本")), "998f22a06f000fa75fa5e2e967a51914"],
    [
      "filter, aggregate, sort, limit",
      trades.filter((r) => [r.symbol.eq(param("s")), r.qty.gt(1)]).groupBy(["symbol", "side"]).agg((r) => ({ n: count(), v: r.qty.sum() })).sortBy("symbol").limit(10),
      "4a2dafbf90baf052f344aee21ea8343e",
    ],
  ];
  for (const [what, frame, expected] of pinned) assert.equal(planHash(frame.toIR()), expected, what);
});

test("L15 [fixture]: planHash computes a Merkle hash over each node's canonical JSON and child hashes", () => {
  const plan = trades.filter((r) => r.symbol.eq("SPY")).toIR();
  const scan = hash128(utf8(SCAN));
  const predicates = '[{"kind":"bin","lhs":{"kind":"col","name":"symbol"},"op":"EQ","rhs":{"kind":"lit","type":"String","value":"SPY"}}]';
  const filter = hash128(utf8(`{"kind":"filter","predicates":${predicates},"source":"${scan}"}`));
  assert.equal(planHash(plan), hash128(utf8(`{"irVersion":"0.5.0","root":"${filter}"}`)));
  // The whole canonical form holds the same fields, with the child in place of its hash.
  assert.equal(canonicalize(plan), `{"irVersion":"0.5.0","root":{"kind":"filter","predicates":${predicates},"source":${SCAN}}}`);
  // The IR version is under the hash.
  assert.notEqual(planHash({ ...plan, irVersion: "0.6.0" }), planHash(plan));
});

test("L15 [fixture]: planHash is independent of prior hash caching or evaluation order", () => {
  const build = () => trades.filter((r) => r.qty.gt(1)).assign((r) => ({ notional: r.price.mul(r.qty) })).sortBy("ts").limit(5);
  const whole = planHash(build().toIR());
  // The same chain, hashed one verb at a time, so that every node's hash is remembered before the next is asked for.
  planHash(trades.toIR());
  const filtered = trades.filter((r) => r.qty.gt(1));
  planHash(filtered.toIR());
  const assigned = filtered.assign((r) => ({ notional: r.price.mul(r.qty) }));
  planHash(assigned.toIR());
  const ordered = assigned.sortBy("ts");
  planHash(ordered.toIR());
  const frame = ordered.limit(5);
  assert.equal(planHash(frame.toIR()), whole);
  assert.equal(planHash(frame.toIR()), planHash(JSON.parse(canonicalize(frame.toIR())) as Plan), "deserialized plain-JSON plan should hash identically");
  assert.equal(build().sql().planHash, whole);
});

test("L15 [fixture]: plans differing in any value, name, or order produce distinct hashes", () => {
  const hashes = [
    trades.limit(10),
    trades.limit(11),
    trades.limit(10, { offset: 1 }),
    trades.filter((r) => r.symbol.eq("SPY")),
    trades.filter((r) => r.symbol.eq("SPX")),
    trades.filter((r) => r.symbol.ne("SPY")),
    trades.filter((r) => r.qty.gt(1)).filter((r) => r.symbol.eq("SPY")),
    trades.filter((r) => r.symbol.eq("SPY")).filter((r) => r.qty.gt(1)),
    trades.filter((r) => [r.symbol.eq("SPY"), r.qty.gt(1)]),
    trades.sortBy("ts"),
    trades.sortBy({ by: "ts", dir: "desc" }),
    trades.sortBy({ by: "ts", nulls: "first" }),
    trades.filter((r) => r.venue.eq("\ufffd")),
  ].map((frame) => planHash(frame.toIR()));
  // A lone surrogate is not valid UTF-8 and would fold into U+FFFD under the hash. It never gets that far:
  // the value is refused when the literal is made (spec §3.1 rule 3).
  assert.throws(() => trades.filter((r) => r.venue.eq("\ud800")), /E-TYPE/);
  assert.equal(new Set(hashes).size, hashes.length);
  for (const hash of hashes) assert.match(hash, /^[0-9a-f]{32}$/);
});

test("L13 [fixture]: appending a verb hashes only the new node and handles deep chains iteratively", () => {
  // Every hash encodes its bytes once, so counting encodings counts hashes.
  const encode = TextEncoder.prototype.encode;
  let hashed = 0;
  TextEncoder.prototype.encode = function (this: TextEncoder, input?: string) {
    hashed++;
    return encode.call(this, input);
  } as typeof encode;
  try {
    let frame = trades.filter((r) => r.price.gt(0));
    for (let i = 1; i <= 20_000; i++) frame = frame.limit(i);
    planHash(trades.toIR());

    hashed = 0;
    const before = planHash(frame.toIR());
    assert.equal(hashed, 20_001 + 1, "initial hash should encode only uncached nodes above the scan plus the plan root");

    hashed = 0;
    assert.equal(planHash(frame.toIR()), before);
    assert.equal(hashed, 1, "repeat hash should reuse cached node hashes and encode only the plan root");

    hashed = 0;
    const longer = planHash(frame.distinct().toIR());
    assert.equal(hashed, 2, "appending one verb should hash only the new node and the plan root");
    assert.notEqual(longer, before);
  } finally {
    TextEncoder.prototype.encode = encode;
  }
});
