#!/usr/bin/env bash
# Invokes dist/lambda.handler inside the AWS Lambda Node.js runtime image with API Gateway
# HTTP API (v2) events. node_modules is left out on purpose: the bundle must stand alone,
# because Lambda disables require() of ES modules and some Fastify dependencies rely on it.
# Requires: npm run build
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
image="${LAMBDA_IMAGE:-public.ecr.aws/lambda/nodejs:22}"
port="${SMOKE_PORT:-9000}"
url="http://127.0.0.1:${port}/2015-03-31/functions/function/invocations"

test -f "$root/dist/lambda.js" || { echo "dist/lambda.js is missing; run npm run build." >&2; exit 1; }

task="$(mktemp -d)"
container=""
cleanup() {
  local status=$?
  if [ -n "$container" ]; then
    if [ "$status" -ne 0 ]; then docker logs "$container" >&2 || true; fi
    docker rm -f "$container" >/dev/null
  fi
  rm -rf "$task"
}
trap cleanup EXIT

mkdir "$task/dist"
cp "$root/dist/lambda.js" "$task/dist/"
cp "$root/package.json" "$task/"
chmod -R a+rX "$task"

container="$(docker run -d -p "127.0.0.1:${port}:8080" -v "$task:/var/task:ro" "$image" dist/lambda.handler)"

# event <method> <path> [body]
event() {
  jq -n --arg method "$1" --arg path "$2" --arg body "${3:-}" '{
    version: "2.0", routeKey: "$default", rawPath: $path, rawQueryString: "",
    headers: {"content-type": "application/json", host: "example.com"},
    requestContext: {
      stage: "$default", requestId: "smoke",
      http: {method: $method, path: $path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "smoke"}
    },
    body: $body, isBase64Encoded: false
  }'
}

invoke() {
  event "$@" | curl -fsS --retry 30 --retry-delay 1 --retry-all-errors --data @- "$url"
}

invoke GET /health | jq -e '.statusCode == 200 and (.body | fromjson | .status == "ok")'

invoke POST /v1/idempotency/evaluate '{
  "config": {"ttlSeconds": 60, "inFlightLockTimeoutSeconds": 5},
  "incoming": {
    "idempotencyKey": "smoke-1", "method": "POST", "path": "/orders",
    "body": {"a": 1}, "receivedAt": "2026-01-01T00:00:00.000Z"
  },
  "now": "2026-01-01T00:00:00.000Z"
}' | jq -e '.statusCode == 200 and (.body | fromjson | .action == "EXECUTE_NEW")'

invoke POST /v1/idempotency/evaluate '{}' | jq -e '.statusCode == 400'

echo "Lambda smoke test passed."
