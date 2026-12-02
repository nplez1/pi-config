/**
 * codemode-nudge.ts — say it out loud when a codemode script wraps a single call.
 *
 * Measured 2026-12-02 with `scripts/codemode-audit.mjs` over all 818 recorded sessions: 357
 * `codemode` scripts, and 94 of them (26%) wrapped exactly one tool call — 83 a lone
 * `tools.bash`, 10 a lone `tools.read`, 1 a lone `tools.edit`. 60 of those 94 came from a
 * single session, which never called `bash` at all and ran 17 wrappers in a row. A wrapper is
 * always a loss: the same content, plus a sandbox hop and ~170 tokens of JavaScript, and not
 * one turn saved.
 *
 * The directive already said "keep a plain `bash` call when it really is one command", and it
 * did not hold, because a rule in a prompt competes with every other rule in the prompt. So
 * the offence is answered where it happens: the offending script's own result carries one
 * short line naming the call it wrapped, the tool that call should have been, and how many
 * times this session has done it. Nothing is blocked and nothing is re-run — a correction
 * that costs a turn spends the very thing it is trying to save.
 *
 * Deliberate limits:
 *
 *   - Only `codemode`, and only when the script makes exactly one `tools.*` call.
 *   - Not a wrapper when the script batches (`Promise.all*`, `.map(`, `forEach`, `for`,
 *     `while`, a function) or does real work on the result (`JSON.parse`, `filter`, `reduce`,
 *     `split`, `match`, `join`, `store`/`load`, …) — those are the scripts this tool exists for.
 *   - Nested calls are left alone: `parentToolCallId` means the script around them already
 *     made more than one.
 *   - Silent when disabled, or once the per-session budget is spent. After ten notes the
 *     reminder has plainly not landed, and more of them only cost context.
 *
 * Config: `~/.config/pi-codemode-nudge/config.json` (`PI_CODEMODE_NUDGE_CONFIG` overrides it).
 *
 *   { "enabled": true, "maxNotesPerSession": 10 }
 *
 * Everything above the handler is a pure function over (code) or (config), so `node --test`
 * can exercise it without a session; the only import is type-only.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The tool whose results carry the note. */
const NUDGED_TOOL = "codemode";

/** The marker the model sees, and the one a test asserts on. */
export const NUDGE_TAG = "codemode-nudge";

/** Ten is enough for a model to notice, and few enough that a deaf one cannot flood its own context. */
export const DEFAULT_MAX_NOTES_PER_SESSION = 10;

/** Constructs that mean the script really is doing several things. */
const BATCHING = /Promise\s*\.\s*all(Settled)?\s*\(|\.map\s*\(|\.forEach\s*\(|\bfor\s*\(|\bwhile\s*\(|\bfunction\b/;

/** Work done on a result: parse it, filter it, join it, keep it. A wrapper does none of this. */
const COMPUTATION =
  /JSON\s*\.\s*parse|\.filter\s*\(|\.reduce\s*\(|\.split\s*\(|\.match(All)?\s*\(|\.join\s*\(|\.some\s*\(|\.every\s*\(|\.replace\s*\(|\bstore\s*\(|\bload\s*\(/;

/** Every `tools.<name>(` call site in the script. */
const CALL_SITE = /tools\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

export interface ScriptShape {
  /** Tool names called, in source order, one entry per call site. */
  calls: string[];
  /** True when this is a script that should have been a plain call. */
  wrapper: boolean;
}

/**
 * Classify a codemode script.
 *
 * A call site, not an invocation: `cmd.map(c => tools.bash({command: c}))` is one call site
 * and three commands, which is exactly the batching codemode is for — the `.map(` is what
 * separates it from a wrapper, and that is why the batching test matters more than the count.
 */
export function classifyScript(code: string): ScriptShape {
  const calls = [...code.matchAll(CALL_SITE)].map((match) => match[1]);
  if (calls.length !== 1) {
    return { calls, wrapper: false };
  }
  const wrapper = !BATCHING.test(code) && !COMPUTATION.test(code);
  return { calls, wrapper };
}

/** Small enough to read as a note, and to be worth its tokens. */
export function ordinal(count: number): string {
  const mod100 = count % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${count}th`;
  const suffix = { 1: "st", 2: "nd", 3: "rd" }[count % 10] ?? "th";
  return `${count}${suffix}`;
}

/** The line the model reads after it wrapped a call. */
export function renderNudge(tool: string, count: number): string {
  const plain = `[${NUDGE_TAG}] single-call wrapper: this script made one \`tools.${tool}\` call and did nothing with the result, so a plain \`${tool}\` call would have run it identically — fewer tokens, no sandbox hop, no extra failure mode.`;
  const rule =
    count >= 3
      ? ` That is the ${ordinal(count)} this session: a script has to earn itself with two or more tool calls, or real computation over the results.`
      : "";
  const repeat = count > 1 && count < 3 ? ` (${ordinal(count)} this session)` : "";
  const next = ` One step is a \`${tool}\` call; every step of a real batch belongs in one script.`;
  return `${plain}${rule}${repeat}${next}`;
}

export interface NudgeConfig {
  enabled: boolean;
  maxNotesPerSession: number;
}

/** Resolved per call, and overridable, so a test never reads the machine's real config. */
export function configPath(): string {
  return process.env.PI_CODEMODE_NUDGE_CONFIG || join(homedir(), ".config", "pi-codemode-nudge", "config.json");
}

export function resolveConfig(raw: unknown): NudgeConfig {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const budget =
    typeof source.maxNotesPerSession === "number" &&
    Number.isFinite(source.maxNotesPerSession) &&
    source.maxNotesPerSession >= 0
      ? Math.floor(source.maxNotesPerSession)
      : DEFAULT_MAX_NOTES_PER_SESSION;
  return { enabled: source.enabled !== false, maxNotesPerSession: budget };
}

/** Read fresh on every result: a bad or missing file falls back to the defaults. */
export function loadConfig(path: string = configPath()): NudgeConfig {
  try {
    return resolveConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return resolveConfig(null);
  }
}

/** The script out of a codemode `tool_result` input, or null when there is nothing to judge. */
export function scriptOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const code = (input as Record<string, unknown>).code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

/** Type of one content block at the boundary; kept local so the handler needs no import at runtime. */
interface ContentBlock {
  type: string;
  text?: string;
}

export default function (pi: ExtensionAPI) {
  let notes = 0;

  pi.on("session_start", (event) => {
    // A reload is the same session continuing; resetting there would be a free pass.
    if ((event as { reason?: string }).reason !== "reload") {
      notes = 0;
    }
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== NUDGED_TOOL || event.parentToolCallId) {
      return undefined;
    }
    const config = loadConfig();
    if (!config.enabled || notes >= config.maxNotesPerSession) {
      return undefined;
    }
    const code = scriptOf(event.input);
    if (code === null) {
      return undefined;
    }
    const shape = classifyScript(code);
    if (!shape.wrapper) {
      return undefined;
    }

    notes += 1;
    const note = renderNudge(shape.calls[0], notes);
    const content = [...(event.content as ContentBlock[])];
    const last = content.at(-1);
    if (last && last.type === "text" && typeof last.text === "string") {
      content[content.length - 1] = { ...last, text: `${last.text}\n\n${note}` };
    } else {
      content.push({ type: "text", text: note });
    }
    // Replacing content drops structuredContent, which may no longer match — the note is
    // part of the result now, so that is the honest thing to do.
    return { content: content as typeof event.content };
  });
}
