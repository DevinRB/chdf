#!/usr/bin/env bash
# E11: what the `type cost` gate adds to `npm run gates`. Alternates the gates
# without it and with it, so that both see the same weather on a shared machine.
#
#   bash experiments/E11/gate-time.sh [rounds]
#
# Prints one line per round: load average, seconds without, seconds with.
set -euo pipefail
rounds="${1:-7}"
# Every gate but `type cost`.
mapfile -t others < <(node tools/gates.ts no-such-gate 2>&1 | sed -n 's/.*Gates: //p' | tail -n 1 | tr ',' '\n' | sed 's/^ //' | grep -v '^type cost$')
seconds() { node tools/gates.ts "$@" | sed -n 's/.* in \([0-9.]*\)s$/\1/p'; }
for _ in $(seq "$rounds"); do
  load="$(cut -d' ' -f1 /proc/loadavg)"
  without="$(seconds "${others[@]}")"
  with="$(seconds)"
  echo "load ${load}  without ${without}s  with ${with}s"
done
