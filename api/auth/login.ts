import { recordAuditLog } from '../../server/security/auditLog.ts';
import {
  buildSessionCookie,
  createSessionToken,
  fromWebRequest,
  getClientIp,
  isHttpsRequest,
  jsonResponse,
  verifyPasscode,
} from '../../server/security/auth.ts';
import { AppError, toSafeErrorResponse } from '../../server/security/errors.ts';
import { enforceRateLimit } from '../../server/security/rateLimit.ts';

export async function POST(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);

  try {
    await enforceRateLimit({
      key: `auth:login:${ip}`,
      limit: 10,
      windowSeconds: 900, // 10 attempts per 15 minutes
    });

    const body = (await request.json().catch(() => null)) as { passcode?: unknown } | null;
    if (!body || typeof body.passcode !== 'string' || body.passcode.trim().length === 0) {
      throw new AppError(400, 'Passcode is required.', 'VALIDATION_ERROR');
    }

    const ok = verifyPasscode(body.passcode);
    if (!ok) {
      await recordAuditLog({
        actorType: 'web_session',
        actorId: 'anonymous',
        action: 'auth.login',
        status: 'denied',
        ipAddress: ip,
        details: { reason: 'invalid_passcode' },
      });
      throw new AppError(401, 'Invalid passcode.', 'INVALID_CREDENTIALS');
    }

    const token = createSessionToken('owner');
    const cookie = buildSessionCookie(token, isHttpsRequest(reqHeaders));

    await recordAuditLog({
      actorType: 'web_session',
      actorId: 'owner',
      action: 'auth.login',
      status: 'success',
      ipAddress: ip,
    });

    return jsonResponse(
      { ok: true, authenticated: true, actor: 'owner' },
      200,
      { 'Set-Cookie': cookie }
    );
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.auth.login');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
