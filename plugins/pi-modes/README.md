# pi-modes — primary-agent modes

Pi has agent *roles*: a Markdown file under `~/.pi/agent/agents/` with a
description, a tool set, a thinking level and a body prompt. Until now those
roles only described **subagents** — you could spawn a Designer or a Plan agent,
but the session you were typing in had no way to become one.

`pi-modes` closes that gap. It reads the same agent files and applies one to the
session you are already in: the role body is added to the system prompt, the
tool set is restricted, the thinking level is applied, and the footer says which
mode you are in. Switching off restores what you had before.

## Switching

| How | Effect |
| --- | --- |
| `/agent` | Selector: every available mode, plus `off` |
| `/agent designer` | Switch directly (case-insensitive, canonical name or alias) |
| `/agent off` | Leave the mode, restore tools and thinking |
| `cmd+shift+left` / `cmd+shift+right` | Previous / next mode (`super+shift+…` in keybinding terms) |
| `ctrl+shift+left` / `ctrl+shift+right` | Same, for terminals that never deliver `cmd` |
| `pi --agent-mode plan` | Start the session already in a mode |

`cmd` reaches pi only from a terminal that reports the modifier separately —
the Kitty keyboard protocol (Kitty, Ghostty, WezTerm, foot, and kitty-protocol
mode in iTerm2). Everywhere else the key never leaves the terminal emulator
(iTerm2 uses `cmd+←` for word motion, Terminal.app for tab switching), so the
`ctrl+shift+←/→` pair exists as the portable fallback. `ctrl+shift+↑/↓` is
transcript scrolling and `shift+tab` is thinking-cycle, which is why neither is
used here.

The mode is shown in the footer as `agent:Designer`.

The command is `/agent`, not `/mode`. "mode" sits one letter from "model" in
pi's command menu, and picking one for the other was a common enough mistake to
retire the name; the flag is unaffected (`--agent-mode`, since pi owns `--mode`
for the output interface).

## Which modes exist

Three things become selectable modes:

1. **Any agent file with `mode:`** in its frontmatter — `mode: true` names the
   mode after the file, `mode: design` adds that as an alias.
2. **`Plan`**, built into this extension. It has no agent file because
   pi-subagents ships `Plan` as an embedded default, and its primary-agent shape
   differs: a subagent returns a plan to its caller, this mode works on the plan
   *with the user* and stops before implementing.
3. Nothing else. A file without `mode:` stays a subagent only, so adding this
   extension does not silently turn every role into a session mode. Opt a role
   out with `mode: false`.

Files are read from, in increasing precedence: `~/.pi/agent/agents/`,
`<cwd>/.agents/agents/` (shared cross-tool workspace), `<cwd>/.pi/agents/`
(project authority, only once the project is trusted). The same file can serve
both purposes: `dot-pi/agent/agents/Designer.md` is the `Designer` subagent and
the `designer` mode.

One caveat that comes with sharing the file: anything that regenerates an agent
file rewrites its frontmatter and drops `mode:`. `Designer.md` in this repo is
written by `glla` (see its `x-managed-by` key), so a sync that regenerates it also
un-selects the mode — re-add the flag afterwards.

## Defining a mode

Frontmatter keys this extension reads:

| Key | Meaning |
| --- | --- |
| `mode` | The opt-in. `true`/`on`/`yes`, `false`/`off`/`no`, or an extra alias |
| `name` | Canonical mode name (falls back to the filename) |
| `display_name` | Label in the selector and footer |
| `description` | One-line description in the selector |
| `tools` | The tool set this mode may use — see below |
| `thinking` | Thinking level for the session while the mode is active |

Everything else in the file (the body) is the role prompt. `prompt_mode` is
ignored: a primary mode is always **appended** to pi's own prompt, never
substituted for it, because replacing it would drop the tool rules, project
context and skills the session needs to function.

### `tools:` — the one place modes and subagents differ

A subagent that omits `tools:` gets pi's default built-in set. A primary mode
that omits `tools:` **leaves the live tool set alone** — a session is full of
extension tools (todo, vcc, goal, web) and a mode must not evacuate them by
accident. Naming `tools:` is therefore how a mode restricts:

```yaml
tools: read, bash, grep, find, ls, ext:builtin:codemode
```

- `tools: *` (or `all`) — every tool this session loaded.
- Claude Code spellings are mapped (`Read` → `read`, `glob` → `find`).
- `ext:builtin:codemode` — an extension tool by name.
- `ext:fast-search` — an extension *selector* with no tool of its own (it
  replaces `find`/`grep`), so it resolves to nothing and is dropped. A `.md`
  shared with a subagent can safely name it.
- `mcp__server__tool`, `mcp__server__*`, `mcp__server` — MCP tools.
- Names this session does not have are dropped. If *every* declared tool is
  missing the switch is refused rather than applied with nothing, so a typo
  reports itself instead of producing a mute agent.

A mode whose resolved set excludes both `edit` and `write` is treated as
read-only: direct `write`/`edit` calls are blocked with a message naming the
mode. `codemode` is deliberately still allowed (it is how the repo's read-only
sweeps work), so the prompt says not to reach `tools.write`/`tools.edit`
through a script — that is the one path a tool set cannot close.

## Leaving a mode

`/agent off` (or cycling past the last mode) restores the tools and thinking level
snapshotted before the first switch, and records the exit in the session. The
session then carries an explicit `ACTIVE MODE: none` section for the rest of its
life. That is not decoration: a role's instructions are already in the transcript,
and pi's diff for a *disappearing* prompt section was not enough to stop the model
playing the role — a session resumed with the mode cleared still answered "Plan
mode" until the off-note was added.

In RPC mode `ctx.ui.custom()` is unavailable, so `/agent` opens the plain `select`
dialog instead of the TUI selector. Both write the same session entry, and the same
fallback runs when the TUI view cannot be constructed at all: a component pi-tui
stopped exporting degrades to the dialog instead of making `/agent` unusable
(this shipped against a build that had `DynamicBorder`, and the installed pi-tui
does not — the picker now uses `Container`, `Text` and `SelectList` only).

## What a mode does not do

- **It does not change the model.** `Plan` in `subagents.json` is pinned to a
  machine-owned judgment tier (`claude/opus` in the example seed, Neon on the
  machine this was written on); the primary session keeps whatever `/model`
  says. A mode switch must never spend the expensive tier as a side effect — use
  `/model` when you want that.
- **It does not reset the conversation.** Context is shared; the prompt and tool
  set change around it.
- **It does not survive `/new`.** The mode is recorded in the session, so
  `/resume`, a fork and `/tree` branches restore it, but a new session starts
  with no mode unless `--agent-mode` was given.

The flag is `--agent-mode`, not `--mode`: pi already owns `--mode` for the output
interface (`text`/`json`/`rpc`), so a mode flag under that name is never read.

## Install

The package is listed in `dot-pi/agent/settings.json` as `plugins/pi-modes`, so
`install.sh` links it and `/reload` (or a restart) picks it up. Tests:

```sh
node --test tests/pi-modes.test.mjs
```
