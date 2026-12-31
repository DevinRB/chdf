// Advisory-code default fix lookup split from `src/errors.ts` so lean bundles
// (e.g. `packs/qf`, `chdf/sealed`) do not carry unused `A-*` prose strings.
import type { AdvisoryCode } from "../spec/contracts.ts";
import advisoryFixes from "../spec/data/advisory-fixes.json" with { type: "json" };

/** The default fix `errors.json` gives for an advisory code. */
export const advisoryFixFor = (code: AdvisoryCode): string => advisoryFixes[code];
