import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { dbQuery } from './db/client.ts';
import {
  handleGetDashboard,
  handleGroqAi,
  handleLogRefill,
  handleSetUtilization,
  handleVoidReceipt,
} from './neonHandlers.ts';
import { handleChatGptAction } from './chatgpt/actionsHandler.ts';
import { createInventoryActionRouter, type InventoryRouterDeps } from './routes/inventoryAction.ts';
import { recordAuditLog } from './security/auditLog.ts';
import {
  authenticateChatGPTRequest,
  authenticateWebRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  createSessionToken,
  fromNodeHeaders,
  getClientIp,
  isHttpsRequest,
  isWebAuthConfigured,
  parseCookieHeader,
  securityHeaders,
  SESSION_COOKIE_NAME,
  verifyPasscode,
  verifySessionToken,
} from './security/auth.ts';
import { AppError, toSafeErrorResponse } from './security/errors.ts';
import { enforceRateLimit } from './security/rateLimit.ts';
import { parseDashboardQuery } from './security/validation.ts';
import { handleWhatsAppWebhookPost } from './whatsapp/cloudApi.ts';

export function loadEnvFiles(): void {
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

function sendSafeError(res: Response, err: unknown, context: string): void {
  const safe = toSafeErrorResponse(err, context);
  if (safe.headers) {
    for (const [k, v] of Object.entries(safe.headers)) res.setHeader(k, v);
  }
  res.status(safe.status).json(safe.body);
}

export function createApp(deps: InventoryRouterDeps = {}): Express {
  const app = express();

  app.use((_req, res, next) => {
    for (const [k, v] of Object.entries(securityHeaders())) {
      res.setHeader(k, v);
    }
    next();
  });

  // Raw body parser specifically for Meta WhatsApp webhook signature verification
  app.post(
    '/api/whatsapp/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req: Request, res: Response) => {
      const reqHeaders = fromNodeHeaders(req.headers);
      const ip = getClientIp(reqHeaders);
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
        const outcome = await handleWhatsAppWebhookPost({
          rawBody,
          signatureHeader: reqHeaders.getHeader('x-hub-signature-256'),
          ipAddress: ip,
        });
        res.status(200).json(outcome);
      } catch (err) {
        sendSafeError(res, err, 'express.whatsapp.webhook');
      }
    }
  );

  app.use(express.json({ limit: '1mb' }));

  // Health check
  app.get('/api/health', async (_req: Request, res: Response) => {
    try {
      let dbConnected = false;
      if (process.env.DATABASE_URL?.trim()) {
        await dbQuery('SELECT 1 AS ok');
        dbConnected = true;
      }
      res.status(200).json({
        ok: true,
        service: 'pantrypulse-api',
        database: dbConnected ? 'connected' : 'unconfigured',
        authConfigured: isWebAuthConfigured(),
        groqConfigured: Boolean(process.env.GROQ_API_KEY?.trim()),
        whatsappConfigured: Boolean(
          process.env.WHATSAPP_APP_SECRET?.trim() && process.env.WHATSAPP_VERIFY_TOKEN?.trim()
        ),
        chatgptConfigured: Boolean(process.env.CHATGPT_BEARER_TOKEN?.trim()),
      });
    } catch (err) {
      sendSafeError(res, err, 'express.health');
    }
  });

  // Auth routes
  app.get('/api/auth/session', (req: Request, res: Response) => {
    const configured = isWebAuthConfigured();
    if (!configured) {
      res.json({ ok: true, configured: false, authenticated: false });
      return;
    }
    const cookies = parseCookieHeader(fromNodeHeaders(req.headers).getHeader('cookie'));
    const session = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    res.json({
      ok: true,
      configured: true,
      authenticated: Boolean(session),
      ...(session ? { actor: session.sub } : {}),
    });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      await enforceRateLimit({ key: `auth:login:${ip}`, limit: 10, windowSeconds: 900 });
      const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
      if (!passcode.trim()) throw new AppError(400, 'Passcode is required.', 'VALIDATION_ERROR');
      if (!verifyPasscode(passcode)) {
        await recordAuditLog({
          actorType: 'web_session',
          actorId: 'anonymous',
          action: 'auth.login',
          status: 'denied',
          ipAddress: ip,
        });
        throw new AppError(401, 'Invalid passcode.', 'INVALID_CREDENTIALS');
      }
      const token = createSessionToken('owner');
      res.setHeader('Set-Cookie', buildSessionCookie(token, isHttpsRequest(reqHeaders)));
      await recordAuditLog({
        actorType: 'web_session',
        actorId: 'owner',
        action: 'auth.login',
        status: 'success',
        ipAddress: ip,
      });
      res.json({ ok: true, authenticated: true, actor: 'owner' });
    } catch (err) {
      sendSafeError(res, err, 'express.auth.login');
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    res.setHeader('Set-Cookie', buildClearSessionCookie(isHttpsRequest(reqHeaders)));
    res.json({ ok: true, authenticated: false });
  });

  // Protected Web API routes
  app.use('/api/inventory', (req: Request, res: Response, next) => {
    try {
      authenticateWebRequest(fromNodeHeaders(req.headers));
      next();
    } catch (err) {
      sendSafeError(res, err, 'express.inventory.auth');
    }
  }, createInventoryActionRouter(deps));

  app.get('/api/dashboard', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateWebRequest(reqHeaders);
      await enforceRateLimit({ key: `api:dashboard:${auth.actorId}:${ip}`, limit: 60, windowSeconds: 60 });
      const url = new URL(req.originalUrl, 'http://localhost');
      const data = await handleGetDashboard(parseDashboardQuery(url.searchParams));
      res.json(data);
    } catch (err) {
      sendSafeError(res, err, 'express.dashboard');
    }
  });

  app.post('/api/utilization', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateWebRequest(reqHeaders);
      await enforceRateLimit({ key: `api:utilization:${auth.actorId}:${ip}`, limit: 120, windowSeconds: 60 });
      const out = await handleSetUtilization(req.body, { ...auth, ipAddress: ip });
      res.json(out);
    } catch (err) {
      sendSafeError(res, err, 'express.utilization');
    }
  });

  app.post('/api/refill', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateWebRequest(reqHeaders);
      await enforceRateLimit({ key: `api:refill:${auth.actorId}:${ip}`, limit: 20, windowSeconds: 60 });
      const out = await handleLogRefill(req.body, { ...auth, ipAddress: ip });
      res.status(201).json(out);
    } catch (err) {
      sendSafeError(res, err, 'express.refill');
    }
  });

  app.post('/api/void-receipt', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateWebRequest(reqHeaders);
      await enforceRateLimit({ key: `api:void:${auth.actorId}:${ip}`, limit: 10, windowSeconds: 60 });
      const out = await handleVoidReceipt(req.body, { ...auth, ipAddress: ip });
      res.json(out);
    } catch (err) {
      sendSafeError(res, err, 'express.void-receipt');
    }
  });

  app.post('/api/ai', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateWebRequest(reqHeaders);
      await enforceRateLimit({ key: `api:ai:${auth.actorId}:${ip}`, limit: 20, windowSeconds: 60 });
      const out = await handleGroqAi(req.body);
      res.json(out);
    } catch (err) {
      sendSafeError(res, err, 'express.ai');
    }
  });

  // Dedicated ChatGPT Actions API (independent Bearer token auth)
  app.post('/api/chatgpt/actions', async (req: Request, res: Response) => {
    const reqHeaders = fromNodeHeaders(req.headers);
    const ip = getClientIp(reqHeaders);
    try {
      const auth = authenticateChatGPTRequest(reqHeaders);
      await enforceRateLimit({ key: `api:chatgpt:${auth.actorId}:${ip}`, limit: 60, windowSeconds: 60 });
      const out = await handleChatGptAction(req.body, { ...auth, ipAddress: ip });
      res.json(out);
    } catch (err) {
      sendSafeError(res, err, 'express.chatgpt.actions');
    }
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ ok: false, error: 'API route not found', code: 'NOT_FOUND' });
  });

  return app;
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  loadEnvFiles();
  const port = Number(process.env.PORT) || 3001;
  const app = createApp();
  app.listen(port, () => {
    console.log(`PantryPulse secured API listening on http://localhost:${port}`);
  });
}
