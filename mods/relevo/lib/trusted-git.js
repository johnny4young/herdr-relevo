// Git in a folder an agent can write to. It can rewrite a worktree's `.git` file and every script in it, so this finds
// the worktree's git folder, proves its repository lists it, and refuses a config command the worktree itself holds.
// A mod can't import from another mod's folder: Spaces and Files link to this file, and the installer copies it there.
// In the script, @{ stands for the shell's own brace.
const SCRIPT = String.raw`
tree=$1 base=$2 repos=$3; shift 3; unset CDPATH; cd -P . ; here=$PWD nl='
'
# No process of their own: the sidebar runs this often.
text() { got=; while IFS= read -r l || [ -n "$l" ]; do got=$got$l$nl; done < "$1"; got=@{got%"$nl"}; }
real() { cd -P "$1" 2>/dev/null && got=$PWD && cd -P "$here"; }
no() { echo "$1" >&2; exit 97; }
odd="This folder's .git does not match its repository"
n=$(( @{GIT_CONFIG_COUNT:-0} ))
conf() { export "GIT_CONFIG_KEY_$n=$1" "GIT_CONFIG_VALUE_$n=$2"; n=$((n + 1)); export GIT_CONFIG_COUNT=$n; }
conf core.hooksPath /dev/null; conf core.fsmonitor false; conf diff.autoRefreshIndex false
conf submodule.recurse false; conf status.submoduleSummary false; conf log.showSignature false
# Nothing here can answer an editor or read a pager.
export GIT_OPTIONAL_LOCKS=0 GIT_EDITOR=: GIT_SEQUENCE_EDITOR=: GIT_PAGER=cat
# A folder's git folder (x) and its repository's (c).
at() {
  if [ -d "$1/.git" ]; then x=$1/.git; elif [ ! -e "$1/.git" ]; then x=$1
  else text "$1/.git"; case $got in 'gitdir: /'*) x=@{got#gitdir: };; 'gitdir: '*) x=$1/@{got#gitdir: };; *) return 1;; esac; fi
  real "$x" && x=$got && [ -e "$x/HEAD" ] || return 1
  c=$x; [ ! -f "$x/commondir" ] || { text "$x/commondir"; case $got in /*) ;; *) got=$x/$got;; esac; real "$got" && c=$got; }
}
# The repository lists this worktree, at this folder.
listed() { case @{x#"$c"/worktrees/} in */*) return 1;; esac; text "$x/gitdir"; case $got in /*) ;; *) got=$x/$got;; esac; [ "@{got%/.git}" -ef "$t" ]; }
# Another repository lists this folder as its worktree: the folder is no clone of its own, whatever its .git says now.
claimed() {
  p=$t; while p=@{p%/*}; [ -n "$p" ]; do [ ! -d "$p/.git" ] || repos=$repos$nl$p/.git; done
  IFS=$nl; for r in $repos; do [ "$r" = "$c" ] || for f in "$r"/worktrees/*/gitdir; do
    [ -f "$f" ] || continue
    text "$f"; case $got in /*) ;; *) got=@{f%/gitdir}/$got;; esac
    [ ! "@{got%/.git}" -ef "$t" ] || return 0
  done; done
  return 1
}
under() { case $1/ in "$2"/*) ;; *) return 1;; esac; }
temp() { case $1/ in /tmp/*|/private/tmp/*|/var/tmp/*|/private/var/tmp/*|/var/folders/*|/private/var/folders/*) ;; *) return 1;; esac; }
# Where agents write: their worktrees, the temporary folders and their reports. A worktree's repository is never there.
planted() {
  real "$HOME"; h=$got; runs=$h/.herdr/worktrees
  if under "$c" "$runs" || under "$c" "$h/.config/herdr-app/relevo-workflow"; then return 0; fi
  if temp "$c" && ! under "$c" "$h" && { under "$t" "$h" || ! temp "$t"; }; then return 0; fi
  if [ "$x" = "$c" ] && under "$t" "$runs"; then case $c in */modules/*) ;; *) return 0;; esac; fi
  got= p=$c; while p=@{p%/*}; [ -n "$p" ]; do [ ! -f "$p/.git" ] || text "$p/.git"; case $got in */worktrees/*) return 0;; esac; done
  return 1
}
# A command Relevo can tell is not the worktree's: one program, by absolute path outside it or found on PATH, then
# plain words or absolute paths. Anything a shell would have to read is refused, as are programs that run another.
# Found on PATH, outside the worktree, before any folder named relative to where git runs.
onpath() {
  IFS=:; for d in $PATH; do case $d in /*) ;; *) return 1;; esac; [ ! -f "$d/$1" ] || [ ! -x "$d/$1" ] || { ! under "$d" "$t"; return; }; done; return 1
}
plain() {
  v=$1 helper=$2 bang=
  case $v in '"/'*|"'/"*) q=@{v%"@{v#?}"} v=@{v#?}; w=@{v%%"$q"*}; case $w in *' '*|"$v") return 1;; esac; v=$w@{v#*"$q"};; esac
  [ -z "$helper" ] || case $v in '!'*) v=@{v#!} bang=1;; esac
  case $v in '') return 0;; *[![:alnum:]_./%:=@+,~\ -]*) return 1;; esac
  IFS=' '; set -- $v; w=$1; shift
  case $w in '~/'*) w=$h/@{w#??};; esac
  case $w in
    */../*|*/..|*/./*) return 1;;
    /*) ! under "$w" "$t" || return 1;;
    */*|'~'*|*=*) return 1;;
    *) [ -n "$helper$bang" ] && [ -z "$bang" ] || onpath "$w" || return 1;;
  esac
  case @{w##*/} in
    sh|bash|dash|zsh|ksh|fish|csh|tcsh|node|nodejs|deno|bun|tsx|perl|ruby|php|java|osascript|env|exec|command|nice|nohup|xargs|sudo|doas|git|npx|npm|pnpm|yarn|bunx|make|gmake|just|uv|uvx|poetry|pipx|bundle|rake) return 1;;
    # A module by name, as nbstripout installs itself.
    python|python[23]*) [ "$1" = -m ] && case $2 in ''|*[!a-z0-9_.]*) false;; esac || return 1; shift 2;;
  esac
  for w; do
    case $w in '~/'*) w=$h/@{w#??};; -*=*) w=@{w#*=}; case $w in '~'*) return 1;; esac;; esac
    case $w in ..|../*|*/../*|*/..) return 1;; /*) ! under "$w" "$t" || return 1;; */*|'~'*) return 1;; esac
  done
}
if [ -n "$GIT_DIR" ]; then x=$GIT_DIR t=$GIT_WORK_TREE
else
  # A worktree not made yet, or gone: the repository answers for it.
  absent=; [ -z "$tree" ] || [ -e "$tree" ] || absent=1
  if [ -n "$absent" ]; then t=$here
  elif [ -n "$tree" ]; then real "$tree"; t=$got base=$here
  else
    conf safe.bareRepository explicit; t=$here
    while [ ! -f "$t/.git" ] && [ ! -e "$t/.git/HEAD" ]; do [ -n "$t" ] || exec "$@"; t=@{t%/*}; done
  fi
  at "$t" || no "$odd"
  if [ -n "$base" ]; then own=$x of=$c; at "$base" && [ "$c" = "$of" ] || no "$odd"; x=$own; elif claimed || planted; then no "$odd"; fi
  if [ -d "$t/.git" ]; then [ -n "$absent" ] || exec "$@"
  elif [ -n "$absent" ] && [ ! -e "$t/.git" ]; then :
  elif [ "$x" != "$c" ]; then listed || no "$odd"
  elif [ "$(git config -f "$x/config" --bool core.bare)" = true ]; then [ -n "$absent" ] || { echo 'fatal: this operation must be run in a work tree' >&2; exit 128; }
  elif under "$x" "$t" || [ "@{x##*/}" = .git ]; then no "$odd"; fi
  # Git itself decides about another user's repository.
  if [ -z "$absent" ] && { [ ! -O "$x" ] || [ ! -O "$c" ]; }; then exec "$@"; fi
  [ -z "$absent" ] || t=$tree
  [ -n "$tree" ] || export GIT_DIR="$x" GIT_WORK_TREE="$t"
fi
found=$(git --git-dir="$x" config --get-regexp '^(filter\..*\.(clean|smudge|process)|core\.(sshcommand|askpass|gitproxy)|credential\.(.*\.)?helper|diff\.(.*\.)?(command|textconv|external)|merge\..*\.driver|hook\..*\.command|gpg\.(.*\.)?program|gpg\.ssh\.defaultkeycommand|remote\..*\.(uploadpack|receivepack))$')
[ $? -le 1 ] || no "Could not read this repository's git config"
set -f; h=@{HOME:-/nonexistent}; real "$h" && h=$got; IFS=$nl
for line in $found; do
  key=$line value= helper=
  for k in clean smudge process sshcommand askpass gitproxy helper command textconv external driver program defaultkeycommand uploadpack receivepack; do
    case $line in *".$k "*) key=@{line%%".$k "*}.$k value=@{line#*".$k "}; break;; esac
  done
  case $key in *.helper) helper=1;; esac
  plain "$value" $helper && continue
  # Left off like the hooks folder; a filter left off would commit something else, so that stops here.
  IFS=$nl; case $key in hook.*.command) conf "@{key%.command}.enabled" false;; *) no "Relevo can't tell that $key ($value) is not a program of the worktree. Give it one program, by absolute path or on PATH, and absolute paths for its files";; esac
done
# Looking inside a submodule starts git there, on a .git file of the worktree.
case "$1 $2" in 'git status'|'git diff') did=$2; shift 2; set -- git "$did" --ignore-submodules=dirty "$@";; esac
export PYTHONSAFEPATH=1
exec "$@"
`.replaceAll("@{", "${");

// The command and arguments to give `exec`. It runs in the folder exec is given, which is the worktree, whose repository
// is `base`'s when that is known; with `tree` it runs in the repository and works on that worktree. With neither, a
// folder with a `.git` of its own is a clone unless one of `repos`, the git folders of the repositories seen, lists it.
export const trusted = (command, { tree = "", base = "", repos = [] } = {}) => ["sh", ["-c", SCRIPT, "sh", tree, base, (repos ?? []).join("\n"), ...command]];
// Shared state: the git folders seen on each machine ("" is this one), the newest last.
export const REPOS = "relevo.git.repos";
export const withRepo = (all, on, dir) => {
  const mine = all?.[on ?? ""] ?? [];
  return mine.includes(dir) ? null : { ...all, [on ?? ""]: [...mine, dir].slice(-60) };
};
// Why the folder could not be trusted, in one line; null when it was.
export const refusal = (r) => (r?.code === 97 ? r.stderr.trim().split("\n").pop() : null);
