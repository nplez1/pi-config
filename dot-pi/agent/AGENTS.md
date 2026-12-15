# User Directives

## Agent model selection

- **The model IDs are machine-owned — read them, do not assume them.** A model ID
  lives either in `~/.pi/agent/subagents.json` (`agentOverrides`, keyed by agent
  type) or in `enabledModels` in `~/.pi/agent/settings.json`. Both are seeded per
  machine and never shared, so another machine's IDs differ. Read them; never
  assume an ID, and never invent one.
- **Choosing an agent *type* is not a model request.** "Use an Explore agent" means
  Explore at its own configured model. A spawn whose prompt carries no model
  request keeps the agent type's configured default — do not pass `model:` to
  restate what `subagents.json` already says.
- **Shorthand spoken in my prompt resolves to an agent type, not to a lookup
  table.** **Explore**/**Fast** → the `Explore` agent (`thinking: "low"` for
  agents; `effort: "low"` for workflows). **Deep**/**Pro** → the `Plan` agent
  (`thinking: "high"` for agents; `effort: "high"` for workflows). Their model IDs
  come from `subagents.json`. If the shorthand has no configured agent type on this
  machine, say so and ask me which model to use.
- **Neither external backend is usable on this machine.** `claude/*` needs the
  Claude Code CLI and `agy/*` (Antigravity) needs the `agy` CLI; neither binary is
  installed here and `subagents.json` carries `"agy": false`. So `claude/opus`,
  `claude/sonnet`, `claude/fable`, `claude/haiku`, `agy/neon`, `agy/carbon` and
  `agy/hydrogen` are never passed as a `model:` here, and a request that names one
  is answered by the configured agent instead: **Opus**, **Sonnet**, **Fable**,
  **Haiku**, **Neon**, **Carbon** and **Hydrogen** are *tiers*, not IDs — resolve
  them through `subagents.json` (every judgment tier, **Opus** and **Neon** alike,
  is the `Plan` agent at `thinking: "high"`), and if no agent type configured on
  this machine matches, say the tier is unavailable here and ask. Never substitute
  one backend for the other,
  and never reach for a GUI app or an Orca worker to imitate it.
- **A named *model* is a subagent model — not a GUI app, and not an Orca worker.** "Have Neon review this" and "Have Opus review this" both mean the `Plan` agent (`Agent({ subagent_type: "Plan" })` at its configured model — Neon on this machine, because the pin decides and not the tier I named). The orchestration skill's "have Codex (or Claude) review this and report back" rule covers a different *agent programme* or a separate Orca workspace, and it stops at models: unless I asked for an Orca worker or workspace, a bare model name is a subagent model — including when an Orca task you were handed names one for its own review pass. Starting a GUI app through `orca-np` to make a model review something is never what was asked — if the named model cannot be reached, say so instead of substituting a route.
- **Precedence:** an explicit model request in my prompt beats an agent type's
  configured default (`agentOverrides` in `subagents.json`). A model pinned in an
  agent's own `.md` frontmatter is authoritative and outranks the caller — if a
  spawn reports a mismatch, stop and tell me rather than continuing on the pinned
  model.
- Never silently substitute another model. If the requested model override is rejected or resolves to a different model, stop, report the mismatch, and ask before using a fallback. Do not rely on a failed or zero-tool agent run as exploration.
- **Review, planning, verification and unblock passes run on the `Plan` agent at
  `thinking`/`effort` high.** Any automated step whose job is judgment — the
  agent-driver's planner, the adversarial PR reviewer, the unblock pass, an Orca
  task that says "plan" or names a judgment tier — runs on that agent, and its
  model is whatever `subagents.json` pins for `Plan` (Neon on this machine). Never
  override it with an Opus model for planning: naming a tier at the spawn is how a
  planner ends up on the expensive model the pin was chosen to avoid, and an
  explicit `model:` outranks `agentOverrides`. That is the default whenever I did
  not name a model; a model I name still wins.
- **Fable is manual-only.** `claude/fable` stays fully available on a machine with
  the Claude Code CLI — alias, picker row and docs all keep it — but it is never the
  default for planning, review, unblock or any automated task. Use it only when I
  ask for it by name; on this machine the backend is absent, so a Fable request is
  reported as unavailable like any other backend-only tier.

### Resolving IDs

- Resolve pi models from `enabledModels` in `~/.pi/agent/settings.json`; `models-store.json` holds the full registry. Never invent an ID.
- **`claude/*` is the exception: it is not a model pi serves.** Nothing under it resolves through `enabledModels`, so it never appears in the model picker; when `scopeModels` is on, a `claude/…` or `claude/*` entry in that list is how the backend is opted in, and without one a caller-supplied `claude/*` model is refused. It IS valid everywhere a *subagent* or *workflow* model is given — agent frontmatter `model:`, the `Agent` tool's `model` parameter, `subagents.json` overrides, and workflow steps. Never the *session* model: pi's own session machinery needs a registry model.
- **`agy/*` is the same exception**, for the Antigravity CLI: not a pi-served model, never a session model, valid wherever a subagent or workflow model is given; with `scopeModels` on it is opted in the same way, by an exact `agy/neon` entry or `agy/*` in `enabledModels`. The switch that hides it entirely is `"agy": false` in `subagents.json` — this seed carries `true`, so a machine that never set the key is on. A machine that the previous seed switched OFF carries an explicit `false`, and the installer never overwrites it: flip that one by hand.
- **Neither is installed on this machine**, so both are refused rather than retried under another spelling: there is no `claude` CLI, no `agy` CLI, and `subagents.json` carries `"agy": false`. A request naming `claude/*` or `agy/*` is answered by the configured agent type (see above) or reported unavailable — never by a substitute route.
- **Never pass** a bare name (`sonnet`) or a shorthand (`Opus`) as the `model:` value itself, an empty string, or a doubled provider prefix (`fireworks/accounts/fireworks/models/...`).
- **Never request `deepseek/deepseek-v4-pro`.** It is disabled by policy on every machine this config seeds: dropped from `enabledModels` on 2026-10-15 because orchestrators kept reading the workhorse glob and pinning general-purpose agents to it unprompted. Never as a session model, an `Agent`/`SubagentWorkflow` model, an agent frontmatter pin, or a `subagents.json` default. A machine can disable more models by listing them under `never` in the roles file — treat that list the same way, and if a prompt asks for a disabled model, say it is disabled and stop.
- If a requested model is not enabled, say so and stop. Do not pick a lookalike.

### Cost policy — `claude/*` is the expensive tier

- Treat every `claude/*` model as expensive: it bills my Claude subscription, so ration it deliberately.
- **Workhorse** (exploration, implementation, mechanical edits): every ID in `workhorse` in `~/.config/pi-config/model-roles.json`, plus whatever `subagents.json` configures for the `Explore` agent. Named exactly as each file writes it, never as a provider glob (`xiaomi/*`, `deepseek/*`) — the globs also cover the more expensive pro tiers, which is what put v4-pro into subagent spawns.
- **Expensive, planning and review only**: the Claude Code backend where it is installed — `claude/opus`, `claude/sonnet`, `claude/fable` — plus whatever `subagents.json` pins for the `Plan` agent, which is this machine's judgment tier (Neon here, not an Opus model). **Review, planning, verification and unblock work runs on that `Plan` pin at `thinking`/`effort` high** — the pin is where the judgment lives, and the fact that the sink is called judgment is not a reason to spend an Opus model on it; a cheaper expensive tier is for work that does not need one. `claude/fable` is **manual-only**: kept available where the CLI exists, never a default for planning, review, unblock or any automated task.
- **`agy/*` is billed against a Google AI Pro quota rather than per token** — measured in print mode on 1.5.20 and 1.5.22 at 1.04x per token, with 3.11x less quota and 3.22x fewer tokens per run for the system prompt alone — so it is not in the `claude/*` expensive tier and needs no rationing on cost grounds; a run writes a Custom Agent (its `tools:` list restricts what the model is offered), except for structured output, which falls back to an `AGENTS.md` prompt. **None of that route is reachable on this machine**: `subagents.json` carries `"agy": false` and there is no `agy` CLI, so no `agy/*` model is ever passed here. It stays documented because the seed enables it elsewhere.

## Bash tool timeouts — the unit is seconds

- **`timeout` is in seconds.** The harness computes `timeout * 1000` internally, so `timeout: 120000` is ~33 hours, not two minutes. Never pass a millisecond-scale number: values up to ~24.8 days are accepted silently, so a wrong unit produces no error — it just means the command has no real deadline and can hang the session.
- **There is no default timeout.** Omitting `timeout` means the command runs until it finishes; an explicit value is how you get a deadline at all.
- **A detached job never notifies.** `... &` (or `nohup`) hands the process to the shell and ends the question: no completion message exists for a bash job, so a turn that starts one and stops is never woken. Measured on a 2026-11-24 release session: 4 hours of dead wall clock between the turn that backgrounded `gh run watch`/`gate-unit` and the user returning. Only an `Agent` self-delivers a notification; anything else must be held in the turn with a sized `timeout`, or polled by a bounded `while kill -0` loop inside one call.
- **Size it to the command, not to a habit.** ~30 for a grep or a file read, 60 for git or package work, 120–300 for one test file or a typecheck, 900–1800 for a full suite or a cold build. A timeout that fires is a cheap, informative failure; an effectively unbounded one hides the problem and wastes wall-clock.
- **A long run blocks once; it is never polled.** Run it in the foreground with the literal sized to it — `orca-queue pnpm test > "$log" 2>&1; tail -n 120 "$log"` at `timeout: 1800`. If it genuinely must detach, wait in **one** call: `while kill -0 "$pid" 2>/dev/null; do sleep 20; done; tail -n 120 "$log"`. Never issue `sleep N; tail log` as separate turns — each poll re-processes the whole conversation to learn nothing, and a 300 s quantum overshoots the run's real end. Never call `get_subagent_result` to wait; background agents notify on completion.
- **Above ~1800, background it deliberately** and hand back the log path, rather than raising the literal to an unbounded number. A long run is not a reason for a missing deadline.
- **Other Pi tools use other units** (`mcp` timeouts are seconds; some RPC-extension dialog timeouts are milliseconds). Read the tool's own schema rather than generalising from this one.

## Tool selection — codemode batches steps; it does not wrap one

- **A script has to earn itself: two or more tool calls, or real computation over the results** (a loop, a filter, a merge). `const r = await tools.bash({…}); text(r.output)` is strictly worse than the `bash` call it wraps — same content, plus a sandbox hop, ~170 tokens of JavaScript and one more failure mode — and it saves no turn.
- **The wrapper is the failure mode to watch, and it is measurable.** `node scripts/codemode-audit.mjs` over all 818 recorded sessions: 357 `codemode` scripts, 94 of them (26%) wrapping exactly *one* tool call — 83 a lone `tools.bash`, 10 a lone `tools.read`, 1 a lone `tools.edit`. 60 of those 94 came from a single session, which never called `bash` at all and ran 17 wrappers in a row. Re-run the audit rather than trusting this bullet: when it regresses, the shape of the offending session says what the prompt should have said.
- **Plan the batch once, in the first script.** If the step is really "five lookups", put all five in that script (`Promise.allSettled` over them) instead of discovering them one single-call script at a time. Five serialized one-call scripts are five prompts; one five-call script is one.
- **Two in a row is the trigger — the second call, not the first.** The moment your next step is a *second* `read`, `grep`, or `bash` call for the same purpose, stop and write one `codemode` script that does the whole step. Measured over 785 sessions: 1,490 runs of consecutive `read`/`grep` turns holding 5,489 turns, plus 4,154 of 51,640 `bash` calls that ran a python program inline (1,779 via `python3 -c`, 2,375 via heredoc) and 748 more via `node -e`. Every one of those turns re-sends the entire prompt; a single script sends one.
- **A compound shell command is still one `bash` call.** A `;`/`&&` chain, a heredoc, a shell function, a `for` over literal names, an `ssh host 'bash -s' <<'EOF'` script — that is one command, so `bash` carries it. Length is not batching, and wrapping one compound command in a script to look compliant only adds the hop back.
- **Python inside `bash` is banned, not discouraged.** No `python3 -c`, no `python3 - <<'PY'`, no `node -e`, no `jq`/`sed`/`awk` program standing in for logic. If the command needs a loop, a conditional, a parse, or a data structure, it is a `codemode` script. The only exceptions are things the sandbox genuinely cannot do: `pip`/venv work, a real TTY, a process you are deliberately backgrounding, or a tool that must run with real filesystem or network access. 'Quicker to type' is not an exception, and neither is habit.
- **The win is turns, not milliseconds.** From the same transcripts `codemode` averages 207 ms per call against 78 ms for `bash`, so a lone wrapper pays that difference for nothing. What pays is collapsing N calls and N prompts into one call. Do not reach for a script to run one command.
- Use `codemode` when:
  - the step touches several files — `Promise.allSettled` over `tools.read` / `tools.grep` / `tools.write`;
  - the answer is a subset of a large result — `tools.bash` returns up to 1 MiB where the `bash` tool shows you 50 KB, so filter in the script and `text()` only what matters;
  - the result needs a program to be usable — parse it, filter it, join it, reshape it (see the ban above). A command that merely runs is not that; neither is one you chained with `;`;
  - you are polling several agents, endpoints or files at once — settle them all, then `text()` one line each;
  - a value is worth keeping across calls — `store`/`load` beats re-deriving it.
- Keep a plain `bash` call when it really is one command: `git status`, `pnpm tc`, a `curl`, `ls`, one `rg`, a single file read, an `ssh` sweep. A one-command script adds a sandbox and a failure mode for no gain.
- **The sandbox has no Node APIs, filesystem, network or timers.** Reach the outside world through `tools.*` only. A failing call rejects, so wrap independent calls in `Promise.allSettled` and report what settled rather than letting one rejection discard the batch.
- **The Claude Code backend has this too, when its rollout allows it.** `pi-subagents` reads `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` and re-sends it to `claude -p` through `--settings` — the only surface a headless run honours, since neither the process environment nor `~/.claude/settings.json` reaches it — and grants `REPL` in the tool allowlist, without which a restricted agent cancels the feature. It needs Claude Code 2.1.323+, a 5.5-tier model, and an account Anthropic has enabled; while the gate is shut a `claude/*` run silently uses the ordinary tools, so the instructions above still stand for it.

Working in an Orca worktree (`/Users/nathanp/orca/workspaces/orca/**`)? That repository's `AGENTS.md`
carries the fork/PR/verification workflow rules — read them before touching a branch or opening a PR.
