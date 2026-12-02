# chdf Interactive Playground

Static browser playground for `chdf`, pairing Monaco Editor (wired to generated `chdf pull` `.d.ts` declarations for TypeScript autocomplete and diagnostics) with an 8-step lifecycle walkthrough (**Explore & Research → Declarative → Stamp & Publish**) and 6 standalone recipes.

## Running locally

From the repository root (requires Node 22.18+):

```bash
npm run build
npm --prefix demo ci
npm run demo
```

`npm run demo` builds `demo/dist/` if it is missing and serves the SPA at `http://127.0.0.1:4173/`.

Server flags (`demo/server.ts`):

| Flag | Default | Purpose |
| :-- | :-- | :-- |
| `-- --open` | off | Open the default browser when the server starts |
| `-- --port <n>` | `4173` (or `PORT`) | Listen on a custom port |
| `-- --host <addr>` | `127.0.0.1` (or `HOST`) | Bind address |
| `-- --base /chdf` | `/` | Mount the SPA under a subpath to test GitHub Pages hosting |

Example:

```bash
npm run demo -- --port 8080 --open
npm run demo -- --base /chdf
```

## Execution modes

Initial page load makes zero external network requests. Chains compile synchronously in-browser (<2 ms) as you edit, and queries run only when explicitly triggered (`L1`). Switch targets from the toolbar selector:

- **ClickHouse Playground (live)** — connects directly to `https://play.clickhouse.com` across curated public tables (`uk_price_paid` 30.2M rows, `github_events` 11.2B rows, `stock` 14.9M rows, `hackernews` 37.2M rows, and `hackernews_history`).
- **Offline Snapshot** — compiles and inspects chains against the committed catalog (`demo/catalog/playground.catalog.json`) and pre-captured sample results (`demo/catalog/samples.json`) with zero network traffic, including in-memory slicing via `toLocal()` from `chdf`.
- **Local ClickHouse** — points the SPA at a local ClickHouse HTTP server (for example, `http://127.0.0.1:8123` or `http://127.0.0.1:28123`). When running via `npm run demo`, enable **Use `/ch-proxy`** to route requests through the local server's built-in CORS proxy without changing ClickHouse server headers.

## Building static output and GitHub Pages

```bash
npm run demo:build               # emit demo/dist/ (index.html, assets/app.js, assets/app.css, Monaco workers, bundled fonts)
node demo/build.ts --standalone  # also emit self-contained demo/dist/standalone.html
npm run check:demo               # build demo/dist/ and type-check demo/tsconfig.json
```

`demo/dist/` uses relative (`./`) asset paths and requires no backend, so the same static directory runs locally (`npx serve demo/dist`), under a subpath (`/chdf/`), or on GitHub Pages via [`.github/workflows/pages.yml`](../.github/workflows/pages.yml).

To refresh the committed Playground catalog snapshot (`demo/catalog/playground.catalog.json`), generated declarations (`demo/catalog/playground.catalog.d.ts`), and offline samples (`demo/catalog/samples.json`) from `https://play.clickhouse.com`:

```bash
node demo/pull-playground.ts
```

## End-to-end verification

The Playwright test suite in [`demo/e2e.py`](e2e.py) verifies Monaco TypeScript autocomplete, zero unexpected diagnostics across all 8 lessons and 6 recipes, live ClickHouse Playground execution, offline behavior, and `/chdf` subpath hosting. Requires Python 3 and Playwright with Chromium:

```bash
python3 demo/e2e.py --offline           # deterministic checks with zero external network calls
python3 demo/e2e.py                     # full suite including live play.clickhouse.com queries
python3 demo/e2e.py --screenshots out/  # optional screenshot capture
```
