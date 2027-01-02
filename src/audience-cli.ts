// Node-only CLI helper for `chdf audience build` (Wave F10, ADR 0253).
// Loads JSON specs safely or JS/TS view modules via native ESM `import()` (zero `eval` / `vm`).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineAudienceView, renderAudienceHtmlAsync, type AudienceOutputsInput, type AudienceView, type AudienceViewSpec } from "./audience.ts";
import { fail } from "./errors.ts";

export interface BuildAudienceReportOptions {
  readonly viewPath: string;
  readonly dataPath: string;
  readonly outPath: string;
  readonly title?: string;
  readonly strict?: boolean;
  readonly generatedAt?: string;
  readonly verifyBundle?: boolean;
  readonly verifyKey?: string | Uint8Array;
  readonly publicKey?: CryptoKey | string | Uint8Array;
  readonly keyId?: string;
  readonly requireSignature?: boolean;
  readonly receiptHmacKey?: string | Uint8Array;
  readonly receiptPublicKey?: CryptoKey | string | Uint8Array;
  readonly requireReceiptSignature?: boolean;
}

export interface BuildAudienceReportResult {
  readonly outPath: string;
  readonly bytes: number;
  readonly title: string;
  readonly strict: boolean;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function rejectForbiddenKeys(value: unknown, what: string, depth = 0): void {
  if (depth > 32) {
    fail("E-VALUE", `Maximum nesting depth (32) exceeded while validating ${what}.`);
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const el of value) rejectForbiddenKeys(el, what, depth + 1);
    return;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return;
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `Forbidden key ${JSON.stringify(k)} in ${what}.`);
    rejectForbiddenKeys((value as Record<string, unknown>)[k], what, depth + 1);
  }
}

async function loadAudienceView(viewPath: string): Promise<AudienceView> {
  const abs = resolve(viewPath);
  if (!existsSync(abs)) {
    fail("E-TYPE", `Audience view file not found: ${abs}`);
  }
  if (/\.json$/i.test(abs)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(abs, "utf8")) as unknown;
    } catch {
      fail("E-TYPE", `Audience view JSON is malformed: ${abs}`);
    }
    rejectForbiddenKeys(raw, viewPath);
    return defineAudienceView(raw as AudienceViewSpec);
  }
  if (/\.(?:[cm]?ts|[cm]?js)$/i.test(abs)) {
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail("E-TYPE", `Could not load audience view module ${JSON.stringify(viewPath)}: ${msg}`);
    }
    const candidate = mod["view"] ?? mod["default"];
    if (!candidate || typeof candidate !== "object") {
      fail("E-TYPE", `Audience view module ${JSON.stringify(viewPath)} must export \`view\` or a default AudienceViewSpec.`);
    }
    return defineAudienceView(candidate as AudienceViewSpec);
  }
  fail("E-TYPE", `Unsupported audience view extension for ${JSON.stringify(viewPath)}; expected .json, .ts, or .js.`);
}

function loadAudienceData(dataPath: string): AudienceOutputsInput {
  const abs = resolve(dataPath);
  if (!existsSync(abs)) {
    fail("E-TYPE", `Audience data bundle file not found: ${abs}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
  } catch {
    fail("E-MANIFEST", `Audience data JSON is malformed: ${abs}`);
  }
  rejectForbiddenKeys(parsed, dataPath);
  return parsed as AudienceOutputsInput;
}

/** Build a single-file, zero-CDN, CSP-strict provenance-linked HTML report on disk (`chdf audience build`). */
export async function buildAudienceReportFile(options: BuildAudienceReportOptions): Promise<BuildAudienceReportResult> {
  const view = await loadAudienceView(options.viewPath);
  const data = loadAudienceData(options.dataPath);
  const strict = options.strict !== false;
  const html = await renderAudienceHtmlAsync(view, data, {
    ...(options.title !== undefined ? { title: options.title } : {}),
    strict,
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
    ...(options.verifyBundle !== undefined ? { verifyBundle: options.verifyBundle } : {}),
    ...(options.verifyKey !== undefined ? { verifyKey: options.verifyKey } : {}),
    ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
    ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
    ...(options.requireSignature !== undefined ? { requireSignature: options.requireSignature } : {}),
    ...(options.receiptHmacKey !== undefined ? { receiptHmacKey: options.receiptHmacKey } : {}),
    ...(options.receiptPublicKey !== undefined ? { receiptPublicKey: options.receiptPublicKey } : {}),
    ...(options.requireReceiptSignature !== undefined ? { requireReceiptSignature: options.requireReceiptSignature } : {}),
  });
  const absOut = resolve(options.outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, html, "utf8");
  return Object.freeze({
    outPath: absOut,
    bytes: Buffer.byteLength(html, "utf8"),
    title: options.title ?? view.title,
    strict,
  });
}
