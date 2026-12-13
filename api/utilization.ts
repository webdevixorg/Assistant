import { handleSetUtilization } from '../server/neonHandlers.js';
import {
  authenticateWebRequest,
  fromWebRequest,
  getClientIp,
  jsonResponse,
} from '../server/security/auth.js';
import { AppError, toSafeErrorResponse } from '../server/security/errors.js';
import { enforceRateLimit } from '../server/security/rateLimit.js';

export async function POST(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);

  try {
    const auth = authenticateWebRequest(reqHeaders);
    await enforceRateLimit({
      key: `api:utilization:${auth.actorId}:${ip}`,
      limit: 120,
      windowSeconds: 60,
    });

    const body = await request.json().catch(() => {
      throw new AppError(400, 'Invalid JSON body.', 'INVALID_JSON');
    });
    const res = await handleSetUtilization(body, { ...auth, ipAddress: ip });
    return jsonResponse(res, 200);
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.utilization');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
