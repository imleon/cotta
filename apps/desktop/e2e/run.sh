#!/bin/sh
# Runs the end-to-end scenarios (e2e/*.json) against an installed Cotta.app, on the build Mac (release.yml, e2e job).
#   e2e/run.sh <Cotta.app> <output folder>
# A scenario is a Rune script (`{"t": seconds, "type": "tap", "key": …}` events, often none); its `.expect` file lists
# what must be in the app's element tree once it has run: one string per line, matched as is (`#` lines are notes;
# `# at: N` takes the tree N seconds in, `# size: WxH` sets the window).
# Each writes <name>.png and <name>.0.json (the tree) to the output folder, and fails if it runs longer than
# E2E_SCENARIO_LIMIT seconds (default 120). Exits 1 if any scenario fails.
set -u
app=$1
out=$2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
failed=0
limit=${E2E_SCENARIO_LIMIT:-120}
for scenario in "$here"/*.json; do
  name=$(basename "$scenario" .json)
  at=$(sed -n 's/^# at: *//p' "$here/$name.expect" | head -1)
  at=${at:-20}
  size=$(sed -n 's/^# size: *//p' "$here/$name.expect" | head -1)
  size=${size:-1280x820}
  echo "== $name (tree at ${at}s)"
  # A scenario that hangs (a Keychain prompt, a stuck screen) is stopped after $limit seconds instead of holding the
  # job until its own timeout, and its threads' stacks are sampled first (<name>.sample.txt) to show where it hangs.
  "$app/Contents/MacOS/cotta" --script "$scenario" --realtime --size "$size" \
    --snap "$out/$name.png" --at "$at" --tree "$out/$name" --tree-at "$at" > "$out/$name.log" 2>&1 &
  pid=$!
  waited=0
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$limit" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  tree="$out/$name.0.json"
  if kill -0 "$pid" 2>/dev/null; then
    sample "$pid" 3 -file "$out/$name.sample.txt" > /dev/null 2>&1
    kill "$pid" 2>/dev/null
    sleep 2
    kill -9 "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    echo "   FAILED: still running after ${limit}s, stopped (see $name.log, and $name.sample.txt for where it hung)"
    tail -5 "$out/$name.log"
    # The main thread's stack, the usual place a stuck screen is stuck.
    [ -f "$out/$name.sample.txt" ] && sed -n '/Thread_[0-9]*.*DispatchQueue_1/,/^ *Thread_/p' "$out/$name.sample.txt" | head -40
    failed=1
    continue
  fi
  wait "$pid"
  code=$?
  if [ $code -ne 0 ] || [ ! -f "$tree" ]; then
    echo "   FAILED: the app exited $code without a tree (see $name.log)"
    tail -5 "$out/$name.log"
    failed=1
    continue
  fi
  while IFS= read -r line; do
    case "$line" in ''|'#'*) continue ;; esac
    if grep -qF -- "$line" "$tree"; then
      echo "   ok: $line"
    else
      echo "   FAILED: not in the tree: $line"
      failed=1
    fi
  done < "$here/$name.expect"
done
exit $failed
