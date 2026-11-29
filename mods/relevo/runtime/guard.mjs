import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDir, stateDir } from './store.mjs';

export const GUARDED_BINS = ['hc', 'herdr-core', 'pkill', 'killall'];

// POSIX sh shim placed first on a run agent's PATH to prevent accidental commands from stopping the live Herdr session.
export const GUARD_SCRIPT = `#!/bin/sh
me=\${0##*/}
case "$0" in */*) here=$(cd "\${0%/*}" 2>/dev/null && pwd -P) ;; *) here=$(pwd -P) ;; esac
own=\${HERDR_GUARD_SESSION:-default}

refuse() {
  echo "Relevo guard refused: $1" >&2
  echo "Run agents cannot stop, restart, or replace the live Herdr session ($own)." >&2
  echo "Use a throwaway session on the same command: HC_SESSION=<throwaway> hc ..." >&2
  exit 77
}

protected() {
  case "\${1:-default}" in "$own"|default) return 0 ;; esac
  return 1
}

hc_check() {
  cmd= sub= target=\${HC_SESSION:-default} take=
  for a in "$@"; do
    if [ -n "$take" ]; then
      [ "$take" = session ] && target=$a
      take=
      continue
    fi
    case "$a" in
      -h|--help) return 0 ;;
      help) [ -z "$cmd" ] && return 0 ;;
      --session=*) target=\${a#--session=} ;;
      -s=*) target=\${a#-s=} ;;
      -s|--session) take=session ;;
      -s?*) target=\${a#-s} ;;
      --on|--socket|--config) take=other ;;
      -*) ;;
      *) if [ -z "$cmd" ]; then cmd=$a; elif [ -z "$sub" ]; then sub=$a; fi ;;
    esac
  done
  case "$cmd" in
    server)
      case "$sub" in stop|restart)
        protected "$target" && refuse "'$me server $sub' would $sub live session '$target'" ;;
      esac ;;
    update) refuse "'$me update' replaces the shared herdr-core binary" ;;
    serve|hold)
      protected "$target" && refuse "'$me $cmd' would collide with live session '$target'" ;;
  esac
  return 0
}

kill_check() {
  for a in "$@"; do
    case "$a" in
      hc|herdr|*herdr-core*|*herdr-app*|*hc-serve*|*hc-hold*|*"hc serve"*|*"hc hold"*|*relevo-workflow*|*"runtime/cli.mjs"*)
        refuse "'$me $a' would terminate the live Herdr or Relevo runtime" ;;
    esac
  done
  return 0
}

case "$me" in
  hc|herdr-core) hc_check "$@" ;;
  pkill|killall) kill_check "$@" ;;
esac

real=
rest=$PATH
while [ -n "$rest" ]; do
  d=\${rest%%:*}
  case "$rest" in *:*) rest=\${rest#*:} ;; *) rest= ;; esac
  [ -n "$d" ] || d=.
  [ "$(cd "$d" 2>/dev/null && pwd -P)" = "$here" ] && continue
  if [ -f "$d/$me" ] && [ -x "$d/$me" ]; then real="$d/$me"; break; fi
done
if [ -z "$real" ]; then
  for d in "$HOME/.local/bin" "/opt/homebrew/bin" "/usr/local/bin" "/usr/bin" "/bin"; do
    [ "$(cd "$d" 2>/dev/null && pwd -P)" = "$here" ] && continue
    if [ -f "$d/$me" ] && [ -x "$d/$me" ]; then real="$d/$me"; break; fi
  done
fi
[ -n "$real" ] || { echo "$me: command not found" >&2; exit 127; }
exec "$real" "$@"
`;

export const guardDir = (home) => path.join(stateDir(home), 'guard', 'bin');

export function ensureGuardDir(home) {
  const dir = privateDir(guardDir(home));
  const main = path.join(dir, 'guard.sh');
  let same = false;
  try { same = fs.readFileSync(main, 'utf8') === GUARD_SCRIPT && (fs.statSync(main).mode & 0o111) !== 0; } catch { /* write it */ }
  if (!same) {
    const tmp = `${main}.${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, GUARD_SCRIPT, { mode: 0o755, flag: 'wx' });
      fs.renameSync(tmp, main);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }
  for (const name of GUARDED_BINS) {
    const link = path.join(dir, name);
    try {
      if (fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === 'guard.sh') continue;
    } catch { /* missing */ }
    const tmpLink = `${link}.${randomUUID()}`;
    try {
      fs.symlinkSync('guard.sh', tmpLink);
      fs.renameSync(tmpLink, link);
    } catch (error) {
      fs.rmSync(tmpLink, { force: true });
      throw error;
    }
  }
  return dir;
}

export function safeGuardDir(home) {
  try { return ensureGuardDir(home); } catch { return null; }
}
