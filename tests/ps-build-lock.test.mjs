import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ext = await import(
  fileURLToPath(new URL('../dot-pi/agent/extensions/ps-build-lock.ts', import.meta.url))
);
const { detectBuild, wrapBuildCommand, shellQuote, default: register } = ext;

const helper = fileURLToPath(new URL('../tools/ps-build-lock/ps-build-lock', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['-c', 'pass']).status === 0;

/** A throwaway HOME/state tree for the helper. */
function tempLockDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-build-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runHelper(args, env, cwd = process.cwd()) {
  return spawnSync('python3', [helper, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function spawnHelper(args, env, cwd = process.cwd()) {
  return new Promise((resolve) => {
    const child = spawn('python3', [helper, ...args], {
      cwd,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- detection ---------------------------------------------------------------

test('recognises the ps-build skill invocation in every spelling it is issued in', () => {
  assert.deepEqual(detectBuild('python .agents/skills/ps-build/scripts/ps_build.py build --product photoshop --platform mac --config debug --arch arm64'),
    { script: 'ps_build.py', action: 'build' });
  assert.deepEqual(detectBuild('python3 -u .agents/skills/ps-build/scripts/ps_build.py setup --products all --platforms mac'),
    { script: 'ps_build.py', action: 'setup' });
  assert.deepEqual(detectBuild('cd /Users/nathanp/repos/Photoshop/main && python .agents/skills/ps-build/scripts/ps_build.py all --product photoshop --platform mac --config debug --arch arm64 --test > build.log 2>&1; tail -n 120 build.log'),
    { script: 'ps_build.py', action: 'all' });
  assert.deepEqual(detectBuild('env PS_COMPOSER_CACHE_ROOT=/tmp/cache python "$ROOT/.agents/skills/ps-build/scripts/ps_build.py" test --product photoshop --platform mac --config debug --arch arm64'),
    { script: 'ps_build.py', action: 'test' });
  assert.deepEqual(detectBuild('/Users/nathanp/.venv/bin/python /abs/ps_build.py build'), { script: 'ps_build.py', action: 'build' });
  assert.deepEqual(detectBuild('./.agents/skills/ps-build/scripts/ps_build.py build'), { script: 'ps_build.py', action: 'build' });
  assert.deepEqual(detectBuild('bash -lc "python .agents/skills/ps-build/scripts/ps_build.py build --product x"'),
    { script: 'ps_build.py', action: 'build' });
});

test('recognises a direct ps.sh invocation but not its read-only actions', () => {
  assert.deepEqual(detectBuild('./ps.sh build -c debug -a arm64'), { script: 'ps.sh', action: 'build' });
  assert.deepEqual(detectBuild('bash ps.sh setup --overwrite'), { script: 'ps.sh', action: 'setup' });
  assert.deepEqual(detectBuild('cd /Users/nathanp/repos/Photoshop/main && ./ps.sh clean'), { script: 'ps.sh', action: 'clean' });
  assert.equal(detectBuild('ps.sh --help'), null);
  assert.equal(detectBuild('ps.sh'), null);
});

test('read-only and unrelated commands are left alone', () => {
  assert.equal(detectBuild('python .agents/skills/ps-build/scripts/ps_build.py discover'), null);
  assert.equal(detectBuild('python .agents/skills/ps-build/scripts/ps_build.py'), null);
  assert.equal(detectBuild('grep -n "ps_build.py build" build.log'), null);
  assert.equal(detectBuild('echo python ps_build.py build'), null);
  assert.equal(detectBuild('cat .agents/skills/ps-build/scripts/ps_build.py'), null);
  assert.equal(detectBuild('ls .agents/skills/ps-build && git status'), null);
});

test('a wrapped command is not wrapped twice', () => {
  const match = detectBuild('python .agents/skills/ps-build/scripts/ps_build.py build --product x');
  const wrapped = wrapBuildCommand('python .agents/skills/ps-build/scripts/ps_build.py build --product x', '/Users/n/.local/bin/ps-build-lock', match);
  assert.equal(detectBuild(wrapped), null);
});

test('shell quoting preserves spaces, quotes and newlines', () => {
  const raw = `python ps_build.py build --extra-args "--flag 'x'"\n echo ok`;
  const quoted = shellQuote(raw);
  const out = spawnSync('/bin/bash', ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' });
  assert.equal(out.stdout, raw);
});

// ---- extension wiring --------------------------------------------------------

test('the extension rewrites only build bash tool calls, and only when the helper exists', (t) => {
  const dir = tempLockDir(t);
  const fakeHelper = path.join(dir, 'ps-build-lock');
  fs.writeFileSync(fakeHelper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeHelper, 0o755);

  const handlers = new Map();
  register({ on: (name, fn) => handlers.set(name, fn) }, { helperPath: fakeHelper });
  const handler = handlers.get('tool_call');

  const build = { command: 'cd /w && python .agents/skills/ps-build/scripts/ps_build.py build --product photoshop' };
  handler({ toolName: 'bash', input: build });
  assert.equal(build.command, `${shellQuote(fakeHelper)} --label 'ps_build.py build' --shell ${shellQuote('cd /w && python .agents/skills/ps-build/scripts/ps_build.py build --product photoshop')}`);

  const probe = { command: 'python .agents/skills/ps-build/scripts/ps_build.py discover' };
  handler({ toolName: 'bash', input: probe });
  assert.equal(probe.command, 'python .agents/skills/ps-build/scripts/ps_build.py discover');

  const otherTool = { command: 'python .agents/skills/ps-build/scripts/ps_build.py build' };
  handler({ toolName: 'read', input: otherTool });
  assert.equal(otherTool.command, 'python .agents/skills/ps-build/scripts/ps_build.py build');

  const missingHandlers = new Map();
  register({ on: (name, fn) => missingHandlers.set(name, fn) }, { helperPath: path.join(dir, 'absent') });
  const untouched = { command: 'python .agents/skills/ps-build/scripts/ps_build.py build' };
  missingHandlers.get('tool_call')({ toolName: 'bash', input: untouched });
  assert.equal(untouched.command, 'python .agents/skills/ps-build/scripts/ps_build.py build');
});

// ---- helper behaviour --------------------------------------------------------

test('helper status reports idle then the holder', { skip: !HAS_PYTHON }, async (t) => {
  const dir = tempLockDir(t);
  const lock = path.join(dir, 'build.lock');
  const env = { PS_BUILD_LOCK_FILE: lock };

  const idle = runHelper(['--status'], env);
  assert.equal(idle.status, 0);
  assert.match(idle.stdout, /^IDLE: /);

  const first = spawnHelper(['--label', 'ps_build.py build', '--shell', 'sleep 0.8'], env, dir);
  await delay(300);
  const held = runHelper(['--status'], env);
  assert.equal(held.status, 0);
  assert.match(held.stdout, /^HELD: .*ps_build\.py build.*pid \d+/);
  assert.match(held.stdout, /running \d+s/);

  const metadata = JSON.parse(fs.readFileSync(lock, 'utf8'));
  assert.equal(metadata.label, 'ps_build.py build');
  assert.equal(fs.realpathSync(metadata.cwd), fs.realpathSync(dir));
  assert.equal(typeof metadata.pid, 'number');
  await first;
});

test('a second build waits for the first and runs after it', { skip: !HAS_PYTHON }, async (t) => {
  const dir = tempLockDir(t);
  const lock = path.join(dir, 'build.lock');
  const order = path.join(dir, 'order.log');
  const env = { PS_BUILD_LOCK_FILE: lock };
  const log = (word) => `echo ${word} >> ${shellQuote(order)}`;

  const first = spawnHelper(['--label', 'first', '--shell', `${log('start1')}; sleep 0.7; ${log('end1')}`], env, dir);
  await delay(250);
  const second = spawnHelper(['--label', 'second', '--shell', `${log('start2')}; ${log('end2')}`], env, dir);
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  assert.equal(fs.readFileSync(order, 'utf8'), 'start1\nend1\nstart2\nend2\n');
  assert.match(b.stdout, /WAITING for the Photoshop build lock: .*first/);
  assert.match(b.stdout, /ACQUIRED the build lock after \d+(m\d+s|s) wait/);
});

test('--no-wait fails immediately with EX_TEMPFAIL while the lock is held', { skip: !HAS_PYTHON }, async (t) => {
  const dir = tempLockDir(t);
  const lock = path.join(dir, 'build.lock');
  const env = { PS_BUILD_LOCK_FILE: lock };

  const first = spawnHelper(['--label', 'holder', '--shell', 'sleep 0.8'], env, dir);
  await delay(250);
  const second = runHelper(['--no-wait', '--shell', 'echo should-not-run'], env, dir);
  assert.equal(second.status, 75);
  assert.match(second.stdout, /LOCKED: .*holder/);
  await first;
});

test('a process that already holds the lock bypasses re-acquisition', { skip: !HAS_PYTHON }, async (t) => {
  const dir = tempLockDir(t);
  const lock = path.join(dir, 'build.lock');
  const env = { PS_BUILD_LOCK_FILE: lock };

  const first = spawnHelper(['--label', 'holder', '--shell', 'sleep 0.8'], env, dir);
  await delay(250);
  const started = Date.now();
  const nested = runHelper(['--shell', 'echo nested'], { ...env, PS_BUILD_LOCK_HELD: '1' }, dir);
  assert.equal(nested.status, 0);
  assert.equal(nested.stdout.trim(), 'nested');
  assert.ok(Date.now() - started < 500, 'nested call must not wait on the lock');
  await first;
});

test('waiting times out with EX_TEMPFAIL when --wait-minutes elapses', { skip: !HAS_PYTHON }, async (t) => {
  const dir = tempLockDir(t);
  const lock = path.join(dir, 'build.lock');
  const env = { PS_BUILD_LOCK_FILE: lock };

  const first = spawnHelper(['--label', 'holder', '--shell', 'sleep 1.5'], env, dir);
  await delay(250);
  const second = runHelper(['--wait-minutes', '0.01', '--shell', 'echo should-not-run'], env, dir);
  assert.equal(second.status, 75);
  assert.match(second.stdout, /TIMEOUT after waiting/);
  await first;
});

test('the wrapped shell command exit code is the helper exit code', { skip: !HAS_PYTHON }, (t) => {
  const dir = tempLockDir(t);
  const env = { PS_BUILD_LOCK_FILE: path.join(dir, 'build.lock') };
  const failed = runHelper(['--shell', 'echo boom; exit 7'], env, dir);
  assert.equal(failed.status, 7);
  assert.match(failed.stdout, /boom/);
});
