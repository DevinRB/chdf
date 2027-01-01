// Minimal dynamic-import entrypoint for snapshot-less `connect()` introspection (decision 0234).
// Exporting only `STATEMENTS` and `snapshotOf` allows bundlers (esbuild, Rollup) to tree-shake
// unused `src/pull.ts` exports (`typesOf`, `typesDirOf`, `buildPullQueries`, `createModel` edges)
// out of both the lazy chunk and shared static chunks when `src/connect.ts` loads introspection on demand.
export { FUNCTIONS_WITH_SIGNATURE_SQL, STATEMENTS, snapshotOf } from "./pull.ts";
