#!/usr/bin/env bash
# Runs the production image and checks that it serves requests and shuts down cleanly.
# Usage: scripts/smoke-docker.sh <image>
set -euo pipefail

image="${1:?usage: smoke-docker.sh <image>}"
port="${SMOKE_PORT:-3000}"
base="http://127.0.0.1:${port}"

container="$(docker run -d -p "127.0.0.1:${port}:3000" "$image")"
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || true; fi
  docker rm -f "$container" >/dev/null
}
trap cleanup EXIT

curl -fsS --retry 30 --retry-delay 1 --retry-all-errors "$base/health" | jq -e '.status == "ok"'

curl -fsS -H 'content-type: application/json' \
  --data '{
    "config": {"ttlSeconds": 60, "inFlightLockTimeoutSeconds": 5},
    "incoming": {
      "idempotencyKey": "smoke-1", "method": "POST", "path": "/orders",
      "body": {"a": 1}, "receivedAt": "2026-01-01T00:00:00.000Z"
    },
    "now": "2026-01-01T00:00:00.000Z"
  }' "$base/v1/idempotency/evaluate" |
  jq -e '.action == "EXECUTE_NEW" and .reasonCode == "NEW_KEY"'

docker stop --time 10 "$container" >/dev/null
exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$container")"
if [ "$exit_code" -ne 0 ]; then
  echo "Container exited with $exit_code after SIGTERM; expected a graceful shutdown (0)." >&2
  exit 1
fi
echo "Docker smoke test passed."
