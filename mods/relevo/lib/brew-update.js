// A newer Relevo that Homebrew left on this computer, which it can't copy into Herdr's folder itself.
import { newer } from "./settings.js";

export const BREW_UPGRADE = "brew upgrade johnny4young/tap/relevo";
export const RECORD_FILE = "relevo-install/brew-update";

// sh -c INSTALL_SCRIPT sh <relevo> <app home> <version>. One process does it all, since the install reloads the mod that
// asked. The folder is a lock: the copies that start mid-install find the old version too.
export const INSTALL_SCRIPT = `trap '' HUP
dir="$2/relevo-install"; lock="$dir/brew-update.lock"
find "$lock" -maxdepth 0 -mmin +10 -exec rmdir {} \\; 2>/dev/null
mkdir "$lock" 2>/dev/null || exit 0
trap 'rmdir "$lock"' EXIT
out=$("$1" install --root "$2" 2>&1 </dev/null); code=$?
tmp=$(mktemp "$dir/.brew-update.XXXXXX") || exit 1
printf '%s %s\\n%s\\n' "$3" "$code" "$out" >"$tmp" && mv -f "$tmp" "$dir/brew-update"`;

// The last install: "<version> <exit code>[ told]", then what it printed.
export function parseRecord(text) {
  const [, version, code, told] = /^(\d+\.\d+\.\d+) (\d+)( told)?$/m.exec(String(text ?? "").split("\n")[0]) ?? [];
  if (!version) return null;
  const lines = text.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
  return { version, ok: code === "0", told: Boolean(told), error: code === "0" ? null : (lines.at(-1) ?? `exit ${code}`).replace(/^relevo: /, ""),
    kept: lines.filter((l) => /^keep\s/.test(l)).length };
}
export const toldRecord = (text) => text.replace(/^(\S+ \d+)$/m, "$1 told");

// `version`: the one in the Homebrew that installed Relevo here.
export function pendingUpdate({ manifest, version, record }) {
  if (!newer(version, manifest?.version)) return null;
  const tried = record?.version === version;
  return { version, bin: `${manifest.homebrew}/opt/relevo/bin/relevo`, tried, error: tried ? record.error : null };
}
