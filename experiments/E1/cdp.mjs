// E1: the Chrome DevTools Protocol calls the DevTools console makes to complete
// `expression.` and `expression[`, issued in the same order with the same
// arguments. `send(method, params)` is any CDP session: a page in Chromium, or
// Node's own inspector.
//
// Transcribed from the DevTools front end, as read on 2026-11-26:
//   front_end/ui/components/text_editor/javascript.ts   completePropertiesInner, evaluateExpression
//   front_end/core/sdk/RemoteObject.ts                  getOwnProperties, getAllProperties, doGetProperties
//
//   1. Runtime.evaluate         the expression, with throwOnSideEffect and a 500 ms limit
//   2. while it is a Proxy:     Runtime.getProperties (own), and continue with its [[Target]]
//   3. Runtime.getProperties    ownProperties: false, accessorPropertiesOnly: false,
//                               nonIndexedPropertiesOnly: true, generatePreview: false
//   4. keep what is not a symbol and, after a dot, is an identifier
//   5. Runtime.releaseObjectGroup
//
// This is the protocol, not the panel: what the front end then draws, and how it
// filters as a person types, is not exercised here.

const SPAN_IDENT = /^#?(?:[$_\p{ID_Start}])(?:[$_‌‍\p{ID_Continue}])*$/u;

export async function devtoolsComplete(send, expression, quoted) {
  const calls = [];
  const call = async (method, params) => {
    calls.push(method);
    return send(method, params);
  };
  const evaluated = await call("Runtime.evaluate", { expression, objectGroup: "completion", includeCommandLineAPI: true, silent: true, returnByValue: false, generatePreview: false, throwOnSideEffect: true, timeout: 500, replMode: true });
  if (evaluated.exceptionDetails || !evaluated.result) {
    return { names: [], calls, refused: evaluated.exceptionDetails?.exception?.description ?? evaluated.exceptionDetails?.text ?? "no object" };
  }
  let object = evaluated.result;
  let unwrapped = 0;
  while (object.type === "object" && object.subtype === "proxy") {
    const own = await call("Runtime.getProperties", { objectId: object.objectId, ownProperties: true, accessorPropertiesOnly: false, nonIndexedPropertiesOnly: false, generatePreview: false });
    const inner = own.internalProperties?.find((p) => p.name === "[[Target]]")?.value;
    if (!inner) break;
    object = inner;
    unwrapped++;
  }
  const names = [];
  let accessors = 0;
  if (object.type === "object" || object.type === "function") {
    const all = await call("Runtime.getProperties", { objectId: object.objectId, ownProperties: false, accessorPropertiesOnly: false, nonIndexedPropertiesOnly: true, generatePreview: false });
    for (const prop of all.result ?? []) {
      if (prop.get || prop.set) accessors++;
      if (!prop.symbol && (quoted || SPAN_IDENT.test(prop.name))) names.push(prop.name);
    }
  }
  await call("Runtime.releaseObjectGroup", { objectGroup: "completion" });
  return { names, calls, unwrapped, accessors };
}

/** What the console does to print a value: one evaluation with a preview. */
export const devtoolsPrint = (send, expression) =>
  send("Runtime.evaluate", { expression, objectGroup: "console", includeCommandLineAPI: true, silent: false, returnByValue: false, generatePreview: true, userGesture: true, awaitPromise: false, replMode: true });

/** How many objects with this prototype are alive, after a collection. */
export async function liveInstances(send, prototypeExpression) {
  await send("HeapProfiler.collectGarbage").catch(() => undefined);
  const prototype = await send("Runtime.evaluate", { expression: prototypeExpression, objectGroup: "e1" });
  const found = await send("Runtime.queryObjects", { prototypeObjectId: prototype.result.objectId, objectGroup: "e1" });
  const length = await send("Runtime.callFunctionOn", { objectId: found.objects.objectId, functionDeclaration: "function () { return this.length; }", returnByValue: true });
  await send("Runtime.releaseObjectGroup", { objectGroup: "e1" });
  return length.result.value;
}
