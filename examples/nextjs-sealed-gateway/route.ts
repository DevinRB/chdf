import { createSealedHandler } from "@chdf/chdf/sealed";
import type { EndpointSpec, ManifestSignature } from "@chdf/chdf/sealed";

/**
 * Next.js App Router route handler (`app/api/chdf/[...slug]/route.ts`).
 *
 * Imports ONLY `@chdf/chdf/sealed` — zero SQL compiler, zero Arrow bundle,
 * compatible with both `runtime = "edge"` and `runtime = "nodejs"`.
 */
export const runtime = "edge";

export interface GatewayConfig {
  readonly endpoints: readonly EndpointSpec[] | string;
  /** Detached signature from `endpoints.sig` (`seal().endpointsSignature`), NOT `manifest.sig`. */
  readonly signature?: ManifestSignature | string;
  readonly verifyKey?: string;
  readonly clickhouseUrl: string;
  readonly clickhouseUser?: string;
  readonly clickhousePassword?: string;
  readonly verifySessionToken: (token: string) => Promise<{ readonly tenantId: string } | null>;
}

export function createNextSealedRoute(config: GatewayConfig) {
  const handler = createSealedHandler(config.endpoints, {
    url: config.clickhouseUrl,
    ...(config.clickhouseUser !== undefined
      ? { auth: { basic: { user: config.clickhouseUser, password: config.clickhousePassword ?? "" } } }
      : {}),
    basePath: "/api/chdf",
    ...(config.signature !== undefined ? { signature: config.signature } : {}),
    ...(config.verifyKey !== undefined ? { verifyKey: config.verifyKey, keyId: "gw-v1" } : {}),
    maxBodyBytes: 65_536,
    exposeUpstreamErrors: false,
    timeout: "10s",
    headerTimeout: "3s",
    idleTimeout: "15s",
    logComment: (_request, endpoint, serverParams) => ({
      app: "nextjs-sealed-gateway",
      alias: endpoint.alias,
      tenant: typeof serverParams?.["tenant_id"] === "string" ? serverParams["tenant_id"] : "unknown",
    }),
    authorize: async (request) => {
      const authHeader = request.headers.get("authorization") ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token) {
        return new Response(JSON.stringify({ code: "E-AUTH", message: "Missing bearer token." }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const session = await config.verifySessionToken(token);
      if (!session) {
        return new Response(JSON.stringify({ code: "E-AUTH", message: "Invalid session." }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      // Server-only parameter declared via `seal({ serverParams: ["tenant_id"] })`: injected exclusively here.
      return { tenant_id: session.tenantId };
    },
  });

  return {
    GET: (request: Request): Promise<Response> => handler(request),
    POST: (request: Request): Promise<Response> => handler(request),
  };
}
