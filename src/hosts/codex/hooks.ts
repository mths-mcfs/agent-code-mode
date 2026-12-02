/**
 * Codex PreToolUse hooks: discovery, trust, matching, execution and output
 * semantics.
 *
 * Reference: openai/codex rust-v0.169.0 (commit d32063f96c2d), plugin hooks rust-v0.172.0:
 * `codex-rs/hooks/src/engine/{discovery,matcher,dispatcher,command_runner,output_parser}.rs`,
 * `hooks/src/events/pre_tool_use.rs`, `hooks/src/config_rules.rs`,
 * `hooks/src/{lib,schema}.rs`, `config/src/fingerprint.rs`,
 * `protocol/src/hooks.rs`, `core/src/tools/hook_names.rs`.
 *
 * Discovery: each active config layer contributes `<folder>/hooks.json` and
 * the inline `[hooks]` table of its config.toml; `/etc/codex/requirements.toml`
 * contributes managed inline hooks. Installed plugins contribute the hooks of
 * their active installation (`plugins.ts`).
 *
 * Trust: Codex runs a non-managed hook only when the user config has
 * `[hooks.state."<source path>:pre_tool_use:<group>:<handler>"]` with
 * `trusted_hash` equal to the hook's current hash and `enabled` not false.
 * The hash is `sha256:` + SHA-256 of the key-sorted JSON of
 * `{event_name, matcher, hooks: [normalized handler]}`. A plugin hook's
 * source is `<plugin>@<marketplace>:<path in the plugin>`, and its entry
 * must also have `trusted_content_hash` equal to the installation's content
 * hash. Managed layers are trusted; `--dangerously-bypass-hook-trust`
 * trusts everything.
 *
 * A hook whose trust cannot be decided (`-c` session-flag hooks, every hook
 * when `[hooks.state]` cannot be parsed) or whose matcher cannot be evaluated
 * exactly never runs: a call it matches is denied before any hook starts. So
 * is a call matched by an approved plugin hook that Codex would fail to run
 * (its declaration or the plugin's contents changed) or that this server
 * cannot confirm (an approval without a content hash, a plugin the config
 * does not enable, `--dangerously-bypass-hook-trust` without an approval).
 * An approved plugin hook that can no longer be found fails the load, and so
 * does an enabled plugin that is not installed.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { runCommandHook, type CommandHookResult } from '../../core/command-hook.js';
import type { DenySource } from '../../core/types.js';
import { ConfigError, getPath, isTable, type CodexConfig, type ConfigIo, type TomlTable } from './config.js';
import { candidatePlugins, type CandidatePlugin } from './plugins.js';
import { rustRegexToJs } from './rust-regex.js';
import { shellQuote } from './shell.js';

export type HookTrustMode = 'trusted' | 'unverified';

export type HookMatcher =
  | { readonly kind: 'all' }
  | { readonly kind: 'exact'; readonly names: readonly string[] }
  | { readonly kind: 'regex'; readonly source: string; readonly flags: string }
  /** A Rust regex with no exact JavaScript translation: matches every call, which is then denied. */
  | { readonly kind: 'unsupported'; readonly pattern: string };

export interface HookHandler {
  readonly key: string;
  readonly sourcePath: string;
  readonly origin: 'layer' | 'requirements' | 'session-flags' | 'plugin';
  readonly matcher: HookMatcher;
  readonly handler:
    | { readonly type: 'command'; readonly command: string; readonly env?: Readonly<Record<string, string>> }
    | { readonly type: 'mcp_tool'; readonly server: string; readonly tool: string };
  readonly timeoutSec: number;
  readonly mode: HookTrustMode;
  /** Plugin hooks: why the hook is unverified. */
  readonly reason?: string;
  /** Plugin hooks: whether the plugin's files are still the approved ones. Codex checks it every time it runs the hook. */
  readonly contentsApproved?: () => boolean;
  /** Codex hash of the handler (for trust and for diagnostics). */
  readonly hash: string;
}

const DEFAULT_TIMEOUT_SEC = 600;
const DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT = 2500;

// Schemas of hook config (protocol/src/hooks.rs).

const CommandHandlerSchema = z.object({
  type: z.literal('command'),
  command: z.string(),
  commandWindows: z.string().optional(),
  command_windows: z.string().optional(),
  timeout: z.number().int().nonnegative().optional(),
  async: z.boolean().optional(),
  statusMessage: z.string().optional(),
  additionalContextLimit: z.number().int().nonnegative().optional(),
});

const McpToolHandlerSchema = z.object({
  type: z.literal('mcp_tool'),
  server: z.string(),
  tool: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
  timeout: z.number().int().nonnegative().optional(),
  statusMessage: z.string().optional(),
});

const PromptHandlerSchema = z.object({ type: z.literal('prompt') });
const AgentHandlerSchema = z.object({ type: z.literal('agent') });

const HandlerSchema = z.discriminatedUnion('type', [CommandHandlerSchema, McpToolHandlerSchema, PromptHandlerSchema, AgentHandlerSchema]);

const MatcherGroupSchema = z.looseObject({
  matcher: z.string().nullable().optional(),
  hooks: z.array(HandlerSchema).default([]),
});

const EventsSchema = z.looseObject({
  PreToolUse: z.array(MatcherGroupSchema).default([]),
});

const HooksFileSchema = z.strictObject({
  description: z.string().optional(),
  hooks: EventsSchema.default({ PreToolUse: [] }),
});

const HookStateSchema = z.looseObject({
  enabled: z.boolean().optional(),
  trusted_hash: z.string().optional(),
  trusted_content_hash: z.string().optional(),
});

type MatcherGroup = z.infer<typeof MatcherGroupSchema>;
type HookState = z.infer<typeof HookStateSchema>;

// Hash (config/src/fingerprint.rs `version_for_toml`).

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, x]) => [k, sortKeys(x)]));
  }
  return v;
}

/**
 * The trust hash Codex computes for a command handler. `timeoutSec` is the
 * normalized timeout. Absent optional fields are omitted, like TOML
 * serialization of `None`.
 */
export function commandHookHash(input: {
  readonly matcher: string | null | undefined;
  readonly command: string;
  readonly timeoutSec: number;
  readonly async: boolean;
  readonly statusMessage?: string | undefined;
  readonly additionalContextLimit?: number | undefined;
}): string {
  const handler: Record<string, unknown> = { type: 'command', command: input.command, timeout: input.timeoutSec, async: input.async };
  if (input.statusMessage !== undefined) handler['statusMessage'] = input.statusMessage;
  if (input.additionalContextLimit !== undefined && input.additionalContextLimit !== DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT) {
    handler['additionalContextLimit'] = input.additionalContextLimit;
  }
  const identity: Record<string, unknown> = { event_name: 'pre_tool_use', hooks: [handler] };
  if (input.matcher !== undefined && input.matcher !== null) identity['matcher'] = input.matcher;
  const json = JSON.stringify(sortKeys(identity));
  return `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`;
}

function mcpHookHash(matcher: string | null | undefined, h: z.infer<typeof McpToolHandlerSchema>, timeoutSec: number): string {
  const handler: Record<string, unknown> = { type: 'mcp_tool', server: h.server, tool: h.tool, input: h.input ?? {}, timeout: timeoutSec };
  if (h.statusMessage !== undefined) handler['statusMessage'] = h.statusMessage;
  const identity: Record<string, unknown> = { event_name: 'pre_tool_use', hooks: [handler] };
  if (matcher !== undefined && matcher !== null) identity['matcher'] = matcher;
  return `sha256:${createHash('sha256').update(JSON.stringify(sortKeys(identity)), 'utf8').digest('hex')}`;
}

/** Trust key of a handler (`hooks/src/lib.rs` `hook_key`). */
export function hookKey(sourcePath: string, groupIndex: number, handlerIndex: number): string {
  return `${sourcePath}:pre_tool_use:${groupIndex}:${handlerIndex}`;
}

// Matchers (hooks/src/engine/matcher.rs).

export function compileMatcher(pattern: string | null | undefined): HookMatcher {
  if (pattern === undefined || pattern === null || pattern === '' || pattern === '*') return { kind: 'all' };
  if (/^[A-Za-z0-9_|]+$/.test(pattern)) return { kind: 'exact', names: pattern.split('|') };
  // Codex matchers are Rust regexes. One without an exact JavaScript
  // translation cannot be evaluated: it matches every call so the call is
  // refused, never silently skipped.
  const js = rustRegexToJs(pattern);
  return js === undefined ? { kind: 'unsupported', pattern } : { kind: 'regex', source: js.source, flags: js.flags };
}

export function matcherMatches(m: HookMatcher, names: readonly string[]): boolean {
  switch (m.kind) {
    case 'all':
    case 'unsupported':
      return true;
    case 'exact':
      return names.some((n) => m.names.includes(n));
    case 'regex': {
      const re = new RegExp(m.source, m.flags);
      return names.some((n) => re.test(n));
    }
  }
}

interface HookStates {
  readonly states: ReadonlyMap<string, HookState>;
  /** False when `[hooks.state]` could not be parsed: trust is then unknown. */
  readonly readable: boolean;
}

function readHookStates(config: CodexConfig): HookStates {
  const states = new Map<string, HookState>();
  let readable = true;
  for (const layer of config.layers) {
    // User-level state, in layer precedence: user config, profile, session flags.
    if (layer.source !== 'user' && layer.source !== 'profile' && layer.source !== 'session-flags') continue;
    const raw = getPath(layer.config, ['hooks', 'state']);
    if (raw === undefined) continue;
    if (!isTable(raw)) {
      readable = false;
      continue;
    }
    for (const [k, v] of Object.entries(raw)) {
      const parsed = HookStateSchema.safeParse(v);
      if (!parsed.success) {
        readable = false;
        continue;
      }
      const key = k.trim();
      if (key === '') continue;
      const prev = states.get(key) ?? {};
      states.set(key, {
        ...prev,
        ...(parsed.data.enabled === undefined ? {} : { enabled: parsed.data.enabled }),
        ...(parsed.data.trusted_hash === undefined ? {} : { trusted_hash: parsed.data.trusted_hash }),
        ...(parsed.data.trusted_content_hash === undefined ? {} : { trusted_content_hash: parsed.data.trusted_content_hash }),
      });
    }
  }
  return { states, readable };
}

/** Why an approved plugin hook cannot be trusted, or undefined when only the plugin's contents are left to check. */
function pluginHookProblem(plugin: CandidatePlugin, state: HookState | undefined, hash: string): string | undefined {
  if (!plugin.enabledByConfig) return 'config.toml does not enable its plugin, and whether the Codex account does is unknown here';
  if (state?.trusted_hash === undefined) return 'it has no approval, only the bypass of hook trust';
  if (state.trusted_hash !== hash) return 'it changed after it was approved; review it again in Codex';
  if (state.trusted_content_hash === undefined) return 'its approval does not cover the contents of its plugin; approve it again with a current Codex';
  return undefined;
}

interface Source {
  /** The trust key prefix: the file path, or `<plugin id>:<path in the plugin>`. */
  readonly path: string;
  readonly origin: HookHandler['origin'];
  readonly managed: boolean;
  readonly plugin?: CandidatePlugin;
  /** Collects `<trust key> <hash>` of every handler that has one. */
  readonly declared?: Set<string>;
}

function parseGroups(raw: unknown, where: string): MatcherGroup[] {
  const parsed = EventsSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new ConfigError(`invalid hooks in ${where}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data.PreToolUse;
}

function appendGroups(out: HookHandler[], groups: readonly MatcherGroup[], source: Source, states: HookStates, config: CodexConfig, platform: NodeJS.Platform): void {
  groups.forEach((group, groupIndex) => {
    const matcherRaw = group.matcher;
    const matcher = compileMatcher(matcherRaw);
    group.hooks.forEach((h, handlerIndex) => {
      const key = hookKey(source.path, groupIndex, handlerIndex);
      // Codex skips these with a warning; a handler required by requirements.toml must load.
      const skip = (why: string): void => {
        if (source.origin === 'requirements') throw new ConfigError(`required hook ${key} cannot be loaded: ${why}`);
      };
      if (h.type === 'prompt' || h.type === 'agent') return skip(`${h.type} handlers are not supported`);
      const timeoutSec = Math.max(1, h.timeout ?? DEFAULT_TIMEOUT_SEC);
      let hash: string;
      let handler: HookHandler['handler'];
      if (h.type === 'command') {
        const cmd = platform === 'win32' ? (h.commandWindows ?? h.command_windows ?? h.command) : h.command;
        if (cmd.trim() === '') return skip('empty command');
        hash = commandHookHash({ matcher: matcherRaw, command: cmd, timeoutSec, async: h.async ?? false, statusMessage: h.statusMessage, additionalContextLimit: h.additionalContextLimit });
        const env = source.plugin?.env;
        // Codex hashes the command as written, then replaces `${NAME}` of the plugin variables.
        const expanded = Object.entries(env ?? {}).reduce((c, [name, value]) => c.replaceAll(`\${${name}}`, () => value), cmd);
        handler = { type: 'command', command: expanded, ...(env === undefined ? {} : { env }) };
      } else {
        if (h.server.trim() === '' || h.tool.trim() === '') return skip('empty MCP server or tool');
        hash = mcpHookHash(matcherRaw, h, timeoutSec);
        handler = { type: 'mcp_tool', server: h.server, tool: h.tool };
      }
      source.declared?.add(`${key} ${hash}`);
      // Async hooks never change the decision in Codex; nothing to run here.
      if (h.type === 'command' && h.async === true) return;
      const state = states.states.get(key);
      // Managed hooks are always enabled; others can be disabled in the user config.
      if (!source.managed && state?.enabled === false) return;
      const base = { key, sourcePath: source.path, origin: source.origin, matcher, handler, timeoutSec, hash };
      const plugin = source.plugin;
      if (plugin !== undefined) {
        // Codex never runs a plugin hook without an approval.
        if (states.readable && !config.bypassHookTrust && state?.trusted_hash === undefined) return;
        const reason = states.readable ? pluginHookProblem(plugin, state, hash) : '[hooks.state] could not be parsed';
        const approved = state?.trusted_content_hash;
        out.push(reason === undefined ? { ...base, mode: 'trusted', contentsApproved: () => approved !== undefined && plugin.contentHash() === approved } : { ...base, mode: 'unverified', reason });
        return;
      }
      let mode: HookTrustMode | undefined;
      if (source.managed || config.bypassHookTrust) mode = 'trusted';
      else if (source.origin === 'session-flags' || !states.readable) mode = 'unverified';
      else if (state?.trusted_hash === hash) mode = 'trusted';
      if (mode === undefined) return; // Untrusted or modified: Codex skips it.
      out.push({ ...base, mode });
    });
  });
}

function appendPluginHooks(out: HookHandler[], states: HookStates, config: CodexConfig, io: ConfigIo): void {
  const declared = new Set<string>();
  const plugins = candidatePlugins(config, io);
  for (const plugin of plugins) {
    const inlinePrefix = `${plugin.id}:plugin.json#hooks[`;
    const defaultSource = `${plugin.id}:hooks/hooks.json`;
    const hasBoth = plugin.sources.some((s) => s.keySource.startsWith(inlinePrefix)) && plugin.sources.some((s) => s.keySource === defaultSource);
    const active = hasBoth && states.readable
      ? [...states.states].filter(([key, s]) => (key.startsWith(inlinePrefix) || key.startsWith(`${defaultSource}:`)) && s.enabled !== false && s.trusted_hash !== undefined && s.trusted_content_hash !== undefined)
      : [];
    const contents = active.length > 0 ? plugin.contentHash() : undefined;
    const currentApproval = (prefix: string): boolean => contents !== undefined && active.some(([key, s]) => key.startsWith(prefix) && s.trusted_content_hash === contents);
    const skipDefault = currentApproval(inlinePrefix);
    const skipInline = !skipDefault && currentApproval(`${defaultSource}:`);
    for (const s of plugin.sources) {
      if (skipDefault && s.keySource === defaultSource) continue;
      if (skipInline && s.keySource.startsWith(inlinePrefix)) continue;
      const groups = EventsSchema.safeParse(s.events ?? {});
      const problem = s.problem ?? (groups.success ? undefined : (groups.error.issues[0]?.message ?? 'invalid'));
      // Otherwise only an approved hook could run, and the check below finds it missing.
      if (problem !== undefined && (!states.readable || config.bypassHookTrust)) throw new ConfigError(`cannot read the hooks of plugin ${JSON.stringify(plugin.id)} in ${s.file}: ${problem}`);
      if (groups.success) appendGroups(out, groups.data.PreToolUse, { path: s.keySource, origin: 'plugin', managed: false, plugin, declared }, states, config, io.platform);
    }
  }
  // An approved hook whose declaration is gone or changed leaves no matcher to say which calls it guarded.
  // It is fine when the user reviewed the current contents through another hook of the plugin. A missing hook
  // approved with exactly these contents is one Codex finds and this server does not.
  for (const plugin of plugins) {
    const approvals = [...states.states].filter(([key, s]) => key.startsWith(`${plugin.id}:`) && s.trusted_hash !== undefined && s.enabled !== false);
    const lost = approvals.filter(([key, s]) => /:pre_tool_use:\d+:\d+$/.test(key) && !declared.has(`${key} ${s.trusted_hash}`));
    const [first] = lost;
    if (first === undefined) continue;
    const contents = plugin.contentHash();
    const reviewed = (entries: typeof approvals): boolean => contents !== undefined && entries.some(([, s]) => s.trusted_content_hash === contents);
    if (reviewed(approvals) && !reviewed(lost)) continue;
    throw new ConfigError(
      `plugin ${JSON.stringify(plugin.id)} has an approved hook (${first[0]}) that its installed files no longer declare as approved; review the plugin's hooks again in Codex, or set enabled = false in that hook's [hooks.state] entry`,
    );
  }
}

export function discoverHooks(config: CodexConfig, io: ConfigIo): { hooks: HookHandler[]; notes: string[] } {
  const notes: string[] = [];
  const out: HookHandler[] = [];
  if (!config.hooksEnabled) return { hooks: out, notes: ['hooks are disabled (features.hooks = false)'] };
  const states = readHookStates(config);
  if (!states.readable) notes.push('[hooks.state] could not be parsed: calls matched by a non-managed hook are denied');
  const managedOnly = config.requirements?.allowManagedHooksOnly ?? false;

  if (config.requirements?.hooks) {
    const file = config.requirements.file;
    appendGroups(out, parseGroups(config.requirements.hooks, file), { path: file, origin: 'requirements', managed: true }, states, config, io.platform);
  }
  const visitedFolders = new Set<string>();
  for (const layer of config.layers) {
    if (managedOnly && !layer.managed) continue;
    const origin: HookHandler['origin'] = layer.source === 'session-flags' ? 'session-flags' : 'layer';
    const hooksFolder = layer.hooksFolder ?? layer.folder;
    if (hooksFolder !== null && !visitedFolders.has(hooksFolder)) {
      visitedFolders.add(hooksFolder);
      const file = path.join(hooksFolder, 'hooks.json');
      const text = io.readFile(file);
      if (text !== undefined) {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch (err) {
          // Codex skips an unparsable hooks.json with a warning; we refuse to guess.
          throw new ConfigError(`invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const parsed = HooksFileSchema.safeParse(json);
        if (!parsed.success) throw new ConfigError(`invalid hooks file ${file}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        appendGroups(out, parsed.data.hooks.PreToolUse, { path: file, origin, managed: layer.managed }, states, config, io.platform);
      }
    }
    const inline = layer.config['hooks'];
    if (inline !== undefined) {
      const file = layer.hooksFolder === undefined ? layer.file : path.join(layer.hooksFolder, 'config.toml');
      if (!isTable(inline)) throw new ConfigError(`[hooks] in ${file} must be a table`);
      const events: TomlTable = { ...inline };
      delete events['state'];
      appendGroups(out, parseGroups(events, file), { path: file, origin, managed: layer.managed }, states, config, io.platform);
    }
  }
  if (!managedOnly) appendPluginHooks(out, states, config, io);
  if (out.some((h) => h.mode === 'unverified')) notes.push('calls matched by a hook whose trust cannot be verified are denied');
  return { hooks: out, notes };
}

const HookSpecificSchema = z.strictObject({
  hookEventName: z.literal('PreToolUse'),
  permissionDecision: z.enum(['allow', 'deny', 'ask']).optional(),
  permissionDecisionReason: z.string().optional(),
  updatedInput: z.unknown().optional(),
  additionalContext: z.string().optional(),
});

const PreToolUseOutputSchema = z.strictObject({
  continue: z.boolean().optional(),
  stopReason: z.string().optional(),
  suppressOutput: z.boolean().optional(),
  systemMessage: z.string().optional(),
  decision: z.enum(['approve', 'block']).optional(),
  reason: z.string().optional(),
  hookSpecificOutput: HookSpecificSchema.optional(),
});

export type HookOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'update'; readonly input: unknown }
  | { readonly kind: 'error'; readonly source: DenySource; readonly reason: string };

const nonEmpty = (s: string | undefined): string | undefined => {
  const t = s?.trim();
  return t === undefined || t === '' ? undefined : t;
};

/**
 * Interprets a finished command hook like Codex `pre_tool_use.rs`, except
 * that every result Codex treats as a non-blocking failure is an error here
 * (fail closed): non-zero exit other than 2, exit 2 without stderr, stdout
 * that is not JSON (Codex ignores it), invalid JSON, unsupported fields or decisions (`ask`, `allow` without
 * `updatedInput`, `continue: false`, ...), timeouts and crashes.
 */
export function interpretHookResult(r: CommandHookResult, label: string): HookOutcome {
  if (r.spawnError !== null) return { kind: 'error', source: 'hook-error', reason: `${label} could not start: ${r.spawnError}` };
  if (r.timedOut) return { kind: 'error', source: 'hook-timeout', reason: `${label} timed out` };
  if (r.aborted) return { kind: 'error', source: 'hook-error', reason: `${label} was cancelled` };
  if (r.stdoutTruncated || r.stderrTruncated) return { kind: 'error', source: 'hook-error', reason: `${label} produced too much output` };
  if (r.exitCode === 2) {
    const reason = nonEmpty(r.stderr);
    // Codex: exit 2 without stderr is a non-blocking failure. We deny.
    return reason === undefined ? { kind: 'error', source: 'hook-error', reason: `${label} exited with code 2 without a reason on stderr` } : { kind: 'deny', reason };
  }
  if (r.exitCode !== 0) {
    const detail = nonEmpty(r.stderr);
    return { kind: 'error', source: 'hook-error', reason: `${label} failed (${r.exitCode === null ? `signal ${r.signal ?? 'unknown'}` : `exit code ${r.exitCode}`})${detail ? `: ${detail.slice(0, 500)}` : ''}` };
  }
  const stdout = r.stdout.trim();
  if (stdout === '') return { kind: 'none' };
  // Codex ignores stdout that does not look like JSON; we fail closed.
  if (!(stdout.startsWith('{') || stdout.startsWith('['))) return { kind: 'error', source: 'hook-error', reason: `${label} printed output that is not JSON` };
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return { kind: 'error', source: 'hook-error', reason: `${label} returned invalid JSON` };
  }
  const parsed = PreToolUseOutputSchema.safeParse(json);
  if (!parsed.success) return { kind: 'error', source: 'hook-error', reason: `${label} returned unsupported output: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
  const o = parsed.data;
  const bad = (what: string): HookOutcome => ({ kind: 'error', source: 'hook-error', reason: `${label} returned unsupported ${what}` });
  if (o.continue === false) return bad('continue:false');
  if (o.stopReason !== undefined) return bad('stopReason');
  if (o.suppressOutput === true) return bad('suppressOutput');
  const hs = o.hookSpecificOutput;
  const useSpecific = hs !== undefined && (hs.permissionDecision !== undefined || hs.permissionDecisionReason !== undefined || hs.updatedInput !== undefined);
  if (useSpecific) {
    if (hs.updatedInput !== undefined && hs.permissionDecision !== 'allow') return bad('updatedInput without permissionDecision:allow');
    switch (hs.permissionDecision) {
      case 'allow':
        if (hs.updatedInput === undefined) return bad('permissionDecision:allow without updatedInput');
        return { kind: 'update', input: hs.updatedInput };
      case 'ask':
        return bad('permissionDecision:ask');
      case 'deny': {
        const reason = nonEmpty(hs.permissionDecisionReason);
        return reason === undefined ? bad('permissionDecision:deny without a reason') : { kind: 'deny', reason };
      }
      case undefined:
        return bad('permissionDecisionReason without permissionDecision');
    }
  }
  if (o.decision === 'approve') return bad('decision:approve');
  if (o.decision === 'block') {
    const reason = nonEmpty(o.reason);
    return reason === undefined ? bad('decision:block without a reason') : { kind: 'deny', reason };
  }
  if (o.reason !== undefined) return bad('reason without decision');
  return { kind: 'none' };
}

export interface HookRunInput {
  readonly hooks: readonly HookHandler[];
  /** Names the call matches (`Bash`, or `apply_patch` plus its aliases). */
  readonly names: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
  /** Test hook to replace the process runner. */
  readonly run?: typeof runCommandHook;
}

export type HooksResult =
  | { readonly kind: 'allow'; readonly updatedInput?: unknown }
  | { readonly kind: 'deny'; readonly source: DenySource; readonly reason: string };

/** Wraps the command the way Codex launches it: `$SHELL -lc <command>` (default `/bin/sh`). */
export function hookShellCommand(command: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
  if (platform === 'win32') return command;
  const shell = env['SHELL'] !== undefined && env['SHELL'] !== '' ? env['SHELL'] : '/bin/sh';
  return `exec ${shellQuote(shell)} -lc ${shellQuote(command)}`;
}

/**
 * Runs every matching hook in parallel and combines their outcomes: the
 * first non-allow outcome in configured order wins (Codex: any block wins,
 * reason of the first in order); otherwise the single rewrite, if any.
 * Several different rewrites are refused (Codex keeps whichever finished
 * last, which is not deterministic).
 */
export async function runHooks(input: HookRunInput): Promise<HooksResult> {
  const matching = input.hooks.filter((h) => matcherMatches(h.matcher, input.names));
  if (matching.length === 0) return { kind: 'allow' };
  for (const h of matching) {
    const deny = (reason: string): HooksResult => ({ kind: 'deny', source: 'unsupported-config', reason: `hook ${h.key} ${reason}` });
    if (h.matcher.kind === 'unsupported') return deny(`has the matcher ${JSON.stringify(h.matcher.pattern)}, which cannot be evaluated exactly`);
    if (h.mode === 'unverified') return deny(`cannot run: its trust cannot be verified${h.reason === undefined ? '' : ` (${h.reason})`}`);
    if (h.handler.type === 'mcp_tool') return deny(`is an MCP tool hook (${h.handler.server}/${h.handler.tool}), which this server cannot run`);
    if (h.contentsApproved?.() === false) return deny('cannot run: the contents of its plugin changed after it was approved; review it again in Codex');
  }
  const run = input.run ?? runCommandHook;
  const outcomes = await Promise.all(
    matching.map(async (h): Promise<HookOutcome> => {
      if (h.handler.type !== 'command') return { kind: 'none' };
      const result = await run({
        command: hookShellCommand(h.handler.command, input.env, input.platform),
        ...(h.handler.env === undefined ? {} : { env: h.handler.env }),
        stdin: input.stdin,
        cwd: input.cwd,
        timeoutMs: h.timeoutSec * 1000,
        signal: input.signal,
      });
      return interpretHookResult(result, `hook ${h.key}`);
    }),
  );
  for (const o of outcomes) {
    if (o.kind === 'deny') return { kind: 'deny', source: 'hook', reason: o.reason };
    if (o.kind === 'error') return { kind: 'deny', source: o.source, reason: o.reason };
  }
  const updates = outcomes.filter((o): o is Extract<HookOutcome, { kind: 'update' }> => o.kind === 'update');
  if (updates.length === 0) return { kind: 'allow' };
  const first = JSON.stringify(updates[0]?.input);
  if (updates.some((u) => JSON.stringify(u.input) !== first)) {
    return { kind: 'deny', source: 'hook-error', reason: 'several hooks rewrote the call differently' };
  }
  return { kind: 'allow', updatedInput: updates[0]?.input };
}
