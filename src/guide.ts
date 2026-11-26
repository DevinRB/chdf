// chdf/guide: an entry point of its own (spec §3.2, decision 0022).
//
// The guide (spec §3.2, §14): the whole DSL in one reading, for a person or a
// model. Every line below a heading is rendered from a file under spec/data/,
// so the guide cannot say what the data does not: verbs.json, types.json,
// rules.json and errors.json. Nothing about the DSL is written here.
//
// The data travels with this entry point and not with `chdf`: nothing the core
// entry point imports may import this file, and this file imports no code.

import type * as C from "../spec/contracts.ts";
import errors from "../spec/data/errors.json" with { type: "json" };
import rules from "../spec/data/rules.json" with { type: "json" };
import types from "../spec/data/types.json" with { type: "json" };
import verbs from "../spec/data/verbs.json" with { type: "json" };

/** Rows that say the same thing are said once: `a, b: text`. */
function grouped(rows: readonly (readonly [name: string, text: string])[]): string[] {
  const names = new Map<string, string[]>();
  for (const [name, text] of rows) names.set(text, [...(names.get(text) ?? []), name]);
  return [...names].map(([text, group]) => `${group.join(", ")}: ${text}`);
}

/** What every type offers, then what each type adds to that. */
function operators(table: Readonly<Record<string, readonly string[]>>): string[] {
  const lists = Object.values(table);
  const shared = (lists[0] ?? []).filter((name) => lists.every((list) => list.includes(name)));
  const more = Object.entries(table).map(([type, list]) => [type, list.filter((name) => !shared.includes(name)).join(" ") || "nothing more"] as const);
  return [`every type: ${shared.join(" ")}`, ...grouped(more)];
}

const sentence = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`);

function render(): string {
  const codes = Object.entries(errors.codes);
  return [
    "# chdf guide",
    `${verbs.verbs.length} verbs, ${types.types.length} types, ${rules.laws.length} laws, ${rules.rules.length} rules, ${codes.length} codes. Generated from spec/data/; §n is a section of spec/spec.md.`,
    "",
    "## Verbs",
    "verb: output schema; output order. Notes.",
    ...verbs.verbs.map((verb) => `${verb.name}: ${verb.schema}; order ${verb.order}.${verb.notes && ` ${sentence(verb.notes)}`}`),
    "",
    "## Roles",
    "What each verb, and each of the other operations below them, does to the roles of its input (L12).",
    ...grouped([...verbs.verbs, ...verbs.propagation].filter((row) => row.clocks !== null).map((row) => [row.name, `clocks: ${row.clocks} Measures: ${row.measures}`])),
    "",
    "## Expressions",
    `Types: ${types.types.join(" ")}.`,
    "On a row expression:",
    ...operators(types.operators.row),
    "On a reduction:",
    ...operators(types.operators.agg),
    "",
    "## Laws",
    ...rules.laws.map((law) => `${law.id}. For all ${law.forAll}: ${sentence(law.holds)}`),
    "",
    "## Rules",
    ...rules.rules.map((rule) => `${rule.id}. ${rule.rule}`),
    "",
    "## Codes",
    "code. When it is raised. Fix: what to do. E- stops the compile; A- is an advisory.",
    ...codes.map(([code, entry]) => `${code}. ${sentence(entry.when)} Fix: ${entry.fix}`),
    "",
  ].join("\n");
}

/** The whole DSL for this version, as `chdf guide` prints it. Rendered from the data files on each call (spec §14). */
export const guide: typeof C.guide = render;
