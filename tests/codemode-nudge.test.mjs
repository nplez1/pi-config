import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Hermetic: never read the machine's real config. Tests that need one write it into a temp
// dir and point the extension at it; the extension re-reads it on every result.
const configDir = await mkdtemp(join(tmpdir(), 'codemode-nudge-config-'));
process.env.PI_CODEMODE_NUDGE_CONFIG = join(configDir, 'config.json');

const ext = await import(fileURLToPath(new URL('../dot-pi/agent/extensions/codemode-nudge.ts', import.meta.url)));
const {
  default: register,
  NUDGE_TAG,
  DEFAULT_MAX_NOTES_PER_SESSION,
  classifyScript,
  ordinal,
  renderNudge,
  resolveConfig,
  loadConfig,
} = ext;

async function setConfig(value) {
  if (value === null) {
    await writeFile(process.env.PI_CODEMODE_NUDGE_CONFIG, 'not json', 'utf8');
    return;
  }
  await writeFile(process.env.PI_CODEMODE_NUDGE_CONFIG, JSON.stringify(value), 'utf8');
}

// ── what counts as a wrapper ───────────────────────────────────────────────

test('classifyScript: one bash call and nothing else is a wrapper', () => {
  const shape = classifyScript('const r = await tools.bash({ command: "git status" });\ntext(r.output);');
  assert.deepEqual(shape.calls, ['bash']);
  assert.equal(shape.wrapper, true);
});

test('classifyScript: a lone read or write is still a wrapper', () => {
  assert.equal(classifyScript('const f = await tools.read({ path: "/tmp/a" });\ntext(f);').wrapper, true);
  assert.equal(classifyScript('await tools.write({ path: "/tmp/a", content: "x" });').wrapper, true);
});

test('classifyScript: two calls are a batch, not a wrapper', () => {
  const code = 'const a = await tools.read({ path: "/a" });\nconst b = await tools.read({ path: "/b" });\ntext(a + b);';
  assert.equal(classifyScript(code).wrapper, false);
});

test('classifyScript: Promise.allSettled over one call site is a batch', () => {
  const code = [
    'const cmds = ["ls", "git status", "pwd"];',
    'const rs = await Promise.allSettled(cmds.map((c) => tools.bash({ command: c })));',
    'for (const r of rs) text(r.value.output);',
  ].join('\n');
  assert.equal(classifyScript(code).wrapper, false);
});

test('classifyScript: mapping one call site over many commands is a batch', () => {
  const code = 'const cmds = ["a", "b"];\nconst r = await Promise.allSettled(cmds.map((c) => tools.bash({ command: c })));\ntext(r);';
  assert.equal(classifyScript(code).wrapper, false);
});

test('classifyScript: a shell compound command is still one call — and still a wrapper', () => {
  const code = 'const r = await tools.bash({ command: `say() { echo "$*"; }\\nsay hi; ssh host \'bash -s\' <<\'EOF\'\\nls\\nEOF` });\ntext(r.output);';
  assert.deepEqual(classifyScript(code).calls, ['bash']);
  assert.equal(classifyScript(code).wrapper, true);
});

test('classifyScript: real work on the result is not a wrapper', () => {
  const shapes = [
    'const r = await tools.bash({ command: "x" });\nconst j = JSON.parse(r.output);\ntext(j.id);',
    'const r = await tools.bash({ command: "x" });\ntext(r.output.split("\\n").filter((l) => l.includes("a")).join("\\n"));',
    'const r = await tools.grep({ pattern: "x" });\nstore("hits", r);',
  ];
  for (const code of shapes) {
    assert.equal(classifyScript(code).wrapper, false, code);
  }
});

test('classifyScript: zero calls (pure computation) is not a wrapper', () => {
  assert.equal(classifyScript('const x = [1,2,3].reduce((a, b) => a + b, 0);\ntext(x);').wrapper, false);
});

// ── the note ───────────────────────────────────────────────────────────────

test('ordinal: 1st, 2nd, 3rd, then th — including the teens', () => {
  const cases = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 11: '11th', 12: '12th', 13: '13th', 21: '21st', 22: '22nd', 101: '101st' };
  for (const [n, want] of Object.entries(cases)) assert.equal(ordinal(Number(n)), want);
});

test('renderNudge: names the tool that was wrapped and the tag', () => {
  const note = renderNudge('bash', 1);
  assert.match(note, new RegExp(`\\[${NUDGE_TAG}\\]`));
  assert.match(note, /`tools\.bash`/);
  assert.match(note, /a plain `bash` call/);
  assert.doesNotMatch(note, /this session/);
});

test('renderNudge: repetition is counted, and the rule is restated from the third', () => {
  assert.match(renderNudge('read', 2), /\(2nd this session\)/);
  assert.doesNotMatch(renderNudge('read', 2), /earn itself/);
  const third = renderNudge('read', 3);
  assert.match(third, /3rd this session/);
  assert.match(third, /earn itself/);
});

test('renderNudge: stays short enough to be worth its tokens', () => {
  assert.ok(renderNudge('bash', 1).length < 400, String(renderNudge('bash', 1).length));
  assert.ok(renderNudge('bash', 9).length < 520);
});

// ── config ─────────────────────────────────────────────────────────────────

test('resolveConfig: enabled with a budget by default', () => {
  assert.deepEqual(resolveConfig(null), { enabled: true, maxNotesPerSession: DEFAULT_MAX_NOTES_PER_SESSION });
  assert.equal(resolveConfig({ enabled: false }).enabled, false);
  assert.equal(resolveConfig({ enabled: 'nope' }).enabled, true);
});

test('resolveConfig: a nonsense budget falls back to the default', () => {
  for (const bad of [-1, 'ten', null, Number.NaN]) {
    assert.equal(resolveConfig({ maxNotesPerSession: bad }).maxNotesPerSession, DEFAULT_MAX_NOTES_PER_SESSION);
  }
  assert.equal(resolveConfig({ maxNotesPerSession: 0 }).maxNotesPerSession, 0);
  assert.equal(resolveConfig({ maxNotesPerSession: 3.9 }).maxNotesPerSession, 3);
});

test('loadConfig: a missing or corrupt file falls back to the defaults', async () => {
  await setConfig(null);
  assert.equal(loadConfig().enabled, true);
  await setConfig({ enabled: false });
  assert.equal(loadConfig().enabled, false);
});

// ── handler wiring ─────────────────────────────────────────────────────────

function fakePi() {
  const handlers = {};
  const pi = {
    on: (name, fn) => {
      (handlers[name] ??= []).push(fn);
    },
    registerCommand: () => {},
  };
  register(pi);
  const result = (overrides = {}) => ({
    type: 'tool_result',
    toolName: 'codemode',
    toolCallId: 'call_1',
    input: { code: 'const r = await tools.bash({ command: "ls" });\ntext(r.output);' },
    content: [{ type: 'text', text: 'file-a\nfile-b' }],
    details: {},
    isError: false,
    ...overrides,
  });
  const call = (overrides) => handlers.tool_result[0](result(overrides), {});
  const session = (reason) => handlers.session_start[0]({ type: 'session_start', reason }, {});
  return { handlers, call, session };
}

test('handler: a wrapped call carries the note with its own output', async () => {
  await setConfig({ enabled: true });
  const pi = fakePi();
  const patch = await pi.call();
  assert.ok(patch);
  assert.equal(patch.content.length, 1);
  assert.match(patch.content[0].text, /^file-a\nfile-b\n\n\[codemode-nudge\]/);
});

test('handler: the note lands in a new block when the result ends in something else', async () => {
  await setConfig({ enabled: true });
  const pi = fakePi();
  const patch = await pi.call({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] });
  assert.equal(patch.content.length, 2);
  assert.equal(patch.content[1].type, 'text');
  assert.match(patch.content[1].text, /codemode-nudge/);
});

test('handler: a real batch is left alone', async () => {
  await setConfig({ enabled: true });
  const pi = fakePi();
  const patch = await pi.call({
    input: { code: 'const a = await tools.read({ path: "/a" });\nconst b = await tools.read({ path: "/b" });\ntext(a + b);' },
  });
  assert.equal(patch, undefined);
});

test('handler: other tools, nested calls and an empty script are left alone', async () => {
  await setConfig({ enabled: true });
  const pi = fakePi();
  assert.equal(await pi.call({ toolName: 'bash' }), undefined);
  assert.equal(await pi.call({ parentToolCallId: 'call_0' }), undefined);
  assert.equal(await pi.call({ input: {} }), undefined);
  assert.equal(await pi.call({ input: { code: '' } }), undefined);
});

test('handler: the counter climbs, and the note says so', async () => {
  await setConfig({ enabled: true });
  const pi = fakePi();
  await pi.call();
  const second = await pi.call();
  assert.match(second.content[0].text, /\(2nd this session\)/);
  const third = await pi.call();
  assert.match(third.content[0].text, /3rd this session/);
});

test('handler: the budget bounds the notes, and zero disables them', async () => {
  await setConfig({ enabled: true, maxNotesPerSession: 2 });
  const pi = fakePi();
  assert.ok(await pi.call());
  assert.ok(await pi.call());
  assert.equal(await pi.call(), undefined);

  await setConfig({ enabled: true, maxNotesPerSession: 0 });
  const none = fakePi();
  assert.equal(await none.call(), undefined);
});

test('handler: disabled means silent', async () => {
  await setConfig({ enabled: false });
  const pi = fakePi();
  assert.equal(await pi.call(), undefined);
});

test('handler: a reload keeps the count, a new session clears it', async () => {
  await setConfig({ enabled: true, maxNotesPerSession: 5 });
  const pi = fakePi();
  await pi.call();
  await pi.call();
  pi.session('reload');
  const third = await pi.call();
  assert.match(third.content[0].text, /3rd this session/);
  pi.session('new');
  const after = await pi.call();
  assert.doesNotMatch(after.content[0].text, /this session/);
});
