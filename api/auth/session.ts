import {
  fromWebRequest,
  isWebAuthConfigured,
  jsonResponse,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '../../server/security/auth.ts';

export async function GET(request: Request): Promise<Response> {
  const configured = isWebAuthConfigured();
  if (!configured) {
    return jsonResponse({
      ok: true,
      configured: false,
      authenticated: false,
    });
  }

  const reqHeaders = fromWebRequest(request);
  const cookies = parseCookieHeader(reqHeaders.getHeader('cookie'));
  const session = verifySessionToken(cookies[SESSION_COOKIE_NAME]);

  return jsonResponse({
    ok: true,
    configured: true,
    authenticated: Boolean(session),
    ...(session ? { actor: session.sub } : {}),
  });
}
