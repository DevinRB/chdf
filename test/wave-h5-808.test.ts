// Wave H5 Issue #808 comprehensive regression tests:
// 1. Audience Views & <chdf-explore> (integrity fail-closed, HMAC/Ed25519 signature & receipt verification,
//    parser-first URL validation, double-fetch race/abort, Measure.kind KPIs, a11y/adoptedStyleSheets, formatting/depth/base64)
// 2. SEP-1865 MCP App UI (MAX_ROWS scoped to rows, sha256 CSP, postMessage hardening, KPI ID exclusion,
//    multi-dim SVG time-series, stacked drilldown + Reset, readyState init, SVG keyboard a11y)
// 3. Mosaic & chdf explore (BETWEEN/quoted-literal SQL lexer, SELECT projection/aliases, full-filtered /api/kpis & /api/facets,
//    --file safe table names, signed --bundle verification, ReDoS/3VL/S21 ratio rollups, explore UI race/prototype guard,
//    buildPreaggSql typed boundParams, hydrate dedup, typed URL cursors, full structural RequestPolicy)
// 4. @chdf/chdf/react (multi-page >=4 sync pagination via keyset cursor & offset fallback, atomic buildSyncFn rollback/onError,
//    createSealedResource abort & zero unhandledRejection, AbortSignal.any composition, collision-free composite & query keys)

import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import "../src/arrow.ts";
import {
  defineAudienceView,
  defineChdfExploreElement,
  renderAudienceHtml,
  renderAudienceHtmlAsync,
} from "../src/audience.ts";
import { buildAudienceReportFile } from "../src/audience-cli.ts";
import { connectLocal } from "../src/chdb.ts";
import { runCli } from "../src/cli.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/cursor.ts";
import { executeDdlStatements } from "../src/ddl.ts";
import { ChdfError } from "../src/errors.ts";
import { startExploreServer } from "../src/explore.ts";
import { t, tableRef, type Table } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { buildMcpAppExplorerHtml, MCP_APP_CSP_POLICY } from "../src/mcp-app-ui.ts";
import {
  createExploreHandler,
  createHybridPreaggConnector,
  requestToSearchParams,
  searchParamsToRequest,
} from "../src/mosaic.ts";
import {
  createSealedResource,
  sealedCollectionOptions,
  sealedQueryOptions,
  semanticCollectionOptions,
} from "../src/react.ts";
import { createReceipt, createReceiptAsync } from "../src/receipt.ts";
import { seal } from "../src/seal.ts";
import { signManifestAsync } from "../src/sealed.ts";
import { sha256Hex } from "../src/sha256.ts";

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJson(v)).join(",")}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

async function makeEd25519Pair(): Promise<{
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly pubPem: string;
}> {
  const pair = (await webcrypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await webcrypto.subtle.exportKey("spki", pair.publicKey));
  const b64 = Buffer.from(spki).toString("base64").replace(/(.{64})/g, "$1\n").trim();
  const pubPem = `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`;
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, pubPem };
}

const makeTempDir = (): string => mkdtempSync(join(tmpdir(), "chdf-808-"));

function extractProvJson(html: string): Record<string, any> {
  const m = /<script type="application\/json" id="chdf-provenance">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, "Expected embedded provenance JSON script");
  return JSON.parse(m[1]!) as Record<string, any>;
}

// Minimal zero-innerHTML Mock DOM for <chdf-explore> tests
class MockNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: MockNode[] = [];
  readonly listeners = new Map<string, ((ev?: any) => void)[]>();
  adoptedStyleSheets: unknown[] = [];
  #text = "";
  readonly ownerDoc: MockDomDoc;

  constructor(tag: string, ownerDoc: MockDomDoc) {
    this.tagName = tag;
    this.ownerDoc = ownerDoc;
  }

  get textContent(): string {
    return this.#text;
  }
  set textContent(v: string) {
    this.#text = String(v);
    this.children.length = 0;
  }
  get innerHTML(): string {
    return "";
  }
  set innerHTML(_v: string) {
    this.ownerDoc.innerHtmlWrites++;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(child: MockNode): MockNode {
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes: MockNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }
  addEventListener(type: string, fn: (ev?: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  click(): void {
    this.dispatch("click", { preventDefault() {} });
  }
}

class MockDomDoc {
  innerHtmlWrites = 0;
  createElement(tag: string): MockNode {
    return new MockNode(tag, this);
  }
  createElementNS(_ns: string, tag: string): MockNode {
    return new MockNode(tag, this);
  }
  createTextNode(text: string): MockNode {
    const n = new MockNode("#text", this);
    n.textContent = text;
    return n;
  }
}

function flattenText(node: MockNode): string {
  const parts: string[] = [];
  if (node.textContent) parts.push(node.textContent);
  for (const c of node.children) parts.push(flattenText(c));
  return parts.join(" ");
}

function findEls(node: MockNode, tag: string): MockNode[] {
  const out: MockNode[] = [];
  if (node.tagName === tag) out.push(node);
  for (const c of node.children) out.push(...findEls(c, tag));
  return out;
}

// ---- Isolation ----

test("L10 [fixture]: (#808) audience, mcp-app-ui, mosaic, and react maintain strict module isolation", () => {
  const audienceSrc = readFileSync(resolve("src/audience.ts"), "utf8");
  assert.doesNotMatch(audienceSrc, /from\s+["']node:/);
  assert.doesNotMatch(audienceSrc, /from\s+["']\.\/(?:sql|expr|bind|frame|load|catalog|arrow|local|model)\.ts["']/);
  assert.doesNotMatch(audienceSrc, /from\s+["']@uwdata\/flechette/);

  const mcpUiSrc = readFileSync(resolve("src/mcp-app-ui.ts"), "utf8");
  assert.doesNotMatch(mcpUiSrc, /from\s+["']node:/);
  assert.doesNotMatch(mcpUiSrc, /from\s+["']\.\/(?:sql|expr|bind|frame|load|catalog|arrow|local|model)\.ts["']/);

  const mosaicSrc = readFileSync(resolve("src/mosaic.ts"), "utf8");
  assert.doesNotMatch(mosaicSrc, /from\s+["']node:/);
  assert.doesNotMatch(mosaicSrc, /from\s+["']@uwdata\/(?:mosaic|flechette)/);
  assert.doesNotMatch(mosaicSrc, /from\s+["']\.\/arrow\.ts["']/);

  const reactSrc = readFileSync(resolve("src/react.ts"), "utf8");
  assert.doesNotMatch(reactSrc, /from\s+["']react/);
  assert.doesNotMatch(reactSrc, /from\s+["']node:/);
  assert.doesNotMatch(reactSrc, /from\s+["']\.\/(?:sql|expr|bind|frame|load|catalog|arrow|local|model)\.ts["']/);
});

// ---- Part 1: Audience Views & <chdf-explore> ----

test("L8, L10 [fixture]: (#808) renderAudienceHtml fails closed when bundleHash is stripped or contentHash is tampered", () => {
  const frame = tableRef("analytics", "sales", { region: t.String, rev: t.Float64 })
    .groupBy("region")
    .agg((r) => ({ total: r.rev.sum() }));
  const sealed = seal(
    { sales: frame },
    {
      target: "static",
      staticData: { sales: [{ region: "US", total: 100 }] },
    },
  );
  const view = defineAudienceView({
    title: "Integrity Test",
    sections: [{ heading: "S", body: "Total: {{metric:sales.total}}" }],
  });

  // Stripping bundleHash MUST fail closed when verifyBundle !== false (default true).
  const stripped = JSON.parse(JSON.stringify(sealed.staticBundle)) as Record<string, any>;
  delete stripped["bundleHash"];
  assert.throws(
    () => renderAudienceHtml(view, stripped as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
  assert.throws(
    () => renderAudienceHtml(view, stripped as never, { verifyBundle: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
  // Explicit opt-out verifyBundle: false renders without claiming bundleVerified.
  const unverifiedHtml = renderAudienceHtml(view, stripped as never, { verifyBundle: false });
  assert.notEqual(extractProvJson(unverifiedHtml)["bundleVerified"], true);

  // Tampering dataset + recomputing bundleHash while keeping manifest entry contentHash MUST fail E-MANIFEST.
  const tamperedContent = JSON.parse(JSON.stringify(sealed.staticBundle)) as Record<string, any>;
  const qHash = Object.keys(tamperedContent["datasets"])[0]!;
  tamperedContent["datasets"][qHash]["rows"][0]["total"] = 999999;
  tamperedContent["bundleHash"] = sha256Hex(
    `chdf-static-bundle-v1\n${canonicalJson({ manifest: tamperedContent["manifest"], datasets: tamperedContent["datasets"] })}`,
  );
  assert.throws(
    () => renderAudienceHtml(view, tamperedContent as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
});

test("L8, L10 [fixture]: (#808) renderAudienceHtml and renderAudienceHtmlAsync verify HMAC and Ed25519 signatures, omit unverified signatures from provenance, and verify attached receipts", async () => {
  const frame = tableRef("analytics", "sales", { region: t.String, rev: t.Float64 })
    .groupBy("region")
    .agg((r) => ({ total: r.rev.sum() }));
  const view = defineAudienceView({
    title: "Signed Report",
    sections: [{ heading: "S", body: "Total: {{metric:sales.total}}" }],
  });

  // 1. HMAC signed bundle
  const hmacSealed = seal(
    { sales: frame },
    {
      target: "static",
      staticData: { sales: [{ region: "US", total: 250 }] },
      signKey: "hmac-top-secret",
      signKeyId: "k-hmac",
      now: "2027-01-01T00:00:00Z",
    },
  );
  // Without verifyKey: MUST NOT copy unverified signature into provenance graph!
  const noKeyHtml = renderAudienceHtml(view, hmacSealed.staticBundle!);
  const noKeyProv = extractProvJson(noKeyHtml);
  assert.equal(noKeyProv["signatureVerified"], false);
  assert.equal(noKeyProv["signature"], undefined);

  // With requireSignature: true and no key -> MUST fail closed
  assert.throws(
    () => renderAudienceHtml(view, hmacSealed.staticBundle!, { requireSignature: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );

  // With wrong HMAC key -> MUST fail E-MANIFEST
  assert.throws(
    () => renderAudienceHtml(view, hmacSealed.staticBundle!, { verifyKey: "wrong-secret" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );

  // With correct HMAC key + keyId -> verified and signature included in provenance
  const verifiedHmacHtml = renderAudienceHtml(view, hmacSealed.staticBundle!, {
    verifyKey: "hmac-top-secret",
    keyId: "k-hmac",
    requireSignature: true,
  });
  const verifiedHmacProv = extractProvJson(verifiedHmacHtml);
  assert.equal(verifiedHmacProv["signatureVerified"], true);
  assert.equal(verifiedHmacProv["signature"]["keyId"], "k-hmac");

  // Stripped signature when verifyKey provided -> MUST fail E-MANIFEST
  const strippedSig = JSON.parse(JSON.stringify(hmacSealed.staticBundle)) as Record<string, any>;
  delete strippedSig["signature"];
  assert.throws(
    () => renderAudienceHtml(view, strippedSig as never, { verifyKey: "hmac-top-secret" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );

  // 2. Ed25519 signed bundle via renderAudienceHtmlAsync
  const pair = await makeEd25519Pair();
  const otherPair = await makeEd25519Pair();

  const unsignedStatic = seal(
    { sales: frame },
    {
      target: "static",
      staticData: { sales: [{ region: "EU", total: 400 }] },
      now: "2027-01-01T00:00:00Z",
    },
  );
  const edSig = await signManifestAsync(unsignedStatic.manifest, {
    alg: "ed25519",
    privateKey: pair.privateKey,
    keyId: "ed-2027",
  });
  const edBundle = { ...unsignedStatic.staticBundle!, signature: edSig };

  // Sync renderAudienceHtml rejects Ed25519 publicKey cleanly pointing to async variant
  assert.throws(
    () => renderAudienceHtml(view, edBundle as never, { publicKey: pair.pubPem }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
  // Wrong Ed25519 key fails closed
  await assert.rejects(
    () => renderAudienceHtmlAsync(view, edBundle as never, { publicKey: otherPair.pubPem, keyId: "ed-2027" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
  // Valid Ed25519 key verifies cleanly
  const edHtml = await renderAudienceHtmlAsync(view, edBundle as never, {
    publicKey: pair.pubPem,
    keyId: "ed-2027",
    requireSignature: true,
  });
  const edProv = extractProvJson(edHtml);
  assert.equal(edProv["signatureVerified"], true);
  assert.equal(edProv["signature"]["alg"], "ed25519");

  // 3. Attached receipt verification (HMAC sync + Ed25519 async)
  const hmacReceipt = createReceipt({
    payload: { rows: 1, total: 250 },
    issuedAt: "2027-01-01T00:00:00Z",
    algorithm: "hmac-sha256",
    key: "rcpt-secret",
    keyId: "rcpt-1",
  });
  const outputsWithReceipt = {
    sales: {
      rows: [{ region: "US", total: 250 }],
      receipt: hmacReceipt,
    },
  };
  const rcptOk = renderAudienceHtml(view, outputsWithReceipt, {
    receiptHmacKey: "rcpt-secret",
    requireReceiptSignature: true,
  });
  assert.equal(extractProvJson(rcptOk)["queries"]["sales"]["receiptVerified"], true);
  assert.throws(
    () => renderAudienceHtml(view, outputsWithReceipt, { receiptHmacKey: "wrong-rcpt-secret" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );

  const edReceipt = await createReceiptAsync({
    payload: { rows: 1, total: 400 },
    issuedAt: "2027-01-01T00:00:00Z",
    algorithm: "ed25519",
    privateKey: pair.privateKey,
    keyId: "rcpt-ed",
  });
  const edRcptHtml = await renderAudienceHtmlAsync(
    view,
    { sales: { rows: [{ region: "EU", total: 400 }], receipt: edReceipt } },
    { receiptPublicKey: pair.pubPem, requireReceiptSignature: true },
  );
  assert.equal(extractProvJson(edRcptHtml)["queries"]["sales"]["receiptVerified"], true);
  await assert.rejects(
    () =>
      renderAudienceHtmlAsync(
        view,
        { sales: { rows: [{ region: "EU", total: 400 }], receipt: edReceipt } },
        { receiptPublicKey: otherPair.pubPem, requireReceiptSignature: true },
      ),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
});

test("L8, L10 [fixture]: (#808) chdf audience build CLI verifies HMAC (--key-env) and Ed25519 (--public-key-file) signed bundles and rejects forged signatures", async () => {
  const dir = makeTempDir();
  const prevEnv = process.env["CHDF_TEST_AUD_HMAC"];
  try {
    const frame = tableRef("analytics", "sales", { region: t.String, rev: t.Float64 }).select("region", "rev");
    const viewPath = join(dir, "view.json");
    writeFileSync(
      viewPath,
      JSON.stringify({
        title: "CLI Signed Report",
        sections: [{ heading: "Metrics", body: "Rev: {{metric:sales.rev}}" }],
      }),
    );

    // HMAC bundle via --key-env
    const hmacSealed = seal(
      { sales: frame },
      { target: "static", staticData: { sales: [{ region: "US", rev: 777 }] }, signKey: "cli-hmac-key", signKeyId: "k1" },
    );
    const hmacPath = join(dir, "hmac-bundle.json");
    const outHmac = join(dir, "hmac.html");
    writeFileSync(hmacPath, JSON.stringify(hmacSealed.staticBundle));
    process.env["CHDF_TEST_AUD_HMAC"] = "cli-hmac-key";

    let out = "";
    let err = "";
    const codeOk = await runCli(
      ["audience", "build", viewPath, "--data", hmacPath, "--out", outHmac, "--key-env", "CHDF_TEST_AUD_HMAC", "--key-id", "k1", "--require-signature", "--json"],
      { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } },
    );
    assert.equal(codeOk, 0, err);
    assert.equal(extractProvJson(readFileSync(outHmac, "utf8"))["signatureVerified"], true);

    // Wrong key fails non-zero
    process.env["CHDF_TEST_AUD_HMAC"] = "wrong-hmac";
    const codeBad = await runCli(
      ["audience", "build", viewPath, "--data", hmacPath, "--out", join(dir, "bad.html"), "--key-env", "CHDF_TEST_AUD_HMAC"],
      { stdout: () => {}, stderr: () => {} },
    );
    assert.equal(codeBad, 1);

    // Ed25519 bundle via --public-key-file
    const pair = await makeEd25519Pair();
    const pubPath = join(dir, "pub.pem");
    writeFileSync(pubPath, pair.pubPem);
    const baseStatic = seal({ sales: frame }, { target: "static", staticData: { sales: [{ region: "EU", rev: 888 }] } });
    const edSig = await signManifestAsync(baseStatic.manifest, { alg: "ed25519", privateKey: pair.privateKey, keyId: "ed-cli" });
    const edPath = join(dir, "ed-bundle.json");
    const outEd = join(dir, "ed.html");
    writeFileSync(edPath, JSON.stringify({ ...baseStatic.staticBundle!, signature: edSig }));

    const codeEd = await runCli(
      ["audience", "build", viewPath, "--data", edPath, "--out", outEd, "--public-key-file", pubPath, "--key-id", "ed-cli", "--require-signature"],
      { stdout: () => {}, stderr: (s) => { err += s; } },
    );
    assert.equal(codeEd, 0, err);
    assert.equal(extractProvJson(readFileSync(outEd, "utf8"))["signatureVerified"], true);

    // Audience CLI rejects overly deep JSON (>32 nesting) fail-closed
    let deepObj: Record<string, unknown> = { ok: 1 };
    for (let i = 0; i < 36; i++) deepObj = { nested: deepObj };
    const deepViewPath = join(dir, "deep-view.json");
    writeFileSync(deepViewPath, JSON.stringify(deepObj));
    await assert.rejects(
      () => buildAudienceReportFile({ viewPath: deepViewPath, dataPath: hmacPath, outPath: join(dir, "deep.html") }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
    );
  } finally {
    if (prevEnv === undefined) delete process.env["CHDF_TEST_AUD_HMAC"];
    else process.env["CHDF_TEST_AUD_HMAC"] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L8, L10 [fixture]: (#808) <chdf-explore> parser-first URL validation blocks tab/control-char data:, javascript:, blob:, file:, protocol-relative //, and opaque null origins", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevCE = g["customElements"];
  const prevEl = g["HTMLElement"];
  const prevDoc = g["document"];
  const prevLoc = g["location"];
  try {
    const registry = new Map<string, new () => Record<string, unknown>>();
    const doc = new MockDomDoc();
    class FakeEl {
      ownerDocument = doc;
      attrs: Record<string, string> = {};
      shadow: MockNode | undefined;
      attachShadow() { this.shadow = doc.createElement("#shadow-root"); return this.shadow; }
      getAttribute(n: string) { return Object.hasOwn(this.attrs, n) ? this.attrs[n]! : null; }
      hasAttribute(n: string) { return Object.hasOwn(this.attrs, n); }
      setAttribute(n: string, v: string) {
        const prev = this.getAttribute(n);
        this.attrs[n] = v;
        (this as any).attributeChangedCallback?.(n, prev, v);
      }
      querySelector() { return null; }
    }
    g["HTMLElement"] = FakeEl;
    g["document"] = doc;
    g["location"] = { href: "https://reports.example.test/view", origin: "https://reports.example.test" };
    g["customElements"] = {
      get: (n: string) => registry.get(n),
      define: (n: string, ctor: new () => Record<string, unknown>) => { registry.set(n, ctor); },
    };

    defineChdfExploreElement("chdf-explore-url808");
    const Ctor = registry.get("chdf-explore-url808")!;

    let fetchCount = 0;
    const makeEl = (allowCrossOrigin = false) => {
      const el = new Ctor() as any;
      if (allowCrossOrigin) el.attrs["data-allow-cross-origin"] = "";
      el.fetcher = async () => {
        fetchCount++;
        return new Response("[]", { status: 200 });
      };
      el.connectedCallback();
      return el;
    };

    // Tab-smuggled data: URL and forbidden schemes MUST be blocked even when data-allow-cross-origin is set!
    const el1 = makeEl(true);
    for (const hostile of [
      "data\t:application/json,[]",
      "data\n:application/json,[]",
      "java\tscript:alert(1)",
      "data:application/json,[]",
      "blob:https://reports.example.test/123",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
    ]) {
      el1.setAttribute("data-src", hostile);
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(fetchCount, 0, `Hostile URL must not fetch: ${JSON.stringify(hostile)}`);
    }

    // Protocol-relative //evil.com MUST be blocked without data-allow-cross-origin!
    const elSame = makeEl(false);
    elSame.setAttribute("data-src", "//evil.example.org/p.json");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCount, 0);

    // Protocol-relative //evil.com MUST ALSO be blocked when baseHref is non-http (file:/opaque origin), even with data-allow-cross-origin!
    g["location"] = { href: "file:///tmp/report.html", origin: "null" };
    const el2 = makeEl(false);
    el2.setAttribute("data-src", "//evil.example.org/p.json");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCount, 0);

    // Opaque "null" origin MUST block https cross-origin fetch without data-allow-cross-origin,
    // and MUST STILL block data: and protocol-relative // even WITH data-allow-cross-origin!
    el2.setAttribute("data-src", "https://reports.example.test/data.json");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCount, 0);

    const el3 = makeEl(true);
    el3.setAttribute("data-src", "//evil.example.org/p.json");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCount, 0);
    el3.setAttribute("data-src", "data:application/json,[]");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(fetchCount, 0);

    el3.setAttribute("data-src", "https://reports.example.test/data.json");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchCount, 1);
  } finally {
    if (prevCE === undefined) delete g["customElements"]; else g["customElements"] = prevCE;
    if (prevEl === undefined) delete g["HTMLElement"]; else g["HTMLElement"] = prevEl;
    if (prevDoc === undefined) delete g["document"]; else g["document"] = prevDoc;
    if (prevLoc === undefined) delete g["location"]; else g["location"] = prevLoc;
  }
});

test("L10 [fixture]: (#808) <chdf-explore> deduplicates initial data-src fetch, aborts stale fetches on attribute change and disconnect, and ignores out-of-order responses", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevCE = g["customElements"];
  const prevEl = g["HTMLElement"];
  const prevDoc = g["document"];
  const prevLoc = g["location"];
  try {
    const registry = new Map<string, new () => Record<string, unknown>>();
    const doc = new MockDomDoc();
    class FakeEl {
      ownerDocument = doc;
      attrs: Record<string, string> = {};
      shadow: MockNode | undefined;
      attachShadow() { this.shadow = doc.createElement("#shadow-root"); return this.shadow; }
      getAttribute(n: string) { return Object.hasOwn(this.attrs, n) ? this.attrs[n]! : null; }
      hasAttribute(n: string) { return Object.hasOwn(this.attrs, n); }
      setAttribute(n: string, v: string) {
        const prev = this.getAttribute(n);
        this.attrs[n] = v;
        (this as any).attributeChangedCallback?.(n, prev, v);
      }
      querySelector() { return null; }
    }
    g["HTMLElement"] = FakeEl;
    g["document"] = doc;
    g["location"] = { href: "https://reports.example.test/view", origin: "https://reports.example.test" };
    g["customElements"] = {
      get: (n: string) => registry.get(n),
      define: (n: string, ctor: new () => Record<string, unknown>) => { registry.set(n, ctor); },
    };

    defineChdfExploreElement("chdf-explore-race808");
    const Ctor = registry.get("chdf-explore-race808")!;

    const calls: { url: string; signal?: AbortSignal; resolve: (res: Response) => void }[] = [];
    const el = new Ctor() as any;
    el.fetcher = (url: string, init?: RequestInit) =>
      new Promise<Response>((resolveFn) => {
        calls.push({ url, signal: init?.signal ?? undefined, resolve: resolveFn });
      });

    // Browser lifecycle: attributeChangedCallback runs BEFORE connectedCallback for declarative data-src="..."
    el.setAttribute("data-src", "/api/first.json");
    el.connectedCallback();
    assert.equal(calls.length, 1, "Initial mount with data-src must NOT fetch twice");

    // Changing data-src aborts the first fetch and starts the second
    el.setAttribute("data-src", "/api/second.json");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.signal?.aborted, true, "Prior in-flight fetch must be aborted");
    assert.equal(calls[1]!.signal?.aborted, false);

    // Resolve SECOND first, then resolve STALE FIRST out-of-order
    calls[1]!.resolve(new Response(JSON.stringify([{ label: "FRESH", rev: 200 }]), { status: 200 }));
    await new Promise((r) => setTimeout(r, 15));
    assert.match(flattenText(el.shadow!), /FRESH/);

    calls[0]!.resolve(new Response(JSON.stringify([{ label: "STALE", rev: 1 }]), { status: 200 }));
    await new Promise((r) => setTimeout(r, 15));
    const rendered = flattenText(el.shadow!);
    assert.match(rendered, /FRESH/);
    assert.ok(!rendered.includes("STALE"), "Stale out-of-order fetch must not overwrite fresh data");

    // Disconnecting aborts an active fetch
    el.setAttribute("data-src", "/api/third.json");
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.signal?.aborted, false);
    el.disconnectedCallback();
    assert.equal(calls[2]!.signal?.aborted, true, "disconnectedCallback must abort active fetch");
  } finally {
    if (prevCE === undefined) delete g["customElements"]; else g["customElements"] = prevCE;
    if (prevEl === undefined) delete g["HTMLElement"]; else g["HTMLElement"] = prevEl;
    if (prevDoc === undefined) delete g["document"]; else g["document"] = prevDoc;
    if (prevLoc === undefined) delete g["location"]; else g["location"] = prevLoc;
  }
});

test("L10 [fixture]: (#808) <chdf-explore> respects Measure.kind KPIs, excludes ID columns, sets aria-sort/keyboard sort, dialog role/Escape, and prefers adoptedStyleSheets", () => {
  const g = globalThis as Record<string, unknown>;
  const prevCE = g["customElements"];
  const prevEl = g["HTMLElement"];
  const prevDoc = g["document"];
  const prevCSS = g["CSSStyleSheet"];
  try {
    const registry = new Map<string, new () => Record<string, unknown>>();
    const doc = new MockDomDoc();
    let replacedCss = "";
    class FakeCSSStyleSheet {
      replaceSync(css: string) { replacedCss = css; }
    }
    class FakeEl {
      ownerDocument = doc;
      attrs: Record<string, string> = {};
      shadow: MockNode | undefined;
      attachShadow() { this.shadow = doc.createElement("#shadow-root"); return this.shadow; }
      getAttribute(n: string) { return Object.hasOwn(this.attrs, n) ? this.attrs[n]! : null; }
      hasAttribute(n: string) { return Object.hasOwn(this.attrs, n); }
      setAttribute(n: string, v: string) { this.attrs[n] = v; }
      querySelector() { return null; }
    }
    g["HTMLElement"] = FakeEl;
    g["document"] = doc;
    g["CSSStyleSheet"] = FakeCSSStyleSheet;
    g["customElements"] = {
      get: (n: string) => registry.get(n),
      define: (n: string, ctor: new () => Record<string, unknown>) => { registry.set(n, ctor); },
    };

    defineChdfExploreElement("chdf-explore-a11y808");
    const Ctor = registry.get("chdf-explore-a11y808")!;
    const el = new Ctor() as any;
    el.connectedCallback();
    el.measures = {
      revenue: "additive",
      cvr: { kind: "ratio", numerator: "wins", denominator: "trials" },
      balance: "snapshot",
      uniq_users: "nonAdditive",
    };
    el.data = [
      { user_id: 1001, year: 2026, region: "US", revenue: 100, cvr: 0.2, balance: 500, uniq_users: 40, wins: 2, trials: 10 },
      { user_id: 1002, year: 2026, region: "EU", revenue: 300, cvr: 0.5, balance: 650, uniq_users: 55, wins: 15, trials: 30 },
    ];

    // Prefers adoptedStyleSheets instead of injecting <style> when CSSStyleSheet is supported
    assert.equal(el.shadow!.adoptedStyleSheets.length, 1);
    assert.ok(replacedCss.includes(":host"));
    assert.equal(findEls(el.shadow!, "style").length, 0);

    // Measure.kind KPIs: excludes user_id & year, sums revenue=400, computes cvr=(17/40)=0.425, shows snapshot/nonAdditive badges without summing
    const kpiText = flattenText(el.shadow!);
    assert.ok(!kpiText.includes("user_id sum"), "Must not sum user_id column as KPI");
    assert.ok(!kpiText.includes("year sum"), "Must not sum year column as KPI");
    assert.ok(kpiText.includes("revenue sum"), "Additive measure summed");
    assert.ok(kpiText.includes("400"));
    assert.ok(kpiText.includes("cvr ratio (num/den)"), "Ratio measure labeled ratio (num/den), not summed");
    assert.ok(kpiText.includes("0.425"), "Ratio recomputed as sum(wins)/sum(trials) = 17/40 = 0.425");
    assert.ok(kpiText.includes("balance snapshot · latest"));
    assert.ok(kpiText.includes("650"));
    assert.ok(kpiText.includes("uniq_users non-additive"));

    // Sortable headers have aria-sort="none", tabindex="0", role="button", and respond to Enter/Space keys
    const ths = findEls(el.shadow!, "th");
    assert.equal(ths[0]!.getAttribute("aria-sort"), "none");
    assert.equal(ths[0]!.getAttribute("tabindex"), "0");
    assert.equal(ths[0]!.getAttribute("role"), "button");
    ths[2]!.dispatch("keydown", { key: "Enter", preventDefault() {} });
    const thsAfter = findEls(el.shadow!, "th");
    assert.equal(thsAfter[2]!.getAttribute("aria-sort"), "ascending");
    thsAfter[2]!.dispatch("keydown", { key: " ", preventDefault() {} });
    const thsAfter2 = findEls(el.shadow!, "th");
    assert.equal(thsAfter2[2]!.getAttribute("aria-sort"), "descending");

    // Audience HTML provenance drawer has role="dialog", aria-modal="true", and Escape handler
    const view = defineAudienceView({
      title: "Dialog A11y",
      sections: [{ heading: "H", body: "{{metric:q.v}}" }],
    });
    const html = renderAudienceHtml(view, { q: [{ v: 1 }] });
    assert.match(html, /id="chdf-prov-drawer"[^>]*role="dialog"[^>]*aria-modal="true"/);
    assert.match(html, /ev\.key==="Escape"/);
  } finally {
    if (prevCE === undefined) delete g["customElements"]; else g["customElements"] = prevCE;
    if (prevEl === undefined) delete g["HTMLElement"]; else g["HTMLElement"] = prevEl;
    if (prevDoc === undefined) delete g["document"]; else g["document"] = prevDoc;
    if (prevCSS === undefined) delete g["CSSStyleSheet"]; else g["CSSStyleSheet"] = prevCSS;
  }
});

test("L8, L10 [fixture]: (#808) audience formatting honors precision < 4, protects code spans in markdown, formats unsafe bigints exactly, caps depth > 32 fail-closed, and rejects mid-string base64 padding", () => {
  const view = defineAudienceView({
    title: "Edge Formatting",
    summary: "Keep `a * b * c` and `**bold_in_code**` intact while rendering *em* and **strong**.",
    measures: {
      "q.num0": { kind: "additive", precision: 0 },
      "q.num1": { kind: "additive", precision: 1 },
      "q.num2": { kind: "additive", precision: 2 },
    },
    sections: [
      {
        heading: "Numbers",
        body: [
          "Prec0: {{metric:q.num0 | format=number}}",
          "Prec1: {{metric:q.num1 | format=number}}",
          "Prec2: {{metric:q.num2 | format=number}}",
          "Big: {{metric:q.big | format=number}}",
          "BigIntStr: {{metric:q.bigStr | format=number}}",
        ].join("\n\n"),
      },
    ],
  });

  const html = renderAudienceHtml(view, {
    q: [{ num0: 12.34567, num1: 12.34567, num2: 12.34567, big: 9007199254740993n, bigStr: "-12345678901234567890" }],
  });

  // precision < 4 honored (not overridden to 4 digits!)
  assert.match(html, /Prec0:[\s\S]*?>12</);
  assert.match(html, /Prec1:[\s\S]*?>12\.3</);
  assert.match(html, /Prec2:[\s\S]*?>12\.35</);

  // Unsafe bigint formatted exactly without Number() precision loss (9007199254740993 != 9007199254740992)
  assert.ok(html.includes("9,007,199,254,740,993"), "Unsafe bigint must preserve exact least-significant digit");
  assert.ok(!html.includes("9,007,199,254,740,992"));
  assert.ok(html.includes("-12,345,678,901,234,567,890"));

  // Inline markdown protects backtick code spans from *...* and **...** emphasis corruption
  assert.ok(html.includes("<code>a * b * c</code>"));
  assert.ok(html.includes("<code>**bold_in_code**</code>"));
  assert.ok(html.includes("<em>em</em>"));
  assert.ok(html.includes("<strong>strong</strong>"));

  // assertNoForbiddenKeys fails CLOSED at depth > 32 (throws E-VALUE, does not silently return)
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 36; i++) deep = { a: deep };
  assert.throws(
    () => renderAudienceHtml(view, { q: [deep] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );

  // decodeBase64Strict rejects mid-string '=' padding in Arrow dataset
  const frame = tableRef("m", "t", { x: t.Int64 }).select("x");
  const baseBundle = seal({ q: frame }, { target: "static", staticData: { q: [{ x: 1n }] } }).staticBundle!;
  const badB64Bundle = JSON.parse(JSON.stringify(baseBundle)) as Record<string, any>;
  const qHash = Object.keys(badB64Bundle["datasets"])[0]!;
  badB64Bundle["datasets"][qHash] = { format: "arrow", data: "AAAA==BB" };
  assert.throws(
    () => renderAudienceHtml(view, badB64Bundle as never, { verifyBundle: false }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );
});

// ---- Part 2: SEP-1865 MCP App UI ----

function runMcpUiInVm(html: string, opts: {
  standalone?: boolean;
  referrer?: string;
  readyState?: string;
} = {}) {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, "Expected inline script in MCP App HTML");
  const posted: { msg: unknown; targetOrigin: string }[] = [];
  const listeners = new Map<string, ((ev: any) => void)[]>();
  const docListeners = new Map<string, ((ev: any) => void)[]>();

  class VmEl {
    tagName: string;
    id = "";
    className = "";
    hidden = false;
    textContent = "";
    value = "";
    title = "";
    type = "";
    attrs = new Map<string, string>();
    children: VmEl[] = [];
    evMap = new Map<string, ((ev: any) => void)[]>();
    focused = false;
    constructor(tag: string) { this.tagName = tag; }
    setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    appendChild(c: VmEl) { this.children.push(c); return c; }
    replaceChildren(...cs: VmEl[]) { this.children = [...cs]; }
    get firstChild(): VmEl | null { return this.children[0] ?? null; }
    removeChild(c: VmEl) {
      const idx = this.children.indexOf(c);
      if (idx !== -1) this.children.splice(idx, 1);
    }
    addEventListener(t: string, fn: (ev: any) => void) {
      const list = this.evMap.get(t) ?? [];
      list.push(fn);
      this.evMap.set(t, list);
    }
    dispatch(t: string, ev: Record<string, unknown> = {}) {
      for (const fn of this.evMap.get(t) ?? []) fn({ preventDefault() {}, ...ev });
    }
    focus() { this.focused = true; }
    textAll(): string {
      return [this.textContent, ...this.children.map((c) => c.textAll())].filter(Boolean).join(" ");
    }
    querySelectorAll(sel: string): VmEl[] {
      const out: VmEl[] = [];
      const walk = (n: VmEl) => {
        if (
          (sel === "[data-drill-idx]" && n.attrs.has("data-drill-idx")) ||
          n.tagName === sel
        ) out.push(n);
        for (const c of n.children) walk(c);
      };
      walk(this);
      return out;
    }
  }

  const byId = new Map<string, VmEl>();
  for (const id of [
    "bridge-status",
    "governance-ribbon",
    "error-banner",
    "filter-bar",
    "kpi-strip",
    "chart-section",
    "chart-kind",
    "measure-select",
    "chart-wrap",
    "table-section",
    "table-wrap",
  ]) {
    const el = new VmEl(id === "measure-select" ? "select" : "div");
    el.id = id;
    byId.set(id, el);
  }
  const fakeDoc = {
    readyState: opts.readyState ?? "loading",
    referrer: opts.referrer ?? "",
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new VmEl(tag),
    createElementNS: (_ns: string, tag: string) => new VmEl(tag),
    addEventListener: (t: string, fn: (ev: any) => void) => {
      const list = docListeners.get(t) ?? [];
      list.push(fn);
      docListeners.set(t, list);
    },
  };
  const parentWin = {
    postMessage: (msg: unknown, targetOrigin: string) => { posted.push({ msg, targetOrigin }); },
  };
  const fakeWin: Record<string, unknown> = {
    addEventListener: (t: string, fn: (ev: any) => void) => {
      const list = listeners.get(t) ?? [];
      list.push(fn);
      listeners.set(t, list);
    },
    postMessage: (msg: unknown, targetOrigin: string) => { posted.push({ msg, targetOrigin }); },
  };
  fakeWin["parent"] = opts.standalone ? fakeWin : parentWin;

  const ctx = vm.createContext({
    window: fakeWin,
    document: fakeDoc,
    URL,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Math,
    JSON,
    Infinity,
    NaN,
    isFinite,
  });
  vm.runInContext(scriptMatch[1]!, ctx);
  const fireDomReady = () => {
    for (const fn of docListeners.get("DOMContentLoaded") ?? []) fn({});
  };
  const sendMessage = (ev: Record<string, unknown>) => {
    for (const fn of listeners.get("message") ?? []) fn(ev);
  };
  return { byId, posted, parentWin, fakeWin, fireDomReady, sendMessage };
}

test("L8, L10, L11 [fixture]: (#808) MCP App UI uses sha256 CSP without unsafe-inline, scopes MAX_ROWS to rows only, and hardens postMessage standalone and opaque origins", () => {
  // 1. Strict SHA-256 CSP without 'unsafe-inline'
  assert.doesNotMatch(MCP_APP_CSP_POLICY, /unsafe-inline/);
  assert.match(MCP_APP_CSP_POLICY, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(MCP_APP_CSP_POLICY, /style-src 'sha256-[A-Za-z0-9+/=]+'/);

  const html = buildMcpAppExplorerHtml({ maxTableRows: 2 });
  const metaMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(metaMatch);
  const decodedCsp = metaMatch[1]!.replace(/&#39;/g, "'");
  assert.doesNotMatch(decodedCsp, /unsafe-inline/);
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(styleMatch && scriptMatch);
  assert.ok(decodedCsp.includes(`style-src 'sha256-${createHash("sha256").update(styleMatch[1]!).digest("base64")}'`));
  assert.ok(decodedCsp.includes(`script-src 'sha256-${createHash("sha256").update(scriptMatch[1]!).digest("base64")}'`));

  // 2. MAX_ROWS scopes ONLY to `rows` — never truncates columns, measures, advisories, or ledger.entries!
  const env = runMcpUiInVm(html, { readyState: "complete", referrer: "https://host.example.test/chat" });
  // Because readyState === "complete", init() already ran immediately without DOMContentLoaded!
  assert.equal(env.posted.length, 1);
  assert.equal((env.posted[0]!.msg as any).method, "ui/initialize");
  assert.equal(env.posted[0]!.targetOrigin, "https://host.example.test");

  env.sendMessage({
    source: env.parentWin,
    origin: "https://host.example.test",
    data: {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          table: "analytics.sales",
          columns: ["region", "c1", "c2", "c3", "c4"],
          measures: [
            { name: "c1", kind: "additive" },
            { name: "c2", kind: "additive" },
            { name: "c3", kind: "additive" },
            { name: "c4", kind: "additive" },
          ],
          advisories: [
            { code: "A1", message: "adv1" },
            { code: "A2", message: "adv2" },
            { code: "A3", message: "adv3" },
            { code: "A4", message: "adv4" },
          ],
          ledger: {
            laws: ["L8", "L10"],
            entries: [
              { id: 1, status: "verified" },
              { id: 2, status: "verified" },
              { id: 3, status: "verified" },
              { id: 4, status: "verified" },
            ],
          },
          rows: [
            { region: "US", c1: 1, c2: 2, c3: 3, c4: 4 },
            { region: "EU", c1: 5, c2: 6, c3: 7, c4: 8 },
            { region: "APAC", c1: 9, c2: 10, c3: 11, c4: 12 },
            { region: "LATAM", c1: 13, c2: 14, c3: 15, c4: 16 },
          ],
        },
      },
    },
  });

  // Governance ribbon shows all 4 advisories and all 4 verified ledger entries despite maxTableRows=2!
  const ribbonText = env.byId.get("governance-ribbon")!.textAll();
  assert.ok(ribbonText.includes("A1, A2, A3, A4"), `All 4 advisories must survive maxTableRows=2; got ${ribbonText}`);
  assert.ok(ribbonText.includes("4 verified"), `All 4 ledger entries must survive maxTableRows=2; got ${ribbonText}`);
  // All 4 KPI cards preserved despite maxTableRows=2
  assert.equal(env.byId.get("kpi-strip")!.children.length, 4);
  // All 5 columns rendered in thead, while tbody rows sliced to 2
  const ths = env.byId.get("table-wrap")!.querySelectorAll("th");
  const trs = env.byId.get("table-wrap")!.querySelectorAll("tr");
  assert.equal(ths.length, 5, "columns must NOT be truncated by maxTableRows");
  assert.equal(trs.length, 3, "1 header row + 2 data rows (sliced to maxTableRows)");

  // 3. Standalone mode ignores self-originated postMessage!
  const standaloneEnv = runMcpUiInVm(html, { standalone: true, readyState: "complete" });
  standaloneEnv.sendMessage({
    source: standaloneEnv.fakeWin,
    origin: "https://evil.example.test",
    data: {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { table: "spoofed", rows: [{ a: 1 }] } },
    },
  });
  assert.equal(standaloneEnv.byId.get("table-wrap")!.querySelectorAll("table").length, 0, "Standalone mode must ignore self-originated messages");

  // 4. Opaque iframe origin ("null") without hostOrigin/referrer MUST refuse '*' for sensitive tools/call drilldowns!
  const opaqueEnv = runMcpUiInVm(html, { readyState: "complete", referrer: "" });
  opaqueEnv.sendMessage({
    source: opaqueEnv.parentWin,
    origin: "null",
    data: {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          table: "sales",
          rows: [
            { region: "US", rev: 100 },
            { region: "EU", rev: 200 },
          ],
        },
      },
    },
  });
  const postedBefore = opaqueEnv.posted.length;
  const bars = opaqueEnv.byId.get("chart-wrap")!.querySelectorAll("rect");
  assert.ok(bars.length > 0);
  bars[0]!.dispatch("click");
  assert.equal(opaqueEnv.posted.length, postedBefore, "Opaque null origin must NOT broadcast tools/call drilldown to '*'");
  assert.match(opaqueEnv.byId.get("bridge-status")!.textContent, /opaque/i);
});

test("L10, L11 [fixture]: (#808) MCP App UI excludes numeric IDs from KPIs, draws multi-series SVG polylines with legend, stacks drilldown chips with Reset, checks readyState, and adds SVG keyboard a11y", () => {
  const html = buildMcpAppExplorerHtml({ hostOrigin: "https://host.example.test" });
  const env = runMcpUiInVm(html, { readyState: "interactive" });

  env.sendMessage({
    source: env.parentWin,
    origin: "https://host.example.test",
    data: {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          table: "analytics.sales",
          sourceTool: "chdf_query",
          sourceArgs: { from: "analytics.sales" },
          rows: [
            { day: "2026-01-01", region: "US", user_id: 101, revenue: 100 },
            { day: "2026-01-01", region: "EU", user_id: 102, revenue: 80 },
            { day: "2026-01-02", region: "US", user_id: 103, revenue: 140 },
            { day: "2026-01-02", region: "EU", user_id: 104, revenue: 95 },
          ],
        },
      },
    },
  });

  // 1. Numeric user_id excluded from additive KPI cards (only revenue card rendered)
  const kpiCards = env.byId.get("kpi-strip")!.children;
  assert.equal(kpiCards.length, 1);
  assert.match(kpiCards[0]!.textAll(), /revenue/i);
  assert.ok(!kpiCards[0]!.textAll().includes("user_id"));

  // 2. Multi-dim time-series draws 2 distinct polylines (US & EU) + legend, NOT a single zigzag polyline!
  const chartEl = env.byId.get("chart-wrap")!;
  const polylines = chartEl.querySelectorAll("polyline");
  assert.equal(polylines.length, 2, "Must draw one polyline per series dimension value");
  assert.equal(polylines[0]!.getAttribute("data-series"), "US");
  assert.equal(polylines[1]!.getAttribute("data-series"), "EU");
  const svg = chartEl.querySelectorAll("svg")[0]!;
  assert.equal(svg.getAttribute("role"), "img");
  assert.ok(svg.getAttribute("aria-label"));

  // 3. Interactive SVG circles have keyboard a11y (tabindex, role, aria-label, Enter activation)
  const points = chartEl.querySelectorAll("circle");
  assert.equal(points.length, 4);
  assert.equal(points[0]!.getAttribute("tabindex"), "0");
  assert.equal(points[0]!.getAttribute("role"), "button");
  assert.ok(points[0]!.getAttribute("aria-label"));

  // ArrowRight moves focus to next point
  points[0]!.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(points[1]!.focused, true);

  // 4. Stacked drilldown via keyboard Enter on first point (region=US) then second dimension (product=pro)
  points[0]!.dispatch("keydown", { key: "Enter" });
  const drill1 = env.posted[env.posted.length - 1]!.msg as any;
  assert.equal(drill1.method, "tools/call");
  assert.equal(drill1.params.name, "chdf_app_drilldown");
  assert.equal(drill1.params.arguments.dimension, "region");
  assert.equal(drill1.params.arguments.value, "US");
  assert.equal(drill1.params.arguments.filter, undefined);

  // Filter chip bar is now visible with Reset filters button!
  const filterBar = env.byId.get("filter-bar")!;
  assert.equal(filterBar.hidden, false);

  // Now simulate SEP-1865 JSON-RPC drilldown response showing product breakdown and Space-key drilldown on product=pro
  env.sendMessage({
    source: env.parentWin,
    origin: "https://host.example.test",
    data: {
      jsonrpc: "2.0",
      id: drill1.id,
      result: {
        structuredContent: {
          table: "analytics.sales",
          rows: [
            { product: "pro", revenue: 100 },
            { product: "starter", revenue: 80 },
          ],
        },
      },
    },
  });
  const productBars = env.byId.get("chart-wrap")!.querySelectorAll("rect");
  productBars[0]!.dispatch("keydown", { key: " " });
  const drill2 = env.posted[env.posted.length - 1]!.msg as any;
  assert.equal(drill2.params.arguments.dimension, "product");
  assert.equal(drill2.params.arguments.value, "pro");
  assert.deepEqual({ ...drill2.params.arguments.filter }, { region: "US" }, "Prior filter must stay stacked");

  // Click Reset filters button -> clears chips and re-queries via allow-listed chdf_app_drilldown with no active filters
  const resetBtn = filterBar.querySelectorAll("button").find((b) => b.id === "reset-filters");
  assert.ok(resetBtn, "Reset filters button must be rendered");
  resetBtn.dispatch("click");
  assert.equal(filterBar.hidden, true);
  const resetCall = env.posted[env.posted.length - 1]!.msg as any;
  assert.equal(resetCall.params.name, "chdf_app_drilldown");
  assert.equal(resetCall.params.arguments.dimension, undefined);
  assert.equal(resetCall.params.arguments.value, undefined);
  assert.equal(resetCall.params.arguments.filter, undefined);
});

// ---- Part 3: Mosaic & chdf explore ----

test("L8, L10 [fixture]: (#808) Mosaic SQL lexer handles BETWEEN, NOT BETWEEN, quoted AND literals, and honors SELECT column projection and aliases", async () => {
  const rows = [
    { id: 1, name: "A AND B", n: 10, extra: "secret" },
    { id: 2, name: "A AND B", n: 30, extra: "secret" },
    { id: 3, name: "Other", n: 15, extra: "secret" },
  ];
  const conn = createHybridPreaggConnector(rows);

  // BETWEEN + quoted literal containing 'AND' + SELECT column projection with alias
  const res = (await conn.query({
    type: "json",
    sql: "SELECT id AS row_id, name FROM items WHERE n BETWEEN 5 AND 25 AND name = 'A AND B'",
  })) as Record<string, unknown>[];
  assert.deepEqual(res, [{ row_id: 1, name: "A AND B" }]);

  // NOT BETWEEN
  const notBetween = (await conn.query({
    type: "json",
    sql: "SELECT id FROM items WHERE n NOT BETWEEN 5 AND 25",
  })) as Record<string, unknown>[];
  assert.deepEqual(notBetween, [{ id: 2 }]);
});

test("L8, L10 [fixture]: (#808) Explore /api/kpis and /api/facets aggregate over the full filtered dataset ignoring page limit and offset", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    day: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    region: i < 80 ? "US" : "EU",
    revenue: 10,
  }));
  const handler = createExploreHandler(
    {
      tables: [
        {
          name: "sales",
          rows,
          dimensions: ["region"],
          measures: [{ name: "revenue", column: "revenue", kind: "additive" }],
        },
      ],
    },
    { maxRows: 500 },
  );

  // Query page 1 with limit=50&offset=0 -> 50 rows returned, total=120
  const qRes = await handler(new Request("https://explore.test/api/query?from=sales&limit=50&offset=0"));
  const qJson = (await qRes.json()) as { rows: unknown[]; total: number };
  assert.equal(qJson.rows.length, 50);
  assert.equal(qJson.total, 120);

  // /api/kpis with limit=50&offset=0 MUST sum all 120 rows (1200), NOT just 50 rows (500)!
  const kRes = await handler(new Request("https://explore.test/api/kpis?from=sales&limit=50&offset=0"));
  const kJson = (await kRes.json()) as { kpis: { name: string; value: number }[] };
  assert.equal(kJson.kpis[0]!.value, 1200);

  // /api/facets with limit=50&offset=0 MUST count US=80 and EU=40, NOT US=50 and EU=0!
  const fRes = await handler(new Request("https://explore.test/api/facets?from=sales&limit=50&offset=0"));
  const fJson = (await fRes.json()) as { facets: { region: { value: string; count: number }[] } };
  assert.deepEqual(fJson.facets.region, [
    { value: "US", count: 80 },
    { value: "EU", count: 40 },
  ]);

  // With a filter (region=US) and limit=10 -> KPI sums all 80 matching rows (800)
  const kFilt = await handler(
    new Request('https://explore.test/api/kpis?from=sales&where=%5B%7B%22col%22%3A%22region%22%2C%22op%22%3A%22eq%22%2C%22value%22%3A%22US%22%7D%5D&limit=10&offset=0'),
  );
  const kFiltJson = (await kFilt.json()) as { kpis: { value: number }[] };
  assert.equal(kFiltJson.kpis[0]!.value, 800);
});

test("L8, L10 [fixture]: (#808) startExploreServer and chdf explore support --file paths with safe table names and verify HMAC and Ed25519 signed --bundle files", async () => {
  const dir = makeTempDir();
  const prevEnv = process.env["CHDF_TEST_EXP_KEY"];
  try {
    // 1. --file with filesystem path containing slashes/dots/hyphens
    const csvPath = join(dir, "2026-sales.data.csv");
    writeFileSync(csvPath, "region,rev\nUS,100\nEU,250\n");
    const fileHandle = await startExploreServer({ file: csvPath, port: 0 });
    try {
      const htmlRes = await fetch(`${fileHandle.url}/`);
      assert.equal(htmlRes.status, 200);
      const metaRes = await fetch(`${fileHandle.url}/api/meta`);
      assert.equal(metaRes.status, 200);
      const meta = (await metaRes.json()) as { ok: boolean; tables: { name: string }[] };
      assert.equal(meta.ok, true);
      assert.match(meta.tables[0]!.name, /^[A-Za-z_][A-Za-z0-9_]*$/);

      const qRes = await fetch(`${fileHandle.url}/api/query`);
      assert.equal(qRes.status, 200);
      const qJson = (await qRes.json()) as { ok: boolean; total: number };
      assert.equal(qJson.ok, true);
      assert.equal(qJson.total, 2);
    } finally {
      await fileHandle.close();
    }

    // 2. Signed HMAC --bundle in startExploreServer + CLI --key-env
    const frame = tableRef("analytics", "sales", { region: t.String, rev: t.Float64 }).select("region", "rev");
    const hmacOut = seal(
      { sales: frame },
      { target: "static", staticData: { sales: [{ region: "US", rev: 500 }] }, signKey: "exp-secret", signKeyId: "ek1" },
    );
    const hmacBundlePath = join(dir, "hmac-bundle.json");
    writeFileSync(hmacBundlePath, JSON.stringify(hmacOut.staticBundle));

    await assert.rejects(
      () => startExploreServer({ bundle: hmacBundlePath, verifyKey: "wrong", port: 0 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
    );
    const hmacHandle = await startExploreServer({ bundle: hmacBundlePath, verifyKey: "exp-secret", keyId: "ek1", port: 0 });
    try {
      const q = (await (await fetch(`${hmacHandle.url}/api/query?from=sales`)).json()) as { total: number };
      assert.equal(q.total, 1);
    } finally {
      await hmacHandle.close();
    }

    // CLI chdf explore --bundle --key-env
    process.env["CHDF_TEST_EXP_KEY"] = "exp-secret";
    const ac = new AbortController();
    const cliCode = await runCli(
      ["explore", "--port", "0", "--bundle", hmacBundlePath, "--key-env", "CHDF_TEST_EXP_KEY", "--key-id", "ek1"],
      {
        signal: ac.signal,
        stdout: (s) => { if (s.includes("listening at")) ac.abort(); },
        stderr: () => {},
      },
    );
    assert.equal(cliCode, 0);

    // 3. Signed Ed25519 --bundle verified eagerly at startup
    const pair = await makeEd25519Pair();
    const badPair = await makeEd25519Pair();
    const baseStatic = seal({ sales: frame }, { target: "static", staticData: { sales: [{ region: "EU", rev: 900 }] } });
    const edSig = await signManifestAsync(baseStatic.manifest, { alg: "ed25519", privateKey: pair.privateKey, keyId: "ed-exp" });
    const edBundlePath = join(dir, "ed-bundle.json");
    writeFileSync(edBundlePath, JSON.stringify({ ...baseStatic.staticBundle!, signature: edSig }));

    await assert.rejects(
      () => startExploreServer({ bundle: edBundlePath, publicKey: badPair.pubPem, keyId: "ed-exp", port: 0 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
    );
    const edHandle = await startExploreServer({ bundle: edBundlePath, publicKey: pair.pubPem, keyId: "ed-exp", port: 0 });
    try {
      const q = (await (await fetch(`${edHandle.url}/api/query?from=sales`)).json()) as { total: number };
      assert.equal(q.total, 1);
    } finally {
      await edHandle.close();
    }
  } finally {
    if (prevEnv === undefined) delete process.env["CHDF_TEST_EXP_KEY"];
    else process.env["CHDF_TEST_EXP_KEY"] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L8, L10, S21 [fixture]: (#808) Mosaic guards against ReDoS/invalid regex, enforces SQL 3VL NULL semantics on ne/notIn, fixes S21 pairwise ratio rollups, and guards explore UI races and prototype keys", async () => {
  const rows = [
    { region: "US", num: 10, den: 100 },
    { region: null, num: 50, den: null }, // den is NULL -> S21 must exclude BOTH num and den from ratio rollup!
    { region: "EU", num: null, den: 100 }, // num is NULL -> S21 must exclude BOTH num and den from ratio rollup!
    { region: "APAC", num: 30, den: 100 },
  ];
  const handler = createExploreHandler({
    tables: [
      {
        name: "sales",
        rows,
        dimensions: ["region"],
        measures: [{ name: "cvr", kind: "ratio", numerator: "num", denominator: "den", scale: 100 }],
      },
    ],
  });

  // 1. ReDoS & invalid regex return HTTP 400 (never hang or 500)
  for (const badPat of ["(a+)+$", "([a-z]+)*$", "(a|aa)+$", "[unclosed", "(a)\\1"]) {
    const where = encodeURIComponent(JSON.stringify([{ col: "region", op: "matches", value: badPat }]));
    const res = await handler(new Request(`https://explore.test/api/query?from=sales&where=${where}`));
    assert.equal(res.status, 400, `Pattern ${badPat} must be rejected with HTTP 400`);
  }

  // 2. SQL 3VL NULL semantics: ne & notIn MUST return false (UNKNOWN) for NULL rows!
  const neWhere = encodeURIComponent(JSON.stringify([{ col: "region", op: "ne", value: "US" }]));
  const neJson = (await (await handler(new Request(`https://explore.test/api/query?from=sales&where=${neWhere}`))).json()) as {
    rows: { region: string | null }[];
  };
  assert.deepEqual(
    neJson.rows.map((r) => r.region),
    ["EU", "APAC"],
    "ne must NOT match NULL rows (SQL 3VL)",
  );

  const notInWhere = encodeURIComponent(JSON.stringify([{ col: "region", op: "notIn", values: ["US"] }]));
  const notInJson = (await (await handler(new Request(`https://explore.test/api/query?from=sales&where=${notInWhere}`))).json()) as {
    rows: { region: string | null }[];
  };
  assert.deepEqual(
    notInJson.rows.map((r) => r.region),
    ["EU", "APAC"],
    "notIn must NOT match NULL rows (SQL 3VL)",
  );

  // 3. S21 pairwise ratio rollup: (10+30)/(100+100)*100 = 20, NOT (10+50+30)/(100+100+100)*100 = 30!
  const kpiJson = (await (await handler(new Request("https://explore.test/api/kpis?from=sales"))).json()) as {
    kpis: { name: string; value: number }[];
  };
  assert.equal(kpiJson.kpis[0]!.value, 20);

  // Verify S21 pairwise ratio rollup on embedded connectLocal() too!
  const ch = await connectLocal({ path: ":memory:" });
  try {
    await executeDdlStatements(ch, [
      "CREATE TABLE t_s21 (g String, num Nullable(Float64), den Nullable(Float64)) ENGINE = Memory",
      "INSERT INTO t_s21 VALUES ('a', 10, 100), ('a', 50, NULL), ('a', NULL, 100), ('a', 30, 100)",
    ]);
    const c = createHybridPreaggConnector(ch, {
      table: "t_s21",
      dimensions: ["g"],
      measures: { cvr: { kind: "ratio", numerator: "num", denominator: "den", scale: 100 } },
    });
    const out = (await c.query({ type: "json", measures: ["cvr"] })) as { cvr: number }[];
    assert.equal(out[0]!.cvr, 20, "ClickHouse pre-agg sumIf must apply S21 pairwise NULL exclusion");
  } finally {
    await ch.disconnect();
  }

  // 4. Explore browser UI script contains race guard (fetchSeq + AbortController) and prototype-key guard
  const html = await (await handler(new Request("https://explore.test/"))).text();
  assert.match(html, /Object\.create\(null\)/);
  assert.match(html, /new Set\(\["__proto__",\s*"constructor",\s*"prototype"\]\)/);
  assert.match(html, /activeController\.abort\(\)/);
  assert.match(html, /if\(seq !== fetchSeq\) return/);
});

test("L8, L10, L11 [fixture]: (#808) Mosaic buildPreaggSql preserves typed boundParams across raw/queryAsync/connectLocal, deduplicates concurrent hydrate(), round-trips typed URL cursors, and enforces full structural RequestPolicy", async () => {
  // 1. buildPreaggSql preserves boundParams on raw() and queryAsync() and types bigint/Date/null cleanly
  const dt = new Date("2026-06-15T12:00:00.000Z");
  const rawCaptured: { sql: string; params?: Record<string, unknown> }[] = [];
  const rawConn = {
    async raw(sql: string, opts?: { params?: Record<string, unknown> }) {
      rawCaptured.push({ sql, params: opts?.params });
      return [{ id: 1, rev: 100 }];
    },
  };
  const cRaw = createHybridPreaggConnector(rawConn as never, {
    table: "sales",
    dimensions: ["id"],
    measures: { rev: { kind: "additive" } },
    where: [
      { col: "id", op: "gt", value: 9_007_199_254_740_993n },
      { col: "ts", op: "gte", value: dt },
      { col: "note", op: "eq", value: null },
    ],
  });
  await cRaw.hydrate();
  assert.equal(rawCaptured.length, 1);
  assert.match(rawCaptured[0]!.sql, /\{_chdf_mp0:Int64\}/);
  assert.match(rawCaptured[0]!.sql, /\{_chdf_mp1:DateTime64\(3, 'UTC'\)\}/);
  assert.match(rawCaptured[0]!.sql, /_chdf_s\.`note` = NULL/);
  assert.equal(rawCaptured[0]!.params?.["_chdf_mp0"], "9007199254740993");
  assert.equal(rawCaptured[0]!.params?.["_chdf_mp1"], "2026-06-15 12:00:00.000");

  // Also verify parameterized Date + bigint WHERE executes end-to-end against embedded connectLocal()!
  const ch = await connectLocal({ path: ":memory:" });
  try {
    await executeDdlStatements(ch, [
      "CREATE TABLE t_params (id Int64, ts DateTime64(3, 'UTC'), rev Float64) ENGINE = Memory",
      "INSERT INTO t_params VALUES (10, '2026-06-14 00:00:00.000', 50), (20, '2026-06-16 00:00:00.000', 125)",
    ]);
    const cCh = createHybridPreaggConnector(ch, {
      table: "t_params",
      dimensions: ["id"],
      measures: { rev: { kind: "additive" } },
      where: [
        { col: "id", op: "gte", value: 15n },
        { col: "ts", op: "gte", value: dt },
      ],
    });
    const out = (await cCh.query({ type: "json", measures: ["rev"] })) as { rev: number }[];
    assert.equal(out[0]!.rev, 125);
  } finally {
    await ch.disconnect();
  }

  // 2. Concurrent hydrate() deduplication + clean retry after failure
  let calls = 0;
  let shouldFail = true;
  const slowSealed = {
    manifest: { sealVersion: "1.0", target: "static", queries: [] },
    call: () => ({}),
    async run() {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFail) throw new Error("transient");
      return fromRows([{ a: 1 }]) as unknown as Table;
    },
  };
  const cDedup = createHybridPreaggConnector(slowSealed as never, { queryId: "q" });
  await assert.rejects(() => Promise.all([cDedup.hydrate(), cDedup.hydrate()]), /transient/);
  assert.equal(calls, 1, "Concurrent failing hydrate() calls must share one in-flight load");
  shouldFail = false;
  const [m1, m2] = await Promise.all([cDedup.hydrate(), cDedup.hydrate()]);
  assert.equal(calls, 2, "Retry after failure must deduplicate concurrent calls to 1 load");
  assert.equal(m1.numRows, 1);
  assert.equal(m2.numRows, 1);

  // 3. requestToSearchParams / searchParamsToRequest round-trips BigInt, Date, DecimalValue, InstantValue, DateValue
  const typedReq = {
    from: "analytics.orders",
    orderBy: [{ by: "id", dir: "asc" as const }],
    cursor: {
      id: 9_007_199_254_740_993n,
      at: new Date("2026-07-01T00:00:00.000Z"),
      px: new DecimalValueImpl(123456n, 2),
      inst: new InstantValueImpl(1_700_000_000_123_456n, 6, "UTC"),
      day: new DateValueImpl(20635),
    },
    where: [{ col: "id", op: "gt" as const, value: 42n }],
    timeRange: { from: new Date("2026-07-01T00:00:00.000Z"), to: new Date("2026-07-02T00:00:00.000Z") },
  };
  const sp = requestToSearchParams(typedReq as unknown as Parameters<typeof requestToSearchParams>[0]);
  const back = searchParamsToRequest(sp);
  assert.ok(typeof back.cursor === "object" && back.cursor !== null);
  const backCursor = back.cursor;
  assert.equal(backCursor["id"], 9_007_199_254_740_993n);
  assert.ok(backCursor["at"] instanceof Date);
  assert.equal((backCursor["at"] as Date).toISOString(), "2026-07-01T00:00:00.000Z");
  assert.equal((backCursor["px"] as DecimalValueImpl).unscaled, 123456n);
  assert.equal((backCursor["px"] as DecimalValueImpl).scale, 2);
  assert.equal((backCursor["inst"] as InstantValueImpl).ticks, 1_700_000_000_123_456n);
  assert.equal((backCursor["day"] as DateValueImpl).days, 20635);

  // 4. Full structural RequestPolicy enforcement when model === undefined
  const policy = {
    allowTables: ["analytics.orders"],
    allowDimensions: ["region", "day", "org.tier"],
    allowGroupDimensions: ["region", "day"],
    allowFilterDimensions: ["region", "org.tier"],
    allowRelations: ["org"],
    maxHops: 1,
    maxWhereClauses: 2,
    maxLimit: 50,
    requireTimeRange: true,
    maxWindow: "7d" as const,
    requiredFilters: {
      "*": [{ col: "tenant_id", op: "eq" as const, value: "t-acme" }],
    },
  };

  // Valid request passes, defaults limit to maxLimit, and prepends requiredFilters!
  const okSp = requestToSearchParams({
    from: "analytics.orders",
    by: ["region"],
    where: [{ col: "org.tier", op: "eq", value: "pro" }],
    last: "3d",
  });
  const enforced = searchParamsToRequest(okSp, undefined, policy);
  assert.equal(enforced.limit, 50);
  assert.deepEqual(enforced.where, [
    { col: "tenant_id", op: "eq", value: "t-acme" },
    { col: "org.tier", op: "eq", value: "pro" },
  ]);

  // allowGroupDimensions rejects org.tier in `by`
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", by: ["org.tier"], last: "1d" }), undefined, policy),
    { code: "E-LAW" },
  );
  // allowFilterDimensions rejects `day` in `where`
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", where: [{ col: "day", op: "eq", value: "2026-01-01" }], last: "1d" }), undefined, policy),
    { code: "E-LAW" },
  );
  // allowRelations rejects unauthorized relation
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", where: [{ col: "secret.id", op: "eq", value: 1 }], last: "1d" }), undefined, policy),
    { code: "E-LAW" },
  );
  // maxHops rejects 2-hop relation
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", where: [{ col: "org.parent.name", op: "eq", value: "x" }], last: "1d" }), undefined, policy),
    { code: "E-BUDGET" },
  );
  // maxWhereClauses rejects 3 user clauses
  assert.throws(
    () =>
      searchParamsToRequest(
        requestToSearchParams({
          from: "analytics.orders",
          where: [
            { col: "region", op: "eq", value: "US" },
            { col: "region", op: "ne", value: "EU" },
            { col: "org.tier", op: "eq", value: "pro" },
          ],
          last: "1d",
        }),
        undefined,
        policy,
      ),
    { code: "E-BUDGET" },
  );
  // requireTimeRange rejects unbounded request
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", by: ["region"] }), undefined, policy),
    { code: "E-BUDGET" },
  );
  // maxWindow rejects 30d > 7d
  assert.throws(
    () => searchParamsToRequest(requestToSearchParams({ from: "analytics.orders", by: ["region"], last: "30d" }), undefined, policy),
    { code: "E-BUDGET" },
  );
});

// ---- Part 4: @chdf/chdf/react ----

test("L5, L10 [fixture]: (#808) semanticCollectionOptions sync paginates >= 4 pages using keyset cursor and falls back to offset without stopping after Page 2", async () => {
  const allRows = Array.from({ length: 35 }, (_, i) => ({ id: BigInt(i + 1), label: `row-${i + 1}` }));

  // 1. Keyset cursor pagination across 4 pages (10 + 10 + 10 + 5 = 35 rows)
  const seenCursors: unknown[] = [];
  const keysetOpts = semanticCollectionOptions<{ id: bigint; label: string }>(
    {
      execute: async (req) => {
        seenCursors.push(req.cursor ?? null);
        const afterId = typeof req.cursor === "object" && req.cursor !== null ? (req.cursor["id"] as bigint) : 0n;
        const slice = allRows.filter((r) => r.id > afterId).slice(0, req.limit ?? 10);
        return fromRows(slice, { columns: { id: t.Int64, label: t.String } }) as unknown as Table;
      },
    },
    {
      id: "orders_keyset",
      request: { from: "analytics.orders", orderBy: ["id"], limit: 10 },
      cursorKeys: ["id"],
      getKey: "id",
      maxPages: 10,
    },
  );
  const keysetWritten: unknown[] = [];
  await new Promise<void>((resolveReady) => {
    keysetOpts.sync({
      begin: () => {},
      truncate: () => {},
      write: (m) => { keysetWritten.push(m.value); },
      commit: () => {},
      markReady: () => resolveReady(),
    });
  });
  assert.equal(keysetWritten.length, 35, "Must load all 4 pages (35 rows), never stopping after Page 2");
  assert.deepEqual(seenCursors, [null, { id: 10n }, { id: 20n }, { id: 30n }]);

  // 2. Offset fallback when orderBy is absent (4 pages: 10 + 10 + 10 + 5 = 35 rows)
  const seenOffsets: number[] = [];
  const offsetOpts = semanticCollectionOptions<{ id: bigint; label: string }>(
    {
      execute: async (req) => {
        const off = req.offset ?? 0;
        seenOffsets.push(off);
        const slice = allRows.slice(off, off + (req.limit ?? 10));
        return fromRows(slice, { columns: { id: t.Int64, label: t.String } }) as unknown as Table;
      },
    },
    {
      id: "orders_offset",
      request: { from: "analytics.orders", limit: 10 },
      cursorKeys: ["id"],
      getKey: "id",
      maxPages: 10,
    },
  );
  const offsetWritten: unknown[] = [];
  await new Promise<void>((resolveReady) => {
    offsetOpts.sync({
      begin: () => {},
      truncate: () => {},
      write: (m) => { offsetWritten.push(m.value); },
      commit: () => {},
      markReady: () => resolveReady(),
    });
  });
  assert.equal(offsetWritten.length, 35);
  assert.deepEqual(seenOffsets, [0, 10, 20, 30]);
});

test("L10 [fixture]: (#808) buildSyncFn buffers pages atomically, rolls back on write failure, and surfaces errors via onError", async () => {
  // 1. Fetch error on Page 2 MUST NOT call begin(), truncate(), or commit(), and MUST invoke onError!
  let pageCall = 0;
  const configErrors: unknown[] = [];
  const opts = sealedCollectionOptions<{ id: bigint }>(
    {
      async run() {
        pageCall++;
        if (pageCall === 1) return fromRows([{ id: 1n }], { columns: { id: t.Int64 } }) as unknown as Table;
        throw new Error("page-2-network-failure");
      },
    },
    "orders",
    {
      cursorKeys: ["id"],
      mapCursorParams: (c) => (c ? { after: c } : undefined),
      onError: (e) => configErrors.push(e),
    },
  );

  const events: string[] = [];
  const syncErrors: unknown[] = [];
  await new Promise<void>((resolveReady) => {
    opts.sync({
      begin: () => events.push("begin"),
      truncate: () => events.push("truncate"),
      write: () => events.push("write"),
      commit: () => events.push("commit"),
      rollback: () => events.push("rollback"),
      onError: (e) => syncErrors.push(e),
      markReady: () => { events.push("ready"); resolveReady(); },
    });
  });
  assert.deepEqual(events, ["ready"], "Fetch error must not open/truncate/commit transaction");
  assert.equal(syncErrors.length, 1);
  assert.equal(configErrors.length, 1);
  assert.match(String(syncErrors[0]), /page-2-network-failure/);

  // 2. Error inside write() AFTER begin() MUST call rollback() (not commit()) and surface error
  const okOpts = sealedCollectionOptions<{ id: bigint }>(
    {
      async run() {
        return fromRows([{ id: 1n }], { columns: { id: t.Int64 } }) as unknown as Table;
      },
    },
    "orders",
  );
  const events2: string[] = [];
  const writeErrors: unknown[] = [];
  await new Promise<void>((resolveReady) => {
    okOpts.sync({
      begin: () => events2.push("begin"),
      truncate: () => events2.push("truncate"),
      write: () => { throw new Error("write-boom"); },
      commit: () => events2.push("commit"),
      rollback: () => events2.push("rollback"),
      onError: (e) => writeErrors.push(e),
      markReady: () => { events2.push("ready"); resolveReady(); },
    });
  });
  assert.deepEqual(events2, ["begin", "truncate", "rollback", "ready"]);
  assert.match(String(writeErrors[0]), /write-boom/);
});

test("L10 [fixture]: (#808) createSealedResource aborts in-flight fetches on reset(), avoids unhandledRejection on failed preload(), and mergeExecOptions composes AbortSignals", async () => {
  // 1. Track unhandledRejection events during fire-and-forget failing preload()
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const failingRes = createSealedResource(
      { run: () => Promise.reject(new Error("preload-fail")) },
      "failing_q",
    );
    // Fire-and-forget preload() MUST NOT emit unhandledRejection
    void failingRes.preload();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, "Failed fire-and-forget preload() must not trigger unhandledRejection");
    assert.equal(failingRes.status(), "rejected");
    assert.throws(() => failingRes.read(), /preload-fail/);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }

  // 2. reset() aborts the active fetch signal AND composes caller execOptions.signal
  const capturedSignals: AbortSignal[] = [];
  const callerAc = new AbortController();
  const res = createSealedResource(
    {
      run: (_id, _params, opts) => {
        if (opts?.signal) capturedSignals.push(opts.signal);
        return new Promise<Table>(() => {});
      },
    },
    "slow_q",
    undefined,
    { execOptions: { signal: callerAc.signal } },
  );
  void res.preload();
  await Promise.resolve();
  assert.equal(capturedSignals.length, 1);
  assert.equal(capturedSignals[0]!.aborted, false);
  res.reset();
  assert.equal(capturedSignals[0]!.aborted, true, "reset() must abort the in-flight signal");

  // 3. mergeExecOptions composes BOTH caller execOptions.signal and TanStack ctx.signal
  const callerSigAc = new AbortController();
  const querySigAc = new AbortController();
  let seenSig: AbortSignal | undefined;
  const qOpts = sealedQueryOptions(
    {
      async run(_id, _params, opts) {
        seenSig = opts?.signal;
        return fromRows([{ x: 1 }]) as unknown as Table;
      },
    },
    "q",
    undefined,
    { execOptions: { signal: callerSigAc.signal } },
  );
  await qOpts.queryFn({ signal: querySigAc.signal });
  assert.ok(seenSig);
  assert.equal(seenSig.aborted, false);
  callerSigAc.abort(new Error("caller-cancelled"));
  assert.equal(seenSig.aborted, true, "Aborting caller execOptions.signal must abort composed signal");

  const callerSigAc2 = new AbortController();
  const querySigAc2 = new AbortController();
  let seenSig2: AbortSignal | undefined;
  const qOpts2 = sealedQueryOptions(
    {
      async run(_id, _params, opts) {
        seenSig2 = opts?.signal;
        return fromRows([{ x: 1 }]) as unknown as Table;
      },
    },
    "q",
    undefined,
    { execOptions: { signal: callerSigAc2.signal } },
  );
  await qOpts2.queryFn({ signal: querySigAc2.signal });
  querySigAc2.abort(new Error("tanstack-cancelled"));
  assert.equal(seenSig2!.aborted, true, "Aborting queryFn ctx.signal must abort composed signal");
});

test("L10 [property]: (#808) TanStack DB composite keys avoid null/empty/NUL/type collisions and semanticCollectionOptions canonicalizes queryKey", () => {
  const runner = {
    async run() { return fromRows([]) as unknown as Table; },
  };
  const col = sealedCollectionOptions<Record<string, unknown>>(runner, "items", {
    getKey: ["a", "b"],
  });

  const rows: Record<string, unknown>[] = [
    { a: null, b: "x" },
    { a: "", b: "x" },
    { a: undefined, b: "x" },
    { a: "a\0b", b: "c" },
    { a: "a", b: "b\0c" },
    { a: 1, b: "x" },
    { a: "1", b: "x" },
    { a: 1n, b: "x" },
    { a: { $t: "i", v: "1" }, b: "x" },
  ];
  const keys = rows.map((r) => col.getKey(r));
  assert.equal(new Set(keys).size, rows.length, `All composite keys must be distinct; got ${JSON.stringify(keys)}`);

  // semanticCollectionOptions canonicalizes queryKey regardless of key order or undefined properties, and tags Date/BigInt/Decimal
  const src = { execute: async () => fromRows([]) as unknown as Table };
  const dt = new Date("2026-08-01T00:00:00.000Z");
  const dec = new DecimalValueImpl(500n, 2);
  const s1 = semanticCollectionOptions(src, {
    request: {
      from: "analytics.sales",
      limit: 10,
      by: ["region"],
      cursor: { id: 99n, at: dt, amt: dec },
      offset: undefined,
    },
  });
  const s2 = semanticCollectionOptions(src, {
    request: {
      cursor: { amt: dec, at: dt, id: 99n },
      by: ["region"],
      limit: 10,
      from: "analytics.sales",
    },
  });
  assert.deepEqual(s1.queryKey, s2.queryKey);
  assert.equal(JSON.stringify(s1.queryKey), JSON.stringify(s2.queryKey));
  // Date must not collide with ISO string
  const sStr = semanticCollectionOptions(src, {
    request: {
      from: "analytics.sales",
      limit: 10,
      by: ["region"],
      cursor: { id: 99n, at: "2026-08-01T00:00:00.000Z", amt: dec },
    },
  });
  assert.notEqual(JSON.stringify(s1.queryKey), JSON.stringify(sStr.queryKey));
});
