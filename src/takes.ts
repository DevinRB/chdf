// What a member takes, held at run time. The static types hold a TypeScript caller to the contracts; a plan built from
// JavaScript, or by an agent that guessed an option's name, is held here. An argument or an option a member does not
// take is refused with `E-TYPE`, never dropped: a dropped option is a wrong query (decisions/0037, issue #154).

import { fail, nearest } from "./errors.ts";

/**
 * What a member takes, as the contracts give it: at most this many arguments, and where its last parameter is a record
 * of options, the options it has. `"2 offset"` is `limit(n, options?: { offset })`; `1` is one argument and no options.
 * A member whose contract has a rest parameter has no shape.
 */
export type Shape = number | string;

/** One argument more than `most` is refused, never dropped. */
export function atMost(what: string, most: number, given: number): void {
  if (given > most) {
    fail("E-TYPE", `${what} takes ${most ? `at most ${most} argument${most > 1 ? "s" : ""}` : "no argument"}, and was given ${given}.`, {
      suggestion: most ? `Pass at most ${most} argument${most > 1 ? "s" : ""} to ${what}.` : `Call ${what} with no arguments.`,
    });
  }
}

/** True for plain record objects across realms (`Object.prototype` or `null` prototype; excludes arrays, Dates, Maps, instances). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * The options record a member takes, each key one it knows, or `E-TYPE` naming those it has. Undefined is no options,
 * and so is a record with no keys. A record is a plain object: not an array, an expression, a frame or a placeholder.
 * Plain is told by the shape of the prototype chain and not by identity with this realm's `Object.prototype`, so a
 * record made in another realm (an iframe, a `vm` context) is one too.
 */
export function given(options: unknown, what: string, ...known: readonly string[]): Record<string, unknown> {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    return fail("E-TYPE", `${what} takes a record of options.`, {
      suggestion: known.length ? `Pass a plain object with keys from: ${known.join(", ")}.` : `Pass a plain options object or omit it.`,
    });
  }
  for (const key of Object.keys(options as object)) {
    if (!known.includes(key)) {
      const guess = known.length ? nearest(key, known) : undefined;
      fail("E-TYPE", `${what} takes no option ${JSON.stringify(key)}${known.length ? `: it takes ${known.join(", ")}` : ""}.`, {
        suggestion: guess
          ? `Did you mean ${JSON.stringify(guess)}? Supported options: ${known.join(", ")}.`
          : known.length
            ? `Use only supported options: ${known.join(", ")}.`
            : `Remove unknown option ${JSON.stringify(key)}.`,
      });
    }
  }
  return options as Record<string, unknown>;
}

/** `fn`, held to its shape: the count of its arguments, and the keys of its record of options when it is given one. */
export function takes<F extends (...args: never[]) => unknown>(what: string, shape: Shape, fn: F): F {
  const [most, ...known] = String(shape).split(" ");
  const n = Number(most);
  return function (this: unknown, ...args: unknown[]): unknown {
    atMost(what, n, args.length);
    if (known.length && args.length === n) given(args[n - 1], what, ...known);
    return (fn as unknown as (...args: unknown[]) => unknown).apply(this, args);
  } as unknown as F;
}

/** Each method of `target` that `shapes` names, held to its shape. Called on a prototype before it is frozen. */
export function strict(target: object, shapes: Readonly<Record<string, Shape>>): void {
  for (const name in shapes) {
    const fn = (target as Record<string, (...args: never[]) => unknown>)[name]!;
    Object.defineProperty(target, name, { value: takes(name, shapes[name]!, fn), writable: true, configurable: true });
  }
}
