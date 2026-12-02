import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Exercise the real extension logic. Both modules import only types, so bare
// Node (type stripping) loads them without pi or the TUI.
const modesModule = await import(
  fileURLToPath(new URL('../plugins/pi-modes/src/modes.ts', import.meta.url))
);
const controllerModule = await import(
  fileURLToPath(new URL('../plugins/pi-modes/src/controller.ts', import.meta.url))
);

const {
  parseFrontmatter,
  parseCsv,
  parseModeFlag,
  parseToolField,
  parseModeFile,
  collectModes,
  resolveTools,
  isReadOnlyMode,
  describeMode,
  renderModeSection,
  PLAN_MODE,
} = modesModule;
const { ModeController, readPersistedState, MODE_ENTRY } = controllerModule;

// ── frontmatter ────────────────────────────────────────────────────────────

test('parseFrontmatter: quoted values, comments, nested lines, body', () => {
  const content = [
    '---',
    'name: Designer',
    'description: "Read-only design specialist: architecture, risks."',
    "tools: read, bash",
    'color: \'#fff\'',
    '# a comment',
    'nested:',
    '  ignored: true',
    '---',
    '',
    '# DESIGNER ROLE',
    'Do design.',
  ].join('\n');
  const { data, body } = parseFrontmatter(content);
  assert.equal(data.name, 'Designer');
  assert.equal(data.description, 'Read-only design specialist: architecture, risks.');
  assert.equal(data.color, '#fff');
  assert.equal(data.nested, '');
  assert.equal(data['ignored'], undefined);
  assert.equal(body, '# DESIGNER ROLE\nDo design.');
});

test('parseFrontmatter: BOM and missing fence', () => {
  const bom = parseFrontmatter('\uFEFF---\nname: X\n---\nbody');
  assert.equal(bom.data.name, 'X');
  assert.equal(bom.body, 'body');

  const plain = parseFrontmatter('no frontmatter here');
  assert.deepEqual(plain.data, {});
  assert.equal(plain.body, 'no frontmatter here');
});

test('parseFrontmatter: a horizontal rule in the body is not frontmatter', () => {
  const { data, body } = parseFrontmatter('Intro\n\n---\n\nStill body');
  assert.deepEqual(data, {});
  assert.equal(body, 'Intro\n\n---\n\nStill body');
});

test('parseCsv: brackets, quoting, blanks', () => {
  assert.deepEqual(parseCsv('a, b ,c'), ['a', 'b', 'c']);
  assert.deepEqual(parseCsv('[a, "b c"]'), ['a', 'b c']);
  assert.deepEqual(parseCsv('  '), []);
  assert.equal(parseCsv(undefined), undefined);
});

// ── the `mode:` opt-in ─────────────────────────────────────────────────────

test('parseModeFlag: absent is not a mode, and false stays off', () => {
  assert.equal(parseModeFlag(undefined).selectable, false);
  assert.equal(parseModeFlag('').selectable, false);
  assert.equal(parseModeFlag('false').selectable, false);
  assert.equal(parseModeFlag('OFF').selectable, false);
});

test('parseModeFlag: true and alias forms', () => {
  assert.deepEqual(parseModeFlag('true'), { selectable: true });
  assert.deepEqual(parseModeFlag('yes'), { selectable: true });
  assert.deepEqual(parseModeFlag('design'), { selectable: true, alias: 'design' });
});

// ── tools ──────────────────────────────────────────────────────────────────

test('parseToolField: omitted means "do not restrict"', () => {
  const tools = parseToolField(undefined);
  assert.equal(tools.restrict, false);
  assert.deepEqual(tools.names, []);
});

test('parseToolField: present means "replace this set"', () => {
  const tools = parseToolField('read, bash, grep');
  assert.equal(tools.restrict, true);
  assert.deepEqual(tools.names, ['read', 'bash', 'grep']);
});

test('parseToolField: wildcard, ext selectors, mcp, Claude Code aliases', () => {
  const wildcard = parseToolField('*');
  assert.equal(wildcard.wildcard, true);
  assert.deepEqual(wildcard.names, []);

  const mixed = parseToolField('Read, Glob, ext:builtin:codemode, ext:fast-search, mcp__gh, mcp__gh__pr');
  assert.deepEqual(mixed.names, ['read', 'find']);
  assert.deepEqual(mixed.extSelectors, ['ext:builtin:codemode', 'ext:fast-search']);
  assert.deepEqual(mixed.mcpPatterns, ['mcp__gh__*', 'mcp__gh__pr']);
});

test('resolveTools: extension selectors survive only when the tool exists', () => {
  const available = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'todo'];
  const resolved = resolveTools(parseToolField('read, bash, ext:builtin:codemode, ext:fast-search'), available);
  // fast-search replaces find/grep rather than adding a tool, so it drops out.
  assert.deepEqual(resolved, ['read', 'bash', 'codemode']);
  assert.equal(resolveTools(parseToolField('read, nope, mcp__gh__pr'), available).join(','), 'read');
  assert.equal(resolveTools(parseToolField('*'), available).length, available.length);
  assert.equal(resolveTools(parseToolField(undefined), available), undefined);
});

test('isReadOnlyMode: only a restricted set that omits both writers', () => {
  assert.equal(isReadOnlyMode(['read', 'bash']), true);
  assert.equal(isReadOnlyMode(['read', 'edit']), false);
  assert.equal(isReadOnlyMode(undefined), false);
});

// ── discovery ──────────────────────────────────────────────────────────────

const agentFile = (name, extra = '', body = 'Role body.') =>
  ['---', `name: ${name}`, 'description: A role.', ...(extra ? [extra] : []), '---', '', body].join('\n');

test('parseModeFile: a file without `mode:` is not a mode', () => {
  const parsed = parseModeFile('/a/agents/Plain.md', 'global', agentFile('Plain', 'tools: read'));
  assert.ok('skipped' in parsed);
  assert.match(parsed.skipped, /mode:/);
});

test('parseModeFile: name, alias, thinking, prompt and source', () => {
  const parsed = parseModeFile(
    '/a/agents/Designer.md',
    'global',
    agentFile('Designer', 'mode: design\nthinking: high\ntools: read, bash'),
  );
  assert.ok('mode' in parsed);
  const mode = parsed.mode;
  assert.equal(mode.name, 'Designer');
  assert.equal(mode.displayName, 'Designer');
  assert.deepEqual(mode.aliases.sort(), ['design', 'designer']);
  assert.equal(mode.thinking, 'high');
  assert.equal(mode.prompt, 'Role body.');
  assert.equal(mode.source, 'global');
});

test('parseModeFile: invalid thinking is ignored, not passed through', () => {
  const parsed = parseModeFile('/a/agents/X.md', 'global', agentFile('X', 'mode: true\nthinking: extreme'));
  assert.equal(parsed.mode.thinking, undefined);
});

test('collectModes: later source wins on the same name, list is sorted', () => {
  const result = collectModes([
    { path: '/g/agents/Designer.md', source: 'global', content: agentFile('Designer', 'mode: true', 'global body') },
    { path: '/p/agents/Designer.md', source: 'project', content: agentFile('Designer', 'mode: true', 'project body') },
    { path: '/g/agents/Other.md', source: 'global', content: agentFile('Other', 'mode: true') },
    { path: '/g/agents/Plain.md', source: 'global', content: agentFile('Plain') },
  ]);
  assert.deepEqual(result.modes.map((mode) => mode.name), ['Designer', 'Other']);
  assert.equal(result.modes.find((mode) => mode.name === 'Designer').prompt, 'project body');
  assert.equal(result.modes[0].source, 'project');
  assert.equal(result.skipped.length, 1);
});

// ── controller ─────────────────────────────────────────────────────────────

const DESIGNER = agentFile('Designer', 'mode: true\nthinking: high\ntools: read, bash, grep, find, ls, ext:builtin:codemode');

function fakeHost({ available, active, thinking = 'medium' }) {
  const state = {
    available,
    active: [...active],
    thinking,
    entries: [],
    notices: [],
  };
  const host = {
    state,
    getAllTools: () => [...state.available],
    getActiveTools: () => [...state.active],
    setActiveTools: (names) => {
      state.active = [...names];
    },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level) => {
      state.thinking = level;
    },
    appendEntry: (customType, data) => state.entries.push({ type: 'custom', customType, data }),
    notify: (text, type) => state.notices.push({ type, text }),
  };
  return host;
}

const ALL_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'todo'];

function newController() {
  const host = fakeHost({ available: ALL_TOOLS, active: ALL_TOOLS });
  const controller = new ModeController(host);
  controller.load([{ path: '/g/agents/Designer.md', source: 'global', content: DESIGNER }]);
  return { controller, host };
}

test('controller.load: built-in plan is always offered', () => {
  const { controller } = newController();
  assert.deepEqual(controller.modes.map((mode) => mode.name), ['Designer', 'plan']);
  assert.ok(controller.find('PLAN'));
  assert.ok(controller.find('designer'));
});

test('controller.load: a file named plan overrides the built-in', () => {
  const { controller } = newController();
  controller.load([{ path: '/p/agents/plan.md', source: 'project', content: agentFile('plan', 'mode: true', 'mine') }]);
  assert.equal(controller.find('plan').prompt, 'mine');
  assert.equal(controller.modes.length, 1);
});

test('apply: restricts tools, pins thinking, records the baseline', () => {
  const { controller, host } = newController();
  const result = controller.apply('designer');
  assert.equal(result.ok, true);
  assert.deepEqual(host.state.active, ['read', 'bash', 'grep', 'find', 'ls', 'codemode']);
  assert.equal(host.state.thinking, 'high');
  assert.equal(controller.isReadOnly(), true);
  assert.deepEqual(controller.base, { tools: ALL_TOOLS, thinking: 'medium' });
  assert.equal(host.state.entries.length, 1);
  assert.equal(host.state.entries[0].customType, MODE_ENTRY);
  assert.deepEqual(host.state.entries[0].data.mode, 'Designer');
});

test('apply: switching modes never inherits the previous restriction', () => {
  const { controller, host } = newController();
  controller.apply('Designer');
  controller.apply('plan');
  // plan's own set is the same shape, but the baseline is still the original.
  assert.deepEqual(controller.base.tools, ALL_TOOLS);
  assert.equal(host.state.thinking, 'high');
  controller.clear();
  assert.deepEqual(host.state.active, ALL_TOOLS);
  assert.equal(host.state.thinking, 'medium');
});

test('clear: restores the baseline and records the exit', () => {
  const { controller, host } = newController();
  controller.apply('Designer');
  assert.equal(controller.clear(), true);
  assert.equal(controller.active, undefined);
  assert.equal(controller.base, undefined);
  assert.deepEqual(host.state.active, ALL_TOOLS);
  assert.deepEqual(host.state.entries.at(-1).data, { mode: null, base: null });
  // Clearing twice reports that there was nothing to clear.
  assert.equal(controller.clear(), false);
});

test('apply: unknown mode is refused without touching the session', () => {
  const { controller, host } = newController();
  const result = controller.apply('nope');
  assert.equal(result.ok, false);
  assert.match(result.reason, /Unknown mode/);
  assert.deepEqual(host.state.active, ALL_TOOLS);
  assert.equal(host.state.entries.length, 0);
});

test('apply: a mode whose tools all vanished is refused, not applied', () => {
  const { controller, host } = newController();
  controller.load([
    { path: '/g/agents/Ghost.md', source: 'global', content: agentFile('Ghost', 'mode: true\ntools: telepathy') },
  ]);
  const result = controller.apply('Ghost');
  assert.equal(result.ok, false);
  assert.match(result.reason, /no tool this session has/);
  assert.deepEqual(host.state.active, ALL_TOOLS);
});

test('cycle: off → first mode → last mode → off', () => {
  const { controller, host } = newController();
  controller.cycle(1);
  assert.equal(controller.active.name, 'Designer');
  controller.cycle(1);
  assert.equal(controller.active.name, 'plan');
  controller.cycle(1);
  assert.equal(controller.active, undefined);
  assert.deepEqual(host.state.active, ALL_TOOLS);

  controller.cycle(-1);
  assert.equal(controller.active.name, 'plan');
});

test('section: undefined with no mode, and renders the active one', () => {
  const { controller } = newController();
  assert.equal(controller.section(), undefined);
  controller.apply('Designer');
  const section = controller.section();
  assert.match(section, /ACTIVE MODE: Designer/);
  assert.match(section, /tools are limited to: read, bash, grep, find, ls, codemode/);
  assert.match(section, /Role body\./);
});

test('restore: re-applies the mode with the persisted baseline', () => {
  const { controller, host } = newController();
  controller.restore({ mode: 'Designer', base: { tools: ALL_TOOLS, thinking: 'medium' } });
  assert.equal(controller.active.name, 'Designer');
  assert.deepEqual(host.state.active, ['read', 'bash', 'grep', 'find', 'ls', 'codemode']);
  controller.clear();
  assert.deepEqual(host.state.active, ALL_TOOLS);
  assert.equal(host.state.thinking, 'medium');
});

test('restore: a mode that no longer exists is cleared and reported', () => {
  const { controller, host } = newController();
  controller.restore({ mode: 'Vanished', base: { tools: ['read'], thinking: 'low' } });
  assert.equal(controller.active, undefined);
  assert.deepEqual(host.state.active, ['read']);
  assert.equal(host.state.thinking, 'low');
  assert.equal(host.state.notices.at(-1).type, 'warning');
});

test('restore: a branch with no mode undoes a mode a previous branch applied', () => {
  const { controller, host } = newController();
  controller.apply('Designer');
  controller.restore(undefined); // /tree jumped to a branch taken before the mode
  assert.equal(controller.active, undefined);
  assert.deepEqual(host.state.active, ALL_TOOLS);
  assert.equal(controller.section(), undefined);
});

test('restore: no recorded state leaves the session alone', () => {
  const { controller, host } = newController();
  controller.restore(undefined);
  assert.equal(controller.active, undefined);
  assert.deepEqual(host.state.active, ALL_TOOLS);
});

test('readPersistedState: last well-formed entry on the branch wins', () => {
  const entries = [
    { type: 'message', message: {} },
    { type: 'custom', customType: 'other', data: { mode: 'nope' } },
    { type: 'custom', customType: MODE_ENTRY, data: { mode: 'Designer', base: { tools: ['read'], thinking: 'low' } } },
    { type: 'custom', customType: MODE_ENTRY, data: { mode: 'plan', base: null } },
    { type: 'custom', customType: MODE_ENTRY, data: { mode: 42 } },
  ];
  const state = readPersistedState(entries);
  assert.deepEqual(state, { mode: null, base: null, hadMode: true });
  assert.equal(readPersistedState([{ type: 'message' }]), undefined);
});

test('state: round-trips through readPersistedState', () => {
  const { controller, host } = newController();
  controller.apply('Designer');
  const state = readPersistedState(host.state.entries);
  assert.equal(state.mode, 'Designer');
  assert.equal(state.hadMode, true);
  assert.deepEqual(state.base.tools, ALL_TOOLS);
});

test('section: after a mode, an explicit off-note replaces silence', () => {
  const { controller } = newController();
  controller.apply('Designer');
  controller.clear();
  const section = controller.section();
  assert.match(section, /ACTIVE MODE: none/);
  assert.match(section, /no longer apply/);
});

test('section: a session that never used a mode gets no section at all', () => {
  const { controller } = newController();
  controller.restore({ mode: null, base: null });
  assert.equal(controller.section(), undefined);
  // But a branch that once had a mode keeps the off-note when resumed.
  controller.restore({ mode: null, base: null, hadMode: true });
  assert.match(controller.section(), /ACTIVE MODE: none/);
});

// ── rendering ──────────────────────────────────────────────────────────────

test('describeMode: thinking, tools and source', () => {
  const { controller } = newController();
  const mode = controller.find('plan');
  const text = describeMode(mode, resolveTools(mode.tools, ['read', 'bash']));
  assert.match(text, /thinking:high/);
  assert.match(text, /tools:read,bash/);
  assert.match(text, /builtin/);
});

test('renderModeSection: an empty tool set says so instead of listing nothing', () => {
  const text = renderModeSection(PLAN_MODE, []);
  assert.match(text, /no tools/i);
});

test('renderModeSection: an unrestricted mode omits the tool line', () => {
  const unrestricted = { ...PLAN_MODE, tools: parseToolField(undefined) };
  const text = renderModeSection(unrestricted, undefined);
  assert.doesNotMatch(text, /active tools are limited/i);
  assert.match(text, /Do not change mode yourself/);
});

// ── the command name ───────────────────────────────────────────────────────

// index.ts imports the TUI and pi at module scope, so it cannot be loaded
// bare like the two modules above. What needs pinning is the name itself: it
// was `/mode`, one letter from `/model`, and the whole reason for the rename is
// that the two were picked interchangeably. A source assertion is the only
// check that fails if someone adds the collision back.
test('the switch command is /agent, and /mode is gone', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(
    fileURLToPath(new URL('../plugins/pi-modes/src/index.ts', import.meta.url)),
    'utf-8',
  );
  assert.match(source, /pi\.registerCommand\("agent",/);
  assert.doesNotMatch(source, /pi\.registerCommand\("mode",/);
  // The flag stays `--agent-mode`: pi owns `--mode` for the output interface.
  assert.match(source, /pi\.registerFlag\("agent-mode",/);
});
