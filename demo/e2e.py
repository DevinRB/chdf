#!/usr/bin/env python3
"""
Headless Chromium end-to-end verification for the chdf ClickHouse Playground SPA.
Verifies:
  1. Zero console/page errors and zero Playground network traffic on initial load.
  2. All 4 lifecycle phase dividers (Explore & Research, Declarative, Stamp & Publish, Domain Packs) and all 11 steps visible.
  3. Real Monaco TypeScript autocomplete (tables, closed Enum8 values, post-agg schema narrowing,
     and declarative/stamp globals: createModel, summarize, rollup, fromRequest, law.*, planHash).
  4. Strict Monaco TypeScriptWorker validation across ALL 11 lessons (starters, solutions, quick actions)
     and ALL 23 recipes: 0 unexpected diagnostics (only Lesson 1's invalid "condo" raises a diagnostic).
  5. Live ClickHouse Playground execution across all 11 lessons:
     - Step 1: invalid "condo" triggers TS diagnostic + E-VALUE; "detached" compiles cleanly.
     - Step 2: uk_price_paid post-agg live execution.
     - Step 3: bounded discovery values("town") & describe() + county-for-local.
     - Step 4: github_events 11.2B-row E-BUDGET stop + leading-key pruning + SQL/Console/Seal/Local Mode.
     - Step 5: stock ts.rollingStats causal live run + introduce-lookahead triggers checkCausal().ok === false ("shift(-1)").
     - Step 6: typed params + SQLi binding immunity (L8) + optional minDate omission (S26) + live run.
     - Step 7: declarative createModel + summarize live, safe-ratio-rollup (Σvolume / Σsales) live, and fromRequest live.
     - Step 8: stamped declarative model + expect(law.unique/notNull) live, Provenance proved laws + planHash +
       catalogVersion + Copy IR Permalink, and Seal SHA-256 manifest + chdf/sealed snippet.
     - Step 9: qf pack stock vol & drawdown + Black-Scholes Greeks & VRP live.
     - Step 10: otel pack RED metrics + service dependency map live.
     - Step 11: multi-pack macro + futures + qf causal backtest + FX translation & stressGrid live.
  6. GitHub Pages subpath hosting (--base /chdf) with zero 404s.
  7. Optional screenshots saved to --screenshots <dir> for visual review.
"""
import argparse
import os
import subprocess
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


def run_live_and_wait(page, expected_kind: str = "table", timeout_ms: int = 35000) -> None:
    page.evaluate("() => { window.__chdfE2ePrevLive = window.__chdfDemo.liveOutcome || null; }")
    page.locator('[data-testid="run-btn"]').click()
    try:
        page.wait_for_function(
            """() => {
              const cur = window.__chdfDemo.liveOutcome;
              return cur && cur !== window.__chdfE2ePrevLive;
            }""",
            timeout=timeout_ms,
        )
    except Exception as exc:
        diag = page.evaluate("""() => ({
          telemetry: document.querySelector('[data-testid="telemetry-bar"]')?.textContent?.trim(),
          runBtnDisabled: document.querySelector('[data-testid="run-btn"]')?.disabled,
          cancelVisible: document.querySelector('#cancel-btn')?.style?.display,
          liveOutcome: window.__chdfDemo.liveOutcome ? { kind: window.__chdfDemo.liveOutcome.kind, error: window.__chdfDemo.liveOutcome.error } : null,
          sameRef: window.__chdfDemo.liveOutcome === window.__chdfE2ePrevLive,
        })""")
        raise RuntimeError(f"run_live_and_wait timed out ({exc}); diag={diag}") from exc
    actual = page.evaluate("() => ({ kind: window.__chdfDemo.liveOutcome?.kind, error: window.__chdfDemo.liveOutcome?.error })")
    assert actual["kind"] == expected_kind, f"Expected liveOutcome.kind={expected_kind!r}, got {actual}"


def main() -> None:
    t_start = time.monotonic()
    ap = argparse.ArgumentParser()
    ap.add_argument("--screenshots", default="", help="Optional directory to save screenshots")
    ap.add_argument(
        "--offline",
        action="store_true",
        help="Run only deterministic zero-external-network checks (skip live play.clickhouse.com queries)",
    )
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

            # 1. Boot on root URL — 0 Playground requests on initial load + 4 phases & 11 steps visible
            page.goto("http://127.0.0.1:4183/", wait_until="networkidle")
            wait_ts_worker(page)
            time.sleep(1.5)  # allow TS worker to warm up
            assert len(play_requests) == 0, f"Expected 0 Playground requests on boot, got {play_requests}"
            telemetry_boot = page.locator('[data-testid="telemetry-bar"]').inner_text()
            print(f"[1] Boot telemetry: {telemetry_boot}")
            assert "uk_price_paid" in telemetry_boot and "30.2M" in telemetry_boot, f"Unexpected boot telemetry: {telemetry_boot}"

            for phase_id, expected_label in [
                ("phase-explore", "Explore & Research"),
                ("phase-declarative", "Declarative"),
                ("phase-publish", "Stamp & Publish"),
                ("phase-packs", "Domain Packs"),
            ]:
                el = page.locator(f'[data-testid="{phase_id}"]')
                assert el.is_visible(), f"Phase divider {phase_id} not visible"
                txt = el.inner_text().strip()
                assert expected_label.lower() in txt.lower(), f"Expected {expected_label!r} in {phase_id}, got {txt!r}"
            for step_num in range(1, 12):
                step_el = page.locator(f'[data-testid="lesson-step-{step_num}"]')
                assert step_el.is_visible(), f"Lesson step {step_num} not visible"
            progress_text = page.locator(".rail-progress").inner_text().strip()
            assert "/ 11" in progress_text, f"Expected '/ 11' rail progress counter, got {progress_text!r}"
            print(f"[1b] Rail phases (4) and steps (1..11) verified, progress: {progress_text}")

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
            page.keyboard.press("Escape")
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
            page.keyboard.press("Escape")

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
            page.keyboard.press("Escape")
            print(f"[2c] Post-agg sortBy(desc(\"\")) completions: {agg_cols}")
            assert any("meanPrice" in x for x in agg_cols), f"Missing meanPrice in post-agg completions: {agg_cols}"
            assert not any("town" in x for x in agg_cols), f"Stale pre-agg column town leaked into completions: {agg_cols}"

            # 2d. Declarative & Stamp globals completion (law.*, createModel, fromRequest, planHash)
            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('law.');
              ed.setCursor(1, 5);
              ed.focus();
              ed.triggerSuggest();
            }""")
            law_members = get_suggest_labels(page)
            page.keyboard.press("Escape")
            print(f"[2d] law. completions: {law_members}")
            for expected in ["unique", "notNull", "causal"]:
                assert expected in law_members, f"Missing law.{expected} in completions: {law_members}"

            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('fromReq');
              ed.setCursor(1, 8);
              ed.focus();
              ed.triggerSuggest();
            }""")
            req_suggest = get_suggest_labels(page)
            page.keyboard.press("Escape")
            assert "fromRequest" in req_suggest, f"Missing fromRequest in completions: {req_suggest}"

            # 2d-ext. Auto-trigger on `"`, macOS Option+Esc (Alt+Escape), clean details, and zero noise
            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.uk_price_paid.filter((r) => r.type.eq())');
              ed.setCursor(1, 50);
              ed.focus();
            }""")
            time.sleep(0.25)
            page.keyboard.type('"')
            auto_enums = get_suggest_labels(page)
            page.keyboard.press("Escape")
            print(f"[2d-auto] Typing '\"' in r.type.eq() auto-opened: {auto_enums}")
            assert "detached" in auto_enums and "semi-detached" in auto_enums, f"Quote auto-trigger failed: {auto_enums}"

            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.uk_price_paid.filter((r) => r.type.eq(""))');
              ed.setCursor(1, 51);
              ed.focus();
            }""")
            time.sleep(0.2)
            page.keyboard.press("Alt+Escape")
            opt_esc_enums = get_suggest_labels(page)
            page.keyboard.press("Escape")
            assert "detached" in opt_esc_enums and "flat" in opt_esc_enums, f"Alt+Escape shortcut failed: {opt_esc_enums}"

            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.uk_price_paid.filter((r) => r.town.eq(""))');
              ed.setCursor(1, 51);
              ed.focus();
              ed.triggerSuggest();
            }""")
            time.sleep(0.5)
            town_items = page.eval_on_selector_all(
                ".monaco-editor .suggest-widget.visible .monaco-list-row .label-name",
                "els => els.map(e => (e.textContent || '').trim()).filter(Boolean)",
            )
            page.keyboard.press("Escape")
            assert len(town_items) == 0, f"Unexpected word/global noise inside open string r.town.eq(''): {town_items}"

            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('');
              ed.setCursor(1, 1);
              ed.focus();
              ed.triggerSuggest();
            }""")
            top_globals = get_suggest_labels(page)
            page.keyboard.press("Escape")
            assert "db" in top_globals[:4] and "conn" in top_globals[:4], f"Expected db/conn at top of global suggest: {top_globals[:8]}"
            assert "AggregateError" not in top_globals and "Atomics" not in top_globals, f"ES2022 noise leaked into globals: {top_globals[:10]}"

            page.evaluate("""() => {
              const ed = window.__chdfDemo.editor;
              ed.setValue('db.default.uk_price_paid.filter((r) => r)');
              ed.setCursor(1, 41);
              ed.focus();
            }""")
            time.sleep(0.2)
            page.keyboard.type(".")
            _ = get_suggest_labels(page)
            first_detail = page.eval_on_selector(
                ".monaco-editor .suggest-widget.visible .monaco-list-row .details-label",
                "el => (el.textContent || '').trim()",
            )
            page.keyboard.press("Escape")
            print(f"[2d-detail] r. first column detail: {first_detail!r}")
            assert "CoreOps<" not in first_detail and "RowExpr<" not in first_detail and first_detail == "String", (
                f"Expected plain ClickHouse type 'String' in completion detail, got: {first_detail!r}"
            )

            # 2e. Strict Monaco TypeScriptWorker check across ALL 11 lessons (starters, solutions, quick actions) & ALL 23 recipes
            ts_report = page.evaluate("""async () => {
              const ed = window.__chdfDemo.editor;
              const results = [];
              const checkOne = async (label, code, expectErr) => {
                ed.setValue(code);
                const diags = await ed.validateCurrent();
                results.push({ label, expectErr, count: diags.length, messages: diags.map(d => `${d.code}:${d.startLineNumber}:${d.startColumn} ${d.message}`) });
              };
              for (const l of window.__chdfDemo.lessons) {
                await checkOne(`lesson-${l.step}:${l.id}:starter`, l.starterCode, false);
                await checkOne(`lesson-${l.step}:${l.id}:solution`, l.solutionCode, false);
                for (const qa of (l.quickActions || [])) {
                  if (qa.code) {
                    await checkOne(`lesson-${l.step}:${l.id}:qa:${qa.id}`, qa.code, qa.id === 'try-invalid-enum');
                  }
                }
              }
              for (const r of window.__chdfDemo.recipes) {
                await checkOne(`recipe:${r.id}`, r.code, false);
              }
              return results;
            }""")
            unexpected_ts = [
                r for r in ts_report
                if (not r["expectErr"] and r["count"] > 0) or (r["expectErr"] and r["count"] == 0)
            ]
            print(f"[2e] Monaco TypeScriptWorker strict check across {len(ts_report)} snippets: {len(unexpected_ts)} unexpected")
            assert len(unexpected_ts) == 0, f"Unexpected Monaco TS diagnostics: {unexpected_ts}"

            # 3. Lesson 1 — Invalid Enum8 "condo" triggers BOTH Monaco TS diagnostic AND offline E-VALUE
            page.locator('[data-testid="lesson-step-1"]').click()
            time.sleep(0.3)
            page.locator('[data-testid="quick-action-try-invalid-enum"]').click()
            page.wait_for_function("() => (window.__chdfDemo.diagnostics || []).length > 0", timeout=15000)
            diags = page.evaluate("() => window.__chdfDemo.diagnostics")
            compile_err = page.evaluate("() => window.__chdfDemo.compileOutcome?.error?.code")
            print(f"[3a] Lesson 1 invalid 'condo' -> TS diags: {len(diags)} ({diags[0]['message'][:80]}), runtime compile: {compile_err}")
            assert compile_err == "E-VALUE", f"Expected E-VALUE, got {compile_err}"
            page.locator('[data-testid="quick-action-use-detached"]').click()
            time.sleep(0.25)
            assert page.evaluate("() => window.__chdfDemo.compileOutcome?.ok === true"), "Lesson 1 detached failed to compile"

            # 3b. What's Available popup (toolbar button + Cmd/Ctrl+K) shows Active Semantic Model, Columns, Tables, Verbs
            page.locator('[data-testid="lesson-step-7"]').click()
            time.sleep(0.3)
            page.locator('[data-testid="available-btn"]').click()
            page.wait_for_selector('[data-testid="available-modal"]:not(.hidden)', timeout=5000)
            avail_text = page.locator('[data-testid="available-modal"]').inner_text()
            avail_lower = avail_text.lower()
            for expected in ["active semantic model", "sales", "volume", "avgprice", "saleyear", "catalog tables", "common verbs"]:
                assert expected in avail_lower, f"Available modal missing {expected!r}: {avail_text[:300]}"
            page.locator('[data-testid="available-search"]').fill("avgPrice")
            time.sleep(0.1)
            filtered_text = page.locator('#available-body').inner_text()
            assert "avgPrice" in filtered_text, f"Available modal search failed for avgPrice: {filtered_text[:200]}"
            page.locator('[data-testid="available-search"]').fill("ewm")
            time.sleep(0.1)
            ewm_text = page.locator('#available-body').inner_text()
            assert "Exponentially weighted moving average" in ewm_text, f"Available modal chdf/guide search failed for ewm: {ewm_text[:200]}"
            page.keyboard.press("Escape")
            time.sleep(0.15)
            assert page.locator('[data-testid="available-modal"]').is_hidden(), "Available modal did not close on Escape"
            print("[3b] What's Available popup (Active Semantic Model, chdf/guide search, Escape) OK")

            # 3c. DevTools Console REPL (`window.chdf`, `db`, `conn`, `help`, `searchDocs`, zero network on offline compile)
            devtools_ok = page.evaluate("""() => {
              const compiled = window.db.default.uk_price_paid
                .filter((r) => r.type.eq("detached"))
                .limit(5)
                .sql();
              const helpTxt = window.help("wavg");
              const hits = window.searchDocs("rolling");
              const model = window.createModel(window.conn, {
                default: { uk_price_paid: { measures: { n: window.count() } } },
              });
              const modSql = window.summarize(model.db.default.uk_price_paid, { by: ["type"], measures: ["n"] }).sql().sql;
              return {
                hasChdf: Boolean(window.chdf && window.chdf.db && window.chdf.conn),
                sqlOk: compiled.sql.includes("uk_price_paid") && compiled.sql.includes("LIMIT 5"),
                helpOk: helpTxt.includes("Weighted average"),
                searchOk: hits.some((h) => h.name === "roll") && hits.some((h) => h.name === "ts.rollingStats"),
                modelOk: modSql.includes("GROUP BY") && modSql.includes("count()"),
              };
            }""")
            assert all(devtools_ok.values()), f"DevTools Console REPL check failed: {devtools_ok}"
            print(f"[3c] DevTools Console REPL (window.chdf, db, conn, help, searchDocs, createModel) OK")
            page.locator('[data-testid="lesson-step-1"]').click()
            time.sleep(0.25)

            if args.offline:
                # 4-offline. Lesson 4 — SQL tab pretty-print (purely offline compile)
                page.locator('[data-testid="lesson-step-4"]').click()
                time.sleep(0.25)
                page.get_by_role("button", name="Fill solution").click()
                time.sleep(0.25)
                assert page.evaluate("() => window.__chdfDemo.compileOutcome?.ok === true"), "Lesson 4 solution failed to compile"
                page.get_by_role("tab", name="SQL").click()
                time.sleep(0.15)
                sql_text = page.locator('[data-testid="sql-code"]').inner_text()
                assert "\n" in sql_text and "FROM" in sql_text and "WHERE" in sql_text, f"SQL not pretty-formatted: {sql_text[:120]}"
                print(f"[4-offline] SQL tab multi-line OK ({len(sql_text.splitlines())} lines)")

                # 5-offline. Lesson 5 — Causal look-ahead violation (`introduce-lookahead` -> shift(-1))
                page.locator('[data-testid="lesson-step-5"]').click()
                time.sleep(0.25)
                assert page.evaluate("() => window.__chdfDemo.compileOutcome?.causal?.ok === true"), "Lesson 5 starter expected causal.ok === true"
                page.locator('[data-testid="quick-action-introduce-lookahead"]').click()
                time.sleep(0.25)
                causal_leak = page.evaluate("() => window.__chdfDemo.compileOutcome?.causal")
                assert causal_leak and causal_leak["ok"] is False, f"Expected causal.ok === false for look-ahead, got {causal_leak}"
                reasons = " | ".join(v["reason"] for v in causal_leak.get("violations", []))
                assert "shift(-1)" in reasons, f"Expected shift(-1) violation reason, got {reasons!r}"
                page.get_by_role("tab", name="Provenance").click()
                time.sleep(0.15)
                prov5_text = page.locator('[data-testid="panel-provenance"]').inner_text()
                assert "shift(-1)" in prov5_text and "not certified" in prov5_text, f"Provenance missing look-ahead violation: {prov5_text[:200]}"
                print(f"[5-offline] Lesson 5 introduce-lookahead caught in Provenance: {reasons}")

                # 8-offline. Lesson 8 — Seal tab manifest & raw-sealed-manifest preview (purely offline)
                page.locator('[data-testid="lesson-step-8"]').click()
                time.sleep(0.25)
                page.get_by_role("tab", name="Seal").click()
                time.sleep(0.2)
                seal8_text = page.locator('[data-testid="panel-seal"]').inner_text()
                stamp8_seal = page.locator('[data-testid="artifact-stamp-seal"]').inner_text()
                assert "planHash" in stamp8_seal and "catalogVersion" in stamp8_seal and "/q/" in stamp8_seal, (
                    f"Seal stamp missing fields: {stamp8_seal!r}"
                )
                assert "chdf/sealed" in seal8_text and "sealVersion" in seal8_text and "sha256" in seal8_text, (
                    f"Seal tab missing manifest/snippet: {seal8_text[:280]}"
                )
                page.locator('[data-testid="quick-action-raw-sealed-manifest"]').click()
                time.sleep(0.2)
                seal8_raw = page.locator('[data-testid="panel-seal"]').inner_text()
                assert "uk_county_report" in seal8_raw and "chdf/sealed" in seal8_raw, (
                    f"raw-sealed-manifest preview missing uk_county_report: {seal8_raw[:240]}"
                )
                print("[8-offline] Lesson 8 Seal tab manifest & raw-sealed-manifest OK")

                # 11-offline. Lesson 11 — Multi-pack macro + futures + qf causal compile (purely offline)
                page.locator('[data-testid="lesson-step-11"]').click()
                time.sleep(0.25)
                step11_off = page.evaluate("() => ({ ok: window.__chdfDemo.compileOutcome?.ok, causal: window.__chdfDemo.compileOutcome?.causal?.ok })")
                assert step11_off["ok"] is True and step11_off["causal"] is True, f"Lesson 11 offline causal compile failed: {step11_off}"
                print(f"[11-offline] Lesson 11 macro + futures + qf causal compile OK: {step11_off}")
                assert len(play_requests) == 0, f"Expected 0 Playground requests in --offline mode, got {play_requests}"
            else:
                # 4. Lesson 2 — Live Playground execution (uk_price_paid 30.2M rows)
                page.locator('[data-testid="lesson-step-2"]').click()
                time.sleep(0.3)
                page.get_by_role("button", name="Fill solution").click()
                time.sleep(0.3)
                run_live_and_wait(page, "table")
                tel2 = page.locator('[data-testid="telemetry-bar"]').inner_text()
                print(f"[4] Lesson 2 live telemetry: {tel2}")
                assert "rows" in tel2 and "ms" in tel2 and "complete" in tel2, f"Unexpected Lesson 2 telemetry: {tel2}"

                # 5. Lesson 3 — Safe Discovery & Local (values, describe, county-for-local)
                page.locator('[data-testid="lesson-step-3"]').click()
                time.sleep(0.3)
                run_live_and_wait(page, "values")
                print(f"[5a] Lesson 3 values('town') live telemetry: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")
                page.locator('[data-testid="quick-action-use-describe"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "profile")
                print(f"[5b] Lesson 3 describe() live telemetry: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")
                page.locator('[data-testid="quick-action-county-for-local"]').click()
                time.sleep(0.25)
                assert page.evaluate("() => window.__chdfDemo.compileOutcome?.ok === true"), "Lesson 3 county-for-local failed to compile"
                print("[5c] Lesson 3 county-for-local compiled OK")

                # 6. Lesson 4 — Budget Guard on 11.2B rows (E-BUDGET), then leading-key prune + SQL/Console/Seal/Local Mode
                page.locator('[data-testid="lesson-step-4"]').click()
                time.sleep(0.3)
                run_live_and_wait(page, "error")
                tel4_stop = page.locator('[data-testid="telemetry-bar"]').inner_text()
                err4 = page.evaluate("() => window.__chdfDemo.liveOutcome.error.code")
                print(f"[6a] Lesson 4 budget stop ({err4}): {tel4_stop}")
                assert err4 == "E-BUDGET", f"Expected E-BUDGET, got {err4}"
                assert "stopped before scan" in tel4_stop, f"Unexpected budget telemetry: {tel4_stop}"

                page.get_by_role("button", name="Fill solution").click()
                time.sleep(0.35)
                run_live_and_wait(page, "table")
                tel4_ok = page.locator('[data-testid="telemetry-bar"]').inner_text()
                print(f"[6b] Lesson 4 pruned live telemetry: {tel4_ok}")
                assert "pruned" in tel4_ok and "11.2B" in tel4_ok and "ms" in tel4_ok, f"Unexpected pruned telemetry: {tel4_ok}"
                if args.screenshots:
                    page.screenshot(path=os.path.join(args.screenshots, "02_lesson4_pruned_results.png"))

                page.get_by_role("tab", name="SQL").click()
                time.sleep(0.2)
                sql_text = page.locator('[data-testid="sql-code"]').inner_text()
                assert "\n" in sql_text and "FROM" in sql_text and "WHERE" in sql_text, f"SQL not pretty-formatted: {sql_text[:120]}"
                print(f"[6c] SQL tab multi-line OK ({len(sql_text.splitlines())} lines)")
                if args.screenshots:
                    page.screenshot(path=os.path.join(args.screenshots, "03_sql_map_tab.png"))

                page.get_by_role("tab", name="Console").click()
                time.sleep(0.2)
                console_text = page.locator('[data-testid="panel-console"]').inner_text()
                assert "rows ×" in console_text, f"Console table preview missing: {console_text[:160]}"
                print("[6d] Console tab preview OK")

                page.get_by_role("tab", name="Results").click()
                time.sleep(0.2)
                assert page.locator(".header-sparkline").count() == 1, "Expected 1 chronological sparkline on Lesson 4 annual stars"
                local_bar = page.locator('[data-testid="local-bar"]')
                assert local_bar.is_visible(), "Expected local-bar to be visible after table result"
                assert not local_bar.locator("#local-sort-dir").is_visible(), "Expected local sort dir hidden on Query order"
                assert not local_bar.locator("#local-reset-btn").is_visible(), "Expected local Reset hidden before local transform"
                local_bar.locator("select").nth(2).select_option("stars")
                time.sleep(0.25)
                assert local_bar.locator("#local-sort-dir").is_visible(), "Expected local sort dir visible after picking sort column"
                assert local_bar.locator("#local-reset-btn").is_visible(), "Expected local Reset visible after picking sort column"
                tel_local = page.locator('[data-testid="telemetry-bar"]').inner_text()
                print(f"[6e] Local Mode telemetry: {tel_local}")
                assert "local" in tel_local and "0 B network" in tel_local, f"Unexpected local telemetry: {tel_local}"
                local_bar.locator("#local-reset-btn").click()
                time.sleep(0.2)
                tel_restored = page.locator('[data-testid="telemetry-bar"]').inner_text()
                assert "play.clickhouse.com" in tel_restored, f"Expected Reset to restore query telemetry, got: {tel_restored}"

                # 7. Lesson 5 — Causal Research (ts.rollingStats live + introduce-lookahead shift(-1) violation)
                page.locator('[data-testid="lesson-step-5"]').click()
                time.sleep(0.3)
                assert page.evaluate("() => window.__chdfDemo.compileOutcome?.causal?.ok === true"), "Lesson 5 starter expected causal.ok === true"
                run_live_and_wait(page, "table")
                print(f"[7a] Lesson 5 AAPL 30d rolling live telemetry: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")

                page.locator('[data-testid="quick-action-introduce-lookahead"]').click()
                time.sleep(0.3)
                causal_leak = page.evaluate("() => window.__chdfDemo.compileOutcome?.causal")
                assert causal_leak and causal_leak["ok"] is False, f"Expected causal.ok === false for look-ahead, got {causal_leak}"
                reasons = " | ".join(v["reason"] for v in causal_leak.get("violations", []))
                assert "shift(-1)" in reasons, f"Expected shift(-1) violation reason, got {reasons!r}"
                page.get_by_role("tab", name="Provenance").click()
                time.sleep(0.2)
                prov5_text = page.locator('[data-testid="panel-provenance"]').inner_text()
                assert "shift(-1)" in prov5_text and "not certified" in prov5_text, f"Provenance missing look-ahead violation: {prov5_text[:200]}"
                print(f"[7b] Lesson 5 introduce-lookahead caught in Provenance: {reasons}")

                # 8. Lesson 6 — Typed Contracts & Injection Immunity (L8, S26)
                page.locator('[data-testid="lesson-step-6"]').click()
                time.sleep(0.3)
                page.locator('[data-testid="quick-action-sqli-test"]').click()
                time.sleep(0.25)
                sql6_sqli = page.evaluate("() => window.__chdfDemo.compileOutcome?.rawSql || ''")
                assert "{repo:String}" in sql6_sqli and "DROP TABLE" not in sql6_sqli, f"SQLi leaked into SQL: {sql6_sqli}"
                page.locator('[data-testid="quick-action-reset-params"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                print(f"[8] Lesson 6 typed params live telemetry: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")

                # 9. Lesson 7 — Declarative Semantic Model (createModel + summarize, safe-ratio-rollup, fromRequest)
                page.locator('[data-testid="lesson-step-7"]').click()
                time.sleep(0.35)
                run_live_and_wait(page, "table")
                cols7a = page.evaluate("() => (window.__chdfDemo.liveOutcome.columns || []).map(c => c.name)")
                print(f"[9a] Lesson 7 createModel+summarize live columns={cols7a}: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")
                for expected in ["saleYear", "type", "sales", "volume", "avgPrice"]:
                    assert expected in cols7a, f"Missing column {expected} in Lesson 7 summarize result: {cols7a}"
                align_deltas = page.evaluate("""() => {
                  const ths = Array.from(document.querySelectorAll('#panel-results .data-table thead th'));
                  const tds = Array.from(document.querySelectorAll('#panel-results .data-table tbody tr:first-child td'));
                  const out = [];
                  for (let i = 0; i < ths.length; i++) {
                    const th = ths[i];
                    if (!th.classList.contains('has-bar')) continue;
                    const thName = th.querySelector('.th-name');
                    const numVal = tds[i]?.querySelector('.cell-num-val');
                    if (thName && numVal) {
                      const d = Math.abs(thName.getBoundingClientRect().right - numVal.getBoundingClientRect().right);
                      out.push({ col: (thName.textContent || '').trim(), deltaPx: Number(d.toFixed(1)) });
                    }
                  }
                  return out;
                }""")
                print(f"[9a-align] Lesson 7 barred header alignment deltas: {align_deltas}")
                assert len(align_deltas) == 3, f"Expected 3 barred headers on Lesson 7, got {align_deltas}"
                assert all(item["deltaPx"] <= 2.0 for item in align_deltas), f"Barred column header misaligned with digits: {align_deltas}"
                if args.screenshots:
                    page.screenshot(path=os.path.join(args.screenshots, "04_lesson7_declarative_model.png"))

                page.locator('[data-testid="quick-action-safe-ratio-rollup"]').click()
                time.sleep(0.3)
                sql7b = page.evaluate("() => window.__chdfDemo.compileOutcome?.rawSql || ''")
                assert "sum(" in sql7b and "/" in sql7b, f"Expected Σvolume / Σsales ratio rollup SQL, got: {sql7b}"
                run_live_and_wait(page, "table")
                cols7b = page.evaluate("() => (window.__chdfDemo.liveOutcome.columns || []).map(c => c.name)")
                print(f"[9b] Lesson 7 safe-ratio-rollup live columns={cols7b}: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")
                for expected in ["type", "sales", "volume", "avgPrice"]:
                    assert expected in cols7b, f"Missing column {expected} in safe-ratio-rollup result: {cols7b}"

                page.locator('[data-testid="quick-action-governed-request"]').click()
                time.sleep(0.3)
                run_live_and_wait(page, "table")
                cols7c = page.evaluate("() => (window.__chdfDemo.liveOutcome.columns || []).map(c => c.name)")
                print(f"[9c] Lesson 7 governed-request (fromRequest) live columns={cols7c}: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")
                for expected in ["type", "sales", "avgPrice"]:
                    assert expected in cols7c, f"Missing column {expected} in governed-request result: {cols7c}"

                # 10. Lesson 8 — Stamp, Prove Laws & Seal for Production
                page.locator('[data-testid="lesson-step-8"]').click()
                time.sleep(0.35)
                run_live_and_wait(page, "table")
                print(f"[10a] Lesson 8 stamped county model live telemetry: {page.locator('[data-testid=\"telemetry-bar\"]').inner_text()}")

                page.get_by_role("tab", name="Provenance").click()
                time.sleep(0.25)
                prov8_text = page.locator('[data-testid="panel-provenance"]').inner_text()
                stamp8_prov = page.locator('[data-testid="artifact-stamp-provenance"]').inner_text()
                assert "planHash" in stamp8_prov and "catalogVersion" in stamp8_prov and "0.5.0" in stamp8_prov, (
                    f"Provenance stamp missing fields: {stamp8_prov!r}"
                )
                assert "2 laws proved" in stamp8_prov and "proved" in prov8_text, (
                    f"Provenance missing proved laws: {prov8_text[:280]}"
                )
                assert "law.unique" in prov8_text and "law.notNull" in prov8_text, (
                    f"Provenance ledger missing law details: {prov8_text[:280]}"
                )
                assert page.locator('[data-testid="artifact-stamp-provenance"] [data-copy-ir-permalink]').is_visible(), (
                    "Copy IR Permalink button missing in Provenance"
                )
                print(f"[10b] Lesson 8 Provenance stamp & proved laws OK: {stamp8_prov.replace(chr(10), ' ')}")

                page.get_by_role("tab", name="Seal").click()
                time.sleep(0.25)
                seal8_text = page.locator('[data-testid="panel-seal"]').inner_text()
                stamp8_seal = page.locator('[data-testid="artifact-stamp-seal"]').inner_text()
                assert "planHash" in stamp8_seal and "catalogVersion" in stamp8_seal and "/q/" in stamp8_seal, (
                    f"Seal stamp missing fields: {stamp8_seal!r}"
                )
                assert "chdf/sealed" in seal8_text and "sealVersion" in seal8_text and "sha256" in seal8_text, (
                    f"Seal tab missing manifest/snippet: {seal8_text[:280]}"
                )
                print(f"[10c] Lesson 8 Seal tab manifest & snippet OK")
                if args.screenshots:
                    page.screenshot(path=os.path.join(args.screenshots, "05_lesson8_stamp_and_seal.png"))

                page.locator('[data-testid="quick-action-raw-sealed-manifest"]').click()
                time.sleep(0.25)
                seal8_raw = page.locator('[data-testid="panel-seal"]').inner_text()
                assert "uk_county_report" in seal8_raw and "chdf/sealed" in seal8_raw, (
                    f"raw-sealed-manifest preview missing uk_county_report: {seal8_raw[:240]}"
                )
                print("[10d] Lesson 8 raw-sealed-manifest preview OK")

                # 10e. DevTools Console live query execution (`await db...collect()` & `toLocal(chdf.lastTable)`)
                devtools_live = page.evaluate("""async () => {
                  const tbl = await window.db.default.uk_price_paid
                    .filter((r) => r.type.eq("detached"))
                    .select("date", "town", "price")
                    .limit(3)
                    .collect();
                  const localCount = window.toLocal(window.chdf.lastTable).collect().numRows;
                  return { liveRows: tbl.numRows, localCount };
                }""")
                assert devtools_live["liveRows"] == 3 and devtools_live["localCount"] > 0, (
                    f"DevTools Console live execution failed: {devtools_live}"
                )
                print(f"[10e] DevTools Console live query & chdf.lastTable OK ({devtools_live})")

                # 10f. Lesson 9 — Quantitative Finance pack (`qf`: realizedVol, parkinsonVol, drawdown, bsGreeks, vrp)
                page.locator('[data-testid="lesson-step-9"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                qf_stock_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                assert "rv21" in qf_stock_cols and "pk21" in qf_stock_cols and "drawdown" in qf_stock_cols, (
                    f"Lesson 9 qf stock missing vol/drawdown cols: {qf_stock_cols}"
                )
                print(f"[10f] Lesson 9 qf stock vol & drawdown live OK: {qf_stock_cols}")

                page.locator('[data-testid="quick-action-qf-bs-greeks-vrp"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                qf_opt_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                assert "callPrice" in qf_opt_cols and "delta" in qf_opt_cols and "vrpVolSpread" in qf_opt_cols, (
                    f"Lesson 9 qf Greeks/VRP missing cols: {qf_opt_cols}"
                )
                print(f"[10g] Lesson 9 qf Black-Scholes Greeks & VRP live OK: {qf_opt_cols}")

                # 10h. Lesson 10 — OpenTelemetry pack (`otel`: redMetrics, serviceDependencies, sloSummary)
                page.locator('[data-testid="lesson-step-10"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                otel_red_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                assert "ServiceName" in otel_red_cols and "requests" in otel_red_cols and "p95_ms" in otel_red_cols, (
                    f"Lesson 10 otel RED missing cols: {otel_red_cols}"
                )
                print(f"[10h] Lesson 10 otel RED metrics live OK: {otel_red_cols}")

                page.locator('[data-testid="quick-action-otel-service-deps"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                otel_dep_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                assert "caller" in otel_dep_cols and "callee" in otel_dep_cols and "calls" in otel_dep_cols, (
                    f"Lesson 10 otel serviceDependencies missing cols: {otel_dep_cols}"
                )
                print(f"[10i] Lesson 10 otel service dependency map live OK: {otel_dep_cols}")

                # 10j. Lesson 11 — Multi-pack macro + futures + qf causal backtest + FX/stressGrid live
                page.locator('[data-testid="lesson-step-11"]').click()
                time.sleep(0.25)
                assert page.evaluate("() => window.__chdfDemo.compileOutcome?.causal?.ok === true"), "Lesson 11 expected causal.ok === true"
                run_live_and_wait(page, "table")
                mp_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                for expected in ["date", "root", "contract", "roll_flag", "published_at", "regime", "ret_pct", "idx", "wt"]:
                    assert expected in mp_cols, f"Lesson 11 multi-pack missing col {expected}: {mp_cols}"
                print(f"[10j] Lesson 11 macro + futures + qf causal backtest live OK: {mp_cols}")

                page.locator('[data-testid="quick-action-mp-fx-stress-grid"]').click()
                time.sleep(0.25)
                run_live_and_wait(page, "table")
                fx_cols = page.evaluate("() => (window.__chdfDemo.liveOutcome?.columns || []).map(c => c.name)")
                for expected in ["scenario", "rate_pnl", "credit_pnl", "equity_pnl", "fx_pnl", "total_pnl"]:
                    assert expected in fx_cols, f"Lesson 11 FX + stressGrid missing col {expected}: {fx_cols}"
                print(f"[10k] Lesson 11 macro.convertCurrency + qf.stressGrid live OK: {fx_cols}")

            assert len(console_errors) == 0, f"Console errors on root: {console_errors}"
            assert len(page_errors) == 0, f"Page errors on root: {page_errors}"
            assert len(failed_local) == 0, f"HTTP >=400 local asset failures: {failed_local}"

            # 11. GitHub Pages subpath simulation (/chdf/)
            sub_page = context.new_page()
            sub_errors: list[str] = []
            sub_failed: list[str] = []
            sub_play_requests: list[str] = []
            sub_page.on("console", lambda m: sub_errors.append(m.text) if m.type == "error" else None)
            sub_page.on("pageerror", lambda e: sub_errors.append(str(e)))
            sub_page.on("request", lambda req: sub_play_requests.append(req.url) if "play.clickhouse.com" in req.url else None)
            sub_page.on("response", lambda r: sub_failed.append(f"{r.status} {r.url}") if "127.0.0.1" in r.url and r.status >= 400 else None)

            sub_page.goto("http://127.0.0.1:4184/chdf/", wait_until="networkidle")
            wait_ts_worker(sub_page)
            sub_page.locator('[data-testid="lesson-step-7"]').click()
            time.sleep(0.25)
            if args.offline:
                assert sub_page.evaluate("() => window.__chdfDemo.compileOutcome?.ok === true"), "Lesson 7 failed to compile under /chdf/"
                assert len(sub_play_requests) == 0, f"Expected 0 Playground requests under /chdf/ in --offline mode, got {sub_play_requests}"
                print("[11-offline] GitHub Pages subpath /chdf/ assets & offline compile OK (0 Playground requests)")

                # 11b. #540 deep links (#lesson=, #code=, #plan= Safe Mode isolation) and UX toolbar controls
                import base64
                # Verify toolbar Share, Explain, Download .sql, and Local Database / Test Connection controls
                assert sub_page.locator('[data-testid="share-btn"]').count() == 1, "Missing topbar Share button"
                assert sub_page.locator('[data-testid="explain-btn"]').count() == 1, "Missing Explain button"
                assert sub_page.locator('[data-testid="download-sql-btn"]').count() == 1, "Missing Download .sql button"
                assert sub_page.locator('#local-db-input').count() == 1, "Missing Local Database input"
                assert sub_page.locator('#local-test-btn').count() == 1, "Missing Local Test Connection button"

                # Load curated #lesson=bitemporal-finance-showcase deep link
                sub_page.goto("http://127.0.0.1:4184/chdf/#lesson=bitemporal-finance-showcase", wait_until="networkidle")
                wait_ts_worker(sub_page)
                time.sleep(0.3)
                lesson_sql = sub_page.evaluate("() => window.__chdfDemo.compileOutcome?.ok ? window.__chdfDemo.compileOutcome.sql : ''")
                assert "argMax" in lesson_sql and "argMin" in lesson_sql and "replaceRegexp" in lesson_sql, (
                    f"#lesson=bitemporal-finance-showcase failed to compile expected SQL: {lesson_sql[:200]}"
                )

                # Load shareable #code=<base64url> permalink (offline, 0 network, no auto-execute)
                sample_code = 'const t0 = tableRef("m", "p", { k: t.String, x: t.Float64 });\nt0.select((r) => ({ k: r.k, y: r.x.clamp(0, 100) }));'
                token = base64.urlsafe_b64encode(sample_code.encode("utf-8")).decode("ascii").rstrip("=")
                sub_page.goto(f"http://127.0.0.1:4184/chdf/#code={token}", wait_until="networkidle")
                wait_ts_worker(sub_page)
                time.sleep(0.3)
                code_ok = sub_page.evaluate("() => ({ ok: window.__chdfDemo.compileOutcome?.ok, live: !!window.__chdfDemo.liveOutcome, val: window.__chdfDemo.editor.getValue() })")
                assert code_ok["ok"] is True and code_ok["live"] is False and "clamp(0, 100)" in code_ok["val"], f"#code= failed: {code_ok}"

                # Verify #plan= remains strictly locked in Safe Mode (L11)
                bad_plan_token = base64.urlsafe_b64encode(b'{"notAPlan":true}').decode("ascii").rstrip("=")
                sub_page.goto(f"http://127.0.0.1:4184/chdf/#plan={bad_plan_token}", wait_until="networkidle")
                time.sleep(0.25)
                safe_state = sub_page.evaluate("() => ({ ok: window.__chdfDemo.compileOutcome?.ok, tel: document.querySelector('[data-testid=\"telemetry-bar\"]')?.textContent || '' })")
                assert safe_state["ok"] is False and "Safe Mode" in safe_state["tel"], f"#plan= must stay locked to Safe Mode: {safe_state}"
                assert len(sub_play_requests) == 0, f"Expected 0 Playground requests across #540 deep links, got {sub_play_requests}"
                print("[11b-offline] #540 #lesson=, #code=, #plan= Safe Mode isolation, and UX controls OK")
            else:
                run_live_and_wait(sub_page, "table")
                sub_tel = sub_page.locator('[data-testid="telemetry-bar"]').inner_text()
                print(f"[11] GitHub Pages subpath /chdf/ live telemetry: {sub_tel}")
            assert len(sub_errors) == 0, f"Errors on /chdf/: {sub_errors}"
            assert len(sub_failed) == 0, f"404/failed assets on /chdf/: {sub_failed}"

            browser.close()
            elapsed = time.monotonic() - t_start
            mode = "OFFLINE E2E" if args.offline else "E2E"
            print(f"\nALL {mode} CHECKS PASSED (0 console errors, 0 page errors, 0 asset failures) in {elapsed:.1f}s!")
    finally:
        srv_root.terminate()
        srv_sub.terminate()
        srv_root.wait(timeout=5)
        srv_sub.wait(timeout=5)


if __name__ == "__main__":
    main()
