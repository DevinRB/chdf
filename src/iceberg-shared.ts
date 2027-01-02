// Shared pure-JS Iceberg helpers reused by `@chdf/chdf/sources` and `@chdf/chdf/lake`.
// Zero runtime dependencies, zero Wasm, zero `node:*` imports (L8, L10).

import type { ChDtype } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { quote } from "./sql.ts";

export type IcebergRestAuth =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly token: string }
  | {
      readonly kind: "oauth2";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly tokenUrl?: string;
      readonly scope?: string;
    }
  | {
      readonly kind: "sigv4";
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly service?: string;
    };

export interface IcebergField {
  readonly id?: number;
  readonly name: string;
  readonly required?: boolean;
  readonly type: unknown;
  readonly doc?: string;
}

const utf8Enc = /* @__PURE__ */ new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

async function webSha256Hex(input: string | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) fail("E-CAPABILITY", "WebCrypto `crypto.subtle` is required for AWS SigV4 signing.");
  const data = typeof input === "string" ? utf8Enc.encode(input) : input;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return toHex(await subtle.digest("SHA-256", copy));
}

async function webHmacSha256(key: string | ArrayBuffer, message: string): Promise<ArrayBuffer> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) fail("E-CAPABILITY", "WebCrypto `crypto.subtle` is required for AWS SigV4 signing.");
  const rawKey = typeof key === "string" ? utf8Enc.encode(key) : new Uint8Array(key);
  const keyCopy = new Uint8Array(rawKey.byteLength);
  keyCopy.set(rawKey);
  const cryptoKey = await subtle.importKey("raw", keyCopy, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msgCopy = utf8Enc.encode(message);
  return subtle.sign("HMAC", cryptoKey, msgCopy);
}

function formatAmzDate(now: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Normalize one URL path segment to single RFC-3986 encoding without throwing on literal `%`. */
function normalizeCanonicalSegment(seg: string): string {
  try {
    return encodeRfc3986(decodeURIComponent(seg));
  } catch {
    return seg.replace(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9._~-]/g, (m) =>
      m.length === 3 && m[0] === "%" ? m.toUpperCase() : encodeRfc3986(m),
    );
  }
}

/** Encode an Iceberg REST catalog `{prefix}` (including AWS S3 Tables ARNs containing `:` and `/`). */
export function encodeIcebergRestPrefix(rawPrefix: string): string {
  const trimmed = rawPrefix.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (/^arn:/i.test(trimmed)) return encodeURIComponent(trimmed);
  return trimmed
    .split("/")
    .map((seg) => normalizeCanonicalSegment(seg))
    .join("/");
}

/** Translate `s3://` / `s3a://` URIs into HTTP(S) URLs using optional custom endpoint and region. */
export function translateIcebergS3Url(url: string, s3Endpoint?: string, s3Region?: string): string {
  const m = /^s3a?:\/\/([^/]+)(?:\/(.*))?$/i.exec(url);
  if (!m) return url;
  const bucket = m[1]!;
  const key = m[2] ?? "";
  if (s3Endpoint) {
    const base = s3Endpoint.replace(/\/+$/, "");
    return key ? `${base}/${bucket}/${key}` : `${base}/${bucket}`;
  }
  const host = s3Region ? `${bucket}.s3.${s3Region}.amazonaws.com` : `${bucket}.s3.amazonaws.com`;
  return key ? `https://${host}/${key}` : `https://${host}`;
}

export interface IcebergStorageCredentialEntry {
  readonly prefix?: string;
  readonly config?: Readonly<Record<string, string>>;
}

export interface ResolvedIcebergStorageHints {
  readonly mergedConfig: Readonly<Record<string, string>>;
  readonly s3Endpoint?: string;
  readonly s3Region?: string;
  readonly vendedSigV4?: Extract<IcebergRestAuth, { readonly kind: "sigv4" }>;
}

/**
 * Merge Iceberg REST `/v1/config` (`defaults` < `overrides`), table `config`, and longest-prefix
 * `storage-credentials` into effective S3 endpoint, region, and optional vended SigV4 credentials.
 */
export function resolveIcebergStorageHints(
  catalogConfig: { readonly defaults?: Readonly<Record<string, string>>; readonly overrides?: Readonly<Record<string, string>> } | undefined,
  tableConfig: Readonly<Record<string, string>> | undefined,
  storageCredentials: readonly IcebergStorageCredentialEntry[] | undefined,
  tableLocation: string | undefined,
): ResolvedIcebergStorageHints {
  const merged: Record<string, string> = Object.create(null) as Record<string, string>;
  const apply = (rec: Readonly<Record<string, string>> | undefined): void => {
    if (!rec || typeof rec !== "object") return;
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v === "string") merged[k] = v;
    }
  };
  apply(catalogConfig?.defaults);
  apply(catalogConfig?.overrides);
  apply(tableConfig);
  if (Array.isArray(storageCredentials) && storageCredentials.length > 0) {
    let best: IcebergStorageCredentialEntry | undefined;
    let bestLen = -1;
    const loc = tableLocation ?? "";
    for (const entry of storageCredentials) {
      if (!entry || typeof entry !== "object") continue;
      const pfx = typeof entry.prefix === "string" ? entry.prefix : "";
      if (pfx && loc && loc.startsWith(pfx) && pfx.length > bestLen) {
        best = entry;
        bestLen = pfx.length;
      }
    }
    if (!best) best = storageCredentials.find((e) => e && typeof e === "object" && e.config);
    apply(best?.config);
  }
  const s3Endpoint = merged["s3.endpoint"] || undefined;
  const s3Region = merged["client.region"] || merged["s3.region"] || merged["s3.signing-region"] || undefined;
  const ak = merged["s3.access-key-id"];
  const sk = merged["s3.secret-access-key"];
  const tok = merged["s3.session-token"];
  const vendedSigV4: Extract<IcebergRestAuth, { readonly kind: "sigv4" }> | undefined =
    ak && sk
      ? {
          kind: "sigv4",
          accessKeyId: ak,
          secretAccessKey: sk,
          ...(tok ? { sessionToken: tok } : {}),
          region: s3Region ?? "us-east-1",
          service: "s3",
        }
      : undefined;
  return {
    mergedConfig: merged,
    ...(s3Endpoint ? { s3Endpoint } : {}),
    ...(s3Region ? { s3Region } : {}),
    ...(vendedSigV4 ? { vendedSigV4 } : {}),
  };
}

/**
 * Sign an HTTP request with AWS Signature Version 4 using WebCrypto (`crypto.subtle`).
 * Pure edge/browser implementation with zero Node or AWS SDK dependencies.
 */
export async function signAwsSigV4(
  method: string,
  targetUrl: string,
  headers: Headers,
  body: string,
  auth: Extract<IcebergRestAuth, { readonly kind: "sigv4" }>,
  now: Date,
  defaultService?: string,
): Promise<void> {
  const parsed = new URL(targetUrl);
  const service =
    auth.service ??
    defaultService ??
    (/(^|\.)s3tables\./i.test(parsed.hostname) ? "s3tables" : "execute-api");
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = await webSha256Hex(body);

  // Strip any stale Authorization / security token before canonicalizing signed headers.
  headers.delete("authorization");
  headers.set("host", parsed.host);
  headers.set("x-amz-date", amzDate);
  headers.set("x-amz-content-sha256", payloadHash);
  if (auth.sessionToken) headers.set("x-amz-security-token", auth.sessionToken);
  else headers.delete("x-amz-security-token");

  const canonicalHeadersList: [string, string][] = [];
  headers.forEach((val, key) => {
    canonicalHeadersList.push([key.toLowerCase(), val.trim().replace(/\s+/g, " ")]);
  });
  canonicalHeadersList.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = canonicalHeadersList.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = canonicalHeadersList.map(([k]) => k).join(";");

  // Per AWS SigV4 spec: S3 single-encodes path segments; all other services (s3tables, execute-api, glue, ...) double-encode.
  const canonicalUri = parsed.pathname
    .split("/")
    .map((seg) => {
      const single = normalizeCanonicalSegment(seg);
      return service === "s3" ? single : encodeRfc3986(single);
    })
    .join("/");

  const queryPairs: [string, string][] = [];
  parsed.searchParams.forEach((v, k) => {
    queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  });
  queryPairs.sort(([ak, av], [bk, bv]) => (ak !== bk ? (ak < bk ? -1 : 1) : av < bv ? -1 : av > bv ? 1 : 0));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${auth.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await webSha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await webHmacSha256(`AWS4${auth.secretAccessKey}`, dateStamp);
  const kRegion = await webHmacSha256(kDate, auth.region);
  const kService = await webHmacSha256(kRegion, service);
  const kSigning = await webHmacSha256(kService, "aws4_request");
  const signature = toHex(await webHmacSha256(kSigning, stringToSign));

  headers.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${auth.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
}

/** Exchange OAuth2 client credentials for a bearer token against an Iceberg REST catalog token endpoint. */
export async function resolveOAuth2Token(
  auth: Extract<IcebergRestAuth, { readonly kind: "oauth2" }>,
  baseCatalogUrl: string,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<string> {
  const tokenEndpoint = auth.tokenUrl ?? `${baseCatalogUrl.replace(/\/+$/, "")}/v1/oauth/tokens`;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: auth.clientId,
    client_secret: auth.clientSecret,
    ...(auth.scope ? { scope: auth.scope } : {}),
  }).toString();
  const res = await fetchFn(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    fail("E-NETWORK", `Iceberg REST OAuth2 token exchange failed with HTTP ${res.status}.`, {
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  const tokenJson = (await res.json()) as { readonly access_token?: string };
  if (!tokenJson.access_token) {
    fail("E-NETWORK", "Iceberg REST OAuth2 response did not include `access_token`.");
  }
  return tokenJson.access_token;
}

const isNonNullableComposite = (d: ChDtype): boolean =>
  d.kind === "array" || d.kind === "map" || d.kind === "tuple" || d.kind === "json";

/** Map an Apache Iceberg v1–v3 type descriptor to ClickHouse `ChDtype` and `typeText`. */
export function mapIcebergType(rawType: unknown): { readonly dtype: ChDtype; readonly typeText: string } {
  if (typeof rawType === "string") {
    const tLow = rawType.trim().toLowerCase();
    if (tLow === "boolean") return { dtype: { kind: "bool" }, typeText: "Bool" };
    if (tLow === "int") return { dtype: { kind: "int", bits: 32, signed: true }, typeText: "Int32" };
    if (tLow === "long") return { dtype: { kind: "int", bits: 64, signed: true }, typeText: "Int64" };
    if (tLow === "float") return { dtype: { kind: "float", bits: 32 }, typeText: "Float32" };
    if (tLow === "double") return { dtype: { kind: "float", bits: 64 }, typeText: "Float64" };
    if (tLow === "date") return { dtype: { kind: "date", wide: true }, typeText: "Date32" };
    if (tLow === "time") return { dtype: { kind: "int", bits: 64, signed: true }, typeText: "Int64" };
    if (tLow === "timestamp") return { dtype: { kind: "datetime64", precision: 6 }, typeText: "DateTime64(6)" };
    if (tLow === "timestamptz") return { dtype: { kind: "datetime64", precision: 6, timezone: "UTC" }, typeText: "DateTime64(6, 'UTC')" };
    if (tLow === "timestamp_ns") return { dtype: { kind: "datetime64", precision: 9 }, typeText: "DateTime64(9)" };
    if (tLow === "timestamptz_ns") return { dtype: { kind: "datetime64", precision: 9, timezone: "UTC" }, typeText: "DateTime64(9, 'UTC')" };
    if (tLow === "string" || tLow === "binary") return { dtype: { kind: "string" }, typeText: "String" };
    // Iceberg v3 geospatial types are stored as ISO WKB bytes (preserved losslessly in Column.getBytes(),
    // distinct from ClickHouse's Variant-encoded native `Geometry` column layout; ADR 0260, #790).
    if (
      tLow === "geometry" ||
      tLow.startsWith("geometry(") ||
      tLow === "geography" ||
      tLow.startsWith("geography(")
    ) {
      return { dtype: { kind: "string" }, typeText: "String" };
    }
    if (tLow === "uuid") return { dtype: { kind: "uuid" }, typeText: "UUID" };
    const decMatch = /^decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(tLow);
    if (decMatch) {
      const precision = Number(decMatch[1]);
      const scale = Number(decMatch[2]);
      return { dtype: { kind: "decimal", precision, scale }, typeText: `Decimal(${precision}, ${scale})` };
    }
    const fixedMatch = /^fixed\[\s*(\d+)\s*\]$/.exec(tLow);
    if (fixedMatch) {
      const len = Number(fixedMatch[1]);
      return { dtype: { kind: "string", fixed: len }, typeText: `FixedString(${len})` };
    }
    return { dtype: { kind: "string" }, typeText: "String" };
  }
  if (rawType && typeof rawType === "object") {
    const obj = rawType as Record<string, unknown>;
    if (obj["type"] === "list") {
      const elem = mapIcebergType(obj["element"]);
      const elemNullable = obj["element-required"] === false && !isNonNullableComposite(elem.dtype);
      const elemDtype: ChDtype = elemNullable ? { kind: "nullable", inner: elem.dtype } : elem.dtype;
      const elemText = elemNullable ? `Nullable(${elem.typeText})` : elem.typeText;
      return { dtype: { kind: "array", item: elemDtype }, typeText: `Array(${elemText})` };
    }
    if (obj["type"] === "map") {
      const k = mapIcebergType(obj["key"]);
      const v = mapIcebergType(obj["value"]);
      const valNullable = obj["value-required"] === false && !isNonNullableComposite(v.dtype);
      const valDtype: ChDtype = valNullable ? { kind: "nullable", inner: v.dtype } : v.dtype;
      const valText = valNullable ? `Nullable(${v.typeText})` : v.typeText;
      return { dtype: { kind: "map", key: k.dtype, value: valDtype }, typeText: `Map(${k.typeText}, ${valText})` };
    }
    if (obj["type"] === "struct" && Array.isArray(obj["fields"])) {
      const fields = (obj["fields"] as readonly IcebergField[]).map((f) => {
        const inner = mapIcebergType(f.type);
        const nullable = f.required === false && !isNonNullableComposite(inner.dtype);
        const dtype: ChDtype = nullable ? { kind: "nullable", inner: inner.dtype } : inner.dtype;
        const typeText = nullable ? `Nullable(${inner.typeText})` : inner.typeText;
        return { name: f.name, dtype, typeText };
      });
      return {
        dtype: { kind: "tuple", elements: fields.map((f) => ({ name: f.name, dtype: f.dtype })) },
        typeText: `Tuple(${fields.map((f) => `${quote(f.name)} ${f.typeText}`).join(", ")})`,
      };
    }
  }
  return { dtype: { kind: "string" }, typeText: "String" };
}
