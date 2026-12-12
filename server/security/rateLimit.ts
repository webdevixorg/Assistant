import { dbQuery } from '../db/client.ts';
import { AppError } from './errors.ts';

interface MemoryBucket {
  windowStartMs: number;
  count: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

export interface RateLimitOptions {
  key: string;
  limit: number;
  windowSeconds: number;
  /** Skip DB lookup in pure unit tests when true */
  memoryOnly?: boolean;
}

export function resetMemoryRateLimits(): void {
  memoryBuckets.clear();
}

function enforceMemoryRateLimit(key: string, limit: number, windowSeconds: number): void {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const existing = memoryBuckets.get(key);

  if (!existing || now - existing.windowStartMs >= windowMs) {
    memoryBuckets.set(key, { windowStartMs: now, count: 1 });
    return;
  }

  existing.count += 1;
  if (existing.count > limit) {
    const retryAfter = Math.max(1, Math.ceil((existing.windowStartMs + windowMs - now) / 1000));
    throw new AppError(
      429,
      'Too many requests. Please wait before trying again.',
      'RATE_LIMITED',
      retryAfter
    );
  }
}

/**
 * Enforces a fixed-window rate limit using public.api_rate_limits in Neon PostgreSQL
 * (for consistency across Vercel serverless invocations), falling back to an in-memory
 * limiter if the optional table has not yet been migrated.
 */
export async function enforceRateLimit(options: RateLimitOptions): Promise<void> {
  const { key, limit, windowSeconds, memoryOnly = false } = options;

  if (memoryOnly || !process.env.DATABASE_URL?.trim()) {
    enforceMemoryRateLimit(key, limit, windowSeconds);
    return;
  }

  try {
    const res = await dbQuery<{ request_count: number; retry_after_sec: number }>(
      `
      INSERT INTO public.api_rate_limits (bucket_key, window_start, request_count)
      VALUES ($1, NOW(), 1)
      ON CONFLICT (bucket_key)
      DO UPDATE SET
        window_start = CASE
          WHEN public.api_rate_limits.window_start + ($2::INT * INTERVAL '1 second') <= NOW()
            THEN NOW()
          ELSE public.api_rate_limits.window_start
        END,
        request_count = CASE
          WHEN public.api_rate_limits.window_start + ($2::INT * INTERVAL '1 second') <= NOW()
            THEN 1
          ELSE public.api_rate_limits.request_count + 1
        END
      RETURNING
        request_count,
        GREATEST(
          1,
          CEIL(EXTRACT(EPOCH FROM (window_start + ($2::INT * INTERVAL '1 second') - NOW())))
        )::INT AS retry_after_sec
      `,
      [key.slice(0, 160), windowSeconds]
    );

    const row = res.rows[0];
    if (row && row.request_count > limit) {
      throw new AppError(
        429,
        'Too many requests. Please wait before trying again.',
        'RATE_LIMITED',
        row.retry_after_sec
      );
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Table may not exist yet before migration 002 is applied; degrade cleanly to in-memory
    enforceMemoryRateLimit(key, limit, windowSeconds);
  }
}
