import { dbQuery } from '../db/client.js';
import { processPantryAssistantMessage, type AiModelAdapter } from '../ai/pantryAssistant.js';
import { recordAuditLog } from '../security/auditLog.js';
import {
  isAuthorizedWhatsAppPhone,
  normalizePhoneNumber,
  verifyMetaWebhookSignature,
} from '../security/auth.js';
import { AppError, logSecurityEvent } from '../security/errors.js';
import { enforceRateLimit } from '../security/rateLimit.js';

const GRAPH_API_VERSION = process.env.WHATSAPP_GRAPH_API_VERSION?.trim() || 'v22.0';
const memoryProcessedIds = new Set<string>();

export function resetMemoryProcessedWhatsAppIds(): void {
  memoryProcessedIds.clear();
}

export interface WhatsAppInboundMessage {
  messageId: string;
  from: string;
  type: string;
  text: string;
  timestamp?: string;
}

export interface WhatsAppSendFn {
  (params: { to: string; text: string }): Promise<{ ok: boolean; messageId?: string }>;
}

/**
 * Extracts text messages from a Meta WhatsApp Cloud API webhook payload.
 */
export function extractWhatsAppMessages(payload: unknown): WhatsAppInboundMessage[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as {
    object?: string;
    entry?: Array<{
      changes?: Array<{
        field?: string;
        value?: {
          messages?: Array<{
            id?: string;
            from?: string;
            type?: string;
            timestamp?: string;
            text?: { body?: string };
          }>;
        };
      }>;
    }>;
  };

  if (root.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) {
    return [];
  }

  const out: WhatsAppInboundMessage[] = [];
  for (const entry of root.entry) {
    for (const change of entry.changes ?? []) {
      if (change.field && change.field !== 'messages') continue;
      for (const msg of change.value?.messages ?? []) {
        if (!msg.id || !msg.from) continue;
        const textBody = msg.type === 'text' ? (msg.text?.body ?? '') : '';
        out.push({
          messageId: String(msg.id).slice(0, 160),
          from: normalizePhoneNumber(String(msg.from)),
          type: String(msg.type ?? 'unknown'),
          text: textBody,
          timestamp: msg.timestamp ? String(msg.timestamp) : undefined,
        });
      }
    }
  }
  return out;
}

/**
 * Atomically claims a WhatsApp message_id for idempotent processing.
 * Returns false if this message_id was already received (duplicate/retry).
 */
export async function claimWhatsAppMessageId(
  messageId: string,
  senderPhone: string
): Promise<boolean> {
  if (memoryProcessedIds.has(messageId)) return false;

  if (process.env.DATABASE_URL?.trim()) {
    try {
      const res = await dbQuery<{ message_id: string }>(
        `
        INSERT INTO public.whatsapp_processed_messages (message_id, sender_phone, status)
        VALUES ($1, $2, 'processing')
        ON CONFLICT (message_id) DO NOTHING
        RETURNING message_id
        `,
        [messageId.slice(0, 160), senderPhone.slice(0, 32)]
      );
      if (res.rows.length === 0) {
        memoryProcessedIds.add(messageId);
        return false;
      }
      memoryProcessedIds.add(messageId);
      return true;
    } catch {
      // Fallback to in-memory set if migration 002 hasn't been applied yet
    }
  }

  memoryProcessedIds.add(messageId);
  return true;
}

async function markWhatsAppMessageStatus(messageId: string, status: string): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) return;
  try {
    await dbQuery(
      `UPDATE public.whatsapp_processed_messages SET status = $2 WHERE message_id = $1`,
      [messageId.slice(0, 160), status.slice(0, 30)]
    );
  } catch {
    // ignore if table not yet created
  }
}

/**
 * Sends a text reply via the official Meta WhatsApp Cloud API.
 */
export async function sendWhatsAppTextMessage(params: {
  to: string;
  text: string;
}): Promise<{ ok: boolean; messageId?: string }> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();

  if (!accessToken || !phoneNumberId) {
    throw new AppError(
      503,
      'WhatsApp Cloud API outbound credentials are not configured.',
      'WHATSAPP_NOT_CONFIGURED'
    );
  }

  // WhatsApp text messages support up to 4096 chars
  const bodyText = params.text.slice(0, 4000);
  const endpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizePhoneNumber(params.to),
      type: 'text',
      text: {
        preview_url: false,
        body: bodyText,
      },
    }),
  });

  if (!response.ok) {
    logSecurityEvent('error', 'whatsapp.send_failed', {
      status: response.status,
      to: normalizePhoneNumber(params.to).slice(-4),
    });
    throw new AppError(502, 'Failed to deliver WhatsApp reply.', 'WHATSAPP_SEND_FAILED');
  }

  const data = (await response.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>;
  };
  return {
    ok: true,
    messageId: data.messages?.[0]?.id,
  };
}

export interface WhatsAppWebhookOutcome {
  ok: true;
  processed: number;
  duplicates: number;
  unauthorized: number;
  results: Array<{
    messageId: string;
    status: 'processed' | 'duplicate' | 'unauthorized' | 'unsupported_type' | 'rate_limited' | 'error';
    replyPreview?: string;
  }>;
}

/**
 * End-to-end Meta WhatsApp Cloud API webhook POST handler:
 * 1. Verifies X-Hub-Signature-256 on raw bytes
 * 2. Deduplicates message IDs
 * 3. Authorizes sender phone against WHATSAPP_ALLOWED_PHONES
 * 4. Rate limits per sender
 * 5. Processes via controlled PantryPulse AI tool-calling layer
 * 6. Sends reply via Meta Cloud API
 */
export async function handleWhatsAppWebhookPost(params: {
  rawBody: Buffer;
  signatureHeader: string | undefined;
  ipAddress?: string;
  sendMessage?: WhatsAppSendFn;
  aiAdapter?: AiModelAdapter;
}): Promise<WhatsAppWebhookOutcome> {
  if (!process.env.WHATSAPP_APP_SECRET?.trim()) {
    throw new AppError(
      503,
      'WhatsApp webhook secret is not configured on the server.',
      'WHATSAPP_NOT_CONFIGURED'
    );
  }

  const validSig = verifyMetaWebhookSignature(params.rawBody, params.signatureHeader);
  if (!validSig) {
    await recordAuditLog({
      actorType: 'whatsapp',
      actorId: 'unknown',
      action: 'whatsapp.webhook_signature',
      status: 'denied',
      ipAddress: params.ipAddress,
      details: { reason: 'invalid_signature' },
    });
    throw new AppError(401, 'Invalid webhook signature.', 'INVALID_WEBHOOK_SIGNATURE');
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(params.rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'Invalid JSON webhook payload.', 'INVALID_JSON');
  }

  const messages = extractWhatsAppMessages(parsedPayload);
  const sendFn = params.sendMessage ?? sendWhatsAppTextMessage;

  let processed = 0;
  let duplicates = 0;
  let unauthorized = 0;
  const results: WhatsAppWebhookOutcome['results'] = [];

  for (const msg of messages) {
    // 1. Deduplication check
    const claimed = await claimWhatsAppMessageId(msg.messageId, msg.from);
    if (!claimed) {
      duplicates += 1;
      results.push({ messageId: msg.messageId, status: 'duplicate' });
      continue;
    }

    // 2. Sender allowlist authorization
    if (!isAuthorizedWhatsAppPhone(msg.from)) {
      unauthorized += 1;
      await markWhatsAppMessageStatus(msg.messageId, 'unauthorized');
      await recordAuditLog({
        actorType: 'whatsapp',
        actorId: `phone_last4_${msg.from.slice(-4)}`,
        action: 'whatsapp.message',
        targetId: msg.messageId,
        status: 'denied',
        ipAddress: params.ipAddress,
        details: { reason: 'sender_not_allowlisted' },
      });
      results.push({ messageId: msg.messageId, status: 'unauthorized' });
      continue;
    }

    // 3. Per-sender rate limit
    try {
      await enforceRateLimit({
        key: `whatsapp:msg:${msg.from}`,
        limit: 20,
        windowSeconds: 60,
      });
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 429) {
        await markWhatsAppMessageStatus(msg.messageId, 'rate_limited');
        results.push({ messageId: msg.messageId, status: 'rate_limited' });
        continue;
      }
      throw err;
    }

    // 4. Text-only safeguard (ignore unsupported media gracefully)
    if (msg.type !== 'text' || !msg.text.trim()) {
      await markWhatsAppMessageStatus(msg.messageId, 'unsupported_type');
      await sendFn({
        to: msg.from,
        text: 'PantryPulse currently supports text messages only. Try asking "Which products are running low?"',
      }).catch(() => {});
      results.push({ messageId: msg.messageId, status: 'unsupported_type' });
      continue;
    }

    // 5. Controlled AI processing + grounded DB operations
    try {
      const outcome = await processPantryAssistantMessage({
        channel: 'whatsapp',
        actor: {
          actorType: 'whatsapp',
          actorId: msg.from,
          ipAddress: params.ipAddress,
        },
        text: msg.text,
        aiAdapter: params.aiAdapter,
      });

      await sendFn({ to: msg.from, text: outcome.reply });
      await markWhatsAppMessageStatus(msg.messageId, 'completed');
      await recordAuditLog({
        actorType: 'whatsapp',
        actorId: `phone_last4_${msg.from.slice(-4)}`,
        action: 'whatsapp.message',
        targetId: msg.messageId,
        status: 'success',
        ipAddress: params.ipAddress,
        details: {
          tools_called: outcome.executions.map((e) => e.tool),
          has_pending_confirmation: Boolean(outcome.pendingConfirmation),
          confirmed_action: outcome.confirmedAction?.actionType ?? null,
        },
      });

      processed += 1;
      results.push({
        messageId: msg.messageId,
        status: 'processed',
        replyPreview: outcome.reply.slice(0, 120),
      });
    } catch (err) {
      await markWhatsAppMessageStatus(msg.messageId, 'error');
      logSecurityEvent('error', 'whatsapp.processing_error', {
        messageId: msg.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      const safeReply =
        err instanceof AppError
          ? err.message
          : 'Sorry, PantryPulse encountered an error processing your request. Please try again.';
      await sendFn({ to: msg.from, text: safeReply }).catch(() => {});
      results.push({ messageId: msg.messageId, status: 'error' });
    }
  }

  return {
    ok: true,
    processed,
    duplicates,
    unauthorized,
    results,
  };
}
