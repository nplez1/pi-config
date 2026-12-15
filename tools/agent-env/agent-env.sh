# Sourced before every agent bash command, via `shellCommandPrefix` in
# ~/.pi/agent/settings.json (seeded from dot-pi/agent/settings.json).
#
# It carries no variables of its own. The environment comes from a capture of
# real zsh shells — a login one (`.zshenv` + `.zprofile`), then an interactive
# one for whatever login did not set (`.zshrc`: nvm, bun, pyenv, editors) — so
# those profile files stay the one place anything is edited.
#
# Why not `. ~/.zprofile` right here: on this machine a login zsh costs ~60 ms
# (antigen, pyenv, brew shellenv) and an interactive one ~650 ms, against ~1.3 ms
# for a flat export file, and this runs before *every* command. It would also put
# zsh syntax on the bash path, which pi's docs warn against for exactly this
# reason.
#
# Why not a hand-kept list of exports: they drift. That is the bug this replaces.
#
# Regenerate by hand with `pi-agent-env`; diagnose with `pi-agent-env --check`.

_pi_cache="${XDG_CONFIG_HOME:-$HOME/.config}/pi-config/agent-env.cache.sh"
_pi_stale=

if [ ! -r "$_pi_cache" ]; then
  _pi_stale=1
else
  # One builtin, no fork: the first line names the cache format. A cache without
  # it is from an older writer, was emptied, or was written before this shim
  # knew about the interactive pass — any of which means "rebuild".
  _pi_first=
  IFS= read -r _pi_first <"$_pi_cache" || :
  case $_pi_first in
    '# pi-agent-env v'*) : ;;
    *) _pi_stale=1 ;;
  esac
fi

# A profile edit is the only other thing that invalidates the cache.
if [ -z "$_pi_stale" ]; then
  for _pi_f in "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc"; do
    if [ -r "$_pi_f" ] && [ "$_pi_f" -nt "$_pi_cache" ]; then
      _pi_stale=1
      break
    fi
  done
fi

if [ -n "$_pi_stale" ]; then
  # PATH is not guaranteed to carry ~/.local/bin: a harness launched from an app
  # inherits almost none of a login shell's PATH, so fall back to the link
  # install.sh placed there rather than trusting `command -v` to find it.
  _pi_tool="$(command -v pi-agent-env 2>/dev/null || :)"
  if [ -z "$_pi_tool" ] && [ -x "$HOME/.local/bin/pi-agent-env" ]; then
    _pi_tool="$HOME/.local/bin/pi-agent-env"
  fi
  if [ -n "$_pi_tool" ]; then
    # A failed capture leaves the previous cache in place; touching it stops a
    # broken prompt framework from making every command pay for the retry again.
    "$_pi_tool" --quiet >/dev/null 2>&1 || { [ -e "$_pi_cache" ] && touch "$_pi_cache"; } || :
  fi
fi

if [ -r "$_pi_cache" ]; then
  . "$_pi_cache"
fi

unset _pi_cache _pi_stale _pi_first _pi_f _pi_tool
