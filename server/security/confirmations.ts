import crypto from 'node:crypto';
import { dbQuery } from '../db/client.js';
import { AppError } from './errors.js';

export type ConfirmationChannel = 'whatsapp' | 'chatgpt' | 'web';
export type ConfirmableActionType =
  | 'set_product_utilization'
  | 'create_refill_receipt'
  | 'request_receipt_void';

export interface PendingConfirmation {
  token: string;
  channel: ConfirmationChannel;
  actorId: string;
  actionType: ConfirmableActionType;
  summary: string;
  payload: Record<string, unknown>;
  expiresAt: string;
}

const DEFAULT_TTL_SECONDS = 5 * 60; // 5 minutes
const memoryStore = new Map<string, PendingConfirmation & { confirmedAt?: string; cancelledAt?: string }>();

export function resetMemoryConfirmations(): void {
  memoryStore.clear();
}

export async function createPendingConfirmation(params: {
  channel: ConfirmationChannel;
  actorId: string;
  actionType: ConfirmableActionType;
  summary: string;
  payload: Record<string, unknown>;
  ttlSeconds?: number;
}): Promise<PendingConfirmation> {
  const token = `CNF-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
  const ttl = params.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

  const record: PendingConfirmation = {
    token,
    channel: params.channel,
    actorId: params.actorId,
    actionType: params.actionType,
    summary: params.summary,
    payload: params.payload,
    expiresAt,
  };

  if (process.env.DATABASE_URL?.trim()) {
    try {
      await dbQuery(
        `
        INSERT INTO public.pending_confirmations (
          token, channel, actor_id, action_type, summary, payload_json, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6::JSONB, $7::TIMESTAMPTZ)
        `,
        [
          record.token,
          record.channel,
          record.actorId,
          record.actionType,
          record.summary,
          JSON.stringify(record.payload),
          record.expiresAt,
        ]
      );
      return record;
    } catch {
      // Fallback to in-memory if migration 002 hasn't been applied yet
    }
  }

  memoryStore.set(record.token, { ...record });
  return record;
}

export async function getLatestPendingConfirmation(
  channel: ConfirmationChannel,
  actorId: string
): Promise<PendingConfirmation | null> {
  if (process.env.DATABASE_URL?.trim()) {
    try {
      const res = await dbQuery<{
        token: string;
        channel: ConfirmationChannel;
        actor_id: string;
        action_type: ConfirmableActionType;
        summary: string;
        payload_json: Record<string, unknown>;
        expires_at: Date | string;
      }>(
        `
        SELECT token, channel, actor_id, action_type, summary, payload_json, expires_at
        FROM public.pending_confirmations
        WHERE channel = $1
          AND actor_id = $2
          AND confirmed_at IS NULL
          AND cancelled_at IS NULL
          AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [channel, actorId]
      );
      const row = res.rows[0];
      if (row) {
        return {
          token: row.token,
          channel: row.channel,
          actorId: row.actor_id,
          actionType: row.action_type,
          summary: row.summary,
          payload: row.payload_json,
          expiresAt: new Date(row.expires_at).toISOString(),
        };
      }
      return null;
    } catch {
      // Fallback to memory store
    }
  }

  const now = Date.now();
  let latest: PendingConfirmation | null = null;
  for (const item of memoryStore.values()) {
    if (
      item.channel === channel &&
      item.actorId === actorId &&
      !item.confirmedAt &&
      !item.cancelledAt &&
      new Date(item.expiresAt).getTime() > now
    ) {
      latest = item;
    }
  }
  return latest;
}

/**
 * Atomically consumes a pending confirmation token belonging to (channel, actorId).
 * Throws 404/409 if missing, expired, wrong actor, or already consumed.
 */
export async function consumePendingConfirmation(
  token: string,
  channel: ConfirmationChannel,
  actorId: string
): Promise<PendingConfirmation> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new AppError(400, 'Confirmation token is required.', 'VALIDATION_ERROR');
  }

  if (process.env.DATABASE_URL?.trim()) {
    try {
      const res = await dbQuery<{
        token: string;
        channel: ConfirmationChannel;
        actor_id: string;
        action_type: ConfirmableActionType;
        summary: string;
        payload_json: Record<string, unknown>;
        expires_at: Date | string;
      }>(
        `
        UPDATE public.pending_confirmations
        SET confirmed_at = NOW()
        WHERE token = $1
          AND channel = $2
          AND actor_id = $3
          AND confirmed_at IS NULL
          AND cancelled_at IS NULL
          AND expires_at > NOW()
        RETURNING token, channel, actor_id, action_type, summary, payload_json, expires_at
        `,
        [cleanToken, channel, actorId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new AppError(
          404,
          'Confirmation token is invalid, expired, or already used.',
          'CONFIRMATION_INVALID'
        );
      }
      return {
        token: row.token,
        channel: row.channel,
        actorId: row.actor_id,
        actionType: row.action_type,
        summary: row.summary,
        payload: row.payload_json,
        expiresAt: new Date(row.expires_at).toISOString(),
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Fallback to memory store if table does not exist yet
    }
  }

  const item = memoryStore.get(cleanToken);
  if (
    !item ||
    item.channel !== channel ||
    item.actorId !== actorId ||
    item.confirmedAt ||
    item.cancelledAt ||
    new Date(item.expiresAt).getTime() <= Date.now()
  ) {
    throw new AppError(
      404,
      'Confirmation token is invalid, expired, or already used.',
      'CONFIRMATION_INVALID'
    );
  }

  item.confirmedAt = new Date().toISOString();
  return item;
}

export async function cancelPendingConfirmation(
  token: string,
  channel: ConfirmationChannel,
  actorId: string
): Promise<boolean> {
  if (process.env.DATABASE_URL?.trim()) {
    try {
      const res = await dbQuery(
        `
        UPDATE public.pending_confirmations
        SET cancelled_at = NOW()
        WHERE token = $1 AND channel = $2 AND actor_id = $3 AND confirmed_at IS NULL AND cancelled_at IS NULL
        `,
        [token, channel, actorId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch {
      // fallback
    }
  }
  const item = memoryStore.get(token);
  if (!item || item.channel !== channel || item.actorId !== actorId || item.confirmedAt || item.cancelledAt) {
    return false;
  }
  item.cancelledAt = new Date().toISOString();
  return true;
}
