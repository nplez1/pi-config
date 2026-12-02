import { test } from 'node:test';
import assert from 'node:assert/strict';

import { tally, summarise, formatReport, toolCalls, sessionFiles } from '../scripts/codemode-audit.mjs';

// A session line is what pi writes: one record per line, tool calls in the assistant message.
function line(calls, model = 'deepseek-v4.1-flash-1017') {
  return JSON.stringify({
    type: 'message',
    message: { role: 'assistant', model, content: calls.map(([name, args]) => ({ type: 'toolCall', name, arguments: args })) },
  });
}

const wrapped = (command = 'ls') => ['codemode', { code: `const r = await tools.bash({ command: "${command}" });\ntext(r.output);` }];
const batched = [
  'codemode',
  { code: 'const cmds = ["a", "b"];\nconst rs = await Promise.allSettled(cmds.map((c) => tools.bash({ command: c })));\ntext(rs);' },
];

test('toolCalls: reads the assistant tool calls off a record, with the model', () => {
  const calls = toolCalls(line([['bash', { command: 'ls' }], ['read', { path: '/a' }]]));
  assert.deepEqual(
    calls.map((c) => c.name),
    ['bash', 'read'],
  );
  assert.equal(calls[0].model, 'deepseek-v4.1-flash-1017');
});

test('toolCalls: a non-JSON or call-free line is not an error', () => {
  assert.deepEqual(toolCalls('not json'), []);
  assert.deepEqual(toolCalls(JSON.stringify({ type: 'usage' })), []);
  assert.deepEqual(toolCalls(''), []);
});

test('tally: counts calls, and only a single-call script as a wrapper', () => {
  const text = [line([wrapped()]), line([batched, ['bash', { command: 'git status' }]])].join('\n');
  const row = tally(text, { file: 's.jsonl' });
  assert.equal(row.calls, 3);
  assert.equal(row.codemode, 2);
  assert.equal(row.wrappers, 1);
  assert.equal(row.bash, 1);
  assert.equal(row.model, 'deepseek-v4.1-flash-1017');
  assert.deepEqual(row.wrapperTools, { bash: 1 });
});

test('tally: a streak is consecutive wrappers, and anything else breaks it', () => {
  const text = [
    line([wrapped()]),
    line([wrapped()]),
    line([wrapped()]),
    line([['bash', { command: 'ls' }]]),
    line([batched]),
    line([wrapped()]),
  ].join('\n');
  const row = tally(text);
  assert.equal(row.wrappers, 4);
  assert.equal(row.maxStreak, 3);
});

test('tally: a codemode call with no code string is not judged', () => {
  const row = tally(line([['codemode', {}]]));
  assert.equal(row.calls, 1);
  assert.equal(row.codemode, 0);
});

test('summarise: totals across rows, with the share of scripts that were wrappers', () => {
  const rows = [tally(line([wrapped(), batched])), tally(line([wrapped()]))];
  const totals = summarise(rows);
  assert.equal(totals.sessions, 2);
  assert.equal(totals.codemode, 3);
  assert.equal(totals.wrappers, 2);
  assert.equal(totals.maxStreak, 1);
  assert.deepEqual(totals.wrapperTools, { bash: 2 });
  assert.equal(Math.round(totals.share * 100), 67);
});

test('summarise: no codemode at all is a zero share, not a division by zero', () => {
  assert.equal(summarise([tally(line([['bash', { command: 'ls' }]]))]).share, 0);
});

test('formatReport: leads with the two numbers the directive quotes, and lists active sessions', () => {
  const rows = [tally(line([wrapped(), batched]), { file: '/s/a.jsonl' }), tally(line([['bash', { command: 'ls' }]]), { file: '/s/b.jsonl' })];
  const report = formatReport(summarise(rows), rows);
  assert.match(report, /2 sessions, 3 tool calls/);
  assert.match(report, /codemode wrappers: 1 of 2 \(50%\) — bash 1/);
  assert.match(report, /a\.jsonl/);
  assert.doesNotMatch(report, /b\.jsonl/); // no codemode, nothing to review
});

test('sessionFiles: reads a sessions tree oldest-first and honours the since filter', async () => {
  const { mkdtemp, mkdir, writeFile, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codemode-audit-'));
  await mkdir(join(dir, '--project--'), { recursive: true });
  const old = join(dir, '--project--', 'old.jsonl');
  const fresh = join(dir, '--project--', 'fresh.jsonl');
  await writeFile(old, line([wrapped()]), 'utf8');
  await writeFile(fresh, line([wrapped()]), 'utf8');
  await utimes(old, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  await utimes(fresh, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));

  assert.equal(sessionFiles(dir).length, 2);
  assert.deepEqual(sessionFiles(dir, '2026-11-01'), [fresh]);
  assert.equal(sessionFiles(dir).at(-1), fresh);
});
