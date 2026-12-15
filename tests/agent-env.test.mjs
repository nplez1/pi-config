// pi-agent-env — the capture that lets an agent's `bash -c` inherit the login
// shell's environment without a hand-kept second list of variables.
//
// The single most important property, and the one the first version got wrong:
// what the cache contains must not depend on who ran the capture. Subtracting
// the caller's environment meant a capture run from a terminal — the workflow
// the README recommended — wrote nothing at all, and the resulting empty cache
// looked fresh for as long as no profile file was touched.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as capture from '../tools/agent-env/capture.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/**
 * A stand-in for zsh: answers each startup mode with a fixed environment, so a
 * capture can be exercised without an antigen/powerlevel10k profile in the way.
 */
function fakeShell(name, script) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

const NOISY = String.raw`\033]1337;RemoteHost=nathanp@host\033]1337;CurrentDir=/tmp`;

const plainShell = () => fakeShell('plain-zsh', String.raw`
case "$1" in
  -f)  printf '%s\0' 'PATH=/usr/bin:/bin' 'INHERITED=same' 'SCALAR=from-caller' ;;
  -l)  printf '%s\0' 'PATH=/usr/bin:/bin' 'INHERITED=same' 'SCALAR=from-profile' 'ADDED=1' ;;
  -i)  printf '${NOISY}'; printf '%s\0' '__PI_ENV_START__' 'PATH=/usr/bin:/bin' \
         'INHERITED=same' 'SCALAR=from-zshrc' 'ADDED=1' 'NVM_DIR=/nvm' 'PYENV_ROOT=/pyenv' ;;
esac`);

test('capture: PATH and per-process names are never carried over', () => {
  // PATH is the one that matters: the harness builds its own, with directories
  // a login shell has never heard of, and overwriting it breaks the reader.
  for (const name of ['PATH', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM', 'HOME', 'TMPDIR']) {
    assert.equal(capture.shouldDrop(name), true, `${name} must be dropped`);
  }
  // A per-pane or per-launch key would be pinned into every later shell.
  for (const name of ['ORCA_PANE_KEY', 'PI_SESSION_ID', 'XPC_FLAGS', '__CFBundleIdentifier']) {
    assert.equal(capture.shouldDrop(name), true, `${name} must be dropped`);
  }
  // Prompt plumbing is genuinely exported, and genuinely useless in a command.
  for (const name of ['P9K_SSH', '_ZSH_TMUX_FIXED_CONFIG', 'LESS_TERMCAP_md', 'JENV_SHELL']) {
    assert.equal(capture.shouldDrop(name), true, `${name} must be dropped`);
  }
  // What the profile actually sets has to survive.
  for (const name of ['JAVA_HOME', 'ANDROID_HOME', 'P4PORT', 'ARTIFACTORY_USER', 'GITHUB_TOKEN']) {
    assert.equal(capture.shouldDrop(name), false, `${name} must be kept`);
  }
  // Not an identifier, so it cannot be an export line at all.
  assert.equal(capture.shouldDrop('BASH-FUNC'), true);
  assert.equal(capture.shouldDrop('9LEADING'), true);
});

test('capture: a value survives quoting whatever it contains', () => {
  assert.equal(capture.quote('plain'), "'plain'");
  assert.equal(capture.quote("it's"), "'it'\\''s'");
  assert.equal(capture.quote('two\nlines'), "'two\nlines'");
  assert.equal(capture.quote('$HOME `id`'), "'$HOME `id`'");
});

test('capture: env -0 parses without splitting a value on its newlines', () => {
  const pairs = capture.parseEnv(Buffer.from('A=1\0B=two\nlines\0C=\0\n'));
  assert.deepEqual(pairs, [
    ['A', '1'],
    ['B', 'two\nlines'],
    ['C', ''],
  ]);
});

test('capture: only what the profile changes is written', () => {
  const pairs = [
    ['PATH', '/usr/bin'], // handled separately, never assigned
    ['INHERITED', 'same'], // identical to the reference: the profile did not set it
    ['CHANGED', 'new'], // the profile overrode it
    ['ADDED', 'value'], // the profile created it
    ['ESCAPED', '\u001b]1337;RemoteHost=x'], // startup noise, must not be sourced
  ];
  const { text, kept } = capture.renderExports(pairs, {
    stamp: 'then',
    source: 'login zsh',
    baseline: { INHERITED: 'same', CHANGED: 'old', PATH: '/usr/bin' },
  });

  assert.equal(kept, 2);
  assert.ok(text.includes("export CHANGED='new'"));
  assert.ok(text.includes("export ADDED='value'"));
  assert.ok(!text.includes('INHERITED'), 'an unchanged inherited value pins the parent process');
  assert.ok(!text.includes('export PATH='), 'a reference PATH covers /usr/bin: nothing to append');
  assert.ok(!text.includes('ESCAPED'), 'an escape sequence must never reach a shell');
  assert.ok(text.includes('do not edit'), 'the file says it is generated');
  assert.ok(text.startsWith(capture.MAGIC), [`the first line names the format`, text.slice(0, 40)]);
});

test('capture: PATH is appended, never replaced', () => {
  // The harness PATH carries directories no login shell knows (Orca's bin,
  // ~/.pi/agent/bin). A login shell's PATH must only add to it, and only the
  // directories the *system* PATH lacks — not the ones this launch happens to
  // have, or the append would differ between a launch from a shell and from an app.
  const { text, appended } = capture.renderExports([['PATH', '/usr/bin:/opt/homebrew/bin:/usr/bin']], {
    baseline: { PATH: '/usr/bin' },
  });
  assert.deepEqual(appended, ['/opt/homebrew/bin']);
  assert.ok(text.includes("for _pi_d in '/opt/homebrew/bin'; do"), text);
  assert.ok(text.includes('case ":$PATH:" in *":$_pi_d:"*)'), 'each directory is appended only if absent');
  assert.ok(!/^export PATH='/m.test(text), 'PATH is appended, never assigned');
});

test('capture: a later probe may add names, never overwrite them', () => {
  // The interactive pass runs `.zshrc`, where `jenv init -` clears JAVA_HOME on
  // this machine. It may contribute a name login never set; it may not replace
  // one it did, or `.zshrc` would undo `.zprofile`.
  const { text, kept } = capture.renderExports(
    [['JAVA_HOME', '/clobbered'], ['NVM_DIR', '/nvm']],
    { baseline: new Map([['JAVA_HOME', '/openjdk11']]), additiveOnly: true },
  );
  assert.equal(kept, 1);
  assert.ok(text.includes("export NVM_DIR='/nvm'"));
  assert.ok(!text.includes('clobbered'), 'an interactive value must not override a login one');
});

test('capture: what it writes does not depend on who ran it', () => {
  const shell = plainShell();

  // Reference: the same zsh with no startup files. The profile's delta is the
  // difference from *that* — not from whatever environment the caller had.
  assert.deepEqual(capture.referenceArgs('/bin/zsh'), ['-f', '-c']);
  assert.deepEqual(capture.referenceArgs('/bin/bash'), ['--noprofile', '--norc', '-c']);

  const first = capture.capture({ shell, timeout: 5000 });
  const sweep = capture.cacheExports(first.text);
  assert.equal(sweep.get('SCALAR'), "'from-profile'", 'the login value wins');
  assert.equal(sweep.get('ADDED'), "'1'");
  assert.equal(sweep.get('NVM_DIR'), "'/nvm'", 'the interactive pass fills the gap');
  assert.equal(sweep.has('INHERITED'), false, 'unchanged vs the reference');
  assert.ok(!first.text.includes('from-zshrc'), 'interactive never overrides login');
  assert.ok(!first.text.includes('from-caller'), 'the reference is not written');
  assert.ok(!first.text.includes('1337;'), 'startup noise is cut at the marker');

  // The regression: a caller that already has the profile's value. The old
  // baseline (process.env) would subtract SCALAR and write nothing for it; a
  // terminal — the documented way to regenerate the cache — has every one of
  // them, which is how a cache ends up fresh, 2 variables long, and useless.
  const before = process.env.SCALAR;
  process.env.SCALAR = 'from-profile';
  try {
    const second = capture.capture({ shell, timeout: 5000 });
    assert.deepEqual([...capture.cacheExports(second.text)], [...sweep], 'same output, different caller');
  } finally {
    if (before === undefined) delete process.env.SCALAR;
    else process.env.SCALAR = before;
  }
});

test('capture: a broken shell still yields an environment', () => {
  const shell = fakeShell('no-login-zsh', String.raw`
case "$1" in
  -f)  printf '%s\0' 'PATH=/usr/bin' ;;
  -l)  exit 1 ;;
  -i)  printf '%s\0' '__PI_ENV_START__' 'PATH=/usr/bin' 'FROM_ZSHRC_ONLY=1' ;;
esac`);
  const result = capture.capture({ shell, timeout: 5000 });
  assert.ok(result.text, 'an interactive-only machine still gets a cache');
  assert.equal(capture.cacheExports(result.text).get('FROM_ZSHRC_ONLY'), "'1'");
  assert.ok(result.failures.some((f) => f.includes('login')), 'the failure is reported, not swallowed');
});

test('capture: with no reference it writes nothing rather than the caller’s env', () => {
  // Keeping the previous cache is the safe outcome: writing what the caller
  // happened to export is what froze per-terminal detail into every later shell.
  const shell = fakeShell('no-startup-zsh', String.raw`
case "$1" in
  -f)  exit 1 ;;
  -l)  printf '%s\0' 'PATH=/usr/bin' 'SOMETHING=1' ;;
esac`);
  const result = capture.capture({ shell, timeout: 5000 });
  assert.equal(result.text, null);
  assert.ok(result.failures.some((f) => f.includes('reference')), result.failures.join('; '));
});

test('capture: a profile edit makes the cache stale, and a legacy cache is stale too', () => {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const cache = path.join(home, 'pi-config', 'agent-env.cache.sh');
  fs.mkdirSync(path.dirname(cache), { recursive: true });

  // No cache yet: stale by definition.
  assert.equal(capture.isStale(home, cache), true);

  // An unversioned or emptied cache is rebuilt even when it is not old: that is
  // exactly the state the caller-dependent capture left behind.
  fs.writeFileSync(cache, '# Generated by pi-agent-env from a real shell — do not edit.\n');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(cache, past, past);
  assert.equal(capture.isStale(home, cache), true, 'no version line means rebuild');

  fs.writeFileSync(cache, `${capture.MAGIC} — do not edit.\nexport A='1'\n# pi-agent-env v2 exports=1\n`);
  fs.utimesSync(cache, past, past);
  assert.equal(capture.isStale(home, cache), false, 'no profiles newer than the cache');

  // Every file a probe reads can change the capture: .zshenv and .zprofile via
  // login, .zshrc via the interactive pass.
  for (const name of ['.zshrc', '.zshenv', '.zprofile']) {
    const file = path.join(home, name);
    fs.writeFileSync(file, 'export X=1\n');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(file, future, future);
    assert.equal(capture.isStale(home, cache), true, `a newer ${name} must refresh the cache`);
    fs.utimesSync(file, past, past);
  }
});

test('capture: a check compares contents, not timestamps', () => {
  const cached = `${capture.MAGIC}\nexport KEEP='1'\nexport GONE='old'\nexport MOVED='was'\n`;
  const fresh = `${capture.MAGIC}\nexport KEEP='1'\nexport MOVED='now'\nexport NEW='1'\n`;
  const { missing, extra, changed } = capture.compareCache(cached, fresh);
  assert.deepEqual(missing, ['NEW']);
  assert.deepEqual(extra, ['GONE']);
  assert.deepEqual(changed, ['MOVED']);
  // A cache that lost 38 of its 40 variables differs from a perfect one in
  // exactly the way this reports — which is what --check exists to say.
  assert.deepEqual(capture.compareCache(fresh, fresh), { missing: [], extra: [], changed: [] });

  // The PATH block is not an export line, and losing it would strand an agent
  // launched from an app without brew; it counts as a difference of its own.
  const withPath = `${fresh}for _pi_d in '/opt/homebrew/bin'; do\n`;
  assert.deepEqual(capture.compareCache(fresh, withPath).missing, ['PATH']);
  assert.deepEqual(capture.compareCache(withPath, fresh).extra, ['PATH']);
});

test('capture: a probe runs in a scrubbed environment', () => {
  // Per-pane keys and temp dirs belong to the caller, not to the machine. A
  // probe that inherited the harness's environment froze them into every shell.
  const env = capture.scrubbedEnv(
    { HOME: '/home/x', PATH: '/a:/b', SHELL: '/bin/zsh', USER: 'u', LOGNAME: 'u', TMPDIR: '/t', ORCA_PANE_KEY: 'pane', SECRET: 'per-pane' },
    '/home/x',
  );
  assert.equal(env.HOME, '/home/x');
  assert.equal(env.TERM, 'dumb');
  assert.equal(env.USER, 'u');
  assert.equal(env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  for (const name of ['ORCA_PANE_KEY', 'SECRET']) {
    assert.equal(name in env, false, `${name} must not reach a probe`);
  }
});

test('capture: a profile setting that looks like harness noise is kept', () => {
  // ~/.zprofile sets ORCA_CLI_COMMAND on purpose; without it an agent cannot
  // hand work off. Every other ORCA_ name is still a per-pane detail.
  assert.equal(capture.shouldDrop('ORCA_CLI_COMMAND'), false);
  assert.equal(capture.shouldDrop('ORCA_PANE_KEY'), true);
  assert.equal(capture.shouldDrop('PI_SESSION'), true);
});

test('capture: an empty value never overwrites a working one', () => {
  const { text } = capture.renderExports([['TOKEN', ''], ['REAL', 'x']], { baseline: {} });
  assert.ok(!text.includes('TOKEN='), 'an empty probe value is not written');
  assert.ok(text.includes("export REAL='x'"));
});

test('capture: a re-capture keeps the PATH list whatever the launch had', () => {
  // The harness PATH never feeds the decision, so the same shell reports the same
  // directories whether it was started by a terminal or by an app with almost no
  // PATH — which is what makes a Finder launch keep brew, bun and Android.
  const shell = fakeShell('path-zsh', String.raw`
case "$1" in
  -f)  printf '%s\0' 'PATH=/usr/bin:/bin' ;;
  -l)  printf '%s\0' 'PATH=/usr/bin:/bin:/opt/homebrew/bin:/nix/bin' 'ADDED=1' ;;
esac`);
  const first = capture.capture({ shell, timeout: 5000 });
  const second = capture.capture({ shell, timeout: 5000 });
  assert.deepEqual(first.appended, ['/opt/homebrew/bin', '/nix/bin']);
  assert.deepEqual(second.appended, first.appended);
  assert.equal(capture.cacheExports(first.text).get('ADDED'), "'1'");
});

test('shim: finds ~/.local/bin/pi-agent-env when PATH does not carry it', () => {
  // A harness launched from an app inherits almost none of a login shell's PATH,
  // so `command -v pi-agent-env` fails even though install.sh linked it. The
  // shim must fall back to the installed link rather than silently do nothing.
  const home = path.join(root, 'shim-home');
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, '.config/pi-config'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi-agent-env'), `#!/bin/sh
printf '%s\\n' '${capture.MAGIC} exports=1' "export FROM_SHIM='yes'" \\
  > "$HOME/.config/pi-config/agent-env.cache.sh"
`, { mode: 0o755 });
  const shim = fileURLToPath(new URL('../tools/agent-env/agent-env.sh', import.meta.url));
  const run = (env) => execFileSync('/bin/bash',
    ['-c', `. "${shim}"; printf '%s' "\${FROM_SHIM:-missing}"`],
    { env, encoding: 'utf8' });
  assert.equal(run({ HOME: home, PATH: '/usr/bin:/bin' }), 'yes');

  // With no tool anywhere the shim still sources whatever cache exists and does
  // not turn every bash command into a shell error.
  const bare = path.join(root, 'shim-home-no-tool');
  fs.mkdirSync(path.join(bare, '.config/pi-config'), { recursive: true });
  fs.writeFileSync(path.join(bare, '.config/pi-config/agent-env.cache.sh'),
    `${capture.MAGIC} exports=1\nexport FROM_SHIM='cached'\n`);
  assert.equal(run({ HOME: bare, PATH: '/usr/bin:/bin' }), 'cached');
});

test('capture: the cache sits beside the harness settings and stays private', () => {
  assert.equal(capture.cachePath('/home/x', {}), path.join('/home/x', '.config', 'pi-config', capture.CACHE_FILE));
  assert.equal(
    capture.cachePath('/home/x', { XDG_CONFIG_HOME: '/xdg' }),
    path.join('/xdg', 'pi-config', capture.CACHE_FILE),
  );

  const home = path.join(root, 'private');
  const written = capture.writeCache(home, "export SECRET_TOKEN='v'\n", {
    file: path.join(home, 'agent-env.cache.sh'),
  });
  assert.equal(fs.statSync(written).mode & 0o777, 0o600, 'the cache carries tokens, so it is 600');
  assert.equal(fs.readFileSync(written, 'utf8'), "export SECRET_TOKEN='v'\n");
});
