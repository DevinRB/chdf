# 0009: The plan hash is MurmurHash3 x86 128-bit, computed when asked for

2026-11-26 · accepted · issue #18

**Context.** Spec §3.1 fixes that `planHash` is synchronous, 128 bits over each node's canonical bytes, and a Merkle hash, and left the function as a hypothesis for M0: that such a hash "adds no measurable cost to building a chain", with "hash lazily at `sql()`" as the branch if it does. `src/plan.ts` carried a placeholder, two 64-bit FNV-1a passes in BigInt over the whole canonical plan, with no per-node hashes. Experiment E7 measured seven candidates.

**Decision.**

1. **The function** for IR version 0.5 is MurmurHash3_x86_128 with seed 0. Its value is the sixteen output bytes in the order the reference implementation writes them, as 32 lower-case hex digits.
2. **A node's hash** is that function over the node's canonical JSON, UTF-8, with its child node replaced by the child's hash. **A plan's hash** is that function over the canonical plan with `root` replaced by the root's hash, so the IR version, and later `quantize`, are under it.
3. **Hashes are computed when first asked for, and kept per node** for as long as the node lives. No verb computes one. `planHash()` and `sql()` ask.
4. **Changing any of the three is an IR version change.** `test/plan.test.ts` pins the function against the C original and pins the hashes of four plans.

The hypothesis as the spec worded it is false, and the spec's own branch is the one taken. The function is not the reason.

**Evidence.** `experiments/E7/README.md` has the method, the machine, every number, and the scripts. Node 22.23.5 and headless Chromium 158 on a shared four-core cloud container that was busy during the runs; medians of nine rounds.

| | Node | Chromium |
| :-- | --: | --: |
| The function over a 10-node plan's bytes (1.7 kB) | 1.5 µs | 1.5 µs |
| The function over a 1 000-node plan's bytes (193 kB) | 0.12 ms | 0.12 ms |
| The placeholder's function over the same 10-node bytes | 304 µs | 199 µs |
| One plan node hashed, everything included | 4.7 µs | 5.0 µs |
| … of which canonical JSON and UTF-8 encoding | 3.8 µs | 3.3 µs |
| One verb built, for scale | 3.7 µs | 2.4 µs |
| One node compiled by `sql()`, for scale | 4.8 µs | 5.4 µs |
| `planHash()` on a plan never seen, 10 / 100 / 1 000 nodes | 58 µs / 0.61 ms / 6.1 ms | 54 µs / 0.57 ms / 6.0 ms |
| `planHash()` after one more verb, 10 / 100 / 1 000 nodes | 4.9 / 5.1 / 5.0 µs | 6.9 / 6.3 / 6.2 µs |
| The placeholder's `planHash()`, 10 / 100 / 1 000 nodes | 0.27 / 2.8 / 33 ms | 0.21 / 1.9 / 19 ms |

- *Why not the placeholder.* BigInt arithmetic costs 100 to 175 ns a byte: it was about 70% of `sql()` on a 10-node chain. FNV-1a also fails avalanche: one output bit changes for an eighth of single-bit input changes, and a change near the end of the input moves as few as 12 of 128 bits.
- *Why this function.* Among the candidates that need no BigInt it is the fastest over a whole plan by 1.8 to 4.0 times, it passes both quality tests, and it is a published function with independent implementations, which the spec asks for when it says two implementations must agree. The JavaScript agrees with the C original on 84 inputs covering every tail length. It is the largest candidate at 698 B gzip: the core went from 11.1 to 11.7 kB of 30.
- *Collisions.* Two million distinct generated plans, a third of them differing in one value only: no colliding pair at 128 or at 64 bits, for the function and for `planHash()` as shipped. Each 32-bit word alone gave 447 to 495 pairs where chance predicts 466, and a control with 32 bits of information was caught 475 times at full width, so the test is known to count. It does not rank sound functions: the placeholder passed it too.
- *Why not at every verb.* One node's hash costs more than the verb that makes the node, and two thirds to four fifths of that is producing canonical bytes, whichever function follows. The four 32-bit candidates are indistinguishable at this size.

**Consequences.**

- Building a chain costs nothing for the hash. The first `sql()` or `planHash()` on a new chain pays about 6 µs a node, which is a little more than compiling it; a 10-verb chain pays 0.06 ms once. After that, one more verb costs one node whatever the length of the chain.
- On a plan never seen, the Merkle form costs about twice a single pass over the whole canonical plan, because each node is serialised separately. That is the price of the constant cost afterwards and of per-node hashes for recognising equal subplans.
- `sql()` on a 10-node chain went from about 0.36 ms to 0.05 ms in Node.
- Only `source` is a child today. A node with other children (`join`, `asofJoin`, `union`) replaces each of them by its hash in the same way when it is built; the rule in spec §3.1 already says "each child node".
- The hash is a fingerprint. MurmurHash3 does not resist deliberate collisions and this experiment did not test for them. Spec §3.1 already requires canonical forms to be compared wherever a wrong match would change a result, and that stays necessary.

**What would reopen it.**

- A consumer that needs the hash to resist an adversary without comparing canonical forms. SHA-256 cut to 128 bits was measured as the alternative: three to four times the cost per node.
- A cheaper way to produce a node's canonical bytes. It would make the hash at every verb affordable, and would be a change to how fast, not to what the bytes are.
- A measurement on a phone, or on Firefox or Safari, that disagrees. Only one x64 container was measured.
- A new IR version, which may choose again.
