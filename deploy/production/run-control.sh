#!/bin/bash
# Fixed Cloud Assistant entry for the approved Agent production job.
set -euo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin
[[ $# == 1 && $1 =~ ^([a-f0-9]{40})\.([1-9][0-9]{0,15})$ ]] || exit 2
sha=${BASH_REMATCH[1]}
run=${BASH_REMATCH[2]}
state=/var/lib/huahuo-production-ack
[[ -O "$state" && ! -L "$state" && $(stat -c '%u:%a' "$state/production.env") == 0:600 ]] || exit 1
source "$state/production.env"
repository=${HUAHUO_PRODUCTION_ACR_REPOSITORY%/*}/huahuo-agent
[[ "$repository" =~ ^[a-z0-9-]+-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com/huahuo/huahuo-agent$ ]] || exit 1
exec 9>"$state/verify.lock"
flock -n 9
work=$(mktemp -d "$state/agent.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
api=https://api.github.com/repos/kyriswu/huahuo-agent
github() { curl --disable --noproxy '*' --proto '=https' -fsS --max-time 15 --max-filesize 2000000 "$api/$1"; }
github "actions/runs/$run" | jq -e --arg sha "$sha" --arg run "$run" '
  (.id | tostring) == $run and .head_sha == $sha and .head_branch == "main"
  and .status == "in_progress" and .run_attempt == 1 and .path == ".github/workflows/production-release.yml"
  and (.event == "workflow_run" or .event == "workflow_dispatch")
  and .repository.id == 1427064230 and .head_repository.id == 1427064230' >/dev/null
active_job() {
  github "actions/runs/$run/attempts/1/jobs?per_page=50" | jq -e --arg sha "$sha" '
    .total_count == (.jobs|length) and
    ([.jobs[] | select(.head_sha == $sha and .status == "in_progress" and .name == "release")
      | .steps | select(any(.[]; .name == "Recheck main and approved CI attempt before OIDC" and .conclusion == "success")
        and any(.[]; .name == "Verify main again, invoke fixed command once and check receipt" and .status == "in_progress"))] | length) == 1' >/dev/null
}
active_job || { sleep 2; active_job; }
main_tip() {
  github git/ref/heads/main | jq -e --arg sha "$sha" '.ref == "refs/heads/main" and .object.sha == $sha' >/dev/null
}
main_tip
tree=$(github "git/commits/$sha" | jq -er --arg sha "$sha" 'select(.sha == $sha) | .tree.sha | select(test("^[0-9a-f]{40}$"))')
# Verify the archive against GitHub's commit tree before running any candidate code.
curl --disable --noproxy '*' --proto '=https' -fsS --max-time 120 --max-filesize 150000000 \
  "https://codeload.github.com/kyriswu/huahuo-agent/tar.gz/$sha" -o "$work/source.tar.gz"
mkdir "$work/repo"
tar -xzf "$work/source.tar.gz" --strip-components=1 --no-same-owner -C "$work/repo"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git -C "$work/repo" init -q
git -C "$work/repo" add -f -- .
[[ $(git -C "$work/repo" write-tree) == "$tree" ]] || exit 1
git -C "$work/repo" archive --format=tar.gz -o "$work/source.tar.gz" "$tree"
export ALIBABA_CLOUD_IGNORE_PROFILE=TRUE ALIBABA_CLOUD_CLI_PLUGIN_AUTO_INSTALL=false
meta=http://100.100.100.200/latest
request=(curl --disable --noproxy '*' -fsS --connect-timeout 2 --max-time 6)
token=$("${request[@]}" -X PUT -H 'X-aliyun-ecs-metadata-token-ttl-seconds: 60' "$meta/api/token")
metadata() {
  printf 'X-aliyun-ecs-metadata-token: %s\n' "$token" | "${request[@]}" -H @- "$meta/meta-data/$1"
}
[[ $(metadata instance-id) == "$HUAHUO_PRODUCTION_INSTANCE_ID" ]] || exit 1
role=$(metadata ram/security-credentials/)
[[ $role =~ ^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$ ]] || exit 1
metadata "ram/security-credentials/$role" >"$work/sts.json"
unset token
export ALIBABA_CLOUD_ACCESS_KEY_ID=$(jq -er .AccessKeyId "$work/sts.json")
export ALIBABA_CLOUD_ACCESS_KEY_SECRET=$(jq -er .AccessKeySecret "$work/sts.json")
export ALIBABA_CLOUD_SECURITY_TOKEN=$(jq -er .SecurityToken "$work/sts.json")
aliyun sts GetCallerIdentity --region cn-beijing --retry-count 0 --yes | jq -e '.AccountId == "1472289886746775"' >/dev/null
export AGENT_RELEASE_ENVIRONMENT=production HUAHUO_PRODUCTION_ACK_ENDPOINT
export KUBECONFIG=$work/production-kubeconfig AGENT_K8S_NAMESPACE=ns-applications AGENT_K8S_CONTEXT=huahuo-agent-production
export AGENT_K8S_SERVICE_SMOKE=true AGENT_IMAGE_REPOSITORY=$repository
scripts=$work/repo/scripts/kubernetes
bash "$scripts/refresh-test-credentials.sh" cn-beijing "$HUAHUO_PRODUCTION_ACK_CLUSTER_ID" "$KUBECONFIG" >&2
bash "$scripts/acr-auth.sh" cn-beijing "${HUAHUO_PRODUCTION_ACR_INSTANCE:?}" "$repository" "$work" >&2
unset ALIBABA_CLOUD_ACCESS_KEY_ID ALIBABA_CLOUD_ACCESS_KEY_SECRET ALIBABA_CLOUD_SECURITY_TOKEN
printf '%s\n' "$sha" >"$work/source-sha"
printf '%s\n' "$repository" >"$work/image-repository"
digest=$(bash "$scripts/build-agent-image.sh" "$work")
[[ $digest =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
main_tip
active_job
bash "$scripts/deploy.sh" production "$digest" >&2
printf 'PRODUCTION_OK agent %s %s@%s\n' "$sha" "$repository" "$digest"
