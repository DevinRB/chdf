// Sealable status-page module (M4 #48 dogfood; spec §12.2).
// Exports the status-issue questions from dogfood/queries.ts plus count-free
// parameterOptions so `chdf check` and `chdf seal` build the status page
// directly without custom wiring.

import type { AnyFrame, ParameterOptions } from "../spec/contracts.ts";
import { db } from "./model.ts";
import { questions } from "./queries.ts";

/** Ordered status sections rendered by `dogfood/report.ts` and `dogfood/sealed-page.ts`. */
export const STATUS_SECTION_IDS = [
  "plan",
  "next",
  "doing",
  "open-pulls",
  "closing",
  "in-review",
  "owner",
  "triage",
  "kinds",
  "closed",
  "ci",
  "review",
  "friction",
  "laws",
  "owed",
] as const;

/** Additional interactive sealed queries included on the status page. */
export const INTERACTIVE_STATUS_IDS = ["open-by", "search-issues", "pull-issue-labels"] as const;

const byId = new Map(questions.map((q) => [q.id, q]));

/** All status-page queries, ready for `chdf check` and `chdf seal`. */
export const queries: Readonly<Record<string, AnyFrame>> = Object.freeze(
  Object.fromEntries(
    [...STATUS_SECTION_IDS, ...INTERACTIVE_STATUS_IDS].map((id) => {
      const q = byId.get(id);
      if (!q) throw new Error(`dogfood/sealed-status.ts: missing dogfood query ${id}`);
      return [id, q.frame()];
    }),
  ),
);

/** Count-free sealed options query for the optional `kind` filter on `open-by` (§12.2). */
export const parameterOptions: ParameterOptions = Object.freeze({
  "open-by": Object.freeze({
    kind: db.chdf.issues.filter({ state: "open" }).distinctValues("kind").limit(20),
  }),
});
