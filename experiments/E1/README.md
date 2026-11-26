# E1: Namespaces and completion

Issue #12, milestone M0. Decision: `decisions/0013-namespaces.md`.

**Hypothesis.** Frozen own-property namespaces complete in editors and consoles without side effects, and sharing column expressions keeps a schema-changing verb cheap (O-1).

**Answer.** True, with two limits that the design does not cause and cannot remove.

- *Completion.* At 50, 400 and 1 600 columns and at 300 and 3 000 tables, the completers of Node's REPL, of Chrome DevTools and of Firefox's console list a namespace's names, and nothing of the page runs while they do: no getter, no trap, no request, no expression built, and the namespace is the object it was. The limits: Firefox offers at most 1 500 names until a prefix is typed, and no console offers a name that is an integer, such as `2024`.
- *Verbs.* A schema-preserving verb costs about 1 µs or less and under 1 kB whatever the width, in all three runtimes. A schema-changing verb builds one namespace and only the expressions it changed: on 400 columns, 25 to 48 µs and, in Node, 64 kB in 54 objects. That is linear in the width, and about a twentieth of what compiling the chain costs.
- *The alternatives lose.* Getters complete exactly as data properties do and cost 2.6 to 6.6 times as much to build after a verb. A Proxy is the cheapest thing to build and is offered by no console.

The experiment also changed three lines of `src/frame.ts`. A schema-changing verb allocated two to three objects per column that were neither expressions nor the namespace. With them gone, `assign` on 400 columns went from 870 objects to 54 and from 63 µs to 40 µs.

`db` is not built in `src/` yet. It was measured on a construction in this directory that follows spec §4.1, with every table a frame from the library's own `tableRef`.

## What was run

| File | Does |
| :-- | :-- |
| `designs.mjs` | The four namespace designs, each with optional counters on every getter and trap, and `db` built three ways |
| `bench.mjs`, `entry.mjs`, `run.mjs` | The timing benchmark, bundled once; the same script text runs in Node, Chromium and Firefox |
| `alloc.mjs` | Node only: bytes and objects allocated per call, and bytes retained |
| `ab.mjs` | Node only: `src/frame.ts` at 331aa2f and now, in one process and the same rounds |
| `variants.mjs` | Node only: three ways to write the loop in `namespace()` |
| `subjects.mjs`, `complete.mjs`, `cdp.mjs`, `rdp.mjs`, `inspected.mjs` | The completers of each runtime asked about the same objects, with instruments read before and after |
| `editor.mjs` | TypeScript's completion after `f.c.`, on the floor and the current compiler |
| `report.mjs` | Prints every table below, and the full completion tables, from `results/*.json` |

```
node experiments/E1/run.mjs          # about 10 minutes
node experiments/E1/alloc.mjs        # about 2 minutes
node experiments/E1/ab.mjs
node experiments/E1/variants.mjs
node experiments/E1/complete.mjs
node experiments/E1/editor.mjs
node experiments/E1/report.mjs
```

None of this is imported by `src/`, and none of it is a dependency. esbuild and both TypeScript versions are already development dependencies. Playwright is looked up on the machine. Firefox is whatever build `E1_FIREFOX` names, or `experiments/E1/.scratch/firefox/firefox`; a runtime that is absent is skipped, and the script says so. The build used here was Mozilla's own release, fetched for the experiment and kept out of the repository:

```
https://download-installer.cdn.mozilla.net/pub/firefox/releases/161.0/linux-x86_64/en-US/firefox-161.0.tar.xz
sha256 3e9b1e5132d7b53b1ad968c7300281e90e6a0ef57d0656b1516202d686d25733   (as in that release's SHA256SUMS)
```

## Designs

| Name | What it is | Why it is here |
| :-- | :-- | :-- |
| `share` | A frozen, null-prototype object of own data properties. A verb that changes the schema builds a new one and reuses the expression of every column it did not change | What `src/frame.ts` does. `bench.mjs` checks, in every runtime, that this copy builds what the library builds |
| `copy` | The same object, every expression rebuilt at every schema-changing verb | What sharing is supposed to beat |
| `getters` | A frozen, null-prototype object of own accessor properties. An expression is built when first read. A verb copies the descriptors of the columns it did not change, so those keep one memo | The "pure getters" of O-1 |
| `proxy` | A Proxy over a frozen empty object. Building one is constant work; the first read builds an index of names, and each read its expression | The cheapest thing a verb could do |
| `proxyListing` | A Proxy that answers `ownKeys`, which the language allows only over a target that is not frozen | Completion only: to see what a completer does with a Proxy that has names |

A frozen Proxy cannot list names. The invariants of a Proxy forbid `ownKeys` and `has` from reporting a key that a non-extensible target lacks, so `proxy` is frozen and reports nothing, and `proxyListing` reports names and is not frozen. Law L2 asks for both at once, and only a real object gives both.

`getters` and `proxy` are each written the best way found, not the first way. `getters` shares descriptors between frames, and `proxy` does no work per column until something is read.

## Tables and frames

- **Columns.** `col_0000` to `col_NNNN`, of six types in rotation: `Float64`, `String`, `UInt32`, `DateTime64(3, "UTC")`, `Int64`, `Bool`. Frames are built by the library's `tableRef`.
- **For completion,** eight of the columns are the names of law L2: `constructor`, `__proto__`, `then`, `ts`, `c`, `filter`, `http.route`, `2024`.
- **Verbs,** as the library is called: `filter(r => r.col_0000.gt(i))`, `sortBy("col_0002")`, `limit(n)`, `assign(r => ({ added: r.col_0000.add(i) }))`, `rename({ col_0002: "renamed" })`, `drop("col_0003")`, `select` of three names, and `select` of three expressions.
- **The chain** is ten verbs, two of which change the schema: filter, assign, filter, sortBy, rename, filter, sortBy, distinct, filter, limit.
- **`db`** is one database of 300 or 3 000 tables, which is the longest list a completer can be given. A table has 20 columns, or 100.

## Method

- **Timing.** As E7. Every task is calibrated to a batch of at least 120 ms, which also warms it up. Then nine rounds run every task once, in an order rotated per round. A cell is the **median round**. Results go into a sink.
- **The same bundled script** runs in the three runtimes. In Firefox it is evaluated through the web console actor, which is where a person would paste it.
- **Clocks.** Chromium's is coarsened to 0.1 ms outside a cross-origin isolated page and Firefox's to 1 ms. A batch is 120 ms, so that is under 1% of a reading.
- **Bytes allocated per call**, in two ways, because each has a known error.
  - *Heap difference.* `process.memoryUsage().heapUsed` before and after a run of calls that fits in the young generation, which is set to 64 MB so that no collection falls inside a run. The cost of the reading is measured and subtracted. Median of eleven runs. It is exact for small objects and too high when one object is large: space left at the end of a 256 kB page counts as used.
  - *Sampled.* V8's sampling heap profiler through `node:inspector`, with an interval of one byte, so that every allocation is a sample, and with collected objects kept. It also gives the object count.
  - Calibration: 100 small objects pushed to an array measured 6 360 B by the first and 6 370 B by the second. One array store of 98 352 B, which is the size of the dictionary behind a 1 600-column namespace, measured 128 000 B by the first and 98 400 B by the second. So the tables give both, and where they differ the sampled figure is the one to believe.
- **Bytes retained.** Heap in use after two full collections with 200 values held (3 for `db`), per value. Median of five.
- **Identity.** After each verb, every column expression of the result is compared with the input's by `===`.
- **Before and after.** `ab.mjs` exports `src/` at 331aa2f, bundles it and the working tree the same way, and times both in the same eleven rounds, so that the load on the machine falls on both.

## Machine

A shared cloud container, and not a quiet one.

| | |
| :-- | :-- |
| CPU | Intel(R) Xeon(R) Processor @ 2.10GHz (family 6, model 207), 4 logical cores, under a hypervisor |
| Memory | 16 GiB |
| System | Ubuntu 24.04.5 LTS in a container, Linux 6.18.44-fc-v880, x64 |
| Node | v22.23.5 (V8 12.4.254.21-node.57) |
| Chromium | 158.0.8127.36, headless shell, driven by Playwright 1.63.0 |
| Firefox | 161.0, Mozilla's release build, headless, driven over its Remote Debugging Protocol |
| TypeScript | 5.0.4 (the floor) and 7.0.2 (current) |
| esbuild | 0.28.2 |
| Date, commit | 2026-11-26, on top of 331aa2f |

**Read the numbers with this in mind.** Other jobs ran on the same four cores. The one-minute load average was 6.0 when the timing run began and 2.4 when it ended, between 2.5 and 5 during the allocation and completion runs, and 1.0 during the before-and-after run. An earlier timing run, made while the load was 22 to 28, gave medians up to 1.4 times these and single rounds up to 7.8 times their median; it was discarded and this one kept. Differences of a factor of two are real. Differences of 20% between designs, or between runtimes, are not established. Byte and object counts do not depend on load. The work was rebased onto 4be18ed after measuring; `src/frame.ts` did not change in between, and the Node timing run repeated there gave medians 0.72 to 1.16 times the ones below, 0.89 in the middle, with the same identity checks. Nothing here says anything about Safari, or about a phone.

## Results

### The library's verbs

Microseconds per call, whole verb. An asterisk marks a verb that changes the schema.

| | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `tableRef` | 13 | 114 | 602 | 12.9 | 118 | 618 | 16.2 | 139 | 660 |
| filter | 0.81 | 0.841 | 0.799 | 0.576 | 0.583 | 0.612 | 1.06 | 1.01 | 1.07 |
| sortBy | 0.244 | 0.267 | 0.242 | 0.244 | 0.251 | 0.26 | 0.496 | 0.502 | 0.512 |
| limit | 0.103 | 0.108 | 0.107 | 0.081 | 0.085 | 0.083 | 0.249 | 0.243 | 0.243 |
| assign * | 6.11 | 44.8 | 195 | 4.91 | 34.4 | 166 | 5.51 | 48 | 226 |
| rename * | 4.71 | 39.9 | 183 | 3.81 | 29.4 | 155 | 4.15 | 29.6 | 213 |
| drop * | 6.3 | 48.2 | 225 | 5.32 | 42.5 | 198 | 3.18 | 25.3 | 187 |
| select of three names * | 0.674 | 0.623 | 0.631 | 0.637 | 0.62 | 0.644 | 0.856 | 0.868 | 0.89 |
| select of three expressions * | 1.18 | 1.16 | 1.07 | 0.758 | 0.827 | 0.777 | 1.55 | 1.45 | 1.51 |
| chain of ten verbs, two * | 17.5 | 108 | 423 | 13.7 | 81.3 | 372 | 16.8 | 94.9 | 478 |
| *for scale:* `sql()` on that chain | 115 | 894 | 3,620 | 101 | 733 | 2,980 | 113 | 819 | 3,610 |

Fastest and slowest round as a fraction of the median:

| | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| filter | 0.89–1.29 | 0.93–1.16 | 0.93–1.31 | 0.81–1.32 | 0.83–1.13 | 0.82–1.21 | 0.90–1.25 | 0.95–1.09 | 0.82–1.18 |
| assign | 0.90–1.28 | 0.92–1.50 | 0.95–1.08 | 0.93–1.56 | 0.96–1.74 | 0.93–1.70 | 0.90–1.13 | 0.91–1.07 | 0.93–1.22 |
| drop | 0.93–1.27 | 0.95–1.32 | 0.93–1.51 | 0.92–1.21 | 0.88–1.55 | 0.90–1.42 | 0.92–1.30 | 0.91–1.67 | 0.87–1.16 |
| chain | 0.93–1.20 | 0.88–1.31 | 0.97–1.41 | 0.92–1.42 | 0.90–1.52 | 0.92–1.23 | 0.88–1.14 | 0.89–1.15 | 0.85–1.14 |
| `share`, one column added | 0.90–1.29 | 0.92–1.19 | 0.94–1.09 | 0.96–1.29 | 0.96–1.04 | 0.85–1.12 | 0.83–1.12 | 0.91–1.22 | 0.82–1.14 |
| `getters`, one column added | 0.81–1.58 | 0.86–1.12 | 0.79–1.79 | 0.91–1.40 | 0.79–1.34 | 0.86–1.33 | 0.85–1.28 | 0.95–1.14 | 0.89–1.46 |

The slowest single round of any task was 3.98 times its median in Node, 3.27 in Chromium and 1.74 in Firefox.

What this shows:

- **A schema-preserving verb does not see the width.** `filter`, `sortBy` and `limit` cost the same on 50 columns as on 1 600, and so does a `select` of three columns, whose namespace has three names.
- **A schema-changing verb is linear in the width,** about 0.1 µs a column: 25 to 48 µs on 400 columns and 155 to 226 µs on 1 600.
- **Compiling dwarfs it.** `sql()` on the ten-verb chain costs 7 to 9 times what building the chain costs, and on 400 columns 17 to 32 times one schema-changing verb. Whatever a namespace costs, it is not what a wide table makes slow.

### What is shared

By identity, and the same in all three runtimes.

| Verb | Same `c` | Expressions shared, of 400 | Expressions built | Column records reused |
| :-- | :-- | --: | --: | --: |
| filter, sortBy, limit | yes | 400 | 0 | 400 of 400 |
| assign of one column | no | 400 | 1 | 400 of 401 |
| rename of one column | no | 399 | 1 | 399 of 400 |
| drop of one column | no | 399 | 0 | 399 of 399 |
| select of three names | no | 3 | 0 | 3 of 3 |
| select of three expressions | no | 0 | 3 | 0 of 3 |
| the chain | no | 399 | 2 | 399 of 401 |

At 50 and 1 600 columns the counts are the same with the width changed. A `select` by expression gives its columns new names, so nothing is shared, and nothing should be.

### Allocation, in Node

Per call. "Heap" and "sampled" are the two methods above.

| | B heap 50 | B sampled 50 | Objects 50 | B retained 50 | B heap 400 | B sampled 400 | Objects 400 | B retained 400 | B heap 1 600 | B sampled 1 600 | Objects 1 600 | B retained 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `tableRef` | 26,200 | 23,700 | 326 | 11,100 | 197,000 | 162,000 | 2,060 | 83,000 | 644,000 | 639,000 | 8,040 | 329,000 |
| filter | 752 | 786 | 12.3 | 434 | 752 | 818 | 12.2 | 434 | 752 | 763 | 12.1 | 434 |
| sortBy | 504 | 516 | 10.2 | 227 | 504 | 521 | 10.2 | 232 | 504 | 515 | 10.2 | 232 |
| limit | 312 | 322 | 4.16 | 129 | 312 | 322 | 4.16 | 129 | 312 | 322 | 4.16 | 129 |
| assign | 10,700 | 10,600 | 51.2 | 4,530 | 64,400 | 63,600 | 54.2 | 30,200 | 257,000 | 245,000 | 66.2 | 118,000 |
| rename | 7,970 | 7,980 | 26.2 | 4,060 | 55,300 | 54,000 | 29.2 | 28,400 | 254,000 | 211,000 | 38.2 | 112,000 |
| drop | 8,660 | 8,680 | 26.4 | 4,110 | 64,200 | 62,200 | 33.2 | 29,400 | 256,000 | 242,000 | 35.2 | 114,000 |
| select of three names | 1,260 | 1,300 | 15.2 | 716 | 1,230 | 1,250 | 15.2 | 721 | 1,230 | 1,240 | 15.2 | 721 |
| select of three expressions | 2,780 | 3,100 | 58.2 | 1,120 | 2,710 | 3,100 | 58.2 | 1,120 | 2,660 | 3,050 | 58.2 | 1,130 |
| chain | 24,100 | 23,500 | 168 | 6,210 | 128,000 | 122,000 | 173 | 30,500 | 507,000 | 460,000 | 174 | 114,000 |

- **A schema-preserving verb allocates the same 4 to 12 objects at any width,** and no namespace.
- **A schema-changing verb allocates a number of objects that barely moves with the width:** 51, 54 and 66 for `assign`. Its bytes are linear, 150 to 210 B a column, and they are two things: the namespace, and the array of column records.
- **Half of a new namespace's bytes are thrown away at once.** A 400-property object is a hash table that V8 grows by doubling as properties are added: the profile of one `assign` shows tables of 24 640, 12 352, 6 208, 3 136 and 1 600 B, of which the first survives. JavaScript has no way to ask for the final size. Retained, the new frame costs 30 kB at 400 columns: 75 B a column.

### The designs, namespace alone

Microseconds.

After a verb that added one column:

| Design | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `share` | 3.43 | 27 | 140 | 2.7 | 21.9 | 120 | 2.47 | 34.2 | 174 |
| `copy` | 5.91 | 47.6 | 216 | 6.12 | 52.6 | 226 | 10.2 | 96.4 | 448 |
| `getters` | 18.8 | 148 | 720 | 16.6 | 145 | 610 | 10.1 | 90.7 | 448 |
| `proxy` | 1.07 | 1 | 1.06 | 0.81 | 0.756 | 0.655 | 1.94 | 1.91 | 2.13 |

After such a verb, and then three columns read, as a callback reads them:

| Design | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `share` | 3.35 | 27.2 | 150 | 3.04 | 21.4 | 112 | 2.39 | 34.7 | 191 |
| `copy` | 5.83 | 46.9 | 219 | 7.13 | 52.2 | 226 | 10.7 | 97.2 | 458 |
| `getters` | 16.9 | 141 | 605 | 17.2 | 134 | 559 | 10.4 | 85.8 | 413 |
| `proxy` | 4.57 | 26.9 | 120 | 3.2 | 16.7 | 63.7 | 6.41 | 18.6 | 66 |

Built from a schema, with nothing to reuse:

| Design | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `share` | 5.98 | 46.5 | 214 | 6.23 | 52.3 | 231 | 10.1 | 104 | 446 |
| `copy` | 6.01 | 52 | 212 | 6.12 | 50.8 | 225 | 9.91 | 110 | 434 |
| `getters` | 18 | 147 | 562 | 14.8 | 117 | 451 | 8.15 | 74.9 | 346 |
| `proxy` | 1.11 | 1 | 0.985 | 0.794 | 0.716 | 0.681 | 1.72 | 2.07 | 1.86 |

Built from a schema, and then every column read:

| Design | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `share` | 6.45 | 52.1 | 243 | 7.17 | 55.5 | 257 | 11.6 | 114 | 521 |
| `copy` | 6.51 | 50.3 | 244 | 6.91 | 55.7 | 251 | 10.7 | 108 | 510 |
| `getters` | 24.6 | 218 | 778 | 22.8 | 156 | 605 | 21 | 175 | 750 |
| `proxy` | 17.3 | 153 | 686 | 11.4 | 109 | 454 | 23.3 | 175 | 747 |

One column read from a namespace whose columns were all read before, in nanoseconds:

| Design | Node 50 | Node 400 | Node 1 600 | Chromium 50 | Chromium 400 | Chromium 1 600 | Firefox 50 | Firefox 400 | Firefox 1 600 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `share` | 9.69 | 11.5 | 11.8 | 10.4 | 10.3 | 12.1 | 22.9 | 23.3 | 25.9 |
| `copy` | 9.59 | 11.4 | 12.4 | 10.4 | 10.4 | 12.6 | 22.5 | 23.1 | 26.3 |
| `getters` | 16.9 | 19.9 | 21.4 | 16.3 | 20.6 | 19.1 | 60 | 60.3 | 64.8 |
| `proxy` | 44.5 | 51.1 | 56.4 | 38.7 | 43.2 | 47.3 | 101 | 113 | 106 |

Allocation in Node, for the namespace alone at 400 columns:

| Design | B, from a schema | Objects | B retained | B, one column added | Objects | B retained | B retained once every column was read |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| `share` | 89,500 | 811 | 63,100 | 51,400 | 13.1 | 24,800 | 63,100 |
| `copy` | 89,500 | 811 | 63,100 | 89,700 | 813 | 63,200 | 63,100 |
| `getters` | 150,000 | 1,220 | 90,400 | 150,000 | 1,620 | 48,900 | 129,000 |
| `proxy` | 1,110 | 6.13 | 1,110 | 1,110 | 6.13 | 1,110 | 68,200 |

What this shows:

- **Sharing is worth half.** After a verb, `share` costs 0.4 to 0.65 of `copy` in V8 and 0.25 to 0.4 in Firefox, and allocates 13 objects where `copy` allocates 813.
- **Getters are the worst design measured.** After a verb they cost five to six and a half times `share` in V8 and 2.6 to 4 times in Firefox. They take 1.7 times the bytes, twice the bytes retained once the columns are read, and every later read is 1.6 to 2.6 times as slow. They defer nothing that matters, because one function object per column costs more than the expression it puts off. The one case they win is a namespace built from a schema in Firefox and never read, by a quarter.
- **A Proxy is the cheapest to build,** 1 to 2 µs at any width. When a callback then reads a column it builds its index of names, and at 400 columns that costs what `share` cost in Node and somewhat less in Chromium and Firefox; at 1 600 it is still half to a third of `share` in those two. Every later read is four to five times slower.
- **So the only design that beats `share` on verbs is the one a console cannot complete,** which the next section shows.

### What the experiment changed in `src/frame.ts`

`alloc.mjs` first reported about 870 objects for one `assign` on 400 columns. Three things per column were neither an expression nor the namespace, and each had a one-line cause:

1. `namespace()` walked its columns with `for … of`. On this V8 the iterator result is one 40-byte object per column, and it is not optimised away there. `variants.mjs` isolates it: the counted loop allocates 50.5 kB where `for … of` allocates 67.7 kB, at no difference in time that this machine can show. Freezing the array is not the cause: an unfrozen one gives the same numbers.
2. `assign` and `rename` made a new `{ name, rt }` record for every column, changed or not.
3. Duplicate names were looked for in a `Set` built for the purpose. The namespace is already the set of names, so the check moved into the loop that fills it.

`variants.mjs` also tried building the namespace of an `assign` by spreading the old one, `{ __proto__: null, ...reuse }`. It is 2.6 to 3.2 times slower than adding the properties one at a time, so it was not taken.

Before and after, in Node, in the same rounds:

| | µs before 50 | µs after 50 | µs before 400 | µs after 400 | µs before 1 600 | µs after 1 600 | kB before 400 | kB after 400 | Objects before 400 | Objects after 400 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| `tableRef` | 12.4 | 12.2 | 103 | 100 | 522 | 547 | 184 | 168 | 2,430 | 2,030 |
| filter | 0.817 | 0.844 | 0.839 | 0.839 | 0.812 | 0.825 | 0.826 | 0.826 | 12.2 | 12.2 |
| select of three names | 0.727 | 0.61 | 0.733 | 0.593 | 0.736 | 0.608 | 1.75 | 1.28 | 28.2 | 19.2 |
| assign | 9.06 | 5.73 | 63.3 | 39.7 | 290 | 188 | 126 | 63.9 | 870 | 54.2 |
| rename | 6.21 | 4.59 | 46.1 | 36.1 | 242 | 174 | 118 | 55.4 | 842 | 30.2 |
| drop | 7.42 | 5.96 | 57.1 | 47.5 | 275 | 223 | 103 | 62.6 | 442 | 30.3 |
| chain | 21.5 | 16.6 | 134 | 95.6 | 652 | 444 | 247 | 124 | 1,790 | 154 |

The bytes here are heap differences, which read high when one object is large; the ratio is what the table is for. A round of the same task ranged from 0.89 to 1.36 of its median.

Schema-changing verbs are 17 to 37% faster and allocate 40 to 53% fewer bytes. What is left in `assign` on 400 columns is the namespace (27 of 40 µs) and the array of column records.

### `db`

One database of *n* tables. Every table is a frame from the library's `tableRef`, except in the last two rows. Milliseconds to build, and megabytes retained in Node.

| | Node 300 | Node 3 000 | Chromium 300 | Chromium 3 000 | Firefox 300 | Firefox 3 000 | MB retained 300 | MB retained 3 000 |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: |
| Every table a frame of 20 columns | 2.14 | 35.7 | 1.79 | 18.3 | 2.46 | 30.5 | 1.35 | 13.6 |
| Every table a frame of 100 columns | 11.7 | 177 | 7.97 | 119 | 10.9 | 118 | 6.42 | 64.3 |
| Every table a name-only handle | 0.063 | 1.11 | 0.059 | 0.699 | 0.084 | 1.05 | 0.048 | 0.541 |
| A Proxy, nothing built | 0.003 | 0.003 | 0.003 | 0.003 | 0.003 | 0.003 | 0.003 | 0.003 |

- **An eager catalog costs by the column, not by the table:** 0.3 to 0.6 µs and 215 to 230 B a column. 60 000 columns are 18 to 36 ms and 14 MB; 300 000 are 0.12 to 0.18 s and 64 MB.
- **A name-only handle costs 0.2 to 0.4 µs and 180 B a table.** Three thousand of them are 1 ms.
- The handle here is a frozen record with an empty `c`, not a frame, so the real one will cost somewhat more. The frames are the library's.

### Completion

Each completer was asked the same questions about the same objects. Before and after each question the instruments were read: counters on every getter and trap of the alternative designs; counters on `fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `Date.now`, `Math.random` and the timers; the page's request count; the number of live expression objects (in the two V8 runtimes); and, for each plain namespace, that it is still frozen, still without a prototype, and that every property is still a data property holding the object it held. Each question was asked seven times.

How each completer was reached:

| | |
| :-- | :-- |
| Node's REPL | `repl.start(...).completer(line, callback)`, the function Tab calls. One question was also typed, key by key, into a REPL given a terminal |
| Chrome DevTools | The calls its console makes for `expression.` and `expression[`, transcribed from the DevTools front end (`front_end/ui/components/text_editor/javascript.ts` and `front_end/core/sdk/RemoteObject.ts`, as read on 2026-11-26), sent over a CDP session of a page in Chromium, and over the inspector WebSocket of a second Node process: `Runtime.evaluate` with `throwOnSideEffect: true`, `timeout: 500`, `replMode: true`, `generatePreview: false`; for a Proxy, `Runtime.getProperties` with `ownProperties: true` to find its `[[Target]]`; then `Runtime.getProperties` with `ownProperties: false`, `accessorPropertiesOnly: false`, `nonIndexedPropertiesOnly: true`, `generatePreview: false`; then `Runtime.releaseObjectGroup` |
| Firefox | The `autocomplete` request of the web console actor, over the Remote Debugging Protocol. That is the request the Firefox console sends as a person types; the actor that answers it is Firefox's own |

**This is the protocol, not a person at a keyboard.** No DevTools panel and no Firefox console window was opened, so what each front end draws, how many rows it shows, and how it narrows the list as keys are typed were not observed. For Chrome the calls were transcribed by hand from the front end's source at one date, and a front end of another version may call differently. For Firefox and Node nothing was transcribed: their own completers answered.

Names offered, of the names there. In brackets, the median milliseconds of one question, round trip included.

| Typed | Names | Node's REPL | DevTools, on Node | DevTools, on Chromium | Firefox |
| :-- | --: | --: | --: | --: | --: |
| `c50.` | 48 | 48 (0.14) | 48 (1.9) | 48 (3.4) | 48 (7.8) |
| `c400.` | 398 | 398 (0.25) | 398 (3.3) | 398 (5.8) | 398 (4.2) |
| `c1600.` | 1 598 | 1 598 (0.81) | 1 598 (9.7) | 1 598 (13.9) | **1 499** (8.7) |
| `c1600.col_00` | 100 | 100 (0.5) | 100 (7.4) | 100 (16.0) | 100 (1.8) |
| `c1600[` | 1 600 | **0** | 1 599 (8.3) | 1 599 (13.1) | **1 500** (2.7) |
| `f400.c.` | 398 | 398 (0.19) | 398 (2.7) | 398 (6.4) | 398 (4.8) |
| `db300.db_00.` | 300 | 300 (0.15) | 300 (2.0) | 300 (5.7) | 300 (15.3) |
| `db3000.db_00.` | 3 000 | 3 000 (2.0) | 3 000 (18.0) | 3 000 (21.7) | **1 500** (9.9) |
| `db3000.db_00.table_00` | 100 | 100 (1.2) | 100 (13.7) | 100 (25.9) | 100 (2.3) |
| `db3000.db_00[` | 3 000 | **0** | 3 000 (15.0) | 3 000 (24.9) | **1 500** (4.0) |
| `db3000.db_00.table_0001.c.` | 20 | 20 (0.04) | 20 (1.1) | 20 (3.5) | 20 (1.6) |

After a dot, "names" counts the columns that are identifiers: all but `http.route` and `2024`. In every row above, in every runtime, **nothing ran**: no counter moved, no request was made, no expression was built, and every namespace was intact. `report.mjs` prints all 35 questions for each completer.

The same questions put to the alternatives, at 400 columns:

| Typed | Names | Node's REPL | DevTools, on Node and on Chromium | Firefox |
| :-- | --: | :-- | :-- | :-- |
| `g400.` (getters) | 398 | 398. Nothing ran | 398. 399 accessors listed, none called | 398. Nothing ran |
| `p400.` (frozen Proxy) | 398 | **0.** `ownKeys`, `getOwnPropertyDescriptor` and `getPrototypeOf` traps ran | **0.** The Proxy is replaced by its target, which is empty. Nothing ran | **0.** The `ownKeys` trap ran |
| `pl400.` (Proxy that lists) | 398 | 398. The same three traps ran, and one expression was built | **0.** Replaced by its target. Nothing ran | 398. The `ownKeys` trap ran |
| `pdb3000.db_00.` (Proxy `db`) | 3 000 | 3 000. The `get` trap ran and a database was built | **0.** Refused: "Possible side-effect in debug-evaluate" | **0.** Nothing ran |

The control: one column of each lazy namespace was then read on purpose, and in every runtime each getter counter and each `get` counter moved by one, and one expression was built. The instruments see what they are there to see.

What this shows:

- **The hypothesis holds for the design under test, in all three.** Every name that is an identifier is offered at 50, 400 and 1 600 columns and at 300 and 3 000 tables, except where Firefox cuts the list, and completing changes nothing and runs nothing.
- **Firefox offers at most 1 500 names.** At 1 600 columns and at 3 000 tables the list stops there, in the order the names enumerate. Once a prefix is typed, every match is offered: all 100 of `col_00…` and of `table_00…`. The limit is in Firefox (`MAX_AUTOCOMPLETIONS` in `devtools/shared/webconsole/js-property-provider.js`), and it would apply to any design.
- **A name that is an integer is offered by no console.** `2024` is missing after `c[` in DevTools, which asks for non-indexed properties only, and in Firefox; Node's REPL offers identifiers only. It is reachable, as `c["2024"]` and `frame.col("2024")`. It also enumerates first whatever its position, because integer keys always do: `Object.keys(frame.c)` is not the column order when a column is named that way, and `frame.cols` is.
- **`http.route` is offered after `c[`** by DevTools and by Firefox. **Node's REPL completes after a dot only,** so there it is typed in full.
- **The names of L2 are no trouble.** `constructor`, `__proto__`, `then`, `ts`, `c` and `filter` are offered after `c.` like any other, and `f400.` offers the verbs and `c`, and no column.
- **A getter is safe to complete.** All three list accessors without calling them. Getters fail on cost, not on completion.
- **A Proxy cannot be completed.** A frozen one has no names to give. One that gives names is not frozen, DevTools looks through it to its target and offers nothing, and Node and Firefox run its traps to make the list, which is code of the page running during completion. Where reaching the namespace itself goes through a Proxy, DevTools and Firefox refuse to evaluate it.
- **Completion is fast enough at these sizes.** The slowest median was 26 ms, for 3 000 tables in DevTools on Chromium, and it is linear in the number of names: about 8 µs a name there.
- **Typing it for real agreed.** `c1600.th` and Tab, typed into a Node REPL with a terminal and its preview on, left the line as `c1600.then`, and nothing ran.

Printing was looked at too, because a console prints what it completes. DevTools and Firefox print a namespace of 400 or 1 600 columns or of 3 000 tables in 0.3 to 13 ms, as a preview of 5 to 10 properties, and run nothing. Node's REPL prints every property in full: 4 ms for 400 columns, 11 ms for 1 600, and 94 ms for a database of 3 000 tables, as a wall of text. Nothing runs there either.

### Editors

Completions after `f.c.` in a file that declares the table with `tableRef` and is typed by `spec/contracts.ts`. "Cold" is the first request on a program never checked. "Per keystroke" is the request after each of five more characters, median and range. Milliseconds.

| Columns | 5.0.4 offered | 5.0.4 cold | 5.0.4 per keystroke | 7.0.2 offered | 7.0.2 cold | 7.0.2 per keystroke |
| --: | --: | --: | --: | --: | --: | --: |
| 50 | 50 | 196 | 11.8 (11.4–15.8) | 50 | 67 | 4.1 (3.3–6.7) |
| 400 | 400 | 201 | 24.3 (22.4–38) | 400 | 74 | 7.9 (6.9–13) |
| 1 600 | 1 600 | 186 | 52.8 (50.3–74.1) | 1 600 | 114 | 28.6 (22.8–39.2) |

5.0.4 is its language service, called in this process after one warm-up pass. 7.0.2 is its language server, `tsc --lsp --stdio`, asked `textDocument/completion`. Every column is offered at every width, and a keystroke on 1 600 columns costs 53 ms on the floor compiler and 29 ms on the current one. This is one table in one file. What a wide catalog costs to type-check is E11's question, and no editor was driven.

## What was not measured

- **A person typing in DevTools or in the Firefox console.** The protocol of each was driven, not its window. For Chrome the calls were transcribed from source.
- **Google Chrome itself.** Chromium 158, headless shell.
- **Safari, and any phone.** One x64 container.
- **`db` as the library will build it.** There is no catalog in `src/` yet. The frames in it were the library's; the object holding them, and the name-only handle, were built here.
- **More than one database,** and catalogs whose tables differ in width.
- **Verbs that are not built:** `join`, `last`, `cached`, `expect`, `withRoles`, and so the narrowing of a hint union.
- **Allocation outside Node.** Chromium has a newer V8 than Node 22, and Firefox another engine; only their times were measured.
- **What 250 kB per verb does to garbage collection** in a long session on a 1 600-column table. The times include whatever collections fell in the batches, and nothing looked at pauses.
- **An editor.** The language service and the language server were called directly.
