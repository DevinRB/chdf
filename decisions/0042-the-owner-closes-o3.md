# 0042: The owner closes O-3 with decision 0039's answer, and confirms the four readings of the source map

2026-11-27 · accepted · issue #165 · the owner's ruling

**Context.** Decision 0039 answered O-3, alias hygiene, and measured the answer. The spec says an open question is decided by a person, so the record proposed and §16 said O-3 waited. The same record built `CompiledQuery.map` on four readings that the contracts leave open, and marked them provisional. Issue #165 put both to the owner. This record is numbered after 0041, which is being written for issue #31 and is not accepted yet.

**Decision.** The owner confirmed issue #165 on 2026-11-27, in the working session, in these words: "#165 confirmed".

1. *O-3 is closed with the answer of decision 0039.* No reference inside a stage is by an output alias. Every input column is qualified by its stage's alias, and a computed column is written again as its expression where it is used. A stage that another stage reads names its outputs with internal names, and only the outermost projection gives the user's names. With it stand the two rules the 26.8 baseline added: a computed column takes the name of an input column that something else in its stage reads only if its own expression reads that column (point 9), and a table with a column named like an expression is read in a stage of its own (point 10).
2. *The four readings of decision 0039's point 4 are confirmed, and are no longer provisional.*
   - A path starts with `"root"` and follows the plan's keys. A part of a predicate left after an omitted parameter was removed (S26) maps to where it stands in the plan.
   - `verb` is the position on the chain of the plan node the path belongs to, counted from the scan, which is 0. A verb that expands to several nodes has one position for each.
   - The words of a stage map to the last verb that joined it, and `WHERE` or `HAVING` to the last verb that wrote a predicate there. An output nobody projected maps to the verb that opened its stage.
   - `map` is made when it is first read, and an entry's `path` when that is first read, as an own, enumerable accessor that keeps what it made.

**Evidence.** That of decision 0039. The ten hygiene fixtures give their pinned rows in one stage and with every verb in a stage of its own, under both values of `enable_analyzer` and of `prefer_column_name_to_alias`, in every cell of the conformance matrix on 26.8.49.6 and on 26.11.4.11 (run 46090468651) and on the embedded engine. On 26.8 the generated plans agree with the reference in all but the four cases of issue #160, out of 10 000 under each of four profiles.

**Consequences.**

- §16 lists O-3 under Decided, and §10 no longer carries its marker.
- Decision 0039 is not edited. Its status line calls the points of its point 4 provisional, and this record is where that ends.
- What would reopen O-3 is what decision 0039 says: capture showing in some clause under some setting. The printer then closes the stage in exactly that case, and a record says which.
