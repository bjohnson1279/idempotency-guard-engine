import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { DomainValidationError } from '../domain/index.js';

interface ValidationIssue {
  instancePath?: string;
  message?: string;
}

/** An expected HTTP error that should be returned as RFC 7807 problem details. */
export class ProblemError extends Error {
  constructor(
    readonly statusCode: number,
    readonly problemCode: string,
    message: string
  ) {
    super(message);
    this.name = 'Unprocessable Entity';
  }
}

/** Fastify error handler emitting RFC 7807 application/problem+json responses. */
export function sendProblem(
  error: FastifyError | ProblemError | DomainValidationError,
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  const contentType = 'application/problem+json; charset=utf-8';

  if (error instanceof DomainValidationError) {
    return reply
      .code(422)
      .header('content-type', contentType)
      .send({
        type: 'https://httpstatuses.com/422',
        title: 'Domain Validation Error',
        status: 422,
        detail: error.message,
        instance: request.url,
        code: error.code
      });
  }

  if (error instanceof ProblemError) {
    return reply
      .code(error.statusCode)
      .header('content-type', contentType)
      .send({
        type: `https://httpstatuses.com/${error.statusCode}`,
        title: error.name,
        status: error.statusCode,
        detail: error.message,
        instance: request.url,
        code: error.problemCode
      });
  }

  if ('validation' in error && (error.code === 'FST_ERR_VALIDATION' || error.validation)) {
    const issues = (error.validation ?? []) as ValidationIssue[];
    return reply
      .code(400)
      .header('content-type', contentType)
      .send({
        type: 'https://httpstatuses.com/400',
        title: 'Validation Error',
        status: 400,
        detail: error.message || 'Request validation failed.',
        instance: request.url,
        errors: issues.map((issue) => ({
          path: issue.instancePath ? issue.instancePath.replace(/^\//, '').replace(/\//g, '.') : '',
          message: issue.message ?? 'Invalid value'
        }))
      });
  }

  const status =
    typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500;
  if (status >= 500) {
    request.log.error(error);
  }

  return reply
    .code(status)
    .header('content-type', contentType)
    .send({
      type: `https://httpstatuses.com/${status}`,
      title: status >= 500 ? 'Internal Server Error' : error.name || 'Request Error',
      status,
      detail: status >= 500 ? 'An unexpected error occurred.' : error.message,
      instance: request.url
    });
}
