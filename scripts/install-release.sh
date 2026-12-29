#!/bin/sh
# Downloads, SHA-256-verifies, and runs a Relevo GitHub release without cloning the repo.
set -eu

usage() {
  cat <<'EOF'
Usage: install-release.sh [install|doctor|smoke|uninstall] [options]

  --version <vX.Y.Z>   Install a specific release (default: latest)
  --repo <owner/repo>  GitHub repository (default: johnny4young/herdr-relevo)
  --skip-doctor        Skip running doctor after install
  --root <dir>         Herdr app folder (forwarded to relevo.mjs)
  --dry-run            Preview changes without writing (forwarded)
  --only <panels>      Panels to enable (forwarded)
  --allow-downgrade    Allow installing an older release (forwarded)
EOF
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "install-release.sh: needs sha256sum or shasum" >&2
    return 1
  fi
}

require_version() {
  if [ -z "$1" ]; then
    echo "install-release.sh: --version requires a value" >&2
    exit 2
  fi
}

cleanup() {
  trap - EXIT HUP INT TERM
  if [ -n "${tmp_dir:-}" ]; then
    rm -rf "$tmp_dir"
    tmp_dir=""
  fi
}

main() {
  cmd="install"
  version=""
  repo="johnny4young/herdr-relevo"
  skip_doctor=0
  dry_run=0
  root_dir=""
  tmp_dir=""

  if [ "$#" -gt 0 ]; then
    case "$1" in
      -h|--help|help)
        usage
        exit 0
        ;;
      install|doctor|smoke|uninstall)
        cmd=$1
        shift
        ;;
    esac
  fi

  # Rotate untouched arguments back into "$@" to preserve whitespace without arrays.
  count=$#
  i=0
  while [ "$i" -lt "$count" ]; do
    arg=$1
    shift
    i=$((i + 1))
    case "$arg" in
      -h|--help)
        usage
        exit 0
        ;;
      --version)
        if [ "$i" -ge "$count" ]; then
          echo "install-release.sh: --version requires a value" >&2
          exit 2
        fi
        version=$1
        shift
        i=$((i + 1))
        require_version "$version"
        ;;
      --version=*)
        version=${arg#--version=}
        require_version "$version"
        ;;
      --repo)
        if [ "$i" -ge "$count" ]; then
          echo "install-release.sh: --repo requires a value" >&2
          exit 2
        fi
        repo=$1
        shift
        i=$((i + 1))
        ;;
      --repo=*)
        repo=${arg#--repo=}
        ;;
      --skip-doctor)
        skip_doctor=1
        ;;
      --dry-run)
        dry_run=1
        set -- "$@" "$arg"
        ;;
      --root)
        if [ "$i" -ge "$count" ]; then
          echo "install-release.sh: --root requires a value" >&2
          exit 2
        fi
        root_dir=$1
        shift
        i=$((i + 1))
        if [ -z "$root_dir" ]; then
          echo "install-release.sh: --root requires a value" >&2
          exit 2
        fi
        set -- "$@" "--root" "$root_dir"
        ;;
      --root=*)
        root_dir=${arg#--root=}
        if [ -z "$root_dir" ]; then
          echo "install-release.sh: --root requires a value" >&2
          exit 2
        fi
        set -- "$@" "--root" "$root_dir"
        ;;
      *)
        set -- "$@" "$arg"
        ;;
    esac
  done

  for tool in node tar curl; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "install-release.sh: needs $tool on PATH" >&2
      exit 1
    fi
  done
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "install-release.sh: needs sha256sum or shasum on PATH" >&2
    exit 1
  fi

  if ! printf '%s\n' "$repo" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
    echo "install-release.sh: invalid --repo value: $repo" >&2
    exit 2
  fi
  case "$repo" in
    ./*|../*|*/.|*/..)
      echo "install-release.sh: invalid --repo value: $repo" >&2
      exit 2
      ;;
  esac

  base_url=${RELEVO_RELEASE_BASE_URL:-https://github.com}
  base_url=${base_url%/}
  use_https=1
  if printf '%s\n' "$base_url" | grep -Eq '^https://[^[:space:]]+$'; then
    use_https=1
  elif printf '%s\n' "$base_url" | grep -Eq '^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/[^[:space:]@]*)?$'; then
    use_https=0
  else
    echo "install-release.sh: refusing non-HTTPS release base URL: $base_url" >&2
    exit 1
  fi

  tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/relevo-release.XXXXXX")
  trap 'cleanup' EXIT
  trap 'cleanup; exit 129' HUP
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM

  if [ -z "$version" ]; then
    hdr_file="$tmp_dir/latest.headers"
    if [ "$use_https" -eq 1 ]; then
      curl -sS --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 \
        -o /dev/null -D "$hdr_file" "${base_url}/${repo}/releases/latest"
    else
      curl -sS --connect-timeout 15 --max-time 30 \
        -o /dev/null -D "$hdr_file" "${base_url}/${repo}/releases/latest"
    fi
    location=$(sed -n 's/^[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*//p' "$hdr_file" | head -n 1 | tr -d '\r')
    if [ -z "$location" ]; then
      echo "install-release.sh: could not resolve latest release for ${repo}" >&2
      exit 1
    fi
    if [ "$use_https" -eq 1 ]; then
      case "$location" in
        https://*|/*) ;;
        *)
          echo "install-release.sh: refusing non-HTTPS redirect: $location" >&2
          exit 1
          ;;
      esac
    fi
    version=$(printf '%s' "$location" | sed -n 's#.*/releases/tag/v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p')
    if [ -z "$version" ]; then
      echo "install-release.sh: latest release redirect did not point to a stable vX.Y.Z tag: $location" >&2
      exit 1
    fi
  fi

  version=${version#v}
  if ! printf '%s' "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
    echo "install-release.sh: invalid release version: $version" >&2
    exit 2
  fi

  tag="v${version}"
  expected_root="herdr-relevo-${version}"
  archive_name="${expected_root}.tar.gz"
  sums_url="${base_url}/${repo}/releases/download/${tag}/SHA256SUMS.txt"
  archive_url="${base_url}/${repo}/releases/download/${tag}/${archive_name}"
  sums_path="${tmp_dir}/SHA256SUMS.txt"
  archive_path="${tmp_dir}/${archive_name}"

  if [ "$use_https" -eq 1 ]; then
    curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 \
      --connect-timeout 15 --max-time 60 -o "$sums_path" "$sums_url"
    curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 \
      --connect-timeout 15 --max-time 180 -o "$archive_path" "$archive_url"
  else
    curl -fsSL --max-redirs 5 --connect-timeout 15 --max-time 60 -o "$sums_path" "$sums_url"
    curl -fsSL --max-redirs 5 --connect-timeout 15 --max-time 180 -o "$archive_path" "$archive_url"
  fi

  if [ ! -s "$sums_path" ] || [ ! -s "$archive_path" ]; then
    echo "install-release.sh: downloaded release files are empty" >&2
    exit 1
  fi

  expected_sha=""
  match_count=0
  while IFS= read -r line || [ -n "$line" ]; do
    clean_line=$(printf '%s' "$line" | tr -d '\r')
    [ -z "$clean_line" ] && continue
    if ! printf '%s\n' "$clean_line" | grep -Eq '^[0-9a-fA-F]{64} [ *][^/\\]+$'; then
      echo "install-release.sh: malformed SHA256SUMS.txt entry: $clean_line" >&2
      exit 1
    fi
    entry_sha=$(printf '%s' "$clean_line" | awk '{print $1}' | tr 'A-F' 'a-f')
    entry_name=${clean_line#??????????????????????????????????????????????????????????????????}
    if [ "$entry_name" = "$archive_name" ]; then
      expected_sha=$entry_sha
      match_count=$((match_count + 1))
    fi
  done < "$sums_path"

  if [ "$match_count" -ne 1 ] || [ -z "$expected_sha" ]; then
    echo "install-release.sh: SHA256SUMS.txt must contain exactly one entry for ${archive_name} (found ${match_count})" >&2
    exit 1
  fi
  if [ "$expected_sha" = "0000000000000000000000000000000000000000000000000000000000000000" ]; then
    echo "install-release.sh: refusing placeholder all-zero SHA-256" >&2
    exit 1
  fi

  actual_sha=$(sha256_file "$archive_path" | tr 'A-F' 'a-f')
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "install-release.sh: SHA-256 mismatch for ${archive_name}: expected ${expected_sha}, got ${actual_sha}" >&2
    exit 1
  fi

  tv_file="${tmp_dir}/tar-verbose.txt"
  tz_file="${tmp_dir}/tar-names.txt"
  tar -tvzf "$archive_path" > "$tv_file"
  tar -tzf "$archive_path" > "$tz_file"

  if [ ! -s "$tv_file" ] || [ ! -s "$tz_file" ]; then
    echo "install-release.sh: archive listing is empty" >&2
    exit 1
  fi
  tv_count=$(wc -l < "$tv_file" | tr -d ' ')
  tz_count=$(wc -l < "$tz_file" | tr -d ' ')
  if [ "$tv_count" -ne "$tz_count" ]; then
    echo "install-release.sh: archive listing mismatch (${tv_count} vs ${tz_count})" >&2
    exit 1
  fi
  if grep -qvE '^[-d]' "$tv_file"; then
    echo "install-release.sh: archive contains unsupported entry types (symlinks, hard links, or special files)" >&2
    exit 1
  fi

  while IFS= read -r entry; do
    case "$entry" in
      ""|/*|*\\*|*//*|.|..|./*|../*|*/.|*/..|*/./*|*/../*)
        echo "install-release.sh: unsafe archive entry: $entry" >&2
        exit 1
        ;;
      "$expected_root"|"$expected_root/"*)
        ;;
      *)
        echo "install-release.sh: unexpected archive entry outside ${expected_root}/: $entry" >&2
        exit 1
        ;;
    esac
  done < "$tz_file"

  extract_dir="${tmp_dir}/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive_path" -C "$extract_dir"
  extracted="${extract_dir}/${expected_root}"
  if [ ! -d "$extracted" ] || [ -L "$extracted" ]; then
    echo "install-release.sh: extracted directory missing: ${expected_root}" >&2
    exit 1
  fi
  if [ ! -f "${extracted}/VERSION" ] || [ -L "${extracted}/VERSION" ]; then
    echo "install-release.sh: extracted archive is missing VERSION" >&2
    exit 1
  fi
  actual_version=$(tr -d '\r\n' < "${extracted}/VERSION")
  if [ "$actual_version" != "$version" ]; then
    echo "install-release.sh: VERSION mismatch: expected ${version}, got ${actual_version}" >&2
    exit 1
  fi

  if [ "$cmd" = "install" ]; then
    node "${extracted}/scripts/relevo.mjs" install "$@"
    if [ "$dry_run" -eq 0 ] && [ "$skip_doctor" -eq 0 ]; then
      if [ -n "$root_dir" ]; then
        set -- doctor --root "$root_dir"
      else
        set -- doctor
      fi
      if ! node "${extracted}/scripts/relevo.mjs" "$@"; then
        echo "Relevo ${version} is installed; doctor found items to finish."
      fi
    fi
  else
    status=0
    node "${extracted}/scripts/relevo.mjs" "$cmd" "$@" || status=$?
    exit "$status"
  fi
}

main "$@"
