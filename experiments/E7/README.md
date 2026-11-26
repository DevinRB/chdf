# E7: Plan hash

Issue #18, milestone M0. Decision: `decisions/0009-plan-hash.md`.

**Hypothesis.** A synchronous 128-bit hash of canonical plan bytes costs nothing measurable per verb, and is fixed for this IR version.

**Answer.** In two parts, because the hypothesis turned out to be about two things.

- *The function costs nothing that matters.* MurmurHash3 x86 128-bit takes 1.5 µs over the canonical bytes of a 10-node plan and 0.12 ms over those of a 1 000-node plan, in Node and in Chromium alike. It is fixed for IR version 0.5 and pinned against the C original.
- *A hash per verb is not free, and the function is not why.* Hashing one plan node costs about 5 µs, of which the canonical JSON and its UTF-8 encoding are most. The verb that made the node costs 2 to 4 µs. Hashing at every verb would therefore more than double the cost of building a chain. So hashes are computed when first asked for and kept per node: building pays nothing, and one more verb on a hashed chain costs one node.

The placeholder was not fine. Its two BigInt FNV-1a passes took 0.26 ms on a 10-node plan, which was about 70% of `sql()`, and they fail the avalanche test.

## What was run

| File | Does |
| :-- | :-- |
| `candidates.mjs` | The seven candidates and one control, each a function from bytes to 32 hex digits |
| `reference.py`, `reference-vectors.json` | Values from independent C implementations (mmh3 5.3.1, xxhash 4.1.0, Python's hashlib) for 84 inputs covering every tail length |
| `vectors.mjs` | Checks the candidates against them: 336 values agree |
| `plans.mjs` | Builds plans through the library's own verbs, from a seeded generator |
| `bench.mjs`, `browser-entry.mjs`, `run.mjs` | The benchmark, bundled once; the same script text runs in Node and in headless Chromium |
| `size.mjs` | Each candidate bundled alone, minified as the `size` gate does, gzipped |
| `quality.mjs` | Collisions over two million distinct plans, and avalanche |
| `report.mjs` | Prints the tables below from `results/*.json` |

```
node experiments/E7/vectors.mjs
node experiments/E7/size.mjs
node experiments/E7/run.mjs                                    # about 4 minutes
node --max-old-space-size=8192 experiments/E7/quality.mjs      # about 15 minutes
node experiments/E7/report.mjs
```

None of this is imported by `src/`, and none of it is a dependency: esbuild is already a development dependency, and Playwright is looked up on the machine and skipped if absent.

## Candidates

All are synchronous, have no dependency, and fit in under 1 kB minified and gzipped. Each is written the plain way, from its reference description, and none was tuned.

| Name | What it is | Why it is here |
| :-- | :-- | :-- |
| `fnv1a64x2` | Two 64-bit FNV-1a passes with different offsets, in BigInt | The placeholder that `src/plan.ts` carried |
| `fnv1a32x4` | Four 32-bit FNV-1a lanes with different bases | The placeholder's idea without BigInt |
| `cyrb128` | bryc's four chained 32-bit lanes, fed bytes | The small mixer people reach for in JavaScript |
| `murmur3x86` | MurmurHash3_x86_128, seed 0 | A published 128-bit function built from 32-bit arithmetic |
| `murmur3x64` | MurmurHash3_x64_128, seed 0, in BigInt | The same family on 64-bit lanes: what BigInt costs |
| `xxh32x4` | XXH32 with seeds 0 to 3, joined | xxHash on 32-bit lanes. XXH3-128 itself needs 64-bit multiplies |
| `sha256x128` | SHA-256 in plain JavaScript, first 128 bits | The price of collision resistance |
| `control32` | A 32-bit FNV-1a written out four times | Not a candidate: 128 bits of output with 32 of information, which the collision test must catch |

`murmur3x86`, `murmur3x64`, `xxh32x4` and `sha256x128` agree with their independent implementations on every reference input. `fnv1a32x4` and `cyrb128` have no independent implementation to agree with, which counts against them: the spec fixes the function "because two implementations must agree".

## Plans

A chain over a twelve-column trade table, each verb drawn by a seeded generator and built by calling the library: `filter` (30%), `assign` (20%), `sortBy` (12%), `limit` (10%), `distinct` (5%), `rename` (8%), `drop` (6%), `select` (5%), `groupBy().agg()` (4%). Literals include text outside ASCII. A draw the library refuses is drawn again. "Nodes" counts plan nodes, the scan included; expression nodes come on top.

| Plan nodes | Plans | Expression nodes (mean) | Canonical bytes (mean) |
| --: | --: | --: | --: |
| 10 | 8 | 29 | 1 743 |
| 100 | 8 | 322 | 18 582 |
| 1 000 | 8 | 3 477 | 193 277 |

One plan node's own canonical bytes, with its child replaced by a 32-digit hash: median 190, mean 219, largest 1 253 (the 800 nodes of the 100-node plans).

## Method

- Every timed task hashes a rotating set of eight different plans, and feeds each result into a sink.
- Each task is calibrated to a batch of at least 120 ms, which also warms it up. Then nine rounds run every task once, in an order rotated per round. A table cell is the **median round**, in nanoseconds per call.
- The same bundled script text runs in both runtimes. Both returned the same hashes for the same plan.
- Chromium's clock is coarsened to 0.1 ms outside a cross-origin isolated page. A batch is 120 ms, so that is under 0.1% of a reading.

## Machine

A shared cloud container, and not a quiet one.

| | |
| :-- | :-- |
| CPU | Intel(R) Xeon(R) Processor @ 2.10GHz (family 6, model 207), 4 logical cores, under a hypervisor |
| Memory | 16 GiB |
| System | Ubuntu 24.04.5 LTS in a container, Linux 6.18.44-fc-v880, x64 |
| Node | v22.23.5 (V8 12.4.254.21-node.57) |
| Browser | Chromium 158.0.8127.36, headless shell, driven by Playwright 1.63.0 |
| esbuild | 0.28.2 |
| Date, commit | 2026-11-26, on top of 8887119 |

**Read the numbers with this in mind.** Other jobs were running on the same four cores during the final runs: the load average was between 10 and 14. The medians moved by a few percent between a run on a quieter machine and this one, but single rounds were up to 2.5 times the median (the spread table below). Differences of a factor of two or more between candidates are real. Differences of 10% are not established by this experiment. Nothing here says anything about a phone, or about Firefox or Safari, which were not available.

## Results

### Headline

Nanoseconds per hash of a plan's canonical bytes, bytes already encoded. Collisions are colliding pairs among 2 000 000 distinct plans.

| Candidate | gzip B | Node 10 | Node 100 | Node 1 000 | Chromium 10 | Chromium 100 | Chromium 1 000 | 128-bit pairs | 64-bit pairs | 32-bit pairs, per word |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| fnv1a64x2 | 186 | 304,000 | 2,620,000 | 31,000,000 | 199,000 | 1,620,000 | 17,700,000 | 0 | 0 | 488, 479, 478, 449 |
| fnv1a32x4 | 227 | 2,730 | 25,300 | 260,000 | 2,730 | 24,200 | 253,000 | 0 | 0 | 475, 461, 484, 442 |
| cyrb128 | 304 | 3,540 | 33,900 | 337,000 | 3,590 | 33,800 | 341,000 | 0 | 0 | 446, 465, 471, 457 |
| **murmur3x86** | 698 | 1,470 | 10,200 | 121,000 | 1,530 | 10,600 | 115,000 | 0 | 0 | 474, 447, 476, 473 |
| murmur3x64 | 570 | 64,400 | 660,000 | 8,480,000 | 36,200 | 405,000 | 3,960,000 | 0 | 0 | 441, 479, 478, 457 |
| xxh32x4 | 433 | 4,080 | 41,000 | 393,000 | 4,500 | 42,400 | 434,000 | 0 | 0 | 482, 479, 474, 423 |
| sha256x128 | 647 | 35,300 | 319,000 | 3,160,000 | 63,400 | 613,000 | 6,160,000 | 0 | 0 | 512, 457, 459, 480 |

Expected pairs in one 32-bit word: 465.7, one sigma 21.6.

Fastest and slowest round as a fraction of the median:

| Candidate | Node 10 | Node 100 | Node 1 000 | Chromium 10 | Chromium 100 | Chromium 1 000 |
| :-- | --: | --: | --: | --: | --: | --: |
| fnv1a64x2 | 0.84–1.74 | 0.86–1.40 | 0.82–1.57 | 0.87–1.64 | 0.83–1.25 | 0.90–1.17 |
| fnv1a32x4 | 0.95–1.41 | 0.93–1.07 | 0.94–1.36 | 0.93–2.17 | 0.85–1.17 | 0.85–1.23 |
| cyrb128 | 0.98–1.53 | 0.90–1.23 | 0.93–1.41 | 0.96–1.09 | 0.95–1.29 | 0.85–1.14 |
| murmur3x86 | 0.90–1.56 | 0.95–1.31 | 0.86–1.55 | 0.98–1.23 | 0.97–1.42 | 0.86–1.23 |
| murmur3x64 | 0.92–1.29 | 0.94–1.46 | 0.73–1.66 | 0.93–1.19 | 0.91–1.11 | 0.94–1.08 |
| xxh32x4 | 0.96–1.50 | 0.91–1.39 | 0.98–1.85 | 0.95–1.09 | 0.99–1.32 | 0.88–1.64 |
| sha256x128 | 0.94–2.54 | 0.95–1.19 | 0.97–1.75 | 0.94–1.05 | 0.96–1.06 | 0.87–1.07 |

What this shows:

- **BigInt is the cost, not the algorithm.** The two BigInt candidates are 8 to 250 times slower than the 32-bit ones. The placeholder spends 100 to 175 ns a byte.
- **`murmur3x86` is the fastest by a factor of 1.8 to 4.0** over the other 32-bit candidates, because it reads four bytes at a step and the byte-at-a-time lanes cannot.
- It is also the largest: 51 B more than SHA-256, 265 B more than `xxh32x4`, and 0.5 kB more than the smallest.

### One plan node, everything included

What "one hash per verb" costs: the node's canonical JSON with its child's hash in place of the child, the UTF-8 encoding, and the hash. Nanoseconds.

| | Node | Chromium |
| :-- | --: | --: |
| with fnv1a64x2 | 37,500 | 28,200 |
| with fnv1a32x4 | 4,780 | 4,100 |
| with cyrb128 | 4,830 | 4,600 |
| with **murmur3x86** | 4,730 | 4,980 |
| with murmur3x64 | 13,800 | 12,900 |
| with xxh32x4 | 4,920 | 4,800 |
| with sha256x128 | 14,800 | 21,500 |
| canonical JSON alone | 2,440 | 1,450 |
| UTF-8 encoding alone | 1,310 | 1,820 |
| *for scale:* one verb built (100-node chain ÷ 99) | 3,740 | 2,410 |
| *for scale:* one node compiled (`sql()` of 100 nodes ÷ 100) | 4,760 | 5,420 |

What this shows:

- **At the size of one node the four 32-bit candidates cannot be told apart** (4.1 to 5.0 µs, inside the noise). The choice of function does not change what a verb costs, as long as it is not BigInt and not SHA-256.
- **Producing the bytes is most of it:** JSON and encoding are 3.8 of 4.7 µs in Node and 3.3 of 5.0 µs in Chromium.
- **A node's hash costs more than the verb that made the node,** and about as much as compiling it. This is the part of the hypothesis that is false: computed at every verb, the hash would be the largest cost of building a chain.

### The library, before and after

Nanoseconds per call. `placeholder` is what `planHash()` did before this change: canonicalize the whole plan, encode it, two BigInt FNV-1a passes. `planHash/cold` is the new `planHash()` on a plan it has never seen. `planHash/plusOne` is the new `planHash()` after one more verb on a chain already hashed.

| | Node 10 | Node 100 | Node 1 000 | Chromium 10 | Chromium 100 | Chromium 1 000 |
| :-- | --: | --: | --: | --: | --: | --: |
| build the chain | 30,800 | 370,000 | 4,810,000 | 17,100 | 239,000 | 2,750,000 |
| `canonicalize()` | 25,500 | 282,000 | 6,250,000 | 11,500 | 118,000 | 1,440,000 |
| UTF-8 encoding | 3,380 | 14,300 | 129,000 | 5,360 | 39,100 | 497,000 |
| `sql()`, after | 46,600 | 476,000 | 40,000,000 | 48,100 | 542,000 | 22,100,000 |
| placeholder | 268,000 | 2,750,000 | 33,200,000 | 209,000 | 1,920,000 | 18,700,000 |
| `planHash/cold` | 58,400 | 612,000 | 6,140,000 | 54,400 | 566,000 | 5,980,000 |
| `planHash/plusOne` | 4,910 | 5,060 | 5,040 | 6,900 | 6,300 | 6,150 |

What this shows:

- **One more verb costs one node whatever the length of the chain:** 5 µs in Node and 6 to 7 µs in Chromium at 10, 100 and 1 000 nodes. This is what the Merkle form is for.
- **The first hash of a chain costs about 6 µs a node,** linear in the chain. That is 4.6 times less than the placeholder at 10 nodes and 5.4 times less at 1 000.
- **It is not free.** `sql()` in this table runs on chains already hashed, so it is the compile alone. The first `sql()` on a new chain pays `planHash/cold` as well, which is a little more than the compile itself at 10 and 100 nodes. A 10-verb chain pays about 0.06 ms once.
- **The Merkle form costs about twice a flat hash on a cold plan** (58 µs against 25.5 + 3.4 + 1.5 = 30 µs at 10 nodes in Node), because every node is serialised and encoded separately. It wins from the second call on.
- Before this change `sql()` on a 10-node chain took about 0.36 ms in Node, 0.26 ms of it the placeholder (measured in the first run of this benchmark, before `src/plan.ts` changed; that run is not kept).

### Collisions

2 000 000 distinct plans, mean 878 canonical bytes; 192 483 duplicates were generated and discarded. A third are families that differ in one value: a limit counting up, a float literal counting up, a string literal counting up, a column name counting up, on two base chains. The rest are random chains of one to six verbs. Distinctness is decided by SHA-256 of the canonical text from `node:crypto`.

| Hash | 128 bits | First 64 bits | Word 0 | Word 1 | Word 2 | Word 3 |
| :-- | --: | --: | --: | --: | --: | --: |
| fnv1a64x2 | 0 | 0 | 488 | 479 | 478 | 449 |
| fnv1a32x4 | 0 | 0 | 475 | 461 | 484 | 442 |
| cyrb128 | 0 | 0 | 446 | 465 | 471 | 457 |
| murmur3x86 | 0 | 0 | 474 | 447 | 476 | 473 |
| murmur3x64 | 0 | 0 | 441 | 479 | 478 | 457 |
| xxh32x4 | 0 | 0 | 482 | 479 | 474 | 423 |
| sha256x128 | 0 | 0 | 512 | 457 | 459 | 480 |
| control32 | 475 | 475 | 475 | 475 | 475 | 475 |
| `planHash()` as shipped | 0 | 0 | 482 | 479 | 452 | 495 |

What this shows, and what it does not:

- **The test can fail.** The control collides 475 times at 128 bits, and every 32-bit word of every hash lands within 2.2 sigma of the 465.7 pairs that chance predicts. A test that printed only the zeros would not show that it can count.
- **No candidate is told apart by it.** Even the placeholder passes. Two million plans can expose a hash with fewer than about 41 good bits and nothing better: zero pairs at 64 bits is what chance predicts for any of these (expected 10⁻⁷). The collision test rules out a broken function; it does not rank sound ones.
- `planHash()` as shipped, which is the Merkle composition and not one pass over the bytes, behaves the same.

### Avalanche

One input bit is flipped and the output bits that change are counted: 100 000 flips per cell, over 4 000 of the plans above. A sound 128-bit hash flips 64 bits on average, and each output bit half the time (one sigma of a rate: 0.0016).

| Candidate | Anywhere: mean bits | Fewest | Rate of the least and most flipped bit | First 8 bytes: mean | Fewest | Rates | Last 8 bytes: mean | Fewest | Rates |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| fnv1a64x2 | 61.40 | 13 | 0.1259–0.5619 | 61.51 | 31 | 0.1259–0.5668 | 50.87 | 12 | 0.1259–0.5961 |
| fnv1a32x4 | 58.95 | 25 | 0.1259–0.5635 | 58.96 | 23 | 0.1259–0.5661 | 54.40 | 24 | 0.1259–0.5629 |
| cyrb128 | 64.00 | 37 | 0.4968–0.5046 | 64.00 | 42 | 0.4950–0.5048 | 63.98 | 39 | 0.4862–0.5055 |
| murmur3x86 | 63.99 | 40 | 0.4963–0.5033 | 63.97 | 41 | 0.4949–0.5049 | 64.03 | 40 | 0.4960–0.5047 |
| murmur3x64 | 64.01 | 35 | 0.4965–0.5033 | 64.00 | 37 | 0.4966–0.5046 | 64.02 | 39 | 0.4941–0.5056 |
| xxh32x4 | 64.03 | 40 | 0.4967–0.5042 | 63.99 | 41 | 0.4955–0.5042 | 63.99 | 42 | 0.4946–0.5040 |
| sha256x128 | 64.00 | 40 | 0.4949–0.5042 | 64.01 | 41 | 0.4948–0.5062 | 64.01 | 38 | 0.4959–0.5040 |

What this shows:

- **Both FNV candidates fail.** One output bit flips an eighth of the time: the lowest bit of an FNV-1a lane changes only when the lowest bit of an input byte does. A change in the last eight bytes moves 51 bits on average and as few as 12. This is the test that separates the placeholder from the rest.
- **`cyrb128` has a small bias at the end of the input:** an output bit at 0.4862 is more than eight sigma from a half. It is small, and it is there.
- **`murmur3x86`, `murmur3x64`, `xxh32x4` and SHA-256 show nothing** beyond what 384 cells of noise produce (the largest deviations are near three sigma).

## The choice

**MurmurHash3_x86_128, seed 0.** The output is the sixteen bytes the reference writes, in order, as lower-case hex.

| Criterion | Outcome |
| :-- | :-- |
| Sound as a fingerprint | Passes collisions and avalanche. Both FNV candidates fail avalanche; `cyrb128` shows a bias |
| Two implementations can agree | A published function with independent implementations in most languages. Checked against the C original on 84 inputs. `cyrb128` and `fnv1a32x4` have neither a specification nor a second implementation |
| Cost | Fastest of all on a whole plan by 1.8 times or more; level with the other 32-bit candidates on one node |
| Size | Largest, at 698 B. The core went from 11.1 to 11.7 kB gzip of a 30 kB budget |

`xxh32x4` is the runner-up: equally sound here, equally checkable, 265 B smaller, level on one node, and 2.8 to 4.0 times slower on a whole plan. It is four runs of a 32-bit hash with different seeds, a construction whose independence between seeds nobody has specified; MurmurHash3_x86_128 was designed as one 128-bit function. That, and the speed where inputs are large, decided it. The margin is not wide.

## What is not established

- **Resistance to deliberate collisions.** None of this tests it, and MurmurHash3 does not claim it. The spec already treats the hash as a fingerprint and compares canonical forms where a wrong match would change a result (§3.1). `sha256x128` is the measured price if that ever changes: three to four times the cost per node and 24 to 58 times the cost over a whole plan's bytes.
- **Other machines.** One shared x64 container. No phone, no Firefox, no Safari.
- **Small differences.** See "Machine".
- **Whether the cost of canonical bytes can be cut.** A node's JSON goes through a key-sorted copy and `JSON.stringify`, then `TextEncoder`. A serialiser that writes canonical bytes directly might halve the 5 µs. It was not tried: the canonical form is fixed by the spec, and E7 was about the hash.
