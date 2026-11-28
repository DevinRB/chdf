# 0048: The escape hatches are a package of M1A, and a catalog has no guide

2026-11-28 · accepted with issue #185 · both rulings are the owner's

**Context.** Decision 0046 gave each member that the contracts specify and nothing builds the package that builds it. Five had none, and where they go was put to the owner in #185:

- the escape hatches of spec §5.5: `fn.<name>(...)` and `aggFn.<name>(...)`, a call of any scalar or aggregate function the server lists; `` sql`...` ``, a raw fragment; and ``connection.query(sql`...`)``, a whole statement as a frame. No milestone of the spec named them.
- `Catalog.guide()`. Decisions 0022 and 0028 left it open. The guide lives in `chdf/guide`, and the core imports nothing from it (decision 0022), so a catalog, which is a core object, cannot return the guide's text without carrying the guide: about 10 kB gzipped.

The owner answered on 2026-11-28: "Yes, include the escape hatches as a small package on M1A. I concur with removing Catalog.guide() in favor of chdf/guide." That is option (a) of each question.

**Decision.**

1. *The escape hatches are a package of M1A, after roles.* `fn`, `aggFn` and `sql` are A16 (#188): builders, their lowering pinned on the engine, a function's name classified as §3.1 rule 8 says, the type of a call stated offline by `.as(type)`, and their outputs opaque as spec §5.5 and the rows `fn.*` and `sql` of §8.1 say. It needs roles (A7, #29), because the first thing an opaque node does is drop them. The way out of a missing function is there before the first release that runs a query (M1C), so every other part of the DSL can stay strict.

2. *`connection.query` is built with `connect`.* Its schema is the server's `DESCRIBE`, so it cannot be typed offline. It joins W1 (#41), and uses A16's `sql` fragment.

3. *`Catalog.guide()` is removed from the contracts.* `guide()` from `chdf/guide` is the one way to the guide's text. The core stays what it is, and there is one way to do one thing. A catalog has no member of that name; the stub that refused it by name goes.

**Consequences.**

- `spec/contracts.ts` loses `Catalog.guide()`. The spec's prose never named it: §3.2 already gives the guide to `chdf/guide` alone. No law changes.
- `dogfood/golden/surface.txt` lists 250 members, not 251. The escape hatches wait for A16 (#188), and `Connection.query` for W1 (#41). Nothing waits for the owner.
- M1A has one more package. It is small: one node for a call, one for a fragment, both already in the plan format.
- What would reopen this: the first use of chdf from a console that wants the guide beside a catalog with one import, which `chdf/guide` gives with two; and O-8, which A16 answers, if the `fn` namespace turns out to need a connection to be typed.
