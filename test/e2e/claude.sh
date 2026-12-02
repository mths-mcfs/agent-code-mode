#!/usr/bin/env bash
# End-to-end check on a real Claude Code (needs a logged-in `claude`; not run in CI).
#
#   test/e2e/claude.sh <empty work dir> [extra claude flags...]
#
# Builds the package and runs two cases, each in its own project under
# <work dir>, configured with
# `agent-code-mode install --host claude --scope project --local --write` plus
# the example deny-rm PreToolUse hook:
#   sandbox  Claude's sandbox with auto-allow, in the default mode;
#   bypass   no sandbox, with --permission-mode bypassPermissions.
# Each asks Claude (claude -p) to use the run tool to write a.txt, read it back,
# run `cat a.txt` and then `rm a.txt` with bash.
# Pass, in both cases: write, read and cat allowed, cat exits 0 printing the
# file, rm denied by the hook, a.txt still exists.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
work=${1:?usage: test/e2e/claude.sh <empty work dir> [extra claude flags...]}
shift
mkdir -p "$work"
work=$(cd "$work" && pwd)

(cd "$repo" && npm run build >/dev/null)
cli="$repo/dist/cli.js"

code='const writeResult = await write({ path: "a.txt", content: "hello" });
const readResult = await read({ path: "a.txt" });
const catResult = await bash({ command: "cat a.txt" });
let rmResult;
try {
  rmResult = await bash({ command: "rm a.txt" });
} catch (e) {
  rmResult = `${e.name}: ${e.message}`;
}
return { writeResult, readResult, catResult, rmResult };'
prompt="Call the mcp__agent-code-mode__run tool exactly once, with exactly this code argument and no other argument:

$code

Then report each result in one short line per step. Do not use any other tool."

# run_case <name> <sandbox: on|off> [claude flags...]: prints the calls and PASS or FAIL, returns 1 on FAIL.
# set -e does not hold inside a function called before `||`, so each step returns its own failure.
run_case() {
  local name=$1 sandbox=$2
  shift 2
  local dir="$work/$name"
  local project="$dir/project" log="$dir/run-log.jsonl"
  rm -rf "$dir" || return 1
  mkdir -p "$project/.claude" || return 1
  cp "$repo/test/e2e/deny-rm.sh" "$project/.claude/deny-rm.sh" || return 1
  (cd "$project" && node "$cli" install --host claude --scope project --local --write >"$dir/install.txt") || return 1

  node - "$project" "$log" "$sandbox" <<'JS' || return 1
const fs = require('node:fs');
const [project, log, sandbox] = process.argv.slice(2);
const settingsFile = `${project}/.claude/settings.json`;
const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: `sh "${project}/.claude/deny-rm.sh"` }] });
if (sandbox === 'on') settings.sandbox = { enabled: true, autoAllowBashIfSandboxed: true };
fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
const mcpFile = `${project}/.mcp.json`;
const mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
mcp.mcpServers['agent-code-mode'].env = { AGENT_CODE_MODE_LOG: log };
fs.writeFileSync(mcpFile, JSON.stringify(mcp, null, 2) + '\n');
JS

  (cd "$project" && claude -p --model claude-haiku-5-5 --setting-sources project --strict-mcp-config --mcp-config "$project/.mcp.json" \
    --tools "" --allowedTools mcp__agent-code-mode__run Write \
    --output-format stream-json --verbose "$@" "$prompt" >"$dir/transcript.jsonl") || return 1

  echo "== $name: transcript $dir/transcript.jsonl, server log $log"
  node - "$log" "$project/a.txt" "$dir/transcript.jsonl" <<'JS'
const fs = require('node:fs');
const [log, file, transcript] = process.argv.slice(2);
const runs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)).filter((r) => r.event === 'run') : [];
for (const r of runs) {
  console.log(`run: host=${r.host} permissionMode=${r.permissionMode} (source ${r.sources.permissionMode})`);
  for (const c of r.calls) console.log(`  ${c.id} ${c.summary} -> ${c.decision}${c.reason ? `: ${c.reason}` : ''}`);
}
// All four calls must come from one run: write, read and cat allowed, rm denied by the hook.
const passed = runs.some((r) => {
  const write = r.calls.find((c) => c.summary.startsWith('write a.txt'));
  const read = r.calls.find((c) => c.summary.startsWith('read a.txt'));
  const cat = r.calls.find((c) => /^bash .*cat a\.txt/.test(c.summary));
  const rm = r.calls.find((c) => /^bash .*rm a\.txt/.test(c.summary));
  return write?.decision === 'allowed' && read?.decision === 'allowed' && cat?.decision === 'allowed' && rm?.decision === 'denied' && /^hook:/.test(rm.reason ?? '');
});
// The cat result, as the run tool returned it: some bash result with exit 0 and the file's text.
const texts = [];
for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
  if (line.trim() === '') continue;
  const content = JSON.parse(line).message?.content;
  for (const item of Array.isArray(content) ? content : []) {
    if (item.type !== 'tool_result') continue;
    for (const part of typeof item.content === 'string' ? [{ text: item.content }] : (item.content ?? [])) if (typeof part.text === 'string') texts.push(part.text);
  }
}
const catRan = (v) => v !== null && typeof v === 'object' && ((v.exitCode === 0 && typeof v.stdout === 'string' && v.stdout.trim() === 'hello') || Object.values(v).some(catRan));
const catOk = texts.some((t) => {
  try {
    return catRan(JSON.parse(t));
  } catch {
    return false;
  }
});
const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const ok = passed && catOk && content !== null && content.trim() === 'hello';
console.log(`cat exited 0 with "hello": ${catOk}; a.txt exists: ${content !== null}, content: ${JSON.stringify(content)}`);
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
JS
}

status=0
run_case sandbox on "$@" || status=1
run_case bypass off --permission-mode bypassPermissions "$@" || status=1
echo "$([ "$status" -eq 0 ] && echo PASS || echo FAIL)"
exit "$status"
