import { handleGetDashboard } from '../server/neonHandlers.js';
import {
  authenticateWebRequest,
  fromWebRequest,
  getClientIp,
  jsonResponse,
} from '../server/security/auth.js';
import { toSafeErrorResponse } from '../server/security/errors.js';
import { enforceRateLimit } from '../server/security/rateLimit.js';
import { parseDashboardQuery } from '../server/security/validation.js';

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
