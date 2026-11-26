// E1: a Node process to attach a debugger to. complete.mjs starts it with
// --inspect and asks it what Chrome DevTools would ask a Node process.
import { bundle } from "./common.mjs";

(0, eval)(await bundle());
(0, eval)("globalThis.__s = globalThis.E1.subjects(); Object.assign(globalThis, globalThis.__s.values); 0");
console.error("E1 ready");
setInterval(() => {}, 1 << 30);
