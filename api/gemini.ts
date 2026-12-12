import { handleGemini } from '../server/neonHandlers.js';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const res = await handleGemini(body);
    return Response.json(res);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Gemini request failed' },
      { status: 502 }
    );
  }
}
