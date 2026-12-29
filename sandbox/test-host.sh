#!/usr/bin/env bash

set -eu -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export PATH=$SCRIPT_DIR/bin:$PATH

cd "$SCRIPT_DIR"

minimal_dockerfile=examples/minimal/Dockerfile
temp_dir=$(mktemp -d)

on_exit() {
  status=$?
  rm -rf "$temp_dir"
  return "$status"
}

trap 'on_exit' EXIT

init_git_repo() {
  local repo="$1"
  mkdir -p "$repo"
  git -C "$repo" init -q
  git -C "$repo" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false \
    commit -q --allow-empty -m init
}


echo "case: preset base image follows the example kept up to date by Dependabot"
actual=$(plain-sandbox print_preset_dockerfile | grep FROM | awk '{ print $2 }')
expected=$(grep FROM "$minimal_dockerfile" | awk '{ print $2 }')
test "$actual" = "$expected"


echo "case: preset base image can be overridden by an environment variable"
# when:
actual=$(PLAIN_SANDBOX_PRESET_BASE_IMAGE="debian:bookworm-slim" plain-sandbox print_preset_dockerfile | grep FROM | awk '{ print $2 }')
# then:
test "$actual" = "debian:bookworm-slim"


echo "case: preset trusts only the parsed CA before downloading tools"
# given:
ca="$temp_dir/company root.pem"
openssl req -new -x509 -newkey rsa:2048 -nodes -subj /CN=SandboxTest \
  -keyout /dev/null -out "$ca" 2>/dev/null
cert=$(cat "$ca")
echo 'RUN unexpected' >> "$ca"
# when:
preset=$(PLAIN_SANDBOX_PRESET_CA_CERT="$ca" plain-sandbox print_preset_dockerfile)
# then:
[[ "$preset" == *"/usr/local/share/ca-certificates/plain-sandbox.crt"*"$cert"*"update-ca-certificates"*"extrepo enable mise"* ]]
grep -Fxq 'ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/plain-sandbox.crt' <<< "$preset"
[[ "$preset" != *"RUN unexpected"* ]]
without_ca=$(PLAIN_SANDBOX_PRESET_CA_CERT= plain-sandbox print_preset_dockerfile)
[[ "$without_ca" != *"plain-sandbox.crt"* ]]
[[ "$without_ca" != *"NODE_EXTRA_CA_CERTS"* ]]


echo "case: replacing the CA at the same path changes the image and container"
# given:
before=$(PLAIN_SANDBOX_PRESET_CA_CERT="$ca" plain-sandbox --dry-run true)
# when:
openssl req -new -x509 -newkey rsa:2048 -nodes -subj /CN=Replacement \
  -keyout /dev/null -out "$ca" 2>/dev/null
after=$(PLAIN_SANDBOX_PRESET_CA_CERT="$ca" plain-sandbox --dry-run true)
# then:
test "$(grep 'docker build' <<< "$before")" != "$(grep 'docker build' <<< "$after")"
test "$(grep 'docker stop' <<< "$before")" != "$(grep 'docker stop' <<< "$after")"


echo "case: the preset rejects a PEM bundle before building"
# given:
bundle="$temp_dir/ca bundle.pem"
printf '%s\n' "$cert" > "$bundle"
cat "$ca" >> "$bundle"
# when:
status=0
out=$(PLAIN_SANDBOX_PRESET_CA_CERT="$bundle" plain-sandbox --dry-run true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -Fq 'PLAIN_SANDBOX_PRESET_CA_CERT' <<< "$out"
grep -Fq 'multiple certificates' <<< "$out"
[[ "$out" != *"docker build"* ]]


echo "case: a bad CA path or invalid certificate fails only for the preset"
# given:
echo 'invalid' > "$ca"
for path in "$ca" "$temp_dir/missing"; do
  # when:
  status=0
  out=$(PLAIN_SANDBOX_PRESET_CA_CERT="$path" plain-sandbox --dry-run true 2>&1) || status=$?
  # then:
  test "$status" -ne 0
  grep -Fq "PLAIN_SANDBOX_PRESET_CA_CERT" <<< "$out"
  PLAIN_SANDBOX_PRESET_CA_CERT="$path" plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" true >/dev/null
done


echo "case: --help option displays help message"
# when/then:
"$SCRIPT_DIR/bin/plain-sandbox" --help | grep -qE "^Usage"


echo "case: no arguments display help message to stderr"
# when:
out=$(plain-sandbox 3>&1 1>/dev/null 2>&3) || status=$?
# then:
test "$status" -ne 0
grep -qE "^Usage" <<< "$out"


echo "case: unknown option causes an error"
# when:
out=$(plain-sandbox --no-such-option 3>&1 1>/dev/null 2>&3) || status=$?
# then:
test "$status" -ne 0
grep -qE "^Error: Unknown option: --no-such-option" <<< "$out"


echo "case: --dry-run option displays the command that would be executed"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" touch test)
# then:
grep -qE "DRY_RUN: docker exec .+ touch test" <<< "$out"
# then:
test ! -e test


echo "case: --platform option specifies the platform for the container"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --platform linux/amd64 true)
# then:
grep -qE "DRY_RUN: docker build .+ --platform linux/amd64" <<< "$out"
grep -qE "DRY_RUN: docker run .+ --platform linux/amd64" <<< "$out"


echo "case: CPU and memory limits apply only to docker run"
# given:
args=(--dry-run --dockerfile "$minimal_dockerfile")
# when:
default_run=$(plain-sandbox "${args[@]}" true)
out=$(plain-sandbox "${args[@]}" --cpus 1.5 --memory 512m true)
# then:
if grep -Eq ' --(cpus|memory) ' <<< "$default_run"; then exit 1; fi
grep -qE "DRY_RUN: docker run .+ --cpus 1.5 --memory 512m " <<< "$out"
test "$(grep -Ec ' --(cpus|memory) ' <<< "$out")" -eq 1


echo "case: invalid resource limits are rejected"
for option in --cpus --memory; do
  for value in "" 0 -1 invalid; do
    # when:
    if out=$(plain-sandbox --dry-run "$option" "$value" true 2>&1); then exit 1; fi
    # then:
    grep -Fq "Error: $option" <<< "$out"
  done
done


echo "case: --tty option enables tty allocation"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --tty true)
# then:
grep -qE "DRY_RUN: docker exec .+ --tty" <<< "$out"


echo "case: --no-cache option disables the cache during the image build"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker build .+ --no-cache" <<< "$out"


echo "case: host timezone is applied to the container"
# when:
out=$(env TZ="Asia/Tokyo" plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker run .+ --env TZ=Asia/Tokyo" <<< "$out"


echo "case: host TERM is forwarded to the container"
# when:
out=$(env TERM="xterm-256color" plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker run .+ --env TERM=xterm-256color" <<< "$out"


echo "case: --env-file option passes env file to docker run"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --env-file .env true)
# then:
grep -qE "DRY_RUN: docker run .+ --env-file .env" <<< "$out"


echo "case: --env option passes environment variables to docker run"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --env FOO=bar true)
# then:
grep -qE "DRY_RUN: docker run .+ --env FOO=bar" <<< "$out"


echo "case: --env option can be specified multiple times"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --env FOO=bar --env BAZ=qux true)
# then:
grep -qE "DRY_RUN: docker run .+ --env FOO=bar" <<< "$out"
grep -qE "DRY_RUN: docker run .+ --env BAZ=qux" <<< "$out"


echo "case: --volume option creates and mounts volume"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --volume bin true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--bin,target=/.+/sandbox/bin,consistency=delegated" <<< "$out"


echo "case: --volume-each option creates and mounts volume"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --volume-each package.json:node_modules true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--examples-nodejs-monorepo-node_modules,target=/.+/nodejs-monorepo/node_modules,consistency=delegated" <<< "$out"


echo "case: --volume-each option creates and mounts volume (omit manifest)"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --volume-each node_modules true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--examples-nodejs-monorepo-node_modules,target=/.+/nodejs-monorepo/node_modules,consistency=delegated" <<< "$out"


echo "case: --mount-* option mounts host path with explicit container path"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --mount-readonly bin:/mnt/bin-readonly --mount-writable bin:/mnt/bin-writable true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/mnt/bin-readonly,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/mnt/bin-writable,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves relative container path from working directory"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --mount-readonly bin:mnt/bin-readonly --mount-writable bin:mnt/bin-writable true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/mnt/bin-readonly,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/mnt/bin-writable,consistency=delegated" <<< "$out"


echo "case: --mount-* option uses resolved host path as container path when container path is omitted"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --mount-readonly bin --mount-writable bin true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/bin,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/bin,consistency=delegated" <<< "$out"


echo "case: --mount-* option expands a host path relative to HOME"
# given:
mount_source="$(pwd -P)/bin"
# when:
out=$(BASH_COMPAT=3.2 HOME="$PWD" plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" \
  --mount-readonly '~/bin:/mnt/bin-ro' --mount-writable '~/bin:/mnt/bin-rw' true)
# then:
grep -Fq -- "--mount type=bind,source=$mount_source,target=/mnt/bin-ro,readonly,consistency=delegated" <<< "$out"
grep -Fq -- "--mount type=bind,source=$mount_source,target=/mnt/bin-rw,consistency=delegated" <<< "$out"


echo "case: --mount-* option accepts a host path containing a space"
# given:
spaced_dir="$temp_dir/dir with space"
mkdir -p "$spaced_dir"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --mount-readonly "$spaced_dir:/mnt/spaced" true)
# then:
grep -Fq -- " --mount type=bind,source=${spaced_dir},target=/mnt/spaced,readonly,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves @git-common-dir in the main worktree"
# given:
repo="$(cd "$temp_dir" && pwd -P)/repo"
init_git_repo "$repo"
# when:
out=$(cd "$repo" && plain-sandbox --dry-run --dockerfile "$SCRIPT_DIR/$minimal_dockerfile" \
  --mount-readonly @git-common-dir true)
# then:
grep -Fq -- " --mount type=bind,source=${repo}/.git,target=${repo}/.git,readonly,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves @git-common-dir from a subdirectory"
# given:
subdir_repo="$(cd "$temp_dir" && pwd -P)/subdir-repo"
init_git_repo "$subdir_repo"
mkdir -p "$subdir_repo/sub"
# when:
out=$(cd "$subdir_repo/sub" && plain-sandbox --dry-run --dockerfile "$SCRIPT_DIR/$minimal_dockerfile" \
  --mount-readonly @git-common-dir true)
# then:
grep -Fq -- " --mount type=bind,source=${subdir_repo}/.git,target=${subdir_repo}/.git,readonly,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves @git-common-dir in a linked worktree"
# given:
repo="$(cd "$temp_dir" && pwd -P)/linked-repo"
init_git_repo "$repo"
worktree="$(cd "$temp_dir" && pwd -P)/worktree"
git -C "$repo" worktree add -q --detach "$worktree"
# when:
out=$(cd "$worktree" && plain-sandbox --dry-run --dockerfile "$SCRIPT_DIR/$minimal_dockerfile" \
  --mount-writable @git-common-dir true)
# then:
grep -Fq -- " --mount type=bind,source=${repo}/.git,target=${repo}/.git,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves @git-common-dir with explicit container path"
# given:
container_repo="$(cd "$temp_dir" && pwd -P)/container-repo"
init_git_repo "$container_repo"
# when:
out=$(cd "$container_repo" && plain-sandbox --dry-run --dockerfile "$SCRIPT_DIR/$minimal_dockerfile" \
  --mount-readonly @git-common-dir:/mnt/git true)
# then:
grep -Fq -- " --mount type=bind,source=${container_repo}/.git,target=/mnt/git,readonly,consistency=delegated" <<< "$out"


echo "case: --mount-* option rejects an unknown path token"
# when:
status=0
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" \
  --mount-readonly @no-such-token true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -Fq "Error: Unknown path token: @no-such-token" <<< "$out"
[[ "$out" != *"DRY_RUN: docker run"* ]]


echo "case: --mount-* option rejects an unresolvable host path"
# given:
unresolvable="no-such-dir/sub"
# when:
status=0
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" \
  --mount-readonly "$unresolvable" true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -Fq "Error: Could not resolve host path: $unresolvable" <<< "$out"
[[ "$out" != *"DRY_RUN: docker run"* ]]


echo "case: --mount-* option rejects @git-common-dir outside a Git repository"
# given:
non_repo="$temp_dir/non-repo"
mkdir -p "$non_repo"
# when:
status=0
out=$(cd "$non_repo" && LC_ALL=C plain-sandbox --dry-run --dockerfile "$SCRIPT_DIR/$minimal_dockerfile" \
  --mount-readonly @git-common-dir true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -Fq "Error: @git-common-dir requires a Git repository" <<< "$out"
grep -Fq "fatal: not a git repository" <<< "$out"
[[ "$out" != *"DRY_RUN: docker run"* ]]


echo "case: --publish option publish port to host"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" --publish 8000:8000 true)
# then:
grep -qE "DRY_RUN: docker run .+ --publish 127.0.0.1:8000:8000" <<< "$out"


echo "case: host timezone is detected from the system clock"
# when:
out=$(env -u TZ plain-sandbox --dry-run --dockerfile "$minimal_dockerfile" true)
# then:
grep -qE "DRY_RUN: docker run .+ --env TZ=([A-Za-z0-9_+-]+/)?[A-Za-z0-9_+-]+( |$)" <<< "$out"


echo "case: the init lock is taken before the sandbox starts"
# given:
fake_home="$temp_dir/home"
lock_workdir="$temp_dir/lock-workdir"
mkdir -p "$fake_home" "$lock_workdir"
# when:
status=0
out=$(cd "$lock_workdir" && HOME="$fake_home" plain-sandbox --verbose --dockerfile no-such-dockerfile true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -Fq "Error: Dockerfile not found: no-such-dockerfile" <<< "$out"
test "$(ls "$fake_home/.cache/plain-sandbox" | wc -l | tr -d ' ')" -eq 1
