/**
 * pi-modes — put the primary agent into a named mode (Designer, Plan, Explore, …).
 *
 * pi already has a notion of agent *roles*: an `.md` file under
 * `~/.pi/agent/agents/` with a description, a tool set, a thinking level and a
 * body prompt, which `Agent({ subagent_type })` spawns. This extension reads the
 * same files and applies one to the session you are already in, so a subagent
 * role and a primary-agent mode share a single definition.
 *
 * Differences from spawning a subagent, all deliberate:
 *   - the conversation is not reset; the role is added to the prompt and the
 *     live tool set is restricted,
 *   - the mode is recorded in the session, so `/resume` comes back in it,
 *   - leaving the mode restores the tools and thinking level you had before.
 *
 * Switch with `/agent`, cycle with the mode shortcuts, or start in one with
 * `--agent-mode <name>`. See plugins/pi-modes/README.md.
 *
 * The command is `/agent`, not `/mode`: "mode" sits one letter from "model" in
 * the command menu and the two were picked interchangeably by mistake.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";

import { ModeController, readPersistedState, type ModeHost } from "./controller.ts";
import { describeMode, resolveTools, type ModeDefinition, type ModeFile } from "./modes.ts";

/** Read every agent `.md` under the usual directories, global first. */
function readModeFiles(cwd: string, trusted: boolean): ModeFile[] {
  const sources: { dir: string; source: "global" | "project" }[] = [
    { dir: join(getAgentDir(), "agents"), source: "global" },
  ];
  if (trusted) {
    // Same three locations pi-subagents reads, in the same precedence order:
    // the shared .agents workspace, then .pi (the project authority).
    sources.push({ dir: join(cwd, ".agents", "agents"), source: "project" });
    sources.push({ dir: join(cwd, CONFIG_DIR_NAME, "agents"), source: "project" });
  }

  const files: ModeFile[] = [];
  for (const { dir, source } of sources) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".md"));
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        files.push({ path, source, content: readFileSync(path, "utf-8") });
      } catch {
        // A file we cannot read is not a reason to lose the whole mode list.
      }
    }
  }
  return files;
}

export default function piModesExtension(pi: ExtensionAPI) {
  let currentCtx: ExtensionContext | undefined;

  const host: ModeHost = {
    getAllTools: () => pi.getAllTools().map((tool) => tool.name),
    getActiveTools: () => pi.getActiveTools(),
    setActiveTools: (names) => pi.setActiveTools(names),
    getThinkingLevel: () => pi.getThinkingLevel(),
    setThinkingLevel: (level) => pi.setThinkingLevel(level),
    appendEntry: (customType, data) => pi.appendEntry(customType, data),
    notify: (text, type) => currentCtx?.ui.notify(text, type ?? "info"),
  };

  const controller = new ModeController(host);

  function updateStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const mode = controller.active;
    ctx.ui.setStatus("mode", mode ? ctx.ui.theme.fg("accent", `agent:${mode.displayName}`) : undefined);
  }

  function announcement(mode: ModeDefinition | undefined): string {
    if (!mode) return "Mode off — tools and thinking restored.";
    const resolved = resolveTools(mode.tools, pi.getAllTools().map((tool) => tool.name));
    const detail = describeMode(mode, resolved);
    return `${mode.displayName} mode on${detail ? ` (${detail})` : ""}. /agent off to leave.`;
  }

  function applyMode(name: string, ctx: ExtensionContext): boolean {
    const result = controller.apply(name);
    if (!result.ok) {
      ctx.ui.notify(result.reason ?? "Mode could not be applied.", "error");
      return false;
    }
    updateStatus(ctx);
    ctx.ui.notify(announcement(result.mode), "info");
    return true;
  }

  function clearMode(ctx: ExtensionContext): void {
    const wasActive = controller.clear();
    updateStatus(ctx);
    ctx.ui.notify(wasActive ? announcement(undefined) : "No mode is active.", "info");
  }

  async function showSelector(ctx: ExtensionContext): Promise<void> {
    const availableTools = pi.getAllTools().map((tool) => tool.name);
    const items: SelectItem[] = controller.modes.map((mode) => ({
      value: mode.name,
      label: mode.name === controller.active?.name ? `${mode.displayName} (active)` : mode.displayName,
      description: `${describeMode(mode, resolveTools(mode.tools, availableTools))} — ${mode.description}`,
    }));
    items.push({
      value: "(off)",
      label: controller.active ? "(off)" : "(off) (active)",
      description: "Restore the tools and thinking level you had before the mode",
    });

    // `ctx.ui.custom()` needs a real terminal and returns undefined in RPC mode,
    // so clients without one get the plain dialog — the same list, less styling.
    if ((ctx as { mode?: string }).mode !== "tui") {
      await pickFromDialog(ctx, items);
      return;
    }

    let selected: string | null | undefined;
    let failed = false;
    try {
      selected = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
        const container = new Container();
        container.addChild(new Text(theme.fg("accent", theme.bold("Switch the session's agent"))));

        const list = new SelectList(items, Math.min(items.length, 12), {
          selectedPrefix: (text) => theme.fg("accent", text),
          selectedText: (text) => theme.fg("accent", text),
          description: (text) => theme.fg("muted", text),
          scrollInfo: (text) => theme.fg("dim", text),
          noMatch: (text) => theme.fg("warning", text),
        });
        list.onSelect = (item) => done(item.value);
        list.onCancel = () => done(null);
        container.addChild(list);
        container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel")));

        return {
          capturesViewportInput: list.capturesViewportInput,
          render(width: number) {
            return container.render(width);
          },
          invalidate() {
            container.invalidate();
          },
          handleInput(data: string) {
            list.handleInput(data);
            tui.requestRender();
          },
        };
      });
    } catch {
      // A component pi-tui no longer exports (this shipped against one that had
      // DynamicBorder and the runtime did not) must degrade to a working dialog,
      // not make /agent unusable.
      failed = true;
    }

    if (failed) {
      await pickFromDialog(ctx, items);
      return;
    }
    // undefined = cancelled, or a client that cannot render the custom view.
    if (!selected) return;
    if (selected === "(off)") {
      clearMode(ctx);
      return;
    }
    applyMode(selected, ctx);
  }

  /** The minimalist picker: one `select` dialog, identical in TUI and RPC. */
  async function pickFromDialog(ctx: ExtensionContext, items: SelectItem[]): Promise<void> {
    const options = items.map((item) => `${item.label} — ${item.description}`);
    const picked = await ctx.ui.select("Switch the session's agent", options);
    if (!picked) return;
    const item = items[options.indexOf(picked)];
    if (!item) return;
    if (item.value === "(off)") {
      clearMode(ctx);
      return;
    }
    applyMode(item.value, ctx);
  }

  function cycle(direction: 1 | -1, ctx: ExtensionContext): void {
    const result = controller.cycle(direction);
    if (!result.ok) {
      ctx.ui.notify(result.reason ?? "Mode could not be applied.", "error");
      return;
    }
    updateStatus(ctx);
    ctx.ui.notify(announcement(result.mode), "info");
  }

  // Not `--mode`: pi already owns that flag for the output interface
  // (text/json/rpc), so a mode flag under that name would never be read.
  pi.registerFlag("agent-mode", {
    description: "Start the primary agent in a named mode (from an agent file's `mode:` flag)",
    type: "string",
  });

  // Not `/mode`: it is one letter from `/model` in the command menu, and the two
  // were picked interchangeably by mistake. `/agents` was the other half of the
  // problem — pi-subagents retired it into `/subagents` because `/agent` would
  // have been its prefix, so the pair that remains is one command and its own
  // configuration screen.
  pi.registerCommand("agent", {
    description: "Switch the session's agent role (Designer, Plan, Explore, …)",
    getArgumentCompletions: (prefix: string) => {
      const needle = prefix.trim().toLowerCase();
      const names = ["off", ...controller.modes.map((mode) => mode.name)];
      const matches = names.filter((name) => name.toLowerCase().startsWith(needle));
      return matches.length > 0 ? matches.map((name) => ({ value: name, label: name })) : null;
    },
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const name = args.trim();
      if (!name) {
        await showSelector(ctx);
        return;
      }
      if (["off", "none", "default", "clear"].includes(name.toLowerCase())) {
        clearMode(ctx);
        return;
      }
      applyMode(name, ctx);
    },
  });

  // The requested combo. `super` is cmd on macOS, but only terminals that report
  // the modifier separately (Kitty keyboard protocol) deliver it — hence the
  // ctrl fallbacks, which every terminal sends.
  for (const [key, direction, label] of [
    ["super+shift+left", -1, "Previous agent mode"],
    ["super+shift+right", 1, "Next agent mode"],
    ["ctrl+shift+left", -1, "Previous agent mode"],
    ["ctrl+shift+right", 1, "Next agent mode"],
  ] as const) {
    pi.registerShortcut(key, {
      description: label,
      handler: async (ctx) => {
        currentCtx = ctx;
        cycle(direction, ctx);
      },
    });
  }

  /** Re-read the mode recorded on the active branch and re-apply it. */
  function restoreFromBranch(ctx: ExtensionContext): void {
    const state = readPersistedState(ctx.sessionManager.getBranch());
    controller.restore(state);
    updateStatus(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    const trusted = ctx.isProjectTrusted?.() ?? true;
    controller.load(readModeFiles(ctx.cwd, trusted));
    // A reload keeps the mode it was in; a new session starts from its branch.
    restoreFromBranch(ctx);

    const flag = pi.getFlag("agent-mode");
    if (typeof flag === "string" && flag.trim()) {
      const name = flag.trim();
      if (name.toLowerCase() === "off") {
        controller.clear();
        updateStatus(ctx);
      } else {
        applyMode(name, ctx);
      }
    }

    if (!controller.active) updateStatus(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    currentCtx = ctx;
    restoreFromBranch(ctx);
  });

  // While a read-only mode is active, writes are refused even if a stale tool
  // set or the model's memory of an earlier turn would allow them. codemode is
  // the remaining path (tools.write/edit inside a script), which is why the
  // prompt says so explicitly.
  pi.on("tool_call", async (event) => {
    if (!controller.active || !controller.isReadOnly()) return;
    const name = (event as { toolName?: string }).toolName;
    if (name !== "write" && name !== "edit") return;
    return {
      block: true,
      reason: `Blocked: ${controller.active.displayName} mode is read-only. Switch with /agent off to edit files.`,
    };
  });

  pi.on("before_agent_start", async (event) => {
    const section = controller.section();
    if (!section) return;

    // Prefer the structured section: pi diffs prompt sections and appends one
    // patch, so the rest of the prompt keeps its cached prefix.
    const options = (event as { systemPromptOptions?: { sections?: Record<string, string> } })
      .systemPromptOptions;
    if (options?.sections && typeof options.sections === "object") {
      options.sections.active_mode = section;
      return;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n<active_mode>\n${section}\n</active_mode>` };
  });
}
