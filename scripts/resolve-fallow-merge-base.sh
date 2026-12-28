#!/usr/bin/env bash
set -euo pipefail

target="${1:-}"
if [[ ! "$target" =~ ^[0-9a-f]{40}$ ]]; then
  printf 'Fallow audit requires a full 40-character PR base SHA.\n' >&2
  exit 2
fi
if ! git cat-file -e "${target}^{commit}" 2>/dev/null; then
  printf 'Fallow audit could not resolve the PR base SHA to a commit.\n' >&2
  exit 2
fi
if ! merge_bases="$(git merge-base --all HEAD "$target")" || [[ -z "$merge_bases" ]]; then
  printf 'Fallow audit could not resolve a merge base for the PR base SHA.\n' >&2
  exit 2
fi

mapfile -t candidates <<< "$merge_bases"
if [[ "${#candidates[@]}" -ne 1 ]]; then
  printf 'Fallow audit requires exactly one unique merge base; found %s best merge bases.\n' "${#candidates[@]}" >&2
  exit 2
fi
if [[ ! "${candidates[0]}" =~ ^[0-9a-f]{40}$ ]]; then
  printf 'Fallow audit received an invalid merge-base SHA.\n' >&2
  exit 2
fi

printf '%s\n' "${candidates[0]}"
