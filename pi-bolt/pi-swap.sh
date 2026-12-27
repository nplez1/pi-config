#!/bin/sh
# pi-swap — make `pi` run Pi-Bolt, or put the real pi back.
#
#   pi-swap.sh apply     `pi` runs pi-bolt, everywhere, until removed
#   pi-swap.sh remove    the real pi again
#   pi-swap.sh status    what `pi` resolves to right now
#
# This is for trialling Pi-Bolt in place of pi. It is deliberately a single
# reversible switch, because the trial is meant to end in either "keep bolt" or
# "revert":
#
#   * `pi` and `pi-bolt` share ~/.pi/agent, so sessions, settings, providers and
#     credentials carry over untouched. Nothing is migrated and nothing is lost
#     either way.
#   * `pi update` becomes `pi-bolt update`, which has the same interface
#     (--self/--extensions/--models/--all/--rollback) over the same shared
#     package list, so package updates keep working. `pi-real update` updates the
#     real install.
#   * The real launcher is preserved as ~/.pi/agent/bin/pi.real and restore is a
#     `mv`, so reverting is exact rather than reconstructed.
#
# Two shims are installed, not one. A fresh login shell resolves `pi` through
# ~/.local/bin, while process trees started by pi or Orca get ~/.pi/agent/bin
# prepended to PATH — shimming only one would leave a way to reach the real pi by
# accident. `pi-real`, or PI_REAL=1, still reaches it deliberately.
set -eu

BOLT_HOME=${PIBOLT_HOME:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
PI_BIN=$HOME/.pi/agent/bin/pi
PI_REAL=$HOME/.pi/agent/bin/pi.real
LOCAL_BIN=$HOME/.local/bin
LOCAL_PI=$LOCAL_BIN/pi
STATE=$BOLT_HOME/.pi-swap-state
MARKER=pi-swap-shim

is_shim() { [ -f "$1" ] && grep -q "$MARKER" "$1" 2>/dev/null; }
# The preserved launcher is the only way back to stock pi, so it is never
# overwritten with something that is not a working script. On 2026-10-24 a failed
# shim generation truncated ~/.pi/agent/bin/pi, and apply() copied that empty file
# over pi.real — leaving `pi-real` broken with nothing to restore from.
plausible_launcher() { [ -s "$1" ] && sh -n "$1" 2>/dev/null; }

shim() {
  # A QUOTED heredoc: nothing inside is expanded, so a backtick in a comment stays
  # a comment. It did not, on 2026-10-24 — an unescaped `pi compile` in one of
  # these lines was *executed* while the shim was being written, and its output
  # landed in ~/.local/bin/pi. Values are substituted afterwards instead.
  cat <<'SHIM'
#!/bin/sh
# __MARKER__ — installed by pi-swap.sh; `pi` runs Pi-Bolt.
# Revert:  __BOLT_HOME__/pi-swap.sh remove
# Bypass:  PI_REAL=1 pi ...          (or use: pi-real)
if [ "${PI_REAL:-0}" = 1 ]; then
  exec "$HOME/.pi/agent/bin/pi.real" "$@"
fi
bolt=$(command -v pi-bolt 2>/dev/null) || {
  echo "pi-swap: pi-bolt is not on PATH. Revert with __BOLT_HOME__/pi-swap.sh remove" >&2
  exit 127
}

# This helper adds the parent project's --skill before a *session* starts. It is
# dispatched at the bottom, never for the maintenance commands below: `compile`
# is not in the helper's pass-through list, so routing it there would hand pi
# compile flags it does not accept.
helper="$HOME/.local/bin/pi-auto-project-skills"

# `update` and `compile` are the two commands that move what is installed, so
# they are also the ones that leave things out of step: a vulnerable dependency, a
# stale bundle over a freshly bumped pi-web-access, and — after a release bump or a
# `compile --off` — no compile record, so the compile set silently falls back to
# everything and dies on an extension Bun cannot compile. after-update.sh puts all
# three back, silently when there is nothing to do, and never changes the exit code.
sync="__BOLT_HOME__/after-update.sh"
case " ${1:-} " in
  " update ")
    case " $* " in
      *" --models "* | *" models "*) exec "$bolt" "$@" ;;
    esac
    "$bolt" "$@"
    rc=$?
    [ -x "$sync" ] && "$sync"
    exit $rc
    ;;
  " compile ")
    case " $* " in
      # A revert, a report, an explicit include set, or an explicit "no exclusions":
      # the caller has said what they want, so pass it straight through.
      *" --off "* | *" --status "* | *" --help "* | *" -h "* | *" --only "* | *" --no-exclude "*)
        exec "$bolt" "$@" ;;
    esac
    # Otherwise add the exclusions this repo maintains — merged with any --exclude
    # the caller gave, because a repeated --exclude replaces rather than adds. A
    # bare `pi compile` then cannot die on the extension Bun refuses to build,
    # whether or not ~/.pi-bolt/compile.json survived the last update.
    if [ -x "$sync" ]; then
      want=$("$sync" --print-exclude 2>/dev/null || true)
      theirs=""
      n=$#
      while [ "$n" -gt 0 ]; do
        a=$1; shift; n=$((n - 1))
        case "$a" in
          --exclude) if [ "$n" -gt 0 ]; then theirs=${theirs:+$theirs,}$1; shift; n=$((n - 1)); fi ;;
          --exclude=*) theirs=${theirs:+$theirs,}${a#--exclude=} ;;
          *) set -- "$@" "$a" ;;
        esac
      done
      [ -n "$theirs" ] && want=$theirs,$want
      [ -n "$want" ] && set -- "$@" --exclude "$want"
    fi
    "$bolt" "$@"
    rc=$?
    [ -x "$sync" ] && "$sync"
    exit $rc
    ;;
esac

# Everything else may be a session: rebuild a stale plugin bundle first, then let
# the helper decorate the invocation and exec, so `pi` stays one process deep.
#
# A plugin edited in this repo — or bumped by an install — does not reach Pi-Bolt
# until its bundle is rebuilt, and the loader only *warns* about that at launch:
# restart, see no change, conclude the edit did nothing. rebuild.sh is ~5 ms when
# nothing is stale, prints only when it rebuilds, and a failure is reported rather
# than blocking the launch — a source broken mid-edit is exactly when pi should
# still start and help fix it.
stale="__BOLT_HOME__/rebuild.sh"
if [ -x "$stale" ]; then
  "$stale" >&2 || echo "pi-swap: bundle rebuild failed; the previous bundle is in use" >&2
fi

# Codemode scripts share a pool of workers across every session in the process,
# in-process subagents included. pi's default of 2 made scripts queue for 60 s and
# then fail. One per core, never fewer than pi's own 2; a value already set wins.
if [ -z "${PI_CODEMODE_MAX_WORKERS:-}" ]; then
  cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null) || cores=2
  case "$cores" in '' | *[!0-9]*) cores=2 ;; esac
  [ "$cores" -ge 2 ] || cores=2
  export PI_CODEMODE_MAX_WORKERS="$cores"
fi

if [ -x "$helper" ]; then
  exec "$helper" "$bolt" "$@"
fi
exec "$bolt" "$@"
SHIM
}

# Write the shim to a path, substituting the two placeholders. sh -n is a cheap
# guard against a body that a future edit broke.
write_shim() {
  tmp="$1.tmp.$$"
  shim | sed "s|__MARKER__|$MARKER|g; s|__BOLT_HOME__|$BOLT_HOME|g" >"$tmp" || {
    rm -f "$tmp"
    echo "pi-swap: could not generate a shim for $1" >&2
    exit 1
  }
  # Empty means `shim` itself failed; invalid means an edit broke it. Either way,
  # leave the existing file alone rather than truncating it.
  if ! plausible_launcher "$tmp"; then
    rm -f "$tmp"
    echo "pi-swap: generated shim is empty or not valid sh — leaving $1 untouched" >&2
    exit 1
  fi
  chmod 755 "$tmp"
  mv "$tmp" "$1"
}

cmd_status() {
  printf '%-28s %s\n' "pi resolves to:" "$(command -v pi || echo '(not found)')"
  if is_shim "$PI_BIN"; then
    printf '%-28s %s\n' "swap:" "APPLIED (~/.pi/agent/bin/pi is the shim)"
  else
    printf '%-28s %s\n' "swap:" "not applied (~/.pi/agent/bin/pi is not the shim)"
  fi
  printf '%-28s %s\n' "real launcher preserved:" "$( [ -f "$PI_REAL" ] && echo "$PI_REAL" || echo 'no — nothing to restore' )"
  printf '%-28s %s\n' "~/.local/bin/pi:" "$( [ -L "$LOCAL_PI" ] && echo "symlink -> $(readlink "$LOCAL_PI")" || { is_shim "$LOCAL_PI" && echo 'shim' || echo 'other/none'; } )"
  printf '%s\n' ""
  printf '%-28s %s\n' "pi --version:" "$(pi --version 2>&1 | head -1)"
  printf '%-28s %s\n' "pi-real --version:" "$( (pi-real --version 2>/dev/null || echo '(not installed)') | head -1)"
  printf '%-28s %s\n' "pi-bolt --version:" "$(pi-bolt --version 2>&1 | head -1)"
}

case "${1:-status}" in
apply)
  command -v pi-bolt >/dev/null 2>&1 || { echo "pi-swap: pi-bolt is not on PATH; nothing to swap in." >&2; exit 1; }

  if [ ! -e "$PI_REAL" ]; then
    if [ ! -e "$PI_BIN" ]; then
      echo "pi-swap: $PI_BIN does not exist — is pi installed?" >&2
      exit 1
    fi
    if ! plausible_launcher "$PI_BIN"; then
      echo "pi-swap: $PI_BIN is empty or not a script — refusing to make it $PI_REAL" >&2
      exit 1
    fi
    # Preserve the real launcher byte-for-byte, mode and all.
    cp -p "$PI_BIN" "$PI_REAL"
    echo "pi-swap: preserved the real launcher as $PI_REAL"
  elif ! is_shim "$PI_BIN"; then
    # pi was updated since we applied: keep the newest launcher as the real one.
    if plausible_launcher "$PI_BIN"; then
      cp -p "$PI_BIN" "$PI_REAL"
      echo "pi-swap: refreshed $PI_REAL from the updated launcher"
    else
      echo "pi-swap: $PI_BIN is not a usable launcher — keeping the existing $PI_REAL" >&2
    fi
  fi

  write_shim "$PI_BIN"

  # A second shim where a fresh login shell looks first. Remember what was there.
  # The symlink is removed rather than written through, so this path keeps working
  # even if a pi update regenerates ~/.pi/agent/bin/pi underneath it.
  if [ -L "$LOCAL_PI" ]; then
    readlink "$LOCAL_PI" >"$STATE"
    echo "pi-swap: recorded the original ~/.local/bin/pi symlink in $STATE"
  fi
  rm -f "$LOCAL_PI"
  mkdir -p "$LOCAL_BIN"
  write_shim "$LOCAL_PI"

  # `pi-real` so the real install stays reachable by name.
  ln -sfn "$PI_REAL" "$LOCAL_BIN/pi-real"

  echo "pi-swap: applied — \`pi\` now runs pi-bolt"
  echo "  revert: $BOLT_HOME/pi-swap.sh remove"
  ;;

remove)
  if is_shim "$PI_BIN"; then
    if [ -f "$PI_REAL" ]; then
      mv "$PI_REAL" "$PI_BIN"
      chmod 755 "$PI_BIN"
      echo "pi-swap: restored $PI_BIN from $PI_REAL"
    else
      echo "pi-swap: no preserved launcher at $PI_REAL; leaving $PI_BIN as it is" >&2
    fi
  else
    # Something already replaced the shim (a pi update, or a manual revert).
    # Restoring the older preserved copy over a newer launcher would be a
    # downgrade, so leave it and only undo the ~/.local/bin side.
    echo "pi-swap: $PI_BIN is not the shim (already reverted or replaced) — leaving it"
  fi

  if [ -f "$STATE" ]; then
    target=$(cat "$STATE")
    rm -f "$LOCAL_PI"
    ln -s "$target" "$LOCAL_PI"
    rm -f "$STATE"
    echo "pi-swap: restored ~/.local/bin/pi -> $target"
  elif is_shim "$LOCAL_PI"; then
    rm -f "$LOCAL_PI"
    echo "pi-swap: removed the ~/.local/bin/pi shim (no original recorded to restore)"
  fi

  rm -f "$LOCAL_BIN/pi-real"
  echo "pi-swap: removed — \`pi\` runs the real pi again"
  ;;

status) cmd_status ;;

*)
  echo "usage: pi-swap.sh [apply|remove|status]" >&2
  exit 2
  ;;
esac
