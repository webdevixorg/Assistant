export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(
    statusCode: number,
    publicMessage: string,
    code = 'BAD_REQUEST',
    retryAfterSeconds?: number
  ) {
    super(publicMessage);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|passcode|api[_-]?key|authorization|cookie|signature|database_url|connectionstring)/i;

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[Truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    // Redact obvious credential/URI shapes if embedded in strings
    if (/postgres(?:ql)?:\/\/[^@\s]+@/i.test(value)) {
      return '[REDACTED_CONNECTION_URI]';
    }
    if (/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(value)) {
      return '[REDACTED_BEARER_TOKEN]';
    }
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function logSecurityEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta: Record<string, unknown> = {}
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(redactSensitiveData(meta) as Record<string, unknown>),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
}

export interface SafeErrorPayload {
  status: number;
  body: {
    ok: false;
    error: string;
    code: string;
    retryAfterSeconds?: number;
  };
  headers?: Record<string, string>;
}

export function toSafeErrorResponse(err: unknown, context = 'api'): SafeErrorPayload {
  if (err instanceof AppError) {
    return {
      status: err.statusCode,
      body: {
        ok: false,
        error: err.message,
        code: err.code,
        ...(err.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: err.retryAfterSeconds }
          : {}),
      },
      headers:
        err.retryAfterSeconds !== undefined
          ? { 'Retry-After': String(err.retryAfterSeconds) }
          : undefined,
    };
  }

  // Handle common PostgreSQL error codes safely without exposing schema/SQL internals
  if (err && typeof err === 'object' && 'code' in err) {
    const pgCode = String((err as { code?: unknown }).code || '');
    if (pgCode === '23505') {
      return {
        status: 409,
        body: { ok: false, error: 'A record with this identifier already exists.', code: 'CONFLICT' },
      };
    }
    if (pgCode === '23503') {
      return {
        status: 400,
        body: { ok: false, error: 'Referenced record does not exist.', code: 'INVALID_REFERENCE' },
      };
    }
    if (pgCode === '22P02' || pgCode === '23514') {
      return {
        status: 400,
        body: { ok: false, error: 'Invalid input value or format.', code: 'VALIDATION_ERROR' },
      };
    }
  }

  // Log safe summary server-side, never leak internals to client
  logSecurityEvent('error', `${context}.unhandled_error`, {
    errorName: err instanceof Error ? err.name : typeof err,
    message: err instanceof Error ? err.message : String(err),
  });

  return {
    status: 500,
    body: {
      ok: false,
      error: 'An internal server error occurred.',
      code: 'INTERNAL_ERROR',
    },
  };
}
