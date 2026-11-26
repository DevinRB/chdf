// E1: a small client for the Firefox Remote Debugging Protocol, which is what
// the Firefox DevTools front end speaks to the browser. A packet is the byte
// length in decimal, a colon, and that many bytes of JSON.
//
// Firefox is not a dependency and is not in this repository: firefox() takes the
// path of a stock build (see README.md for the one that was used).

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

class Rdp {
  #socket;
  #buffer = Buffer.alloc(0);
  #waiting = new Map(); // actor -> resolvers; replies from one actor come in the order asked
  #events = [];
  #listeners = new Set();
  constructor(socket) {
    this.#socket = socket;
    socket.on("data", (chunk) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      for (;;) {
        const colon = this.#buffer.indexOf(58);
        if (colon < 0) return;
        const length = Number(this.#buffer.subarray(0, colon).toString());
        if (this.#buffer.length < colon + 1 + length) return;
        const packet = JSON.parse(this.#buffer.subarray(colon + 1, colon + 1 + length).toString());
        this.#buffer = this.#buffer.subarray(colon + 1 + length);
        this.#receive(packet);
      }
    });
  }
  #receive(packet) {
    // An event names its type; a reply to a request does not, unless it is an error.
    const queue = this.#waiting.get(packet.from);
    if (queue?.length && (packet.type === undefined || packet.error !== undefined)) return void queue.shift()(packet);
    for (const listener of this.#listeners) if (listener(packet)) return void this.#listeners.delete(listener);
    this.#events.push(packet);
  }
  /** One request, and its reply. */
  request(to, type, more = {}) {
    return new Promise((resolve, reject) => {
      if (!this.#waiting.has(to)) this.#waiting.set(to, []);
      this.#waiting.get(to).push((packet) => (packet.error ? reject(new Error(`${type}: ${packet.error} ${packet.message ?? ""}`)) : resolve(packet)));
      const text = JSON.stringify({ to, type, ...more });
      this.#socket.write(`${Buffer.byteLength(text)}:${text}`);
    });
  }
  /** The first event, past or future, that `match` accepts. */
  event(match, timeoutMs = 60_000) {
    const at = this.#events.findIndex(match);
    if (at >= 0) return Promise.resolve(this.#events.splice(at, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no such event in time")), timeoutMs);
      this.#listeners.add((packet) => (match(packet) ? (clearTimeout(timer), resolve(packet), true) : false));
    });
  }
  close() {
    this.#socket.destroy();
  }
}

const connect = (port) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });

/**
 * Starts headless Firefox on `url` with its debugger server, and returns the web
 * console actor of that page with two helpers: evaluate(text) and autocomplete(text).
 */
export async function firefox(binary, url, port = 6080) {
  const profile = mkdtempSync(path.join(os.tmpdir(), "e1-firefox-"));
  writeFileSync(
    path.join(profile, "user.js"),
    [
      ["devtools.debugger.remote-enabled", true],
      ["devtools.chrome.enabled", true],
      ["devtools.debugger.prompt-connection", false],
      ["browser.shell.checkDefaultBrowser", false],
      ["datareporting.policy.dataSubmissionEnabled", false],
      ["toolkit.telemetry.enabled", false],
      ["app.update.enabled", false],
      ["browser.aboutwelcome.enabled", false],
      ["browser.startup.homepage_override.mstone", "ignore"],
    ]
      .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
      .join("\n"),
  );
  const child = spawn(binary, ["--headless", "--no-remote", "--profile", profile, "--start-debugger-server", String(port), url], { stdio: "ignore" });
  let socket;
  for (let attempt = 0; attempt < 120 && !socket; attempt++) {
    await new Promise((r) => setTimeout(r, 500));
    socket = await connect(port).catch(() => undefined);
  }
  if (!socket) {
    child.kill();
    throw new Error("Firefox did not open its debugger server");
  }
  const rdp = new Rdp(socket);
  await rdp.event((p) => p.from === "root" && p.applicationType !== undefined);
  let target;
  for (let attempt = 0; attempt < 60 && !target; attempt++) {
    const { tabs } = await rdp.request("root", "listTabs");
    const tab = tabs.find((t) => t.url === url) ?? (attempt > 20 ? tabs[0] : undefined);
    if (tab) target = (await rdp.request(tab.actor, "getTarget")).frame;
    else await new Promise((r) => setTimeout(r, 500));
  }
  if (!target) throw new Error("no tab");
  const consoleActor = target.consoleActor;
  const evaluate = async (text, options = {}) => {
    const { resultID } = await rdp.request(consoleActor, "evaluateJSAsync", { text, ...options });
    const done = await rdp.event((p) => p.type === "evaluationResult" && p.resultID === resultID, 30 * 60_000);
    if (done.hasException) throw new Error(`evaluate: ${done.exceptionMessage}`);
    return done;
  };
  const autocomplete = (text, more = {}) => rdp.request(consoleActor, "autocomplete", { text, cursor: text.length, ...more });
  const close = async () => {
    rdp.close();
    child.kill();
    await new Promise((r) => child.once("exit", r));
    rmSync(profile, { recursive: true, force: true });
  };
  return { rdp, target, consoleActor, evaluate, autocomplete, close };
}
