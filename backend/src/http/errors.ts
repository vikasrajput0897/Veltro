import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { MoneyError } from '../domain/money.js';
import { logger } from '../config/logger.js';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getRequestId(req?: Request): string {
  const existing = req?.header('x-request-id');
  if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
    return existing;
  }
  return `req_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function attachRequestId(req: Request, res: Response, next: NextFunction) {
  const rid = getRequestId(req);
  (req as Request & { requestId?: string }).requestId = rid;
  res.setHeader('x-request-id', rid);
  next();
}

export function reqId(req: Request): string {
  return (req as Request & { requestId?: string }).requestId ?? getRequestId(req);
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const requestId = reqId(req);
  res.setHeader('x-request-id', requestId);

  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      request_id: requestId,
      trace_id: requestId,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  if (err instanceof ZodError) {
    return res.status(422).json({
      error: 'Invalid request parameters',
      code: 'VALIDATION_ERROR',
      request_id: requestId,
      trace_id: requestId,
      details: {
        fields: err.errors.map((e) => ({
          path: e.path.join('.'),
          message: e.message,
        })),
      },
    });
  }

  if (err instanceof MoneyError) {
    return res.status(422).json({
      error: err.message,
      code: 'INVALID_AMOUNT',
      request_id: requestId,
      trace_id: requestId,
    });
  }

  logger.error({
    request_id: requestId,
    errName: err instanceof Error ? err.name : 'UnknownError',
    errMsg: err instanceof Error ? err.message : 'Unexpected server error',
  });

  return res.status(500).json({
    error: 'An unexpected error occurred',
    code: 'INTERNAL_ERROR',
    request_id: requestId,
    trace_id: requestId,
  });
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
