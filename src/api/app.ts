import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider
} from 'fastify-type-provider-zod';
import { evaluateIdempotency } from '../domain/index.js';
import {
  EvaluateIdempotencyRequestSchema,
  HealthResponseSchema,
  IdempotencyDecisionSchema,
  ProblemDetailsSchema
} from '../schemas/index.js';
import { sendProblem } from './problem.js';

export interface BuildAppOptions {
  logger?: boolean;
  enableDocs?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const {
    logger = false,
    enableDocs = process.env.ENABLE_DOCS !== 'false'
  } = options;

  const app = Fastify({ logger }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  if (enableDocs) {
    await app.register(fastifySwagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'idempotency-guard-engine API',
          description:
            'Pure, zero-I/O deterministic engine for HTTP/event idempotency key evaluation, payload fingerprinting, in-flight lock detection, and replay gating.',
          version: '1.0.0'
        },
        tags: [
          { name: 'System', description: 'Service health and diagnostics' },
          { name: 'Idempotency', description: 'Deterministic idempotency key evaluation and replay gating' }
        ]
      },
      transform: jsonSchemaTransform
    });

    await app.register(fastifySwaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: false
      }
    });
  }

  app.setErrorHandler(sendProblem);

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Service health check',
        response: {
          200: HealthResponseSchema
        }
      }
    },
    async () => ({
      status: 'ok' as const,
      service: 'idempotency-guard-engine' as const,
      version: '1.0.0'
    })
  );

  app.post(
    '/v1/idempotency/evaluate',
    {
      schema: {
        tags: ['Idempotency'],
        summary: 'Evaluate an incoming HTTP/event idempotency request deterministically',
        body: EvaluateIdempotencyRequestSchema,
        response: {
          200: IdempotencyDecisionSchema,
          400: ProblemDetailsSchema,
          422: ProblemDetailsSchema
        }
      }
    },
    async (request, reply) => {
      const decision = evaluateIdempotency(request.body);
      return reply.code(200).send(decision);
    }
  );

  return app;
}
