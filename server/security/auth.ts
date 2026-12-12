import crypto from 'node:crypto';
import { AppError } from './errors.ts';

export const SESSION_COOKIE_NAME = 'pantrypulse_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 hours

export interface AuthContext {
  actorType: 'web_session' | 'chatgpt' | 'whatsapp';
  actorId: string;
}

export interface RequestHeaderAccessor {
  getHeader(name: string): string | undefined;
}

export function fromWebRequest(request: Request): RequestHeaderAccessor {
  return {
    getHeader(name: string) {
      return request.headers.get(name) ?? undefined;
    },
  };
}

export function fromNodeHeaders(
  headers: Record<string, string | string[] | undefined>
): RequestHeaderAccessor {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) lower.set(k.toLowerCase(), v[0] ?? '');
    else if (typeof v === 'string') lower.set(k.toLowerCase(), v);
  }
  return {
    getHeader(name: string) {
      return lower.get(name.toLowerCase());
    },
  };
}

export function getClientIp(req: RequestHeaderAccessor): string {
  const xff = req.getHeader('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = req.getHeader('x-real-ip')?.trim();
  if (realIp) return realIp.slice(0, 64);
  return 'unknown';
}

export function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  };
}

export function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: securityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    }),
  });
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET?.trim();
  if (!secret || secret.length < 32) {
    throw new AppError(
      503,
      'Authentication is not configured on the server. Set SESSION_SECRET (32+ chars).',
      'AUTH_NOT_CONFIGURED'
    );
  }
  return secret;
}

export function isWebAuthConfigured(): boolean {
  const hasSecret = Boolean(process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 32);
  const hasPasscode = Boolean(
    process.env.APP_AUTH_PASSCODE_HASH?.trim() || process.env.APP_AUTH_PASSCODE?.trim()
  );
  return hasSecret && hasPasscode;
}

/**
 * Verifies a login passcode against either:
 *  - APP_AUTH_PASSCODE_HASH (`scrypt:<saltHex>:<derivedKeyHex>`) — preferred
 *  - APP_AUTH_PASSCODE (plain secret stored only in server env)
 * Never uses any hardcoded fallback secret.
 */
export function verifyPasscode(candidate: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false;

  const scryptSpec = process.env.APP_AUTH_PASSCODE_HASH?.trim();
  if (scryptSpec) {
    const parts = scryptSpec.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
      throw new AppError(503, 'Server passcode hash configuration is invalid.', 'AUTH_NOT_CONFIGURED');
    }
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length < 8 || expected.length < 16) {
      throw new AppError(503, 'Server passcode hash configuration is invalid.', 'AUTH_NOT_CONFIGURED');
    }
    const derived = crypto.scryptSync(candidate, salt, expected.length);
    return crypto.timingSafeEqual(derived, expected);
  }

  const envPasscode = process.env.APP_AUTH_PASSCODE?.trim();
  if (!envPasscode) {
    throw new AppError(
      503,
      'Authentication is not configured on the server. Set APP_AUTH_PASSCODE_HASH or APP_AUTH_PASSCODE.',
      'AUTH_NOT_CONFIGURED'
    );
  }

  return timingSafeStringEqual(candidate, envPasscode);
}

/**
 * Helper to generate a scrypt hash for APP_AUTH_PASSCODE_HASH.
 */
export function hashPasscodeScrypt(passcode: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(passcode, salt, 32);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  v: 1;
}

export function createSessionToken(actorId = 'owner', ttlSeconds = SESSION_TTL_SECONDS): string {
  const secret = getSessionSecret();
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    sub: actorId,
    iat: now,
    exp: now + ttlSeconds,
    v: 1,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string | undefined): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;

  const secret = getSessionSecret();
  const encoded = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');

  if (!timingSafeStringEqual(providedSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    const now = Math.floor(Date.now() / 1000);
    if (
      parsed.v !== 1 ||
      typeof parsed.sub !== 'string' ||
      !parsed.sub ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= now
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) cookies[name] = decodeURIComponent(val);
  }
  return cookies;
}

export function buildSessionCookie(token: string, isSecure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie(isSecure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function isHttpsRequest(req: RequestHeaderAccessor): boolean {
  const proto = req.getHeader('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim().toLowerCase() === 'https';
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
}

/**
 * Authenticates web application API calls using the signed HttpOnly session cookie.
 * Never accepts ChatGPT bearer tokens or WhatsApp credentials.
 */
export function authenticateWebRequest(req: RequestHeaderAccessor): AuthContext {
  const cookies = parseCookieHeader(req.getHeader('cookie'));
  const sessionToken = cookies[SESSION_COOKIE_NAME];

  const payload = verifySessionToken(sessionToken);
  if (!payload) {
    throw new AppError(401, 'Authentication required. Please sign in.', 'UNAUTHORIZED');
  }

  return {
    actorType: 'web_session',
    actorId: payload.sub,
  };
}

/**
 * Authenticates ChatGPT Actions API calls using a dedicated server-side bearer token
 * stored in CHATGPT_BEARER_TOKEN. Completely independent from web sessions & WhatsApp.
 */
export function authenticateChatGPTRequest(req: RequestHeaderAccessor): AuthContext {
  const expectedToken = process.env.CHATGPT_BEARER_TOKEN?.trim();
  if (!expectedToken || expectedToken.length < 24) {
    throw new AppError(
      503,
      'ChatGPT API integration is not configured on the server.',
      'CHATGPT_AUTH_NOT_CONFIGURED'
    );
  }

  const authHeader = req.getHeader('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'Missing or invalid Bearer token.', 'UNAUTHORIZED');
  }

  const providedToken = authHeader.slice('Bearer '.length).trim();
  if (!providedToken || !timingSafeStringEqual(providedToken, expectedToken)) {
    throw new AppError(401, 'Invalid Bearer token.', 'UNAUTHORIZED');
  }

  return {
    actorType: 'chatgpt',
    actorId: 'chatgpt_actions',
  };
}

/**
 * Verifies Meta WhatsApp Cloud API X-Hub-Signature-256 against raw request body bytes.
 */
export function verifyMetaWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecretOverride?: string
): boolean {
  const appSecret = (appSecretOverride ?? process.env.WHATSAPP_APP_SECRET)?.trim();
  if (!appSecret) return false;
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;

  const providedHex = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

export function normalizePhoneNumber(phone: string): string {
  return phone.replace(/[^\d]/g, '');
}

export function isAuthorizedWhatsAppPhone(senderPhone: string): boolean {
  const rawAllowlist = process.env.WHATSAPP_ALLOWED_PHONES?.trim();
  if (!rawAllowlist) return false;
  const normalizedSender = normalizePhoneNumber(senderPhone);
  if (!normalizedSender) return false;

  const allowed = rawAllowlist
    .split(',')
    .map((p) => normalizePhoneNumber(p.trim()))
    .filter((p) => p.length >= 7);

  return allowed.includes(normalizedSender);
}
