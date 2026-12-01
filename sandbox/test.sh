#!/usr/bin/env bash

set -eu -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export PATH=$SCRIPT_DIR/bin:$PATH

cd "$SCRIPT_DIR"

minial_dockerfile=examples/minimal/Dockerfile
test_base_image=plain-sandbox--test-base
temp_dir=$(mktemp -d)

on_exit() {
  status=$?
  if test -n "${network_listener:-}"; then
    docker rm -f "$network_listener" > /dev/null || true
  fi
  if test -n "${legacy_container:-}"; then
    docker rm -f "$legacy_container" > /dev/null 2>&1 || true
  fi
  if test -n "${orphaned_network:-}"; then
    docker network rm "$orphaned_network" > /dev/null 2>&1 || true
  fi
  docker image rm "$test_base_image" > /dev/null 2>&1 || true
  rm -rf "$temp_dir"
  return "$status"
}

trap 'on_exit' EXIT


echo "case: preset base image follows the example kept up to date by Dependabot"
actual=$(plain-sandbox print_preset_dockerfile | grep FROM | awk '{ print $2 }')
expected=$(grep FROM "$minial_dockerfile" | awk '{ print $2 }')
test "$actual" = "$expected"


echo "case: preset base image can be overridden by an environment variable"
# when:
actual=$(PLAIN_SANDBOX_PRESET_BASE_IMAGE="debian:bookworm-slim" plain-sandbox print_preset_dockerfile | grep FROM | awk '{ print $2 }')
# then:
test "$actual" = "debian:bookworm-slim"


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


# Allow time for Docker exec to start on VM-backed runners.
plain-sandbox() {
  command plain-sandbox --keep-alive 60 "$@"
}

echo "case: run basic command with minimal Dockerfile"
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild echo hello | grep -qE "^hello$"


echo "case: receive stdin"
# when/then:
echo hello | plain-sandbox --dockerfile "$minial_dockerfile" --rebuild cat | grep -qE "^hello$"


echo "case: starting another project does not replace a running sandbox's script mount"
# given:
workdir=$(mktemp -d)
(
  first_container=""
  second_container=""
  trap '
    for container in "$first_container" "$second_container"; do
      test -n "$container" || continue
      image=$(docker inspect --type container --format "{{.Config.Image}}" "$container" 2> /dev/null || true)
      docker stop "$container" > /dev/null 2>&1 || true
      if test -n "$image"; then
        docker image rm "$image" > /dev/null 2>&1 || true
      fi
    done
    rm -rf "$workdir"
  ' EXIT
  mkdir "$workdir/first" "$workdir/second" "$workdir/bin"
  dockerfile="$SCRIPT_DIR/$minial_dockerfile"
  mount_source='{{range .Mounts}}{{if eq .Destination "/sandbox/bin/plain-sandbox"}}{{.Source}}{{end}}{{end}}'
  first_container=$(cd "$workdir/first" && plain-sandbox --dockerfile "$dockerfile" --keep-alive 300 hostname)
  first_source=$(docker inspect --format "$mount_source" "$first_container")
  first_file_id=$(ls -id "$first_source")

  # when:
  second_container=$(cd "$workdir/second" && plain-sandbox --dockerfile "$dockerfile" --keep-alive 300 hostname)
  # then:
  test "$first_container" != "$second_container"
  test "$(docker inspect --format "$mount_source" "$second_container")" = "$first_source"
  test "$(ls -id "$first_source")" = "$first_file_id"

  # when:
  docker stop "$second_container" > /dev/null
  cp "$SCRIPT_DIR/bin/plain-sandbox" "$workdir/bin/plain-sandbox"
  printf '\n# Second script revision for the test.\n' >> "$workdir/bin/plain-sandbox"
  second_container=$(cd "$workdir/second" && "$workdir/bin/plain-sandbox" --dockerfile "$dockerfile" --keep-alive 300 hostname)
  # then:
  second_source=$(docker inspect --format "$mount_source" "$second_container")
  test "$second_source" != "$first_source"
  cmp "$workdir/bin/plain-sandbox" "$second_source"
  test "$(ls -id "$first_source")" = "$first_file_id"
  test "$(cd "$workdir/first" && plain-sandbox --dockerfile "$dockerfile" hostname)" = "$first_container"
)

echo "case: concurrent calls share a fully initialized cold sandbox"
# given: a new working directory gives the calls a fresh container name.
parallel_workdir=$(mktemp -d)
parallel_dockerfile="$SCRIPT_DIR/$minial_dockerfile"
# when:
(
  cd "$parallel_workdir"
  trap '
    container=$(sed -n "2p" first.out 2> /dev/null || true)
    if test -z "$container"; then
      container=$(sed -n "2p" second.out 2> /dev/null || true)
    fi
    if test -n "$container"; then
      image=$(docker inspect --type container --format "{{.Config.Image}}" "$container" 2> /dev/null || true)
      docker stop "$container" > /dev/null 2>&1 || true
      if test -n "$image"; then
        docker image rm "$image" > /dev/null 2>&1 || true
      fi
    fi
    rm -rf "$parallel_workdir"
  ' EXIT
  plain-sandbox --dockerfile "$parallel_dockerfile" bash -ec 'echo first; hostname' > first.out &
  first_pid=$!
  plain-sandbox --dockerfile "$parallel_dockerfile" bash -ec 'echo second; hostname' > second.out &
  second_pid=$!
  first_result=0
  second_result=0
  wait "$first_pid" || first_result=$?
  wait "$second_pid" || second_result=$?
  # then:
  test "$first_result" -eq 0
  test "$second_result" -eq 0
  test "$(sed -n '1p' first.out)" = first
  test "$(sed -n '1p' second.out)" = second
  test -n "$(sed -n '2p' first.out)"
  test "$(sed -n '2p' first.out)" = "$(sed -n '2p' second.out)"
)


echo "case: --dry-run option displays the command that would be executed"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" touch test)
# then:
grep -qE "DRY_RUN: docker exec .+ touch test" <<< "$out"
# then:
test ! -e test


echo "case: --platform option specifies the platform for the container"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --platform linux/amd64 true)
# then:
grep -qE "DRY_RUN: docker build .+ --platform linux/amd64" <<< "$out"
grep -qE "DRY_RUN: docker run .+ --platform linux/amd64" <<< "$out"


echo "case: --tty option enables tty allocation"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --tty true)
# then:
grep -qE "DRY_RUN: docker exec .+ --tty" <<< "$out"


echo "case: --no-cache option disables the cache during the image build"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker build .+ --no-cache" <<< "$out"


echo "case: host timezone is applied to the container"
# when:
out=$(env TZ="Asia/Tokyo" plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker run .+ --env TZ=Asia/Tokyo" <<< "$out"


echo "case: host TERM is forwarded to the container"
# when:
out=$(env TERM="xterm-256color" plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --no-cache true)
# then:
grep -qE "DRY_RUN: docker run .+ --env TERM=xterm-256color" <<< "$out"


echo "case: --env-file option passes env file to docker run"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --env-file .env true)
# then:
grep -qE "DRY_RUN: docker run .+ --env-file .env" <<< "$out"

echo "case: --env option passes environment variables to docker run"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --env FOO=bar true)
# then:
grep -qE "DRY_RUN: docker run .+ --env FOO=bar" <<< "$out"


echo "case: --env option can be specified multiple times"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --env FOO=bar --env BAZ=qux true)
# then:
grep -qE "DRY_RUN: docker run .+ --env FOO=bar" <<< "$out"
grep -qE "DRY_RUN: docker run .+ --env BAZ=qux" <<< "$out"


echo "case: --volume option creates and mounts volume"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --volume bin true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--bin,target=/.+/sandbox/bin,consistency=delegated" <<< "$out"


echo "case: --volume-each option creates and mounts volume"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --volume-each package.json:node_modules true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--examples-nodejs-monorepo-node_modules,target=/.+/nodejs-monorepo/node_modules,consistency=delegated" <<< "$out"


echo "case: --volume-each option creates and mounts volume (omit manifest)"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --volume-each node_modules true)
# then:
grep -qE " --mount type=volume,source=plain-sandbox--sandbox-.+--examples-nodejs-monorepo-node_modules,target=/.+/nodejs-monorepo/node_modules,consistency=delegated" <<< "$out"

echo "case: reuse named volumes and bind mounts without resolving their paths again"
# given:
workdir=$(mktemp -d)
(
  cd "$workdir"
  container=""
  trap '
    if test -n "$container"; then
      image=$(docker inspect --format "{{.Config.Image}}" "$container" 2> /dev/null || true)
      volume_names=$(docker inspect --format "{{range .Mounts}}{{if .Name}}{{println .Name}}{{end}}{{end}}" "$container" 2> /dev/null || true)
      docker rm -f "$container" > /dev/null 2>&1 || true
      while IFS= read -r volume_name; do
        if test -n "$volume_name"; then
          docker volume rm "$volume_name" > /dev/null 2>&1 || true
        fi
      done <<< "$volume_names"
      if test -n "$image"; then
        docker image rm "$image" > /dev/null 2>&1 || true
      fi
    fi
    rm -rf "$workdir"
  ' EXIT
  umask 022
  chmod 755 .
  mkdir -p packages/pkg.v1 scratch
  printf '{}\n' > package.json
  printf '{}\n' > packages/pkg.v1/package.json
  cat > skip-mount-path-resolution.sh <<'EOF'
readlink() {
  if [[ "${1:-}" = -f && ( "${2:-}" = node_modules || "${2:-}" = */node_modules || "${2:-}" = scratch ) ]]; then
    echo "Unexpected mount path resolution: $2" >&2
    return 1
  fi
  command readlink "$@"
}
EOF
  options=(--dockerfile "$SCRIPT_DIR/$minial_dockerfile" --volume-each node_modules --mount-writable scratch)
  container=$(plain-sandbox "${options[@]}" --verbose \
    bash -ec 'touch node_modules/marker packages/pkg.v1/node_modules/marker; hostname' 2> startup.log) || {
    cat startup.log >&2
    exit 1
  }

  # when:
  out=$(BASH_ENV="$PWD/skip-mount-path-resolution.sh" plain-sandbox "${options[@]}" --verbose \
    bash -ec 'test -f node_modules/marker; test -f packages/pkg.v1/node_modules/marker; touch scratch/marker; hostname' 2>&1)

  # then:
  grep -Fq 'Container is already running. Reusing' <<< "$out"
  grep -Fxq "$container" <<< "$out"
  test ! -e node_modules/marker
  test ! -e packages/pkg.v1/node_modules/marker
  test -f scratch/marker
  volume_names=$(docker inspect --format '{{range .Mounts}}{{if .Name}}{{println .Name}}{{end}}{{end}}' "$container")
  grep -qE -- '--packages-pkg-dot-v1-node_modules$' <<< "$volume_names"
)


echo "case: --mount-* option mounts host path with explicit container path"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --mount-readonly bin:/mnt/bin-readonly --mount-writable bin:/mnt/bin-writable true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/mnt/bin-readonly,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/mnt/bin-writable,consistency=delegated" <<< "$out"


echo "case: --mount-* option resolves relative container path from working directory"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --mount-readonly bin:mnt/bin-readonly --mount-writable bin:mnt/bin-writable true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/mnt/bin-readonly,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/mnt/bin-writable,consistency=delegated" <<< "$out"


echo "case: --mount-* option uses resolved host path as container path when container path is omitted"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --mount-readonly bin --mount-writable bin true)
# then:
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/bin,readonly,consistency=delegated" <<< "$out"
grep -qE " --mount type=bind,source=/.+/sandbox/bin,target=/.+/sandbox/bin,consistency=delegated" <<< "$out"


echo "case: --mount-* option expands a host path relative to HOME"
# given:
mount_source="$(pwd -P)/bin"
# when:
out=$(BASH_COMPAT=3.2 HOME="$PWD" plain-sandbox --dry-run --dockerfile "$minial_dockerfile" \
  --mount-readonly '~/bin:/mnt/bin-ro' --mount-writable '~/bin:/mnt/bin-rw' true)
# then:
grep -Fq -- "--mount type=bind,source=$mount_source,target=/mnt/bin-ro,readonly,consistency=delegated" <<< "$out"
grep -Fq -- "--mount type=bind,source=$mount_source,target=/mnt/bin-rw,consistency=delegated" <<< "$out"


echo "case: --publish option publish port to host"
# when:
out=$(plain-sandbox --dry-run --dockerfile "$minial_dockerfile" --publish 8000:8000 true)
# then:
grep -qE "DRY_RUN: docker run .+ --publish 127.0.0.1:8000:8000" <<< "$out"


echo "case: container user environment and IDs match its execution account"
# when:
# shellcheck disable=SC2016
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild bash -ec '
  test "$USER" = "$(id -un)"
  test "$HOME" = "$(getent passwd "$(id -u)" | cut -d: -f6)"
  printf "%s:%s\n" "$(id -u)" "$(id -g)"
')
# then:
test "$out" = "$(id -u):$(id -g)"

# Build the base image once for the image default user tests below.
docker build --tag "$test_base_image" --file "$minial_dockerfile" examples/minimal > /dev/null


echo "case: image default user given as a name matches the host user"
# given: an image whose default user is a named account with its own primary group.
name_dockerfile="$temp_dir/user-name.Dockerfile"
cat > "$name_dockerfile" << EOF
FROM $test_base_image
RUN groupadd -g 1234 tester && useradd -u 1234 -g tester -m tester && chmod 755 /home/tester
USER tester
EOF
# when:
# shellcheck disable=SC2016
out=$(plain-sandbox --dockerfile "$name_dockerfile" bash -ec 'printf "%s:%s\n" "$(id -u)" "$(id -g)"')
# then:
test "$out" = "$(id -u):$(id -g)"


echo "case: image default user given as a name and group matches the host user"
# given: an image whose default user is a name and an explicit group.
name_group_dockerfile="$temp_dir/user-name-group.Dockerfile"
cat > "$name_group_dockerfile" << EOF
FROM $test_base_image
RUN groupadd -g 1234 tester && useradd -u 1234 -g tester -m tester && chmod 755 /home/tester
USER tester:tester
EOF
# when:
# shellcheck disable=SC2016
out=$(plain-sandbox --dockerfile "$name_group_dockerfile" bash -ec 'printf "%s:%s\n" "$(id -u)" "$(id -g)"')
# then:
test "$out" = "$(id -u):$(id -g)"


echo "case: image default user given as a numeric UID matches the host user"
# given: an image whose default user is a numeric UID backed by a passwd entry.
uid_dockerfile="$temp_dir/user-uid.Dockerfile"
cat > "$uid_dockerfile" << EOF
FROM $test_base_image
RUN groupadd -g 1234 tester && useradd -u 1234 -g tester -m tester && chmod 755 /home/tester
USER 1234
EOF
# when:
# shellcheck disable=SC2016
out=$(plain-sandbox --dockerfile "$uid_dockerfile" bash -ec 'printf "%s:%s:%s\n" "$(id -u)" "$(id -g)" "$(getent group "$(id -g)" | cut -d: -f1)"')
# then:
test "$out" = "$(id -u):$(id -g):tester"


echo "case: image default user given as a numeric UID and group matches the host user"
# given: an image whose default user is a numeric UID and GID pair.
uid_group_dockerfile="$temp_dir/user-uid-group.Dockerfile"
cat > "$uid_group_dockerfile" << EOF
FROM $test_base_image
RUN groupadd -g 1234 tester && useradd -u 1234 -g tester -m tester && chmod 755 /home/tester
USER 1234:1234
EOF
# when:
# shellcheck disable=SC2016
out=$(plain-sandbox --dockerfile "$uid_group_dockerfile" bash -ec 'printf "%s:%s\n" "$(id -u)" "$(id -g)"')
# then:
test "$out" = "$(id -u):$(id -g)"


echo "case: working directory is mounted and readable"
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild cat "$minial_dockerfile" | grep -qE "FROM debian"


echo "case: working directory owner is sandbox user"
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild ls -ld . | grep -qE sandbox


echo "case: working directory is read-only by default"
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" touch test 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -qE "Read-only file system" <<< "$out"


echo "case: --allow-write makes working directory writable"
# when/then:
plain-sandbox --allow-write --dockerfile "$minial_dockerfile" --rebuild touch test && test -e test
rm -f test


# Run the listener on the Docker host, which is a Linux VM on macOS.
network_listener=$(docker run --detach --rm --network host busybox:1.37.0 \
  sh -c 'mkdir -p /www && echo ok > /www/index.html && exec httpd -f -p 18080 -h /www')
for attempt in {1..10}; do
  if docker exec "$network_listener" wget -q -O /dev/null http://127.0.0.1:18080/; then
    break
  fi
  if test "$attempt" -eq 10; then
    docker logs "$network_listener" >&2
    exit 1
  fi
  sleep 1
done

echo "case: network is disabled by default"
# when:
status=0
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild busybox nc -w 2 host.docker.internal 18080 < /dev/null 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -qE "nc: bad address" <<< "$out"


echo "case: --allow-net allows access to domain but only 443"
# when:
status=0
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net host.docker.internal busybox nc -w 2 host.docker.internal 18080 < /dev/null 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -qE "Connection refused" <<< "$out"


echo "case: --allow-net allows access to host:port"
# when:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net host.docker.internal:18080 busybox nc -w 2 host.docker.internal 18080 < /dev/null


echo "case: --allow-net allows access to a CIDR range"
# given:
docker_host_address=$(plain-sandbox --dockerfile "$minial_dockerfile" --allow-net 10.0.0.0/24 busybox ip route | grep default | cut -d' ' -f3)
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net "${docker_host_address%.*}.0/24:18080" busybox nc -w 2 "$docker_host_address" 18080 < /dev/null


echo "case: --allow-net allows overlapping CIDR range and address"
# given:
docker_host_address=$(plain-sandbox --dockerfile "$minial_dockerfile" --allow-net 10.0.0.0/24 busybox ip route | grep default | cut -d' ' -f3)
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net "${docker_host_address%.*}.0/24:18080,${docker_host_address}:18080" busybox nc -w 2 "$docker_host_address" 18080 < /dev/null


docker rm -f "$network_listener" > /dev/null
network_listener=


echo "case: --allow-net 0.0.0.0/0 allows access to any destination"
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net 0.0.0.0/0 busybox nc -w 2 example.com 443 < /dev/null


echo "case: --allow-net allows DNS resolution of allowed domains"
# when/then:
plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net example.com dig +time=3 +tries=1 +short example.com | grep -qE "([0-9]{1,3}\.){3}[0-9]{1,3}"


echo "case: --allow-net rejects DNS resolution of non-allowed domains"
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net example.com dig +time=3 +tries=1 google.com 2>&1) || status=$?
# then:
grep -qE "status: NXDOMAIN" <<< "$out"


echo "case: --allow-net blocks direct queries to DNS servers"
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --allow-net example.com bash -c 'dig +time=3 +tries=1 @127.0.0.11 google.com; dig +time=3 +tries=1 @8.8.8.8 google.com' 2>&1) || status=$?
# then:
test "$status" -ne 0
test "$(grep -c "connection refused" <<< "$out")" -eq 2


echo "case: reuse the container and its watchdog without preparing a new container"
# given:
container=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --keep-alive 15 hostname)
watchdog=$(docker top "$container" -eo pid,args | awk '$0 ~ /\/sandbox\/bin\/plain-sandbox start_sandbox_runtime( |$)/ { print $1 }')
test -n "$watchdog"
image=$(docker inspect --format '{{.Config.Image}}' "$container")
container_name=$(docker inspect --format '{{.Name}}' "$container")
container_name=${container_name#/}
orphaned_network="${image%:*}--test-orphan"
docker network create "$orphaned_network" > /dev/null
# when:
out=$(
  hook=$(mktemp)
  trap 'rm -f "$hook" "$hook.inspect"' EXIT
  cat > "$hook" <<'EOF'
docker() {
  if test "$1" = inspect || { test "$1" = container && test "${2:-}" = inspect; }; then
    touch "$BASH_ENV.inspect"
    return 1
  fi
  command docker "$@"
}
EOF
  BASH_ENV="$hook" plain-sandbox --dockerfile "$minial_dockerfile" --keep-alive 30 --verbose hostname 2>&1
  test ! -e "$hook.inspect"
)
# then:
grep -qE "Image already exists, skipping build:|Building docker image:|Copy script to mountable path:" <<< "$out" && exit 1
docker network inspect "$orphaned_network" > /dev/null
grep -qE "Container is already running. Reusing" <<< "$out"
grep -Fxq "$container" <<< "$out"
test "$(docker top "$container" -eo pid,args | awk '$0 ~ /\/sandbox\/bin\/plain-sandbox start_sandbox_runtime( |$)/ { print $1 }')" = "$watchdog"

sleep 20
docker inspect --type container "$container" > /dev/null
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --keep-alive 5 \
  bash -ec 'test ! -r /run/plain-sandbox/activity; test ! -w /run/plain-sandbox/activity; sleep 11; hostname')
# then:
test "$out" = "$container"
for _ in $(seq 20); do
  docker inspect --type container "$container" > /dev/null 2>&1 || break
  sleep 1
done
if docker inspect --type container "$container" > /dev/null 2>&1; then
  echo "Container did not stop after the keep-alive changed to 5 seconds" >&2
  exit 1
fi


echo "case: replace a running container with a legacy readiness marker"
# given:
legacy_container=$(docker run --detach --rm --name "$container_name" \
  --label plain-sandbox.managed-init=1 --entrypoint sleep "$image" infinity)
docker exec --user 0:0 "$legacy_container" sh -ec 'mkdir -p /sandbox; touch /sandbox/.plain-sandbox-ready'

# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --verbose hostname 2>&1)
# then:
grep -qE "Image already exists, skipping build:" <<< "$out"
grep -qE "Stopping any existing container:" <<< "$out"
grep -qE "Remove any existing network:" <<< "$out"
replacement=$(docker inspect --format '{{.Id}} {{.Config.Hostname}}' "$container_name")
test "${replacement%% *}" != "$legacy_container"
grep -Fxq "${replacement#* }" <<< "$out"
legacy_container=""
docker network inspect "$orphaned_network" > /dev/null 2>&1 && exit 1
orphaned_network=""


echo "case: stop the container if its idle monitor cannot be initialized"
# given:
blocked_state_path=$(mktemp)
status=0
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --verbose \
  --mount-readonly "$blocked_state_path:/run/plain-sandbox" true 2>&1) || status=$?
rm -f "$blocked_state_path"
# then:
test "$status" -ne 0
grep -Fq "Error: Could not initialize sandbox container" <<< "$out"
container=$(sed -n 's/.*Stopping any existing container: //p' <<< "$out")
test -n "$container"
docker inspect --type container "$container" > /dev/null 2>&1 && exit 1

echo "case: --rebuild forces an image build even if the container is reused"
# given:
container=$(plain-sandbox --dockerfile "$minial_dockerfile" hostname)
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --verbose hostname 2>&1)
# then:
grep -qE "Building docker image" <<< "$out"
grep -qE "Container is already running. Reusing" <<< "$out"
grep -Fxq "$container" <<< "$out"


echo "case: --no-cache forces image rebuild without cache"
# given:
plain-sandbox --dockerfile "$minial_dockerfile" --verbose true &> /dev/null
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --no-cache --verbose --dry-run true 2>&1)
# then:
grep -qE "Building docker image" <<< "$out"
grep -qE "DRY_RUN: docker build .+ --no-cache" <<< "$out"


echo "case: remove network if it fails to start container"
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild --env-file no-such-file --allow-net --verbose true 2>&1) || status=$?
# then:
test "$status" -ne 0
grep -qE "Removing network" <<< "$out"


echo "case: a Dockerfile change triggers an automatic rebuild on the next new container"
# given:
workdir=$(mktemp -d)
(
  container_name=""
  image=""
  trap '
    if test -n "$container_name"; then
      docker stop "$container_name" > /dev/null 2>&1 || true
    fi
    if test -n "$image"; then
      docker image rm "$image" > /dev/null 2>&1 || true
    fi
    rm -rf "$workdir"
  ' EXIT
  cp "$minial_dockerfile" "$workdir/Dockerfile"
  cd "$workdir"
  container=$(plain-sandbox --dockerfile Dockerfile hostname)
  container_name=$(docker inspect --format '{{.Name}}' "$container")
  container_name="${container_name#/}"
  image=$(docker inspect --format '{{.Config.Image}}' "$container")
  image_id=$(docker image inspect --format '{{.Id}}' "$image")
  printf '\nENV PLAIN_SANDBOX_TEST_IMAGE=updated\n' >> Dockerfile

  # when:
  out=$(plain-sandbox --dockerfile Dockerfile hostname)
  # then:
  test "$out" = "$container"
  test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image_id"

  # when:
  docker stop "$container_name" > /dev/null
  out=$(plain-sandbox --dockerfile Dockerfile printenv PLAIN_SANDBOX_TEST_IMAGE)
  # then:
  test "$out" = updated
)


echo "case: user command runs with an empty capability bounding set"
# when:
out=$(plain-sandbox --dockerfile "$minial_dockerfile" --rebuild \
  bash -c 'grep -E "^(CapBnd|NoNewPrivs):" /proc/self/status')
# then:
grep -qE "^CapBnd:[[:space:]]+0000000000000000$" <<< "$out"
grep -qE "^NoNewPrivs:[[:space:]]+1$" <<< "$out"


echo "case: run basic command with preset configuration"
# when/then:
plain-sandbox --rebuild echo hello | grep -qE "^hello$"
