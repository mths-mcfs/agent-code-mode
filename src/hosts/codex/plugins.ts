/**
 * Hook sources of installed Codex plugins.
 *
 * Reference: openai/codex rust-v0.172.0:
 * `core-plugin-common/src/{installed,plugin_id}.rs`, `core-plugins/src/{loader,manifest,remote}.rs`,
 * `utils/plugins/src/plugin_namespace.rs`, `hooks/src/engine/{discovery,plugin_trust,plugin_fingerprint}.rs`.
 *
 * Codex runs the hooks of each enabled plugin's active installation: the
 * version folder of `<codex home>/plugins/cache/<marketplace>/<plugin>/`
 * that it picks, the `hooks` entries of the first manifest there, or
 * `hooks/hooks.json` when that manifest declares none. An approval pins the
 * declaration and the content hash of the installation.
 *
 * Enablement: a `[plugins."<id>"]` table enables a plugin unless it says
 * `enabled = false`. The plugins the account installed remotely, and whether
 * they are enabled, come from the network and override the table: an
 * installed plugin that only they could enable is `enabledByConfig: false`.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError, type CodexConfig, type ConfigIo } from './config.js';

export interface PluginHookSource {
  /** `<plugin>@<marketplace>:<path in the plugin>`, the prefix of the hook trust keys; empty with `problem`. */
  readonly keySource: string;
  /** For messages: the file the hooks come from. */
  readonly file: string;
  /** The `hooks` table of the hooks file (events to matcher groups). */
  readonly events?: unknown;
  /** Why hooks Codex may read here cannot be read. */
  readonly problem?: string;
}

export interface CandidatePlugin {
  readonly id: string;
  /** True when the config enables the plugin; false when only a remote install could. */
  readonly enabledByConfig: boolean;
  /** Variables Codex sets for the plugin's hooks and substitutes as `${NAME}` in their commands. */
  readonly env: Readonly<Record<string, string>>;
  readonly sources: readonly PluginHookSource[];
  /** Codex's content hash of the installation as it is now; undefined when Codex could not compute it either. */
  contentHash(): string | undefined;
}

/** In Codex's order (`DISCOVERABLE_PLUGIN_MANIFEST_PATHS`). */
const MANIFEST_DIRS = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];
/** A root `plugin.json` with this `$schema` is an Agent Plugin, whose hooks Codex does not load. */
const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/';
const DEFAULT_HOOKS_FILE = 'hooks/hooks.json';

// plugin_id.rs `validate_plugin_segment`.
const MARKETPLACE_NAME = /^[A-Za-z0-9_-]+$/;
const PLUGIN_NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
// installed.rs `validate_plugin_version_segment`.
const VERSION_NAME = /^[A-Za-z0-9._+-]+$/;
/** The versions the Rust `semver` crate parses, when the three numbers also fit in 64 bits. */
const SEMVER =
  /^((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*))?(?:\+([\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*))?$/;

/** Marketplaces of plugins installed through the account (`remote.rs`). */
const REMOTE_MARKETPLACES = new Set([
  'openai-curated-remote',
  'created-by-me-remote',
  'workspace-directory',
  'workspace-shared-with-me',
  'workspace-shared-with-me-private',
  'workspace-shared-with-me-unlisted',
]);

const PluginsSchema = z.record(z.string(), z.looseObject({ enabled: z.boolean().optional() }).catch({}));

function splitId(id: string): { plugin: string; marketplace: string } | undefined {
  const at = id.lastIndexOf('@');
  if (at < 0) return undefined;
  const plugin = id.slice(0, at);
  const marketplace = id.slice(at + 1);
  return PLUGIN_NAME.test(plugin) && MARKETPLACE_NAME.test(marketplace) ? { plugin, marketplace } : undefined;
}

/** The identifiers that order a version, then those of its build metadata. `~` puts a release after its pre-releases. */
function parseSemver(version: string): { readonly main: string; readonly build: string } | undefined {
  const [, numbers, pre = '~', build = ''] = SEMVER.exec(version) ?? [];
  return numbers === undefined || numbers.split('.').some((n) => BigInt(n) >= 2n ** 64n) ? undefined : { main: `${numbers}.${pre}`, build };
}

/** The crate's order of dot-separated identifiers: numbers by value (`1` before `01`) and before text, then the longer list. */
function compareIdentifiers(a: string, b: string): number {
  const [xs, ys] = [a.split('.'), b.split('.')];
  for (const [i, x] of xs.entries()) {
    const y = ys[i];
    if (y === undefined) return 1;
    if (x === y) continue;
    const isNumber = /^\d*$/.test(x);
    if (isNumber !== /^\d*$/.test(y)) return isNumber ? -1 : 1;
    if (!isNumber) return x > y ? 1 : -1;
    return BigInt(x) === BigInt(y) ? x.length - y.length : BigInt(x) > BigInt(y) ? 1 : -1;
  }
  return xs.length - ys.length;
}

/**
 * The version folders Codex may load (`active_plugin_version`): "local" when
 * present, else the greatest. Codex compares two versions as semver when
 * both parse and as strings otherwise, which orders a mixed set
 * inconsistently: such a set is returned whole.
 */
export function activeVersions(names: readonly string[]): readonly string[] {
  const versions = names.filter((n) => VERSION_NAME.test(n) && n !== '.' && n !== '..');
  if (versions.includes('local')) return ['local'];
  if (versions.length < 2) return versions;
  const semvers = versions.flatMap((name) => {
    const key = parseSemver(name);
    return key === undefined ? [] : [{ name, ...key }];
  });
  if (semvers.length === versions.length) {
    return [semvers.reduce((best, v) => ((compareIdentifiers(v.main, best.main) || compareIdentifiers(v.build, best.build)) > 0 ? v : best)).name];
  }
  return semvers.length === 0 ? [versions.reduce((best, v) => (v > best ? v : best))] : versions;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Codex skips a manifest or hooks file it cannot parse.
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A manifest hooks path relative to the plugin root (`resolve_manifest_path`):
 * `./` followed by a path without `..` that stays under the root. Codex
 * ignores other paths ('ignored'). It drops empty and `.` components before
 * writing the trust key. Other characters may change there, so a path with
 * them has no known key ('unknown').
 */
function manifestPath(raw: string, platform: NodeJS.Platform): { readonly rel: string } | 'ignored' | 'unknown' {
  if (!raw.startsWith('./')) return 'ignored';
  const parts = raw.slice(2).split(platform === 'win32' ? /[/\\]/ : '/');
  if (parts[0] === '' || parts.includes('..')) return 'ignored';
  const kept = parts.filter((s) => s !== '' && s !== '.');
  return kept.every((s) => /^[A-Za-z0-9._ ()@+,-]+$/.test(s)) ? { rel: kept.join('/') } : 'unknown';
}

/** The manifest Codex reads (`find_plugin_manifest_path`): it stops at the first one, even when it cannot use it. */
function findManifest(io: ConfigIo, root: string): string | undefined {
  for (const dir of MANIFEST_DIRS) {
    const folder = io.entry(path.join(root, dir));
    if (folder === undefined) continue;
    if (folder.isSymlink || !folder.isDirectory) return undefined;
    const file = path.join(root, dir, 'plugin.json');
    const e = io.entry(file);
    if (e !== undefined) return e.isFile && !e.isSymlink ? file : undefined;
  }
  return undefined;
}

/** The hooks Codex loads from an installation (`load_plugin_hooks`). */
function hookSources(io: ConfigIo, id: string, root: string): PluginHookSource[] {
  const out: PluginHookSource[] = [];
  const read = (file: string): unknown => {
    // Codex skips what is not a file, is not JSON or is not there.
    if (io.entry(file)?.isFile !== true) return undefined;
    try {
      return parseJson(io.readFile(file));
    } catch (err) {
      out.push({ keySource: '', file, problem: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };
  const add = (keySource: string, file: string, doc: unknown): void => {
    if (isObject(doc) && doc['hooks'] !== undefined) out.push({ keySource, file, events: doc['hooks'] });
  };
  const agentFile = io.entry(path.join(root, 'plugin.json'));
  if (agentFile !== undefined && (agentFile.isSymlink || !agentFile.isFile)) return out;
  const agentManifest = read(path.join(root, 'plugin.json'));
  const schema = isObject(agentManifest) ? agentManifest['$schema'] : undefined;
  if (typeof schema === 'string' && schema.startsWith(AGENT_PLUGIN_SCHEMA)) return out;
  const file = findManifest(io, root);
  const manifest = file === undefined ? undefined : read(file);
  // Without a valid manifest Codex loads nothing of the plugin; serde also accepts a JSON array as the struct's fields.
  if (file === undefined || (!isObject(manifest) && !Array.isArray(manifest))) return out;
  const hooks = isObject(manifest) ? manifest['hooks'] : manifest[7];
  let entries: unknown[] = Array.isArray(hooks) ? hooks : [hooks];
  // Codex's parser also takes one hooks file written as the list of its two fields.
  const [description, events] = entries;
  if (entries.length === 2 && (description === null || typeof description === 'string') && isObject(events)) entries = [{ description, hooks: events }];
  const files = new Set<string>();
  let declared = false;
  if (entries.every((e) => typeof e === 'string')) {
    for (const entry of entries) {
      const p = manifestPath(entry, io.platform);
      if (p === 'ignored') continue;
      declared = true;
      if (p === 'unknown') out.push({ keySource: '', file, problem: `the trust key of its hooks path ${JSON.stringify(entry)} is unknown` });
      else files.add(p.rel);
    }
  } else {
    // Also read hooks/hooks.json: Codex falls back to it whenever serde rejects an inline hook (e.g. non-TOML MCP input
    // or float timeout), and plugin.json#hooks[i] keys never collide with hooks/hooks.json.
    entries.forEach((entry, index) => add(`${id}:plugin.json#hooks[${index}]`, file, entry));
  }
  if (!declared) files.add(DEFAULT_HOOKS_FILE);
  for (const rel of files) {
    const file = path.join(root, rel);
    add(`${id}:${rel}`, file, read(file));
  }
  return out;
}

/**
 * Codex's content hash of a plugin installation (`plugin_content_hash`):
 * SHA-256 over every entry's relative path, in the platform's form, and type,
 * and each file's size and bytes, in name order. Undefined where Codex fails: a symbolic link or
 * other special file inside the installation.
 */
export function pluginContentHash(io: ConfigIo, root: string): string | undefined {
  const top = io.entry(root);
  if (top === undefined || top.isSymlink || !top.isDirectory) return undefined;
  const hash = createHash('sha256').update('codex-plugin-bundle-v1');
  const u64 = (n: number): Buffer => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const skipped = (name: string): boolean => name === '__pycache__' || name === '.venv' || name.endsWith('.pyc') || name.endsWith('.egg-info');
  const pending: string[] = [''];
  while (pending.length > 0) {
    const rel = pending.pop() ?? '';
    if (rel !== '' && skipped(path.posix.basename(rel))) continue;
    const name = Buffer.from(io.platform === 'win32' ? rel.replaceAll('/', '\\') : rel, 'utf8');
    hash.update(u64(name.length)).update(name);
    const full = rel === '' ? root : path.join(root, rel);
    const e = io.entry(full);
    if (e === undefined || e.isSymlink) return undefined;
    if (e.isDirectory) {
      hash.update('directory');
      const names = io
        .listDir(full)
        .map((d) => d.name)
        .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
      for (let i = names.length - 1; i >= 0; i--) pending.push(rel === '' ? (names[i] ?? '') : `${rel}/${names[i] ?? ''}`);
    } else if (e.isFile) {
      const bytes = io.readBytes(full);
      if (bytes === undefined) return undefined;
      hash.update('file').update(u64(bytes.length)).update(bytes);
    } else {
      return undefined;
    }
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Plugins whose hooks Codex may run: the enabled ones and the installed ones
 * the account may enable. An id Codex cannot parse is left out. Throws when an
 * enabled plugin is not installed or it is unclear which version is active.
 */
export function candidatePlugins(config: CodexConfig, io: ConfigIo): CandidatePlugin[] {
  const parsed = PluginsSchema.safeParse(config.merged['plugins'] ?? {});
  if (!parsed.success) throw new ConfigError('[plugins] must be a table of plugin tables');
  const configured = new Map(Object.entries(parsed.data).map(([id, p]) => [id, p.enabled !== false]));
  const cache = path.join(config.codexHome, 'plugins', 'cache');
  const ids = new Set(configured.keys());
  for (const marketplace of io.listDir(cache)) {
    for (const plugin of io.listDir(path.join(cache, marketplace.name))) ids.add(`${plugin.name}@${marketplace.name}`);
  }
  const out: CandidatePlugin[] = [];
  for (const id of [...ids].sort()) {
    const parts = splitId(id);
    if (parts === undefined) continue;
    const enabledByConfig = configured.get(id) === true;
    // The account cannot enable what the config disables in any other marketplace.
    if (configured.get(id) === false && !REMOTE_MARKETPLACES.has(parts.marketplace)) continue;
    const base = path.join(cache, parts.marketplace, parts.plugin);
    const versions = activeVersions(io.listDir(base).flatMap((d) => (d.isDirectory ? [d.name] : [])));
    if (enabledByConfig && versions.length === 0) {
      throw new ConfigError(`plugin ${JSON.stringify(id)} is enabled, but it is not installed and the hooks of its active installation cannot be verified; install it or disable it to use this server`);
    }
    if (enabledByConfig && versions.length > 1) {
      throw new ConfigError(`plugin ${JSON.stringify(id)} is enabled, but it is unclear which installed version Codex loads (${[...versions].sort().join(', ')}); remove the old ones or disable the plugin to use this server`);
    }
    const data = path.join(config.codexHome, 'plugins', 'data', `${parts.plugin}-${parts.marketplace}`);
    for (const version of versions) {
      const root = path.join(base, version);
      out.push({
        id,
        enabledByConfig,
        env: { PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root, PLUGIN_DATA: data, CLAUDE_PLUGIN_DATA: data },
        sources: hookSources(io, id, root),
        contentHash: () => pluginContentHash(io, root),
      });
    }
  }
  return out;
}
