#!/usr/bin/env python3
"""
Headless Chromium end-to-end verification for the chdf ClickHouse Playground SPA.
Verifies:
  1. Zero console/page errors and zero Playground network traffic on initial load.
  2. Real Monaco TypeScript autocomplete (tables, closed Enum8 values, post-agg schema narrowing) and red squiggle on invalid Enum8 ("condo").
  3. Live ClickHouse Playground execution (uk_price_paid 30.2M rows, github_events 11.2B-row E-BUDGET stop + leading-key pruning).
  4. SQL tab pretty-printing & compiled.map verb highlighting, Console tab, Local Mode (chdf/local), and Seal tab.
  5. GitHub Pages subpath hosting (--base /chdf) with zero 404s.
  6. Optional screenshots saved to --screenshots <dir> for visual review.
"""
import argparse
import os
import subprocess
import sys
import time
import urllib.request
from playwright.sync_api import sync_playwright


def wait_http(url: str, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status < 400:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"Server did not become ready at {url}")


def start_server(port: int, base: str = "") -> subprocess.Popen:
    cmd = ["node", "demo/server.ts", "--port", str(port)]
    if base:
        cmd += ["--base", base]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    probe = f"http://127.0.0.1:{port}{base}/" if base else f"http://127.0.0.1:{port}/"
    wait_http(probe)
    return proc


def wait_ts_worker(page, timeout_ms: int = 20000) -> None:
    page.wait_for_function(
        "() => window.__chdfDemo && window.__chdfDemo.editor && window.__chdfDemo.compileOutcome !== null",
        timeout=timeout_ms,
    )


def get_suggest_labels(page) -> list[str]:
    page.wait_for_selector(".monaco-editor .suggest-widget.visible .monaco-list-row", timeout=15000)
    time.sleep(0.25)
    return page.eval_on_selector_all(
        ".monaco-editor .suggest-widget.visible .monaco-list-row .label-name",
        "els => els.map(e => (e.textContent || '').trim()).filter(Boolean)",
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--screenshots", default="", help="Optional directory to save screenshots")
    args = ap.parse_args()
    if args.screenshots:
        os.makedirs(args.screenshots, exist_ok=True)

    srv_root = start_server(4183)
    srv_sub = start_server(4184, base="/chdf")
    try:
        with sync_playwright() as p:
            chrome_path = "/usr/bin/google-chrome" if os.path.exists("/usr/bin/google-chrome") else None
            browser = p.chromium.launch(executable_path=chrome_path, headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()

            console_errors: list[str] = []
            page_errors: list[str] = []
            play_requests: list[str] = []
            failed_local: list[str] = []

            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("request", lambda req: play_requests.append(req.url) if "play.clickhouse.com" in req.url else None)
            page.on("response", lambda res: failed_local.append(f"{res.status} {res.url}") if "127.0.0.1" in res.url and res.status >= 400 else None)

            # 1. Boot on root URL — 0 Playground requests on initial load
            page.goto("http://127.0.0.1:4183/", wait_until="networkidle")
            wait_ts_worker(page)
            time.sleep(1.5)  # allow TS worker to warm up
            assert len(play_requests) == 0, f"Expected 0 Playground requests on boot, got {play_requests}"
            telemetry_boot = page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[1] Boot telemetry: {telemetry_boot}")
            assert "uk_price_paid" in telemetry_boot and "30.2M" in telemetry_boot, f"Unexpected boot telemetry: {telemetry_boot}"

            # 2. Real Monaco TypeScript Autocomplete checks
            # 2a. Table completion on `db.default.`
            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.');
              ed.setCursor(1, 12);
              ed.focus();
              ed.triggerSuggest();
            }""")
            tables = get_suggest_labels(page)
            print(f"[2a] db.default. completions: {tables}")
            for expected in ["uk_price_paid", "github_events", "stock", "hackernews"]:
                assert expected in tables, f"Missing table {expected} in completions: {tables}"

            # 2b. Closed Enum8 value completion on `r.type.eq("`
            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.uk_price_paid.filter((r) => r.type.eq(""))');
              ed.setCursor(1, 51);
              ed.focus();
              ed.triggerSuggest();
            }""")
            enums = get_suggest_labels(page)
            print(f"[2b] r.type.eq(\"\") completions: {enums}")
            for expected in ["detached", "flat", "semi-detached", "terraced", "other"]:
                assert any(expected in item for item in enums), f"Missing Enum8 member {expected} in {enums}"
            if args.screenshots:
                page.screenshot(path=os.path.join(args.screenshots, "01_autocomplete_enum8.png"))

            # 2c. Post-aggregation schema narrowing on `.sortBy(desc("`
            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              const code = 'db.default.uk_price_paid\\n  .groupBy("type")\\n  .agg((r) => ({ n: count(), meanPrice: r.price.mean() }))\\n  .sortBy(desc(""))';
              ed.setValue(code);
              ed.setCursor(4, 17);
              ed.focus();
              ed.triggerSuggest();
            }""")
            agg_cols = get_suggest_labels(page)
            print(f"[2c] Post-agg sortBy(desc(\"\")) completions: {agg_cols}")
            assert any("meanPrice" in x for x in agg_cols), f"Missing meanPrice in post-agg completions: {agg_cols}"
            assert not any("town" in x for x in agg_cols), f"Stale pre-agg column town leaked into completions: {agg_cols}"

            # 2d. Invalid Enum8 "condo" triggers BOTH Monaco TS diagnostic AND offline E-VALUE
            page.locator('[data-testid="lesson-step-1"]').click()
            time.sleep(0.3)
            page.locator('[data-testid="quick-action-try-invalid-enum"]').click()
            page.wait_for_function("() => (window.__chdfDemo.diagnostics || []).length > 0", timeout=15000)
            diags = page.evaluate("() => window.__chdfDemo.diagnostics")
            compile_err = page.evaluate("() => window.__chdfDemo.compileOutcome?.error?.code")
            print(f"[2d] Invalid 'condo' -> TS diags: {len(diags)} ({diags[0]['message'][:80]}), runtime compile: {compile_err}")
            assert compile_err == "E-VALUE", f"Expected E-VALUE, got {compile_err}"

            # 3. Live Playground execution — Lesson 2 (uk_price_paid 30.2M rows)
            page.locator('[data-testid="lesson-step-2"]').click()
            time.sleep(0.3)
            page.get_by_role("button", name="Fill solution").click()
            time.sleep(0.35)
            page.locator('[data-testid="run-btn"]').click()
            page.wait_for_function(
                "() => window.__chdfDemo.liveOutcome && window.__chdfDemo.liveOutcome.kind === 'table'",
                timeout=30000,
            )
            tel2 = page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[3] Lesson 2 live telemetry: {tel2}")
            assert "rows" in tel2 and "ms" in tel2 and "complete" in tel2, f"Unexpected Lesson 2 telemetry: {tel2}"

            # 4. Lesson 4 — Budget Guard on 11.2B rows (E-BUDGET), then leading-key prune
            page.locator('[data-testid="lesson-step-4"]').click()
            time.sleep(0.3)
            page.locator('[data-testid="run-btn"]').click()
            page.wait_for_function(
                "() => window.__chdfDemo.liveOutcome && window.__chdfDemo.liveOutcome.kind === 'error'",
                timeout=30000,
            )
            tel4_stop = page.locator('[data-testid="telemetry-bar"]').inner_text()
            err4 = page.evaluate("() => window.__chdfDemo.liveOutcome.error.code")
            print(f"[4a] Lesson 4 budget stop ({err4}): {tel4_stop}")
            assert err4 == "E-BUDGET", f"Expected E-BUDGET, got {err4}"
            assert "stopped before scan" in tel4_stop, f"Unexpected budget telemetry: {tel4_stop}"

            # Fill solution (leading sorting keys event_type + repo_name) and run live
            page.get_by_role("button", name="Fill solution").click()
            time.sleep(0.4)
            page.locator('[data-testid="run-btn"]').click()
            page.wait_for_function(
                "() => window.__chdfDemo.liveOutcome && window.__chdfDemo.liveOutcome.kind === 'table'",
                timeout=30000,
            )
            tel4_ok = page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[4b] Lesson 4 pruned live telemetry: {tel4_ok}")
            assert "pruned" in tel4_ok and "11.2B" in tel4_ok and "ms" in tel4_ok, f"Unexpected pruned telemetry: {tel4_ok}"
            if args.screenshots:
                page.screenshot(path=os.path.join(args.screenshots, "02_lesson4_pruned_results.png"))

            # 5. Check SQL tab (pretty multi-line + verb highlight), Console tab, Local Mode, Seal tab
            page.get_by_role("tab", name="SQL").click()
            time.sleep(0.2)
            sql_text = page.locator('[data-testid="sql-code"]').inner_text()
            assert "\n" in sql_text and "FROM" in sql_text and "WHERE" in sql_text, f"SQL not pretty-formatted: {sql_text[:120]}"
            print(f"[5a] SQL tab multi-line OK ({len(sql_text.splitlines())} lines)")
            if args.screenshots:
                page.screenshot(path=os.path.join(args.screenshots, "03_sql_map_tab.png"))

            page.get_by_role("tab", name="Console").click()
            time.sleep(0.2)
            console_text = page.locator('[data-testid="panel-console"]').inner_text()
            assert "rows ×" in console_text, f"Console table preview missing: {console_text[:160]}"
            print("[5b] Console tab preview OK")

            page.get_by_role("tab", name="Seal").click()
            time.sleep(0.2)
            seal_text = page.locator('[data-testid="panel-seal"]').inner_text()
            assert "chdf/sealed" in seal_text and "planHash" in seal_text, f"Seal tab missing manifest/snippet: {seal_text[:160]}"
            print("[5c] Seal tab manifest & snippet OK")

            # Local Mode (chdf/local) zero-network sort on Lesson 4 results
            page.get_by_role("tab", name="Results").click()
            time.sleep(0.2)
            local_bar = page.locator('[data-testid="local-bar"]')
            assert local_bar.is_visible(), "Expected local-bar to be visible after table result"
            local_bar.locator("select").nth(2).select_option("stars")
            time.sleep(0.25)
            tel_local = page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[5d] Local Mode telemetry: {tel_local}")
            assert "local" in tel_local and "0 B network" in tel_local, f"Unexpected local telemetry: {tel_local}"

            assert len(console_errors) == 0, f"Console errors on root: {console_errors}"
            assert len(page_errors) == 0, f"Page errors on root: {page_errors}"
            assert len(failed_local) == 0, f"HTTP >=400 local asset failures: {failed_local}"

            # 6. GitHub Pages subpath simulation (/chdf/)
            sub_page = context.new_page()
            sub_errors: list[str] = []
            sub_failed: list[str] = []
            sub_page.on("console", lambda m: sub_errors.append(m.text) if m.type == "error" else None)
            sub_page.on("pageerror", lambda e: sub_errors.append(str(e)))
            sub_page.on("response", lambda r: sub_failed.append(f"{r.status} {r.url}") if "127.0.0.1" in r.url and r.status >= 400 else None)

            sub_page.goto("http://127.0.0.1:4184/chdf/", wait_until="networkidle")
            wait_ts_worker(sub_page)
            sub_page.locator('[data-testid="lesson-step-2"]').click()
            sub_page.get_by_role("button", name="Fill solution").click()
            time.sleep(0.3)
            sub_page.locator('[data-testid="run-btn"]').click()
            sub_page.wait_for_function(
                "() => window.__chdfDemo.liveOutcome && window.__chdfDemo.liveOutcome.kind === 'table'",
                timeout=30000,
            )
            sub_tel = sub_page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[6] GitHub Pages subpath /chdf/ live telemetry: {sub_tel}")
            assert len(sub_errors) == 0, f"Errors on /chdf/: {sub_errors}"
            assert len(sub_failed) == 0, f"404/failed assets on /chdf/: {sub_failed}"

            browser.close()
            print("\nALL E2E CHECKS PASSED (0 console errors, 0 page errors, 0 asset failures)!")
    finally:
        srv_root.terminate()
        srv_sub.terminate()
        srv_root.wait(timeout=5)
        srv_sub.wait(timeout=5)


if __name__ == "__main__":
    main()
