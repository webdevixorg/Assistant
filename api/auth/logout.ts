import { recordAuditLog } from '../../server/security/auditLog.js';
import {
  buildClearSessionCookie,
  fromWebRequest,
  getClientIp,
  isHttpsRequest,
  jsonResponse,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '../../server/security/auth.js';

export async function POST(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);
  const cookies = parseCookieHeader(reqHeaders.getHeader('cookie'));

  let actorId = 'anonymous';
  try {
    const session = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    if (session) actorId = session.sub;
  } catch {
    // ignore if auth isn't configured
  }

  await recordAuditLog({
    actorType: 'web_session',
    actorId,
    action: 'auth.logout',
    status: 'success',
    ipAddress: ip,
  });

  return jsonResponse(
    { ok: true, authenticated: false },
    200,
    { 'Set-Cookie': buildClearSessionCookie(isHttpsRequest(reqHeaders)) }
  );
}
