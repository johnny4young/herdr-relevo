#!/usr/bin/env bash
# Publishes the files in dist/ as a tag's GitHub release and prints the archive's published SHA-256.
# release.yml runs it, from the repository's root. Running it again never replaces a published file.
set -euo pipefail

tag="${1:?Usage: publish-release.sh <vX.Y.Z>}"
version="${tag#v}"
archive="herdr-relevo-${version}.tar.gz"
files=("dist/${archive}" dist/install-release.sh dist/SHA256SUMS.txt)
sums=dist/SHA256SUMS.txt
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if ! git merge-base --is-ancestor HEAD origin/main; then
  echo "publish-release.sh: ${tag} is not on main" >&2
  exit 1
fi

# Not `gh release view`: it can say "not found" for a published release when GitHub answers with an error.
releases="$(gh release list --limit 1000 --json tagName,isDraft --jq '.[] | "\(.tagName) \(.isDraft)"')"
draft="$(awk -v tag="$tag" '$1 == tag { print $2 }' <<<"$releases")"

case "$draft" in
  false)
    assets="$(gh release view "$tag" --json assets --jq '.assets[].name')"
    if [[ -z "$assets" ]]; then
      gh release upload "$tag" "${files[@]}" >&2
    else
      for file in "${files[@]}"; do
        grep -qxF "${file##*/}" <<<"$assets" || { echo "publish-release.sh: ${tag} is published without ${file##*/}" >&2; exit 1; }
      done
      gh release download "$tag" --pattern SHA256SUMS.txt --dir "$tmp" >&2
      sums="${tmp}/SHA256SUMS.txt"
    fi
    ;;
  true | "")
    if [[ -z "$draft" ]]; then
      awk -v heading="## ${version} " 'index($0 " ", heading) == 1 { on = 1; print; next } /^## / { on = 0 } on' CHANGELOG.md > "${tmp}/notes.md"
      gh release create "$tag" --draft --verify-tag --title "$tag" --notes-file "${tmp}/notes.md" >&2
    fi
    gh release upload "$tag" --clobber "${files[@]}" >&2
    newest="$({ echo "$tag"; awk '$2 == "false" { print $1 }' <<<"$releases"; } | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)"
    latest=false
    [[ "$newest" != "$tag" ]] || latest=true
    gh release edit "$tag" --draft=false --latest="$latest" >&2
    ;;
  *)
    echo "publish-release.sh: ${tag} has more than one release" >&2
    exit 1
    ;;
esac

awk -v file="$archive" '$2 == file { print $1 }' "$sums"
