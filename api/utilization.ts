import { handleSetUtilization } from '../server/neonHandlers.js';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const res = await handleSetUtilization(body);
    return Response.json(res);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Failed updating utilization' },
      { status: 400 }
    );
  }
}
