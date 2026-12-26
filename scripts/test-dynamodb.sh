#!/usr/bin/env bash
# Runs the DynamoDB adapter tests against a throwaway DynamoDB Local container.
set -euo pipefail
cd "$(dirname "$0")/.."

image="${DYNAMODB_IMAGE:-amazon/dynamodb-local:latest}"
port="${DYNAMODB_PORT:-8000}"

container="$(docker run -d -p "127.0.0.1:${port}:8000" "$image")"
trap 'docker rm -f "$container" >/dev/null' EXIT

# An unsigned request gets a 400, which still shows that the server is up.
curl -sS -o /dev/null --retry 30 --retry-delay 1 --retry-all-errors "http://127.0.0.1:${port}" 2>/dev/null

DYNAMODB_ENDPOINT="http://127.0.0.1:${port}" npx vitest run --config vitest.integration.config.ts
