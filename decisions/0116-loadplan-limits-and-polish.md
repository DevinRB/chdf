# 0116: Confirm `loadPlan` limits, canonical ordering, IR version rule, and compiler bounds (#96)

2026-12-06 · accepted · closes #96

## Context

Issue #96 recorded eight concrete `loadPlan` rules and defaults introduced in #24 (`src/load.ts`) that were pinned in `test/load.test.ts` but not yet formally confirmed in a decision record or stated in `spec/spec.md` §3.1, alongside four implementation findings discovered while building `loadPlan`.

## Decisions

### 1. Confirmed `loadPlan` defaults and rules (§3.1, L11, L13)

| Rule | Confirmed behavior |
| :-- | :-- |
| Default `maxNodes` | `10_000` (overridable via `LoadOptions.maxNodes`). |
| Default `maxDepth` | `256` (overridable via `LoadOptions.maxDepth`). |
| Node counting | Every plan node, expression node, law, role declaration, and name entry in a list of names (`drop`, `rename`, join keys, law columns) counts as 1 node so a plan at `maxNodes` cannot carry unbounded name lists. Depth is the number of counted nodes on the longest path from root. |
| String length & total bytes | No separate byte or string-length cap inside `loadPlan`; the loader walks inputs in linear time, leaving HTTP/body size caps to the transport or host. |
| IR version rule | `irVersion` must match `N.N.N` and is rejected with `E-IR` when syntactically invalid or when its major number exceeds the compiler's major version. Minor and patch differences within the same major load and preserve their version string under `planHash`. |
| Canonical JSON key order | Object keys in canonical JSON are sorted by UTF-16 code-unit order (standard JavaScript `<` / `>` string comparison), matching ECMAScript and `canonicalText()`. |
| Unrecognized AST node kinds | Rejected with `E-IR` in both `"safe"` and `"trusted"` modes (all v0.5 contract nodes are now built). |
| Transparent `Proxy` objects | Accepted when exposing valid own enumerable data properties without throwing. `loadPlan` reads each own data property once without invoking getters, `toString`, `toJSON`, or prototype chains, and returns a fresh deeply frozen copy. |

### 2. Resolution of the four side findings in #96

1. **Deep plans and deep expressions in compilation (L13):** Plan-chain traversal (`source` chains of 4,000+ verbs) in `src/plan.ts`, `src/bind.ts`, and `src/sql.ts` already uses explicit-stack loops with zero recursion depth. For deeply nested expressions on built plans (which bypass `loadPlan`'s `maxDepth`), `Binder.ex` in `src/bind.ts` now enforces a bounded maximum expression nesting depth of `512` (safely above `loadPlan`'s default `256` and safely below V8/SpiderMonkey/JSC call-stack limits), rejecting runaway expression trees with `E-IR` instead of an uncaught `RangeError`.
2. **`drop` and `rename` validation on loaded plans:** Pass 1 (`src/bind.ts`) replays `drop` and `rename` through `frame.drop(...)` and `frame.rename(...)`, rejecting unknown column names with `E-NAME` on both built and loaded plans.
3. **`t.Enum` validation:** `enumOf()` in `src/types.ts` already caps `Enum8` (`-128..127`) and `Enum16` (`-32768..32767`) numeric codes (rejecting out-of-range or >65,536-label enums with `E-TYPE`). `quoteLabel()` in `src/types.ts` now also rejects lone surrogates (`illFormed()`) with `E-TYPE`.
4. **Unified operator and node-kind tables:** `src/load.ts` imports `BINARY`, `UNARY`, `BUILTINS`, `KERNELS`, and enum option tables directly from `src/expr.ts`, and `test/builders.test.ts` asserts bidirectional parity.

## Consequences

- `spec/spec.md` §3.1 documents the confirmed `loadPlan` limits, node-counting rule, UTF-16 canonical key order, and IR version rule.
- `src/types.ts`, `src/bind.ts`, `test/types.test.ts`, and `test/load.test.ts` enforce and pin the remaining findings.
