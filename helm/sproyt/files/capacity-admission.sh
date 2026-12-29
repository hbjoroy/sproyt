set -eu
tmp=${TMPDIR:-/tmp}
extra=2
if [ "$PHASE" = web ]; then
  sa=${SERVICEACCOUNT_DIR:-/var/run/secrets/kubernetes.io/serviceaccount}
  # The Table response contains readiness, image and metadata. No pod spec is requested.
  code=$(curl --silent --show-error --max-time 8 --cacert "$sa/ca.crt" \
    -H "Authorization: Bearer $(cat "$sa/token")" \
    -H 'Accept: application/json;as=Table;g=meta.k8s.io;v=v1' \
    -o "$tmp/deployment" -w '%{http_code}' \
    "https://kubernetes.default.svc/apis/apps/v1/namespaces/$NAMESPACE/deployments/$WEB_NAME?includeObject=Metadata")
  case "$code" in
    200)
      compact=$(tr -d '[:space:]' <"$tmp/deployment")
      # Missing columns, old images and partially applied/rolling Deployments all cost full overlap.
      if ! printf '%s' "$compact" | grep -Fq "\"sproyt.me/web-capacity-revision\":\"$WEB_REVISION\"" ||
         ! printf '%s' "$compact" | grep -Fq "\"cells\":[\"$WEB_NAME\",\"$WEB_REPLICAS/$WEB_REPLICAS\",$WEB_REPLICAS,$WEB_REPLICAS," ||
         ! printf '%s' "$compact" | grep -Fq "\"sproyt\",\"$WEB_IMAGE\","; then
        extra=$WEB_OVERLAP
      fi
      ;;
    404) extra=$WEB_OVERLAP ;;
    *) echo "Capacity check could not read Deployment (HTTP $code)." >&2; exit 1 ;;
  esac
fi
# Only the full production web rollout may wait for spare connections.
# The Job deadline bounds real elapsed time including SQL and network calls.
waits=0
sample=0
while [ "$sample" -lt 3 ]; do
  result=$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -v extra="$extra" -f "$tmp/admission.sql")
  available=${result%|*}
  case "${available#-}" in ''|*[!0-9]*) echo "Invalid capacity result." >&2; exit 1 ;; esac
  case "$result" in
    *'|1')
      [ "$available" -ge "$((extra + 2))" ] || exit 1
      sample=$((sample + 1))
      echo "Capacity sample $sample: adjusted headroom $available, phase $PHASE, increment $extra, reserve 2."
      if [ "$sample" -lt 3 ]; then sleep 5; fi ;;
    *'|0')
      echo "Capacity held: sample $((sample + 1)), adjusted headroom $available, phase $PHASE, increment $extra, reserve 2." >&2
      if [ "$PHASE" != web ] || [ "$extra" != 11 ] || [ "$waits" -ge 85 ]; then exit 1; fi
      sample=0
      waits=$((waits + 1))
      sleep 10 ;;
    *) echo "Invalid capacity decision." >&2; exit 1 ;;
  esac
done
