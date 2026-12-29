#!/usr/bin/env bash

set -eu -o pipefail

# Mount .plain-agent/ as read-only over the writable project root, then
# re-overlay only memory/ and tmp/ as writable scratch space.
working_dir=$(pwd)
metadata_dir="$working_dir/.plain-agent"
mkdir -p \
  "$metadata_dir/memory" \
  "$metadata_dir/tmp"

skills_dir="$HOME/.config/plain-agent/prompts/skills"
skills_mount=()
if [[ -d "$skills_dir" ]]; then
  skills_source=$(readlink -f "$skills_dir")
  skills_mount=(--mount-readonly "$skills_source:$skills_dir")
fi

plain-sandbox --dockerfile .plain-agent/sandbox/Dockerfile \
  --volume plain-sandbox--global--home-npm:/home/node/.npm \
  --volume node_modules \
  --allow-write \
  --mount-readonly "$metadata_dir:$metadata_dir" \
  --mount-writable "$metadata_dir/memory:$metadata_dir/memory" \
  --mount-writable "$metadata_dir/tmp:$metadata_dir/tmp" \
  --mount-readonly ~/.gitconfig:/home/node/.gitconfig \
  --mount-readonly @git-common-dir \
  "${skills_mount[@]}" \
  "$@"
