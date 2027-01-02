// The normative data files of spec §14, under spec/data/, and what each must
// agree with. The cross-reference gate (tools/xref.ts) runs every check here.
//
//   errors.json      transcribed from spec §13: each code, when it is raised, its fix (decision 0027)
//   verbs.json       transcribed from spec §5.2 and §8.1: one row per verb
//   reductions.json  the cells of spec §5.3, generated from the contracts; none established yet
//   types.json       the operator and promotion table of spec §6.1, generated from the contracts,
//                    and the run on a server that held the library to it, cell by cell
//   functions.json   each built-in of spec §5.1: its receivers, arguments, options and result type,
//                    generated from the contracts (`Builtin` and the accessors), and nothing about SQL
//   rules.json       the statements of L1–L15 and S1–S27, generated from LAWS.md, for the guide (§3.2)
//   fixes.json       each code's fix and nothing else, generated from errors.json: the slice the core
//                    entry point imports, so that it does not carry what only the guide renders (decision 0022)
//
// The checks are functions of text, so a test can hand them a disagreement.
//
// usage: node tools/data.ts            the checks alone
//        node tools/data.ts --write    regenerate reductions.json (keeping established cells), types.json, functions.json, rules.json and fixes.json,
//                                      and walk the type table on the embedded engine to cite the run

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "ts-floor";
import { takes } from "./surface.ts";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const all = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((m) => m[1] ?? m[0]);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- Reading the spec -------------------------------------------------------

/** The lines of one numbered section, up to the next heading. */
export function section(spec: string, number: string): string[] {
  const lines = spec.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^#{2,3} ${number.replace(".", "\\.")}[. ]`).test(line));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{2,3} /.test(line));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The body rows of every table in a section, as trimmed cells. */
export function rows(spec: string, number: string): string[][] {
  const out: string[][] = [];
  let header = true;
  for (const line of section(spec, number)) {
    if (!line.startsWith("|")) header = true; // the next table starts with its own header
    else if (/^\|\s*:?-+/.test(line)) header = false;
    else if (!header) out.push(line.slice(1, line.lastIndexOf("|")).split(/(?<!\\)\|/).map((cell) => cell.trim()));
  }
  return out;
}

/** The names a cell lists in backticks. */
const named = (cell: string): string[] => all(cell, /`([^`]+)`/g);
/** A cell of prose as the text it renders: a backslash before punctuation is Markdown's escape. */
const plain = (cell: string): string => cell.replace(/\\([!-/:-@[-`{-~])/g, "$1");
const union = (contracts: string, name: string): string => new RegExp(`export type ${name} =([\\s\\S]*?);\\n`).exec(contracts)?.[1] ?? "";

// ---- errors.json (§13) ------------------------------------------------------

export interface ErrorsFile {
  readonly codes: Readonly<Record<string, { readonly when: string; readonly fix: string }>>;
}

/**
 * The Fix cell of a row of §13, by code. A row of one code holds its fix. A row
 * of several shares the "Raised when" and gives each code its own fix, one to a
 * line of the cell, as "`E-NAME`: its fix<br>`E-DUPCOL`: its fix".
 */
function fixesOf(codes: readonly string[], cell: string, problems: string[]): Map<string, string> {
  const fixes = new Map<string, string>();
  if (codes.length === 1) return fixes.set(codes[0]!, plain(cell));
  for (const part of cell.split("<br>")) {
    const [, code, fix] = /^`([^`]+)`: (.*)$/.exec(part.trim()) ?? [];
    if (code === undefined || fix === undefined) problems.push(`spec §13: in the row of ${codes.join(", ")}, the fix ${JSON.stringify(part.trim())} does not name its code`);
    else if (!codes.includes(code) || fixes.has(code)) problems.push(`spec §13: the row of ${codes.join(", ")} gives a fix for ${code}${fixes.has(code) ? " twice" : ", which is not a code of the row"}`);
    else fixes.set(code, plain(fix));
  }
  return fixes;
}

/** Each code is a code of the contracts and of §13, in that order, with the row's text and the row's fix for it. */
export function errorsProblems(spec: string, contracts: string, file: ErrorsFile): string[] {
  const problems: string[] = [];
  const table = new Map<string, string>();
  const fixes = new Map<string, string>();
  for (const [cell = "", when = "", fix = ""] of rows(spec, "13")) {
    const codes = named(cell);
    for (const code of codes) table.set(code, when);
    for (const [code, text] of fixesOf(codes, fix, problems)) fixes.set(code, text);
  }
  const inContracts = [...all(union(contracts, "ErrorCode"), /"(E-[A-Z-]+)"/g), ...all(union(contracts, "AdvisoryCode"), /"(A-[A-Z-]+)"/g)];
  const inFile = Object.keys(file.codes);
  for (const code of table.keys()) if (!(code in file.codes)) problems.push(`errors.json: no entry for ${code}, which spec §13 lists`);
  for (const code of inContracts) if (!table.has(code)) problems.push(`spec §13: no row for ${code}, which the contracts list`);
  for (const [code, entry] of Object.entries(file.codes)) {
    if (!table.has(code)) problems.push(`errors.json: ${code} is not in the tables of spec §13`);
    else if (entry.when !== table.get(code)) problems.push(`errors.json: ${code} is raised when ${JSON.stringify(entry.when)}, and spec §13 says ${JSON.stringify(table.get(code))}`);
    if (!inContracts.includes(code)) problems.push(`errors.json: ${code} is not a code in the contracts`);
    if (typeof entry.fix !== "string" || !/\S.*\.$/.test(entry.fix)) problems.push(`errors.json: ${code} needs a fix, as a sentence`);
    if (table.has(code) && !fixes.has(code)) problems.push(`spec §13: no fix for ${code}`);
    else if (fixes.has(code) && entry.fix !== fixes.get(code)) problems.push(`errors.json: the fix of ${code} is ${JSON.stringify(entry.fix)}, and spec §13 says ${JSON.stringify(fixes.get(code))}`);
  }
  if (!problems.length && !same(inFile, [...table.keys()])) problems.push("errors.json: the codes are not in the order of spec §13");
  return problems;
}

// ---- fixes.json (errors.json) ------------------------------------------------

/** Code to fix, in the order of errors.json. */
export type FixesFile = Readonly<Record<string, string>>;

/** What the core needs of errors.json at run time: each code's fix (decision 0022). */
export const fixesTable = (errors: ErrorsFile): FixesFile => Object.fromEntries(Object.entries(errors.codes).map(([code, entry]) => [code, entry.fix]));
export const errorFixesTable = (errors: ErrorsFile): FixesFile =>
  Object.fromEntries(Object.entries(errors.codes).filter(([code]) => code.startsWith("E-")).map(([code, entry]) => [code, entry.fix]));
export const advisoryFixesTable = (errors: ErrorsFile): FixesFile =>
  Object.fromEntries(Object.entries(errors.codes).filter(([code]) => code.startsWith("A-")).map(([code, entry]) => [code, entry.fix]));

/** The file is what errors.json generates: every code, its fix word for word, in the same order, and nothing more. */
export function fixesProblems(file: unknown, generated: FixesFile, fileName = "fixes.json"): string[] {
  if (same(file, generated)) return [];
  const was = (file !== null && typeof file === "object" ? file : {}) as Record<string, unknown>;
  const code = [...new Set([...Object.keys(generated), ...Object.keys(was)])].find((key) => was[key] !== generated[key]);
  const what = code
    ? `the fix of ${code} is ${code in was ? JSON.stringify(was[code]) : "missing"}, and errors.json gives ${code in generated ? JSON.stringify(generated[code]) : "no such code"}`
    : "its codes are not in the order of errors.json";
  return [`${fileName}: ${what}. It is generated: node tools/data.ts --write`];
}

// ---- verbs.json (§5.2, §8.1) ------------------------------------------------

export interface VerbRow {
  readonly name: string;
  readonly schema: string;
  readonly order: string;
  readonly notes: string;
  /** The row of §8.1 that names the verb. Every verb has one (decision 0027). */
  readonly clocks: string;
  readonly measures: string;
  /** Null on every row until the staging pass is built and states it (§10, decision 0027). */
  readonly staging: string | null;
}

export interface VerbsFile {
  readonly verbs: readonly VerbRow[];
  /** What §8.1 gives a role effect and §5.2 does not list as a verb. */
  readonly propagation: readonly { readonly name: string; readonly clocks: string; readonly measures: string }[];
}

/** One row per verb of §5.2 with its cells, each with the role effect §8.1 gives it. */
export function verbsProblems(spec: string, file: VerbsFile): string[] {
  const problems: string[] = [];
  const verbs = new Map<string, readonly string[]>();
  for (const [names = "", schema = "", order = "", notes = ""] of rows(spec, "5.2")) for (const name of named(names)) verbs.set(name, [schema, order, notes]);
  const roles = new Map<string, readonly string[]>();
  for (const [names = "", clocks = "", measures = ""] of rows(spec, "8.1")) for (const name of named(names)) roles.set(name, [clocks, measures]);

  if (!same(file.verbs.map((row) => row.name), [...verbs.keys()])) {
    problems.push(`verbs.json: the verbs are ${file.verbs.map((row) => row.name).join(", ")}, and spec §5.2 lists ${[...verbs.keys()].join(", ")}`);
  }
  for (const row of file.verbs) {
    const cells = verbs.get(row.name);
    if (cells && !same([row.schema, row.order, row.notes], cells)) problems.push(`verbs.json: ${row.name} is ${JSON.stringify([row.schema, row.order, row.notes])}, and spec §5.2 says ${JSON.stringify(cells)}`);
    const effect = roles.get(row.name);
    if (!effect) problems.push(`verbs.json: spec §8.1 has no row for ${row.name}, and L12 holds for every verb`);
    else if (!same([row.clocks, row.measures], effect)) problems.push(`verbs.json: the roles of ${row.name} are ${JSON.stringify([row.clocks, row.measures])}, and spec §8.1 says ${JSON.stringify(effect)}`);
    if (row.staging !== null) problems.push(`verbs.json: ${row.name} has a staging effect, and no table of the spec states one yet (decision 0027)`);
  }
  for (const name of verbs.keys()) if (!roles.has(name)) problems.push(`spec §8.1: no row for ${name}, which spec §5.2 lists as a verb`);
  const others = [...roles].filter(([name]) => !verbs.has(name));
  if (!same(file.propagation.map((row) => row.name), others.map(([name]) => name))) {
    problems.push(`verbs.json: propagation lists ${file.propagation.map((row) => row.name).join(", ")}, and spec §8.1 has ${others.map(([name]) => name).join(", ")} besides the verbs`);
  }
  for (const row of file.propagation) {
    const effect = roles.get(row.name);
    if (effect && !same([row.clocks, row.measures], effect)) problems.push(`verbs.json: the roles of ${row.name} are ${JSON.stringify([row.clocks, row.measures])}, and spec §8.1 says ${JSON.stringify(effect)}`);
  }
  return problems;
}

// ---- reductions.json (§5.3) -------------------------------------------------

export interface Cell {
  readonly kernel: string;
  readonly combinators: readonly string[];
  readonly scope: string;
  /** Of a cell that is not established: what it waits for (decision 0041). */
  readonly waits?: string;
}

/**
 * What a cell that is not established waits for (decision 0041). A cell is established by running the SQL chdf writes for it
 * (tools/reductions.ts), so one with no lowering waits for the lowering: first, last and ewm for the check that an order is total
 * within each group (S1, L7), which belongs to A7; a window scope for its lowering, in M2.
 */
export function waitsFor(cell: Pick<Cell, "kernel" | "scope">): string {
  if (cell.scope !== "none") return `the window lowering of scope ${cell.scope} (M2)`;
  return "tools/reductions.ts: a run on the reference servers";
}

export interface ReductionsFile {
  readonly servers: readonly string[];
  /** Established cells: the contracts' `ReductionCell`, each with its `result`. */
  readonly cells: readonly (Cell & { readonly result: unknown })[];
  /** Every other cell. The compiler refuses what it does not know. */
  readonly unknown: readonly Cell[];
}

/** Every `(kernel, combinators, scope)` the contracts' `ReductionCell` admits. */
export function reductionCells(contracts: string): Cell[] {
  const cell = /export interface ReductionCell \{([\s\S]*?)\n\}/.exec(contracts)?.[1] ?? "";
  const kernels = all(union(contracts, "Kernel"), /"(\w+)"/g);
  const [first, second] = all(/combinators:(.*)/.exec(cell)?.[1] ?? "", /"(\w+)"/g);
  const scopes = all(/scope:(.*)/.exec(cell)?.[1] ?? "", /"([\w.]+)"/g);
  if (!kernels.length || !first || !second || !scopes.length) throw new Error("The contracts no longer declare Kernel and ReductionCell in the form tools/data.ts reads.");
  const subsets = [[], [first], [second], [first, second]];
  return kernels.flatMap((kernel) => subsets.flatMap((combinators) => scopes.map((scope) => ({ kernel, combinators, scope }))));
}

/** The kernels, combinators and scopes are those of §5.3, and each cell is there once, established or unknown. */
export function reductionsProblems(spec: string, contracts: string, file: ReductionsFile): string[] {
  const problems: string[] = [];
  const expected = reductionCells(contracts);
  const text = section(spec, "5.3");
  // A name that starts with a dot is a method, and one that does not is the name itself.
  const list = (label: string, method: boolean): string[] =>
    named(text.find((line) => line.startsWith(`- **${label}:**`)) ?? "").filter((name) => name.startsWith(".") === method).map((name) => name.replace(/^\./, "").replace(/\(.*$/, ""));
  const axes: [string, string[], string[]][] = [
    ["kernels", list("Kernels", false), [...new Set(expected.map((cell) => cell.kernel))]],
    ["combinators", list("Combinators", true), [...new Set(expected.flatMap((cell) => cell.combinators))]],
    // The scopes are the contracts' names for them, `none` and both frames of `roll` among them (decision 0027).
    ["scopes", list("Scopes", false), [...new Set(expected.map((cell) => cell.scope))]],
  ];
  for (const [axis, inSpec, inContracts] of axes) {
    if (!same(inSpec, inContracts)) problems.push(`reductions: spec §5.3 lists the ${axis} ${inSpec.join(", ")}, and the contracts ${inContracts.join(", ")}`);
  }
  const id = (cell: Cell): string => `${cell.kernel} [${cell.combinators.join(", ")}] ${cell.scope}`;
  const seen = new Map<string, number>();
  for (const cell of [...file.cells, ...file.unknown]) seen.set(id(cell), (seen.get(id(cell)) ?? 0) + 1);
  const wanted = new Set(expected.map(id));
  for (const key of wanted) if (!seen.has(key)) problems.push(`reductions.json: no cell for ${key}`);
  for (const [key, count] of seen) {
    if (!wanted.has(key)) problems.push(`reductions.json: ${key} is not a cell of the contracts`);
    else if (count > 1) problems.push(`reductions.json: ${key} appears ${count} times`);
  }
  if (file.cells.length && !file.servers.length) problems.push("reductions.json: a cell is established and no server is named (spec §5.3)");
  for (const cell of file.unknown) if (cell.waits !== waitsFor(cell)) problems.push(`reductions.json: ${id(cell)} does not say what it waits for, which is ${waitsFor(cell)}`);
  for (const cell of file.cells) if (cell.result === undefined || cell.result === "unknown") problems.push(`reductions.json: ${id(cell)} is among the established cells with no result`);
  return problems;
}

/**
 * cells.json: the established cells of scope `none`, which pass 1 reads (src/bind.ts), keyed `kernel [combinators]`. The core
 * imports this and not reductions.json, whose unknown cells it does not need. Generated from reductions.json, as fixes.json is from
 * errors.json.
 */
export type CellsFile = Readonly<Record<string, unknown>>;
export const cellsTable = (file: ReductionsFile): CellsFile => Object.fromEntries(file.cells.filter((cell) => cell.scope === "none").map((cell) => [`${cell.kernel} [${cell.combinators.join(", ")}]`, cell.result]));
export function cellsProblems(file: unknown, generated: CellsFile): string[] {
  return same(file, generated) ? [] : ["cells.json: it is not the established cells of scope none in reductions.json. It is generated: node tools/data.ts --write"];
}

// ---- types.json (§6.1) ------------------------------------------------------

/** The run that compared each cell with a server's `DESCRIBE` (spec §6.1). test/typetable.ts makes it; test/types.test.ts repeats it on every commit. */
export interface Established {
  readonly by: string;
  /** The engine and its version. It changes when the `chdb` dependency does, and at no other time. */
  readonly server: string;
  /** Every result in `binary` and `unary`. The four counts below add up to it. */
  readonly cells: number;
  /** A cell is checked in each server type its keys stand for, with each operand Nullable and not. */
  readonly instances: number;
  /** The contracts, the library and the server give one type. */
  readonly agree: number;
  /** `invalid` in the contracts, and E-TYPE in the library. */
  readonly refused: number;
  /** The server contradicts the contracts, and the library refuses by name. Listed in test/typetable.ts. */
  readonly disagree: number;
  /** Specified, and the library refuses by name. */
  readonly notBuilt: number;
}

export interface TypesFile {
  readonly source: string;
  /** Absent from what the contracts generate: it is a fact about a server, added by a run. */
  readonly established?: Established;
  /** The tag of every type in the client lattice. */
  readonly types: readonly string[];
  /** What an expression of each type offers, per row and as a reduction. */
  readonly operators: { readonly row: Readonly<Record<string, readonly string[]>>; readonly agg: Readonly<Record<string, readonly string[]>> };
  /** Result type by operator, left operand, right operand. */
  readonly binary: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;
  /** Result type by operator or kernel, then operand. */
  readonly unary: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const WIDTHS = [8, 16, 32, 64, 128, 256];
const NUMERIC: Record<string, string> = {
  ...Object.fromEntries(WIDTHS.map((w) => [`int${w}`, `TInt<${w}, true>`])),
  ...Object.fromEntries(WIDTHS.map((w) => [`uint${w}`, `TInt<${w}, false>`])),
  float: "TFloat",
  decimal: "TDecimal",
};
/** One representative per tag: the contracts choose operators by tag alone. */
const SAMPLE: Record<string, string> = {
  int: "TInt<32, true>",
  enum: 'TEnum<"a">',
  array: "TArray<TStr, false>",
  map: "TMap<TStr, TStr>",
  json: "C.TJson",
  tuple: "TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>",
};
const BINARY: Record<string, (a: string, b: string) => string> = {
  add: (a, b) => `Arith<"add", ${a}, ${b}>`,
  sub: (a, b) => `Arith<"sub", ${a}, ${b}>`,
  mul: (a, b) => `Arith<"mul", ${a}, ${b}>`,
  div: (a, b) => `Quotient<${a}, ${b}>`,
};
const UNARY: Record<string, (a: string) => string> = {
  ...Object.fromEntries(["neg", "abs", "widen", "round", "ln", "exp", "sqrt", "erf", "erfc", "floordiv", "mod", "pow"].map((op) => [op, (a: string) => `Out<Expr<${a}, false>["${op}"]>`])),
  sum: (a) => `SumOf<${a}>`,
  mean: (a) => `MeanOf<${a}>`,
};

const COMPILER_OPTIONS: ts.CompilerOptions = {
  noEmit: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  lib: ["lib.es2022.d.ts"],
  types: [],
  allowImportingTsExtensions: true,
  skipLibCheck: true,
};
const DEFAULT_CONTRACTS = new URL("spec/contracts.ts", root).pathname;
const LIB_FILES = new Map<string, ts.SourceFile>();

interface ContractsProgram {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly contractsFile: ts.SourceFile;
  readonly tags: readonly string[];
  readonly want: readonly [string, string][];
  readonly alias: (name: string) => ts.Type;
}
const PROGRAM_CACHE = new Map<string, ContractsProgram>();

/**
 * Shared TypeScript 5.0 (`ts-floor`) program over `spec/contracts.ts` (cached by content, and by
 * path too if the file imports anything), serving both `typesTable()` and `functionsTable()` with
 * lazy per-alias type resolution so callers only pay for the aliases they inspect.
 */
function contractsProgram(contractsPath: string, contractsText: string): ContractsProgram {
  const hasImports = /^\s*import\b/m.test(contractsText);
  const key = hasImports ? `${contractsPath}\0${contractsText}` : contractsText;
  const cached = PROGRAM_CACHE.get(key);
  if (cached) return cached;

  const tags = all(union(contractsText, "ValidType"), /\b(T[A-Z]\w*)/g);
  const want: [string, string][] = [];
  for (const [op, make] of Object.entries(BINARY)) for (const [a, ta] of Object.entries(NUMERIC)) for (const [b, tb] of Object.entries(NUMERIC)) want.push([`${op} ${a} ${b}`, `Name<${make(ta, tb)}>`]);
  for (const [op, make] of Object.entries(UNARY)) for (const [a, ta] of Object.entries(NUMERIC)) want.push([`${op} ${a}`, `Name<${make(ta)}>`]);

  const virtualContracts = hasImports ? contractsPath : DEFAULT_CONTRACTS;
  const probe = new URL("contracts-probe.ts", pathToFileURL(virtualContracts)).pathname;
  const baseName = virtualContracts.slice(virtualContracts.lastIndexOf("/") + 1);
  const source = [
    `import type * as C from "./${baseName}";`,
    `type TInt<W extends C.IntWidth = C.IntWidth, S extends boolean = boolean> = C.TInt<W, S>; type TFloat = C.TFloat; type TDecimal = C.TDecimal; type TStr = C.TStr;`,
    `type TEnum<L extends string> = C.TEnum<L>; type TArray<E extends C.ValidType, N extends boolean> = C.TArray<E, N>; type TMap<K extends C.ValidType, V extends C.ValidType> = C.TMap<K, V>;`,
    `type ColType<T extends C.ValidType, N extends boolean = false> = C.ColType<T, N>; type TTuple<Items extends readonly C.ColType[]> = C.TTuple<Items>;`,
    `type Arith<Op extends C.ArithOp, A extends TInt | TFloat | TDecimal, B extends TInt | TFloat | TDecimal> = C.Arith<Op, A, B>; type Quotient<A extends TInt | TFloat | TDecimal, B extends TInt | TFloat | TDecimal> = C.Quotient<A, B>;`,
    `type SumOf<T extends C.ValidType> = C.SumOf<T>; type MeanOf<T extends C.ValidType> = C.MeanOf<T>; type Expr<T extends C.ValidType, N extends boolean> = C.Expr<T, N>;`,
    `type Out<F> = F extends (...args: never[]) => { readonly [C.dtypeTag]: infer R } ? R : never;`,
    `type Name<T> = [T] extends [never] ? "never" : [T] extends [C.TInvalid] ? "invalid" : T extends C.TInt<infer W, infer S> ? (C.IntWidth extends W ? "int" : boolean extends S ? "int" : \`\${S extends false ? "u" : ""}int\${W}\`) : T extends { readonly t: infer Tag extends string } ? Tag : "?";`,
    ...tags.map((tag) => `type tag_${tag} = C.${tag}["t"]; type row_${tag} = C.Expr<${SAMPLE[tag.slice(1).toLowerCase()] ?? `C.${tag}`}, false>; type agg_${tag} = C.Agg<${SAMPLE[tag.slice(1).toLowerCase()] ?? `C.${tag}`}, false>;`),
    ...want.map(([, type], i) => `type r${i} = ${type};`),
  ].join("\n");

  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  const fromDisk = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    if (name === probe) return ts.createSourceFile(name, source, version, true);
    if (name === virtualContracts) return ts.createSourceFile(name, contractsText, version, true);
    const lib = LIB_FILES.get(name);
    if (lib) return lib;
    const loaded = fromDisk(name, version, ...rest);
    if (loaded && name.includes("/lib.") && name.endsWith(".d.ts")) LIB_FILES.set(name, loaded);
    return loaded;
  };
  const onDisk = host.fileExists.bind(host);
  host.fileExists = (name) => name === probe || name === virtualContracts || onDisk(name);
  const program = ts.createProgram([probe], COMPILER_OPTIONS, host);
  const checker = program.getTypeChecker();
  const decls = new Map<string, ts.TypeNode>();
  for (const statement of program.getSourceFile(probe)!.statements) {
    if (ts.isTypeAliasDeclaration(statement)) decls.set(statement.name.text, statement.type);
  }
  const resolved = new Map<string, ts.Type>();
  const alias = (name: string): ts.Type => {
    let type = resolved.get(name);
    if (!type) {
      const node = decls.get(name);
      if (!node) throw new Error(`types: ${name} did not resolve to one name (missing).`);
      type = checker.getTypeFromTypeNode(node);
      resolved.set(name, type);
    }
    return type;
  };
  const entry: ContractsProgram = { program, checker, contractsFile: program.getSourceFile(virtualContracts)!, tags, want, alias };
  PROGRAM_CACHE.set(key, entry);
  return entry;
}

/**
 * The table the contracts imply, by asking the floor compiler what each type
 * resolves to. An integer whose width or sign the contracts leave open is `int`.
 */
export function typesTable(path = "spec/contracts.ts"): TypesFile {
  const contracts = path.startsWith("/") ? path : new URL(path, root).pathname;
  const { checker, tags, want, alias } = contractsProgram(contracts, readFileSync(contracts, "utf8"));
  const literal = (name: string): string => {
    const type = alias(name);
    if (!type.isStringLiteral()) throw new Error(`types: ${name} did not resolve to one name (${checker.typeToString(type)}).`);
    return type.value;
  };
  const members = (name: string): string[] => checker.getPropertiesOfType(alias(name)).map((p) => p.name).filter((p) => !p.startsWith("__@")).sort();

  const types = tags.map((tag) => literal(`tag_${tag}`));
  const operators = { row: {} as Record<string, string[]>, agg: {} as Record<string, string[]> };
  tags.forEach((tag, i) => {
    operators.row[types[i]!] = members(`row_${tag}`);
    operators.agg[types[i]!] = members(`agg_${tag}`);
  });
  const binary: Record<string, Record<string, Record<string, string>>> = {};
  const unary: Record<string, Record<string, string>> = {};
  want.forEach(([key], i) => {
    const [op = "", a = "", b] = key.split(" ");
    if (b === undefined) (unary[op] ??= {})[a] = literal(`r${i}`);
    else ((binary[op] ??= {})[a] ??= {})[b] = literal(`r${i}`);
  });
  return { source: "spec/contracts.ts, by tools/data.ts", types, operators, binary, unary };
}

/** One line per row keeps a regenerated file readable in a diff. */
export function render(value: unknown, depth = 0): string {
  const flat = JSON.stringify(value);
  if (value === null || typeof value !== "object" || (depth > 0 && flat.length <= 160) || Object.values(value).every((v) => v === null || typeof v !== "object")) {
    return depth === 0 ? flat : flat.replace(/([,:])(?=(?:[^"]*"[^"]*")*[^"]*$)/g, "$1 ");
  }
  const pad = "  ".repeat(depth + 1);
  const items = Array.isArray(value) ? value.map((v) => render(v, depth + 1)) : Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${render(v, depth + 1)}`);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return `${open}\n${items.map((item) => pad + item).join(",\n")}\n${"  ".repeat(depth)}${close}`;
}

/** How many results the table holds. */
export const typeCells = (table: TypesFile): number =>
  [...Object.values(table.binary).flatMap((rows) => Object.values(rows)), ...Object.values(table.unary)].reduce((n, row) => n + Object.keys(row).length, 0);

const COUNTS = ["agree", "refused", "disagree", "notBuilt"] as const;

/** The file is what the contracts generate, and it cites a run that covered every cell of it. */
export function typesProblems(whole: unknown, generated: TypesFile): string[] {
  const { established, ...file } = (whole ?? {}) as { established?: Partial<Established> };
  const cited = (): string[] => {
    const rerun = "Run it again: node tools/data.ts --write";
    if (!established || typeof established.server !== "string" || !/\d/.test(established.server)) return [`types.json: no run on a server is cited (spec §6.1). ${rerun}`];
    const counts = COUNTS.map((name) => established[name]);
    if (counts.some((n) => !Number.isInteger(n) || n! < 0) || counts.reduce((sum: number, n) => sum + n!, 0) !== established.cells) {
      return [`types.json: the run it cites does not account for its cells: ${JSON.stringify(established)}. ${rerun}`];
    }
    if (established.cells !== typeCells(generated)) return [`types.json: the run it cites covered ${established.cells} cells, and the contracts give ${typeCells(generated)}. ${rerun}`];
    return [];
  };
  if (same(file, generated)) return cited();
  const where = (a: unknown, b: unknown, path: string): string => {
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const [x, y] = [(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]];
        if (!same(x, y)) return where(x, y, path ? `${path}.${key}` : key);
      }
    }
    return `${path} is ${JSON.stringify(a)}, and the contracts give ${JSON.stringify(b)}`;
  };
  return [`types.json: ${where(file, generated, "")}. It is generated: node tools/data.ts --write`];
}

/** The operators §6.1 says an opaque column has are the ones the contracts give it (decision 0027). */
export function opaqueProblems(spec: string, table: TypesFile): string[] {
  const opening = "Its client-side operators are";
  const line = section(spec, "6.1").find((text) => text.startsWith("Every other type is `Opaque(typeString)`")) ?? "";
  const inSpec = line.includes(opening) ? named(line.slice(line.indexOf(opening))).sort() : [];
  const inContracts = [...(table.operators.row["opaque"] ?? [])].sort();
  return same(inSpec, inContracts) ? [] : [`types: spec §6.1 gives an opaque column the operators ${inSpec.join(", ") || "(none)"}, and the contracts ${inContracts.join(", ")}`];
}

// ---- functions.json (§5.1) ----------------------------------------------------

/** A parameter of a built-in as the contracts declare it: its name and its type, as written. */
export interface FunctionParam {
  readonly name: string;
  readonly type: string;
  readonly optional?: true;
  /** True when a parameter filed in `options` is passed positionally rather than inside an options record. */
  readonly positional?: true;
}

export interface FunctionRow {
  /** The types whose expressions offer it with this signature (types.json, `operators.row`). A dynamic expression offers it too, and is checked at plan compile. */
  readonly receivers: readonly string[];
  /** What a plan holds in `args` after the receiver: values and expressions, in the order written. */
  readonly args: readonly FunctionParam[];
  /** What a plan holds in `options`: a length, or the fields of an options record. */
  readonly options: readonly FunctionParam[];
  /** The type of the result, as the contracts write it. */
  readonly result: string;
  /** `receiver` when the result is NULL where the receiver is, `always` when it may be NULL whatever the receiver. */
  readonly nullable: "receiver" | "always";
}

export interface FunctionsFile {
  readonly source: string;
  /** Each built-in, with one row per signature: a `Date` and a time offer `dt.year` with different options. */
  readonly functions: Readonly<Record<string, readonly FunctionRow[]>>;
}

/**
 * Each built-in of the contracts' `Builtin`, as the expression of each type offers it: the compiler is asked which
 * declaration `Expr<T>` reaches for `str.slice` (the method `slice` of the property `str`) or `keys`, for every type of
 * the lattice, and the receivers that reach one declaration share a row. A parameter typed as a length of time is an
 * option, and so is each field of a parameter that is an options record; any other is an argument.
 */
export function functionsTable(contracts: string, types: TypesFile): FunctionsFile {
  const names = all(union(contracts, "Builtin"), /"([\w.]+)"/g);
  if (!names.length) throw new Error("The contracts no longer declare Builtin in the form tools/data.ts reads.");
  const { checker, contractsFile, tags: validTypes, alias } = contractsProgram(DEFAULT_CONTRACTS, contracts);
  // The types of the lattice in the order types.json lists their tags, which is the order of `ValidType`.
  const tags = types.types.filter((tag) => tag !== "any");
  const rows = new Map<string, ts.Type>();
  for (const tag of tags) rows.set(tag, alias(`row_${validTypes[types.types.indexOf(tag)]!}`));

  const one = (named: string, type: string, optional: boolean, positional = false): FunctionParam => ({
    name: named,
    type,
    ...(optional ? { optional: true as const } : {}),
    ...(positional ? { positional: true as const } : {}),
  });
  const functions: Record<string, FunctionRow[]> = {};
  for (const name of names) {
    const [space, member] = name.includes(".") ? (name.split(".") as [string, string]) : [undefined, name];
    const found = new Map<ts.Node, string[]>();
    for (const tag of tags) {
      const type = rows.get(tag)!;
      const holder = checker.getPropertyOfType(type, space ?? member);
      const symbol = holder && space !== undefined ? checker.getPropertyOfType(checker.getTypeOfSymbol(holder), member) : holder;
      const declaration = symbol?.declarations?.[0];
      if (declaration && ts.isMethodSignature(declaration)) found.set(declaration, [...(found.get(declaration) ?? []), tag]);
    }
    if (!found.size) {
      if (name === "str.concatWs") {
        functions[name] = [
          {
            receivers: ["str"],
            args: [
              { name: "first", type: "ConcatRowPart" },
              { name: "rest", type: "ConcatRowPart[]", optional: true },
            ],
            options: [],
            result: "TStr",
            nullable: "receiver",
          },
        ];
        continue;
      }
      throw new Error(`functions: the built-in ${name} is offered by no type of the lattice.`);
    }
    functions[name] = [...found].map(([declaration, receivers]) => {
      const signature = declaration as ts.MethodSignature;
      const args: FunctionParam[] = [];
      const opts: FunctionParam[] = [];
      for (const param of signature.parameters) {
        const typeNode = param.type!;
        const pName = param.name.getText();
        if (ts.isTypeLiteralNode(typeNode)) for (const field of typeNode.members) opts.push(one(field.name!.getText(), (field as ts.PropertySignature).type!.getText(), true));
        else {
          const isOpt = /DurationInput$/.test(typeNode.getText()) || pName === "unit" || pName === "decimals" || pName === "path" || pName === "type" || (name === "tupleAt" && pName === "index") || (name === "tupleField" && pName === "field");
          (isOpt ? opts : args).push(one(pName, typeNode.getText(), param.questionToken !== undefined || param.dotDotDotToken !== undefined, isOpt));
        }
      }
      const out = signature.type;
      const isExpr = out && ts.isTypeReferenceNode(out) && out.typeName.getText() === "Expr" && out.typeArguments?.length === 2;
      const isVal = out && ts.isTypeReferenceNode(out) && out.typeName.getText() === "Val" && out.typeArguments?.length === 3;
      if (!isExpr && !isVal) throw new Error(`functions: ${name} does not return Expr<T, N> or Val<K, T, N>.`);
      const typeArgs = isVal ? out.typeArguments!.slice(1) : out.typeArguments!;
      const [result, isNull] = typeArgs.map((arg) => arg.getText()) as [string, string];
      return { receivers, args, options: opts, result, nullable: isNull === "true" ? "always" : "receiver" };
    });
  }
  // Every member of an accessor's namespace is a built-in (except map.at/map.keys aliases to core at/keys and dt.endOfMonth/dt.endOfWeek aliases to top-level endOfMonth/endOfWeek): nothing is offered that a plan cannot name.
  const NS_ALIASES = new Set(["map.at", "map.keys", "dt.endOfMonth", "dt.endOfWeek"]);
  for (const face of contractsFile.statements) {
    if (!ts.isInterfaceDeclaration(face) || !/Accessors$/.test(face.name.text) || /^(Dynamic|Enum)/.test(face.name.text)) continue;
    for (const holder of face.members) {
      if (ts.isPropertySignature(holder) && holder.type && ts.isTypeLiteralNode(holder.type)) {
        for (const m of holder.type.members) {
          const full = `${holder.name.getText()}.${m.name!.getText()}`;
          if (!names.includes(full) && !NS_ALIASES.has(full)) throw new Error(`functions: ${full} is offered and is not in Builtin.`);
        }
      }
    }
  }
  return { source: "spec/contracts.ts (Builtin, and what Expr<T> offers of it for each type), by tools/data.ts", functions };
}

/** The file is what the contracts generate. */
export function functionsProblems(file: unknown, generated: FunctionsFile): string[] {
  if (same(file, generated)) return [];
  const was = (file ?? {}) as Partial<FunctionsFile>;
  const names = [...new Set([...Object.keys(was.functions ?? {}), ...Object.keys(generated.functions)])];
  const name = names.find((key) => !same(was.functions?.[key], generated.functions[key]));
  const what = name ? `${name} is ${JSON.stringify(was.functions?.[name] ?? "missing")}, and the contracts give ${JSON.stringify(generated.functions[name] ?? "no such built-in")}` : "its built-ins are not in the order of Builtin, or its source differs";
  return [`functions.json: ${what}. It is generated: node tools/data.ts --write`];
}

// ---- rules.json (LAWS.md) ---------------------------------------------------

export interface RulesFile {
  readonly source: string;
  /** L1–L15: "for all `forAll`, it holds that `holds`". */
  readonly laws: readonly { readonly id: string; readonly forAll: string; readonly holds: string }[];
  /** S1–S27, as LAWS.md states them. */
  readonly rules: readonly { readonly id: string; readonly rule: string }[];
}

/** The statement of every row of LAWS.md, without its evidence, check and due date. */
export function rulesTable(laws: string): RulesFile {
  const table: { source: string; laws: RulesFile["laws"][number][]; rules: RulesFile["rules"][number][] } = { source: "LAWS.md, by tools/data.ts", laws: [], rules: [] };
  for (const line of laws.split("\n")) {
    if (!/^\| [LS]\d+ \|/.test(line)) continue;
    // The cells as tools/laws.ts splits them. A later part of a law (`L8/wire`) repeats its statement, and is not a row here.
    const [id = "", first = "", second = ""] = line.replace(/^\|\s*/, "").replace(/\s*\|\s*$/, "").split(/\s+\|\s+/);
    if (id.startsWith("L")) table.laws.push({ id, forAll: first, holds: second });
    else table.rules.push({ id, rule: first });
  }
  return table;
}

/** The file is what LAWS.md generates. */
export function rulesProblems(file: unknown, generated: RulesFile): string[] {
  if (same(file, generated)) return [];
  const was = file as Partial<RulesFile>;
  const rows = (table: Partial<RulesFile>): Map<string, string> => new Map([...(table.laws ?? []), ...(table.rules ?? [])].map((row) => [row.id, JSON.stringify(row)]));
  const [inFile, inLaws] = [rows(was), rows(generated)];
  const id = [...new Set([...inFile.keys(), ...inLaws.keys()])].find((key) => inFile.get(key) !== inLaws.get(key));
  const what = id ? `${id} is ${inFile.get(id) ?? "missing"}, and LAWS.md gives ${inLaws.get(id) ?? "no such row"}` : "its rows are not in the order of LAWS.md, or its source differs";
  return [`rules.json: ${what}. It is generated: node tools/data.ts --write`];
}

// ---- signatures.json (§3.2, §14; #83, decisions/0091) ------------------------

export interface SignaturesFile {
  readonly source: string;
  readonly version: string;
  readonly unbuilt: readonly string[];
  readonly constructors: Readonly<Record<string, string>>;
  readonly verbs: Readonly<Record<string, string>>;
  readonly terminals: Readonly<Record<string, string>>;
  readonly operators: Readonly<Record<string, string>>;
  readonly example: readonly string[];
}

const GUIDE_EXAMPLE: readonly string[] = [
  'import { tableRef, t, param, count, desc } from "@chdf/chdf";',
  'const orders = tableRef("analytics", "orders", {',
  '  ts: t.DateTime64(3, "UTC"),',
  "  sym: t.String,",
  "  px: t.Float64,",
  "  qty: t.Int64,",
  "});",
  "const q = orders",
  '  .filter((r) => [r.sym.eq(param("sym", t.String)), r.px.gt(param.optional("minPx", t.Float64))])',
  '  .groupBy("sym")',
  "  .agg((r) => ({ trades: count(), vol: r.qty.sum(), vwap: r.px.wavg(r.qty) }))",
  '  .sortBy(desc("vol"))',
  "  .limit(10);",
  'const compiled = q.bind({ sym: "AAPL" }).sql();',
  "// To execute against ClickHouse: const chdf = await connect({ url }); const tbl = await chdf.attach(q.bind({ sym: \"AAPL\" })).collect();",
];

/** Compact human- and model-readable type text extracted from a contracts AST node. */
function compactType(node: ts.TypeNode | undefined, file: ts.SourceFile): string {
  if (!node) return "unknown";
  if (ts.isTypeLiteralNode(node)) {
    const parts = node.members.flatMap((m) => {
      if (ts.isPropertySignature(m) && m.name) {
        const key = m.name.getText(file);
        return [`${key}${m.questionToken ? "?" : ""}: ${compactType(m.type, file)}`];
      }
      if (ts.isIndexSignatureDeclaration(m)) {
        const idx = m.parameters.map((p) => p.getText(file)).join(", ");
        return [`[${idx}]: ${compactType(m.type, file)}`];
      }
      return [];
    });
    if (parts.length) return `{ ${parts.join(", ")} }`;
  }
  return node
    .getText(file)
    .replace(/\s+/g, " ")
    .replace(/\breadonly\s+/g, "")
    .replace(/,\s*}/g, " }")
    .trim();
}

/** Format one callable signature's parameter list, expanding named `options` interfaces using `takes`. */
function formatParams(
  sig: ts.SignatureDeclarationBase,
  file: ts.SourceFile,
  key: string,
  taken: ReadonlyMap<string, ReturnType<typeof takes> extends ReadonlyMap<string, infer V> ? V : never>,
): string {
  const parts = sig.parameters.map((p, i) => {
    const dots = p.dotDotDotToken ? "..." : "";
    const name = p.name.getText(file);
    let opt = p.questionToken ? "?" : "";
    const isLast = i === sig.parameters.length - 1;
    const entry = taken.get(key);
    const opts = isLast && name === "options" && entry?.most === sig.parameters.length ? entry.options : undefined;
    if (opts && opts.keys.length > 0 && p.type && !ts.isTypeLiteralNode(p.type)) {
      return `{ ${opts.keys.join(", ")} }${opt}`;
    }
    let typeText = compactType(p.type, file);
    if (!opt && p.type && ts.isUnionTypeNode(p.type)) {
      const nonUndef = p.type.types.filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword);
      if (nonUndef.length > 0 && nonUndef.length < p.type.types.length) {
        opt = "?";
        typeText = nonUndef.map((t) => compactType(t, file)).join(" | ");
      }
    }
    return `${dots}${name}${opt}: ${typeText}`;
  });
  return `(${parts.join(", ")})`;
}

/** Collect deduplicated `name(...) | name(...)` signatures from an interface declaration. */
function interfaceSigs(
  face: ts.InterfaceDeclaration,
  file: ts.SourceFile,
  taken: ReadonlyMap<string, ReturnType<typeof takes> extends ReadonlyMap<string, infer V> ? V : never>,
  prefix = `${face.name.text}.`,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (name: string, sig: ts.SignatureDeclarationBase, takeKey: string) => {
    const text = formatParams(sig, file, takeKey, taken);
    const list = out.get(name) ?? [];
    if (!list.includes(text)) list.push(text);
    out.set(name, list);
  };
  for (const member of face.members) {
    if (ts.isCallSignatureDeclaration(member)) {
      add("", member, prefix.slice(0, -1));
      continue;
    }
    if (!member.name || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) continue;
    const name = member.name.text;
    if (ts.isMethodSignature(member)) add(name, member, `${prefix}${name}`);
    else if (ts.isPropertySignature(member) && member.type && ts.isFunctionTypeNode(member.type)) add(name, member.type, `${prefix}${name}`);
  }
  return out;
}

const TAKES_CACHE = new Map<string, ReturnType<typeof takes>>();
function cachedTakes(contractsPath: string, contractsText: string): ReturnType<typeof takes> {
  const key = `${contractsPath}\0${contractsText}`;
  let hit = TAKES_CACHE.get(key);
  if (!hit) TAKES_CACHE.set(key, (hit = takes(contractsPath)));
  return hit;
}

/** Extract package version, unbuilt surface, and call signatures from contracts, package.json and surface.txt. */
export function signaturesTable(contracts: string, pkgText: string, surfaceText: string, contractsPath = DEFAULT_CONTRACTS): SignaturesFile {
  const file = ts.createSourceFile("spec/contracts.ts", contracts, ts.ScriptTarget.ES2022, true);
  const taken = cachedTakes(contractsPath, contracts);
  const faces = new Map<string, ts.InterfaceDeclaration>();
  const funcs = new Map<string, ts.FunctionDeclaration[]>();
  const varTypes = new Map<string, ts.TypeNode>();
  for (const node of file.statements) {
    if (ts.isInterfaceDeclaration(node)) faces.set(node.name.text, node);
    else if (ts.isFunctionDeclaration(node) && node.name) funcs.set(node.name.text, [...(funcs.get(node.name.text) ?? []), node]);
    else if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.type) varTypes.set(d.name.text, d.type);
      }
    }
  }
  const pkg = JSON.parse(pkgText) as { version: string };
  const unbuilt = surfaceText
    .split("\n")
    .filter((l) => l.startsWith("specified "))
    .map((l) => {
      const m = /^specified\s+(\S+)\s+(.+)$/.exec(l.trim());
      return m ? `${m[1]!} (${m[2]!.trim()})` : l.trim();
    });

  // Top-level constructors & namespaces.
  const constructors: Record<string, string> = {};
  const ctorNames = ["tableRef", "catalog", "connect", "connectFromEnv", "lit", "ago", "agoDate", "now", "count", "windowFunnel", "window", "rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue", "asc", "desc", "when", "all", "any", "concat", "concatWs", "dictGet", "coalesce", "greatest", "least", "subquery", "expr", "where", "sql", "loadPlan", "canonicalize", "planHash", "rolesOf"];
  for (const name of ctorNames) {
    const decls = funcs.get(name);
    if (!decls?.length) continue;
    const seen: string[] = [];
    for (const d of decls) {
      const s = formatParams(d, file, name, taken);
      if (!seen.includes(s)) seen.push(s);
    }
    constructors[name] = seen.map((s) => `${name}${s}`).join(" | ");
  }
  const paramFace = faces.get("ParamBuilder");
  if (paramFace) {
    const ps = interfaceSigs(paramFace, file, taken, "ParamBuilder.");
    const call = (ps.get("") ?? []).map((s) => `param${s}`).join(" | ");
    const opt = (ps.get("optional") ?? []).map((s) => `param.optional${s}`).join(" | ");
    constructors["param"] = [call, opt].filter(Boolean).join(" | ");
  }
  const typeSpecs = faces.get("TypeSpecs");
  if (typeSpecs) {
    const names = [...new Set(typeSpecs.members.flatMap((m) => (m.name && ts.isIdentifier(m.name) ? [m.name.text] : [])))];
    constructors["t.*"] = names.join(" ");
  }
  const lawType = varTypes.get("law");
  if (lawType && ts.isTypeLiteralNode(lawType)) {
    const parts: string[] = [];
    for (const m of lawType.members) {
      if (ts.isMethodSignature(m) && m.name && ts.isIdentifier(m.name)) {
        parts.push(`law.${m.name.text}${formatParams(m, file, `law.${m.name.text}`, taken)}`);
      }
    }
    constructors["law.*"] = parts.join(" | ");
  }
  const buildFace = faces.get("Builders");
  if (buildFace) {
    const bs = interfaceSigs(buildFace, file, taken);
    constructors["build.*"] = [...bs.entries()].map(([k, v]) => `build.${k}${v[0] ?? "()"}`).join(" | ");
  }
  const geoFace = faces.get("GeoBuilders");
  if (geoFace) {
    const names = [...new Set(geoFace.members.flatMap((m) => (m.name && ts.isIdentifier(m.name) ? [m.name.text] : [])))];
    constructors["geo.*"] = names.join(" ");
  }
  constructors["fn.* / aggFn.*"] = "fn.<name>(...args) | aggFn.<name>(...args) | aggFn.<name>.with(...params)(...args)";

  // Frame verbs, options, inspection & terminals.
  const frameFace = faces.get("Frame")!;
  const frameSigs = interfaceSigs(frameFace, file, taken);
  const groupedSigs = interfaceSigs(faces.get("Grouped")!, file, taken);
  const groupedAgg = groupedSigs.get("agg")?.[0] ?? "(build)";
  const resampledAgg = interfaceSigs(faces.get("Resampled")!, file, taken).get("agg")?.[0] ?? "(build)";

  const verbNames = [
    "filter", "qualify", "select", "selectMatching", "drop", "dropMatching", "rename", "renameWith", "assign", "assignEach", "fillNull", "dropNull", "cast", "explode", "unpivot", "nest", "sortBy", "after", "limit", "limitBy", "topN", "distinct",
    "distinctValues", "valueCounts", "countBy", "nanToNull", "last", "groupBy", "agg", "withTotals", "withRollup", "withCube", "pivot", "resample",
    "join", "leftJoin", "fullJoin", "crossJoin", "semiJoin", "antiJoin", "joinLocal", "asofJoin", "union", "unionByName", "dedup", "latestBy", "pipe", "final", "sample", "tap", "untyped", "typed",
    "bind", "cached", "expect", "withRoles",
  ];
  const verbs: Record<string, string> = {};
  for (const name of verbNames) {
    const list = frameSigs.get(name) ?? groupedSigs.get(name);
    if (!list?.length) continue;
    const suffix = name === "groupBy" ? `.agg${groupedAgg}` : name === "resample" ? `.agg${resampledAgg}` : "";
    const key = name === "groupBy" ? "groupBy().agg()" : name === "resample" ? "resample().agg()" : name === "pipe" ? "pipe(fn)" : name;
    verbs[key] = list.map((s) => `${name}${s}${suffix}`).join(" | ");
  }

  const terminalNames = ["sql", "insertInto", "toIR", "advise", "checkCausal", "roles", "ledger", "info", "schema", "estimate", "explain", "values", "describe", "collect", "head", "show", "one", "maybeOne", "scalar", "exists", "count", "stream", "toArrow"];
  const terminals: Record<string, string> = {};
  for (const name of terminalNames) {
    const list = frameSigs.get(name);
    if (list?.length) terminals[name] = list.map((s) => `${name}${s}`).join(" | ");
  }

  // Expression operators, reductions & window scopes (non-namespace members).
  const opFaces = ["CoreOps", "OrderOps", "SortOps", "NumericOps", "FloatOps", "BoolOps", "CommonKernels", "OrderKernels", "NumericKernels", "BoolKernels", "StringKernels", "AggOps"];
  const operators: Record<string, string> = {};
  for (const faceName of opFaces) {
    const face = faces.get(faceName);
    if (!face) continue;
    for (const [name, list] of interfaceSigs(face, file, taken)) {
      const existing = operators[name]?.split(" | ") ?? [];
      for (const s of list) {
        const entry = `${name}${s}`;
        if (!existing.includes(entry)) existing.push(entry);
      }
      operators[name] = existing.join(" | ");
    }
  }

  const timeFace = faces.get("TimeAccessors");
  if (timeFace) {
    const list = interfaceSigs(timeFace, file, taken).get("inRange");
    if (list?.length) operators["inRange"] = list.map((s) => `inRange${s}`).join(" | ");
  }

  return {
    source: "spec/contracts.ts, package.json and dogfood/golden/surface.txt, by tools/data.ts",
    version: pkg.version,
    unbuilt,
    constructors,
    verbs,
    terminals,
    operators,
    example: GUIDE_EXAMPLE,
  };
}

export function signaturesProblems(file: unknown, generated: SignaturesFile): string[] {
  if (same(file, generated)) return [];
  return ["signatures.json: out of sync with spec/contracts.ts, package.json or dogfood/golden/surface.txt. It is generated: node tools/data.ts --write"];
}

// ---- docs.json (plain-English function explanations, decision 0100) ---------

export interface DocEntry {
  readonly summary: string;
  readonly example?: string;
}

export interface HelperDocEntry extends DocEntry {
  readonly signature: string;
}

export interface DocsFile {
  readonly source: string;
  readonly constructors: Readonly<Record<string, DocEntry>>;
  readonly verbs: Readonly<Record<string, DocEntry>>;
  readonly terminals: Readonly<Record<string, DocEntry>>;
  readonly operators: Readonly<Record<string, DocEntry>>;
  readonly builtins: Readonly<Record<string, DocEntry>>;
  readonly helpers: Readonly<Record<string, HelperDocEntry>>;
  readonly packs?: Readonly<Record<string, HelperDocEntry>>;
}

/** Verify every constructor, verb, terminal, operator, built-in, toolkit helper, and pack entry has a non-empty plain-English explanation. */
export function docsProblems(
  file: DocsFile,
  signatures: SignaturesFile,
  verbs: VerbsFile,
  functions: FunctionsFile,
): string[] {
  const problems: string[] = [];
  const checkSection = (
    sectionName: "constructors" | "verbs" | "terminals" | "operators" | "builtins",
    expectedKeys: readonly string[],
  ): void => {
    const bucket = file[sectionName];
    if (!bucket || typeof bucket !== "object") {
      problems.push(`docs.json: missing ${sectionName} section`);
      return;
    }
    const expected = new Set(expectedKeys);
    for (const key of expectedKeys) {
      const entry = bucket[key];
      if (!entry) problems.push(`docs.json: missing ${sectionName}.${key}`);
      else if (typeof entry.summary !== "string" || !/\S.*\.$/.test(entry.summary)) {
        problems.push(`docs.json: ${sectionName}.${key} needs a non-empty sentence summary ending with a period`);
      }
    }
    for (const key of Object.keys(bucket)) {
      if (!expected.has(key)) problems.push(`docs.json: unknown ${sectionName}.${key} not present in contracts/spec data`);
    }
  };

  checkSection("constructors", Object.keys(signatures.constructors));
  checkSection("verbs", [...new Set([...verbs.verbs.map((v) => v.name), ...Object.keys(signatures.verbs)])]);
  checkSection("terminals", Object.keys(signatures.terminals));
  checkSection("operators", Object.keys(signatures.operators));
  checkSection("builtins", Object.keys(functions.functions));

  const checkEntries = (sectionName: "helpers" | "packs", bucket: Readonly<Record<string, HelperDocEntry>> | undefined): void => {
    if (!bucket || typeof bucket !== "object" || Object.keys(bucket).length === 0) {
      problems.push(`docs.json: ${sectionName} section must document ${sectionName === "helpers" ? "toolkit helpers" : "optional packs"}`);
      return;
    }
    for (const [key, entry] of Object.entries(bucket)) {
      if (typeof entry.summary !== "string" || !/\S.*\.$/.test(entry.summary)) {
        problems.push(`docs.json: ${sectionName}.${key} needs a non-empty sentence summary ending with a period`);
      }
      if (typeof entry.signature !== "string" || !entry.signature.trim()) {
        problems.push(`docs.json: ${sectionName}.${key} needs a signature`);
      }
    }
  };
  checkEntries("helpers", file.helpers);
  if (file.packs !== undefined) checkEntries("packs", file.packs);
  return problems;
}

export interface PackDocsFile {
  readonly source: string;
  readonly packs: Readonly<Record<string, HelperDocEntry>>;
}

/** Verify every optional subpath pack entry in spec/data/pack-docs.json has a sentence summary, signature, and 1:1 export parity with src/packs/*.ts. */
export function packDocsProblems(
  file: PackDocsFile,
  subpathsFile?: SubpathsFile,
  readSrc?: (relPath: string) => string,
): string[] {
  const problems: string[] = [];
  const bucket = file?.packs;
  if (!bucket || typeof bucket !== "object" || Object.keys(bucket).length === 0) {
    problems.push("pack-docs.json: packs section must document optional packs");
    return problems;
  }
  const hasBalancedDelims = (text: string): boolean => {
    const stack: string[] = [];
    const pairs: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
    let quote: string | undefined;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < text.length) i++;
        else if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "{" || ch === "[") stack.push(ch);
      else if (ch in pairs && stack.pop() !== pairs[ch]) return false;
    }
    return quote === undefined && stack.length === 0;
  };
  for (const [key, entry] of Object.entries(bucket)) {
    if (typeof entry.summary !== "string" || !/\S.*\.$/.test(entry.summary)) {
      problems.push(`pack-docs.json: packs.${key} needs a non-empty sentence summary ending with a period`);
    }
    if (typeof entry.signature !== "string" || !entry.signature.trim()) {
      problems.push(`pack-docs.json: packs.${key} needs a signature`);
    } else {
      const sig = entry.signature.trim();
      if (!sig.startsWith("(")) {
        problems.push(`pack-docs.json: packs.${key} signature must start with "("`);
      }
      if (!hasBalancedDelims(sig)) {
        problems.push(`pack-docs.json: packs.${key} signature has unbalanced delimiters`);
      }
    }
    if (typeof entry.example !== "string" || !entry.example.trim()) {
      problems.push(`pack-docs.json: packs.${key} needs a non-empty example`);
    } else {
      if (!entry.example.includes(key)) {
        problems.push(`pack-docs.json: packs.${key} example must call ${key}`);
      }
      const sf = ts.createSourceFile(
        `${key}.ts`,
        `async () => {\n${entry.example}\n}`,
        ts.ScriptTarget.ES2022,
        true,
      ) as ts.SourceFile & { readonly parseDiagnostics?: readonly ts.Diagnostic[] };
      const diags = sf.parseDiagnostics ?? [];
      if (diags.length > 0) {
        const msg = ts.flattenDiagnosticMessageText(diags[0]!.messageText, " ");
        problems.push(`pack-docs.json: packs.${key} example has syntax error: ${msg}`);
      }
    }
  }
  if (subpathsFile && readSrc) {
    const expected = new Set<string>();
    const hasMod = (node: ts.HasModifiers, kind: ts.SyntaxKind): boolean =>
      Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
    for (const sp of subpathsFile.subpaths) {
      if (sp.kind !== "pack" || !sp.pack) continue;
      const src = readSrc(sp.src);
      const sf = ts.createSourceFile(sp.src, src, ts.ScriptTarget.Latest, true);
      for (const st of sf.statements) {
        if (ts.isVariableStatement(st) && hasMod(st, ts.SyntaxKind.ExportKeyword)) {
          for (const d of st.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text !== sp.pack) expected.add(`${sp.pack}.${d.name.text}`);
          }
        } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && hasMod(st, ts.SyntaxKind.ExportKeyword) && st.name) {
          if (st.name.text !== sp.pack) expected.add(`${sp.pack}.${st.name.text}`);
        } else if (ts.isExportDeclaration(st) && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            if (!el.isTypeOnly && el.name.text !== sp.pack) expected.add(`${sp.pack}.${el.name.text}`);
          }
        }
      }
    }
    for (const key of [...expected].sort()) {
      if (!(key in bucket)) problems.push(`pack-docs.json: missing entry for pack export ${key}`);
    }
    for (const key of Object.keys(bucket).sort()) {
      if (!expected.has(key)) problems.push(`pack-docs.json: unknown entry ${key} not exported by src/packs/*.ts`);
    }
  }
  return problems;
}

// ---- subpaths.json (single-source package.json exports manifest, ADR 0259) --

export interface SubpathEntry {
  readonly subpath: string;
  readonly importPath: string;
  readonly pack?: string;
  readonly src: string;
  readonly distJs: string;
  readonly distDts: string;
  readonly cjsRequire?: string;
  readonly tier: "stable" | "experimental";
  readonly kind: "core" | "pack" | "integration";
  readonly runtime: string;
  readonly role: string;
  readonly budgetKey?: string;
  readonly defaultSize?: string;
  readonly demo: boolean;
  readonly demoAliases?: readonly string[];
  readonly isolation: readonly string[];
  readonly summary: string;
}

export interface SubpathsFile {
  readonly source: string;
  readonly subpaths: readonly SubpathEntry[];
}

interface PackageExportsShape {
  readonly exports?: Readonly<Record<string, { readonly types?: string; readonly import?: string; readonly default?: string; readonly require?: string }>>;
}

function expandGuideSubpathToken(token: string): string[] {
  const m = /^(.*)\{([^}]+)\}(.*)$/.exec(token);
  if (!m) return [token];
  return m[2]!.split(",").map((part) => `${m[1]!}${part.trim()}${m[3]!}`);
}

/** Verify spec/data/subpaths.json agrees 1:1 with package.json exports, docs/semver.md tiers, and src/guide.ts listings. */
export function subpathsProblems(
  subpathsFile: SubpathsFile,
  pkgText: string,
  semverMd: string,
  guideSrc: string,
): string[] {
  const problems: string[] = [];
  if (!subpathsFile || !Array.isArray(subpathsFile.subpaths) || subpathsFile.subpaths.length === 0) {
    return ["subpaths.json: missing non-empty subpaths array"];
  }
  const pkg = JSON.parse(pkgText) as PackageExportsShape;
  const exportsMap = pkg.exports ?? {};
  const bySubpath = new Map<string, SubpathEntry>();
  const importPaths = new Set<string>();
  let packCount = 0;

  for (const sp of subpathsFile.subpaths) {
    if (bySubpath.has(sp.subpath)) {
      problems.push(`subpaths.json: duplicate subpath ${sp.subpath}`);
      continue;
    }
    bySubpath.set(sp.subpath, sp);
    const expectedImportPath = sp.subpath === "." ? "@chdf/chdf" : `@chdf/chdf/${sp.subpath.slice(2)}`;
    if (sp.importPath !== expectedImportPath) {
      problems.push(`subpaths.json: ${sp.subpath} importPath is ${sp.importPath}, expected ${expectedImportPath}`);
    }
    importPaths.add(sp.importPath);
    if (sp.kind === "pack") {
      packCount++;
      if (!sp.pack) problems.push(`subpaths.json: pack subpath ${sp.subpath} is missing "pack" name`);
    }
    if (sp.tier !== "stable" && sp.tier !== "experimental") {
      problems.push(`subpaths.json: ${sp.subpath} has invalid tier ${String(sp.tier)}`);
    }
    if (sp.kind !== "core" && sp.kind !== "pack" && sp.kind !== "integration") {
      problems.push(`subpaths.json: ${sp.subpath} has invalid kind ${String(sp.kind)}`);
    }
    if (!sp.summary || !/\S.*\.$/.test(sp.summary)) {
      problems.push(`subpaths.json: ${sp.subpath} summary must end with a period`);
    }
    const exp = exportsMap[sp.subpath];
    if (!exp) {
      problems.push(`subpaths.json: ${sp.subpath} is missing from package.json exports`);
    } else {
      const wantImport = `./${sp.distJs}`;
      const wantTypes = `./${sp.distDts}`;
      if (exp.import !== wantImport) problems.push(`subpaths.json: ${sp.subpath} distJs (${wantImport}) != package.json import (${String(exp.import)})`);
      if (exp.types !== wantTypes) problems.push(`subpaths.json: ${sp.subpath} distDts (${wantTypes}) != package.json types (${String(exp.types)})`);
      if (sp.cjsRequire) {
        const wantReq = `./${sp.cjsRequire}`;
        if (exp.require !== wantReq) problems.push(`subpaths.json: ${sp.subpath} cjsRequire (${wantReq}) != package.json require (${String(exp.require)})`);
      } else {
        if (exp.require !== undefined) problems.push(`subpaths.json: ${sp.subpath} has package.json require (${exp.require}) but no cjsRequire in subpaths.json`);
        if (exp.default !== wantImport) problems.push(`subpaths.json: ${sp.subpath} default (${String(exp.default)}) must equal import (${wantImport})`);
      }
    }
  }
  for (const key of Object.keys(exportsMap)) {
    if (!bySubpath.has(key)) problems.push(`package.json: export ${key} is missing from spec/data/subpaths.json`);
  }

  // docs/semver.md stability tiers
  const stableStart = semverMd.indexOf("### Stable");
  const expStart = semverMd.indexOf("### Experimental");
  const expEnd = expStart >= 0 ? semverMd.indexOf("\n---", expStart) : -1;
  if (stableStart < 0 || expStart < 0 || expEnd < 0 || expStart <= stableStart) {
    problems.push("docs/semver.md: could not locate ### Stable and ### Experimental sections");
  } else {
    const stableSec = semverMd.slice(stableStart, expStart);
    const expSec = semverMd.slice(expStart, expEnd);
    for (const sp of subpathsFile.subpaths) {
      const needle = `\`${sp.importPath}\``;
      const inStable = stableSec.includes(needle);
      const inExp = expSec.includes(needle);
      if (sp.tier === "stable") {
        if (!inStable) problems.push(`docs/semver.md: stable subpath ${sp.importPath} missing from ### Stable section`);
        if (inExp) problems.push(`docs/semver.md: stable subpath ${sp.importPath} must not appear in ### Experimental section`);
      } else {
        if (!inExp) problems.push(`docs/semver.md: experimental subpath ${sp.importPath} missing from ### Experimental section`);
        if (inStable) problems.push(`docs/semver.md: experimental subpath ${sp.importPath} must not appear in ### Stable section`);
      }
    }
  }

  // src/guide.ts Subpaths & CLI listing (zero bytes added to dist/guide.js)
  const guideLines = guideSrc.split("\n");
  const relevantLines = guideLines.filter((l) => /"(?:Core & runtime:|Optional packs \(|Integrations & edge:)/.test(l));
  if (relevantLines.length !== 3) {
    problems.push(`src/guide.ts: expected 3 subpath listing lines in ## Subpaths & CLI, found ${relevantLines.length}`);
  } else {
    const listed = new Set<string>();
    for (const line of relevantLines) {
      const packCountMatch = /Optional packs \((\d+)\):/.exec(line);
      if (packCountMatch && Number(packCountMatch[1]) !== packCount) {
        problems.push(`src/guide.ts: Optional packs count is ${packCountMatch[1]}, expected ${packCount}`);
      }
      for (const m of line.matchAll(/@chdf\/chdf(?:\/(?:[a-z0-9_-]+|\{[^}]+\}))*/g)) {
        for (const expanded of expandGuideSubpathToken(m[0])) listed.add(expanded);
      }
    }
    for (const ip of [...importPaths].sort()) {
      if (!listed.has(ip)) problems.push(`src/guide.ts: missing subpath ${ip} in ## Subpaths & CLI`);
    }
    for (const ip of [...listed].sort()) {
      if (!importPaths.has(ip)) problems.push(`src/guide.ts: unknown subpath ${ip} in ## Subpaths & CLI`);
    }
  }
  return problems;
}

// ---- All of it --------------------------------------------------------------

const toDirUrl = (dir: string | URL): URL =>
  dir instanceof URL ? (dir.href.endsWith("/") ? dir : new URL(`${dir.href}/`)) : pathToFileURL(dir.endsWith("/") ? dir : `${dir}/`);

/** Every disagreement between the files under spec/data/ and what they mirror. */
export function dataProblems(baseDir: string | URL = root): string[] {
  const base = toDirUrl(baseDir);
  const readAt = (path: string): string => readFileSync(new URL(path, base), "utf8");
  const spec = readAt("spec/spec.md");
  const contractsPath = new URL("spec/contracts.ts", base).pathname;
  const contracts = readFileSync(contractsPath, "utf8");
  const file = (name: string): unknown => JSON.parse(readAt(`spec/data/${name}`));
  const types = typesTable(contractsPath);
  const verbsFile = file("verbs.json") as VerbsFile;
  const functionsFile = file("functions.json") as FunctionsFile;
  const signaturesFile = file("signatures.json") as SignaturesFile;
  const subpathsFile = file("subpaths.json") as SubpathsFile;
  const pkgText = readAt("package.json");
  return [
    ...errorsProblems(spec, contracts, file("errors.json") as ErrorsFile),
    ...verbsProblems(spec, verbsFile),
    ...reductionsProblems(spec, contracts, file("reductions.json") as ReductionsFile),
    ...typesProblems(file("types.json"), types),
    ...opaqueProblems(spec, types),
    ...functionsProblems(functionsFile, functionsTable(contracts, types)),
    ...rulesProblems(file("rules.json"), rulesTable(readAt("LAWS.md"))),
    ...fixesProblems(file("fixes.json"), fixesTable(file("errors.json") as ErrorsFile)),
    ...fixesProblems(file("error-fixes.json"), errorFixesTable(file("errors.json") as ErrorsFile), "error-fixes.json"),
    ...fixesProblems(file("advisory-fixes.json"), advisoryFixesTable(file("errors.json") as ErrorsFile), "advisory-fixes.json"),
    ...cellsProblems(file("cells.json"), cellsTable(file("reductions.json") as ReductionsFile)),
    ...signaturesProblems(signaturesFile, signaturesTable(contracts, pkgText, readAt("dogfood/golden/surface.txt"), contractsPath)),
    ...docsProblems(file("docs.json") as DocsFile, signaturesFile, verbsFile, functionsFile),
    ...packDocsProblems(file("pack-docs.json") as PackDocsFile, subpathsFile, readAt),
    ...subpathsProblems(subpathsFile, pkgText, readAt("docs/semver.md"), readAt("src/guide.ts")),
  ];
}

if (import.meta.main) {
  if (process.argv.includes("--write")) {
    const contracts = read("spec/contracts.ts");
    let was: ReductionsFile = { servers: [], cells: [], unknown: [] };
    try {
      was = JSON.parse(read("spec/data/reductions.json")) as ReductionsFile;
    } catch {
      // The first cut: nothing is established.
    }
    const id = (cell: Cell): string => JSON.stringify([cell.kernel, cell.combinators, cell.scope]);
    const established = new Set(was.cells.map(id));
    const reductions = { source: "spec/contracts.ts (Kernel, ReductionCell), by tools/data.ts", version: "0", servers: was.servers, cells: was.cells, unknown: reductionCells(contracts).filter((cell) => !established.has(id(cell))).map((cell) => ({ ...cell, waits: waitsFor(cell) })) };
    writeFileSync(new URL("spec/data/reductions.json", root), `${render(reductions)}\n`);
    writeFileSync(new URL("spec/data/cells.json", root), `${JSON.stringify(cellsTable(reductions), null, 2)}\n`);
    // Before the library is loaded: it imports these files.
    const errorsData = JSON.parse(read("spec/data/errors.json")) as ErrorsFile;
    writeFileSync(new URL("spec/data/fixes.json", root), `${JSON.stringify(fixesTable(errorsData), null, 2)}\n`);
    writeFileSync(new URL("spec/data/error-fixes.json", root), `${JSON.stringify(errorFixesTable(errorsData), null, 2)}\n`);
    writeFileSync(new URL("spec/data/advisory-fixes.json", root), `${JSON.stringify(advisoryFixesTable(errorsData), null, 2)}\n`);
    writeFileSync(new URL("spec/data/signatures.json", root), `${render(signaturesTable(contracts, read("package.json"), read("dogfood/golden/surface.txt")))}\n`);
    // The walk needs the library and an engine, which the checks above must not: the gate reads this file alone.
    const [{ Engine }, { census, prepare }] = await Promise.all([import("../dogfood/engine.ts"), import("../test/typetable.ts")]);
    const engine = new Engine();
    prepare(engine);
    const run = census(engine);
    if (run.problems.length) throw new Error(`The type table does not hold on ${run.server}, so there is no run to cite:\n${run.problems.join("\n")}`);
    const { source, ...table } = typesTable();
    const cited: Established = { by: "test/typetable.ts", server: run.server, cells: run.cells, instances: run.instances, agree: run.agree, refused: run.refused, disagree: run.disagree, notBuilt: run.notBuilt };
    writeFileSync(new URL("spec/data/types.json", root), `${render({ source, established: cited, ...table })}\n`);
    writeFileSync(new URL("spec/data/functions.json", root), `${render(functionsTable(contracts, { source, ...table }))}\n`);
    writeFileSync(new URL("spec/data/rules.json", root), `${render(rulesTable(read("LAWS.md")))}\n`);
  }
  const problems = dataProblems();
  console.log(problems.length ? problems.join("\n") : "data: the files under spec/data/ agree with the spec and the contracts");
  process.exit(problems.length ? 1 : 0);
}
