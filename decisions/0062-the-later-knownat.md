# 0062: A join that keeps the later knownAt

2026-11-29 · accepted · issue #208 (J1) · builds decision 0057, point 5

**Context.**

- Decision 0057 ruled that `join(right, { on, knownAt: "later" })` names the two `knownAt` columns in the plan and writes the later of them into the left side's column, with the role kept on it. The SQL depends on the plan alone.
- The contracts' join node had no field for the two columns.
- Three things the ruling left open had to be settled to build it:
  - what the later of an instant and `NULL` is;
  - what type the left side's column has afterwards;
  - what a plan that arrived as data may name.

**Decision.**

1. *The plan.*
   - The join node gets `knownAt?: readonly [left: Ident, right: Ident]` (`spec/contracts.ts`): the left side's `knownAt` column, then the right side's.
   - It is optional and absent where the join does not say so. So the canonical bytes and the hash of every plan written before it are unchanged (decision 0009): it adds a spelling, it changes none.
   - `loadPlan` takes the pair. Pass 1 holds it to the two sides' roles: a pair that is not the sides' `knownAt` columns is `E-ROLE`.
2. *`NULL`.* The later of an instant and `NULL` is `NULL`.
   - A row is not known before both its halves are, so a half whose time is unknown makes the row's unknown.
   - The printer writes `if(isNull(l) OR isNull(r), NULL, greatest(l, r))` where either column can be `NULL`, and `greatest(l, r)` where neither can. The guard is needed because the server's own `greatest` skips `NULL` unless `least_greatest_legacy_null_behavior` is on, and the answer must not depend on a setting.
   - A left row that met nothing keeps its own value, by the S8 sentinel.
3. *One type, `NULL` or not alike.* The two columns must be of one type, nullability included: `DateTime('UTC')` beside `Nullable(DateTime('UTC'))` is refused.
   - So the left side's column keeps its type, and the static type the contracts give the joined frame stays true without a type that depends on the option.
   - Where both columns can be `NULL`, the left side's could already be `NULL`.
4. *What is refused, and with what fix:*
   - a `semi` join: a row is known at its earliest match, which takes an aggregation (`E-ROLE`);
   - an `anti` join: its row has nothing beside it (`E-ROLE`);
   - a side with no `knownAt`, or with only an `assumedLag`, which says no instant (`E-ROLE`);
   - two columns not of one type (`E-TYPE`).
5. *The roles.*
   - The role stays on the left side's column. It is `collapsed` where either side's is: a fold on either side is a fold in the joined frame, as before.
   - A filter beneath that held the column to an instant (`bounded`) holds the later of the two only where both sides had one.
   - `verbs.json`'s join row already said this (decision 0057), and the L12 oracle now holds it.

**Consequences.**

- §8.1 says points 2 to 4.
- The reference interpreter evaluates the option, and passes over a `withRoles` node, which writes nothing.
- The generator's join case says when rows are known by a time column on each side, and draws the option where both sides have it.
- The dogfood question `done-when` uses it: an issue's closing, made later by the merge of the pull request that closes it.
