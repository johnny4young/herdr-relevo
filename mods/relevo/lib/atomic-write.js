// Shared atomic text write for Herdr mod `exec("sh", atomicWriteArgv(path, text))` calls.
// Refuses symlink targets and a symlinked immediate parent folder, writes a 0600 sibling temp file, then renames.
export const ATOMIC_WRITE_SCRIPT = 'umask 077; '
  + 'd=$(dirname -- "$1"); '
  + '[ ! -L "$1" ] && [ ! -d "$1" ] || exit 1; '
  + 'mkdir -p -- "$d" || exit 1; '
  + '[ ! -L "$d" ] && [ -d "$d" ] || exit 1; '
  + 'tmp=$(mktemp "$d/.tmp.XXXXXX") || exit 1; '
  + 'printf "%s" "$2" > "$tmp" && chmod 600 "$tmp" && [ ! -L "$1" ] && [ ! -d "$1" ] && mv -f -- "$tmp" "$1" || { rm -f -- "$tmp"; exit 1; }';

export const atomicWriteArgv = (filePath, text) => ["-c", ATOMIC_WRITE_SCRIPT, "sh", filePath, text];
