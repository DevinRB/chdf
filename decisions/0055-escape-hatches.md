# 0055: The escape hatches, fn, aggFn and sql, and O-8

2026-11-29 · accepted with issue #188 (A16)

**Context.** The owner put the escape hatches in M1A (decision 0048). They are how a user reaches a server function chdf does not list, so that everything else can stay strict (§5.5):
- `fn.<name>(...)` calls a scalar function the server lists;
- `aggFn.<name>(...)` calls an aggregate;
- `` sql`...` `` writes a raw fragment.

Each refused by name. The plan nodes they write, `call`, `aggCall` and `raw`, were in the contracts and refused by the loader.

O-8 asked whether the `fn` namespace should be a static list generated from the server, or one built when a connection opens.

Rule 8 of §3.1 asks that a function name be "checked against the server's list". Offline there was no list to check against. A server aggregate called as a scalar is the silent failure that check exists for: `fn.sum(r.price)` writes `sum(price)`, which makes the whole query an aggregation and returns one row where the chain means one per input row.

**Decision.**

1. *The snapshot lists the server's functions* (contracts: `CatalogSnapshot.functions`, `ServerFunctions`, optional).
   - `chdf pull` reads them with two more metadata statements: `system.functions`, scalars and aggregates, and `system.aggregate_function_combinators`. Neither reads a database.
   - A catalog keeps the list beside the columns of each of its tables.
   - A snapshot pulled without the list still loads.
2. *A call is held to that list at plan compile* (pass 1).
   - A name the list does not have is `E-NAME`.
   - A scalar called with `aggFn`, or an aggregate with `fn`, is `E-TYPE`. That catches the silent failure above.
   - An aggregate is one the server lists, or one followed by combinators it lists (`sumIf`, `sumOrNull`, `uniqStateIf`), tried longest first.
   - Names are matched as written.
3. *Where no list is known, no call compiles.* That covers a `tableRef` and a snapshot pulled without functions: either is `E-NAME`, with the fix of pulling again. "Never spliced unchecked" means this. A call that `loadPlan` read in safe mode with its name in `allowFunctions` is the exception, since the reader's allow-list is the check there (L11). The mark survives pass 2.
4. *Safe mode* refuses every `raw` node, and every `call` or `aggCall` outside `allowFunctions` (L11). Trusted mode reads both, and plan compile then holds each call to the list. `allowFunctions` is a list of function names: a name off the grammar is `E-NAME`, and anything else is `E-TYPE`.
5. *What they take.* An expression is a node. A plain value is a literal of its own type, so it travels as a parameter (L8):
   - an integer is `Int64`, and any other number `Float64`;
   - a `bigint` is `Int64`, else `UInt64`, else `Int256`;
   - a string is `String`, a boolean `Bool`, and a `Date` `DateTime64(3, 'UTC')`.

   A parameter needs a type of its own. `null` waits for `lit(null, type)`.
6. *Grain.* A call or a fragment is a reduction where what it holds is; it may not hold both kinds (`E-COMBO`). An aggregate holds row expressions. A fragment whose own text aggregates is still a row expression: the aggregate is `aggFn`'s.
7. *Type.* The type table knows no server function, so what a call or a fragment gives has no type offline (`UNKNOWN`, an opaque type with no text). It can be selected, grouped by and tested for NULL. Every other operator is `E-TYPE` until `.as(type)` states the type.
   - `.as` now lowers, for any expression: the argument as written, typed as stated. The type text reader in the loader now reads `Nullable`, `LowCardinality`, `Array` and `Map`, so a stated type such as `Nullable(UInt8)` loads as itself. A literal of a wrapped type is still refused.
8. *Lowering* (pinned on the engine):
   - a call is `name(args)`, its name held to the grammar again where it is printed;
   - an aggregate is one of the stage it stands in, as a kernel is;
   - a fragment is its text with each interpolation in parentheses, and the whole in parentheses.

   A fragment's text names no column: columns go in as interpolations. `params` are empty, since no builder writes a parametric aggregate yet, and `loadPlan` refuses a call that has some.
9. *Opaque.*
   - The ledger has an `opaque` entry for each call, aggregate call and fragment (sources `fn`, `aggFn`, `sql`).
   - `sql().opaque` lists their paths in the plan as written, in the source map's convention.
   - `info()` gives such a column no type text.
   - Roles are dropped for their outputs, as for any computed column: `verbs.json` rows `fn.*` and `sql`.
10. *O-8 is closed: neither.*
    - `fn` keeps the contracts' index signature. Under `noUncheckedIndexedAccess` a member is asserted with `!`, as a column of a dynamic frame is.
    - The namespace is checked rather than typed: against the snapshot's list at plan compile, and against the connection's when W1 attaches one.
    - A generated static list was not taken. `fn` is one export for every catalog and server, so it cannot carry one server's list. 1 900 names would also cost every program's type check.

**Evidence.**

- *Engine pins* (`L8, L11 [fixture]` in `test/engine.test.ts`), on the embedded engine with the old analyzer on and off, and on 26.8 and 26.11. They cover:
  - scalar calls with a typed parameter, in a projection and in a filter, and a stated number under arithmetic;
  - server aggregates with `If` and `OrNull`, and a fragment over a reduction in a grouping;
  - every well-formed value of the injection corpus through `sql` and through `fn.concat`, each arriving as itself and none in the SQL text;
  - each refusal by the server's list, and a `tableRef` refused;
  - the opaque paths and the ledger;
  - safe mode refusing a fragment, refusing a call it does not allow, and compiling one it does.
- *L12 property.* The role generator now draws server functions and fragments in projections. The rows `fn.*` and `sql` of `verbs.json` are held, and `test/roles.test.ts` no longer lists them as not built.
- *Builder corpus.* Every field of `call`, `aggCall` and `raw` round-trips through `loadPlan`, with safe mode held to refusing the fragment and a call left off the allow-list.
- *Permalinks.* The malicious corpus marks the four entries that only safe mode refuses, and adds six that neither mode reads: a name with a parenthesis or a space, an empty fragment, an empty text, a number for text, and a call with parameters.
- *Generator.* The differential generator draws `.as` stating a criterion's own type, and the reference interpreter evaluates it. `fn`, `aggFn` and `sql` are not drawn, since only the server can evaluate them.
- *Snapshots.* The committed snapshots were pulled again and list the embedded engine's 1 711 scalars, 282 aggregates and 15 combinators.
- *Dogfood.* The question `opened-weeks` groups issues by `fn.toMonday!(r.created_at).as(t.Date)` and answers.
- *Size.* The core is 58.5 kB gzip, up from 56.6, inside the size gate's margin and 1.5 kB under the ceiling of 60 kB (decision 0043). The next package will reach that ceiling, which moves only by a decision of the owner: issue to follow.

**Consequences.** A user can reach any function the server lists, and a mistaken one is refused before it runs: an unknown name, or an aggregate in a row expression. What would reopen this:
- a server whose aggregate names the combinator rule misreads;
- a type table of server functions, which would type a call with no `.as`;
- parametric aggregates, which need a builder for `params`;
- `connection.query` (W1), which takes a fragment as a whole query.
