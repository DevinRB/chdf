# 0066: Canonical source moves to an entry point of its own

2026-11-29 · accepted · ruled by the owner · issue #219

**Context.**

- S2 (#220) put `toSource` and `parseSource` in the core, and the core grew from 63.4 kB to 68.2 kB gzip. With A11b and J1 it is now 69.9 kB of the 75 kB ceiling (decision 0056), and the transport (W1) and the results (W2) are still to come.
- Spec §3.2 names the relief: moving `parseSource` to an entry point of its own.
- #40 (S3) is the bundle measurement and the split decision, and was blocked on this question.

**Decision.** The owner chose to move it now ("Yes, move toSource/parseSource").

1. `toSource` and `parseSource` leave the core for an entry point of their own.
2. #40 does the move. It names the entry point, adds its row to §3.2 and `BUDGETS.md`, and changes the contracts' exports, by its own decision record.
3. The move must keep what holds today:
   - the round trip (L15);
   - the published grammar (decision 0061);
   - the dogfood report's source blocks.
4. The core keeps nothing that only canonical source needs.

**Consequences.**

- #40 is ready.
- The core's ceiling stays at 75 kB. The room the move frees is for W1 and W2.
