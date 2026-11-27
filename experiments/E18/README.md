# E18: A lowering that drops its argument

Issue #30, decision 0040. Three of the things the generated plans of `test/reference.test.ts` met on the baseline, and two that an independent review of the first answer to them found, measured here together because they are one thing.

**Hypothesis.** A test that is false for every row may be written as the constant it is. `isNull()` of a value whose type cannot hold NULL is false, and so is `isIn([])`; the server folds the first by the type anyway.

**Answer.** False, on every server asked. Written as a constant, each is wrong in some position on each engine. Written over its argument, so that the server evaluates it where the argument is evaluated, each is right in every position on both engines under both analyzers.

Six positions, on a Memory table and a MergeTree table, each with three rows and with none, and on the MergeTree table with rows also with `optimize_move_to_prewhere = 0`. "right" is right on all five.

| | 26.8, analyzer off | 26.8, analyzer on | Embedded 26.11 |
| :-- | :-- | :-- | :-- |
| **`b.isNull()`, `b` an `Int8`** | | | |
| as it stands, `(b IS NULL)`, which the server folds by the type | **error 44** where its `NOT` is a conjunct of `WHERE` and stands again as an output, on every table but the MergeTree with rows read through `PREWHERE`, once the server has compiled the expression (below) | right | right |
| the constant, `(0 = 1)` | **wrong** as the measure of a grouping with no key; **wrong** on the table with an undeclared `0` | **wrong** as the measure of a grouping with no key | **wrong** as the measure of a grouping with no key |
| over its argument, `(toNullable(b) IS NULL)` | right | right | right |
| **`b.isIn([])`** | | | |
| a bare `false` | **error 47** as the whole `WHERE` beside itself as an output; **wrong** as the measure of a grouping with no key; **wrong** on the table with an undeclared `0` | **wrong** as the measure of a grouping with no key; **error 36** as a key of `GROUP BY` or `ORDER BY` | the same two |
| `CAST(false AS Bool)` | **wrong** as the measure of a grouping with no key; **wrong** on the table with an undeclared `0` | **wrong** as the measure of a grouping with no key | **wrong** as the measure of a grouping with no key |
| the bound empty list, `(b IN {l:Array(Int8)})` with `l` sent empty | right | right | right |

- *The measure of a grouping with no key.* `SELECT (0 = 1) AS z FROM t` has no reduction in it, so it is no aggregation: a row for every row of the table, and none over an empty one, where `agg` gives one row. This is on every engine. Over its argument the measure still holds its reduction, `(toNullable(ifNull(sum(b), 0)) IS NULL)`, and the answer is one row.
- *Error 44* is `Cannot convert column not(isNull(b)) because it is non constant in source stream but must be constant in result`. The server folds `isNull(b)` to a constant by the type though the text names a column, and with the analyzer off it then has one name for a constant and for a column of the stream. The earlier printer never wrote the text twice in one `SELECT`; one stage does. Over `toNullable` nothing folds. It begins when the server compiles the expression, which is the next section; every statement of this table was asked with `min_count_to_compile_expression = 0`, so that it is compiled at first sight.
- *Error 47* is `Unknown column: false`: a bare `false` in the select list beside a `WHERE` that folds. *Error 36* is the server reading a bare `false` as the position of an output.
- *The table with an undeclared `0`* has a column named `0` (1, 0, 1) that no statement names, as a frame that does not declare it would leave it. `SELECT count() … WHERE <constant>` names no column of the table at all, the server picks one to read, it picks `0`, and with the analyzer off the folded filter takes that column (experiment E16): 2 where 0 is right. A spelling that names `b` makes the server read `b`: right. This holds for the bound empty list too, though the server folds it.
- *What a lowering cannot help.* On that table, with the analyzer off, a statement that names no column under a filter that names none is wrong whoever wrote it: `count()` under a comparison of two parameters counts 2, and a parameter as the only output under `CAST(false AS Bool)` comes back twice. That is the user's own text, and the printer cannot see the column (spec §17, issue #162).

## When error 44 begins

The first probes disagreed with each other: the same statement failed on one 26.8 server and was right on another, and on one it seemed to need a `DateTime64`. It is the server's state. A server compiles an expression to native code once it has met it `min_count_to_compile_expression` times, 3 by default (`compile_expressions`, on by default), and error 44 is what the compiled expression does with the analyzer off. So a statement is right three times and fails from the fourth, on a server that keeps running, and a test that asks once sees nothing.

One statement, the failing position above, asked several times in a row of a table of its own for each type, on a 26.8.49.6 container that had run nothing (`compiled.ts`):

| `(b IS NULL)` as it stands, analyzer off unless said | What came back, in order |
| :-- | :-- |
| `b` an `Int8`, the server's defaults, eight times | right, right, right, then **error 44** five times |
| the same table, then with `compile_expressions = 0`, three times | right |
| the same table, then under the defaults again | **error 44**: what is compiled stays compiled |
| an `Int16`, `compile_expressions = 0` from the first, eight times | right |
| a `UInt16`, `min_count_to_compile_expression = 0`, three times | **error 44** from the first |
| a `Float32`, and a `DateTime64(3)`, the defaults, six times each | right three times, then **error 44** |
| an `Int32` and an `Int64` with the analyzer on, compiled at first sight and not, six times each | right |
| a `String`, an `Array(Int8)`, a `Map(String, Int8)` and a `Tuple(Int8, Int8)`, compiled at first sight, six times each | right: the server does not compile these |
| **over `toNullable`** | |
| a `UInt32` under the defaults, eight times; a `UInt64`, the `Int8` table that failed, a `String` and a `DateTime64(3)`, compiled at first sight, six times each | right |
| an `Array(Int8)` and a `Map(String, Int8)` | error 43: the server makes neither Nullable |
| a `Tuple(Int8, Int8)` | right: this server makes a tuple Nullable |

On the embedded engine every row is right, but for the two the server refuses.

- *Which types.* The ones the server compiles a null test of: the numbers and the times asked here. A string, an array, a map and a tuple were right as they stand, compiled at first sight.
- *What this changes in how a lowering is checked.* A statement asked once on a server says what the server does the first time. The differential test now also runs with every expression compiled at first sight (the profile `min_count_to_compile_expression=0` of the conformance matrix); `run.ts` asks that way, and `guard.ts` both ways.

## The guard of a list beside an argument that can be NULL

S27: the empty list holds nothing, NULL included, and against any other list a NULL argument is unknown. `x IN l` alone is NULL for a NULL argument whatever the list, so beside an argument that can be NULL the test carries a guard, and the guard decision 0036 wrote, `(notEmpty(l) AND (x IN l))`, folds to a constant when the list is empty: a false operand decides an `and`. As a group key that is error 215 on 26.8 with the analyzer off, `Column n is not under aggregate function and not in GROUP BY`: the server drops the constant key and no longer takes the same text in the select list for a key. The earlier printer had it for a list bound empty; the generated plans met it at seed 3550 once the written empty list took the same form.

Seven spellings, in six positions (an output; the whole `WHERE`; a group key beside a measure that reads the argument; a sort key; its `NOT` as a conjunct of `WHERE` beside itself as an output; the measure of a grouping with no key, over a reduction), with the list empty and with the list `[2]`, on a Memory and a MergeTree table of three rows (the argument NULL, 2, 3) and on empty twins of them: 168 statements for each list under each analyzer, as the server stands and again with every expression compiled at first sight.

| Spelling | 26.8, analyzer off, the list empty | every other run: 26.8 with the list `[2]`, 26.8 with the analyzer on, embedded 26.11 |
| :-- | :-- | :-- |
| `(notEmpty(l) AND (n IN l))` | **error 215** as the group key, on all four tables | right |
| `((n IN l) AND notEmpty(l))` | **error 215** as the group key | right |
| `if(notEmpty(l), (n IN l), 0)` | **error 215** as the group key | right |
| `((n IN l) AND ((n IS NOT NULL) OR notEmpty(l)))` | right | right |
| `((n IN l) AND materialize(notEmpty(l)))` | right | right |
| `(materialize(notEmpty(l)) AND (n IN l))` | right | right |
| `ifNull((n IN l), if(empty(l), 0, NULL))` | right | right |

The last four say the same of every row, and nothing in them folds to a constant. Compiled at first sight changes no cell.

- *`((n IN l) AND ((n IS NOT NULL) OR notEmpty(l)))`* has no operand that decides it. For a NULL argument it is `NULL AND notEmpty(l)`: false for the empty list, NULL for any other. For any other argument it is `(n IN l) AND true`. It writes the argument twice, and that is its defect: a list test inside the argument of a list test, each beside a value that can be NULL, doubles the text at every level. `n.isIn([])` nested 1, 2, 4, 8, 12 and 16 deep compiled to 195, 393, 1 581, 25 341, 405 507 and 6 488 187 characters, where L13 says linear. The independent review of the build that wrote this spelling found it.
- *`((n IN l) AND materialize(notEmpty(l)))`* writes the argument once. `materialize` makes the emptiness of the list a column of every row where it was a constant, so the server folds nothing: for a NULL argument `NULL AND 0` is 0 and `NULL AND 1` is NULL. Either order of the two operands is right.
- *`ifNull((n IN l), if(empty(l), 0, NULL))`* writes it once too, and hides the test from the index.

**What each leaves of the index** (`read.ts`). Two MergeTree tables of 100 000 rows, eight to a granule, one row in a thousand NULL in `n`: one sorted by `n`, one with a minmax index on it. The spelling is the whole `WHERE` under `count()`. Rows read on 26.8.49.6, by its query log, the same under both analyzers unless said. The embedded engine has no query log: `EXPLAIN ESTIMATE` gives the same estimate on both engines in every cell, and the estimate is the rows read, give or take one, except for the `ifNull` spelling with the analyzer on:

| Spelling | `n` is the key, the list `[4242, 7]` | the key, the list empty | the key, under `NOT`, the list empty | a minmax index, the list `[4242, 7]` | a minmax index, the list empty |
| :-- | --: | --: | --: | --: | --: |
| `(n IN l)`, no guard | 16 | 0 | 105, **and counts 99 900 where 100 000 is right** | 48 | 0 |
| `(notEmpty(l) AND (n IN l))` | 16 | 1 with the analyzer off, 0 with it on | 1 | 48 | 1, or 0 |
| `((n IN l) AND ((n IS NOT NULL) OR notEmpty(l)))` | 16 | 0 | 105 | 48 | 0 |
| `((n IN l) AND materialize(notEmpty(l)))`, and the other order | 16 | 0 | 105 | 48 | 0 |
| `ifNull((n IN l), if(empty(l), 0, NULL))` | **100 000**, or 65 416 with the analyzer on | 0 | **100 000** | **100 000**, or 65 416 | 0 |

Under `NOT` with the list `[4242, 7]` every spelling reads all 100 000 rows, the bare test too. So the spelling that writes its argument once reads, in every case asked, exactly what the one that writes it twice reads. With the list empty `EXPLAIN indexes = 1` names no index under it, and the server reads nothing all the same.

**What decision 0040 took from it.** A lowering never drops its argument. A null test of a value whose type cannot hold NULL is written over `toNullable`, for the types whose test the server would fold and compile, and a written empty list is written as a bound one is, a parameter sent empty. The first answer to the errors was the constants, and they traded the errors for wrong rows. And the guard of a list beside an argument that can be NULL is the spelling that does not fold and writes its argument once, `((x IN l) AND materialize(notEmpty(l)))`.

## What was run

```
docker run -d --name exp-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.8
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/run.ts        # results/26.8.49.6.json
node --no-warnings experiments/E18/run.ts                                               # results/embedded.json
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/guard.ts      # results/guard-26.8.49.6.json
node --no-warnings experiments/E18/guard.ts                                             # results/guard-embedded.json
CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E18/read.ts       # results/read-26.8.49.6.json
node --no-warnings experiments/E18/read.ts                                              # results/read-embedded.json

# compiled.ts measures what a server does with a statement it has not met: give it a container of its own.
docker run -d --name e18-fresh -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28129:8123 clickhouse/clickhouse-server:26.8
CHDF_ENGINE_URL=http://127.0.0.1:28129 node --no-warnings experiments/E18/compiled.ts   # results/compiled-26.8.49.6.json
node --no-warnings experiments/E18/compiled.ts                                          # results/compiled-embedded.json
```

- `run.ts`: six spellings in six positions on four tables, under both values of `enable_analyzer`, and on one table once more without `PREWHERE`: 360 statements; eleven more on the table with the undeclared column, under both analyzers. Each is compiled at first sight.
- `guard.ts`: seven spellings of the guard in six positions on four tables, with two lists, under both analyzers, as the server stands and compiled at first sight: 1 344 statements.
- `compiled.ts`: one statement over thirteen tables, one for each type and setting, asked 106 times in all.
- `read.ts`: six spellings as the whole `WHERE`, on two tables, with two lists, as they stand and under `NOT`, under both analyzers: 96 statements, each explained, estimated and run.

Each answer is compared with rows worked out by hand. Run on 2026-11-27 on ClickHouse 26.8.49.6, in a container that had run nothing else, and on the embedded engine, chdb 26.11.1.1, where `enable_analyzer = 0` is accepted and ignored. The results as recorded are also what a container that had run thousands of other statements gave for `run.ts`, cell for cell.

**What it does not show.** Why error 44 spares a MergeTree table read through `PREWHERE`. Whether a compiled expression changes an answer anywhere else: these scripts ask their own statements, and the generated plans are what the differential test runs. A null test of an array, a map or a tuple in the other five positions: it was asked in the one that fails for a number, and was right. `transform_null_in = 1`, under which a NULL argument is never unknown (issue #145). The newest release image.
