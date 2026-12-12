import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import {
  handleGemini,
  handleGetDashboard,
  handleLogRefill,
  handleSetUtilization,
  handleVoidReceipt,
} from './server/neonHandlers';

function loadDotEnvLocal() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function neonApiDevPlugin(): Plugin {
  return {
    name: 'neon-api-dev-middleware',
    configureServer(server) {
      loadDotEnvLocal();
      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0];
        if (!url || !url.startsWith('/api/')) return next();

        try {
          if (url === '/api/dashboard' && req.method === 'GET') {
            const data = await handleGetDashboard();
            return sendJson(res, 200, data);
          }
          if (url === '/api/utilization' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const out = await handleSetUtilization(body as Parameters<typeof handleSetUtilization>[0]);
            return sendJson(res, 200, out);
          }
          if (url === '/api/refill' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const out = await handleLogRefill(body as Parameters<typeof handleLogRefill>[0]);
            return sendJson(res, 200, out);
          }
          if (url === '/api/void-receipt' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const out = await handleVoidReceipt(body as Parameters<typeof handleVoidReceipt>[0]);
            return sendJson(res, 200, out);
          }
          if (url === '/api/gemini' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const out = await handleGemini(body as Parameters<typeof handleGemini>[0]);
            return sendJson(res, 200, out);
          }
          return sendJson(res, 404, { error: `Unknown API route: ${url}` });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Server error';
          return sendJson(res, url === '/api/gemini' ? 502 : 500, { error: message });
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), neonApiDevPlugin()],
});
