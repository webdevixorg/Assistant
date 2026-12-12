import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

import { POST as authLoginPost } from './api/auth/login';
import { POST as authLogoutPost } from './api/auth/logout';
import { GET as authSessionGet } from './api/auth/session';
import { GET as dashboardGet } from './api/dashboard';
import { POST as utilizationPost } from './api/utilization';
import { POST as refillPost } from './api/refill';
import { POST as voidReceiptPost } from './api/void-receipt';
import { POST as aiPost } from './api/ai';
import { GET as whatsappGet, POST as whatsappPost } from './api/whatsapp/webhook';
import { POST as chatgptActionsPost } from './api/chatgpt/actions';
import { GET as chatgptOpenApiGet } from './api/chatgpt/openapi';

function loadDotEnvLocal() {
  for (const filename of ['.env.local', '.env']) {
    const envPath = path.resolve(process.cwd(), filename);
    if (!fs.existsSync(envPath)) continue;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
    }
  }
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const host = req.headers.host || 'localhost:5173';
  const url = `http://${host}${req.url || '/'}`;
  const method = req.method || 'GET';
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (typeof v === 'string') {
      headers.set(k, v);
    }
  }
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await readRawBody(req) : undefined;
  return new Request(url, {
    method,
    headers,
    ...(body ? { body: new Uint8Array(body) } : {}),
  });
}

async function sendWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

type WebRouteHandler = (request: Request) => Promise<Response>;

const DEV_API_ROUTES: Record<string, Partial<Record<string, WebRouteHandler>>> = {
  '/api/auth/login': { POST: authLoginPost },
  '/api/auth/logout': { POST: authLogoutPost },
  '/api/auth/session': { GET: authSessionGet },
  '/api/dashboard': { GET: dashboardGet },
  '/api/utilization': { POST: utilizationPost },
  '/api/refill': { POST: refillPost },
  '/api/void-receipt': { POST: voidReceiptPost },
  '/api/ai': { POST: aiPost },
  '/api/whatsapp/webhook': { GET: whatsappGet, POST: whatsappPost },
  '/api/chatgpt/actions': { POST: chatgptActionsPost },
  '/api/chatgpt/openapi': { GET: chatgptOpenApiGet },
};

function pantryPulseApiDevPlugin(): Plugin {
  return {
    name: 'pantrypulse-secured-api-dev-middleware',
    configureServer(server) {
      loadDotEnvLocal();
      server.middlewares.use(async (req, res, next) => {
        const pathname = req.url?.split('?')[0];
        if (!pathname || !pathname.startsWith('/api/')) return next();

        const route = DEV_API_ROUTES[pathname];
        const method = (req.method || 'GET').toUpperCase();
        const handler = route?.[method];
        if (!handler) {
          res.statusCode = route ? 405 : 404;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: route ? 'Method not allowed' : 'API route not found' }));
          return;
        }

        try {
          const webReq = await toWebRequest(req);
          const webRes = await handler(webReq);
          await sendWebResponse(res, webRes);
        } catch {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'An internal server error occurred.' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pantryPulseApiDevPlugin()],
});
