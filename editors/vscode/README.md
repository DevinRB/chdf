# chdf for VS Code / Cursor / Windsurf

Zero-config IDE extension for [`@chdf/chdf`](https://github.com/DevinRB/chdf) — typed data models and analytics over ClickHouse.

## Features

- **Zero-config TypeScript IntelliSense (`contributes.typescriptServerPlugins`)**: Automatically activates `@chdf/chdf/ts-plugin` even on VS Code's bundled TypeScript — no `tsconfig.json` edit or Workspace TypeScript switch required.
  - Compact **Frame / LocalFrame schema-card hovers** (`Frame { symbol: String, price: Float64, ... }`) + plain-English `chdf/guide` summaries.
  - Active-frame **column, built-in, reduction, and keyword completions** inside ``expr`...` `` and ``where`...` `` (including `groupBy().agg()`, `resample().agg()`, `LocalFrame`, and 2-arg join `where: (l, r) => ...`).
  - **Hover docs, Go-to-Definition, `Cmd+.` Quick Fixes** (column typos, `==` → `=`, reduction-in-`where`), and **semantic highlighting** inside formula templates.
  - Curated + live-reloading `catalog.json` **`fn.*` / `aggFn.*` IntelliSense**.
  - Opt-in **schema-diff inlay hints** (`chdf.inlayHints: true`) on `.assign()`, `.agg()`, and `.select()`.
- **TextMate injection grammar for ``expr`...` `` / ``where`...` ``**: Instant syntax highlighting for columns, `str.*`/`dt.*`/`arr.*`/`bytes.*` built-ins, reductions, operators, literals, and `${...}` interpolations — works under both TS 5/6 and TypeScript 7 (`tsgo`).
- **Live SQL & Result-Row Preview + CodeLens**:
  - Click **Preview SQL** above any exported chdf query chain (or run `chdf: Preview Compiled SQL`) for a pure offline side-by-side webview showing formatted ClickHouse SQL, bound parameters, plan hash, and advisories (auto-updated on save).
  - Click **Preview Rows** (or run `chdf: Preview Result Rows`) to execute `.head(N)` on an exported `Table`, `LocalFrame`, attached `Frame`, or detached `Frame` (via `chdf.previewUrl` / `CHDF_URL` or embedded `chdb`) and inspect a sticky-header HTML table with ClickHouse types, right-aligned numerics, completeness warnings, scan telemetry, and collapsible SQL details.
- **Catalog Status Bar & CLI Commands**: Displays the detected `catalog.json` table count and pull date in the status bar (auto-updated when `catalog.json` changes), with Command Palette actions for `chdf: Pull Catalog Snapshot`, `chdf: Check ClickHouse Server`, and `chdf: Open DSL Guide / Function Help`.

## Settings

| Setting | Default | Description |
| :-- | :-- | :-- |
| `chdf.catalog` | `""` | Path to `catalog.json` relative to workspace root (auto-discovers `./catalog.json` when empty) |
| `chdf.inlayHints` | `false` | Show inline schema-diff hints (`→ +col: Type`) on `.assign()`, `.agg()`, `.select()` |
| `chdf.hoverSimplification` | `true` | Collapse verbose `Frame`/`Expr` hover types into compact schema cards |
| `chdf.formulaDiagnostics` | `true` | Show inline diagnostics & `Cmd+.` Quick Fixes inside ``expr`...` `` / ``where`...` `` |
| `chdf.codeLens` | `true` | Show `Preview SQL` and `Preview Rows` CodeLenses above exported chdf chains |
| `chdf.previewUrl` | `""` | Optional ClickHouse URL for `Preview Result Rows` on detached frames (falls back to `CHDF_URL` or `chdb`) |
| `chdf.previewRowsLimit` | `20` | Maximum number of rows fetched and rendered by `Preview Result Rows` |
| `chdf.previewLocalChdb` | `true` | Allow `Preview Result Rows` to execute detached frames locally via `chdb` when no URL is configured |
| `chdf.nodePath` | `""` | Optional path to a Node.js (`>= 22.18`) executable used by `Preview SQL` and `Preview Rows` (prefers `node` on `PATH` when empty) |

## Install from GitHub Releases

Download `chdf-vscode-<version>.vsix` from the latest [GitHub Release](https://github.com/DevinRB/chdf/releases) and install it in VS Code, Cursor, or Windsurf:

```bash
code --install-extension chdf-vscode-<version>.vsix
```

## Build & Package Locally

From the repository root:

```bash
npm run build
node editors/vscode/build.ts
# Package a .vsix for VS Code / Cursor / Windsurf / OpenVSX:
npm --prefix editors/vscode run package
```
