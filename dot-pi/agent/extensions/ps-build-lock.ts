// ps-build-lock.ts
//
// One Photoshop build at a time, machine-wide, for every pi session.
//
// Several pi sessions in several worktrees (Orca workers, interactive sessions,
// cold subagent runs) all drive the same build machine: they share the
// habitat/polyget cache under `$HOME/.local/share/photoshop_eco`, the codesign
// setup, and CPU/RAM. Two `ps.sh build` / `ps_build.py build` runs at once are
// at best slow and at worst racing on that shared cache.
//
// Why an extension instead of a changed skill: every worktree carries its own
// copy of `.agents/skills/ps-build/SKILL.md` (the repo tracks it), and skill
// discovery keeps the first copy it finds — a skill placed in the parent folder
// (injected with `--skill` by pi-auto-project-skills) or in `~/.agents/skills`
// does NOT override the in-repo one (verified against pi on 2026-12-17). A pi
// extension, by contrast, loads from `~/.pi/agent/extensions` into EVERY pi
// process regardless of cwd or worktree, and sees the bash tool call before it
// executes.
//
// The extension only rewrites the command; the mutex itself is
// `tools/ps-build-lock/ps-build-lock` (linked to `~/.local/bin`). The helper
// takes an exclusive flock on a machine-wide lock file and execs the command
// with the fd inherited, so the kernel holds the lock for the command's whole
// lifetime and drops it if the command is killed. Waiting sessions print who
// holds the lock and for how long.
//
// Recognised entry points, matched in command position only so `grep` or
// `echo` arguments never trip it:
//   python[3|X.Y] [flags] <...>/ps_build.py <setup|build|test|all|clean> ...
//   <...>/ps_build.py <action> ...
//   <...>/ps.sh <action> ...
//   bash|sh|zsh -c '...'  (recursively inspected)
// Everything else is untouched. A command that already starts with
// `ps-build-lock` is left alone to avoid taking the lock twice.
//
// Platforms: the helper uses POSIX flock, so Windows is a no-op here.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BUILD_ACTIONS = new Set(["setup", "build", "test", "all", "clean"]);
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time"]);
const PYTHON = /^python(\d+(\.\d+)*)?$/;
const SHELLS = new Set(["bash", "sh", "zsh"]);

export interface BuildMatch {
  script: "ps_build.py" | "ps.sh";
  action: string;
}

const baseName = (token: string): string => token.slice(token.lastIndexOf("/") + 1);

/** A shell variable assignment in prefix position (`FOO=bar`). */
const isAssignment = (token: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);

/** Split a shell command string into simple-command token lists. */
function splitSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  const endToken = (): void => {
    if (hasToken) {
      tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  const endSegment = (): void => {
    endToken();
    if (tokens.length) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        token += command[++i]!;
        hasToken = true;
        continue;
      }
      token += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      token += command[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === "#" && !hasToken) {
      while (i < command.length && command[i] !== "\n") i++;
      endSegment();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endToken();
      continue;
    }
    if (ch === "\n" || ch === ";") {
      endSegment();
      continue;
    }
    if (ch === "&" || ch === "|") {
      if (command[i + 1] === ch) i++;
      endSegment();
      continue;
    }
    if (ch === "(" || ch === ")") {
      endSegment();
      continue;
    }
    token += ch;
    hasToken = true;
  }
  endSegment();
  return segments;
}

/** Strip leading assignments and transparent wrappers (`env`, `nohup`, ...). */
function commandCore(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (isAssignment(token)) {
      i++;
      continue;
    }
    const head = baseName(token);
    if (WRAPPERS.has(head)) {
      i++;
      while (i < tokens.length && (tokens[i]!.startsWith("-") || isAssignment(tokens[i]!))) i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/** First positional token after `index`, if it names a build action. */
function actionAfter(core: string[], index: number): string | null {
  for (let i = index + 1; i < core.length; i++) {
    const token = core[i]!;
    if (token.startsWith("-")) continue;
    return BUILD_ACTIONS.has(token) ? token : null;
  }
  return null;
}

function detectSegment(core: string[]): BuildMatch | null {
  if (!core.length) return null;
  const head = baseName(core[0]!);

  if (SHELLS.has(head)) {
    for (let i = 1; i < core.length; i++) {
      const token = core[i]!;
      if (token === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(token)) {
        const inner = core[i + 1];
        if (inner === undefined) return null;
        return detectBuild(inner, 0);
      }
    }
    const script = core[1] ? baseName(core[1]) : "";
    if (script === "ps.sh" || script === "ps_build.py") {
      const action = actionAfter(core, 1);
      return action ? { script: script as BuildMatch["script"], action } : null;
    }
    return null;
  }

  if (PYTHON.test(head)) {
    for (let i = 1; i < core.length; i++) {
      if (baseName(core[i]!) !== "ps_build.py") continue;
      const action = actionAfter(core, i);
      return action ? { script: "ps_build.py", action } : null;
    }
    return null;
  }

  if (head === "ps_build.py") {
    const action = actionAfter(core, 0);
    return action ? { script: "ps_build.py", action } : null;
  }
  if (head === "ps.sh") {
    const action = actionAfter(core, 0);
    return action ? { script: "ps.sh", action } : null;
  }
  return null;
}

/** The build entry point a shell command would run, or null when it is not a build. */
export function detectBuild(command: string, depth = 0): BuildMatch | null {
  if (depth > 3) return null;
  for (const tokens of splitSegments(command)) {
    const core = commandCore(tokens);
    if (!core.length) continue;
    // Never wrap a command that is already going through the lock helper.
    if (baseName(core[0]!) === "ps-build-lock") continue;
    const match = detectSegment(core);
    if (match) return match;
  }
  return null;
}

/** POSIX single-quote a shell word: literal text, no expansion. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The wrapped command that routes `command` through the lock helper. */
export function wrapBuildCommand(command: string, helperPath: string, match: BuildMatch): string {
  const label = `${match.script} ${match.action}`;
  return `${shellQuote(helperPath)} --label ${shellQuote(label)} --shell ${shellQuote(command)}`;
}

function canExecute(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface PsBuildLockOptions {
  /** Test seam; defaults to `~/.local/bin/ps-build-lock`. */
  helperPath?: string;
}

export default function (pi: ExtensionAPI, options: PsBuildLockOptions = {}) {
  if (process.platform === "win32") return;
  const helperPath = options.helperPath ?? path.join(os.homedir(), ".local/bin/ps-build-lock");

  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") return undefined;
    const input = event.input as { command?: unknown };
    if (typeof input.command !== "string" || !input.command) return undefined;

    const match = detectBuild(input.command);
    if (!match) return undefined;
    // Without the helper installed there is nothing to wrap with; leave the
    // command untouched so a repo checkout ahead of `install.sh` still builds.
    if (!canExecute(helperPath)) return undefined;

    input.command = wrapBuildCommand(input.command, helperPath, match);
    return undefined;
  });
}
