import { handleGetDashboard } from '../server/neonHandlers.ts';
import {
  authenticateWebRequest,
  fromWebRequest,
  getClientIp,
  jsonResponse,
} from '../server/security/auth.ts';
import { toSafeErrorResponse } from '../server/security/errors.ts';
import { enforceRateLimit } from '../server/security/rateLimit.ts';
import { parseDashboardQuery } from '../server/security/validation.ts';

export async function GET(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);

  try {
    const auth = authenticateWebRequest(reqHeaders);
    await enforceRateLimit({
      key: `api:dashboard:${auth.actorId}:${ip}`,
      limit: 60,
      windowSeconds: 60,
    });

    const url = new URL(request.url, 'http://localhost');
    const options = parseDashboardQuery(url.searchParams);
    const data = await handleGetDashboard(options);
    return jsonResponse(data, 200);
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.dashboard');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
