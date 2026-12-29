#!/usr/bin/env bash

set -eu -o pipefail

options=(
  --dockerfile Dockerfile
  --env-file env
  # Use shared volume for package cache
  --volume plain-sandbox--global--home-npm:/home/node/.npm
  --volume-each node_modules
  # --volume plain-sandbox--global--home-cache-yarn:/home/node/.cache/yarn
  --mount-readonly ~/.gitconfig:/home/node/.gitconfig
  # Support Git commands in linked worktrees
  --mount-writable @git-common-dir
  --allow-write
)

plain-sandbox "${options[@]}" "$@"
