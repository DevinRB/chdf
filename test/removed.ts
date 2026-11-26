// L10, the strict way: a process in which `fetch`, `Date.now`, `Math.random`, the
// timers and storage do not exist, removed before the library is loaded, so not
// even importing it may need one. test/builders.test.ts starts this file as a
// child process and reads the line it prints.
//
//   node test/removed.ts            the builder surface, with the globals gone
//   node test/removed.ts --control  the same, and one more builder that needs a timer: it must fail
//
// The clock is taken away as far as a language allows: `Date.now` is deleted, and
// a `Date` made from nothing throws. A `Date` made from a value is arithmetic.

const global = globalThis as Record<string, unknown>;
const RealDate = Date;
const removed: string[] = [];
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate", "localStorage", "sessionStorage", "indexedDB", "caches"]) {
  if (delete global[name] && !(name in global)) removed.push(name);
}
class Clockless extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) throw new Error("new Date() was called");
    super(...(args as [number]));
  }
}
delete (Clockless as unknown as { now?: unknown }).now;
delete (RealDate as unknown as { now?: unknown }).now;
global["Date"] = Clockless;
delete (Math as unknown as { random?: unknown }).random;
delete (global["performance"] as { now?: unknown } | undefined)?.now;
const crypto = global["crypto"] as { getRandomValues?: unknown; randomUUID?: unknown } | undefined;
if (crypto) Object.defineProperties(crypto, { getRandomValues: { value: undefined }, randomUUID: { value: undefined } });
removed.push("Date.now", "new Date()", "Math.random", "performance.now");

const gone = ["fetch", "setTimeout", "setInterval", "setImmediate", "localStorage", "sessionStorage", "indexedDB"].every((name) => typeof global[name] === "undefined") && typeof (Date as { now?: unknown }).now === "undefined" && typeof (Math as { random?: unknown }).random === "undefined";

// Only now is the library loaded.
const { checkL2, checkL10, frames } = await import("./builders.ts");
const { probe } = await import("../dogfood/uses.ts");

const L10 = checkL10(true);
const wrong = [...L10.wrong, ...checkL2()];
if (process.argv.includes("--control")) {
  // What a builder that needs a timer looks like from here.
  try {
    probe.limit((setTimeout(() => undefined, 0), 1));
  } catch (error) {
    wrong.push(`the control: ${String(error)}`);
  }
}
process.stdout.write(`${JSON.stringify({ gone, removed, frames: Object.keys(frames).length, caught: L10.caught, wrong })}\n`);
process.exitCode = wrong.length ? 1 : 0;
