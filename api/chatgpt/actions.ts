import { handleChatGptAction } from '../../server/chatgpt/actionsHandler.ts';
import {
  authenticateChatGPTRequest,
  fromWebRequest,
  getClientIp,
  jsonResponse,
} from '../../server/security/auth.ts';
import { AppError, toSafeErrorResponse } from '../../server/security/errors.ts';
import { enforceRateLimit } from '../../server/security/rateLimit.ts';

export async function POST(request: Request): Promise<Response> {
  const reqHeaders = fromWebRequest(request);
  const ip = getClientIp(reqHeaders);

  try {
    const auth = authenticateChatGPTRequest(reqHeaders);
    await enforceRateLimit({
      key: `api:chatgpt:${auth.actorId}:${ip}`,
      limit: 60,
      windowSeconds: 60,
    });

    const body = await request.json().catch(() => {
      throw new AppError(400, 'Invalid JSON body.', 'INVALID_JSON');
    });
    const result = await handleChatGptAction(body, { ...auth, ipAddress: ip });
    return jsonResponse(result, 200);
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.chatgpt.actions');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
