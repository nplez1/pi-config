/**
 * controller.ts — the state machine behind pi-modes: which mode is active, what
 * the session looked like before the first one, and how to go back.
 *
 * The host is injected so the machine can be tested without a pi session; the
 * extension (src/index.ts) is the only part that touches pi's API and the TUI.
 *
 * Two rules make the state safe to switch repeatedly:
 *
 *   - The baseline (active tools + thinking level) is snapshotted *before* the
 *     first mode applies and never overwritten while a mode is active, so
 *     switching A → B never inherits A's restriction.
 *   - The baseline is persisted alongside the mode name, because pi restores the
 *     restricted tool set from session history on resume. Without it, leaving a
 *     mode in a resumed session would "restore" the mode's own restriction and
 *     the user would have to add edit/write back by hand.
 */

import {
  collectModes,
  isReadOnlyMode,
  PLAN_MODE,
  renderModeSection,
  resolveTools,
  type ModeDefinition,
  type ModeFile,
  type ThinkingLevel,
} from "./modes.ts";

/** Session entry type that carries the mode across `/resume` and `/tree`. */
export const MODE_ENTRY = "pi-modes";

export interface PersistedModeState {
  mode: string | null;
  base: { tools: string[]; thinking: ThinkingLevel } | null;
}

/** The slice of `pi` the controller needs. */
export interface ModeHost {
  getAllTools(): string[];
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  getThinkingLevel(): ThinkingLevel;
  setThinkingLevel(level: ThinkingLevel): void;
  appendEntry(customType: string, data?: unknown): void;
  notify?(text: string, type?: "info" | "warning" | "error"): void;
}

export interface ApplyResult {
  ok: boolean;
  mode?: ModeDefinition;
  /** Why the switch was refused, when it was. */
  reason?: string;
}

export class ModeController {
  private host: ModeHost;
  /** Selectable modes, sorted by name. Always contains PLAN_MODE. */
  modes: ModeDefinition[] = [PLAN_MODE];
  active: ModeDefinition | undefined;
  /** Tools + thinking to return to when the mode is switched off. */
  base: { tools: string[]; thinking: ThinkingLevel } | undefined;
  /** Whether a mode has been active in this session — see `section()`. */
  everActive = false;
  /** The active mode's resolved tool set, or undefined when it restricts nothing. */
  resolvedTools: string[] | undefined;

  constructor(host: ModeHost) {
    this.host = host;
  }

  /** Replace the mode list. A file named `plan` overrides the built-in. */
  load(files: ModeFile[]): void {
    const { modes } = collectModes(files);
    const byName = new Map<string, ModeDefinition>(modes.map((mode) => [mode.name, mode]));
    if (!byName.has(PLAN_MODE.name)) byName.set(PLAN_MODE.name, PLAN_MODE);
    this.modes = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Find a mode by canonical name or alias, case-insensitively. */
  find(nameOrAlias: string): ModeDefinition | undefined {
    const needle = nameOrAlias.trim().toLowerCase();
    if (!needle) return undefined;
    return this.modes.find(
      (mode) => mode.name.toLowerCase() === needle || mode.aliases.some((alias) => alias === needle),
    );
  }

  /** Whether a mode is read-only, judged by the tools it resolved to. */
  isReadOnly(): boolean {
    return isReadOnlyMode(this.resolvedTools);
  }

  /**
   * Apply a mode. Returns { ok: false, reason } instead of throwing so the
   * command handler can report the problem in the footer.
   */
  apply(nameOrAlias: string): ApplyResult {
    const mode = this.find(nameOrAlias);
    if (!mode) {
      const available = this.modes.map((m) => m.name).join(", ");
      return { ok: false, reason: `Unknown mode "${nameOrAlias}". Available: ${available}` };
    }

    const resolved = resolveTools(mode.tools, this.host.getAllTools());
    if (mode.tools.restrict && resolved && resolved.length === 0) {
      // Refuse rather than leave the session with no tools at all: the file is
      // wrong (a typo, or a tool set that predates this pi), and the user needs
      // to see that instead of a model that cannot read a file.
      return {
        ok: false,
        reason: `${mode.displayName} mode lists no tool this session has; leaving the current mode alone.`,
      };
    }

    const base = this.base ?? {
      tools: this.host.getActiveTools(),
      thinking: this.host.getThinkingLevel(),
    };

    // Normalise first: the baseline's tools and thinking, then the mode's.
    this.host.setActiveTools(base.tools);
    this.host.setThinkingLevel(base.thinking);
    if (resolved) this.host.setActiveTools(resolved);
    if (mode.thinking) this.host.setThinkingLevel(mode.thinking);

    this.base = base;
    this.active = mode;
    this.resolvedTools = resolved;
    this.everActive = true;
    this.persist();
    return { ok: true, mode };
  }

  /** Leave the active mode and restore the pre-mode tools and thinking. */
  clear(): boolean {
    if (!this.active) return false;
    if (this.base) {
      this.host.setActiveTools(this.base.tools);
      this.host.setThinkingLevel(this.base.thinking);
    }
    this.active = undefined;
    this.resolvedTools = undefined;
    this.base = undefined;
    this.persist();
    return true;
  }

  /**
   * Cycle through `off → mode → mode → off` in list order. Returns the applied
   * mode (or undefined for off), which is what the caller announces.
   */
  cycle(direction: 1 | -1): ApplyResult & { cleared?: boolean } {
    const names: (string | null)[] = [null, ...this.modes.map((mode) => mode.name)];
    const currentName = this.active?.name ?? null;
    const index = names.indexOf(currentName);
    const nextIndex = index === -1 ? 0 : (index + direction + names.length) % names.length;
    const next = names[nextIndex];
    if (next === null) {
      this.clear();
      return { ok: true, cleared: true };
    }
    return this.apply(next);
  }

  /**
   * The text to splice into the system prompt, or undefined on a session that
   * never used a mode.
   *
   * Once a mode has been active, leaving it emits an explicit "modes are off"
   * section rather than emitting nothing: a role's instructions are already in
   * the conversation, and the diff pi sends for a *missing* section is not a
   * correction the model reliably notices — measured here, a session resumed
   * with the mode cleared still answered "Plan mode" from the earlier text.
   */
  section(): string | undefined {
    if (this.active) return renderModeSection(this.active, this.resolvedTools);
    if (!this.everActive) return undefined;
    return [
      "# ACTIVE MODE: none",
      "",
      "No mode is active. Follow your default coding-agent workflow: any role instructions earlier in this conversation no longer apply, and your full tool set is available again.",
    ].join("\n");
  }

  /** State as stored in the session entry. */
  state(): PersistedModeState {
    return {
      mode: this.active?.name ?? null,
      base: this.base ? { tools: [...this.base.tools], thinking: this.base.thinking } : null,
    };
  }

  /**
   * Re-establish a mode recorded in the session (on `/resume`, a fork, or a
   * `/tree` branch switch). The live tools were already restored by pi from the
   * same session history, so this re-applies the restriction without
   * re-snapshotting the baseline — the persisted one is the only correct one.
   */
  restore(state: (PersistedModeState & { hadMode?: boolean }) | undefined): void {
    const previousBase = this.base;
    this.everActive = Boolean(state?.hadMode);
    this.base = state?.base ? { tools: [...state.base.tools], thinking: state.base.thinking } : undefined;

    if (!state?.mode) {
      // No mode on this history: undo one a previous branch applied, or nothing
      // at all when a fresh session is starting.
      if (this.active || this.resolvedTools) {
        const base = this.base ?? previousBase;
        if (base) {
          this.host.setActiveTools(base.tools);
          this.host.setThinkingLevel(base.thinking);
        }
      }
      this.active = undefined;
      this.resolvedTools = undefined;
      return;
    }

    const mode = this.find(state.mode);
    if (!mode) {
      // The file was deleted or renamed since the session recorded it. Leaving
      // its tool restriction in place with no mode behind it would be a trap.
      this.active = undefined;
      this.resolvedTools = undefined;
      this.host.notify?.(`Mode "${state.mode}" no longer exists; tools restored.`, "warning");
      if (this.base) {
        this.host.setActiveTools(this.base.tools);
        this.host.setThinkingLevel(this.base.thinking);
      }
      this.base = undefined;
      return;
    }

    const resolved = resolveTools(mode.tools, this.host.getAllTools());
    if (this.base) {
      this.host.setActiveTools(this.base.tools);
      this.host.setThinkingLevel(this.base.thinking);
    }
    if (resolved) this.host.setActiveTools(resolved);
    if (mode.thinking) this.host.setThinkingLevel(mode.thinking);
    this.active = mode;
    this.resolvedTools = resolved;
    this.everActive = true;
  }

  private persist(): void {
    this.host.appendEntry(MODE_ENTRY, this.state());
  }
}

/**
 * Read the last recorded mode state from a session branch's entries.
 *
 * `hadMode` reports whether *any* entry on the branch recorded an active mode,
 * including ones a later entry switched off. That is what keeps the off-note
 * alive on the third run of a session: the role text is still in the
 * conversation, so silence would let the model keep playing the role.
 */
export function readPersistedState(
  entries: Iterable<unknown>,
): (PersistedModeState & { hadMode: boolean }) | undefined {
  let last: PersistedModeState | undefined;
  let hadMode = false;
  for (const entry of entries) {
    const candidate = entry as { type?: string; customType?: string; data?: unknown };
    if (candidate?.type !== "custom" || candidate.customType !== MODE_ENTRY) continue;
    const data = candidate.data as PersistedModeState | undefined;
    if (!data || typeof data !== "object") continue;
    if (typeof data.mode === "string") hadMode = true;
    last = {
      mode: typeof data.mode === "string" ? data.mode : null,
      base:
        data.base && Array.isArray(data.base.tools) && typeof data.base.thinking === "string"
          ? { tools: data.base.tools, thinking: data.base.thinking as ThinkingLevel }
          : null,
    };
  }
  return last ? { ...last, hadMode } : undefined;
}
