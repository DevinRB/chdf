# 0012: The guide is generated on each call from the data files, and this is its size

2026-11-26 · accepted · issue #37

**Context.** Spec §3.2 asks for a guide to the whole DSL that a person or a model reads in one pass, and §14 says it is generated from the data files. Open question O-19 asks whether it can be complete and still fit one reading, to be settled at M4. This record holds the first measurement for that question. It does not answer it, and the spec is unchanged.

**Decision.**

- `guide()` lives in `src/guide.ts` and renders its text on each call from `spec/data/verbs.json`, `types.json`, `rules.json` and `errors.json`, imported as JSON. No sentence about the DSL is written in `src/`.
- The laws and rules had no data file. `spec/data/rules.json` is generated from `LAWS.md` by `node tools/data.ts --write`, and the `xref` gate fails when the two differ. `LAWS.md` stays the authority; the file is a copy the bundle can import, not a fifth normative file of §14.
- `reductions.json` is not rendered: none of its 300 cells is established, so it has nothing to tell a reader yet (issue A9).
- `guide()` is pure: it returns the text and prints nothing. `npm run guide` prints it until the `chdf` command exists.
- The contracts export `guide` from the one entry point, so it is exported from `src/index.ts`. Its data is reached only through it, and a bundler drops both for an importer that does not use it.

**Evidence.** `npm run guide -- --size`, on this commit:

| | |
| :-- | --: |
| Characters | 17,472 |
| Tokens, estimated at four characters each (no tokenizer run) | about 4,370 |
| The text, gzip | 6,717 B |
| Core entry point with `guide()`, gzip, as the `size` gate bundles it | 20,964 B |
| The same for an importer of every export but `guide` | 14,680 B |
| What `guide()` costs the core | 6,284 B |
| Of that, `types.json`, whose promotion tables the guide does not read | about 1,460 B |

Rendering from the JSON is cheaper than shipping the rendered text: `errors.json` is already in the core for `ChdfError`, and the text alone gzips to more than the whole cost. `test/guide.test.ts` pins the characters, the gzip size and the cost within a tenth, and proves that an edit to any of the four files changes the text.

**Consequences.**

- The `size` gate now reports 21.0 kB of 30: the guide is a fifth of the core's budget at about a third of the surface built. If core nears its target, the guide is the first candidate for an entry point of its own, which the contracts would have to say (§3.2: "a miss forces an explicit scope or split decision").
- For O-19: at about 4,400 tokens the text fits one reading with room to spare, and it is not complete. It has no signatures, no example chain, no terminals, parameters or options, and it describes what is specified, not what this version has built. Those are not in any data file. Completing the guide means completing the data, and its size at M4 is the number O-19 wants.
- §3.4 lists `guide` among the functions with an output effect; the contracts say only that it returns the text. Here it returns and does not print. If the console should print as well, that is a change to this record.
