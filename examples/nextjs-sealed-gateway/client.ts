import { createSealedClient } from "@chdf/chdf/sealed";
import type { SealManifestInput } from "@chdf/chdf/sealed";
import type { SealedQueries } from "./sealed.d.ts";

export interface DailyRevenueRequest {
  readonly manifest: SealManifestInput;
  readonly token: string;
  readonly fromTs: string;
  readonly toTs: string;
  readonly country?: string;
}

/**
 * Browser / React client calling the sealed Next.js route via `@chdf/chdf/sealed`.
 *
 * `tenant_id` is declared in `seal({ serverParams: ["tenant_id"] })`, so it is excluded
 * from `SealedQueries["dailyRevenue"]["params"]` and injected exclusively by `route.ts`.
 */
export async function fetchDailyRevenue(req: DailyRevenueRequest) {
  const client = createSealedClient<SealedQueries>(req.manifest, {
    url: "/api/chdf",
    headers: { authorization: `Bearer ${req.token}` },
    cache: { maxEntries: 32, maxBytes: 4 * 1024 * 1024 },
    waitEndOfQuery: true,
    timeout: "10s",
  });

  return client.run("dailyRevenue", {
    fromTs: req.fromTs,
    toTs: req.toTs,
    country: req.country,
  });
}
