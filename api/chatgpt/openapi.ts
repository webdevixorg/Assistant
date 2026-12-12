import fs from 'node:fs';
import path from 'node:path';
import {
  authenticateChatGPTRequest,
  fromWebRequest,
  jsonResponse,
  securityHeaders,
} from '../../server/security/auth.ts';
import { toSafeErrorResponse } from '../../server/security/errors.ts';

/**
 * Serves the ChatGPT Actions OpenAPI 3.1 specification (protected by CHATGPT_BEARER_TOKEN).
 */
export async function GET(request: Request): Promise<Response> {
  try {
    authenticateChatGPTRequest(fromWebRequest(request));
    const specPath = path.resolve(process.cwd(), 'docs', 'chatgpt-openapi.yaml');
    const yaml = fs.readFileSync(specPath, 'utf8');
    return new Response(yaml, {
      status: 200,
      headers: securityHeaders({
        'Content-Type': 'application/yaml; charset=utf-8',
      }),
    });
  } catch (err) {
    const safe = toSafeErrorResponse(err, 'api.chatgpt.openapi');
    return jsonResponse(safe.body, safe.status, safe.headers);
  }
}
