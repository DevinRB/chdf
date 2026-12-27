import { createSealedHandler } from "@chdf/chdf/sealed";
import type { EndpointSpec } from "@chdf/chdf/sealed";

/**
 * Cloudflare Worker hosting a `@chdf/chdf/sealed` endpoint gateway.
 *
 * Requires ZERO compiler code, ZERO Arrow runtime, and ZERO Node.js polyfills.
 */
export interface WorkerEnv {
  readonly CLICKHOUSE_URL: string;
  readonly CLICKHOUSE_USER?: string;
  readonly CLICKHOUSE_PASSWORD?: string;
  readonly SEALED_ENDPOINTS_JSON: string;
  /** Detached signature from `endpoints.sig` (`seal().endpointsSignature`), NOT `manifest.sig`. */
  readonly SEALED_ENDPOINTS_SIG?: string;
  readonly CHDF_SEAL_VERIFY_KEY?: string;
  readonly API_SHARED_SECRET?: string;
}

let cachedKey = "";
let cachedHandler: ((request: Request) => Promise<Response>) | null = null;

function getHandler(env: WorkerEnv): (request: Request) => Promise<Response> {
  const key = [
    env.CLICKHOUSE_URL,
    env.CLICKHOUSE_USER ?? "",
    env.SEALED_ENDPOINTS_JSON.length,
    env.SEALED_ENDPOINTS_SIG ?? "",
    env.CHDF_SEAL_VERIFY_KEY ?? "",
  ].join("|");

  if (cachedHandler && cachedKey === key) {
    return cachedHandler;
  }

  const endpoints = JSON.parse(env.SEALED_ENDPOINTS_JSON) as readonly EndpointSpec[];
  cachedKey = key;
  cachedHandler = createSealedHandler(endpoints, {
    url: env.CLICKHOUSE_URL,
    ...(env.CLICKHOUSE_USER !== undefined
      ? { auth: { basic: { user: env.CLICKHOUSE_USER, password: env.CLICKHOUSE_PASSWORD ?? "" } } }
      : {}),
    basePath: "/api/chdf",
    ...(env.SEALED_ENDPOINTS_SIG ? { signature: env.SEALED_ENDPOINTS_SIG } : {}),
    ...(env.CHDF_SEAL_VERIFY_KEY ? { verifyKey: env.CHDF_SEAL_VERIFY_KEY } : {}),
    timeout: "8s",
    headerTimeout: "2500ms",
    idleTimeout: "10s",
    maxBodyBytes: 65_536,
    exposeUpstreamErrors: false,
    logComment: (_request, endpoint) => ({
      runtime: "cloudflare-worker",
      endpoint: endpoint.alias,
    }),
    onError: (event) => {
      console.error("chdf worker upstream error", {
        endpoint: event.endpoint,
        hash: event.hash,
        status: event.status,
        durationMs: event.durationMs,
      });
    },
    authorize: (request) => {
      if (!env.API_SHARED_SECRET) return;
      const provided = request.headers.get("x-api-key") ?? "";
      if (provided !== env.API_SHARED_SECRET) {
        return new Response(JSON.stringify({ code: "E-AUTH", message: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
    },
  });

  return cachedHandler;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return getHandler(env)(request);
  },
};
