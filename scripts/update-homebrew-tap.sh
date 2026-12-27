#!/usr/bin/env bash
# Updates Formula/relevo.rb in johnny4young/homebrew-tap for a published release.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly REPO_ROOT

usage() {
  cat <<'EOF'
Usage: update-homebrew-tap.sh --version <X.Y.Z> --sha256 <64-hex> [options]

  --version <X.Y.Z>    Release version (required)
  --sha256 <64-hex>    SHA-256 hex digest of herdr-relevo-<version>.tar.gz (required)
  --url <https://...>  Release archive URL (default: GitHub release URL)
  --formula <path>     Formula template path (default: packaging/Formula/relevo.rb)
  --tap <owner/repo>   Tap repository (default: johnny4young/homebrew-tap)
  --repo <owner/repo>  Upstream repository (default: johnny4young/herdr-relevo)
  --branch <name>      Target tap branch (default: main)
EOF
}

version=""
sha256=""
url=""
formula_template="${REPO_ROOT}/packaging/Formula/relevo.rb"
tap_repo="johnny4young/homebrew-tap"
upstream_repo="johnny4young/herdr-relevo"
branch="main"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --version)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --version requires a value" >&2; exit 2; }
      version="$2"
      shift 2
      ;;
    --sha256)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --sha256 requires a value" >&2; exit 2; }
      sha256="$2"
      shift 2
      ;;
    --url)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --url requires a value" >&2; exit 2; }
      url="$2"
      shift 2
      ;;
    --formula)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --formula requires a value" >&2; exit 2; }
      formula_template="$2"
      shift 2
      ;;
    --tap)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --tap requires a value" >&2; exit 2; }
      tap_repo="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --repo requires a value" >&2; exit 2; }
      upstream_repo="$2"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || { echo "update-homebrew-tap.sh: --branch requires a value" >&2; exit 2; }
      branch="$2"
      shift 2
      ;;
    *)
      echo "update-homebrew-tap.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

version="${version#v}"
if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "update-homebrew-tap.sh: invalid --version: ${version}" >&2
  exit 2
fi

sha256="$(printf '%s' "$sha256" | tr '[:upper:]' '[:lower:]')"
if [[ ! "$sha256" =~ ^[0-9a-f]{64}$ ]] || [[ "$sha256" == "0000000000000000000000000000000000000000000000000000000000000000" ]]; then
  echo "update-homebrew-tap.sh: invalid --sha256: ${sha256}" >&2
  exit 2
fi

is_valid_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  case "$1" in
    ./*|../*|*/.|*/..) return 1 ;;
  esac
  return 0
}

if ! is_valid_repo "$upstream_repo" || ! is_valid_repo "$tap_repo"; then
  echo "update-homebrew-tap.sh: invalid repository format" >&2
  exit 2
fi

if [[ -z "$url" ]]; then
  url="https://github.com/${upstream_repo}/releases/download/v${version}/herdr-relevo-${version}.tar.gz"
fi
if [[ ! "$url" =~ ^https://[A-Za-z0-9._~:/?\&=+%-]+$ ]]; then
  echo "update-homebrew-tap.sh: --url must be a valid https:// URL without interpolation or shell/Ruby metacharacters" >&2
  exit 2
fi
if [[ ! -f "$formula_template" ]]; then
  echo "update-homebrew-tap.sh: formula template not found: ${formula_template}" >&2
  exit 1
fi

if [[ -z "${RELEVO_TAP_REMOTE:-}" && -z "${TAP_DEPLOY_KEY:-}" ]]; then
  msg="TAP_DEPLOY_KEY is not set; skipping Homebrew tap update for v${version} (${tap_repo})."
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
  remote="git@github.com:${tap_repo}.git"
fi

tap_dir="${tmp_dir}/tap"
git clone --branch "$branch" --single-branch "$remote" "$tap_dir"

target_formula="${tap_dir}/Formula/relevo.rb"
mkdir -p "${tap_dir}/Formula"
if [[ ! -f "$target_formula" ]]; then
  cp "$formula_template" "$target_formula"
fi

node - "$target_formula" "$url" "$sha256" "$version" <<'NODE'
  const fs = require("node:fs");
  const [file, url, sha, version] = process.argv.slice(2);
  if (!/^https:\/\/[A-Za-z0-9._~:/?&=+%-]+$/.test(url)) {
    throw new Error(`Refusing unsafe formula URL: ${url}`);
  }
  let src = fs.readFileSync(file, "utf8");
  let urlCount = 0;
  let shaCount = 0;
  src = src.replace(/^(\s*url\s+)"[^"]+"/m, (_, p) => { urlCount++; return `${p}"${url}"`; });
  src = src.replace(/^(\s*sha256\s+)"[^"]+"/m, (_, p) => { shaCount++; return `${p}"${sha}"`; });
  if (urlCount !== 1 || shaCount !== 1) {
    throw new Error(`Expected one url and one sha256 stanza in ${file} (got url=${urlCount}, sha256=${shaCount})`);
  }
  if (/^\s*version\s+"[^"]+"/m.test(src)) {
    src = src.replace(/^(\s*version\s+)"[^"]+"/m, `$1"${version}"`);
  } else if (!url.includes(`-${version}.`)) {
    throw new Error(`Formula omits version stanza but URL does not embed -${version}.: ${url}`);
  }
  fs.writeFileSync(file, src);
NODE

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$target_formula" >/dev/null
fi

if git -C "$tap_dir" diff --quiet -- Formula/relevo.rb && [[ -z "$(git -C "$tap_dir" status --porcelain -- Formula/relevo.rb)" ]]; then
  echo "Homebrew tap ${tap_repo} is already at v${version}."
  exit 0
fi

git -C "$tap_dir" config user.name "${GIT_AUTHOR_NAME:-github-actions[bot]}"
git -C "$tap_dir" config user.email "${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
git -C "$tap_dir" add Formula/relevo.rb
git -C "$tap_dir" commit -m "chore(relevo): bump to ${version}"

for attempt in 1 2 3; do
  if git -C "$tap_dir" push origin "HEAD:${branch}"; then
    echo "Updated ${tap_repo} Formula/relevo.rb to v${version}."
    exit 0
  fi
  if [[ "$attempt" -lt 3 ]]; then
    git -C "$tap_dir" pull --rebase origin "$branch"
  fi
done

echo "update-homebrew-tap.sh: failed to push Formula/relevo.rb after 3 attempts" >&2
exit 1
