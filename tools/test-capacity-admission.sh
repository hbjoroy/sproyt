#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp" SERVICEACCOUNT_DIR="$tmp"
touch "$tmp/token" "$tmp/ca.crt"
cat >"$tmp/curl" <<'MOCK'
#!/bin/sh
cp "$TMPDIR/table" "$TMPDIR/deployment"
printf %s "$HTTP_CODE"
MOCK
cat >"$tmp/psql" <<'MOCK'
#!/bin/sh
echo "$*" >> "$TMPDIR/calls"
if [ -n "${SEQUENCE:-}" ]; then
  sed -n "$(wc -l < "$TMPDIR/calls")p" "$TMPDIR/sequence"
elif [ "$DECISION" = "sql_error" ]; then
  exit 2
else
  echo "$DECISION"
fi
MOCK
printf '#!/bin/sh\nexit 0\n' >"$tmp/sleep"
chmod +x "$tmp/curl" "$tmp/psql" "$tmp/sleep"
export PATH="$tmp:$PATH" WEB_NAME=web WEB_IMAGE=local/app@sha256:fixture WEB_REPLICAS=2 WEB_OVERLAP=11
export NAMESPACE=sproyt DATABASE_URL=unused WEB_REVISION=fixture HTTP_CODE=200 DECISION='13|1'
printf '{"rows":[{"cells":["web","2/2",2,2,"1d","sproyt","%s","selector"],"object":{"metadata":{"labels":{"sproyt.me/web-capacity-revision":"fixture"}}}}]}' "$WEB_IMAGE" > "$tmp/table"
run() {
  : > "$tmp/calls"
  PHASE="$1" sh helm/sproyt/files/capacity-admission.sh
  test "$(grep -Fc -- "-v extra=$2 " "$tmp/calls")" -eq 3
}
run maintenance 2
run web 2
WEB_REVISION=changed run web 11
WEB_IMAGE=other run web 11
WEB_REPLICAS=1 run web 11
HTTP_CODE=404 run web 11
if HTTP_CODE=403 run web 2; then exit 1; fi
if DECISION='1|0' run maintenance 2; then exit 1; fi
# A hold resets the streak. Maintenance, canary, malformed data and SQL errors fail fast.
printf '%s\n' '13|1' '13|1' '12|0' '13|1' '14|1' '13|1' > "$tmp/sequence"
: > "$tmp/calls"
WEB_REVISION=changed SEQUENCE=1 PHASE=web sh helm/sproyt/files/capacity-admission.sh
test "$(wc -l < "$tmp/calls")" -eq 6
reject() {
  : > "$tmp/calls"
  if WEB_REVISION=changed PHASE="$1" WEB_OVERLAP="$2" DECISION="$3" sh helm/sproyt/files/capacity-admission.sh 2>/dev/null; then exit 1; fi
  test "$(wc -l < "$tmp/calls")" -eq "$4"
}
reject maintenance 11 '1|0' 1
reject web 4 '4|0' 1
reject web 11 '12|0' 86
reject web 11 '12|1' 1
reject web 11 'invalid|0' 1
reject web 11 sql_error 1
render() {
  helm template sproyt helm/sproyt -n sproyt --set capacityAdmission.enabled=true \
    --set 'capacityAdmission.apiServerCidrs[0]=127.0.0.1/32' --set heart.enabled=true \
    --set config.dbMaxConnections=3 --set config.oidcClientId=fixture --set config.environment=test --set mediaWorker.enabled=true "$@"
}
revision() { sed -n 's/^    sproyt.me\/web-capacity-revision: "\([^"]*\)"/\1/p'; }
deadlines=$(render | sed -n 's/^  activeDeadlineSeconds: //p')
grep -qx '900' <<< "$deadlines"
grep -qx '90' <<< "$deadlines"
base=$(render | revision)
test "${#base}" = 40
test "$base" = "$(render --set heart.image.tag=unrelated | revision)"
test "$base" != "$(render --set image.tag=new | revision)"
grep -Fq 'name: WEB_OVERLAP, value: "11"' <<< "$(render)"
grep -Fq 'SPROYT_DB_MAX_CONNECTIONS: "3"' <<< "$(render)"
if render --set config.dbMaxConnections=4 >/dev/null 2>&1; then exit 1; fi
if render --set config.dbMaxConnections=5 >/dev/null 2>&1; then exit 1; fi
if render --set heart.dbMaxConnections=3 >/dev/null 2>&1; then exit 1; fi
