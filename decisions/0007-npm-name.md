# 0007: The npm name is held by a real release, not a reservation

2026-11-25 · accepted · issue #61 · replaces one sentence of 0002

**Context.** Decision 0002 said the name `chdf` should be reserved on npm before the repository is public. npm has no reservation. Names go to whoever publishes first, and npm's dispute policy counts a package published only to hold a name as squatting: it breaks the Terms of Use, and such a package can be removed or transferred. Anything published to npm is also public, whatever the visibility of the repository it came from.

**Decision.** No placeholder is published. The name is held by the first real release: one that compiles queries and says what works. That release goes out when the project has a licence and the owner has decided its source may be public (issues #8, #11, then #9). It is published from an npm account the owner controls, with two-factor authentication, and every later release comes from CI by trusted publishing.

**Evidence.** <https://docs.npmjs.com/policies/disputes>, read 2026-11-25. `npm view chdf` answered 404 the same day.

**Consequences.** Until that release, anyone may take the name. If that happens, the package is published under a scope the owner controls and the import changes with it; the command, the error class and the reserved prefix `_chdf_` do not depend on npm and stay. The rest of 0002 stands.
