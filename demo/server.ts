// Zero-dependency local static server for the chdf playground SPA (`demo/dist/`)
// plus an optional `/ch-proxy` endpoint for connecting to local Docker ClickHouse without CORS setup.
//
// Usage:
//   node demo/server.ts                         serve demo/dist/ at http://127.0.0.1:4173/
//   node demo/server.ts --port 8080 --open      custom port and open default browser
//   node demo/server.ts --base /chdf            serve under /chdf/ to E2E-test GitHub Pages subpath

import { spawn } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { buildDemo } from "./build.ts";

const DEMO = import.meta.dirname;
const DEMO_DIST = resolve(DEMO, "dist");

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
};

const HOP_BY_HOP_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const ALLOWED_CORS_HEADERS =
  "authorization, content-type, x-clickhouse-user, x-clickhouse-key, x-clickhouse-database, x-clickhouse-format, x-clickhouse-quota-key";

const EXPOSED_CORS_HEADERS =
  "x-clickhouse-query-id, x-clickhouse-summary, x-clickhouse-format, x-clickhouse-timezone, x-clickhouse-exception-code, x-clickhouse-server-display-name, content-type";

function splitListArg(raw: string): readonly string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseArgs(argv: readonly string[]): {
  readonly port: number;
  readonly host: string;
  readonly base: string;
  readonly open: boolean;
  readonly allowedOrigins: readonly string[];
  readonly allowedTargets: readonly string[];
} {
  let port = process.env["PORT"] ? Number(process.env["PORT"]) : 4173;
  let host = process.env["HOST"] || "127.0.0.1";
  let base = "";
  let open = false;
  const allowedOrigins: string[] = [];
  const allowedTargets: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--open") {
      open = true;
    } else if (arg === "--port" && argv[i + 1] !== undefined) {
      port = Number(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
    } else if (arg === "--host" && argv[i + 1] !== undefined) {
      host = argv[++i]!;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--base" && argv[i + 1] !== undefined) {
      base = argv[++i]!;
    } else if (arg.startsWith("--base=")) {
      base = arg.slice("--base=".length);
    } else if (arg === "--allow-origin" && argv[i + 1] !== undefined) {
      allowedOrigins.push(...splitListArg(argv[++i]!));
    } else if (arg.startsWith("--allow-origin=")) {
      allowedOrigins.push(...splitListArg(arg.slice("--allow-origin=".length)));
    } else if (arg === "--allow-target" && argv[i + 1] !== undefined) {
      allowedTargets.push(...splitListArg(argv[++i]!));
    } else if (arg.startsWith("--allow-target=")) {
      allowedTargets.push(...splitListArg(arg.slice("--allow-target=".length)));
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  // Normalize base path: "" for root, or "/chdf" (leading slash, no trailing slash).
  const trimmed = base.trim().replace(/^\/+|\/+$/g, "");
  const normalizedBase = trimmed ? `/${trimmed}` : "";

  return { port, host, base: normalizedBase, open, allowedOrigins, allowedTargets };
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {
    // Ignore failures on headless machines without a browser opener.
  });
  child.unref();
}

function normalizeHostname(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/\.+$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function isAlwaysBlockedTargetHost(host: string): boolean {
  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:0" ||
    host === "::ffff:0:0" ||
    host === "::ffff:0.0.0.0" ||
    host === "0:0:0:0:0:ffff:0:0" ||
    host === "0:0:0:0:0:ffff:0.0.0.0" ||
    host === "fd00:ec2::254" ||
    host === "fd00:ec2:0:0:0:0:0:254"
  ) {
    return true;
  }
  // Link-local IPv4 (169.254.0.0/16) — includes AWS/GCP/Azure metadata IP 169.254.169.254.
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  // IPv4-mapped IPv6 link-local (both dotted and WHATWG-normalized hex forms ::ffff:a9fe:*).
  if (/^(?:::|0:0:0:0:0:)ffff:(?:169\.254\.\d{1,3}\.\d{1,3}|a9fe:[0-9a-f]{1,4})$/.test(host)) return true;
  // IPv6 link-local fe80::/10 (fe80..febf).
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  return false;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

function matchesAllowedTarget(targetUrl: URL, normalizedHost: string, allowedTargets: readonly string[]): boolean {
  const effectivePort = targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");
  for (const rawEntry of allowedTargets) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (/^https?:\/\//i.test(entry)) {
      try {
        const parsed = new URL(entry);
        const entryPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
        if (
          parsed.protocol === targetUrl.protocol &&
          normalizeHostname(parsed.hostname) === normalizedHost &&
          entryPort === effectivePort
        ) {
          return true;
        }
      } catch {
        // ignore malformed allowlist entry
      }
      continue;
    }
    try {
      const parsed = new URL(`http://${entry}`);
      const hasExplicitPort = parsed.port.length > 0;
      if (normalizeHostname(parsed.hostname) === normalizedHost) {
        if (!hasExplicitPort || parsed.port === effectivePort) return true;
      }
    } catch {
      if (normalizeHostname(entry) === normalizedHost) return true;
    }
  }
  return false;
}

export function validateProxyTarget(
  targetUrl: URL,
  allowedTargets: readonly string[] = [],
): { readonly ok: true } | { readonly ok: false; readonly status: 400 | 403; readonly reason: string } {
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    return {
      ok: false,
      status: 400,
      reason: `Unsupported target scheme ${targetUrl.protocol}: only http: and https: are allowed.`,
    };
  }
  const host = normalizeHostname(targetUrl.hostname);
  if (!host) {
    return { ok: false, status: 400, reason: "Invalid target URL: missing hostname." };
  }
  if (isAlwaysBlockedTargetHost(host)) {
    return {
      ok: false,
      status: 403,
      reason: `Forbidden proxy target "${targetUrl.hostname}": cloud metadata, link-local, and unspecified addresses are blocked.`,
    };
  }
  if (isLoopbackHost(host)) {
    return { ok: true };
  }
  if (matchesAllowedTarget(targetUrl, host, allowedTargets)) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 403,
    reason: `Forbidden proxy target "${targetUrl.hostname}": only loopback targets are allowed by default (pass --allow-target to allow additional hosts).`,
  };
}

class PayloadTooLargeError extends Error {
  constructor(maxBodyBytes: number) {
    super(`Payload Too Large: request body exceeds limit of ${maxBodyBytes} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

async function readRequestBody(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBodyBytes) {
      throw new PayloadTooLargeError(maxBodyBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

interface ProxyConfig {
  readonly getAllowedOrigins: () => ReadonlySet<string>;
  readonly allowedTargets: readonly string[];
  readonly maxBodyBytes: number;
}

function buildCorsHeaders(allowedOrigin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": ALLOWED_CORS_HEADERS,
    "Access-Control-Expose-Headers": EXPOSED_CORS_HEADERS,
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }
  return headers;
}

function applyCorsHeaders(res: ServerResponse, allowedOrigin: string | undefined): void {
  for (const [k, v] of Object.entries(buildCorsHeaders(allowedOrigin))) {
    res.setHeader(k, v);
  }
}

async function handleProxy(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  config: ProxyConfig,
): Promise<void> {
  const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  let allowedOrigin: string | undefined;
  if (rawOrigin) {
    if (!config.getAllowedOrigins().has(rawOrigin)) {
      res.writeHead(403, {
        "Content-Type": "text/plain; charset=utf-8",
        Vary: "Origin",
      });
      res.end(`Forbidden Origin: ${rawOrigin} is not in the allowed origins list.`);
      return;
    }
    allowedOrigin = rawOrigin;
  }

  applyCorsHeaders(res, allowedOrigin);

  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Max-Age", "86400");
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST" && req.method !== "GET") {
    res.writeHead(405, {
      "Content-Type": "text/plain; charset=utf-8",
      Allow: "GET, POST, OPTIONS",
    });
    res.end("Method Not Allowed: /ch-proxy accepts GET, POST, and OPTIONS.");
    return;
  }

  const rawTarget = parsedUrl.searchParams.get("target");
  if (!rawTarget) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Missing required query parameter: ?target=<encoded-http-or-https-url>");
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(rawTarget);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Invalid target URL: ${rawTarget}`);
    return;
  }

  const targetCheck = validateProxyTarget(targetUrl, config.allowedTargets);
  if (!targetCheck.ok) {
    res.writeHead(targetCheck.status, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(targetCheck.reason);
    return;
  }

  // Upfront Content-Length guard before reading body.
  const contentLengthHeader = req.headers["content-length"];
  if (req.method === "POST" && contentLengthHeader !== undefined) {
    const parsedLen = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader);
    if (Number.isFinite(parsedLen) && parsedLen > config.maxBodyBytes) {
      res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Payload Too Large: Content-Length ${parsedLen} exceeds limit of ${config.maxBodyBytes} bytes.`);
      return;
    }
  }

  // Forward any additional query parameters passed beside `target` (e.g. wait_end_of_query, param_*).
  for (const [key, value] of parsedUrl.searchParams.entries()) {
    if (key === "target") continue;
    targetUrl.searchParams.append(key, value);
  }

  const forwardHeaders = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "content-type" || lower.startsWith("x-clickhouse-")) {
      forwardHeaders.set(lower, Array.isArray(value) ? value.join(", ") : value);
    }
  }

  const ac = new AbortController();
  const onClose = (): void => {
    if (!res.writableFinished) ac.abort();
  };
  res.on("close", onClose);

  try {
    const body = req.method === "POST" ? await readRequestBody(req, config.maxBodyBytes) : undefined;
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
      redirect: "manual",
      signal: ac.signal,
    });

    const outHeaders: Record<string, string> = {};
    let upstreamVary = "";
    upstream.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_RESPONSE.has(lower)) return;
      if (lower.startsWith("access-control-")) return;
      if (lower === "vary") {
        upstreamVary = v;
        return;
      }
      outHeaders[k] = v;
    });
    const cors = buildCorsHeaders(allowedOrigin);
    Object.assign(outHeaders, cors);
    if (upstreamVary) {
      const parts = new Set(
        upstreamVary
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      parts.add("Origin");
      outHeaders["Vary"] = [...parts].join(", ");
    }

    res.writeHead(upstream.status, outHeaders);
    if (upstream.body) {
      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      await new Promise<void>((resolvePipe) => {
        nodeStream.on("error", () => {
          if (!res.writableEnded) res.end();
          resolvePipe();
        });
        res.on("finish", resolvePipe);
        res.on("close", resolvePipe);
        nodeStream.pipe(res);
      });
    } else {
      res.end();
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      if (!res.headersSent) {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err.message);
      } else if (!res.writableEnded) {
        res.end();
      }
      return;
    }
    if (ac.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Proxy upstream error: ${err instanceof Error ? err.message : String(err)}`);
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    res.off("close", onClose);
  }
}

function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  base: string,
  staticRoot: string = DEMO_DIST,
): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  let relPath = pathname;
  if (base) {
    if (pathname === base) {
      res.writeHead(302, { Location: `${base}/` });
      res.end();
      return;
    }
    if (!pathname.startsWith(`${base}/`)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Not Found. Demo is mounted at ${base}/`);
      return;
    }
    relPath = pathname.slice(base.length);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  const cleanRel = decoded.replace(/^\/+/, "") || "index.html";
  let filePath = resolve(staticRoot, cleanRel);
  if (filePath !== staticRoot && !filePath.startsWith(staticRoot + sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = resolve(filePath, "index.html");
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const stat = statSync(filePath);
  const contentType = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "Cache-Control": "no-cache",
  });

  if (req.method === "HEAD") {
    res.end();
    return;
  }

  const stream = createReadStream(filePath);
  stream.on("error", () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function buildAllowedOriginSet(
  host: string,
  actualPort: number,
  extraOrigins: readonly string[] = [],
): ReadonlySet<string> {
  const origins = new Set<string>([
    `http://localhost:${actualPort}`,
    `http://127.0.0.1:${actualPort}`,
    `http://[::1]:${actualPort}`,
    `http://${formatHostForUrl(host)}:${actualPort}`,
  ]);
  for (const raw of extraOrigins) {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      origins.add(new URL(trimmed).origin);
    } catch {
      origins.add(trimmed);
    }
  }
  return origins;
}

export async function startServer(options: {
  readonly port?: number;
  readonly host?: string;
  readonly base?: string;
  readonly open?: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly allowedTargets?: readonly string[];
  readonly maxBodyBytes?: number;
  readonly staticDir?: string;
  readonly skipBuild?: boolean;
} = {}) {
  const port = options.port ?? 4173;
  const host = options.host ?? "127.0.0.1";
  const base = options.base ?? "";
  const staticRoot = options.staticDir ? resolve(options.staticDir) : DEMO_DIST;
  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? Math.floor(options.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;
  const allowedTargets = options.allowedTargets ?? [];

  if (!options.skipBuild && options.staticDir === undefined && !existsSync(resolve(staticRoot, "index.html"))) {
    console.log("demo/dist/index.html missing — running demo:build ...");
    await buildDemo();
  }

  const proxyPaths = new Set(base ? ["/ch-proxy", `${base}/ch-proxy`] : ["/ch-proxy"]);
  let boundPort = port;
  let boundOrigin = `http://${formatHostForUrl(host)}:${boundPort}`;
  let allowedOriginSet = buildAllowedOriginSet(host, boundPort, options.allowedOrigins);
  const proxyConfig: ProxyConfig = {
    getAllowedOrigins: () => allowedOriginSet,
    allowedTargets,
    maxBodyBytes,
  };

  const server = createServer((req, res) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", boundOrigin);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request: malformed URL");
      return;
    }
    if (proxyPaths.has(parsedUrl.pathname)) {
      void handleProxy(req, res, parsedUrl, proxyConfig);
      return;
    }
    serveStatic(req, res, parsedUrl.pathname, base, staticRoot);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  boundPort = actualPort;
  boundOrigin = `http://${formatHostForUrl(host)}:${actualPort}`;
  allowedOriginSet = buildAllowedOriginSet(host, actualPort, options.allowedOrigins);

  const url = `${boundOrigin}${base}/`;
  console.log(`chdf playground listening at ${url}`);
  console.log(`  static root: ${staticRoot}`);
  console.log(`  CORS proxy:  ${boundOrigin}${base}/ch-proxy?target=<encoded-url>`);

  if (options.open) openBrowser(url);
  const close = (): Promise<void> =>
    new Promise<void>((resolveClose) => {
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    });
  return { server, url, port: actualPort, close };
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  await startServer(opts);
}
