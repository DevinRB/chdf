// Resident memory of a process, from /proc (Linux only).

import { readFileSync, writeFileSync } from "node:fs";

const field = (pid, name) => {
  const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith(name + ":"));
  return line ? parseInt(line.slice(name.length + 1), 10) * 1024 : NaN;
};

/** Current resident set, in bytes. */
export const rss = (pid) => field(pid, "VmRSS");

/** The high-water mark of the resident set since the process started or since resetPeak, in bytes. */
export const peakRss = (pid) => field(pid, "VmHWM");

/** Resets the high-water mark to the current resident set. */
export const resetPeak = (pid) => writeFileSync(`/proc/${pid}/clear_refs`, "5");
