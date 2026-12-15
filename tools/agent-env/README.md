# pi-agent-env — the login environment, for shells that have no login

`pi`'s `bash` tool runs `bash -c`: non-interactive, non-login, and therefore
reads **no** startup file at all (only `$BASH_ENV`, which is normally unset).
`.zprofile` is zsh's login file besides, so no bash invocation would read it
under any flags. What an agent inherits is the harness's own environment — and
when the harness was launched from an app (Orca, Finder) rather than a terminal,
no zsh ran in that ancestry either.

The symptom is a split personality: `JAVA_HOME`, `P4PORT`, `ANDROID_HOME` and
every `pat` token work in your terminal and are empty on every agent turn —
and the failure reads as a 401 or a broken build, never as a missing shell.

## What this does, and what it refuses to do

One command, run by hand or by `agent-env.sh`:

```sh
pi-agent-env            # capture into ~/.config/pi-config/agent-env.cache.sh
pi-agent-env --print    # to stdout instead
pi-agent-env --check    # compare a fresh capture against the cache; exit 1 on drift
pi-agent-env --all      # write everything the shell has, not just the profile's delta
```

It asks real zsh shells what their environment is, and writes the answer as bash
`export` lines, mode 600, beside the rest of this machine's harness settings.
`.zprofile`, `.zshenv` and `.zshrc` stay the only place a variable is edited.
This tool exists precisely so nobody hand-keeps a second copy in a bash file:
those drift, and the drift is invisible until a 401.

### The property that matters: the cache does not depend on who asked

Every probe runs in a **scrubbed environment** — `HOME`, `USER`, `LOGNAME`,
`TMPDIR`, `SHELL`, `TERM`, and a system `PATH`, nothing else — and the baseline
is the *same shell with startup files disabled* (`zsh -f`, so `.zshenv`,
`.zprofile` and `.zshrc` are all skipped). What is written is the difference
between those two, which is exactly what the profiles add or change.

Both halves of that matter, and the first version had neither:

| Without it | What you get |
|---|---|
| a scrubbed probe | whatever the harness happened to export is frozen into every later shell: Orca's per-pane key, a temp dir, a per-launch token |
| a baseline independent of the caller | a capture run from a terminal writes **nothing** — every profile variable already matches the caller — and the empty cache is newer than every profile, so nothing ever repairs it |

That second one is not hypothetical: this machine sat with a 2-variable cache
against a 49-variable profile, reporting `up to date`, because the old baseline
was `process.env`. Check the property any time — a terminal and a bare
environment must produce the same exports (only the `PATH` append line may
differ, since it depends on the PATH it is appending to):

```sh
diff \
  <(zsh -lc 'pi-agent-env --print' | grep '^export ' | grep -v '^export PATH=') \
  <(env -i HOME="$HOME" PATH=/opt/homebrew/bin:/usr/bin:/bin \
      "$HOME/.local/bin/pi-agent-env" --print | grep '^export ' | grep -v '^export PATH=')
```

Three passes, in order:

| Pass | Reads | Contributes |
|---|---|---|
| reference | `zsh -f` — no startup files | the baseline: the bare shell |
| login | `zsh -lc` — `.zshenv` + `.zprofile` | every variable the profile adds or changes |
| interactive | `zsh -ic` — `.zshenv` + `.zshrc` | only names the login pass did **not** set (nvm, bun, pyenv live there) |

The interactive pass is additive on purpose. On this machine `.zshrc` runs
`jenv init -`, which *clears* `JAVA_HOME`; a pass that could overwrite would let
`.zshrc` undo `.zprofile`. Startup noise is cut at a marker rather than parsed,
and any value carrying an escape sequence is dropped.

### What is deliberately left out

| Left out | Why |
|---|---|
| `PATH` as an assignment | The harness builds its own PATH, with directories a login shell has never heard of (`~/.pi/agent/bin`, Orca's bin). Replacing it breaks the harness reading the cache. Directories the login shell has and the *system* PATH lacks are appended instead — measured against the system PATH, never the harness's, so the list is the same whether pi was launched from a terminal or from an app. Each one is appended only if PATH does not already carry it, so no duplicates accumulate. |
| Empty values | A probe's scrubbed environment means a profile line that interpolates a launcher-only variable now reads empty. Writing that would replace a working inherited value with nothing. |
| `ORCA_*`, `PI_*`, `XPC_*`, `__CF*`, `P9K_*`, `LESS_TERMCAP_*`, `JENV_*`, `LS_COLORS`, `FPATH`, `PWD`, `SHLVL`, `_`, `HOME`, `USER`, `SHELL`, `TERM`, `TMPDIR` | Either a per-launch detail or prompt/pager plumbing that says nothing about the machine. `ORCA_CLI_COMMAND` is the one exception: `~/.zprofile` sets it deliberately, and an agent without it cannot hand work off. |

`.zshrc` is never a *primary* source. It is interactive-only startup, and on a
machine with a prompt framework or `jenv` it actively clears variables and writes
iTerm escape sequences to stdout. Reading it only for names the login pass did
not already have keeps its useful exports and none of its damage.

## How it reaches an agent

`tools/agent-env/agent-env.sh` installs as
`~/.config/pi-config/agent-env.sh`, a shim with no variables of its own. Pi
sources it before every bash-tool command and every `!` command, through one
setting in `~/.pi/agent/settings.json` (seeded from
`dot-pi/agent/settings.json`, so a new machine gets it):

```json
{
  "shellCommandPrefix": "[ -r \"$HOME/.config/pi-config/agent-env.sh\" ] && . \"$HOME/.config/pi-config/agent-env.sh\""
}
```

The shim re-captures when the cache is missing, when its first line is not a
cache version it knows (v1, a truncated write, an emptied file), or when
`.zshenv`, `.zprofile` or `.zshrc` is newer than it — then sources the cache.
Measured on this machine: **~8 ms** for the whole shim with nothing to do,
against ~60 ms for a login zsh and ~650 ms for an interactive one, both of which
would otherwise run before *every* command.

`install.sh` links both files and runs the first capture, so a new machine is
ready from its first agent command; each machine captures its own profile, and
only the tooling travels through `pi-config`. The shim prefers `pi-agent-env` on
`PATH` and falls back to `~/.local/bin/pi-agent-env`, because a harness launched
from an app inherits almost none of a login shell's `PATH`.

`/reload` after changing `settings.json`. Nothing needs restarting after editing
a profile: the next bash command notices and re-captures. A capture that fails
leaves the previous cache in place and touches it, so a broken prompt framework
cannot make every command pay for the retry.

### When an agent still sees nothing

```sh
pi-agent-env --check      # names what is missing, extra or changed
```

`--check` runs a full capture and compares **contents**, not timestamps. That is
the point: a cache that lost 38 of its 40 variables is byte-for-byte plausible,
newer than every profile, and useless — only a content comparison can see it.

## Tests

```sh
node --test tests/agent-env.test.mjs
```

The suite stands a fake zsh in for the real one, so it can assert the
caller-independence directly: a capture run with the profile's own values in
`process.env` must write exactly the same file as one run without them.
