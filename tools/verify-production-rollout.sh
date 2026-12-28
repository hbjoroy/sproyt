#!/usr/bin/env bash
set -euo pipefail

# Git for Windows may use native curl and jq with CRLF output.
if [[ -n "${MSYSTEM:-}" ]]; then
  curl() { command curl "$@" | sed 's/\r$//'; }
  jq() { command jq -b "$@"; }
  export -f curl jq
fi

usage() {
  cat >&2 <<'EOF'
usage: verify-production-rollout.sh <app-revision> <image-digest> [gitops-revision] [component-inventory.json]

Read-only verification of the Argo CD and Kubernetes rollout plus the public
anonymous OIDC boundary. The current kubectl context must point at the target
cluster. gitops-revision is optional. For a chart-only update, set SPROYT_CHART_REVISION to its exact Git commit.
EOF
  exit 2
}

app_revision=${1:-}
chart_revision=${SPROYT_CHART_REVISION:-$app_revision}
image_digest=${2:-}
gitops_revision=${3:-}
inventory=${4:-}
components_verified=false
[[ -n "$app_revision" && "$app_revision" =~ ^[0-9a-f]{40}$ ]] || usage
[[ "$chart_revision" =~ ^[0-9a-f]{40}$ ]] || usage
[[ "$image_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || usage
if [[ -n "$gitops_revision" && ! "$gitops_revision" =~ ^[0-9a-f]{7,40}$ ]]; then
  usage
fi

for command in kubectl jq curl; do
  command -v "$command" >/dev/null || {
    echo "required command is missing: $command" >&2
    exit 1
  }
done

argocd_namespace=${ARGOCD_NAMESPACE:-argocd}
namespace=${SPROYT_NAMESPACE:-sproyt}
root_application=${SPROYT_ROOT_APPLICATION:-rocket-applications}
application=${SPROYT_APPLICATION:-sproyt}
deployment=${SPROYT_DEPLOYMENT:-sproyt-sproyt}
service=${SPROYT_SERVICE:-sproyt-sproyt}
public_url=${SPROYT_PUBLIC_URL:-https://sproyt.bjoroy.me}
issuer=${SPROYT_OIDC_ISSUER:-https://sproyt-security.bjoroy.me/application/o/sproyt/}
authorization_prefix=${SPROYT_OIDC_AUTHORIZATION_PREFIX:-https://sproyt-security.bjoroy.me/application/o/authorize/}
expected_image="oci.bjoroy.me/sproyt/sproyt@$image_digest"

root=$(kubectl -n "$argocd_namespace" get application "$root_application" -o json)
child=$(kubectl -n "$argocd_namespace" get application "$application" -o json)
workload=$(kubectl -n "$namespace" get deployment "$deployment" -o json)

jq -e '.status.sync.status == "Synced" and .status.health.status == "Healthy"' \
  >/dev/null <<<"$root"
jq -e '.status.sync.status == "Synced" and .status.health.status == "Healthy"' \
  >/dev/null <<<"$child"

actual_chart_revision=$(jq -r \
  '.spec.sources[] | select(.repoURL | endswith("/sproyt.git")) | .targetRevision' \
  <<<"$child")
[[ "$actual_chart_revision" == "$chart_revision" ]] || {
  echo "Argo CD child revision mismatch: expected $chart_revision, got $actual_chart_revision" >&2
  exit 1
}

if [[ -n "$gitops_revision" ]]; then
  actual_gitops_revision=$(jq -r '.status.sync.revision' <<<"$root")
  [[ "$actual_gitops_revision" == "$gitops_revision"* ]] || {
    echo "Argo CD root revision mismatch: expected prefix $gitops_revision, got $actual_gitops_revision" >&2
    exit 1
  }
fi

actual_image=$(jq -r '.spec.template.spec.containers[] | select(.name == "sproyt") | .image' \
  <<<"$workload")
[[ "$actual_image" == "$expected_image" ]] || {
  echo "deployment image mismatch: expected $expected_image, got $actual_image" >&2
  exit 1
}

minimum=2
if [[ "$namespace" == sproyt-canary ]]; then minimum=1; fi
jq -e --argjson minimum "$minimum" '
  (.spec.replicas >= $minimum) and
  (.status.observedGeneration == .metadata.generation) and
  (.status.updatedReplicas == .spec.replicas) and
  (.status.availableReplicas == .spec.replicas) and
  (.status.unavailableReplicas // 0 == 0)
' >/dev/null <<<"$workload"

ready_endpoints=$(kubectl -n "$namespace" get endpointslice \
  -l "kubernetes.io/service-name=$service" -o json | jq \
  '[.items[].endpoints[] | select(.conditions.ready != false)] | length')
[[ "$ready_endpoints" -ge "$minimum" ]] || {
  echo "expected at least $minimum ready service endpoints, got $ready_endpoints" >&2
  exit 1
}

health=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  "$public_url/healthz")
readiness=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  "$public_url/readyz")
version=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  "$public_url/versionz")
[[ "$health" == "ok" ]] || { echo "unexpected health response: $health" >&2; exit 1; }
[[ "$readiness" == "ready" ]] || {
  echo "unexpected readiness response: $readiness" >&2
  exit 1
}
jq -e --arg revision "$app_revision" \
  '.service == "sproyt" and .revision == $revision and (.version | type == "string")' \
  >/dev/null <<<"$version" || {
  echo "public revision mismatch: expected $app_revision, got $version" >&2
  exit 1
}

read -r root_status root_redirect < <(curl --silent --show-error --output /dev/null \
  --connect-timeout 10 --max-time 30 --write-out '%{http_code} %{redirect_url}\n' \
  "$public_url/")
[[ "$root_status" == "303" && "$root_redirect" == "$public_url/auth/login" ]] || {
  echo "anonymous root did not redirect to login: $root_status $root_redirect" >&2
  exit 1
}

read -r login_status login_redirect < <(curl --silent --show-error --output /dev/null \
  --connect-timeout 10 --max-time 30 --write-out '%{http_code} %{redirect_url}\n' \
  "$public_url/auth/login")
[[ "$login_status" == "303" && "$login_redirect" == "${authorization_prefix}"* ]] || {
  echo "login did not redirect to the configured issuer: $login_status $login_redirect" >&2
  exit 1
}

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
"$script_dir/verify-oidc-provider.sh" "$issuer" >/dev/null

if [[ -n "$inventory" ]]; then
  "${SPROYT_PYTHON:-python3}" "$script_dir/verify_components.py" "$inventory" "$namespace" "$gitops_revision" "$chart_revision" <<<"$version"
  components_verified=true
fi

jq -n \
  --argjson componentsVerified "$components_verified" \
  --arg chartRevision "$chart_revision" --arg appRevision "$app_revision" \
  --arg image "$expected_image" \
  --argjson replicas "$(jq '.spec.replicas' <<<"$workload")" \
  --argjson readyEndpoints "$ready_endpoints" \
  --arg publicUrl "$public_url" \
  --arg issuer "$issuer" \
  --arg publicRevision "$(jq -r '.revision' <<<"$version")" \
  '{status:"verified", componentsVerified:$componentsVerified, appRevision:$appRevision, chartRevision:$chartRevision, image:$image, replicas:$replicas,
    readyEndpoints:$readyEndpoints, publicUrl:$publicUrl, issuer:$issuer,
    publicRevision:$publicRevision}'
