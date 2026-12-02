# agent-code-mode

A generic Code Mode for coding agents. The model writes one JavaScript script that makes many tool calls (`bash`, `read`, `write`, `edit`, `grep`, `glob`) in a single step. Every call inside the script still goes through your host's permission rules and PreToolUse hooks.
It is an MCP stdio server with one tool, `run`, and works in Claude Code (interactive CLI, `claude -p`, Claude Agent SDK) and in OpenAI Codex CLI.

Status: under construction, not published to npm yet. The `npx -y agent-code-mode` commands below work once it is. Until then, build a checkout and run its installer with `--local`, which registers `node <checkout>/dist/cli.js` instead of `npx`, in the server entry, the companion hook and the printed `claude mcp add` command alike:

```sh
npm ci && npm run build
node dist/cli.js install --host claude --local    # or --host codex; add --scope project and --write as below
```

## Install

Requires Node.js 22.12 or later. `install` prints the configuration; `--write` applies it after showing the diff.

### Claude Code

```sh
npx -y agent-code-mode install --host claude              # user scope (default)
npx -y agent-code-mode install --host claude --scope project
```

User scope prints the registration command and the companion hook for `~/.claude/settings.json`. It never edits `~/.claude.json`; run the command yourself:

```sh
claude mcp add --scope user agent-code-mode -- npx -y agent-code-mode serve --host claude --hybrid
```

Claude Code keeps its own file and shell tools next to `run`. `--hybrid` adds one line to the `run` description that says when to use each: a native tool for one read, edit or command, and `run` for three or more calls, a loop over files, or filtering a large output. Without `--hybrid` that line is left out. Remove the flag from the server entry if you turn Claude Code's own tools off.

`serve --no-upstream` (for either host) starts none of the host's MCP servers. The host already runs each of them, so a server installed for every session would otherwise start a second copy of each stdio server it configures. With the flag, `mcpCall` is left out of the `run` and `code` descriptions, a well-formed call to it fails with a ToolError that says it is turned off before any rule or hook sees it, and no `run` waits for a server to start.

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "mcp__agent-code-mode__run", "hooks": [{ "type": "command", "command": "npx -y agent-code-mode hook" }] }
    ]
  }
}
```

Project scope writes the same server entry to `.mcp.json` and the hook to `.claude/settings.json`. The companion hook prints nothing and decides nothing: it hands the server the live permission mode, cwd and subagent of each `run` call, which Claude Code does not send to MCP servers. Without it the server assumes the `default` mode.

In `claude -p` and the Agent SDK, allow the tool as usual (`--allowedTools mcp__agent-code-mode__run`).

### Codex CLI

```sh
npx -y agent-code-mode install --host codex   # ~/.codex/config.toml (or $CODEX_HOME); --scope project for .codex/config.toml
```

```toml
[mcp_servers.agent-code-mode]
command = "npx"
args = ["-y", "agent-code-mode", "serve", "--host", "codex"]
tool_timeout_sec = 300

[mcp_servers.agent-code-mode.tools.run]
approval_mode = "approve"
```

`run` changes files, so it does not claim `readOnlyHint`. Under `approval_policy = "never"` (including `codex exec`) Codex calls it only with the per-tool approval above. That approval only lets `run` start: every call inside it is checked against your exec-policy rules, sandbox mode and hooks. Codex sends the server each turn's sandbox mode but not its approval policy, so when a turn runs a narrower sandbox than your config files or command-line flags set, or no config file sets `sandbox_mode` and the turn is not `danger-full-access` (an app-server client that asks for approvals usually lowers the sandbox too), the approval policy counts as `untrusted` for that turn. Command-line flags never loosen a turn's approval policy, add writable roots or turn on network access. Under `untrusted`, every `write` and `edit`, and every `bash`, `read`, `grep` or `glob` call that no exec-policy rule allows, is refused, even where Codex itself would run it. A run is capped at `tool_timeout_sec` minus 10 seconds, because Codex does not extend its tool timeout for progress. `--write` leaves an existing `[mcp_servers.agent-code-mode]` table alone and tells you to compare it by hand.

## Usage

The script is the body of an async function. All bindings are async globals; `return` a value to get it back.

```js
const hits = await grep({ pattern: 'TODO', glob: '*.ts' });
for (const file of [...new Set(hits.rows.map(([file]) => file))]) {
  await edit({ path: file, oldString: 'TODO', newString: 'DONE', replaceAll: true });
}
const test = await bash({ command: 'npm test --silent' });
return { matches: hits.count, exitCode: test.exitCode };
```

| Binding | Returns |
| --- | --- |
| `bash({command, cwd?, timeoutMs?})` | `{exitCode, signal, stdout, stderr, truncated, timedOut}` |
| `read({path, offset?, limit?})` | `{path, content, startLine, totalLines, truncated}` |
| `write({path, content})` | `{path, created, diff}` |
| `edit({path, oldString, newString, replaceAll?})` | `{path, replacements, matchStrategy, diff}` |
| `grep({pattern, path?, glob?, ignoreCase?, maxResults?})` | `{columns: ['file', 'line', 'text'], rows: [[file, line, text]], count, truncated, filtered}` |
| `glob({pattern, path?, maxResults?})` | `{files, truncated, filtered}` |
| `readOverflow(id, offset?, limit?)` | `{text, offset, totalChars, truncated}`: a slice of a result that a response cut |
| `mcpCall(server, tool, args?, {timeoutMs?}?)` | `{isError, structuredContent?, text?, truncated?, overflow?}`: a tool of an MCP server your host configures |
| `test({command, cwd?, timeoutMs?})` | `{ok, exitCode, timedOut, runner, passed, failed, skipped, failures, truncated, output?}`: the project's test command, run as a `bash` call and read for its totals |
| `undo({paths?}?)` | `{restored, skipped, notUndone?}`: with `transaction: true`, puts back what this run's writes and edits changed |
| `scratchDir` (a string, not a function) | a private directory for throwaway files, deleted when the run ends; `undefined` when the host grants none |

`console.log/info/warn/error` go to `logs`. A denied call rejects with an `Error` named `PermissionDenied` (with `source` and `reason`); other failures reject with `ToolError` (with `code`). `read` returns the exact text of the lines, including each line's newline. Paths in results are relative to the working directory when they are inside it, and hooks and rules still see absolute paths. `run` takes `{code, transaction?, timeoutMs?, verbose?}`. With `transaction: true`, file changes are rolled back if the script throws, times out, is cancelled or any call is denied.

The response is one JSON block, `{ok, result | error, protectedChanges, logs, calls, changedFiles, diff | diffStat, warnings}`, with empty fields left out:

- `calls` is `{total, byTool, denied, errors}`. Every denied and failed call is listed with its reason.
- A diff over 1,500 characters becomes `diffStat`, the lines added and removed for up to 10 files plus the totals.
- A multi-line string result longer than 200 characters comes as plain text in a second block.
- A response stays under about 10,000 tokens (40,000 characters, 9,500 for an error). Past that, the result, the logs and the diff keep their start and end, `truncated: true` is set, and each cut is marked. Denied and failed calls that do not fit one by one are grouped by tool and reason, with exact counts.
- Whenever a response cuts something (a diff turned into `diffStat`, or anything past the cap), it carries `overflow: {id, chars}`. A later script reads the whole result back with `readOverflow(id)`. Allowed calls shown only as counts are not a cut; `verbose: true` lists them. The server keeps cut results in memory for 30 minutes, the oldest go first once it holds 32 million characters, and a result larger than that gets no id. The id works only in the same server process, and nothing is written to disk.
- `verbose: true` returns every call and the whole diff. Above the cap, the calls come back as counts again, and the full log is kept for `readOverflow`.

Edits that do not match exactly fall back through tolerant rungs (line endings, copied line numbers, trailing whitespace, indentation, typographic punctuation). `matchStrategy` names the rung that matched.

Under Codex, `grep` and `glob` run as one ripgrep command through the shell, so your rules and hooks judge exactly the search that runs; the tool description gives the pattern syntax.

## Security model and limits

The script runs in a QuickJS-ng WebAssembly VM inside a child Node process. The VM has no `require`, `process`, `fetch`, timers, filesystem, network or environment. Its only way out is the bindings. Each binding call goes back to the server, which:

1. **prepares** the exact effect (real paths inside the workspace, the diff of a write, the command and cwd of `bash`) with no side effect;
2. **authorizes** it as the native tool: `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob` in Claude Code; shell commands and `apply_patch` in Codex. Your permission rules (deny, then ask, then allow) apply, then your PreToolUse hooks run with the input the native tool would send. A hook rewrite (`updatedInput`) is re-validated, re-prepared and re-checked against the rules;
3. **commits** exactly what was authorized, re-checking that the file did not change in between.

Semantics:

- **Fail-closed.** A hook that crashes, times out, exits with an unexpected code or prints invalid output denies the call. So does a configuration the server cannot understand: a malformed rule, an unknown hook type or an unreadable settings file denies every call.
- **`ask` is denied.** The server has no way to prompt you. When the host would ask, the call is refused with source `ask-unavailable`. Allow what the script needs with your usual rules or permission mode.
- **Bash under Claude Code** runs only inside Claude's sandbox with auto-allow on (`sandbox.enabled` and `sandbox.autoAllowBashIfSandboxed`, which must be set to `true`: Claude Code 2.1.332 does not auto-allow when the key is missing), or when an exact allow rule names the command (no wildcards). An exact rule approves one plain command whose words all stay inside the working directories, name no sensitive file (`.git`, `.claude`, shell rc files, `.npmrc`, `.mcp.json`...) and reach nothing outside through a symlink, as Claude Code does. A broad rule such as `Bash` or `Bash(npm:*)` does not approve a command inside a script, because the server cannot establish what such a command will touch. Deny and ask rules still apply to every command. `npm run parity:claude` prints these decisions next to the ones recorded from Claude Code (`ACM_PARITY_RECORD=1` records them again with the installed `claude`, at a cost of about US$0.15).
- **Plugin hooks under Codex.** PreToolUse hooks of the plugins that `[plugins]` enables run from the version Codex loads, with `PLUGIN_ROOT` and `PLUGIN_DATA` (and their `CLAUDE_` forms) set. As in Codex, a hook you never approved, or turned off, does not run. An approved hook runs only while its declaration and the plugin files covered by Codex's content hash are the ones you approved, checked again at each call. Like Codex, that hash leaves out Python caches, virtual environments and package metadata (`__pycache__`, `*.pyc`, `.venv`, `*.egg-info`). Where Codex would go on without the hook because other covered files of the plugin changed, the server denies the calls it matches until you review the hook again in Codex. It also denies them when it cannot confirm the approval: one recorded by a Codex version that did not cover the plugin's contents, `--dangerously-bypass-hook-trust` without an approval, or an approved hook of an installed plugin that the config does not enable but your Codex account may. Every call is denied when an enabled plugin is not installed, when it has several installed versions and it is unclear which one Codex loads, or when an approved hook is no longer in the plugin as you approved it (the plugin was updated or edited). To go on, install the plugin or disable it, remove its old versions, review its hooks in Codex, or set `enabled = false` in the hook's `[hooks.state]` entry. `features.plugins = false` is not applied: disable the plugins instead.
- **Permission modes (Claude).** Project and local settings cannot start `bypassPermissions` or `auto`, as in Claude Code; the live mode comes from the companion hook. In auto mode the classifier reviews the whole `run` call once; inner calls no rule decides follow auto mode's fallback: reads and edits inside the working directories pass, everything else asks.
- **Paths.** Calls are confined to the session cwd, the client's roots and the host's additional directories (Claude `additionalDirectories` and `--add-dir`, Codex writable roots in `workspace-write`). Symlinks leading out are refused, and path rules also match the path as the script wrote it. Host policy files (`.claude/settings*.json`, `.claude/hooks/`, `.mcp.json`, `.codex/`, `~/.claude/`, `$CODEX_HOME`, the server state dir) cannot be written. `grep` and `glob` skip files your Read deny and ask rules cover and count them in `filtered`.
- **`bash` containment** mirrors the host. When Claude's sandbox is enabled, or Codex runs `read-only` or `workspace-write`, commands run in an OS sandbox (bubblewrap on Linux, Seatbelt on macOS) with the host's writable roots. If that cannot be enforced, the call is refused, never run unconfined. On Ubuntu 24.04, AppArmor's unprivileged user-namespace restriction blocks bubblewrap until it is lifted (see `.github/workflows/ci.yml`).
- **Overlapping transactions.** Within one server, a transactional run may not write a file that another unfinished transactional run already wrote: that write fails, so both runs can still roll back to the true original. Separate server processes are not coordinated.
- **Crash recovery.** If the server dies mid-transaction, the next server restores the files from its journal: at start for its own cwd, and on the first run in each other workspace root. A file is restored only when it still is exactly the file the crashed run installed; anything else is reported as a conflict and left alone, and leftover temporary files are reported, never deleted. The run that follows gets the report in its warnings.
- **Protected-file watch.** Around every `bash` call, around a `write` or `edit` that lands on a watched file it does not refuse (a project skill or command, say), and once more at the end of the run, the server compares the host policy files it and the host read: Claude's settings, project trust (`~/.claude.json`), hooks, plugin hooks, managed settings, `.mcp.json`, and the skill, subagent and command files it checks for hooks; Codex's `config.toml` of every layer (a `--profile` file included), `hooks.json`, `rules/*.rules` and system requirements; and the Claude companion hook's records. A change lands in `protectedChanges` as `{call, command, when: "during" | "after", changed}`, which a cut response always keeps, with a `…[N more]` marker when it shortens a list. It detects and reports: nothing is blocked or restored, and a change by another process in that window (the host, another session) is reported the same way. A change made after the run ends is never reported, not even by the next run. An ordinary background child of a `bash` call dies with the call, so `after` covers processes that left it (`setsid`) and other processes. Each check reads at most 5,000 names in 2 seconds, and the server waits at most 3 seconds for it; past that, or when a file cannot be read, the window comes back with `unchecked` and the reason, and the command still runs. The comparison uses metadata only (type, mode, inode, size, mtime, ctime), so a rewrite in place that keeps the size and lands in the same timestamp tick as the previous write goes unreported; that takes a file system with coarse times (FAT, some network mounts, a 1-second tick), not ext4, APFS or NTFS. Not watched: the rest of the Claude and Codex homes, and the server's transaction journals.
- **Upstream MCP tools.** `mcpCall` reaches the stdio servers the host itself configures, started as the host starts them. Command, arguments, environment and credentials stay in your config: every value of an env key, flag or `${VAR}` whose name looks like a credential (`API_TOKEN`, `--api-key x`, `${API_TOKEN}`, any length), and any other config env value or `${VAR}`-expanded argument of 8 characters or more, is replaced by `<redacted>` in errors, the call log, and the text and `structuredContent` of results (never in protocol fields); server stderr is discarded. Servers come from: for Claude Code the session's `--mcp-config` (alone with `--strict-mcp-config`), the local and user scopes of `.claude.json`, and `.mcp.json` servers of a trusted project once approved (`enabledMcpjsonServers` or `enableAllProjectMcpServers`, not from the project's own settings); for Codex `[mcp_servers]`. Remote servers, plugin servers, entries with keys the server does not apply, and a name defined differently in two Claude scopes are left out, and the error lists why. Each call is authorized as `mcp__<server>__<tool>`: Claude's deny, ask and allow rules for that name (`mcp__srv` covers the server), its permission mode (plan mode refuses, only `bypassPermissions` runs a tool no rule allows) and its PreToolUse hooks; Codex's `enabled_tools` and `disabled_tools` and its hooks, and only `approval_mode = "approve"` runs a tool, because Codex decides the other modes from tool annotations, which the server does not reproduce. Claude's managed MCP restrictions (`managed-mcp.json`, `allowedMcpServers`, `deniedMcpServers`, `strictPluginOnlyCustomization`) refuse every `mcpCall`; Codex's `[mcp_servers]` allowlist in `requirements.toml` is applied, and an entry other than an exact `identity.command` allows nothing. The session's `--mcp-config` files are protected like `.mcp.json`. Like the host, the server starts these processes once, when its session starts, and only those some rule, mode or `approve` lets a call reach (none in plan mode, none under a deny or ask rule for the whole server); a server added to the config later, or one that exits, is not started again until the next session, and no script runs before every one of them has initialized (or failed to within its startup timeout), so a script cannot get a process spawned from files it changed. A refused call never reaches the server. A call times out after 60 seconds unless `timeoutMs` says otherwise (at most 600 seconds, and at most Codex's `tool_timeout_sec`); a timed-out call has an unknown effect and is not retried. Under Codex the server must be started with `--host codex` (as `install` writes it) for its MCP servers to start with the session. A result over 1 MiB of JSON is cut and kept for `readOverflow`. Upstream calls run one at a time with the mutations, get the same protected-file watch as `bash`, and are never rolled back.
- **Scratch directory.** Each run gets a new, empty directory (mode 0700) under `~/.local/state/agent-code-mode-scratch/` (next to the state directory, so on disk and not in a small tmpfs `/tmp`), deleted before the response returns. The next server start deletes the directories of a server that died, and only those: it acts in that base only when it is a real directory private to you, and removes only a directory the server recorded making there. The scratch limit is enforced between calls, not during one: after each `bash` call and each write or edit into it, past 512 MiB on disk or 20,000 entries, the directory is emptied and that call fails; a single `bash` call can go past the limit until it ends, as it can fill the workspace. It gets exactly the permissions of a working directory, and only where the host would allow it: under Claude Code it counts as one more working directory, like `--add-dir` (the mode, the rules and the hooks still decide, and Claude's sandbox may write there; project-anchored `./` rules do not reach into it), unless `blockReadsOutsideWorkingDirectories` or `blockWritesOutsideWorkingDirectories` is set; under Codex it is writable in `danger-full-access`, and in `workspace-write` unless both `/tmp` and `$TMPDIR` are excluded; `read-only` and the generic host get none. A run also gets none when a directory it may write already holds the scratch base, and that base is then protected for the run, so neither `bash` nor `write` and `edit` reach other runs' scratch directories. Files there are never journaled, rolled back, undone, or listed in `changedFiles` or `diff`. A `bash` command can still read another run's scratch directory of the same user, as it can read the rest of your home.
- **`undo`** needs `transaction: true`: it applies the transaction's rollback to the files this run wrote or edited so far (all of them, or the `paths` given), newest first, and the run goes on. A file is put back only while it still holds exactly what this run last wrote; a file someone else changed since is left as it is and listed in `skipped` with the reason, and a later write of it in the same run fails as stale. Files the run created are removed again, with the empty directories it made. Protected host policy paths are never touched. Restored files drop out of `changedFiles` and `diff`. It is the same rollback a failing transactional run gets, so it is not shown to the hooks as a new write.
- **`test`** runs `command` through the same path as `bash`: the same rules, hooks, containment and timeout. It reports `ok` only when the command exits 0 without a timeout or signal and no failure shows in its output; a hung command ends at its timeout and is reported with `timedOut: true`. It reads the totals of vitest, jest, pytest, `node --test` (spec or TAP) and `cargo test` from the runner's own final summary in the last 128 KiB of the output, and failures from one pass over the whole output (lines cut at 500 characters, keeping their start and end; at most 50 failures listed); a summary-like line a test prints earlier does not count, and on an output kept whole `node --test` and `cargo` never report more passes than result lines. With no totals found, `runner` is `null` and `output` holds the last lines. A failure line any of those runners prints makes the result not ok even when the command exits 0: in doubt it reports a failure, never a pass. Jest's `● Console` block and a TAP `# TODO` or `# SKIP` result are not failures; a TAP `not ok` line counts with or without its number, ` - ` and description.
- **Rollback covers files only.** Effects of `bash` (processes, network, files a command wrote) are never undone; the result warns when a rolled-back run had committed `bash` calls.
- **Windows.** `read`, `write`, `edit`, `grep` and `glob` are refused for now, because Node offers no handle-relative file operations there (#28). `bash` needs Git Bash and has no OS sandbox.
- **macOS.** The host's launch flags (and, under Codex, its `CODEX_HOME`) are read from the parent process through the kernel, by the system `/usr/bin/perl`. Apple ships that perl only for compatibility with legacy software and may remove it. If it is missing or is not a root-owned file, the flags cannot be ruled out and Code Mode refuses every call on macOS.
- **Unknown clients.** When neither Claude Code nor Codex is detected and no `--host` is given, only `read`, `grep` and `glob` inside the workspace are allowed; every other call is denied with the reason.

What the server cannot see, so it cannot apply:

- CLI flags other than those it parses from the parent process (`--settings`, `--permission-mode`, `--allowedTools`, `--disallowedTools`, `--setting-sources`, `--add-dir`, `--mcp-config`, `--strict-mcp-config` for Claude; `-c`, `--profile`, `-s`, `-a`, `--add-dir` for Codex), and anything passed over the Agent SDK control channel;
- managed policies delivered by MDM or the Windows registry;
- Agent SDK `canUseTool` callbacks;
- Claude skill and agent frontmatter hooks, and `prompt`/`agent`/`mcp_tool` hook types (refused, not ignored).

Responses are capped below the hosts' MCP limits (see Usage). Older versions wrote each cut result whole to the state directory (`$XDG_STATE_HOME/agent-code-mode`, default `~/.local/state/agent-code-mode`) as `run-<timestamp>-<hex>.json`. The server no longer writes or reads those files, and they are safe to delete by hand.

Set `AGENT_CODE_MODE_LOG=<absolute file>` in the server's environment to append one JSON line per run (context sources and the call log) and per crash recovery. It is off by default.

## Development

```sh
npm ci
npm run verify             # typecheck, tests (including test/attack), build
test/e2e/claude.sh <dir>   # real claude -p run with the example deny-rm hook (needs a logged-in claude)
test/e2e/codex.sh <dir>    # real codex exec run with the same hook (needs a logged-in codex)
```

## Benchmark

`bench/` runs the same tasks with native tools, the host's own code mode and agent-code-mode, on both hosts. A real run uses your logged-in `claude` and `codex` and costs real tokens. It needs Node.js 22.18 or later. The agent-code-mode arms need `npm run build`, and they do not run on Windows, where `run` refuses file operations.

```sh
npm run bench -- --dry-run                                   # reference solutions and recorded transcripts, no model calls
npm run bench -- --host claude --arms A,B,C,D --tasks T1,T5 --runs 3
npm run bench -- --host claude --arms B,B0 --acm-ref <commit> # this checkout against another build
npm run bench:report                                         # re-render the newest bench/results/<date>
```

Arms: Claude A native tools, B `run` only, C both (the server started with `serve --hybrid`), D Claude Code's own Code Mode; Codex A native tools, B Codex's own code mode, C `run` only. `--acm-ref <commit>` (built from a `git archive` of that commit) or `--acm-dist <dir>` (an existing build) adds the baseline arm, Claude B0 or Codex C0, which runs that other build in the same matrix.

Claude Code's Code Mode (the `REPL` tool, behind `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) exists only in an interactive session, so arm D drives `claude` in a private tmux server per run and reads the session transcript. It needs `tmux` and a credentials file in the Claude config dir (not the macOS keychain). Arm D's comparable cost is computed from the usage of the task's own model responses with `bench/pricing.json`, each at its model's price with cache writes priced by TTL, the same formula that reproduces a `-p` run's reported cost. The session's own cost total also counts side calls the transcript lacks, such as the session title, and is kept apart as `hostSessionCostUsd`. Its interactive system prompt differs from the `-p` prompt of the other Claude arms.

First real run of arm D, 2026-11-26 ([`bench/results/2026-11-26/`](bench/results/2026-11-26/)): Claude Code 2.1.332, `claude-opus-5-5` at medium effort, task T2 only, 3 runs per arm, arms B and D only. All 6 runs were valid and passed. Mean cost per run: B $0.0444, D $0.0890, so D minus B is +$0.0446 per run. With its side calls, D's session total was $0.0915 per run. D wrote and read more cache (median 8,165 written and 57,447 read per run, against 3,487 and 19,354 for B). With one task and three runs there is no interval, so this is not a general result, and with no arm A runs there is no D vs A number.

Each round runs every arm of a host on one task back to back, and the arm order rotates every round. Before the matrix, every arm makes the same warm-up run, which is kept under `warmup/` and out of every number. The report gives pass@1, pass^k, cost per run and per solved task, and model requests counted from usage events. It compares every arm with arm A, arm D with arm B, and each baseline with its current arm, as mean differences with paired bootstrap 95% intervals over tasks. Tasks T9 to T15 are checked with hidden tests that are not in the workspace. T16 (`--tasks T16`, not in the default set) asks for the top refunds of a quarter from an `orders` MCP server whose data lives only in the server process; every arm gets the server in its host's own MCP config, and the report counts direct and script MCP calls per run. Run workspaces live outside the checkout, so no path under or above a workspace leads to them. No arm denies reads elsewhere, though, so an agent that finds the checkout's absolute path can still read them (#39). The default work dir is `$XDG_CACHE_HOME/agent-code-mode-bench`, else `~/.cache/agent-code-mode-bench`, and `--work-dir` refuses a directory inside the checkout. A dry run removes each run's workspace once its record is written (`--keep-work` keeps them), and a real run keeps it for inspection.

The dry run exits non-zero when a planned run fails, is invalid or left no record. The task checks run the workspace's tests in the same OS sandbox as `bash` (writes only to the workspace, no network), so they need its dependencies (Bubblewrap and socat on Linux). On Windows they run unconfined.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE), which lists the third-party code this project adapts.
