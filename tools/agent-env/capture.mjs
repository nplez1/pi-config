#!/usr/bin/env node
// pi-agent-env — capture this machine's login-shell environment once, so an
// agent's `bash -c` can source it instead of re-running a zsh profile before
// every command.
//
// The point is to avoid a second list of variables. ~/.zprofile, ~/.zshenv and
// ~/.zshrc stay the only place they are edited; this writes a cache from real
// shells, and ~/.config/pi-config/agent-env.sh (sourced by pi's
// `shellCommandPrefix`) refreshes it whenever a profile file is newer.
//
// Why not source the profile directly on every command: a login zsh costs ~60 ms
// (~650 ms interactive, with antigen and powerlevel10k) against ~1.3 ms to
// source a flat cache — and `.zprofile` is zsh syntax on the bash path besides,
// which pi's own docs warn against.
//
// Why not hand-keep the variables in a bash file: they drift. That is the whole
// bug this replaces.
//
// WHAT THE CACHE CONTAINS IS INDEPENDENT OF WHO RAN THE CAPTURE. That is the
// invariant this file exists to hold, and the one it used to break: subtracting
// the *caller's* environment meant a capture run from a terminal (which already
// has every profile variable) wrote nothing, leaving a cache that looked fresh
// and carried no variables at all. The baseline is now a probe of the same
// shell started with startup files disabled, so the difference is exactly what
// the profiles add — whoever asked.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_FILE = 'agent-env.cache.sh';
export const CACHE_MODE = 0o600;

/**
 * Bumped when the cache's shape changes, so a shim can reject an old file
 * without knowing anything about its contents. v2 is the first that names a
 * version at all; v1 was the unversioned, caller-dependent write.
 */
export const CACHE_VERSION = 2;
export const MAGIC = `# pi-agent-env v${CACHE_VERSION}`;

/**
 * Names the cache must never carry.
 *
 * PATH is the important one: the harness builds its own, with directories a
 * login shell has never heard of (Orca's bin, ~/.pi/agent/bin). Overwriting it
 * from a capture would break the harness that is reading the cache. It is not
 * simply skipped, though — see `appendedDirs`: a directory the login shell has
 * and the harness does not is *appended*, so PATH only ever grows.
 *
 * The rest either describe one process rather than the environment (PWD,
 * SHLVL, `_`) or pin a per-pane/per-launch key into every later shell (ORCA_*,
 * PI_*, XPC_*), which is worse than leaving them out.
 */
const DROP = new Set([
  'PATH',
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'HISTFILE',
  'HISTSIZE',
  'SAVEHIST',
  'TMPDIR',
  'RANDOM',
  'SECONDS',
  'LINENO',
  'PPID',
  'PIPESTATUS',
  'status',
  'argv',
  'COMMAND_MODE',
  'MallocNanoZone',
  'OSLogRateLimit',
  'SECURITYSESSIONID',
  'FUNCNEST',
  'MATCH',
  'TRY_BLOCK_ERROR',
  'zsh_eval_context',
  'ZSH_EXECUTION_STRING',
]);

const DROP_PREFIX = /^(ORCA|PI|ITERM|XPC)_/;
const DROP_CF = /^__CF/;

/**
 * Names a profile sets on purpose that a DROP_PREFIX would otherwise swallow.
 * `ORCA_CLI_COMMAND` is in `~/.zprofile` here, and an agent that has no
 * `orca-np` on PATH cannot hand work off — so the prefix rule yields to it.
 * Kept deliberately small: every entry is a promise that it is not per-pane.
 */
const KEEP = new Set(['ORCA_CLI_COMMAND']);

/**
 * Prompt, completion and pager plumbing. It is genuinely exported by an
 * interactive zsh, but exporting `P9K_SSH` or `LESS_TERMCAP_md` into a bash
 * command says nothing about the machine — and the cache is read on every
 * command, so it stays short.
 */
const NOISE = /^(P9K_|_P9K|ZSH_TMUX|_ZSH|LESS_TERMCAP_|LESSKEY|LS_COLORS$|LSCOLORS$|FPATH|INFOPATH|JENV_)/;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function shouldDrop(name) {
  if (KEEP.has(name)) return false;
  return !IDENTIFIER.test(name) || DROP.has(name) || DROP_PREFIX.test(name) || DROP_CF.test(name) || NOISE.test(name);
}

/** A value a bash `export` line can carry, whatever it contains. */
export function quote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** `env -0` output to [name, value] pairs, in the order the shell printed them. */
export function parseEnv(buffer) {
  const pairs = [];
  for (const entry of buffer.toString('utf8').split('\0')) {
    if (!entry) continue;
    const split = entry.indexOf('=');
    if (split > 0) pairs.push([entry.slice(0, split), entry.slice(split + 1)]);
  }
  return pairs;
}

/** A [name, value] list, a plain object or a Map as a Map — what the renderer subtracts against. */
export function toMap(pairs) {
  if (pairs instanceof Map) return pairs;
  if (Array.isArray(pairs)) return new Map(pairs);
  return new Map(Object.entries(pairs ?? {}));
}

/**
 * The files whose contents can change the cache, and therefore the only edits
 * that make it stale.
 *
 * `.zshenv` and `.zprofile` are read by the login probe; `.zshrc` is read by the
 * interactive one, which contributes whatever the login probe did not set
 * (nvm, bun, pyenv and friends live there on this machine).
 */
export function profileFiles(home = os.homedir()) {
  return ['.zshenv', '.zprofile', '.zshrc'].map((name) => path.join(home, name));
}

/**
 * The directories the login shell's PATH has and the baseline does not — the
 * system PATH, by default. They are appended in a form that skips a directory
 * PATH already carries, so the line is idempotent and never duplicates an entry
 * on a machine that was launched from a shell.
 */
export function appendedDirs(loginPath, baseline) {
  const have = new Set(String(toMap(baseline)?.get('PATH') ?? '').split(':').filter(Boolean));
  return String(loginPath ?? '')
    .split(':')
    .filter((dir) => dir && !dir.includes('\u001b') && !have.has(dir));
}

/**
 * The environment a probe runs in: everything the caller happened to export
 * removed.
 *
 * This is what makes the capture caller-independent in the strong sense. With a
 * probe that inherits the harness's environment, every per-pane key, temp
 * directory and launcher detail becomes a candidate for freezing into every
 * later shell — and, conversely, whatever the caller already had looks like
 * "the profile did not set it" and gets thrown away. A profile is a function of
 * HOME, PATH, USER and TERM; give it exactly those and the answer is the same
 * every time, whoever asked.
 */
export function scrubbedEnv(env = process.env, home = os.homedir()) {
  const scrubbed = {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: env.SHELL || '/bin/zsh',
    TERM: 'dumb',
  };
  for (const name of ['USER', 'LOGNAME', 'TMPDIR']) {
    if (env[name]) scrubbed[name] = env[name];
  }
  return scrubbed;
}

/**
 * Render pairs as a cache file.
 *
 * `baseline` is the reference environment: whatever it already carries is not
 * something the profile set, so it is not written. In a real capture that is a
 * probe of the same shell with startup files disabled, run in a scrubbed
 * environment — see `capture` and `scrubbedEnv`.
 * `additiveOnly` is for a later probe of a *less* privileged shell (interactive
 * after login): it may contribute names the reference lacks, never values it
 * already has, so a `.zshrc` line like `jenv init -` cannot undo `.zprofile`.
 */
export function renderExports(pairs, {
  stamp = 'now',
  source = 'zsh',
  baseline = null,
  additiveOnly = false,
  pathAppend = true,
  pathBaseline = baseline,
  header = true,
} = {}) {
  const base = baseline ? toMap(baseline) : null;
  const lines = [];
  let path = null;
  for (const [name, value] of pairs) {
    if (name === 'PATH') {
      path = value;
      continue;
    }
    if (shouldDrop(name)) continue;
    // A shell that writes to stdout during startup (iTerm integration, prompt
    // frameworks) leaks escapes into the capture; exporting that into every
    // later command would be worse than losing the variable.
    if (value.includes('\u001b')) continue;
    // A probe runs in a scrubbed environment, so a profile line that interpolates
    // something only the launcher had now reads empty. Writing that would
    // replace a working inherited value with nothing; leaving it out keeps
    // whatever the session already carries.
    if (value === '') continue;
    if (base && additiveOnly && base.has(name)) continue;
    if (base && base.get(name) === value) continue;
    lines.push(`export ${name}=${quote(value)}`);
  }
  const appended = pathAppend ? appendedDirs(path, pathBaseline ?? base) : [];
  if (appended.length) {
    // Appended, never assigned: the harness PATH keeps its own directories first
    // and nothing it built is discarded. Guarded per directory, so a PATH that
    // already has one is left alone instead of growing a duplicate entry.
    lines.push(
      `for _pi_d in ${appended.map(quote).join(' ')}; do`,
      '  case ":$PATH:" in *":$_pi_d:"*) ;; *) PATH="$PATH:$_pi_d" ;; esac',
      'done',
      'unset _pi_d',
    );
  }
  const kept = lines.length - (appended.length ? 3 : 0);
  const text = header
    ? [fileHeader({ stamp, source }), ...lines, `# pi-agent-env v${CACHE_VERSION} exports=${kept}`].join('\n') + '\n'
    : lines.join('\n');
  return { text, lines, kept, appended };
}

/** The comment block at the top of the cache: one file, one explanation. */
export function fileHeader({ stamp = 'now', source = 'zsh' } = {}) {
  return [
    `${MAGIC} — generated from a real shell; do not edit.`,
    `# Captured ${stamp} from ${source} on this machine.`,
    '# Edit ~/.zprofile, ~/.zshenv or ~/.zshrc instead; then `pi-agent-env` — or',
    '# start any command, since agent-env.sh refreshes this when a profile is newer.',
    '#',
    '# Only what the profiles add or change is below: the capture subtracts a probe',
    '# of the same shell with startup files disabled, and runs both in an',
    '# environment the harness cannot contaminate — so no per-pane, per-launch or',
    '# per-terminal detail is ever pinned here.',
    '# PATH is never replaced — directories the login shell adds are appended.',
  ].join('\n');
}

/**
 * Run `shell <args> env -0` and return its environment.
 *
 * `sentinel` prefixes a marker so startup noise (iTerm's `\e]1337;…` writes,
 * prompt warnings) is cut away instead of corrupting the first variable's name.
 * A failure is recorded, never thrown: the caller decides whether a partial
 * capture is still better than the cache it already has.
 */
export function probe(shell, args, { timeout = 20000, sentinel = false, env = scrubbedEnv(), label = args.join(' ') } = {}) {
  const command = sentinel ? `printf '%s\\0' __PI_ENV_START__; env -0` : 'env -0';
  const run = spawnSync(shell, [...args, command], {
    encoding: 'buffer',
    timeout,
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let failure = null;
  if (run.error) failure = `${label}: ${run.error.code ?? run.error.message}`;
  else if (run.status !== 0) failure = `${label}: exit ${run.status}`;
  let buffer = run.stdout ?? Buffer.alloc(0);
  if (sentinel) {
    const marker = buffer.indexOf('__PI_ENV_START__\0');
    buffer = marker >= 0 ? buffer.subarray(marker + '__PI_ENV_START__\0'.length) : Buffer.alloc(0);
  }
  return { pairs: parseEnv(buffer), failure };
}

/**
 * The reference environment: the same shell, no startup files.
 *
 * `zsh -f` reads none of `.zshenv`, `.zprofile` or `.zshrc`, so the difference
 * from `-lc` is exactly what the profiles add or change. Both probes run in
 * `scrubbedEnv`, so the difference does not depend on the caller either.
 */
export function referenceArgs(shell) {
  return path.basename(shell).includes('zsh') ? ['-f', '-c'] : ['--noprofile', '--norc', '-c'];
}

/**
 * Ask real shells what the environment is.
 *
 * Login first (`.zshenv` + `.zprofile`), then interactive (`.zshenv` +
 * `.zshrc`) contributing only names the login probe did not have. Interactive
 * runs are a fallback the other way too: a machine whose exports live only in
 * `.zshrc` still gets an environment.
 */
export function capture({
  shell = 'zsh',
  timeout = 20000,
  baseline = null,
  all = false,
  interactive = true,
  env = scrubbedEnv(),
  baselinePath = null,
} = {}) {
  const failures = [];
  let reference = baseline;
  if (!all && !reference) {
    const ref = probe(shell, referenceArgs(shell), { timeout, env, label: 'reference (no startup files)' });
    if (ref.failure) failures.push(ref.failure);
    // Without a reference the capture would pin the caller's environment into
    // every later shell — the bug this version exists to fix. Refuse instead,
    // and let the caller keep whatever cache it already has.
    else reference = ref.pairs;
  }
  if (!all && !reference) return { text: null, kept: 0, via: null, failures };

  // What PATH is measured against: the system directories, never the harness's
  // own. Those can differ between a launch from a shell and a launch from an app,
  // and measuring against them would make the append depend on which one won.
  const pathBaseline = { PATH: baselinePath ?? env.PATH ?? '' };

  const login = probe(shell, ['-l', '-c'], { timeout, env, label: 'login zsh (-lc)' });
  if (login.failure) failures.push(login.failure);
  const attempts = [];
  if (login.pairs.length) {
    attempts.push({ pairs: login.pairs, source: 'login zsh', via: '-lc', base: reference, pathBase: pathBaseline });
  }
  if (interactive) {
    const inter = probe(shell, ['-i', '-c'], { timeout, env, sentinel: true, label: 'interactive zsh (-ic)' });
    if (inter.failure) failures.push(inter.failure);
    if (inter.pairs.length) {
      attempts.push({
        pairs: inter.pairs,
        source: 'interactive zsh (only what login did not set)',
        via: '-ic',
        base: login.pairs,
        additiveOnly: true,
      });
    }
  }
  if (!attempts.length) {
    failures.push('no shell produced an environment');
    return { text: null, kept: 0, via: null, failures };
  }

  const stamp = new Date().toISOString();
  // One file, one header, one footer, one PATH append: the login pass owns PATH,
  // and the interactive pass's own PATH edits (jenv shims) are not wanted.
  const lines = [];
  let appended = [];
  let kept = 0;
  for (const attempt of attempts) {
    const part = renderExports(attempt.pairs, {
      stamp,
      source: attempt.source,
      baseline: attempt.base,
      additiveOnly: Boolean(attempt.additiveOnly),
      pathAppend: !attempt.additiveOnly,
      pathBaseline: attempt.pathBase,
      header: false,
    });
    lines.push(...part.lines);
    kept += part.kept;
    if (part.appended.length) appended = part.appended;
  }
  const text = [
    fileHeader({ stamp, source: attempts.map((a) => a.source).join(' + ') }),
    ...lines,
    `# pi-agent-env v${CACHE_VERSION} exports=${kept}`,
  ].join('\n') + '\n';
  return { text, kept, appended, via: attempts.map((a) => a.via).join('+'), failures };
}

export function writeCache(home, text, { file = cachePath(home) } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: CACHE_MODE });
  // rename, not write: a half-written cache is a shell with no environment.
  fs.renameSync(tmp, file);
  fs.chmodSync(file, CACHE_MODE);
  return file;
}

export function cachePath(home = os.homedir(), env = process.env) {
  const dir = env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, 'pi-config') : path.join(home, '.config', 'pi-config');
  return path.join(dir, CACHE_FILE);
}

/**
 * True when the cache must be rebuilt: it is missing, carries no recognised
 * version (a v1 file, a truncated write, a file someone emptied), or a profile
 * file is newer than it.
 *
 * Deliberately cheap — no shell is started. A *content* check is `--check`.
 */
export function isStale(home = os.homedir(), cache = cachePath(home, process.env)) {
  let stat;
  try {
    stat = fs.statSync(cache);
  } catch {
    return true;
  }
  let first = '';
  try {
    first = fs.readFileSync(cache, 'utf8').split('\n', 1)[0];
  } catch {
    return true;
  }
  const version = /^# pi-agent-env v(\d+)/.exec(first);
  if (!version || Number(version[1]) < CACHE_VERSION) return true;
  return profileFiles(home).some((file) => {
    try {
      return fs.statSync(file).mtimeMs > stat.mtimeMs;
    } catch {
      return false;
    }
  });
}

/** `export NAME=…` lines of a cache file, as a Map, for a content comparison. */
export function cacheExports(text) {
  const map = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const match = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) map.set(match[1], match[2]);
  }
  // The PATH block is not an export line, and losing it is exactly the kind of
  // silent drift this comparison exists to catch, so it counts as one entry.
  const path = /^for _pi_d in .*; do$/m.exec(String(text ?? ''));
  if (path) map.set('PATH', path[0]);
  return map;
}

/**
 * What differs between what is cached and what a fresh capture says. Empty means
 * the cache is exactly right; every entry is something a `--check` must report,
 * because a cache that lost variables looks identical to one that never had any.
 */
export function compareCache(cachedText, freshText) {
  const cached = cacheExports(cachedText);
  const fresh = cacheExports(freshText);
  const missing = [...fresh.keys()].filter((name) => !cached.has(name));
  const extra = [...cached.keys()].filter((name) => !fresh.has(name));
  const changed = [...fresh.keys()].filter((name) => cached.has(name) && cached.get(name) !== fresh.get(name));
  return { missing, extra, changed };
}

// --- cli --------------------------------------------------------------------

function main(argv) {
  const flags = new Set(argv.slice(2));
  const quiet = flags.has('--quiet') || flags.has('-q');
  const home = os.homedir();
  const cache = cachePath(home);

  if (flags.has('--check') || flags.has('--doctor')) {
    const fresh = capture({ all: flags.has('--all') });
    if (!fresh.text) {
      if (!quiet) {
        console.error('pi-agent-env: could not capture — the cache was left alone');
        for (const failure of fresh.failures) console.error(`  ${failure}`);
      }
      return 1;
    }
    let cachedText = '';
    try {
      cachedText = fs.readFileSync(cache, 'utf8');
    } catch {
      if (!quiet) console.log(`missing — run \`pi-agent-env\`  (expected ${cache})`);
      return 1;
    }
    const { missing, extra, changed } = compareCache(cachedText, fresh.text);
    const stale = isStale(home, cache);
    const drift = missing.length + extra.length + changed.length;
    if (!drift && !stale) {
      if (!quiet) console.log(`up to date  ${cache}`);
      return 0;
    }
    if (!quiet) {
      console.log(`drift        ${cache}`);
      if (missing.length) console.log(`  missing   ${missing.join(' ')}`);
      if (extra.length) console.log(`  extra     ${extra.join(' ')}`);
      if (changed.length) console.log(`  changed   ${changed.join(' ')}`);
      if (stale && !drift) console.log('  stale     a profile file is newer than the cache');
      console.log('  fix       run `pi-agent-env`, or wait — the next bash command does it');
    }
    return 1;
  }

  const result = capture({ all: flags.has('--all') });
  if (!result.text) {
    // A cache that already exists is still better than nothing: a broken prompt
    // framework must not take the agent's environment down with it.
    if (!quiet) {
      console.error('pi-agent-env: no environment captured — the cache was left alone');
      for (const failure of result.failures) console.error(`  ${failure}`);
    }
    return 1;
  }

  if (flags.has('--print')) {
    process.stdout.write(result.text);
    return 0;
  }

  const file = writeCache(home, result.text);
  if (!quiet) console.log(`captured ${result.kept} variables via zsh ${result.via} -> ${file}`);
  return 0;
}

// Installed as a symlink in ~/.local/bin, so compare the resolved paths: argv[1]
// is the link and import.meta.url is the target, which never match as strings.
function isEntryPoint() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = main(process.argv);
}
