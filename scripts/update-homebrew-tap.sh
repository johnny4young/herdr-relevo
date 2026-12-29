#!/usr/bin/env bash
# Updates Formula/relevo.rb in johnny4young/homebrew-tap for a published release.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly REPO_ROOT

readonly TAP="johnny4young/homebrew-tap" BRANCH="main"

if [[ $# -ne 2 ]]; then
  echo "Usage: update-homebrew-tap.sh <X.Y.Z> <sha256 of herdr-relevo-X.Y.Z.tar.gz>" >&2
  exit 2
fi
version="$1"
sha256="$2"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "update-homebrew-tap.sh: invalid version: ${version}" >&2
  exit 2
fi
if [[ ! "$sha256" =~ ^[0-9a-f]{64}$ || "$sha256" =~ ^0+$ ]]; then
  echo "update-homebrew-tap.sh: invalid SHA-256: ${sha256}" >&2
  exit 2
fi
url="https://github.com/johnny4young/herdr-relevo/releases/download/v${version}/herdr-relevo-${version}.tar.gz"

if [[ -z "${RELEVO_TAP_REMOTE:-}" && -z "${TAP_DEPLOY_KEY:-}" ]]; then
  msg="TAP_DEPLOY_KEY is not set; skipping Homebrew tap update for v${version} (${TAP})."
  echo "warning: ${msg}" >&2
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    echo "::warning::${msg}"
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      printf '\n> [!WARNING]\n> %s\n' "$msg" >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
  exit 0
fi

umask 077
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/relevo-tap.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT

if [[ -n "${RELEVO_TAP_REMOTE:-}" ]]; then
  remote="${RELEVO_TAP_REMOTE}"
else
  key_file="${tmp_dir}/deploy_key"
  known_hosts="${tmp_dir}/known_hosts"
  printf '%s\n' "${TAP_DEPLOY_KEY}" > "$key_file"
  chmod 600 "$key_file"

  # Pin GitHub's official SSH host keys from the meta API instead of disabling host checks.
  meta_json="${tmp_dir}/github-meta.json"
  curl_args=(-fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 15 --max-time 30)
  if [[ -n "${GH_TOKEN:-}" ]]; then
    curl_cfg="${tmp_dir}/curl.cfg"
    # Keep tokens out of process arguments via a 0600 curl config file.
    printf 'header = "Authorization: Bearer %s"\n' "${GH_TOKEN}" > "$curl_cfg"
    chmod 600 "$curl_cfg"
    curl_args+=(-K "$curl_cfg")
  fi
  curl "${curl_args[@]}" -o "$meta_json" "https://api.github.com/meta"
  node - "$meta_json" "$known_hosts" <<'NODE'
    const fs = require("node:fs");
    const meta = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const keys = Array.isArray(meta.ssh_keys) ? meta.ssh_keys.filter((k) => typeof k === "string" && k.trim()) : [];
    if (keys.length === 0) process.exit(1);
    fs.writeFileSync(process.argv[3], keys.map((k) => `github.com ${k.trim()}\n`).join(""));
NODE
  chmod 600 "$known_hosts"

  printf -v escaped_key '%q' "$key_file"
  printf -v escaped_known_hosts '%q' "$known_hosts"
  export GIT_SSH_COMMAND="ssh -i ${escaped_key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${escaped_known_hosts}"
  remote="git@github.com:${TAP}.git"
fi

tap_dir="${tmp_dir}/tap"
git clone --branch "$BRANCH" --single-branch "$remote" "$tap_dir"

target_formula="${tap_dir}/Formula/relevo.rb"
mkdir -p "${tap_dir}/Formula"
if [[ -f "$target_formula" ]]; then
  current="$(sed -n 's/^ *url ".*-\([0-9.]*\)\.tar\.gz".*/\1/p' "$target_formula")"
  if [[ "$(printf '%s\n' "$current" "$version" | sort -V | tail -n 1)" != "$version" ]]; then
    echo "Homebrew tap ${TAP} has v${current}, newer than v${version}: left as it is."
    exit 0
  fi
fi
cp "${REPO_ROOT}/packaging/Formula/relevo.rb" "$target_formula"

node - "$target_formula" "$url" "$sha256" <<'NODE'
  const fs = require("node:fs");
  const [file, url, sha] = process.argv.slice(2);
  let src = fs.readFileSync(file, "utf8");
  for (const [stanza, value] of [["url", url], ["sha256", sha]]) {
    const line = new RegExp(`^(\\s*${stanza}\\s+)"[^"]+"`, "m");
    if (!line.test(src)) throw new Error(`${file} has no ${stanza}`);
    src = src.replace(line, `$1"${value}"`);
  }
  fs.writeFileSync(file, src);
NODE

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$target_formula" >/dev/null
fi

if [[ -z "$(git -C "$tap_dir" status --porcelain -- Formula/relevo.rb)" ]]; then
  echo "Homebrew tap ${TAP} is already at v${version}."
  exit 0
fi

git -C "$tap_dir" config user.name "${GIT_AUTHOR_NAME:-github-actions[bot]}"
git -C "$tap_dir" config user.email "${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
git -C "$tap_dir" add Formula/relevo.rb
git -C "$tap_dir" commit -m "chore(relevo): bump to ${version}"

for attempt in 1 2 3; do
  if git -C "$tap_dir" push origin "HEAD:${BRANCH}"; then
    echo "Updated ${TAP} Formula/relevo.rb to v${version}."
    exit 0
  fi
  if [[ "$attempt" -lt 3 ]]; then
    git -C "$tap_dir" pull --rebase origin "$BRANCH"
  fi
done

echo "update-homebrew-tap.sh: failed to push Formula/relevo.rb after 3 attempts" >&2
exit 1
