import crypto from 'node:crypto';
import {
  fromWebRequest,
  getClientIp,
  jsonResponse,
  securityHeaders,
} from '../../server/security/auth.js';
import { toSafeErrorResponse } from '../../server/security/errors.js';
import { handleWhatsAppWebhookPost } from '../../server/whatsapp/cloudApi.js';

function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Meta WhatsApp Cloud API webhook verification handshake (GET).
 */
export async function GET(request: Request): Promise<Response> {
  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  if (!expectedToken) {
    return jsonResponse(
      { ok: false, error: 'WhatsApp webhook verification token is not configured.' },
      503
    );
  }

  const url = new URL(request.url, 'http://localhost');
  const mode = url.searchParams.get('hub.mode') ?? '';
  const token = url.searchParams.get('hub.verify_token') ?? '';
  const challenge = url.searchParams.get('hub.challenge') ?? '';

  if (mode === 'subscribe' && token && timingSafeEqualStr(token, expectedToken)) {
    return new Response(challenge, {
      status: 200,
      headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  return jsonResponse({ ok: false, error: 'Webhook verification failed.' }, 403);
}

/**
 * Meta WhatsApp Cloud API incoming message webhook (POST).
 * Reads raw bytes to verify X-Hub-Signature-256 before JSON parsing.
 */
export async function POST(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);

  try {
    const rawBuffer = Buffer.from(await request.arrayBuffer());
    const signatureHeader = reqHeaders.getHeader('x-hub-signature-256');

    const outcome = await handleWhatsAppWebhookPost({
      rawBody: rawBuffer,
      signatureHeader,
      ipAddress: ip,
    });

    return jsonResponse(outcome, 200);
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.whatsapp.webhook');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
