// Tests for scripts/subagents-seed-sync.mjs — the one implementation of the
// subagents.json seed -> live shared-key sync, run by install.sh and install.ps1.
//
// The rule matters because `subagents.json` is seeded once and machine-owned from
// then on: without the sync a seed edit reaches nothing that already installed,
// and with a careless sync it would overwrite a per-agent model this machine
// chose. Both directions are asserted here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARED_KEYS, syncSharedKeys } from '../scripts/subagents-seed-sync.mjs';

const script = fileURLToPath(new URL('../scripts/subagents-seed-sync.mjs', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-seed-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo with spaces');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(repo, 'dot-pi/agent'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi/agent'), { recursive: true });
  const seedPath = path.join(repo, 'dot-pi/agent/subagents.json');
  const livePath = path.join(home, '.pi/agent/subagents.json');
  return {
    repo,
    home,
    seedPath,
    livePath,
    seed: (value) => fs.writeFileSync(seedPath, JSON.stringify(value, null, 2) + '\n'),
    live: (value) => fs.writeFileSync(livePath, JSON.stringify(value, null, 2) + '\n'),
    read: () => JSON.parse(fs.readFileSync(livePath, 'utf8')),
    run: (...args) => spawnSync(process.execPath,
      [script, '--repo', repo, '--home', home, ...args], { encoding: 'utf8' }),
  };
}

test('the agy backend switch is one of the shared keys', () => {
  // The seed carries `"agy": false` so no machine drives Google's Antigravity CLI
  // from a subagent; dropping it from this list would leave every already-seeded
  // machine switched on.
  assert.ok(SHARED_KEYS.includes('agy'));
});

test('a missing live file is skipped, never created', (t) => {
  const f = fixture(t);
  f.seed({ agy: false });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skip\s+.*subagents\.json \(missing\)/);
  assert.equal(fs.existsSync(f.livePath), false);
});

test('a missing seed is skipped too', (t) => {
  const f = fixture(t);
  f.live({ agy: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skip\s+.*subagents\.json \(missing\)/);
  assert.equal(f.read().agy, true);
});

test('shared keys fill in, an explicit machine value wins, models are never touched', (t) => {
  const f = fixture(t);
  f.seed({
    agy: false,
    showModel: true,
    showCost: true,
    widgetMode: 'all',
    agentOverrides: {
      // A seed may carry a model for a machine that has none; it must not travel.
      Explore: { model: 'seed/should-not-travel', thinking: 'max', enabled: true },
      Plan: { enabled: true },
    },
  });
  f.live({
    showCost: false,
    agentOverrides: { Plan: { model: 'claude/opus', thinking: 'high' } },
  });

  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /added\s+agy = false/);
  const live = f.read();
  assert.equal(live.agy, false);
  assert.equal(live.showModel, true);
  assert.equal(live.showCost, false, 'an explicit value must outrank the seed');
  assert.equal(live.widgetMode, 'all');
  // `enabled` is shared, the model and thinking level are this account's.
  assert.deepEqual(live.agentOverrides.Plan, { model: 'claude/opus', thinking: 'high', enabled: true });
  // A new agent arrives with its enable flag and nothing else.
  assert.deepEqual(live.agentOverrides.Explore, { enabled: true });
});

test('an explicit "agy": true is the escape hatch and stays put', (t) => {
  const f = fixture(t);
  f.seed({ agy: false });
  f.live({ agy: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already carries every shared key/);
  assert.equal(f.read().agy, true);
});

test('a dry run reports and writes nothing', (t) => {
  const f = fixture(t);
  f.seed({ agy: false, showModel: true });
  f.live({});
  const before = fs.readFileSync(f.livePath, 'utf8');

  for (const flag of [['--dry-run'], ['--mode', 'dry-run']]) {
    const result = f.run(...flag);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`would add\\s+agy = false`));
    assert.match(result.stdout, /would add\s+showModel = true/);
    assert.equal(fs.readFileSync(f.livePath, 'utf8'), before, 'a dry run must not write');
  }
});

test('a second run is a no-op', (t) => {
  const f = fixture(t);
  f.seed({ agy: false, agentOverrides: { Plan: { enabled: true } } });
  f.live({ agentOverrides: {} });
  assert.match(f.run().stdout, /added\s+agy = false/);
  const once = fs.readFileSync(f.livePath, 'utf8');
  assert.match(f.run().stdout, /already carries every shared key/);
  assert.equal(fs.readFileSync(f.livePath, 'utf8'), once);
});

test('a malformed override is left exactly as it is', (t) => {
  const f = fixture(t);
  f.seed({ agentOverrides: { Plan: { enabled: true }, Explore: { enabled: false } } });
  // Hand-edited files hold all sorts; a string where an object belongs must not
  // be rewritten, and must not stop the keys that can be synced.
  f.live({ agentOverrides: { Plan: 'pinned-by-hand' } });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const live = f.read();
  assert.equal(live.agentOverrides.Plan, 'pinned-by-hand');
  assert.deepEqual(live.agentOverrides.Explore, { enabled: false });
});

test('a file that no longer parses is named, not rewritten', (t) => {
  const f = fixture(t);
  f.seed({ agy: false });
  fs.writeFileSync(f.livePath, '{ not json\n');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SKIP\s+.*subagents\.json/);
  assert.equal(fs.readFileSync(f.livePath, 'utf8'), '{ not json\n');
});

test('--repo is required', () => {
  const result = spawnSync(process.execPath, [script, '--home', os.tmpdir()], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--repo is required/);
});

test('syncSharedKeys never invents a model from the seed', () => {
  const live = {};
  const seed = { agentOverrides: { Explore: { model: 'a/b', thinking: 'low', enabled: true } } };
  const { changes } = syncSharedKeys(live, seed);
  assert.deepEqual(live.agentOverrides.Explore, { enabled: true });
  assert.deepEqual(changes, ['agentOverrides.Explore.enabled = true (new agent)']);
});
