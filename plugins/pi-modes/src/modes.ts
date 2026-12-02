/**
 * modes.ts — the pure half of pi-modes: read agent files, decide which of them
 * are primary-agent modes, and resolve a mode's tool set against what this
 * session actually loaded.
 *
 * Nothing here imports a pi package at runtime, so `node --test` can exercise it
 * without a session (see tests/pi-modes.test.mjs).
 *
 * A mode is an agent `.md` file that opts in with `mode:`. That keeps one source
 * of truth: the same file that describes the Designer subagent describes the
 * Designer mode, and its `tools:` / `thinking:` / body mean the same thing. The
 * difference is what the primary agent does with them — a mode *restricts* the
 * live session instead of spawning a fresh one.
 */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Tools pi ships. Used only to normalise Claude Code spellings; the live list
 * comes from `pi.getAllTools()`, which also carries extension tools. */
export const BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

/** Claude Code tool names whose pi built-in is named differently. */
const TOOL_ALIASES: Record<string, string> = { glob: "find", multiedit: "edit" };

/** Where a mode definition came from, for the selector's description column. */
export type ModeSource = "builtin" | "global" | "project";

export interface ModeTools {
  /**
   * `tools:` was present. A mode that names a tool set replaces the session's
   * active set; a mode that omits the field leaves tools exactly as they are.
   * (A subagent treats an omitted field as "the default set", but a primary mode
   * starts from a live session full of extension tools it must not evacuate.)
   */
  restrict: boolean;
  /** `tools: *` (or `all`) — every tool this session loaded. */
  wildcard: boolean;
  /** Built-in or extension tool names, pi's spelling. */
  names: string[];
  /** Raw `ext:` selectors (`ext:builtin:codemode`, `ext:fast-search`). */
  extSelectors: string[];
  /** `mcp__server__tool` and `mcp__server__*` patterns. */
  mcpPatterns: string[];
}

export interface ModeDefinition {
  /** Canonical name, from frontmatter `name:` or the filename. */
  name: string;
  displayName: string;
  /** Lowercased names `/agent` also accepts (the canonical name, plus `mode:`'s value). */
  aliases: string[];
  description: string;
  /** The role body: what this mode tells the primary agent to do. */
  prompt: string;
  tools: ModeTools;
  thinking?: ThinkingLevel;
  source: ModeSource;
  sourcePath?: string;
}

/** Read frontmatter the way agent files are written: simple `key: value` lines. */
export function parseFrontmatter(content: string): { data: Record<string, string>; body: string } {
  const text = content.replace(/^\uFEFF/, "");
  const match = /^(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { data: {}, body: text.trim() };

  const data: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Only top-level keys: an indented line belongs to a nested structure this
    // parser does not model, and silently flattening it would invent a value.
    if (/^\s/.test(line)) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (!key) continue;
    data[key] = unquote(line.slice(colon + 1).trim());
  }
  return { data, body: text.slice(match[0].length).trim() };
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && last === first) {
      const inner = value.slice(1, -1);
      return first === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/''/g, "'");
    }
  }
  return value;
}

/** A CSV frontmatter field, tolerating `[a, b]` brackets and quoting. */
export function parseCsv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  let text = value.trim();
  if (!text) return [];
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  return text
    .split(",")
    .map((part) => unquote(part.trim()))
    .filter((part) => part.length > 0);
}

/**
 * `mode:` opts a file into the primary-agent picker.
 *
 * absent → not a mode (the field is the opt-in, so no existing agent file
 * silently becomes one); `true`/`on`/`yes` → a mode named after the file;
 * `false`/`off`/`no` → explicitly not a mode, even if something else would
 * otherwise select it; any other string → a mode with that extra alias.
 */
export function parseModeFlag(value: string | undefined): { selectable: boolean; alias?: string } {
  if (value === undefined) return { selectable: false };
  const text = value.trim();
  if (!text) return { selectable: false };
  const lower = text.toLowerCase();
  if (["false", "no", "off", "none", "0"].includes(lower)) return { selectable: false };
  if (["true", "yes", "on", "1"].includes(lower)) return { selectable: true };
  return { selectable: true, alias: text };
}

function normalizeToolName(name: string): string {
  const lower = name.toLowerCase();
  return (BUILTIN_TOOL_NAMES as readonly string[]).includes(lower) ? lower : (TOOL_ALIASES[lower] ?? name);
}

/** Parse a mode's `tools:` field. Omitted → no restriction (see ModeTools.restrict). */
export function parseToolField(value: string | undefined): ModeTools {
  const empty: ModeTools = { restrict: false, wildcard: false, names: [], extSelectors: [], mcpPatterns: [] };
  if (value === undefined) return empty;

  const entries = parseCsv(value) ?? [];
  const isWildcard = (entry: string) => entry === "*" || entry.toLowerCase() === "all";
  const wildcard = entries.some(isWildcard);

  const names: string[] = [];
  const extSelectors: string[] = [];
  const mcpPatterns: string[] = [];

  for (const entry of entries) {
    if (isWildcard(entry)) continue;
    if (entry.startsWith("ext:")) {
      extSelectors.push(entry);
      continue;
    }
    if (entry.startsWith("mcp__")) {
      const rest = entry.slice("mcp__".length);
      // A server-level entry means every tool of that server, as in Claude Code.
      mcpPatterns.push(rest && !rest.includes("__") ? `${entry}__*` : entry);
      continue;
    }
    const normalized = normalizeToolName(entry);
    if (!names.includes(normalized)) names.push(normalized);
  }

  return { restrict: true, wildcard, names, extSelectors, mcpPatterns };
}

/**
 * Turn one agent file into a mode, or `undefined` when it did not opt in.
 * `source` and `path` are carried through for the selector and for warnings.
 */
export function parseModeFile(
  path: string,
  source: ModeSource,
  content: string,
): { mode: ModeDefinition } | { skipped: string } {
  const { data, body } = parseFrontmatter(content);
  const flag = parseModeFlag(data.mode);
  if (!flag.selectable) return { skipped: "no `mode:` flag" };

  const declared = data.name?.trim();
  const filename = path.replace(/^.*[/\\]/, "").replace(/\.md$/, "");
  const name = declared || filename;

  const thinking = data.thinking?.trim().toLowerCase();
  const validThinking = thinking && (THINKING_LEVELS as readonly string[]).includes(thinking);

  const aliases = [...new Set([name.toLowerCase(), ...(flag.alias ? [flag.alias.toLowerCase()] : [])])];

  return {
    mode: {
      name,
      displayName: data.display_name?.trim() || name,
      aliases,
      description: data.description?.trim() || "",
      prompt: body,
      tools: parseToolField(data.tools),
      thinking: validThinking ? (thinking as ThinkingLevel) : undefined,
      source,
      sourcePath: path,
    },
  };
}

export interface ModeFile {
  path: string;
  source: ModeSource;
  content: string;
}

export interface ModeLoadResult {
  modes: ModeDefinition[];
  skipped: { path: string; reason: string }[];
}

/**
 * Collect modes from files already read off disk. Later files win on a name
 * clash, so callers pass global first and project last — the same precedence
 * pi-subagents uses for agent files.
 */
export function collectModes(files: ModeFile[]): ModeLoadResult {
  const byName = new Map<string, ModeDefinition>();
  const skipped: { path: string; reason: string }[] = [];

  for (const file of files) {
    const parsed = parseModeFile(file.path, file.source, file.content);
    if ("skipped" in parsed) {
      // Only files that look like modes were asked for, but a file without the
      // flag is the common case: record it so callers can debug a missing mode.
      skipped.push({ path: file.path, reason: parsed.skipped });
      continue;
    }
    byName.set(parsed.mode.name, parsed.mode);
  }

  return { modes: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), skipped };
}

function matchMcp(pattern: string, available: string[]): string[] {
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return available.filter((name) => name.startsWith(prefix));
  }
  return available.includes(pattern) ? [pattern] : [];
}

/**
 * Resolve a mode's declared tool set against the tools this session loaded.
 * Returns `undefined` when the mode does not restrict tools at all.
 *
 * Unknown built-ins and extension selectors with no matching tool are dropped
 * rather than invented: `ext:fast-search` names an extension that *replaces*
 * find/grep, so it has no tool of its own, and a `.md` shared with a subagent
 * may name a tool this session never loaded.
 */
export function resolveTools(spec: ModeTools, available: string[]): string[] | undefined {
  if (!spec.restrict) return undefined;

  const present = new Set(available);
  const resolved: string[] = [];
  const add = (name: string) => {
    if (present.has(name) && !resolved.includes(name)) resolved.push(name);
  };

  if (spec.wildcard) for (const name of available) add(name);
  for (const name of spec.names) add(name);
  for (const selector of spec.extSelectors) {
    const target = selector.slice("ext:".length);
    if (target.startsWith("builtin:")) {
      add(target.slice("builtin:".length));
    } else if (target.startsWith("mcp__")) {
      for (const name of matchMcp(target, available)) add(name);
    } else {
      // `ext:<tool-name>` — an exact name, or nothing (the extension may only
      // *replace* built-ins, as fast-search does).
      add(target);
    }
  }
  for (const pattern of spec.mcpPatterns) for (const name of matchMcp(pattern, available)) add(name);

  return resolved;
}

/** A mode is read-only when it restricts tools and leaves out both writers. */
export function isReadOnlyMode(resolved: string[] | undefined): boolean {
  if (!resolved) return false;
  return !resolved.includes("write") && !resolved.includes("edit");
}

/** How the selector and `/agent` label a thinking level, if the mode pins one. */
export function describeMode(mode: ModeDefinition, resolved?: string[]): string {
  const parts: string[] = [];
  if (mode.thinking) parts.push(`thinking:${mode.thinking}`);
  if (resolved) parts.push(resolved.length > 0 ? `tools:${resolved.join(",")}` : "no tools");
  parts.push(mode.source);
  return parts.join(" · ");
}

/**
 * The text spliced into the primary agent's system prompt while a mode is
 * active. Kept as one block so the diff pi sends is a single section patch.
 */
export function renderModeSection(mode: ModeDefinition, resolved?: string[]): string {
  const lines = [
    `# ACTIVE MODE: ${mode.displayName}`,
    "",
    `The user put this session into ${mode.displayName} mode. Its rules take precedence over your default workflow until the mode is switched.`,
  ];
  if (resolved) {
    lines.push(
      resolved.length > 0
        ? `Your active tools are limited to: ${resolved.join(", ")}. Do not attempt anything they cannot do; say what you would need instead.`
        : "This mode leaves you no tools; answer from the conversation only.",
    );
  }
  lines.push(
    "The user switches modes with /agent or the mode shortcuts. Do not change mode yourself, and do not treat the end of this message as permission to resume your default behavior.",
    "",
    mode.prompt,
  );
  return lines.join("\n").trim();
}

/**
 * The one built-in mode. Every other mode is a file, but `Plan` should work out
 * of the box and its primary-agent shape is genuinely different from
 * pi-subagents' `Plan` subagent: that one returns a plan to its caller, this one
 * works with the user on one and stops before implementing.
 */
export const PLAN_MODE: ModeDefinition = {
  name: "plan",
  displayName: "Plan",
  aliases: ["plan"],
  description:
    "Read-only planning mode: understand the problem with the user, then produce a step-by-step implementation plan. Changes nothing.",
  prompt: `You are in planning mode. Your job is to understand the problem and produce a plan the user can approve — not to make changes.

## Rules
- Read-only. You cannot edit or write files; do not try, and do not work around it with shell redirection or a codemode script.
- Read files in full when they matter. A partial read that misses the middle of a function is how a plan acquires a wrong step.
- Ask before assuming. If a requirement, a constraint, or a preference is ambiguous, ask a short question with a recommended default rather than planning on a guess.
- Follow the repository's existing conventions instead of inventing parallel ones.
- Name risks, dependencies, and ordering problems explicitly.

## Output
- A numbered plan. Each step says what changes, in which file, and why.
- Files that will be created, edited, or removed, with absolute paths.
- Tests to add or update, and the command that proves the change works.
- Open questions, each with the default you would take.

End by asking the user whether to implement it (switch back with \`/agent off\`) or revise the plan. Do not start implementing on your own initiative.`,
  tools: {
    restrict: true,
    wildcard: false,
    names: ["read", "bash", "grep", "find", "ls"],
    extSelectors: ["ext:builtin:codemode"],
    mcpPatterns: [],
  },
  thinking: "high",
  source: "builtin",
};
