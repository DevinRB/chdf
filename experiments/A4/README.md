# A4: the builder surface in two browsers and Node

Issue #26, milestone M1A. Not an experiment with a hypothesis: the record of a run the issue asks for.

**The claim.** "The L1 and L2 fixtures pass in two browsers and Node." L10 was run with them, since the same file holds all three.

**The answer.** They pass in Node 22, Chromium 158 and Firefox 161, on the library as one bundle.

| Runtime | Plans built | L1 | L2 | L10 | Controls caught | Not replaceable |
| :-- | --: | :-- | :-- | :-- | --: | :-- |
| Node v22.23.5 (V8 12.4.254.21-node.57) | 112 | pass | pass | pass | 9 of 9 | none |
| Chromium 158.0.8127.36, headless | 112 | pass | pass | pass | 9 of 9 | none |
| Firefox 161.0, headless, over its remote debugging protocol | 112 | pass | pass | pass | 9 of 9 | none |

`results/browsers.json` is the run, and `results/browsers.md` the table as the script printed it. Run on 2026-11-26, on the commit that added this directory.

## This is a recorded run, not a gate

`npm run gates` does not run a browser, and CI has none. What holds the three laws on every commit is the same fixtures in Node: `test/builders.test.ts`, under `node:test`, and once more in a child process with the forbidden globals deleted before the library loads. What this directory adds is that nothing in them depends on V8 or on Node: the bundle a browser gets builds the same 112 plans in SpiderMonkey, and its namespaces are what L2 says there too.

Run it again when the builders or the namespaces change, and commit what it writes:

```
npm run browsers -- --record
```

A runtime that is absent is skipped, and the table says so; a skipped runtime is not a pass.

## What is run

`tools/browsers.ts` bundles `test/builders.ts` with esbuild into one script (136 kB, not minified) and evaluates it in each runtime. In the browsers the page is served from `127.0.0.1` by the script, so that it has an origin and storage exists to be taken away. The script leaves one function on the global object, which runs:

- **L1.** Every plan of `dogfood/uses.ts` (one real call of every built member) and of `more` in `test/builders.ts` (every option of the verbs issue #26 built), and everything a chain passes through that is not a frame: a grouping, a resampling, a column, a reduction, a placeholder, a law, a type. None has a `then`, awaiting each yields it, and `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` were not called while they were built.
- **L2.** The namespace of every one of those frames, and the two rows a join hands its callback: frozen, no prototype, own data properties only, exactly the columns, and no verb or accessor name that is not a column. A table whose columns are named `then`, `constructor`, `__proto__`, `c`, `filter`, `join`, `is` and `2024`. That a verb which keeps the schema keeps the namespace by identity, and one that changes it shares every expression it did not change. And that the order of the columns through every verb is `cols` and not the keys of `c`, on a table whose integer-like column is not first, which is where the two differ in all three runtimes (experiment E1).
- **L10.** The same plans built, loaded back, hashed and compiled with `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, the timers, `requestAnimationFrame`, `localStorage`, `sessionStorage`, `indexedDB`, `caches`, `Math.random`, `performance.now`, `crypto.getRandomValues`, `Date.now` and a `Date` made from nothing each replaced by something that records the touch and throws. Then nine controls, each a builder that needs one of them: every control has to be caught, or the check could not have seen a builder that needs it. "Not replaceable" lists names a runtime would not let the check replace; there were none.

## Machine

| | |
| :-- | :-- |
| System | Ubuntu 24.04 in a shared cloud container, Linux 6.18, x64, 4 logical cores |
| Node | v22.23.5 |
| Chromium | 158.0.8127.36, headless shell, driven by Playwright, looked up on the machine |
| Firefox | 161.0, Mozilla's release build, headless, driven over its remote debugging protocol by `experiments/E1/rdp.mjs` |
| esbuild | 0.28.2 |

Neither browser is a dependency of the repository. Firefox is the build experiment E1 names, fetched again and kept out of git:

```
https://download-installer.cdn.mozilla.net/pub/firefox/releases/161.0/linux-x86_64/en-US/firefox-161.0.tar.xz
sha256 3e9b1e5132d7b53b1ad968c7300281e90e6a0ef57d0656b1516202d686d25733
CHDF_FIREFOX=/path/to/firefox/firefox npm run browsers
```

Nothing here says anything about Safari, or about a phone.
