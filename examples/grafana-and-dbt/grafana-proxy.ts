import { toSerializableRows } from "@chdf/chdf/io";
import { createSealedClient } from "@chdf/chdf/sealed";
import type { SealManifestInput } from "@chdf/chdf/sealed";
import type { SealedQueries } from "../nextjs-sealed-gateway/sealed.d.ts";

export interface GrafanaAdapterConfig {
  readonly manifest: SealManifestInput;
  readonly gatewayUrl: string;
}

/**
 * Thin Web-Fetch JSON adapter exposing a sealed query to Grafana Infinity JSON dashboards.
 *
 * `@chdf/chdf/sealed` speaks compact `RowBinaryWithNamesAndTypes` / `ArrowStream` between
 * `createSealedClient` and `createSealedHandler`. Wrapping `createSealedClient<SealedQueries>.run()`
 * in a JSON endpoint lets Grafana consume `toSerializableRows(table)` while preserving sealed SQL
 * hashes, typed client parameters (with server-only `tenant_id` excluded via `serverParams`), and
 * server-enforced RLS inside `createSealedHandler`.
 */
export function createGrafanaJsonRoute(config: GrafanaAdapterConfig) {
  return async (request: Request): Promise<Response> => {
    const authHeader = request.headers.get("authorization");
    if (!authHeader) {
      return Response.json({ error: "Missing Authorization header" }, { status: 401 });
    }

    const body = (await request.json()) as {
      readonly fromTs?: string;
      readonly toTs?: string;
      readonly country?: string;
    };

    if (!body.fromTs || !body.toTs) {
      return Response.json({ error: "fromTs and toTs are required" }, { status: 400 });
    }

    const client = createSealedClient<SealedQueries>(config.manifest, {
      url: config.gatewayUrl,
      headers: { authorization: authHeader },
      timeout: "10s",
    });

    const table = await client.run("dailyRevenue", {
      fromTs: body.fromTs,
      toTs: body.toTs,
      country: body.country || undefined,
    });

    return Response.json({
      columns: table.columns,
      rows: toSerializableRows(table, { bigintAsString: "always" }),
    });
  };
}
