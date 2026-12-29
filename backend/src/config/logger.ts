import pino from 'pino';
import { env } from './env.js';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'req.headers["x-client-secret"]',
      '*.password',
      '*.passwordHash',
      '*.bankRef',
      '*.bank_ref',
      '*.accountDetails',
      '*.totpSecret',
      '*.refreshToken',
      '*.refresh_token',
      '*.access_token',
      '*.verification_code',
    ],
    censor: '[REDACTED]',
  },
});
