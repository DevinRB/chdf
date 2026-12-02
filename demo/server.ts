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

function parseArgs(argv: readonly string[]): {
  readonly port: number;
  readonly host: string;
  readonly base: string;
  readonly open: boolean;
} {
  let port = process.env["PORT"] ? Number(process.env["PORT"]) : 4173;
  let host = process.env["HOST"] || "127.0.0.1";
  let base = "";
  let open = false;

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
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  // Normalize base path: "" for root, or "/chdf" (leading slash, no trailing slash).
  const trimmed = base.trim().replace(/^\/+|\/+$/g, "");
  const normalizedBase = trimmed ? `/${trimmed}` : "";

  return { port, host, base: normalizedBase, open };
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

function setCorsHeaders(res: ServerResponse, req?: IncomingMessage): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  const requested = req?.headers["access-control-request-headers"];
  res.setHeader(
    "Access-Control-Allow-Headers",
    typeof requested === "string" && requested.trim()
      ? requested
      : "authorization, content-type, x-clickhouse-user, x-clickhouse-key, x-clickhouse-database, x-clickhouse-format, x-clickhouse-quota-key",
  );
  res.setHeader("Access-Control-Expose-Headers", "*");
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

async function handleProxy(req: IncomingMessage, res: ServerResponse, parsedUrl: URL): Promise<void> {
  setCorsHeaders(res, req);

  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Max-Age", "86400");
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST" && req.method !== "GET") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed: /ch-proxy accepts POST and OPTIONS.");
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

  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Unsupported target scheme ${targetUrl.protocol}: only http: and https: are allowed.`);
    return;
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
    const body = req.method === "POST" ? await readRequestBody(req) : undefined;
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
      redirect: "manual",
      signal: ac.signal,
    });

    const outHeaders: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_RESPONSE.has(lower)) return;
      if (lower.startsWith("access-control-")) return;
      outHeaders[k] = v;
    });
    outHeaders["Access-Control-Allow-Origin"] = "*";
    outHeaders["Access-Control-Expose-Headers"] = "*";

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

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, base: string): void {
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
  let filePath = resolve(DEMO_DIST, cleanRel);
  if (filePath !== DEMO_DIST && !filePath.startsWith(DEMO_DIST + sep)) {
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

export async function startServer(options: {
  readonly port?: number;
  readonly host?: string;
  readonly base?: string;
  readonly open?: boolean;
} = {}) {
  const port = options.port ?? 4173;
  const host = options.host ?? "127.0.0.1";
  const base = options.base ?? "";

  if (!existsSync(resolve(DEMO_DIST, "index.html"))) {
    console.log("demo/dist/index.html missing — running demo:build ...");
    await buildDemo();
  }

  const proxyPaths = new Set(base ? ["/ch-proxy", `${base}/ch-proxy`] : ["/ch-proxy"]);

  const server = createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`);
    if (proxyPaths.has(parsedUrl.pathname)) {
      void handleProxy(req, res, parsedUrl);
      return;
    }
    serveStatic(req, res, parsedUrl.pathname, base);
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
  const url = `http://${host}:${actualPort}${base}/`;
  console.log(`chdf playground listening at ${url}`);
  console.log(`  static root: ${DEMO_DIST}`);
  console.log(`  CORS proxy:  http://${host}:${actualPort}${base}/ch-proxy?target=<encoded-url>`);

  if (options.open) openBrowser(url);
  return { server, url, port: actualPort };
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  await startServer(opts);
}
