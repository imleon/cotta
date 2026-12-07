#!/bin/sh
# Puts a made-up Claude Code session (nothing from a real conversation) where the daemon finds sessions, for the
# end-to-end scenarios: a Bash call with a 200-line result, a Read whose result is past the timeline's 64 KB cut, and
# an Agent call with its subagent's transcript. Its timestamps are now, so it is the newest session and opens at launch.
set -eu
cwd="$HOME/cotta-e2e"
dir="$HOME/.claude/projects/$(printf '%s' "$cwd" | sed 's/[^A-Za-z0-9]/-/g')"
session=0e2e0000-0000-4000-8000-000000000001
agent=e2efixture1
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
mkdir -p "$cwd" "$dir/$session/subagents"

count=$(awk 'BEGIN { for (i = 1; i <= 200; i++) printf "line %d\\n", i }')
big=$(awk 'BEGIN { for (i = 1; i <= 1500; i++) printf "%04d the quick brown fox jumps over the lazy dog again\\n", i }')

line() { # type uuid parent sidechain body
  extra=""
  [ "$4" = true ] && extra=",\"agentId\":\"$agent\""
  printf '{"type":"%s","uuid":"%s","parentUuid":%s,"sessionId":"%s","cwd":"%s","version":"2.1.0","userType":"external","isSidechain":%s,"timestamp":"%s"%s,%s}\n' \
    "$1" "$2" "$3" "$session" "$cwd" "$4" "$now" "$extra" "$5"
}
said() { printf '"message":{"id":"msg_%s","type":"message","role":"assistant","model":"claude-opus-5-5","content":[%s],"stop_reason":"%s","usage":{"input_tokens":1,"output_tokens":1}}' "$1" "$2" "$3"; }
text() { printf '{"type":"text","text":"%s"}' "$1"; }
use() { printf '{"type":"tool_use","id":"%s","name":"%s","input":%s}' "$1" "$2" "$3"; }
result() { printf '"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","content":%s}]}' "$1" "$2"; }

{
  line user e2e-u1 null false '"message":{"role":"user","content":"Show me the e2e fixture"}'
  line assistant e2e-a1 '"e2e-u1"' false "$(said 1 "$(use toolu_e2e_bash Bash '{"command":"seq 1 200","description":"Count to 200"}')" tool_use)"
  line user e2e-r1 '"e2e-a1"' false "$(result toolu_e2e_bash "\"$count\""),\"toolUseResult\":{\"stdout\":\"$count\",\"stderr\":\"\",\"interrupted\":false}"
  line assistant e2e-a2 '"e2e-r1"' false "$(said 2 "$(text 'Now a long file.')" end_turn)"
  line assistant e2e-a3 '"e2e-a2"' false "$(said 3 "$(use toolu_e2e_read Read "{\"file_path\":\"$cwd/big.txt\"}")" tool_use)"
  line user e2e-r3 '"e2e-a3"' false "$(result toolu_e2e_read "\"$big\"")"
  line assistant e2e-a4 '"e2e-r3"' false "$(said 4 "$(text 'Next, a subagent.')" end_turn)"
  line assistant e2e-a5 '"e2e-a4"' false "$(said 5 "$(use toolu_e2e_agent Agent '{"description":"Explore the fixture","subagent_type":"Explore","prompt":"List the fixture files."}')" tool_use)"
  line user e2e-r5 '"e2e-a5"' false "$(result toolu_e2e_agent '[{"type":"text","text":"The fixture has a long count and a long file."}]'),\"toolUseResult\":{\"status\":\"completed\",\"agentId\":\"$agent\",\"content\":[{\"type\":\"text\",\"text\":\"The fixture has a long count and a long file.\"}],\"totalDurationMs\":1000}"
  line assistant e2e-a6 '"e2e-r5"' false "$(said 6 "$(text 'Done.')" end_turn)"
} > "$dir/$session.jsonl"

printf '{"agentType":"Explore","description":"Explore the fixture"}\n' > "$dir/$session/subagents/agent-$agent.meta.json"
{
  line user e2e-s1 null true '"message":{"role":"user","content":"List the fixture files."}'
  line assistant e2e-s2 '"e2e-s1"' true "$(said s2 "$(use toolu_e2e_glob Glob '{"pattern":"*"}')" tool_use)"
  line user e2e-s3 '"e2e-s2"' true "$(result toolu_e2e_glob '"big.txt"')"
  line assistant e2e-s4 '"e2e-s3"' true "$(said s4 "$(text 'big.txt is the only file.')" end_turn)"
} > "$dir/$session/subagents/agent-$agent.jsonl"
echo "Fixture session $session in $dir"
