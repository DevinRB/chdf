# 0053: Pass 2, after its review

2026-11-29 · accepted with issue #202

**Context.** An independent review of pass 2 and the kernel check (decision 0052, #201) found three defects and one latent defect. No case gave wrong rows; each defect was a refusal, a wrong position or a cost.

- *A valid plan failed with `E-INTERNAL`.* To tell whether a predicate can fail, pass 2 bound each sum, difference and product again, outside a predicate. There an optional parameter is `E-PARAM` (S26), and the catch turned that into `E-INTERNAL`. So `l.join(r, { on: "k" }).filter((w) => w.i.add(param.optional("p", t.Int32)).gt(1))` compiled with `rewrites: false` and failed without it.
- *A wrong position in the source map.* The top of a join's right side was numbered by the length of the right side pass 2 gave, not the one written. A filter moved inside that right side moved its top one place.
- *Pass 2 was quadratic (L13).* For each filter, a rule bound both sides of the join again from their scans. Each sum was typed again with everything below it. Each moved node walked the plan from its root for its path and its position. 400 pairs of a semi join and a filter took 2.1 s, against 17 ms without pass 2.
- *Latent: the wrong places under several rules.* A later rule's predicates were placed by their index in the filter an earlier rule had already cut down, not by their index as written. Only one rule exists, so no query showed it.

Decision 0052 stated three things these contradict. Point 3 says a node that only holds a rewritten child is where it was. Point 4 says whatever refuses on the way is a refusal of what pass 2 made. Point 2 says only decimal arithmetic can make the query fail, but spec §17 also lets a comparison fail on the newer servers.

**Decision.** This record replaces points 2 to 4 of decision 0052 where they differ.

1. *Pass 2 asks pass 1 and binds nothing.* Pass 1 records the columns of each plan node and the type of each expression node as it binds them (`Seen`, on `Bound`).
   - A rule asks for the columns of a part of the plan. A part pass 2 made is answered by the part as written that has the same columns. Moving a predicate changes no part's columns.
   - Whether a predicate can fail is read off the predicate as the filter holds it, by those types. A predicate read on the right side under its own names has the types it had: an inner join changes no column's type.
   - A node met twice with two types has no type pass 2 may rely on. A predicate with such a node stays where it was written, and so does any part with no recorded type.
   - Only the kernel's bind of the plan pass 2 gave is under the catch that makes a refusal `E-INTERNAL`. The message gives the refusal's code once.
2. *What can fail is what the printer writes that can fail.*
   - Decimal sums, differences and products, which are exact or fail (S13).
   - Decimal quotients.
   - A comparison of a decimal of more than 38 digits with one of other places, which the newer servers can fail (§17, S27).

   Nothing else the printer writes can fail: floor division and `mod` use the `OrNull` forms, and a widening cast cannot overflow. A new lowering that can fail joins this list in `failable` (`src/bind.ts`).
3. *Positions are recorded as places* (`Origin`).
   - A moved node records its place: a cell linked to its parent's place, so each costs one cell. It also records its position on its chain as written, worked out while pass 2 walks the chain.
   - A join whose right side pass 2 changed records where that side's top stands as written, unless the top records it itself. A join that replaces it carries that record over.
   - Each predicate is placed through what an earlier rule recorded of it, so its place is its index in the filter as written.
   - The printer reads a place without walking the plan.
4. *What a query reports of its parameters is the plan as written.* `params` (those a user named) and `unbound` are in the order pass 1 met them in the plan as written, with pass 2 as without it. The kernel already confirms they are the same by name. The parameters the printer makes for literals follow the SQL, as they must.
5. *`sql({ now })`, and `sql({ codec })` with any codec but `json_compact`, refuse by name* (`E-CAPABILITY`). Before this they were accepted and ignored. Resolving relative times at compile and the transport projection of each codec come later.

**Evidence.**

- `test/rewrite.test.ts` has a test for each finding, and each fails on e3efd46:
  - an optional parameter inside arithmetic after inner, left, semi and anti joins, bound, omitted and unbound, and on the right side of an inner join;
  - the positions of every source-map entry with pass 2, held to those without it, in five shapes, among them a right side made longer and one made shorter;
  - two rules, with each predicate mapped to its place as written;
  - the order of `params` and `unbound`;
  - `now` and an unbuilt codec refused by name;
  - an L13 fixture.
- The L13 fixture counts map lookups, so no clock can make it flaky. Twice the joins and filters, or a predicate twice as deep, cost at most 2.2 times the work, and pass 2 at most 2.5 times what pass 1 alone costs. On the review's shapes, 400 pairs now compile in 68 ms with pass 2 (2117 ms before) and 52 ms without. A predicate 400 sums deep takes 10 ms.
- *Pinned on the embedded engine* (`L3, S13 [fixture]`):
  - Under `query_plan_filter_push_down = 0`, a decimal product that overflows on a row an inner join removes leaves the plan as written answering, and pass 2 keeps that predicate after the join.
  - A wrong rule that moves it whatever `failable` says makes the same query fail. That rule is kept with the others in `test/differential.ts`.
  - Under the defaults the server moves the filter itself, and the plan as written fails as §17 says. So `failable` keeps pass 2 from adding a failure the server would not make.
- The generator now draws two more shapes:
  - one join filter in three has a predicate with parameters (required, optional, omitted, or left for whoever runs it) on either side;
  - half the joins on a right side are read by a filter.

  Each draw comes from streams of its own, so every earlier draw of a seed is unchanged. Over 600 join seeds: 416 cases, 44 with parameters in a moved predicate, 23 with a filter after a join on a right side. `L3 [property]` and the differential run pass on the embedded engine; on 26.8 under the defaults, `enable_analyzer=0`, `join_use_nulls=0` and `=1` and `min_count_to_compile_expression=0`; and on 26.11 under the defaults.

**Consequences.** Pass 2 costs a constant for each node, as pass 1 does, and asks nothing that could refuse the plan. What would reopen this: a rule that changes the columns of a part it moves, which `stands` would have to map differently, or a lowering that can fail and is not in `failable`.
