import { handleGetDashboard } from '../server/neonHandlers.js';

export async function GET() {
  try {
    const data = await handleGetDashboard();
    return Response.json(data);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Failed to load dashboard' },
      { status: 500 }
    );
  }
}
