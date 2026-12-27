# idempotency-guard-engine

Pure, zero-I/O deterministic TypeScript engine for HTTP/event idempotency key evaluation, canonical payload fingerprinting, in-flight lock detection, and replay gating—packaged across four runtime targets (ESM library, standalone Node.js server, Docker container, and AWS Lambda).

## Zero-I/O Domain Boundary

Everything under `src/domain/` is strictly isolated from I/O, external frameworks, wall-clock timers, and randomness:

- **Allowed imports inside `src/domain/`:** `node:crypto` and internal `./` domain modules only.
- **Forbidden inside `src/domain/`:** HTTP servers, databases, filesystem access, `zod`, `Date.now()`, `Math.random()`, `process.env`, and timers.
- **Automated enforcement:** `tests/domain/zero-io-boundary.test.ts` statically inspects all `src/domain/**/*.ts` files on every test run and CI execution.
- **Lean library consumers:** `fastify`, `@fastify/swagger`, `@fastify/swagger-ui`, `fastify-type-provider-zod`, and `@fastify/aws-lambda` live in `optionalDependencies` so importing `"idempotency-guard-engine"` (`"."`) never pulls in HTTP or AWS Lambda code.

## Decision Flow

```mermaid
flowchart TD
    IN["Incoming Request + Existing Record (optional) + Config + now"] --> HASH["Canonical JSON Serializer + SHA-256 Request Hash"]
    HASH --> KEY{"Key Valid?\n(!empty && len <= maxKeyLength)"}
    KEY -- "No" --> INV["REJECT_INVALID_KEY\nHTTP 400 · EMPTY_KEY | KEY_TOO_LONG"]
    KEY -- "Yes" --> EXISTS{"Existing Record\nPresent?"}
    EXISTS -- "No" --> NEW["EXECUTE_NEW\nHTTP 202 · NEW_KEY\nnextRecordState: IN_FLIGHT"]
    EXISTS -- "Yes" --> TTL{"now >= expiresAt?\n(TTL Expired)"}
    TTL -- "Yes" --> EXPIRED["EXECUTE_NEW\nHTTP 202 · EXPIRED_KEY_RECLAIMED\nnextRecordState: IN_FLIGHT"]
    TTL -- "No" --> MATCH{"existing.requestHash\n== requestHash?"}
    MATCH -- "No" --> MISMATCH["REJECT_PAYLOAD_MISMATCH\nHTTP 422 · PAYLOAD_HASH_CONFLICT"]
    MATCH -- "Yes" --> STATUS{"existing.status"}
    STATUS -- "COMPLETED" --> REPLAY["REPLAY_CACHED_RESPONSE\nHTTP 200 · CACHED_HIT\nreplayedResponse"]
    STATUS -- "IN_FLIGHT" --> LOCK{"now < lockedUntil?"}
    LOCK -- "Yes" --> INFLIGHT["REJECT_IN_FLIGHT\nHTTP 409 · CONCURRENT_IN_FLIGHT\nretryAfterSeconds"]
    LOCK -- "No (Stale)" --> STALE["EXECUTE_NEW\nHTTP 202 · STALE_LOCK_RECLAIMED\nnextRecordState: IN_FLIGHT"]
```

## Request Fingerprinting

The request hash covers the method, path, body, and any headers you pass. Object key order and header name case do not affect it.

- **Bodies follow JSON rules.** `toJSON` is honoured, so a `Date` hashes as its ISO string, and `undefined` properties are dropped.
- **Values JSON cannot represent are rejected.** `BigInt`, `NaN`, `Infinity`, functions, `Map`, `Set`, and typed arrays throw a `DomainValidationError` with code `UNSUPPORTED_PAYLOAD_VALUE`. Convert them before evaluating.
- **Conflicting headers are rejected.** Two names that differ only by case but have different values throw `CONFLICTING_HEADERS`.

## Sample Request & Response

### `POST /v1/idempotency/evaluate`

**Request:**

```json
{
  "config": {
    "ttlSeconds": 86400,
    "inFlightLockTimeoutSeconds": 30,
    "maxKeyLength": 255,
    "hashAlgorithm": "sha256",
    "allowEmptyKey": false
  },
  "incoming": {
    "idempotencyKey": "idem-charge-2026-0001",
    "method": "POST",
    "path": "/v1/payments/charge",
    "body": {
      "currency": "USD",
      "amountCents": 4999
    },
    "receivedAt": "2026-07-01T12:00:00.000Z"
  },
  "now": "2026-07-01T12:00:00.000Z"
}
```

**Response (`200 OK`):**

```json
{
  "decisionId": "f1b3c8...",
  "action": "EXECUTE_NEW",
  "httpStatus": 202,
  "requestHash": "9e4a12...",
  "nextRecordState": {
    "idempotencyKey": "idem-charge-2026-0001",
    "requestHash": "9e4a12...",
    "status": "IN_FLIGHT",
    "createdAt": "2026-07-01T12:00:00.000Z",
    "expiresAt": "2026-07-02T12:00:00.000Z",
    "lockedUntil": "2026-07-01T12:00:30.000Z"
  },
  "reasonCode": "NEW_KEY",
  "auditTrail": [
    {
      "step": "REQUEST_FINGERPRINT",
      "outcome": "COMPUTED",
      "detail": "Computed sha256 request hash 9e4a12....",
      "timestamp": "2026-07-01T12:00:00.000Z"
    },
    {
      "step": "KEY_VALIDATION",
      "outcome": "PASSED",
      "detail": "Accepted idempotency key of length 21.",
      "timestamp": "2026-07-01T12:00:00.000Z"
    },
    {
      "step": "RECORD_LOOKUP",
      "outcome": "MISS",
      "detail": "No existing idempotency record found; acquiring new IN_FLIGHT lock.",
      "timestamp": "2026-07-01T12:00:00.000Z"
    }
  ]
}
```

Validation and domain invariant errors return RFC 7807 `application/problem+json` (`400` or `422`).

## Four Deployment Targets

### 1. Importable ESM Library

Subpath exports:
- `"idempotency-guard-engine"` → pure zero-I/O domain engine (`evaluateIdempotency`, `completeIdempotencyRecord`, `computeRequestHash`, `canonicalJson`)
- `"idempotency-guard-engine/schemas"` → strict OpenAPI 3.1-compatible Zod schemas
- `"idempotency-guard-engine/api"` → `buildApp()` Fastify application factory
- `"idempotency-guard-engine/dynamodb"` → `DynamoDbIdempotencyStore`, a storage adapter with atomic locking

```ts
import {
  completeIdempotencyRecord,
  evaluateIdempotency
} from 'idempotency-guard-engine';

const decision = evaluateIdempotency({
  config: { ttlSeconds: 86_400, inFlightLockTimeoutSeconds: 30 },
  incoming: {
    idempotencyKey: 'idem-order-42',
    method: 'POST',
    path: '/v1/orders',
    body: { b: 2, a: 1 },
    receivedAt: '2026-07-01T12:00:00.000Z'
  },
  now: '2026-07-01T12:00:00.000Z'
});

if (decision.action === 'EXECUTE_NEW' && decision.nextRecordState) {
  // Persist decision.nextRecordState (IN_FLIGHT), execute handler, then complete:
  const completed = completeIdempotencyRecord({
    record: decision.nextRecordState,
    response: { statusCode: 201, body: { orderId: 'ord_42' } },
    completedAt: '2026-07-01T12:00:01.000Z'
  });
}
```

### 2. Standalone Node.js Server

```bash
npm ci
npm run build
PORT=3000 HOST=0.0.0.0 npm start
# Swagger UI: http://localhost:3000/docs (set ENABLE_DOCS=false to disable)
# Health check: http://localhost:3000/health
```

Handles `SIGINT` and `SIGTERM` for graceful shutdown.

### 3. Multi-Stage Docker Container (Node 24 Alpine)

```bash
docker build -t idempotency-guard-engine:latest .
docker run --rm -p 3000:3000 -e ENABLE_DOCS=true idempotency-guard-engine:latest
```

### 4. AWS Lambda Adapter

`dist/lambda.js` exports a lazily cached `handler` wrapping `awsLambdaFastify(app)` with `enableDocs: false` for API Gateway HTTP API (v2) events. The build bundles it with its dependencies, so the deployment package needs only two files:

```bash
npm run build
zip function.zip package.json dist/lambda.js
# Lambda handler entrypoint: dist/lambda.handler
```

`package.json` must be included because it marks the bundle as an ES module.

## DynamoDB Storage

The engine only makes decisions. `DynamoDbIdempotencyStore` persists them, using conditional writes so that at most one concurrent caller gets the lock for a key.

```bash
npm install idempotency-guard-engine @aws-sdk/client-dynamodb
```

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDbIdempotencyStore } from 'idempotency-guard-engine/dynamodb';

const store = new DynamoDbIdempotencyStore({
  client: new DynamoDBClient({}),
  tableName: 'idempotency'
});

const { decision, lock } = await store.begin({
  config: { ttlSeconds: 86_400, inFlightLockTimeoutSeconds: 30 },
  incoming
});

if (!lock) {
  // Replay decision.replayedResponse, or reject with decision.httpStatus.
  return respond(decision);
}

const response = await chargeCustomer(incoming);
await store.complete(lock, response);
```

- **Failures:** if the operation failed and had no effect, call `store.release(lock)` so a retry can run at once. If you can't be sure, leave the lock to time out.
- **Lock timeout:** set `inFlightLockTimeoutSeconds` above the longest time the operation can take. After it passes, a duplicate may execute again. If that happens, the first caller's `complete` throws `IdempotencyLockLostError` instead of overwriting the new holder.
- **Shared tables:** keys are global within a table. Prefix `idempotencyKey` with the tenant or account ID so that one customer can never replay another's response.
- **Response size:** responses are stored as JSON, and a DynamoDB item is limited to 400 KB.

Create the table with a string partition key named `pk`, and enable TTL on `ttl` so DynamoDB deletes expired records:

```bash
aws dynamodb create-table --table-name idempotency \
  --attribute-definitions AttributeName=pk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST
aws dynamodb wait table-exists --table-name idempotency
aws dynamodb update-time-to-live --table-name idempotency \
  --time-to-live-specification Enabled=true,AttributeName=ttl
```

The caller needs `dynamodb:PutItem` and `dynamodb:DeleteItem` on the table.

## Development & Verification

```bash
npm run typecheck
npm test
npm run build
```

These checks need Docker, `curl`, and `jq`. CI runs them all on every pull request:

```bash
npm run smoke:lambda                                  # after npm run build
npm run test:dynamodb                                 # adapter tests against DynamoDB Local
docker build -t idempotency-guard-engine:latest .
npm run smoke:docker -- idempotency-guard-engine:latest
```

## Releasing

Publishing a GitHub Release runs `.github/workflows/publish.yml`, which repeats all CI checks and then publishes to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers/), so no npm token is stored in the repository.

1. Run `npm version <patch|minor|major>` on a branch and merge it.
2. Create a GitHub Release from `main` with the tag `v<version>`. The workflow fails if the tag and `package.json` differ.

Prerelease versions such as `1.1.0-beta.1` are published under the `next` dist-tag.

One-time setup: npm requires the package to exist before a trusted publisher can be added, so publish the first version by hand (`npm login && npm publish`). Then, in the package's settings on npmjs.com, add a GitHub Actions trusted publisher for this repository with the workflow filename `publish.yml` and allow `npm publish`.

## License

[MIT](LICENSE)
