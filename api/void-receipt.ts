import { handleVoidReceipt } from '../server/neonHandlers.js';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const res = await handleVoidReceipt(body);
    return Response.json(res);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Failed voiding receipt' },
      { status: 400 }
    );
  }
}
