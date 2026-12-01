#!/usr/bin/env bash
set -euo pipefail

chart=${1:-helm/sproyt}
digest=${2:-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}
issuer=https://sproyt-security.bjoroy.me/application/o/sproyt/
enrollment_flow_id=dcde5ce9-ca43-4003-8d0c-762e8554650c
helm_command=${HELM:-helm}

common=(
  --namespace sproyt
  --set "config.oidcIssuer=$issuer"
  --set config.oidcClientId=ci-client
)

if "$helm_command" template sproyt "$chart" "${common[@]}" >/dev/null 2>&1; then
  echo "production rendering unexpectedly accepted an empty image digest" >&2
  exit 1
fi

rendered=$(mktemp)
heart_rendered=$(mktemp)
clock_rendered=$(mktemp)
trap 'rm -f "$rendered" "$heart_rendered" "$clock_rendered"' EXIT
"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" \
  --set secret.existingSecret=sproyt-ci \
  --set "config.authentikEnrollmentFlowId=$enrollment_flow_id" \
  --set imagePullSecrets[0].name=oci-pull-secret \
  --set config.heartUrl=http://heart.heart.svc.cluster.local:3000 \
  --set 'networkPolicy.heartNamespaceSelector.matchLabels.kubernetes\.io/metadata\.name=heart' \
  --set networkPolicy.heartPodSelector.matchLabels.app=heart \
  --set networkPolicy.heartPort=3000 >"$rendered"

# No installation clock environment is emitted unless explicitly configured.
if grep -q 'SPROYT_CHAT_AGENT_DEFAULT_TIMEZONE' "$rendered"; then
  echo "unset clock default unexpectedly changed the runtime environment" >&2
  exit 1
fi
"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" \
  --set config.chatAgentDefaultTimezone=Europe/Oslo >"$clock_rendered"
grep -F -q 'SPROYT_CHAT_AGENT_DEFAULT_TIMEZONE: "Europe/Oslo"' "$clock_rendered"

image="oci.bjoroy.me/sproyt/sproyt@$digest"
test "$(grep -F -c "image: \"$image\"" "$rendered")" -eq 2
grep -F -q "checksum/config:" "$rendered"
grep -F -q "kubernetes.io/metadata.name: kube-system" "$rendered"
grep -F -q "kubernetes.io/metadata.name: heart" "$rendered"
grep -F -q "port: 3000" "$rendered"
grep -F -q "app: heart" "$rendered"
grep -F -q 'kubernetes.io/metadata.name: "sproyt"' "$rendered"
grep -F -q "SPROYT_AUTHENTIK_ENROLLMENT_FLOW_ID: \"$enrollment_flow_id\"" "$rendered"
grep -F -q 'SPROYT_AUTHENTIK_API_URL: "http://authentik-server.authentik.svc.cluster.local"' "$rendered"
grep -F -q -- '- name: SPROYT_AUTHENTIK_API_TOKEN' "$rendered"
grep -F -q 'key: SPROYT_AUTHENTIK_API_TOKEN' "$rendered"
grep -F -q 'kubernetes.io/metadata.name: authentik' "$rendered"
grep -F -q 'app.kubernetes.io/component: server' "$rendered"
grep -F -q 'port: 9000' "$rendered"
test "$(grep -F -c -- "- name: oci-pull-secret" "$rendered")" -eq 2
test "$(grep -F -c "serviceAccountName: default" "$rendered")" -eq 1

rollback_digest=sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
rollback_rendered=$(mktemp)
trap 'rm -f "$rendered" "$heart_rendered" "$clock_rendered" "$rollback_rendered"' EXIT
"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$rollback_digest" \
  --set "migration.image.digest=$digest" >"$rollback_rendered"
test "$(grep -F -c "image: \"oci.bjoroy.me/sproyt/sproyt@$rollback_digest\"" "$rollback_rendered")" -eq 1
test "$(grep -F -c "image: \"$image\"" "$rollback_rendered")" -eq 1

if "$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" \
  --set heart.enabled=true >/dev/null 2>&1; then
  echo "production Heart rendering unexpectedly accepted an empty Heart digest" >&2
  exit 1
fi

heart_digest=sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" \
  --set imagePullSecrets[0].name=oci-pull-secret \
  --set heart.enabled=true \
  --set "heart.image.digest=$heart_digest" >"$heart_rendered"

heart_image="oci.bjoroy.me/sproyt/heart@$heart_digest"
test "$(grep -F -c "image: \"$heart_image\"" "$heart_rendered")" -eq 3
grep -F -q 'SPROYT_HEART_URL: "http://sproyt-sproyt-heart:3000"' "$heart_rendered"
grep -F -q "name: sproyt-sproyt-heart" "$heart_rendered"
grep -F -q "app.kubernetes.io/part-of: sproyt" "$heart_rendered"
grep -F -q "key: HEART_DATABASE_URL" "$heart_rendered"
grep -F -q 'helm.sh/hook-weight: "-4"' "$heart_rendered"
grep -F -q 'helm.sh/hook-weight: "-3"' "$heart_rendered"
grep -F -q 'helm.sh/hook-weight: "-2"' "$heart_rendered"
grep -F -q 'args: ["bootstrap-definition", "/definitions/event-planning.yaml"]' "$heart_rendered"
grep -F -q 'name: sproyt-sproyt-heart-definitions' "$heart_rendered"
test "$(grep -F -c -- "- name: oci-pull-secret" "$heart_rendered")" -eq 5
cmp processes/event-planning.yaml "$chart/definitions/event-planning.yaml"

"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" --set heart.enabled=true \
  --set "heart.image.digest=$heart_digest" \
  --set config.processPilotEnabled=true \
  --set config.processOutboxEnabled=false \
  --set config.processPilotAssigneeId=00000000-0000-0000-0000-000000000001 >"$heart_rendered"
grep -F -q 'SPROYT_PROCESS_OUTBOX_ENABLED: "false"' "$heart_rendered"
grep -F -q 'SPROYT_PROCESS_PILOT_HEART_URL: "http://sproyt-sproyt-heart:3000"' "$heart_rendered"
grep -F -q 'args: ["bootstrap-definition", "/definitions/user-task-pilot.yaml"]' "$heart_rendered"
grep -F -q 'HEART_DB_MAX_CONNECTIONS' "$heart_rendered"

if "$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" --set heart.enabled=true \
  --set "heart.image.digest=$heart_digest" --set config.processPilotEnabled=true \
  --set config.processPilotRuntime=v2 \
  --set config.processPilotAssigneeId=00000000-0000-0000-0000-000000000001 >/dev/null 2>&1; then
  echo "v2 pilot unexpectedly accepted disabled Heart v2" >&2
  exit 1
fi
"$helm_command" template sproyt "$chart" "${common[@]}" \
  --set "image.digest=$digest" --set heart.enabled=true \
  --set "heart.image.digest=$heart_digest" --set heart.runtimeV2.enabled=true \
  --set config.processPilotEnabled=true --set config.processPilotRuntime=v2 \
  --set config.processPilotAssigneeId=00000000-0000-0000-0000-000000000001 >"$heart_rendered"
grep -F -q 'SPROYT_PROCESS_PILOT_RUNTIME: "v2"' "$heart_rendered"

echo "Helm delivery contract verified for $image with optional internal $heart_image"
