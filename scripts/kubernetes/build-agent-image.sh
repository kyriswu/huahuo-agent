#!/usr/bin/env bash
set -euo pipefail

work=$1
source_sha=$(cat "$work/source-sha")
repository=$(cat "$work/image-repository")
registry=${repository%%/*}
work_name=${work##*/}
builder=huahuo-agent-${work_name//./-}
volume=buildx_buildkit_${builder}_state

case "$(uname -s)/$(uname -m)" in
  Linux/aarch64 | Linux/arm64) ;;
  *) printf '%s\n' AGENT_BUILD_HOST_PLATFORM_MISMATCH >&2; exit 1 ;;
esac

export DOCKER_CONFIG="$work/docker"
export DOCKER_HOST=${DOCKER_HOST:-unix:///var/run/docker.sock}
unset DOCKER_CONTEXT
case "$DOCKER_HOST" in
  unix:///*) ;;
  *) printf '%s\n' AGENT_BUILD_DOCKER_SOCKET_REQUIRED >&2; exit 1 ;;
esac
install -d -m 0700 "$DOCKER_CONFIG" "$work/source"
case "$(docker info --format '{{.OSType}}/{{.Architecture}}')" in
  linux/aarch64 | linux/arm64) ;;
  *) printf '%s\n' AGENT_BUILD_DOCKER_PLATFORM_MISMATCH >&2; exit 1 ;;
esac
if [[ "$(docker info --format '{{.MemoryLimit}} {{.CPUCfsPeriod}} {{.CPUCfsQuota}}')" != 'true true true' ]]; then
  printf '%s\n' AGENT_BUILD_DOCKER_RESOURCE_LIMITS_REQUIRED >&2
  exit 1
fi
docker_root=$(docker info --format '{{.DockerRootDir}}')
if [[ "$docker_root" != /* ]]; then
  printf '%s\n' AGENT_BUILD_DOCKER_ROOT_INVALID >&2
  exit 1
fi
work_free=$(LC_ALL=C df -k --output=avail -- "$work" | awk 'NR == 2 { print $1 }')
if [[ ! "$work_free" =~ ^[0-9]+$ ]] || (( work_free < 25 * 1024 * 1024 )); then
  printf '%s\n' AGENT_BUILD_DISK_SPACE_BELOW_25_GIB >&2
  exit 1
fi
docker_free=$(LC_ALL=C df -k --output=avail -- "$docker_root" | awk 'NR == 2 { print $1 }')
if [[ ! "$docker_free" =~ ^[0-9]+$ ]] || (( docker_free < 2 * 1024 * 1024 )); then
  printf '%s\n' AGENT_BUILD_DOCKER_DISK_SPACE_BELOW_2_GIB >&2
  exit 1
fi
tar -xzf "$work/source.tar.gz" -C "$work/source"

jq -n --arg registry "$registry" \
  --rawfile username "$work/registry-username" --rawfile password "$work/registry-password" \
  '{auths: {($registry): {auth: ("\($username):\($password)" | @base64)}}}' > "$DOCKER_CONFIG/config.json"
rm -f -- "$work/registry-username" "$work/registry-password"
cleanup_builder() {
  docker buildx rm "$builder" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
}
trap cleanup_builder EXIT
install -d -m 0700 "$work/buildkit"
docker volume create --driver local --opt type=none --opt o=bind \
  --opt "device=$work/buildkit" "$volume" >/dev/null
builder_opts=()
if [[ -n ${AGENT_BUILDKIT_CONFIG:-} ]]; then
  builder_opts=(--buildkitd-config "$AGENT_BUILDKIT_CONFIG")
fi
docker buildx create --name "$builder" --node "$builder" --driver docker-container "${builder_opts[@]}" \
  --driver-opt memory=3g,cpu-period=100000,cpu-quota=150000,restart-policy=no >&2
docker buildx build --builder "$builder" --platform linux/arm64 \
  --build-arg MASTRA_BUILD_STUDIO=true \
  --tag "$repository:$source_sha" \
  --label org.opencontainers.image.source=https://github.com/kyriswu/huahuo-agent \
  --label "org.opencontainers.image.revision=$source_sha" \
  --annotation "manifest:org.opencontainers.image.revision=$source_sha" \
  --metadata-file "$work/metadata.json" --push "$work/source" >&2
jq -er '."containerimage.digest" | select(type == "string" and test("^sha256:[0-9a-f]{64}$"))' "$work/metadata.json"
