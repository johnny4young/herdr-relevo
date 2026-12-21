// Parses `git status --porcelain=v2 --branch`: branch name, ahead/behind counts and changed file count in one call.
export function parsePorcelainV2(stdout) {
  let branch = null, ahead = 0, behind = 0, changed = 0;
  for (const line of String(stdout ?? "").split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      branch = head && head !== "(detached)" ? head : null;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) { ahead = Number(m[1]) || 0; behind = Number(m[2]) || 0; }
    } else if (!line.startsWith("#")) {
      changed += 1;
    }
  }
  return { branch, ahead, behind, changed };
}
