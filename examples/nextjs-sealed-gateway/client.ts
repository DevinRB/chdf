import { createSealedClient } from "@chdf/chdf/sealed";
import type { SealManifestInput, SealedClient } from "@chdf/chdf/sealed";

export interface DailyRevenueRequest {
  readonly manifest: SealManifestInput;
  readonly token: string;
  readonly tenantId: string;
  readonly fromTs: string;
  readonly toTs: string;
  readonly country?: string;
}

/**
 * Browser / React client calling the sealed Next.js route via `@chdf/chdf/sealed`.
 *
 * Notice the client passes `tenantId` solely so client-side caching isolates tenants;
 * `route.ts` still validates the bearer token and forcibly overwrites `tenant_id`
 * server-side before hitting ClickHouse.
 */
export async function fetchDailyRevenue(req: DailyRevenueRequest): ReturnType<SealedClient["run"]> {
  const client = createSealedClient(req.manifest, {
    url: "/api/chdf",
    headers: { authorization: `Bearer ${req.token}` },
    cache: { maxEntries: 32, maxBytes: 4 * 1024 * 1024 },
    waitEndOfQuery: true,
    timeout: "10s",
  });

  return client.run("dailyRevenue", {
    tenant_id: req.tenantId,
    fromTs: req.fromTs,
    toTs: req.toTs,
    ...(req.country !== undefined ? { country: req.country } : {}),
  });
}
