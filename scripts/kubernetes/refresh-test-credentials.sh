#!/bin/bash
set +x
set -euo pipefail
umask 077

stage=''
failure=AGENT_CREDENTIAL_INPUT_INVALID
cleanup() {
  local status=$?
  if [[ -n "$stage" ]]; then rm -rf -- "$stage" >/dev/null 2>&1 || status=1; fi
  if (( status != 0 )); then printf '%s\n' "$failure" >&2; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

[[ $# == 3 ]] || exit 1
region=$1
cluster=$2
destination=$3
endpoint=https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443
[[ "$region" == cn-beijing && "$cluster" == c9a2fc630daa742ee85b5d0e2e7bbbaac ]] || exit 1
[[ "$destination" == /*/test-kubeconfig && "$destination" != *'/../'* && "$destination" != *'/./'* ]] || exit 1
directory=${destination%/*}
[[ -d "$directory" && ! -L "$directory" && -O "$directory" && ! -L "$destination" ]] || exit 1
if [[ -e "$destination" ]]; then [[ -f "$destination" && -O "$destination" ]] || exit 1; fi
[[ ${ALIBABA_CLOUD_ACCESS_KEY_ID:-} == STS.* && -n ${ALIBABA_CLOUD_ACCESS_KEY_SECRET:-} &&
  -n ${ALIBABA_CLOUD_SECURITY_TOKEN:-} ]] || exit 1
export ALIBABA_CLOUD_IGNORE_PROFILE=TRUE ALIBABA_CLOUD_CLI_PLUGIN_AUTO_INSTALL=false

failure=AGENT_CREDENTIAL_BUSY
exec 8<"$directory"
flock -n 8 || exit 1
failure=AGENT_CREDENTIAL_WRITE_FAILED
stage=$(mktemp -d "$directory/.refresh.XXXXXXXX")

failure=AGENT_CREDENTIAL_CLOUD_ACCESS_FAILED
timeout --kill-after=5s 25s aliyun cs DescribeClusterUserKubeconfig --region "$region" \
  --ClusterId "$cluster" --PrivateIpAddress true --TemporaryDurationMinutes 15 --retry-count 0 --yes \
  >"$stage/cloud.json" 2>/dev/null
failure=AGENT_CREDENTIAL_CONFIG_INVALID
jq -e '(.expiration | fromdateiso8601) > (now + 600) and
  (.config | type == "string" and length > 0 and length <= 65536)' "$stage/cloud.json" >/dev/null 2>&1
jq -r '.config' "$stage/cloud.json" >"$stage/issuer-source"
KUBECTL_KUBERC=false kubectl --kubeconfig "$stage/issuer-source" config view --minify --raw -o json \
  >"$stage/issuer-view.json" 2>/dev/null
# Accept inline certificate credentials only. Never execute a kubeconfig plugin,
# follow a proxy or read certificate/key paths supplied by the API response.
jq -e '(.clusters | length == 1) and (.contexts | length == 1) and (.users | length == 1) and
  (.clusters[0].cluster | .["insecure-skip-tls-verify"] != true and .["proxy-url"] == null and
    (.["certificate-authority-data"] | type == "string" and length > 0)) and
  (.users[0].user | keys == ["client-certificate-data","client-key-data"] and
    all(.[]; type == "string" and length > 0))' "$stage/issuer-view.json" >/dev/null 2>&1
failure=AGENT_CREDENTIAL_TARGET_MISMATCH
jq -e --arg endpoint "$endpoint" '.clusters[0].cluster.server == $endpoint' "$stage/issuer-view.json" >/dev/null 2>&1
jq '{apiVersion:"v1",kind:"Config",
  clusters:[{name:"ack-test",cluster:{server:.clusters[0].cluster.server,
    "certificate-authority-data":.clusters[0].cluster["certificate-authority-data"]}}],
  contexts:[{name:"token-issuer",context:{cluster:"ack-test",user:"token-issuer"}}],
  "current-context":"token-issuer",users:[{name:"token-issuer",user:.users[0].user}]}' \
  "$stage/issuer-view.json" >"$stage/issuer.json"

failure=AGENT_CREDENTIAL_TOKEN_ISSUE_FAILED
printf '%s\n' '{"apiVersion":"authentication.k8s.io/v1","kind":"TokenRequest","spec":{"expirationSeconds":7200}}' |
  KUBECTL_KUBERC=false timeout --kill-after=5s 25s kubectl --kubeconfig "$stage/issuer.json" \
    --request-timeout=20s create \
    --raw=/api/v1/namespaces/ns-applications/serviceaccounts/huahuo-agent-release/token -f - \
    >"$stage/token.json" 2>/dev/null
failure=AGENT_CREDENTIAL_TOKEN_INVALID
jq -e '(.status.token | type == "string" and length <= 16384 and
  test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$")) and
  (.status.expirationTimestamp | fromdateiso8601) > (now + 1800) and
  (.status.expirationTimestamp | fromdateiso8601) <= (now + 7500)' "$stage/token.json" >/dev/null 2>&1
jq --slurpfile token "$stage/token.json" '{apiVersion:"v1",kind:"Config",
  clusters:[{name:"ack-test",cluster:{server:.clusters[0].cluster.server,
    "certificate-authority-data":.clusters[0].cluster["certificate-authority-data"]}}],
  contexts:[{name:"huahuo-agent-test",context:{cluster:"ack-test",user:"huahuo-agent-release",namespace:"ns-applications"}}],
  "current-context":"huahuo-agent-test",
  users:[{name:"huahuo-agent-release",user:{token:$token[0].status.token}}]}' \
  "$stage/issuer.json" >"$stage/candidate"

failure=AGENT_CREDENTIAL_VERIFY_FAILED
kube=(timeout --kill-after=5s 20s kubectl --kubeconfig "$stage/candidate" --context=huahuo-agent-test
  --namespace=ns-applications --request-timeout=15s)
KUBECTL_KUBERC=false "${kube[@]}" auth whoami -o json >"$stage/identity.json" 2>/dev/null
jq -e '.status.userInfo.username == "system:serviceaccount:ns-applications:huahuo-agent-release"' \
  "$stage/identity.json" >/dev/null 2>&1
KUBECTL_KUBERC=false "${kube[@]}" get deployment/huahuo-agent -o name >/dev/null 2>&1

failure=AGENT_CREDENTIAL_WRITE_FAILED
chmod 0600 "$stage/candidate"
mv -f -- "$stage/candidate" "$destination"
printf '%s\n' AGENT_TEST_CREDENTIAL_REFRESHED
