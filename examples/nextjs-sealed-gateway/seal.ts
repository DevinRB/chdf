import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { count, desc, param, t, tableRef } from "@chdf/chdf";
import { seal, sealedTypesOf } from "@chdf/chdf/seal";

/**
 * Build-time seal script for the Next.js App Router gateway.
 *
 * Notice `tenant_id` is declared as a required parameter and marked server-only via
 * `serverParams: ["tenant_id"]` so the compiled query always enforces tenant isolation
 * in ClickHouse SQL (`WHERE tenant_id = {param_tenant_id:String}`) while excluding
 * `tenant_id` from client bindings and generated `sealed.d.ts` types.
 * At request time, `route.ts` verifies the caller's session inside `authorize()` and
 * injects `tenant_id` exclusively server-side.
 */
const events = tableRef("analytics", "events", {
  tenant_id: t.String,
  ts: t.DateTime64(3, "UTC"),
  country: t.LowCardinality(t.String),
  revenue: t.Float64,
  orders: t.UInt32,
});

export const dailyRevenue = events
  .filter((r) => [
    r.tenant_id.eq(param("tenant_id")),
    r.ts.ge(param("fromTs")),
    r.ts.lt(param("toTs")),
    r.country.eq(param.optional("country")),
  ])
  .groupBy((r) => ({
    day: r.ts.dt.floor("1d"),
    country: r.country,
  }))
  .agg((r) => ({
    revenue: r.revenue.sum(),
    orders: r.orders.sum(),
    events: count(),
  }))
  .sortBy(desc("revenue"))
  .limit(100);

export function buildSealedArtifacts(signKey?: string) {
  return seal(
    { dailyRevenue },
    {
      target: "endpoints",
      format: "row_binary",
      serverParams: ["tenant_id"],
      requireCausal: true,
      noAssumptions: true,
      ...(signKey ? { signKey, signKeyId: "gw-v1" } : {}),
    },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const signKey = process.env["CHDF_SEAL_KEY"];
  const output = buildSealedArtifacts(signKey);
  writeFileSync(new URL("./manifest.json", import.meta.url), `${JSON.stringify(output.manifest, null, 2)}\n`, "utf8");
  writeFileSync(new URL("./endpoints.json", import.meta.url), `${output.serverArtifact}\n`, "utf8");
  writeFileSync(
    new URL("./sealed.d.ts", import.meta.url),
    sealedTypesOf(output.manifest, "SealedQueries", "@chdf/chdf", { docs: true }),
    "utf8",
  );
  if (output.signature) {
    writeFileSync(new URL("./manifest.sig", import.meta.url), `${JSON.stringify(output.signature, null, 2)}\n`, "utf8");
  }
  if (output.endpointsSignature) {
    writeFileSync(new URL("./endpoints.sig", import.meta.url), `${JSON.stringify(output.endpointsSignature, null, 2)}\n`, "utf8");
  }
  const sigNote = output.endpointsSignature ? " (plus manifest.sig and endpoints.sig)" : "";
  console.log(`Sealed ${output.manifest.queries.length} endpoint(s) into manifest.json, endpoints.json, and sealed.d.ts${sigNote}.`);
}
