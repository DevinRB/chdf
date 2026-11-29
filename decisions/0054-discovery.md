# 0054: A value list's search, and info()

2026-11-29 · accepted with issue #36 (A14)

**Context.** A14's acceptance has two parts. `distinctValues` and `valueCounts` must compile as ordinary plans, `search` included. `info()` must report type, roles, domain and origin through a chain. The verbs were built without `search`, and `info()` refused by name.

**Decision.**

1. *A search is a filter before the value list* (§4.4, amended).
   - The column's text begins with the search's text (`str.startsWith`) or contains it (`str.contains`).
   - Unless `ignoreCase` is false, both sides are in lower case first (`str.lower`).
   - An Enum's text is its label: the column is cast to `String`, which is the server's `toString`.
   - NULL has no text, so a search leaves it out. The empty search keeps every other value.
   - The text is a `String` literal, or a parameter written without a type, which is a `String` with no domain (S25). An omitted optional parameter takes the search away (S26).
   - A typed parameter is `E-TYPE`, since the contracts take a string or a placeholder. So is a `match` other than `"prefix"` or `"contains"`, an `ignoreCase` that is not a boolean, and a search of a column that is neither text nor an Enum.
2. *Three built-ins compile, for everyone: `str.lower`, `str.startsWith` and `str.contains`.* The node a search writes is the node `.str.*` writes, so building the search builds them. They lower as follows (pinned on the engine):
   - `str.lower` is `lowerUTF8`. Its lower case is Unicode's, as JavaScript gives it: a final sigma is `ς`, `İ` is two characters, `ẞ` is `ß`. That is the same on 26.8 and 26.11.
   - `str.startsWith` is `startsWith`.
   - `str.contains` is `position(…) > 0`, which in UTF-8 finds a needle by its characters. A needle is text, never a pattern: `%` and `_` are themselves.
   - The server lowers no `FixedString` and finds no needle in one. So a `FixedString` is read as its text first, `toString`, padding and all.

   The other built-ins stay with A8. The cast of an Enum to `String` is the one cast besides `widen()` that compiles. Every other cast still waits for its lowering.
3. *`loadPlan` reads what a search writes* (§5.1, amended). The needle of `str.contains` and the prefix of `str.startsWith` may also be a `String` parameter, or the `str.lower()` of one or of a literal. Nowhere else does the loader read anything but a literal in a built-in's argument.
4. *`frame.info()`* (`src/info.ts`).
   - *Origin.* Each column's catalog column is traced by name down the plan as written, verb by verb, as a loop (L13):
     - a filter, a sort, a limit, a distinct, a role declared and a law keep every column;
     - a `select`, an `assign` and a grouping's keys keep a column that is only a column;
     - a `rename` moves it, and a `drop` removes it;
     - a join adds its right side's columns under the names it gives them (S9), its keys being the left side's;
     - a semi or an anti join adds none.

     A verb that is not built keeps no origin through it yet.
   - *What the catalog says.* A catalog keeps what its snapshot says of each table beside the columns a frame's sources hold for it. So a column with an origin reports that column's comment, key flags and domain (closed and declared). It reports the catalog's type text and `dtype` while its type is the catalog's. A computed column, and a column of an offline frame, has the domain of its type: an Enum's labels and a Bool's two values are closed, and a declared list suggests. It has the type text of its type and no `dtype`.
   - *A left join's right side keeps its origin* (§4.4, amended). It holds the catalog column's values, or NULL where no row met it. It is nullable, and its type text is no longer the catalog's.
   - *Roles* are what `roles()` reports of the frame, by column.
   - *`constraints`* are those of the origin tables whose shape was not recognised.
   - *`text`* is the same as a table, for a console.
5. *`chdf.info()`* lists every table the snapshot describes: engine, sorting and partition key, totals, comment and number of columns. It also lists every dictionary. Every table of a snapshot is opened, and none has `observedAt`: what was observed is the connection's to add (§4.5).
6. *The fixture case "info(): the domains" asks the catalog's frame.* It asked `orders.info()` of the offline `tableRef`, which cannot know the CHECK that declares `tier`'s list, and its expected rows are the catalog's. Its chain is now `catalog(snapshot).db.discovery!.orders!.info()`, computed by the build alone, and its expected rows are unchanged.
   - The owner was asked on 2026-11-29. The question was whether to change that chain, with the expected rows the same, and record it as re-read by the owner. The owner answered: "Approve".
   - `fixtures/reviewed.json` records the review on that day under this decision. The review of 2026-11-28 (decision 0044) stands for every other table and case, which are as the owner read them then.

**Evidence.**

- *Engine pins* (`S19, S25, S26 [fixture]` in `test/engine.test.ts`). Each runs on the embedded engine with the old analyzer on and off, and on 26.8 and 26.11. They cover:
  - prefix and substring, in either case and in case kept, beyond ASCII;
  - a `LowCardinality(Nullable(String))` with NULL;
  - a `FixedString`, lowered and as it is;
  - an Enum's labels, in the Enum's order;
  - `%` and `_` as text;
  - an optional parameter left unbound, bound and omitted;
  - a hostile needle;
  - each `E-TYPE`;
  - the lower case of `ΟΔΟΣ`, `İ`, `ẞ` and `ǅ`, held to JavaScript's.
- *The reference interpreter* evaluates the three built-ins and the cast of an Enum. The generator draws them on a stream of its own (`texts`): one criterion in ten over text is a test of it, and four value lists in five over text or an Enum have a search, a parameter for it in three of ten. Over 3000 generated cases there are 191 tests of text and 54 searches, 12 of them of an Enum.
- *Two defects, found and fixed.* The long differential run (3000 cases) found them:
  - `position` refuses a `FixedString` haystack;
  - the scan for the known server defect `pow-out-of-range` did not look down a join's right side, so a case it should avoid was drawn. `expressions` now walks right sides.
- `test/info.test.ts` holds `info()` of a catalog's table, through a chain, through each kind of join, of an offline frame, and of a catalog. `loadPlan` round-trips four search plans in the builder corpus, one for each form of the needle.
- *Dogfood.* The status issue prints `info()` of `issues`, `pulls` and `runs` under "The data". The question `spec-pulls`, which waited for `str.startsWith()`, answers.
- The core grows from 54.1 kB to about 56.7 kB gzip, inside the size gate's margin.

**Consequences.** A14 is done. A console can draw filter controls from `info()`, and a typeahead from a value list with a search, compiled, sealed and bound like any query. What would reopen this:
- a server whose `lowerUTF8` departs from Unicode's lower case;
- a verb that changes a column while keeping its name, which origin tracing would have to stop at;
- the observations of a connection (§4.5), which `info()` will add to a domain once W2 reads them.
