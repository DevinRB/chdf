import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  defineAudienceView,
  defineChdfExploreElement,
  renderAudienceHtml,
  type AudienceViewSpec,
} from "../src/audience.ts";
import { runCli } from "../src/cli.ts";
import { ChdfError } from "../src/errors.ts";
import { fromRows } from "../src/io.ts";
import { count, t, tableRef } from "../src/index.ts";
import { seal } from "../src/seal.ts";
import "../src/arrow.ts";

function sha256B64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

function makeTestCliIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
    },
    out,
    err,
  };
}

function extractProvJson(html: string): {
  rawScript: string;
  parsed: Record<string, any>;
} {
  const m = /<script type="application\/json" id="chdf-provenance">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, "HTML must include <script type=\"application/json\" id=\"chdf-provenance\">");
  return { rawScript: m[1]!, parsed: JSON.parse(m[1]!) as Record<string, any> };
}

// Minimal mock DOM verifying zero innerHTML / outerHTML / insertAdjacentHTML usage.
interface MockEl {
  tagName: string;
  ns?: string;
  attrs: Record<string, string>;
  children: MockEl[];
  textContent: string | null;
  className: string;
  firstChild: MockEl | null;
  ownerDocument: MockDocument;
  listeners: Record<string, (() => void)[]>;
  innerHtmlWrites: number;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  appendChild(child: MockEl): MockEl;
  removeChild(child: MockEl): MockEl;
  replaceChildren(...nodes: MockEl[]): void;
  addEventListener(ev: string, fn: () => void): void;
  click(ev?: string): void;
}

class MockDocument {
  created: MockEl[] = [];
  innerHtmlWrites = 0;
  private make(tag: string, ns?: string): MockEl {
    const doc = this;
    const el: MockEl = {
      tagName: tag,
      ...(ns ? { ns } : {}),
      attrs: {},
      children: [],
      textContent: null,
      className: "",
      get firstChild() { return el.children[0] ?? null; },
      ownerDocument: doc,
      listeners: {},
      innerHtmlWrites: 0,
      setAttribute(name: string, value: string) { el.attrs[name] = value; },
      getAttribute(name: string) { return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null; },
      hasAttribute(name: string) { return Object.hasOwn(el.attrs, name); },
      appendChild(child: MockEl) { el.children.push(child); return child; },
      removeChild(child: MockEl) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        return child;
      },
      replaceChildren(...nodes: MockEl[]) { el.children = [...nodes]; },
      addEventListener(ev: string, fn: () => void) { (el.listeners[ev] ??= []).push(fn); },
      click(ev = "click") { for (const fn of el.listeners[ev] ?? []) fn(); },
    };
    Object.defineProperty(el, "innerHTML", {
      set() {
        el.innerHtmlWrites++;
        doc.innerHtmlWrites++;
        throw new Error("innerHTML must never be used by <chdf-explore>");
      },
      get() { return ""; },
    });
    Object.defineProperty(el, "outerHTML", {
      set() {
        doc.innerHtmlWrites++;
        throw new Error("outerHTML must never be used by <chdf-explore>");
      },
      get() { return ""; },
    });
    Object.defineProperty(el, "insertAdjacentHTML", {
      value() {
        doc.innerHtmlWrites++;
        throw new Error("insertAdjacentHTML must never be used by <chdf-explore>");
      },
    });
    doc.created.push(el);
    return el;
  }
  createElement(tag: string): MockEl { return this.make(tag); }
  createElementNS(ns: string, tag: string): MockEl { return this.make(tag, ns); }
  createTextNode(text: string): MockEl {
    const node = this.make("#text");
    node.textContent = text;
    return node;
  }
}

function flattenText(el: MockEl): string {
  const parts: string[] = [];
  if (el.textContent) parts.push(el.textContent);
  for (const ch of el.children) parts.push(flattenText(ch));
  return parts.join(" ");
}

function findElements(el: MockEl, tag: string): MockEl[] {
  const out: MockEl[] = [];
  if (el.tagName === tag) out.push(el);
  for (const ch of el.children) out.push(...findElements(ch, tag));
  return out;
}

test("L10 [fixture]: defineAudienceView validates and deeply freezes valid specs and rejects invalid bindings", () => {
  const spec: AudienceViewSpec = {
    id: "q4-exec",
    title: "Q4 Executive Summary",
    subtitle: "Revenue & Margins",
    author: "Analytics Team",
    audience: "Board",
    updatedAt: "2027-01-01T00:00:00Z",
    queries: ["sales", "margins"],
    summary: "Total revenue hit {{metric:top_rev | format=currency:USD}}.",
    sections: [
      {
        id: "overview",
        heading: "Overview",
        body: "Margin ratio: {{metric:margins.margin | row=0 | format=percent | kind=ratio}}\n\n{{table:top_sales}}\n\n{{chart:rev_chart}}",
      },
    ],
    metrics: {
      top_rev: { query: "sales", column: "revenue", row: 0, label: "Revenue" },
    },
    tables: {
      top_sales: { query: "sales", columns: ["region", "revenue"], limit: 10, title: "Sales by Region" },
    },
    charts: {
      rev_chart: { query: "sales", x: "region", y: "revenue", kind: "bar", title: "Regional Revenue" },
    },
    measures: {
      "margins.margin": { kind: "ratio", numerator: "profit", denominator: "revenue" },
    },
  };

  const view = defineAudienceView(spec);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.sections), true);
  assert.equal(Object.isFrozen(view.metrics), true);
  assert.deepEqual([...view.referencedQueries].sort(), ["margins", "sales"]);

  assert.throws(() => defineAudienceView({ title: "", sections: [{ body: "x" }] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => defineAudienceView({ title: "T", sections: [] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => defineAudienceView({ title: "T", sections: [{ body: "{{script:evil}}" }] }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => defineAudienceView({ title: "T", sections: [{ body: "{{}}" }] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => defineAudienceView({ title: "T", sections: [{ body: "bad {{metric:a.b" }] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => defineAudienceView({ title: "T", sections: [{ body: "{{metric:unresolved}}" }] }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(
    () => defineAudienceView({ title: "T", queries: ["sales"], sections: [{ body: "{{metric:secret.col}}" }] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  assert.throws(
    () => defineAudienceView({ title: "T", sections: [{ body: "{{metric:q.x | format=bogus}}" }] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );
  assert.throws(
    () => defineAudienceView({ title: "T", sections: [{ body: "{{chart:q | kind=pie}}" }] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );
  assert.throws(
    () => defineAudienceView({ title: "T", sections: [{ body: "{{metric:q.x | row=-1}}" }] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );
  assert.throws(
    () => defineAudienceView(JSON.parse('{"title":"T","sections":[{"body":"x"}],"__proto__":{"polluted":true}}') as AudienceViewSpec),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L10 [fixture]: renderAudienceHtml interpolates metrics, tables, charts, formats, and respects Measure.kind in inline SVG", () => {
  const view = defineAudienceView({
    title: "Unit Economics",
    subtitle: "Measure.kind-safe charts",
    author: "Data Eng",
    audience: "Exec",
    updatedAt: "2027-01-01T12:00:00Z",
    summary: "Rev {{metric:sales.rev | format=currency:USD}}, Margin {{metric:sales.margin | format=percent | kind=ratio}}, Share {{metric:sales.share | format=bps}}, Count {{metric:sales.cnt | format=compact}}.",
    sections: [
      {
        heading: "Breakdown",
        body: [
          "Second row: {{metric:sales.rev | row=1 | format=decimal:2 | label=EU}} and sparkline {{chart:sales | y=rev | kind=sparkline | width=120 | height=30}}.",
          "",
          "{{table:sales | limit=2 | cols=region,rev,balance | title=Top Regions}}",
          "",
          "{{chart:sales | x=region | y=balance | title=Cash Balance}}",
          "",
          "{{chart:sales | x=region | y=margin | title=Margin Trend}}",
          "",
          "{{chart:sales | x=region | y=delta | kind=bar | title=Signed Delta}}",
          "",
          "{{chart:empty_q | x=k | y=v | title=Empty Series}}",
          "",
          "{{chart:single_q | x=k | y=v | kind=line | title=Single Point}}",
        ].join("\n"),
      },
    ],
    measures: {
      "sales.margin": "ratio",
      "sales.balance": "snapshot",
      "sales.delta": "additive",
    },
  });

  const outputs = {
    sales: {
      rows: [
        { region: "US", rev: 12345.6, margin: 0.425, share: 0.015, cnt: 2_500_000, balance: 500, delta: 120 },
        { region: "EU", rev: 6789.1, margin: 0.38, share: 0.008, cnt: 900, balance: 620, delta: -45 },
        { region: "APAC", rev: 4100.0, margin: 0.31, share: 0.005, cnt: 400, balance: 580, delta: 10 },
      ],
      sql: "SELECT region, rev, margin, balance FROM sales LIMIT 3",
      asOf: "2027-01-01T11:55:00Z",
      provenance: {
        queryId: "q-sales-001",
        planHash: "a".repeat(64),
        compilerVersion: "0.5.0-beta.0",
        causal: { ok: true, violations: [], opaque: [], allowLookahead: [] },
        ledger: { laws: ["L8", "L10"], entries: [{ id: "e1" }] },
        advisories: [{ code: "A-SAMPLE-NO-KEY", message: "Small sample" }],
      },
    },
    empty_q: [{ k: "none", v: Number.NaN }],
    single_q: [{ k: "only", v: 7 }],
  };

  const html = renderAudienceHtml(view, outputs, { generatedAt: "2027-01-01T12:00:00Z" });
  const html2 = renderAudienceHtml(view, outputs, { generatedAt: "2027-01-01T12:00:00Z" });
  assert.equal(html, html2, "renderAudienceHtml must be deterministic and pure (L10)");

  assert.match(html, /\$12,345\.60/);
  assert.match(html, /42\.5%/);
  assert.match(html, /150\.0 bps/);
  assert.match(html, /2\.50M/);
  assert.match(html, /EU: 6,789\.10/);
  assert.match(html, /showing 2 of 3/);
  assert.match(html, /Top Regions/);

  // Measure.kind safety: snapshot & ratio default to line charts with non-summable badges & data attrs
  assert.match(html, /data-measure-kind="snapshot"/);
  assert.match(html, /snapshot · level/);
  assert.match(html, /data-measure-kind="ratio"/);
  assert.match(html, /ratio · non-summable/);
  assert.match(html, /Snapshot level \(never summed across time\)/);
  assert.match(html, /Ratio measure \(never summed across bins\)/);
  assert.match(html, /No numeric data/);
  assert.ok(!html.includes("NaN"), "SVG coordinates must never contain NaN");
  assert.ok(!html.includes("Infinity"), "SVG coordinates must never contain Infinity");

  // Provenance graph & drawer
  const { parsed } = extractProvJson(html);
  assert.equal(parsed["queries"]["sales"]["queryId"], "q-sales-001");
  assert.equal(parsed["queries"]["sales"]["planHash"], "a".repeat(64));
  assert.equal(parsed["queries"]["sales"]["compilerVersion"], "0.5.0-beta.0");
  assert.equal(parsed["queries"]["sales"]["causal"]["ok"], true);
  assert.match(html, /verified causal/);
  assert.match(html, /2 law\(s\), 1 entry\(ies\)/);
  assert.match(html, /A-SAMPLE-NO-KEY/);
  assert.match(html, /<details class="prov-item"/);
  assert.match(html, /id="chdf-prov-drawer"/);
});

test("L8, L10 [fixture]: renderAudienceHtml consumes verified StaticSealBundle (JSON & Arrow) and rejects tampered bundleHash", () => {
  const frame = tableRef("analytics", "orders", { region: t.String, rev: t.Float64 })
    .groupBy("region")
    .agg((r) => ({ n: count(), total: r.rev.sum() }));

  const sealed = seal(
    { orders_by_region: frame },
    {
      target: "static",
      staticData: {
        orders_by_region: [
          { region: "US", n: 10, total: 500 },
          { region: "EU", n: 6, total: 320 },
        ],
      },
    },
  );
  assert.ok(sealed.staticBundle);

  const view = defineAudienceView({
    title: "Sealed Bundle Report",
    sections: [
      { heading: "Orders", body: "US total {{metric:orders_by_region.total | format=currency:USD}}\n\n{{table:orders_by_region}}" },
    ],
  });

  const html = renderAudienceHtml(view, sealed.staticBundle!);
  assert.match(html, /\$500\.00/);
  assert.match(html, /bundle verified:/);
  const { parsed } = extractProvJson(html);
  assert.equal(parsed["bundleVerified"], true);
  assert.equal(parsed["bundleHash"], sealed.staticBundle!.bundleHash);
  const qProv = parsed["queries"]["orders_by_region"];
  assert.ok(typeof qProv["hash"] === "string" && qProv["hash"].length === 64);
  assert.ok(typeof qProv["planHash"] === "string" && qProv["planHash"].length > 0);
  assert.ok(typeof qProv["compilerVersion"] === "string" && qProv["compilerVersion"].length > 0);

  // Tamper payload -> must fail E-MANIFEST
  const tampered = JSON.parse(JSON.stringify(sealed.staticBundle)) as Record<string, any>;
  const firstHash = Object.keys(tampered["datasets"])[0]!;
  tampered["datasets"][firstHash]["rows"][0]["total"] = 999_999;
  assert.throws(
    () => renderAudienceHtml(view, tampered as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-MANIFEST",
  );

  // Arrow-encoded StaticSealBundle decoded lazily via registered @chdf/chdf/arrow codec
  const sealedArrow = seal(
    { orders_by_region: frame },
    {
      target: "static",
      staticFormat: "arrow",
      staticData: {
        orders_by_region: [{ region: "APAC", n: 4, total: 210 }],
      },
    },
  );
  const arrowHtml = renderAudienceHtml(view, sealedArrow.staticBundle!);
  assert.match(arrowHtml, /\$210\.00/);
  assert.match(arrowHtml, /APAC/);

  // Table instance input works directly
  const tbl = fromRows([{ region: "CA", n: 3, total: 95 }]);
  const tblHtml = renderAudienceHtml(view, { orders_by_region: tbl });
  assert.match(tblHtml, /\$95\.00/);
});

test("L8 [property]: renderAudienceHtml escapes hostile XSS payloads across prose, table, SVG, and JSON provenance with strict CSP and zero CDN URLs", () => {
  const xss = `</script><script>alert(1)</script><img src=x onerror=alert(2)>javascript:alert(3)&"'\u2028\u2029`;
  const view = defineAudienceView({
    title: `Title ${xss}`,
    subtitle: `Sub ${xss}`,
    author: `Auth ${xss}`,
    audience: `Aud ${xss}`,
    summary: `Summary ${xss} with \`${xss}\` and **${xss}** and *${xss}*`,
    sections: [
      {
        heading: `Head ${xss}`,
        body: [
          `Prose ${xss} metric {{metric:evil.val | label=Lbl ${xss}}}`,
          `- List item ${xss}`,
          `> Quote ${xss}`,
          `{{table:evil | title=Tbl ${xss}}}`,
          `{{chart:evil | x=name | y=val | title=Cht ${xss}}}`,
        ].join("\n\n"),
      },
    ],
  });

  const html = renderAudienceHtml(view, {
    evil: {
      rows: [{ name: xss, val: 42, note: xss }],
      sql: `SELECT '${xss}'`,
      provenance: {
        queryId: `q-${xss}`,
        compilerVersion: xss,
        advisories: [{ code: "A-X", message: xss }],
      },
    },
  });

  // Zero unescaped injected HTML tags or handlers
  assert.ok(!html.includes("<script>alert(1)</script>"), "Unescaped <script> tag found");
  assert.ok(!html.includes("<img src=x onerror=alert(2)>"), "Unescaped <img> onerror found");
  assert.ok(!html.includes("onerror=alert(2)>"), "Unescaped event handler attribute found");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(2)&gt;"));

  // JSON-in-script escaping strictly neutralizes </script>, <, >, &, U+2028, U+2029
  const { rawScript, parsed } = extractProvJson(html);
  assert.ok(!rawScript.includes("</script>"), "JSON block must escape </script>");
  assert.ok(!rawScript.includes("<"), "JSON block must escape <");
  assert.ok(!rawScript.includes(">"), "JSON block must escape >");
  assert.ok(!rawScript.includes("&"), "JSON block must escape &");
  assert.ok(!rawScript.includes("\u2028"), "JSON block must escape U+2028");
  assert.ok(!rawScript.includes("\u2029"), "JSON block must escape U+2029");
  assert.equal(parsed["queries"]["evil"]["sql"], `SELECT '${xss}'`);

  // Verify zero external CDN URLs anywhere in static shell (excluding escaped user payload)
  const shellWithoutUser = html
    .replace(/<script type="application\/json" id="chdf-provenance">[\s\S]*?<\/script>/, "")
    .replaceAll(xss.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"), "");
  assert.ok(!/src\s*=\s*["']https?:/i.test(shellWithoutUser), "Must not reference external src URLs");
  assert.ok(!/href\s*=\s*["']https?:/i.test(shellWithoutUser), "Must not reference external href URLs");
  assert.ok(!/<link\b/i.test(shellWithoutUser), "Must not emit <link> tags");
  assert.ok(!/fonts\.googleapis|cdn\.jsdelivr|unpkg\.com/i.test(shellWithoutUser), "Must not reference CDNs");

  // Verify strict CSP hashes match emitted <style> and <script> verbatim (no unsafe-inline, no frame-ancestors in meta)
  const cspMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(cspMatch, "CSP meta tag is required");
  const csp = cspMatch[1]!;
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(!csp.includes("unsafe-inline"), "CSP must not permit unsafe-inline");
  assert.ok(!csp.includes("unsafe-eval"), "CSP must not permit unsafe-eval");
  assert.ok(!csp.includes("frame-ancestors"), "meta CSP must omit frame-ancestors");

  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(styleMatch);
  assert.ok(csp.includes(`style-src 'sha256-${sha256B64(styleMatch[1]!)}'`), "style-src SHA-256 must match <style>");

  const execScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(execScripts.length, 1);
  assert.ok(csp.includes(`script-src 'sha256-${sha256B64(execScripts[0]![1]!)}'`), "script-src SHA-256 must match inline <script>");
});

test("L10 [fixture]: renderAudienceHtml enforces strict mode errors and supports non-strict placeholders", () => {
  const view = defineAudienceView({
    title: "Strict Check",
    sections: [{ body: "Val {{metric:missing_q.col}} and row {{metric:ok.val | row=5}} and tbl {{table:missing_t}} and cht {{chart:missing_c}}" }],
  });
  const okData = { ok: [{ val: 1 }] };

  assert.throws(() => renderAudienceHtml(view, okData), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(
    () => renderAudienceHtml(defineAudienceView({ title: "S", sections: [{ body: "{{metric:ok.nope}}" }] }), okData),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  assert.throws(
    () => renderAudienceHtml(defineAudienceView({ title: "S", sections: [{ body: "{{metric:ok.val | row=9}}" }] }), okData),
    (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
  );

  const lenient = renderAudienceHtml(view, okData, { strict: false });
  assert.match(lenient, /missing:missing_q\.col/);
  assert.match(lenient, /row-out-of-range:ok\[5\]\.val/);
  assert.match(lenient, /missing-table:missing_t/);
  assert.match(lenient, /missing-chart:missing_c/);
});

test("L8, L10 [fixture]: defineChdfExploreElement is SSR-safe and renders Shadow DOM with zero innerHTML and safe URL validation", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevCE = g["customElements"];
  const prevEl = g["HTMLElement"];
  const prevDoc = g["document"];
  const prevLoc = g["location"];
  try {
    // 1. SSR / Node without customElements
    delete g["customElements"];
    delete g["HTMLElement"];
    const ssrRes = defineChdfExploreElement();
    assert.deepEqual(ssrRes, { tagName: "chdf-explore", defined: false, reason: "customElements-unavailable" });

    assert.throws(() => defineChdfExploreElement("invalidtag"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => defineChdfExploreElement("Bad-Tag"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => defineChdfExploreElement("font-face"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

    // 2. Mock DOM Shadow-DOM lifecycle & zero-innerHTML verification
    const registry = new Map<string, new () => Record<string, unknown>>();
    const doc = new MockDocument();
    class FakeHTMLElement {
      ownerDocument = doc;
      attrs: Record<string, string> = {};
      shadow: MockEl | undefined;
      embeddedJson: string | null = null;
      attachShadow() {
        this.shadow = doc.createElement("#shadow-root");
        return this.shadow;
      }
      getAttribute(n: string) { return Object.hasOwn(this.attrs, n) ? this.attrs[n]! : null; }
      hasAttribute(n: string) { return Object.hasOwn(this.attrs, n); }
      setAttribute(n: string, v: string) {
        const prev = this.getAttribute(n);
        this.attrs[n] = v;
        const self = this as unknown as { attributeChangedCallback?: (k: string, o: string | null, nv: string | null) => void };
        if (typeof self.attributeChangedCallback === "function") {
          self.attributeChangedCallback(n, prev, v);
        }
      }
      querySelector(sel: string) {
        if (sel === 'script[type="application/json"]' && this.embeddedJson !== null) {
          return { textContent: this.embeddedJson };
        }
        return null;
      }
    }
    g["HTMLElement"] = FakeHTMLElement;
    g["document"] = doc;
    g["location"] = { href: "https://reports.example.test/view", origin: "https://reports.example.test" };
    g["customElements"] = {
      get: (n: string) => registry.get(n),
      define: (n: string, ctor: new () => Record<string, unknown>) => { registry.set(n, ctor); },
    };

    const def1 = defineChdfExploreElement("chdf-explore-test");
    assert.deepEqual(def1, { tagName: "chdf-explore-test", defined: true, alreadyDefined: false });
    const def2 = defineChdfExploreElement("chdf-explore-test");
    assert.deepEqual(def2, { tagName: "chdf-explore-test", defined: true, alreadyDefined: true });

    const Ctor = registry.get("chdf-explore-test")!;
    const el = new Ctor() as unknown as FakeHTMLElement & {
      connectedCallback(): void;
      data: unknown;
      bundle: unknown;
      fetcher: unknown;
    };
    el.setAttribute("title", `<img src=x onerror=alert(1)>`);
    el.embeddedJson = JSON.stringify({
      q1: {
        rows: [
          { name: "<script>alert(1)</script>", amount: 250 },
          { name: "Beta", amount: 100 },
        ],
        sql: "SELECT name, amount FROM </script><svg onload=alert(1)>",
        provenance: { queryId: "q-dom-1", planHash: "b".repeat(64), compilerVersion: "0.5.0-beta.0" },
      },
    });
    el.connectedCallback();

    assert.equal(doc.innerHtmlWrites, 0, "Must never assign innerHTML/outerHTML");
    assert.ok(el.shadow, "Shadow root must be attached");
    const txt = flattenText(el.shadow!);
    assert.ok(txt.includes("<img src=x onerror=alert(1)>"), "Hostile title must render safely via textContent");
    assert.ok(txt.includes("<script>alert(1)</script>"), "Hostile cell must render safely via textContent");
    assert.ok(txt.includes("q-dom-1"));
    assert.ok(txt.includes("b".repeat(64)));
    assert.ok(findElements(el.shadow!, "svg").length >= 1, "Must render inline SVG sparkline via createElementNS");

    // Interactive header click sorting
    const ths = findElements(el.shadow!, "th");
    assert.equal(ths.length, 2);
    ths[1]!.click(); // sort ascending by amount -> 100 before 250
    const tdsAsc = findElements(el.shadow!, "td").map((n) => n.textContent);
    assert.equal(tdsAsc[0], "Beta");
    const ths2 = findElements(el.shadow!, "th");
    ths2[1]!.click(); // sort descending -> 250 before 100
    const tdsDesc = findElements(el.shadow!, "td").map((n) => n.textContent);
    assert.equal(tdsDesc[0], "<script>alert(1)</script>");

    // Forbidden data-src scheme blocked
    el.setAttribute("data-src", "javascript:alert(1)");
    await new Promise((r) => setTimeout(r, 10));
    assert.match(flattenText(el.shadow!), /Forbidden data-src URL scheme/);

    // Cross-origin data-src blocked without opt-in
    el.setAttribute("data-src", "https://evil.example.org/data.json");
    await new Promise((r) => setTimeout(r, 10));
    assert.match(flattenText(el.shadow!), /Cross-origin data-src/);

    // Same-origin data-src via explicit fetcher succeeds
    const fetchedUrls: string[] = [];
    el.fetcher = async (url: string) => {
      fetchedUrls.push(url);
      return new Response(JSON.stringify([{ sym: "SPY", px: 500 }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    el.setAttribute("data-src", "/data/spy.json");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fetchedUrls, ["https://reports.example.test/data/spy.json"]);
    assert.match(flattenText(el.shadow!), /SPY/);
    assert.equal(doc.innerHtmlWrites, 0);
  } finally {
    if (prevCE === undefined) delete g["customElements"]; else g["customElements"] = prevCE;
    if (prevEl === undefined) delete g["HTMLElement"]; else g["HTMLElement"] = prevEl;
    if (prevDoc === undefined) delete g["document"]; else g["document"] = prevDoc;
    if (prevLoc === undefined) delete g["location"]; else g["location"] = prevLoc;
  }
});

test("L8, L10 [fixture]: chdf audience build CLI renders JSON and TS view specs end-to-end", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-audience-cli-"));
  try {
    const viewJsonPath = join(work, "view.json");
    const viewTsPath = join(work, "view.ts");
    const dataPath = join(work, "bundle.json");
    const outJsonHtml = join(work, "nested", "report-json.html");
    const outTsHtml = join(work, "report-ts.html");

    const frame = tableRef("m", "metrics", { day: t.String, rev: t.Float64 }).select("day", "rev");
    const sealed = seal(
      { daily: frame },
      {
        target: "static",
        staticData: {
          daily: [
            { day: "2027-01-01", rev: 1200 },
            { day: "2027-01-02", rev: 1450 },
          ],
        },
      },
    );
    writeFileSync(dataPath, JSON.stringify(sealed.staticBundle), "utf8");
    writeFileSync(
      viewJsonPath,
      JSON.stringify({
        title: "Daily Revenue",
        sections: [{ heading: "Summary", body: "Day 1 {{metric:daily.rev | format=currency:USD}}\n\n{{table:daily}}" }],
      }),
      "utf8",
    );
    writeFileSync(
      viewTsPath,
      `export const view = {
  title: "TS View Report",
  sections: [{ heading: "Chart", body: "Peak {{metric:daily.rev | row=1 | format=currency:USD}}\\n\\n{{chart:daily | x=day | y=rev}}" }],
};\n`,
      "utf8",
    );

    const h1 = makeTestCliIo();
    const rc1 = await runCli(["audience", "build", viewJsonPath, "--data", dataPath, "--out", outJsonHtml, "--title", "CLI Title", "--json"], h1.io);
    assert.equal(rc1, 0, h1.err.join("\n"));
    assert.ok(existsSync(outJsonHtml));
    const jsonSummary = JSON.parse(h1.out.join("\n")) as { ok: boolean; title: string; strict: boolean; bytes: number };
    assert.equal(jsonSummary.ok, true);
    assert.equal(jsonSummary.title, "CLI Title");
    assert.equal(jsonSummary.strict, true);
    assert.ok(jsonSummary.bytes > 500);
    const html1 = readFileSync(outJsonHtml, "utf8");
    assert.match(html1, /<title>CLI Title<\/title>/);
    assert.match(html1, /\$1,200\.00/);
    assert.match(html1, /bundle verified:/);

    const h2 = makeTestCliIo();
    const rc2 = await runCli(["audience", "build", viewTsPath, "--data", dataPath, "--out", outTsHtml], h2.io);
    assert.equal(rc2, 0, h2.err.join("\n"));
    const html2 = readFileSync(outTsHtml, "utf8");
    assert.match(html2, /\$1,450\.00/);
    assert.match(html2, /<svg class="chdf-chart"/);

    // Missing required flags fail cleanly with non-zero exit
    const h3 = makeTestCliIo();
    const rc3 = await runCli(["audience", "build", viewJsonPath], h3.io);
    assert.equal(rc3, 1);
    assert.match(h3.err.join("\n"), /--data/);

    const h4 = makeTestCliIo();
    const rc4 = await runCli(["audience", "unknown", viewJsonPath], h4.io);
    assert.equal(rc4, 1);
    assert.match(h4.err.join("\n"), /build/);

    const h5 = makeTestCliIo();
    const rc5 = await runCli(["audience", "--help"], h5.io);
    assert.equal(rc5, 0);
    assert.match(h5.out.join("\n"), /chdf audience build/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
