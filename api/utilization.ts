import { handleSetUtilization } from '../server/neonHandlers.ts';
import {
  authenticateWebRequest,
  fromWebRequest,
  getClientIp,
  jsonResponse,
} from '../server/security/auth.ts';
import { AppError, toSafeErrorResponse } from '../server/security/errors.ts';
import { enforceRateLimit } from '../server/security/rateLimit.ts';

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
