// Every fixture (spec §14). `check` in shape.ts compares a source with them.

import { discovery } from "./discovery.ts";
import { market } from "./market.ts";
import type { DatabaseFixture } from "./shape.ts";

export const fixtures: readonly DatabaseFixture[] = [market, discovery];
export { discovery, market };
export * from "./shape.ts";
