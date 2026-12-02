import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Decision, PreparedCall, SessionContext } from '../../core/types.js';
import { CodexHostAdapter } from './adapter.js';
import { nodeConfigIo } from './config.js';
import { commandHookHash } from './hooks.js';
import { activeVersions, pluginContentHash } from './plugins.js';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acm-codex-plugins-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const ID = 'guard@example';
const COMMAND = 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"';
const HOOKS = `{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":${JSON.stringify(COMMAND)},"timeout":30}]}]}}\n`;
const GUARD = `#!/bin/sh
case "$(cat)" in
  *'"rm '*) echo "rm blocked: $PLUGIN_ROOT $CLAUDE_PLUGIN_ROOT $PLUGIN_DATA $CLAUDE_PLUGIN_DATA" >&2; exit 2 ;;
esac
`;
const PLUGIN: Readonly<Record<string, string>> = {
  '.codex-plugin/plugin.json': '{"name":"guard","version":"1.0.0"}\n',
  'hooks/hooks.json': HOOKS,
  'hooks/guard.sh': GUARD,
  'hooks-extra/note.txt': 'sorts between hooks and hooks.txt\n',
  'hooks.txt': '',
  'é.txt': 'é\n',
  '__pycache__/guard.pyc': 'skipped',
  'lib/guard.pyc': 'skipped',
};
// What `hooks/list` of codex-cli 0.172.0 returns as the hook's currentHash for PLUGIN: `<declaration>/<contents>`.
const CODEX_DECLARATION_HASH = 'sha256:5d8dda4ea84b0bd0e4b77e50d3b04bcdece9d52e4e7c01785ee6a606fbe8a790';
const CODEX_CONTENT_HASH = 'sha256:1b2f885451a2358a343e204b9bae94209cec28422967f0dcd817cf8eb1648646';

type Files = Readonly<Record<string, string>>;

function install(home: string, files: Files, { id = ID, version = '1.0.0' } = {}): string {
  const [plugin = '', marketplace = ''] = id.split('@');
  const root = path.join(home, 'plugins', 'cache', marketplace, plugin, version);
  mkdirSync(path.join(root, 'empty'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const enable = (id = ID, enabled = true): string => `[plugins."${id}"]\nenabled = ${enabled}\n`;
const state = (fields: Record<string, string | boolean>, { id = ID, source = 'hooks/hooks.json' } = {}): string =>
  `[hooks.state."${id}:${source}:pre_tool_use:0:0"]\n${Object.entries(fields).map(([k, v]) => `${k} = ${JSON.stringify(v)}\n`).join('')}`;
const APPROVAL = { trusted_hash: CODEX_DECLARATION_HASH, trusted_content_hash: CODEX_CONTENT_HASH };
const contents = (root: string): string => pluginContentHash(nodeConfigIo(), root) ?? 'none';

let homes = 0;
function codexHome(config: string, name = `home${homes++}`): string {
  const home = path.join(base, name);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'config.toml'), config);
  return home;
}

const ctx: SessionContext = { host: 'codex', cwd: base, roots: [], permissionMode: 'default', sources: {} };
const bash = (command: string): PreparedCall => ({ id: 'c1', tool: 'bash', args: { command }, effect: { command, shell: { path: '/bin/bash', args: ['-c'] }, cwd: base, timeoutMs: 1000, containment: { mode: 'none' } } });

/** Loads the policy of `home` and returns what authorizes a command under it. */
async function session(home: string, { argv = ['codex'], requirements = '' } = {}): Promise<(command: string) => Promise<Decision>> {
  const systemDir = path.join(home, 'etc');
  mkdirSync(systemDir, { recursive: true });
  writeFileSync(path.join(systemDir, 'requirements.toml'), requirements);
  const io = { ...nodeConfigIo({ CODEX_HOME: home }), home: path.join(home, 'user'), systemDir, parentArgv: () => argv };
  const adapter = new CodexHostAdapter({ io: () => io, hookEnv: { ...process.env, SHELL: '/bin/sh' }, stateDir: path.join(home, 'state') });
  const policy = await adapter.loadPolicy(ctx);
  if ('error' in policy) throw new Error(policy.error);
  return (command) => adapter.authorize(bash(command), ctx, policy, new AbortController().signal);
}

const hooksFile = (command: string): string => JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command }] }] } });
const inline = (command: string): string => `{"hooks":${hooksFile(command)}}`;

const ALLOW = { kind: 'allow' };
const unverified = (reason: string) => ({ kind: 'deny', source: 'unsupported-config', reason: expect.stringContaining(reason) });

describe('activeVersions', () => {
  it.each<[string, string[], string[]]>([
    ['nothing installed', [], []],
    ['names Codex rejects', ['.', '..', 'a b', '1.0.0'], ['1.0.0']],
    ['"local" over any version', ['9.0.0', 'local', 'abc'], ['local']],
    ['semver by number, not as text', ['9.0.0', '10.0.0', '2.0.0'], ['10.0.0']],
    ['one pre-release', ['1.0.0-beta.1'], ['1.0.0-beta.1']],
    ['names that are not semver, as text', ['abc', 'abd', '12ab'], ['abd']],
    ['semver mixed with other names', ['1.0.0', 'abc'], ['1.0.0', 'abc']],
    ['a release over its pre-releases', ['1.0.0-rc.1', '1.0.0', '1.0.0-zz'], ['1.0.0']],
    ['a pre-release of a greater version', ['1.0.0', '1.1.0-alpha'], ['1.1.0-alpha']],
    ['pre-release numbers by value', ['1.0.0-rc.9', '1.0.0-rc.10', '1.0.0-rc.2'], ['1.0.0-rc.10']],
    ['pre-release text over numbers', ['1.0.0-rc.a', '1.0.0-rc.10'], ['1.0.0-rc.a']],
    ['the longer pre-release', ['1.0.0-rc.1', '1.0.0-rc'], ['1.0.0-rc.1']],
    ['build metadata, which the semver crate orders', ['1.0.0+9', '1.0.0+010', '1.0.0+10', '1.0.0'], ['1.0.0+010']],
    ['numbers over 64 bits, which are not semver', ['18446744073709551616.0.0', '2.0.0'], ['18446744073709551616.0.0', '2.0.0']],
    ['leading zeros, which semver rejects', ['01.0.0', '1.0.0'], ['01.0.0', '1.0.0']],
  ])('%s', (_name, names, expected) => {
    expect(activeVersions(names)).toEqual(expected);
    expect(activeVersions([...names].reverse())).toEqual([...expected].reverse());
  });
});

it('hashes paths with the separator of the platform', () => {
  const root = install(codexHome(''), { 'hooks/hooks.json': '{}' });
  rmSync(path.join(root, 'empty'), { recursive: true });
  // SHA-256 of the entries "", "hooks" and "hooks\\hooks.json" as plugin_fingerprint.rs writes them.
  expect(pluginContentHash({ ...nodeConfigIo(), platform: 'win32' }, root)).toBe('sha256:17901d819f5da42e69e2a7e0e90729827ac2ea3cefa7491095e9139d1e4563cb');
});

describe.runIf(process.platform !== 'win32')('Codex plugin hooks', () => {
  it('computes the hashes Codex computes', () => {
    const root = install(codexHome(''), PLUGIN);
    expect(commandHookHash({ matcher: 'Bash', command: COMMAND, timeoutSec: 30, async: false })).toBe(CODEX_DECLARATION_HASH);
    expect(contents(root)).toBe(CODEX_CONTENT_HASH);
    symlinkSync('hooks.txt', path.join(root, 'link.txt'));
    expect(pluginContentHash(nodeConfigIo(), root)).toBeUndefined();
  });

  it('allows calls when the enabled plugins have no hooks, and refuses the load when one is not installed', async () => {
    const home = codexHome(enable() + enable('not a plugin id') + enable('missing@example', false));
    install(home, { '.codex-plugin/plugin.json': '{"name":"guard"}' });
    expect(await (await session(home))('rm x')).toEqual(ALLOW);
    writeFileSync(path.join(home, 'config.toml'), enable() + enable('missing@example'));
    await expect(session(home)).rejects.toThrow(/"missing@example" is enabled.*the hooks of its active installation cannot be verified/);
  });

  it.each<[string, Files, string | undefined]>([
    ['the first manifest', { '.codex-plugin/plugin.json': inline('exit 0'), '.claude-plugin/plugin.json': inline('exit 2') }, 'plugin.json#hooks[0]'],
    ['the first manifest, which declares none', { '.codex-plugin/plugin.json': '{}', '.claude-plugin/plugin.json': inline('exit 2'), 'hooks/hooks.json': hooksFile('exit 0') }, 'hooks/hooks.json'],
    ['the next manifest', { '.codex-plugin/note.txt': '', '.claude-plugin/plugin.json': inline('exit 0') }, 'plugin.json#hooks[0]'],
    ['the manifest, not the default file', { '.codex-plugin/plugin.json': '{"hooks":"./a.json"}', 'a.json': hooksFile('exit 0'), 'hooks/hooks.json': hooksFile('exit 2') }, 'a.json'],
    ['the default file when the inline hooks are invalid', { '.codex-plugin/plugin.json': '{"hooks":{"hooks":{"Stop":[{"hooks":[{"type":"http"}]}]}}}', 'hooks/hooks.json': hooksFile('exit 0') }, 'hooks/hooks.json'],
    ['a hooks file written as a list', { '.codex-plugin/plugin.json': `{"hooks":["./a.json",${JSON.stringify(JSON.parse(hooksFile('exit 0')).hooks)}]}`, 'a.json': hooksFile('exit 2') }, 'plugin.json#hooks[0]'],
    ['the default file when every path may leave the plugin', { '.codex-plugin/plugin.json': '{"hooks":["./../x.json","./a/../b.json"]}', 'b.json': hooksFile('exit 2'), 'hooks/hooks.json': hooksFile('exit 0') }, 'hooks/hooks.json'],
    ['nothing without a manifest', { 'hooks/hooks.json': hooksFile('exit 2') }, undefined],
    ['nothing when the first manifest is invalid', { '.codex-plugin/plugin.json': '{', '.claude-plugin/plugin.json': inline('exit 2') }, undefined],
    ['nothing of an Agent Plugin', { 'plugin.json': '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"}', '.codex-plugin/plugin.json': inline('exit 2') }, undefined],
  ])('reads the hooks Codex reads: %s', async (_name, files, source) => {
    const home = codexHome('');
    const root = install(home, files);
    const hash = commandHookHash({ matcher: undefined, command: 'exit 0', timeoutSec: 600, async: false });
    writeFileSync(path.join(home, 'config.toml'), enable() + (source === undefined ? '' : state({ trusted_hash: hash, trusted_content_hash: contents(root) }, { source })));
    // Not finding the approved hook refuses the load, and under the bypass any other hook denies the call.
    expect(await (await session(home, { argv: ['codex', '--dangerously-bypass-hook-trust'] }))('ls')).toEqual(ALLOW);
  });

  it('runs an approved hook, which allows one call and denies another', async () => {
    const home = codexHome(enable() + state(APPROVAL));
    const root = install(home, PLUGIN);
    const data = path.join(home, 'plugins', 'data', 'guard-example');
    const authorize = await session(home);
    expect(await authorize('ls')).toEqual(ALLOW);
    expect(await authorize('rm x')).toEqual({ kind: 'deny', source: 'hook', reason: `rm blocked: ${root} ${root} ${data} ${data}` });
  });

  it('replaces the plugin variables in the command itself', async () => {
    const names = ['PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_DATA'];
    // Single quotes: the shell expands nothing. `$&` would be special in a replacement string.
    const command = `echo '${[...names, 'HOME'].map((n) => `\${${n}}`).join(' ')}' >&2; exit 2`;
    const home = codexHome('', 'home$&');
    const root = install(home, { '.codex-plugin/plugin.json': '{}', 'hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command }] }] } }) });
    const hash = commandHookHash({ matcher: undefined, command, timeoutSec: 600, async: false });
    writeFileSync(path.join(home, 'config.toml'), enable() + state({ trusted_hash: hash, trusted_content_hash: contents(root) }));
    const data = path.join(home, 'plugins', 'data', 'guard-example');
    expect(await (await session(home))('ls')).toEqual({ kind: 'deny', source: 'hook', reason: `${root} ${root} ${data} ${data} \${HOME}` });
  });

  it.each<[string, string, object]>([
    ['never approved: Codex skips the hook', '', ALLOW],
    ['only a content hash: not an approval', state({ trusted_content_hash: CODEX_CONTENT_HASH }), ALLOW],
    ['approved, then turned off', state({ ...APPROVAL, enabled: false }), ALLOW],
    ['these contents were approved through another hook, but not this declaration', `${state({ ...APPROVAL, trusted_hash: 'sha256:other', trusted_content_hash: 'sha256:old' })}[hooks.state."${ID}:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:x"\ntrusted_content_hash = "${CODEX_CONTENT_HASH}"\n`, unverified('(it changed after it was approved')],
    ['an approval from before content hashes', state({ trusted_hash: CODEX_DECLARATION_HASH }), unverified('does not cover the contents')],
    ['other contents were approved', state({ ...APPROVAL, trusted_content_hash: 'sha256:other' }), unverified('contents of its plugin changed')],
    ['an approval that cannot be parsed', state({ ...APPROVAL, enabled: 'yes' }), unverified('could not be parsed')],
  ])('approval: %s', async (_name, approval, expected) => {
    const home = codexHome(enable() + approval);
    install(home, PLUGIN);
    // `ls` is a call the hook itself would allow.
    expect(await (await session(home))('ls')).toMatchObject(expected);
  });

  it('checks the contents again at every call', async () => {
    const home = codexHome(enable() + state(APPROVAL));
    const root = install(home, PLUGIN);
    const authorize = await session(home);
    expect(await authorize('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
    writeFileSync(path.join(root, 'hooks', 'guard.sh'), 'exit 0\n');
    expect(await authorize('rm x')).toMatchObject(unverified('contents of its plugin changed'));
    writeFileSync(path.join(root, 'hooks', 'guard.sh'), GUARD);
    expect(await authorize('ls')).toEqual(ALLOW);
    symlinkSync('/dev/null', path.join(root, 'link'));
    expect(await authorize('ls')).toMatchObject(unverified('contents of its plugin changed'));
  });

  it.each<[string, Files]>([
    ['the hooks file is gone', { 'hooks/guard.sh': GUARD }],
    ['the hooks file is not JSON', { ...PLUGIN, 'hooks/hooks.json': '{' }],
    ['the hooks file declares another format', { ...PLUGIN, 'hooks/hooks.json': '{"hooks":{"PreToolUse":[{"hooks":[{"type":"http"}]}]}}' }],
    ['the hooks file declares nothing', { ...PLUGIN, 'hooks/hooks.json': '{"hooks":{"PreToolUse":[]}}' }],
    ['the matcher no longer covers the call', { ...PLUGIN, 'hooks/hooks.json': HOOKS.replace('"Bash"', '"Other"') }],
    ['the manifest names the file in a way that hides its trust key', { '.codex-plugin/plugin.json': '{"hooks":"./a%20b.json"}', 'a%20b.json': HOOKS }],
  ])('refuses the load when an approved hook cannot be found: %s', async (_name, files) => {
    const home = codexHome(enable() + state(APPROVAL));
    install(home, files);
    await expect(session(home)).rejects.toThrow('"guard@example" has an approved hook');
    // Turning the hook off, or the plugin, lifts it.
    for (const config of [enable() + state({ ...APPROVAL, enabled: false }), enable(ID, false) + state(APPROVAL)]) {
      writeFileSync(path.join(home, 'config.toml'), config);
      expect(await (await session(home))('ls')).toEqual(ALLOW);
    }
  });

  it('accepts that an approved hook is gone once the current contents are approved through another hook', async () => {
    const stale = state({ ...APPROVAL, trusted_content_hash: 'sha256:old' }, { source: 'old.json' });
    const home = codexHome(enable() + stale);
    install(home, PLUGIN);
    await expect(session(home)).rejects.toThrow('has an approved hook');
    writeFileSync(path.join(home, 'config.toml'), enable() + stale + state(APPROVAL));
    expect(await (await session(home))('ls')).toEqual(ALLOW);
    expect(await (await session(home))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
  });

  it('refuses the load when the current contents are approved with a hook it does not find', async () => {
    const home = codexHome('');
    const root = install(home, { '.codex-plugin/plugin.json': '{"hooks":"./a%20b.json"}', 'a%20b.json': HOOKS });
    const approval = { ...APPROVAL, trusted_content_hash: contents(root) };
    writeFileSync(path.join(home, 'config.toml'), enable() + state(approval, { source: 'a%20b.json' }));
    await expect(session(home)).rejects.toThrow('has an approved hook');
  });

  it('does not let --dangerously-bypass-hook-trust stand for a plugin approval', async () => {
    const argv = ['codex', '--dangerously-bypass-hook-trust'];
    const home = codexHome(enable());
    install(home, PLUGIN);
    expect(await (await session(home, { argv }))('ls')).toMatchObject(unverified('no approval'));
    writeFileSync(path.join(home, 'config.toml'), enable() + state(APPROVAL));
    expect(await (await session(home, { argv }))('ls')).toEqual(ALLOW);
    expect(await (await session(home, { argv }))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
  });

  it('runs the hooks of the active version only, and refuses the load when it is unclear', async () => {
    const home = codexHome(enable() + state(APPROVAL));
    install(home, { 'hooks/hooks.json': HOOKS }, { version: '9.0.0' });
    install(home, PLUGIN, { version: '10.0.0' });
    expect(await (await session(home))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
    // A link to a version is not a version.
    symlinkSync('10.0.0', path.join(home, 'plugins', 'cache', 'example', 'guard', 'latest'));
    expect(await (await session(home))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
    install(home, { 'hooks/hooks.json': HOOKS }, { version: '10.0.0-rc.1' });
    expect(await (await session(home))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
    install(home, PLUGIN, { version: 'abc' });
    await expect(session(home)).rejects.toThrow('unclear which installed version');
    install(home, { '.codex-plugin/plugin.json': '{"name":"guard"}' }, { version: 'local' });
    await expect(session(home)).rejects.toThrow('has an approved hook');
  });

  it.each<[string, string, string, object]>([
    ['disabled in the config', 'guard@example', enable('guard@example', false), ALLOW],
    ['not in the config', 'guard@example', '', unverified('does not enable its plugin')],
    ['from an account marketplace, disabled in the config', 'guard@openai-curated-remote', enable('guard@openai-curated-remote', false), unverified('does not enable its plugin')],
  ])('installed but not enabled, with an approved hook: %s', async (_name, id, config, expected) => {
    const home = codexHome(config + state(APPROVAL, { id }));
    install(home, PLUGIN, { id });
    // Versions that cannot be ordered do not refuse the load here.
    install(home, PLUGIN, { id, version: 'abc' });
    expect(await (await session(home))('ls')).toMatchObject(expected);
    writeFileSync(path.join(home, 'config.toml'), config);
    expect(await (await session(home))('ls')).toEqual(ALLOW);
  });

  it.each<[string, unknown, Files, string]>([
    ['a path', './.codex/pre.json', { '.codex/pre.json': HOOKS }, '.codex/pre.json'],
    ['a path with parentheses', './hooks/(pre).json', { 'hooks/(pre).json': HOOKS }, 'hooks/(pre).json'],
    ['a path with redundant parts', './hooks/.//pre.json', { 'hooks/pre.json': HOOKS }, 'hooks/pre.json'],
    ['several paths', ['./a.json', './b/c.json'], { 'a.json': '{"hooks":{}}', 'b/c.json': HOOKS }, 'b/c.json'],
    ['inline hooks', JSON.parse(HOOKS), {}, 'plugin.json#hooks[0]'],
    ['several inline hooks', [{ hooks: {} }, JSON.parse(HOOKS)], {}, 'plugin.json#hooks[1]'],
    ['an inline hook Codex rejects, falling back to hooks/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'mcp_tool', server: 'example', tool: 'example', input: { value: null } }] }] } }, { 'hooks/hooks.json': HOOKS }, 'hooks/hooks.json'],
  ])('finds hooks a manifest declares as %s', async (_name, hooks, files, source) => {
    const home = codexHome('');
    const root = install(home, { '.claude-plugin/plugin.json': JSON.stringify({ name: 'guard', hooks }), 'hooks/guard.sh': GUARD, ...files });
    writeFileSync(path.join(home, 'config.toml'), enable() + state({ ...APPROVAL, trusted_content_hash: contents(root) }, { source }));
    const authorize = await session(home);
    expect(await authorize('ls')).toEqual(ALLOW);
    expect(await authorize('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
  });

  it('falls back to hooks/hooks.json for a JSON-array manifest and reads positional hooks at index 7', async () => {
    const home = codexHome(enable());
    const root = install(home, { '.codex-plugin/plugin.json': '[]', 'hooks/hooks.json': HOOKS, 'hooks/guard.sh': GUARD });
    expect(await (await session(home, { argv: ['codex', '--dangerously-bypass-hook-trust'] }))('ls')).toMatchObject(unverified('no approval'));
    writeFileSync(path.join(home, 'config.toml'), enable() + state({ ...APPROVAL, trusted_content_hash: contents(root) }));
    const authorize = await session(home);
    expect(await authorize('ls')).toEqual(ALLOW);
    expect(await authorize('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
    const posHome = codexHome(enable());
    const posRoot = install(posHome, { '.codex-plugin/plugin.json': JSON.stringify(['guard', null, null, [], null, null, null, './custom.json', null, null]), 'custom.json': HOOKS, 'hooks/guard.sh': GUARD });
    writeFileSync(path.join(posHome, 'config.toml'), enable() + state({ ...APPROVAL, trusted_content_hash: contents(posRoot) }, { source: 'custom.json' }));
    expect(await (await session(posHome))('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
  });

  it('ignores a stale hooks/hooks.json approval once a current inline hook approval establishes the active source', async () => {
    const home = codexHome('');
    const root = install(home, { '.codex-plugin/plugin.json': JSON.stringify({ name: 'guard', hooks: JSON.parse(HOOKS) }), 'hooks/hooks.json': HOOKS, 'hooks/guard.sh': GUARD });
    const staleDefault = state({ ...APPROVAL, trusted_content_hash: 'sha256:old-bundle' }, { source: 'hooks/hooks.json' });
    const currentInline = state({ ...APPROVAL, trusted_content_hash: contents(root) }, { source: 'plugin.json#hooks[0]' });
    writeFileSync(path.join(home, 'config.toml'), enable() + staleDefault + currentInline);
    const authorize = await session(home);
    expect(await authorize('ls')).toEqual(ALLOW);
    expect(await authorize('rm x')).toMatchObject({ kind: 'deny', source: 'hook' });
  });

  it.skipIf(process.platform === 'win32')('does not fingerprint a dual-source plugin when it has no hook approvals', async () => {
    const home = codexHome(enable());
    const root = install(home, { '.codex-plugin/plugin.json': JSON.stringify({ name: 'guard', hooks: JSON.parse(HOOKS) }), 'hooks/hooks.json': HOOKS, 'asset.txt': 'x' });
    const asset = path.join(root, 'asset.txt');
    chmodSync(asset, 0o000);
    try {
      expect(await (await session(home))('ls')).toEqual(ALLOW);
    } finally {
      chmodSync(asset, 0o644);
    }
  });

  it.each<[string, Files]>([
    ['a hooks file in another format', { '.codex-plugin/plugin.json': '{}', 'hooks/hooks.json': '{"hooks":{"PreToolUse":[{"hooks":[{"type":"http","url":"https://example.com"}]}]}}' }],
    ['a manifest path whose trust key is unknown', { '.codex-plugin/plugin.json': '{"hooks":"./a%20b.json"}' }],
  ])('ignores hooks it cannot read when none can run, and refuses the load under --dangerously-bypass-hook-trust: %s', async (_name, files) => {
    const home = codexHome(enable());
    install(home, files);
    expect(await (await session(home))('ls')).toEqual(ALLOW);
    await expect(session(home, { argv: ['codex', '--dangerously-bypass-hook-trust'] })).rejects.toThrow('cannot read the hooks of plugin "guard@example"');
  });

  it('skips what Codex skips: paths outside the plugin, folders and files that are not JSON', async () => {
    const home = codexHome(enable());
    install(home, { '.codex-plugin/plugin.json': '{"hooks":["../x.json","/x.json","x.json","./hooks"]}', 'hooks/hooks.json': '{' });
    expect(await (await session(home))('ls')).toEqual(ALLOW);
    expect(await (await session(home, { argv: ['codex', '--dangerously-bypass-hook-trust'] }))('ls')).toEqual(ALLOW);
  });

  it('ignores plugins when only managed hooks may run', async () => {
    const home = codexHome(enable() + state(APPROVAL));
    install(home, PLUGIN);
    expect(await (await session(home, { requirements: 'allow_managed_hooks_only = true\n' }))('rm x')).toEqual(ALLOW);
  });
});
