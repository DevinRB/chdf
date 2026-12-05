// Compiler-free sealed status page renderer (M4 #48 dogfood; spec §12.2).
// Imports ONLY `chdf/sealed` (`src/sealed.ts`) — zero bytes of the chdf compiler,
// AST builders, or `chdf/seal`. Serves the same status sections from a verified
// `SealManifest` over any sealed transport (`handlers`, `endpoints`, `views`, `direct`).

import type { BindValue, SealManifest, SealedClientOptions, Table } from "../spec/contracts.ts";
import { createSealedClient } from "../src/sealed.ts";

export interface SealedStatusSection {
  readonly id: string;
  readonly title: string;
  readonly empty?: string;
}

export const SEALED_STATUS_SECTIONS: readonly SealedStatusSection[] = Object.freeze([
  { id: "plan", title: "Milestones", empty: "_No milestones yet._" },
  { id: "next", title: "Ready to pick up", empty: "_No ready issues: all open issues are blocked or in progress._" },
  { id: "doing", title: "In progress", empty: "_Nothing is in progress._" },
  { id: "open-pulls", title: "Open pull requests", empty: "_No open pull requests._" },
  { id: "closing", title: "Open pull requests linked to issues", empty: "_No open pull request links a closing issue._" },
  { id: "in-review", title: "Milestone issues with an open pull request", empty: "_No milestone issue has an open pull request closing it._" },
  { id: "owner", title: "Waiting on owner", empty: "_Nothing is waiting on the owner._" },
  { id: "triage", title: "Open issues outside any milestone", empty: "_All open issues have a milestone._" },
  { id: "kinds", title: "Open work by kind" },
  { id: "closed", title: "Closed in the last seven days", empty: "_Nothing closed in the last seven days._" },
  { id: "ci", title: "CI", empty: "_No completed runs yet._" },
  { id: "review", title: "Pull requests" },
  { id: "friction", title: "Friction found by dogfooding" },
  { id: "laws", title: "LAWS.md coverage by due milestone" },
  { id: "owed", title: "Unbuilt contract members by package", empty: "_All specified contract members are built._" },
]);

export type PlainRow = Record<string, string | null>;

const REFERENCES = new Set(["number", "pull", "closes", "issue"]);
const escapeCell = (value: string | null): string => (value === null ? "" : value.replace(/\|/g, "\\|"));

function formatCell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") {
    if ("ticks" in value && "precision" in value && "toISOString" in value) {
      return (value as { toISOString(): string }).toISOString().replace("T", " ").replace(/Z$/, "");
    }
    if ("days" in value && "toISOString" in value) {
      return (value as { toISOString(): string }).toISOString();
    }
    if ("unscaled" in value && "scale" in value) {
      return String(value);
    }
  }
  return String(value);
}

function tableToPlainRows(result: Table): PlainRow[] {
  const cols = result.columns.map((info) => ({ name: info.name, col: result.col(info.name as never) }));
  const out: PlainRow[] = [];
  for (let i = 0; i < result.numRows; i++) {
    const row: PlainRow = {};
    for (const { name, col } of cols) row[name] = formatCell(col.get(i));
    out.push(row);
  }
  return out;
}

function renderMarkdownTable(rows: readonly PlainRow[], empty = "_Nothing._"): string {
  const first = rows[0];
  if (!first) return empty;
  const names = Object.keys(first);
  return [
    `| ${names.join(" | ")} |`,
    `| ${names.map(() => "---").join(" | ")} |`,
    ...rows.map(
      (row) =>
        `| ${names.map((name) => (REFERENCES.has(name) && row[name] && !row[name].startsWith("#") ? `#${row[name]}` : escapeCell(row[name] ?? null))).join(" | ")} |`,
    ),
  ].join("\n");
}

export interface SealedStatusResult {
  readonly markdown: string;
  readonly rowsBySection: Readonly<Record<string, readonly PlainRow[]>>;
}

/**
 * Execute every sealed status-page query via `chdf/sealed` (zero compiler!) and render
 * the Markdown status page sections. Relative-time queries receive `now` as a typed param.
 */
export async function renderSealedStatusPage(
  manifest: SealManifest,
  clientOptions: SealedClientOptions,
  options: { readonly now: string; readonly sourceNote?: string },
): Promise<SealedStatusResult> {
  const client = createSealedClient(manifest, clientOptions);
  const rowsBySection: Record<string, readonly PlainRow[]> = {};
  const blocks: string[] = [
    `Every table here is served from a sealed chdf manifest (\`${client.manifest.target}\`, compiler-free \`chdf/sealed\`). ${options.sourceNote ?? ""}`.trim(),
    "",
  ];

  for (const section of SEALED_STATUS_SECTIONS) {
    const entry = client.queries[section.id];
    if (!entry) continue;
    const params: Record<string, BindValue> = {};
    for (const p of entry.parameters) {
      if (p.name === "now" && p.required) params["now"] = options.now;
    }
    const tbl = await client.run(section.id, params);
    const rows = tableToPlainRows(tbl);
    rowsBySection[section.id] = rows;
    blocks.push(`### ${section.title}`, "", renderMarkdownTable(rows, section.empty), "");
  }

  return Object.freeze({
    markdown: blocks.join("\n"),
    rowsBySection: Object.freeze(rowsBySection),
  });
}
