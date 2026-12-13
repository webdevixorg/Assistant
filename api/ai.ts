import { handleGroqAi } from '../server/neonHandlers.js';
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
      key: `api:ai:${auth.actorId}:${ip}`,
      limit: 20,
      windowSeconds: 60,
    });

    const body = await request.json().catch(() => {
      throw new AppError(400, 'Invalid JSON body.', 'INVALID_JSON');
    });
    const res = await handleGroqAi(body);
    return jsonResponse(res, 200);
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.ai');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
