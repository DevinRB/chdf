// Bespoke Tufte / Random Labs Slate hairline SVG schematics and inline micro-graphics
// for the chdf ClickHouse Playground SPA.
// Zero rounded cartoonish shapes, zero drop shadows, zero detached legends —
// every annotation sits directly on its track, axis, or connector.

import { CHDF_SEALED_GZIP_KB } from "./generated-libs.ts";

export type LessonDiagramId = "pruning" | "causal" | "rollup" | "seal";

function escAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface LessonDiagramSpec {
  readonly svg: string;
  readonly caption: string;
}

const MONO = `font-family="var(--font-mono)" style="font-variant-numeric:tabular-nums"`;

const LESSON_DIAGRAMS: Readonly<Record<LessonDiagramId, LessonDiagramSpec>> = {
  pruning: {
    svg: `<svg viewBox="0 0 320 112" width="100%" role="img" aria-label="Granule pruning: unindexed scan refused by E-BUDGET versus leading-key filter pruning 99.998% of rows">
  <defs>
    <pattern id="chdf-diag-err" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="6" stroke="var(--err)" stroke-opacity="0.24" stroke-width="1"/>
    </pattern>
  </defs>
  <g ${MONO}>
    <!-- Top track: unindexed scan -->
    <text x="8" y="13" font-size="9" fill="var(--ink-primary)">actor_login = 'torvalds'</text>
    <text x="312" y="13" text-anchor="end" font-size="8.5" fill="var(--ink-muted)">11.2B rows</text>
    <rect x="8" y="19" width="22" height="16" fill="var(--bg-subtle)"/>
    <rect x="30" y="19" width="282" height="16" fill="var(--err-bg)"/>
    <rect x="30" y="19" width="282" height="16" fill="url(#chdf-diag-err)"/>
    <rect x="8" y="19" width="304" height="16" fill="none" stroke="var(--border-strong)" stroke-width="1"/>
    <line x1="30" y1="16" x2="30" y2="48" stroke="var(--err)" stroke-width="1" stroke-dasharray="2.5 2"/>
    <text x="171" y="30" text-anchor="middle" font-size="8.5" font-weight="500" fill="var(--err)">E-BUDGET · ~18 ms preflight</text>
    <text x="34" y="47" font-size="8" fill="var(--err)">50M cap</text>

    <!-- Bottom track: leading sorting keys -->
    <text x="8" y="68" font-size="9" fill="var(--ink-primary)">event_type + repo_name</text>
    <text x="312" y="68" text-anchor="end" font-size="8.5" fill="var(--ink-faint)">99.998% pruned</text>
    <rect x="8" y="74" width="304" height="16" fill="var(--bg-subtle)" stroke="var(--border-strong)" stroke-width="1"/>
    <line x1="30" y1="74" x2="30" y2="90" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="2 2"/>
    <rect x="8.5" y="74.5" width="3" height="15" fill="var(--accent)"/>
    <polyline points="10,90 10,101 20,101" fill="none" stroke="var(--accent)" stroke-width="1"/>
    <text x="24" y="104" font-size="8.5" font-weight="500" fill="var(--accent)">137,452 rows (0.001%) · ~15 ms</text>
  </g>
</svg>`,
    caption:
      "Fig. 1 — Leading sorting-key predicates let EXPLAIN ESTIMATE prune 99.998% of granules before opening any data part.",
  },

  causal: {
    svg: `<svg viewBox="0 0 320 96" width="100%" role="img" aria-label="Causal horizon: rolling window stays within [t-30d, t] while shift(-1) crosses into t+1">
  <g ${MONO}>
    <!-- Causal wall at t (now) -->
    <text x="216" y="11" text-anchor="middle" font-size="8.5" fill="var(--ink-muted)">now</text>
    <line x1="216" y1="15" x2="216" y2="73" stroke="var(--ink-secondary)" stroke-width="1" stroke-dasharray="3 2.5"/>

    <!-- Valid causal span [t-30d, t] -->
    <rect x="34" y="42" width="182" height="24" fill="var(--accent-tint, rgba(38, 83, 120, 0.10))"/>
    <path d="M34 45 V38 H216 V45" fill="none" stroke="var(--accent)" stroke-width="1.2"/>
    <text x="125" y="31" text-anchor="middle" font-size="9" font-weight="500" fill="var(--accent)">ts.rollingStats · causal ✓</text>

    <!-- Look-ahead violation arc across t -> t+1 -->
    <text x="266" y="25" text-anchor="middle" font-size="8.5" font-weight="500" fill="var(--err)">shift(-1)</text>
    <text x="266" y="36" text-anchor="middle" font-size="8.5" fill="var(--err)">→ look-ahead</text>
    <path d="M216 62 Q245 36 271 60" fill="none" stroke="var(--err)" stroke-width="1.2" stroke-dasharray="3 2"/>
    <polyline points="267,60 272,61 271,56" fill="none" stroke="var(--err)" stroke-width="1.1"/>

    <!-- Horizontal time axis -->
    <line x1="14" y1="66" x2="306" y2="66" stroke="var(--border-strong)" stroke-width="1"/>
    <polyline points="302,63.5 306,66 302,68.5" fill="none" stroke="var(--border-strong)" stroke-width="1"/>

    <!-- Sample points along axis -->
    <circle cx="34" cy="66" r="2" fill="var(--accent)"/>
    <circle cx="70" cy="66" r="1.5" fill="var(--accent)" fill-opacity="0.55"/>
    <circle cx="106" cy="66" r="1.5" fill="var(--accent)" fill-opacity="0.55"/>
    <circle cx="142" cy="66" r="1.5" fill="var(--accent)" fill-opacity="0.55"/>
    <circle cx="178" cy="66" r="1.5" fill="var(--accent)" fill-opacity="0.55"/>
    <circle cx="216" cy="66" r="2.4" fill="var(--accent)"/>
    <circle cx="274" cy="66" r="2.4" fill="var(--bg-surface)" stroke="var(--err)" stroke-width="1.2"/>

    <!-- Axis tick labels -->
    <text x="34" y="83" text-anchor="middle" font-size="8.5" fill="var(--ink-muted)">t−30d</text>
    <text x="125" y="83" text-anchor="middle" font-size="8.5" fill="var(--ink-faint)">…</text>
    <text x="216" y="83" text-anchor="middle" font-size="9" font-weight="500" fill="var(--ink-primary)">t</text>
    <text x="274" y="83" text-anchor="middle" font-size="8.5" fill="var(--err)">t+1</text>
  </g>
</svg>`,
    caption:
      "Fig. 2 — checkCausal() proves every expression reads only from [−∞, t] along (symbol, date).",
  },

  rollup: {
    svg: `<svg viewBox="0 0 320 96" width="100%" role="img" aria-label="Ratio rollup: naive mean of averages fails versus role: ratio computing Σvolume ÷ Σsales">
  <g ${MONO}>
    <!-- Center vertical hairline divider -->
    <line x1="160" y1="8" x2="160" y2="88" stroke="var(--border-strong)" stroke-width="1"/>

    <!-- Left half: naive average of averages -->
    <text x="80" y="17" text-anchor="middle" font-size="8.5" fill="var(--ink-muted)">naive avg of avgs</text>
    <rect x="18" y="25" width="56" height="18" fill="var(--bg-subtle)" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="46" y="37" text-anchor="middle" font-size="9" fill="var(--ink-secondary)">avg₁</text>
    <rect x="86" y="25" width="56" height="18" fill="var(--bg-subtle)" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="114" y="37" text-anchor="middle" font-size="9" fill="var(--ink-secondary)">avg₂</text>
    <path d="M46 43 V51 H114 V43 M80 51 V57" fill="none" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="80" y="69" text-anchor="middle" font-size="9" fill="var(--ink-primary)">mean()</text>
    <text x="80" y="84" text-anchor="middle" font-size="9" font-weight="500" fill="var(--err)">✗ wrong weight</text>

    <!-- Right half: role-tracked ratio rollup -->
    <text x="240" y="17" text-anchor="middle" font-size="8.5" font-weight="500" fill="var(--accent)">role: ratio</text>
    <rect x="178" y="25" width="56" height="18" fill="var(--accent-tint, rgba(38, 83, 120, 0.10))" stroke="var(--accent)" stroke-width="1"/>
    <text x="206" y="37" text-anchor="middle" font-size="9" fill="var(--ink-primary)">Σvolume</text>
    <rect x="246" y="25" width="56" height="18" fill="var(--accent-tint, rgba(38, 83, 120, 0.10))" stroke="var(--accent)" stroke-width="1"/>
    <text x="274" y="37" text-anchor="middle" font-size="9" fill="var(--ink-primary)">Σsales</text>
    <path d="M206 43 V51 H274 V43 M240 51 V57" fill="none" stroke="var(--accent)" stroke-width="1"/>
    <text x="240" y="69" text-anchor="middle" font-size="9" fill="var(--ink-primary)">Σvolume ÷ Σsales</text>
    <text x="240" y="84" text-anchor="middle" font-size="9" font-weight="500" fill="var(--ok)">✓ exact rollup</text>
  </g>
</svg>`,
    caption:
      "Fig. 3 — withRoles() preserves numerator and denominator provenance so rollup() never averages averages.",
  },

  seal: {
    svg: `<svg viewBox="0 0 320 84" width="100%" role="img" aria-label="Explore to Seal pipeline: Frame to IR to Seal to ${CHDF_SEALED_GZIP_KB} chdf/sealed client">
  <g ${MONO}>
    <!-- Scope headers and server/browser deploy boundary -->
    <text x="107" y="11" text-anchor="middle" font-size="8" fill="var(--ink-faint)">build · server</text>
    <text x="269" y="11" text-anchor="middle" font-size="8" font-weight="500" fill="var(--accent)">browser</text>
    <line x1="216" y1="5" x2="216" y2="75" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="2.5 2.5"/>

    <!-- Node 1: Frame -->
    <rect x="6" y="20" width="60" height="24" fill="var(--bg-surface)" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="36" y="35" text-anchor="middle" font-size="9" fill="var(--ink-primary)">Frame</text>
    <text x="36" y="59" text-anchor="middle" font-size="8" fill="var(--ink-muted)">types·causal</text>

    <!-- Arrow 1 -> 2 -->
    <line x1="66" y1="32" x2="80" y2="32" stroke="var(--ink-muted)" stroke-width="1"/>
    <polyline points="77,29.5 80.5,32 77,34.5" fill="none" stroke="var(--ink-muted)" stroke-width="1"/>

    <!-- Node 2: IR -->
    <rect x="82" y="20" width="52" height="24" fill="var(--bg-surface)" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="108" y="35" text-anchor="middle" font-size="9" fill="var(--ink-primary)">IR</text>
    <text x="108" y="59" text-anchor="middle" font-size="8" fill="var(--ink-muted)">planHash</text>

    <!-- Arrow 2 -> 3 -->
    <line x1="134" y1="32" x2="148" y2="32" stroke="var(--ink-muted)" stroke-width="1"/>
    <polyline points="145,29.5 148.5,32 145,34.5" fill="none" stroke="var(--ink-muted)" stroke-width="1"/>

    <!-- Node 3: Seal -->
    <rect x="150" y="20" width="58" height="24" fill="var(--bg-surface)" stroke="var(--border-strong)" stroke-width="1"/>
    <text x="179" y="35" text-anchor="middle" font-size="9" fill="var(--ink-primary)">Seal</text>
    <text x="179" y="59" text-anchor="middle" font-size="8" fill="var(--ink-muted)">sha256 /q/</text>

    <!-- Arrow 3 -> 4 across deploy boundary -->
    <line x1="208" y1="32" x2="222" y2="32" stroke="var(--accent)" stroke-width="1"/>
    <polyline points="219,29.5 222.5,32 219,34.5" fill="none" stroke="var(--accent)" stroke-width="1"/>

    <!-- Node 4: chdf/sealed -->
    <rect x="224" y="20" width="90" height="24" fill="var(--accent-tint, rgba(38, 83, 120, 0.10))" stroke="var(--accent)" stroke-width="1"/>
    <text x="269" y="35" text-anchor="middle" font-size="9" font-weight="500" fill="var(--accent)">chdf/sealed</text>
    <text x="269" y="59" text-anchor="middle" font-size="8" font-weight="500" fill="var(--accent)">${CHDF_SEALED_GZIP_KB} · 0 SQL</text>
  </g>
</svg>`,
    caption:
      `Fig. 4 — Sealing freezes compiled SQL on the server; the browser ships only a ${CHDF_SEALED_GZIP_KB} typed runner.`,
  },
};

/** Render one of the 4 lesson monograph figures (`<figure>` with inline hairline SVG + caption). */
export function renderLessonDiagram(id: LessonDiagramId): string {
  const spec = LESSON_DIAGRAMS[id];
  return `<figure class="lesson-figure" data-diagram="${id}">${spec.svg}<figcaption class="lesson-figcaption">${escAttr(spec.caption)}</figcaption></figure>`;
}

export interface PruningGaugeOptions {
  readonly scannedRatio: number;
  readonly overBudget?: boolean;
  readonly capRatio?: number;
  readonly title?: string;
}

/**
 * Render a compact 92×10px Tufte hairline gauge for `.telemetry-bar`:
 * shows scanned granule proportion (min 2px sliver when > 0) or an over-budget cap overflow.
 */
export function renderPruningGaugeSvg(opts: PruningGaugeOptions): string {
  const ratio = Number.isFinite(opts.scannedRatio) ? Math.max(0, Math.min(1, opts.scannedRatio)) : 0;
  const trackX = 2;
  const trackW = 88;
  const trackEnd = trackX + trackW;
  const ariaLabel = opts.title ?? (opts.overBudget ? "Estimated scan exceeds row budget" : "Scanned granule proportion");
  const titleTag = opts.title ? `<title>${escAttr(opts.title)}</title>` : "";

  let fillMarkup = "";
  let capMarkup = "";

  if (opts.overBudget) {
    const rawCap = opts.capRatio !== undefined && Number.isFinite(opts.capRatio) ? opts.capRatio : 0.12;
    const capX = trackX + Math.max(8, Math.min(trackW - 12, rawCap * trackW));
    const fillEnd = Math.max(capX + 6, trackX + ratio * trackW);
    const overW = Math.min(trackEnd, fillEnd) - capX;
    fillMarkup =
      `<rect x="${trackX}" y="3.5" width="${(capX - trackX).toFixed(1)}" height="3" fill="var(--border-strong)"/>` +
      `<rect x="${capX.toFixed(1)}" y="3" width="${overW.toFixed(1)}" height="4" fill="var(--err)"/>`;
    capMarkup = `<line x1="${capX.toFixed(1)}" y1="1" x2="${capX.toFixed(1)}" y2="9" stroke="var(--err)" stroke-width="1" stroke-dasharray="2 1.5"/>`;
  } else {
    if (opts.capRatio !== undefined && Number.isFinite(opts.capRatio)) {
      const capX = trackX + Math.max(2, Math.min(trackW - 2, opts.capRatio * trackW));
      capMarkup = `<line x1="${capX.toFixed(1)}" y1="1" x2="${capX.toFixed(1)}" y2="9" stroke="var(--ink-faint)" stroke-width="1" stroke-dasharray="2 1.5"/>`;
    }
    if (ratio > 0) {
      const barW = Math.max(2, Math.min(trackW, ratio * trackW));
      fillMarkup = `<rect x="${trackX}" y="3" width="${barW.toFixed(1)}" height="4" fill="var(--accent)"/>`;
    }
  }

  return `<svg class="telemetry-gauge" viewBox="0 0 92 10" width="92" height="10" role="img" aria-label="${escAttr(ariaLabel)}">${titleTag}<line x1="${trackX}" y1="5" x2="${trackEnd}" y2="5" stroke="var(--border-strong)" stroke-width="1"/><line x1="${trackX}" y1="3" x2="${trackX}" y2="7" stroke="var(--border-strong)" stroke-width="1"/><line x1="${trackEnd}" y1="3" x2="${trackEnd}" y2="7" stroke="var(--border-strong)" stroke-width="1"/>${fillMarkup}${capMarkup}</svg>`;
}

/**
 * Render a 56×14px Tufte column-header sparkline with a single accent dot on the maximum value.
 * Returns `""` when fewer than 4 finite points are provided or all values are identical.
 */
export function renderHeaderSparklineSvg(values: readonly number[]): string {
  const pts: number[] = [];
  for (const v of values) {
    if (Number.isFinite(v)) pts.push(v);
  }
  if (pts.length < 4) return "";

  let min = pts[0]!;
  let max = pts[0]!;
  let maxIdx = 0;
  for (let i = 1; i < pts.length; i++) {
    const v = pts[i]!;
    if (v < min) min = v;
    if (v > max) {
      max = v;
      maxIdx = i;
    }
  }
  const span = max - min;
  if (span === 0) return "";

  const padX = 2;
  const usableW = 36;
  const topY = 2.5;
  const usableH = 9;
  const stepX = usableW / (pts.length - 1);

  const coords: string[] = [];
  let peakX = padX;
  let peakY = topY;
  for (let i = 0; i < pts.length; i++) {
    const x = padX + i * stepX;
    const y = topY + usableH - ((pts[i]! - min) / span) * usableH;
    coords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    if (i === maxIdx) {
      peakX = x;
      peakY = y;
    }
  }

  return `<svg class="header-sparkline" viewBox="0 0 40 14" width="40" height="14" aria-hidden="true"><polyline points="${coords.join(" ")}" fill="none" stroke="var(--ink-muted)" stroke-width="1.1" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${peakX.toFixed(1)}" cy="${peakY.toFixed(1)}" r="1.8" fill="var(--accent)"/></svg>`;
}
