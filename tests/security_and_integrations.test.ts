import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before } from 'node:test';

import { POST as authLoginPost } from '../api/auth/login.js';
import { POST as authLogoutPost } from '../api/auth/logout.js';
import { GET as authSessionGet } from '../api/auth/session.js';
import { GET as dashboardGet } from '../api/dashboard.js';
import { POST as utilizationPost } from '../api/utilization.js';
import { POST as refillPost } from '../api/refill.js';
import { POST as voidReceiptPost } from '../api/void-receipt.js';
import { POST as aiPost } from '../api/ai.js';
import { GET as whatsappGet, POST as whatsappPost } from '../api/whatsapp/webhook.js';
import { POST as chatgptActionsPost } from '../api/chatgpt/actions.js';
import { GET as chatgptOpenApiGet } from '../api/chatgpt/openapi.js';

import { loadEnvFiles } from '../server/index.js';
import { closeDbPool, dbQuery } from '../server/db/client.js';
import {
  createSessionToken,
  hashPasscodeScrypt,
  SESSION_COOKIE_NAME,
} from '../server/security/auth.js';
import { resetMemoryConfirmations } from '../server/security/confirmations.js';
import { redactSensitiveData } from '../server/security/errors.js';
import { resetMemoryRateLimits } from '../server/security/rateLimit.js';
import {
  handleWhatsAppWebhookPost,
  resetMemoryProcessedWhatsAppIds,
} from '../server/whatsapp/cloudApi.js';
import type { AiModelAdapter } from '../server/ai/pantryAssistant.js';
import { handleLogRefill, handleVoidReceipt } from '../server/neonHandlers.js';

const TEST_PASSCODE = 'Test-Pantry-Passcode-2026!';
const TEST_SESSION_SECRET = 'a'.repeat(48);
const TEST_CHATGPT_TOKEN = 'chatgpt_test_bearer_token_9876543210';
const TEST_WA_SECRET = 'wa_test_app_secret_1234567890';
const TEST_WA_VERIFY = 'wa_test_verify_token_12345';
const ALLOWED_PHONE = '94771234567';
const UNAUTHORIZED_PHONE = '94779999999';

function signWhatsApp(bodyStr: string, secret = TEST_WA_SECRET): string {
  const hex = crypto.createHmac('sha256', secret).update(bodyStr, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

function makeWhatsAppPayload(messageId: string, from: string, text: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '123456789',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              messages: [
                {
                  from,
                  id: messageId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

let dbAvailable = false;

before(async () => {
  loadEnvFiles();
  process.env.SESSION_SECRET = TEST_SESSION_SECRET;
  process.env.APP_AUTH_PASSCODE_HASH = hashPasscodeScrypt(TEST_PASSCODE);
  delete process.env.APP_AUTH_PASSCODE;
  process.env.CHATGPT_BEARER_TOKEN = TEST_CHATGPT_TOKEN;
  process.env.WHATSAPP_APP_SECRET = TEST_WA_SECRET;
  process.env.WHATSAPP_VERIFY_TOKEN = TEST_WA_VERIFY;
  process.env.WHATSAPP_ALLOWED_PHONES = ALLOWED_PHONE;

  resetMemoryRateLimits();
  resetMemoryConfirmations();
  resetMemoryProcessedWhatsAppIds();

  if (process.env.DATABASE_URL?.trim()) {
    try {
      await dbQuery('SELECT 1');
      dbAvailable = true;
    } catch {
      dbAvailable = false;
    }
  }
});

after(async () => {
  await closeDbPool();
});

test('1. Unauthorized requests to all protected Web and ChatGPT endpoints return 401', async () => {
  const checks = [
    dashboardGet(new Request('http://localhost/api/dashboard')),
    utilizationPost(
      new Request('http://localhost/api/utilization', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unified_product_id: 'UNI-0001', manual_utilization_pct: 50 }),
      })
    ),
    refillPost(
      new Request('http://localhost/api/refill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ),
    voidReceiptPost(
      new Request('http://localhost/api/void-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt_id: 'TEST-1', confirm: true }),
      })
    ),
    aiPost(
      new Request('http://localhost/api/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Hello' }),
      })
    ),
    chatgptActionsPost(
      new Request('http://localhost/api/chatgpt/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'get_dashboard_summary' }),
      })
    ),
    chatgptOpenApiGet(new Request('http://localhost/api/chatgpt/openapi')),
  ];

  const responses = await Promise.all(checks);
  for (const res of responses) {
    assert.equal(res.status, 401, `Expected 401, got ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  }
});

test('2. Invalid tokens & cross-channel token misuse are rejected with 401', async () => {
  // Tampered session cookie
  const validToken = createSessionToken('owner');
  const tamperedToken = `${validToken.slice(0, -4)}XXXX`;
  const r1 = await dashboardGet(
    new Request('http://localhost/api/dashboard', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tamperedToken}` },
    })
  );
  assert.equal(r1.status, 401);

  // Expired session cookie
  const expiredToken = createSessionToken('owner', -10);
  const r2 = await dashboardGet(
    new Request('http://localhost/api/dashboard', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${expiredToken}` },
    })
  );
  assert.equal(r2.status, 401);

  // ChatGPT bearer token MUST NOT authenticate browser routes
  const r3 = await dashboardGet(
    new Request('http://localhost/api/dashboard', {
      headers: { authorization: `Bearer ${TEST_CHATGPT_TOKEN}` },
    })
  );
  assert.equal(r3.status, 401);

  // Browser session cookie MUST NOT authenticate ChatGPT Actions route
  const r4 = await chatgptActionsPost(
    new Request('http://localhost/api/chatgpt/actions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: `${SESSION_COOKIE_NAME}=${validToken}`,
      },
      body: JSON.stringify({ operation: 'get_dashboard_summary' }),
    })
  );
  assert.equal(r4.status, 401);

  // Wrong ChatGPT bearer token
  const r5 = await chatgptActionsPost(
    new Request('http://localhost/api/chatgpt/actions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: 'Bearer wrong_token_value',
      },
      body: JSON.stringify({ operation: 'get_dashboard_summary' }),
    })
  );
  assert.equal(r5.status, 401);
});

test('3. Web login/session/logout flow and login rate limiting', async () => {
  // Wrong passcode rejected
  const badLogin = await authLoginPost(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: JSON.stringify({ passcode: 'wrong-passcode' }),
    })
  );
  assert.equal(badLogin.status, 401);

  // Valid passcode sets HttpOnly session cookie
  const goodLogin = await authLoginPost(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.2' },
      body: JSON.stringify({ passcode: TEST_PASSCODE }),
    })
  );
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /pantrypulse_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);

  const cookiePair = setCookie.split(';')[0];
  const sessionRes = await authSessionGet(
    new Request('http://localhost/api/auth/session', {
      headers: { cookie: cookiePair },
    })
  );
  const sessionJson = (await sessionRes.json()) as { authenticated: boolean; configured: boolean };
  assert.equal(sessionJson.configured, true);
  assert.equal(sessionJson.authenticated, true);

  // Logout clears cookie
  const logoutRes = await authLogoutPost(
    new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie: cookiePair } })
  );
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('4. Invalid request payloads & SQL injection attempts are rejected with 400', async () => {
  const cookie = `${SESSION_COOKIE_NAME}=${createSessionToken('owner')}`;

  // Out-of-range utilization (> 100 and < 0)
  const u1 = await utilizationPost(
    new Request('http://localhost/api/utilization', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ unified_product_id: 'UNI-0001', manual_utilization_pct: 150 }),
    })
  );
  assert.equal(u1.status, 400);

  const u2 = await utilizationPost(
    new Request('http://localhost/api/utilization', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ unified_product_id: 'UNI-0001', manual_utilization_pct: -10 }),
    })
  );
  assert.equal(u2.status, 400);

  // SQL injection in product ID
  const sqliProduct = await utilizationPost(
    new Request('http://localhost/api/utilization', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        unified_product_id: "UNI-0001'; DROP TABLE receipt_log; --",
        manual_utilization_pct: 50,
      }),
    })
  );
  assert.equal(sqliProduct.status, 400);

  // SQL injection in receipt_id on void
  const sqliReceipt = await voidReceiptPost(
    new Request('http://localhost/api/void-receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ receipt_id: "R1' OR '1'='1", confirm: true }),
    })
  );
  assert.equal(sqliReceipt.status, 400);

  // Void receipt without explicit confirmation
  const voidNoConfirm = await voidReceiptPost(
    new Request('http://localhost/api/void-receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ receipt_id: 'TEST-1234' }),
    })
  );
  assert.equal(voidNoConfirm.status, 400);
  const voidNoConfirmBody = (await voidNoConfirm.json()) as { code: string };
  assert.equal(voidNoConfirmBody.code, 'CONFIRMATION_REQUIRED');

  // Invalid refill (discount > gross, negative price, invalid store)
  const badRefill = await refillPost(
    new Request('http://localhost/api/refill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        receipt_id: 'TEST-BAD-1',
        transaction_date: new Date().toISOString().slice(0, 10),
        store_brand: 'Fake Mart',
        outlet_location: 'Unknown',
        payment_method: 'Cash',
        lines: [{ product_name: 'Rice', qty: 2, unit_price_lkr: 250, discount_amount_lkr: 999 }],
      }),
    })
  );
  assert.equal(badRefill.status, 400);
});

test('5. WhatsApp webhook GET verification & POST signature checks', async () => {
  // Valid challenge handshake
  const okGet = await whatsappGet(
    new Request(
      `http://localhost/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${TEST_WA_VERIFY}&hub.challenge=CHALLENGE_OK`
    )
  );
  assert.equal(okGet.status, 200);
  assert.equal(await okGet.text(), 'CHALLENGE_OK');

  // Invalid verify token
  const badGet = await whatsappGet(
    new Request(
      'http://localhost/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHALLENGE_OK'
    )
  );
  assert.equal(badGet.status, 403);

  // Missing signature on POST
  const payload = makeWhatsAppPayload('wamid.sig.1', ALLOWED_PHONE, 'Which products are running low?');
  const noSig = await whatsappPost(
    new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
  );
  assert.equal(noSig.status, 401);

  // Wrong signature on POST
  const badSig = await whatsappPost(
    new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': signWhatsApp(payload, 'wrong_secret'),
      },
      body: payload,
    })
  );
  assert.equal(badSig.status, 401);
});

test('6. WhatsApp unauthorized senders and duplicate webhook deliveries are safely blocked', async () => {
  const sentMessages: Array<{ to: string; text: string }> = [];
  let aiInvocations = 0;

  const mockAi: AiModelAdapter = {
    async planTools() {
      aiInvocations += 1;
      return {
        provider: 'mock',
        model: 'mock-1',
        toolCalls: [{ name: 'get_dashboard_summary', args: {} }],
        text: null,
      };
    },
    async summarizeResults() {
      return 'Summary from grounded DB.';
    },
  };

  // Unauthorized sender
  const unauthPayload = makeWhatsAppPayload('wamid.unauth.1', UNAUTHORIZED_PHONE, 'Show all receipts');
  const unauthRes = await handleWhatsAppWebhookPost({
    rawBody: Buffer.from(unauthPayload, 'utf8'),
    signatureHeader: signWhatsApp(unauthPayload),
    sendMessage: async (m) => {
      sentMessages.push(m);
      return { ok: true };
    },
    aiAdapter: mockAi,
  });
  assert.equal(unauthRes.unauthorized, 1);
  assert.equal(unauthRes.processed, 0);
  assert.equal(aiInvocations, 0, 'Unauthorized sender must never invoke AI or DB');
  assert.equal(sentMessages.length, 0);

  // Duplicate delivery test
  const dupId = `wamid.dup.${Date.now()}`;
  const dupPayload = makeWhatsAppPayload(dupId, ALLOWED_PHONE, 'Show dashboard summary');
  const first = await handleWhatsAppWebhookPost({
    rawBody: Buffer.from(dupPayload, 'utf8'),
    signatureHeader: signWhatsApp(dupPayload),
    sendMessage: async (m) => {
      sentMessages.push(m);
      return { ok: true };
    },
    aiAdapter: mockAi,
  });
  assert.equal(first.duplicates, 0);
  assert.equal(first.processed, 1);

  const second = await handleWhatsAppWebhookPost({
    rawBody: Buffer.from(dupPayload, 'utf8'),
    signatureHeader: signWhatsApp(dupPayload),
    sendMessage: async (m) => {
      sentMessages.push(m);
      return { ok: true };
    },
    aiAdapter: mockAi,
  });
  assert.equal(second.duplicates, 1);
  assert.equal(second.processed, 0);
  assert.equal(aiInvocations, 1, 'Duplicate delivery must not re-run AI or DB');
});

test('7. Write operations & receipt voids ALWAYS require confirmation; AI hallucinated IDs are rejected', async (t) => {
  if (!dbAvailable) {
    t.skip('DATABASE_URL not reachable in this environment');
    return;
  }

  const sent: Array<{ to: string; text: string }> = [];

  // 7a. Hallucinated product ID rejected without creating confirmation or mutating DB
  const hallucinatedAi: AiModelAdapter = {
    async planTools() {
      return {
        provider: 'mock',
        model: 'mock-1',
        toolCalls: [
          {
            name: 'set_product_utilization',
            args: { unified_product_id: 'UNI-9999', manual_utilization_pct: 40 },
          },
        ],
        text: null,
      };
    },
    async summarizeResults() {
      return '';
    },
  };

  const hallPayload = makeWhatsAppPayload(
    `wamid.hall.${Date.now()}`,
    ALLOWED_PHONE,
    'Set UNI-9999 to 40%'
  );
  await handleWhatsAppWebhookPost({
    rawBody: Buffer.from(hallPayload, 'utf8'),
    signatureHeader: signWhatsApp(hallPayload),
    sendMessage: async (m) => {
      sent.push(m);
      return { ok: true };
    },
    aiAdapter: hallucinatedAi,
  });
  assert.match(sent[sent.length - 1].text, /does not exist|Could not complete/i);

  // 7b. Valid utilization update via ChatGPT Actions requires two-step confirmation (no direct write!)
  const beforeRow = await dbQuery<{ manual_utilization_pct: number }>(
    `SELECT manual_utilization_pct::FLOAT8 AS manual_utilization_pct FROM public.pantry_utilization_overrides WHERE unified_product_id = 'UNI-0001'`
  );

  const proposeRes = await chatgptActionsPost(
    new Request('http://localhost/api/chatgpt/actions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${TEST_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({
        operation: 'set_product_utilization',
        params: { unified_product_id: 'UNI-0001', manual_utilization_pct: 42 },
      }),
    })
  );
  assert.equal(proposeRes.status, 200);
  const proposeJson = (await proposeRes.json()) as {
    status: string;
    data: { confirmation_token: string; requires_confirmation: boolean };
  };
  assert.equal(proposeJson.status, 'confirmation_required');
  assert.equal(proposeJson.data.requires_confirmation, true);
  assert.match(proposeJson.data.confirmation_token, /^CNF-/);

  // Verify DB was NOT modified prior to confirmation
  const afterProposeRow = await dbQuery<{ manual_utilization_pct: number }>(
    `SELECT manual_utilization_pct::FLOAT8 AS manual_utilization_pct FROM public.pantry_utilization_overrides WHERE unified_product_id = 'UNI-0001'`
  );
  assert.deepEqual(afterProposeRow.rows, beforeRow.rows, 'DB must not change before explicit confirmation');

  // Cancel confirmation cleanly
  const cancelRes = await chatgptActionsPost(
    new Request('http://localhost/api/chatgpt/actions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${TEST_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({
        operation: 'cancel_action',
        params: { confirmation_token: proposeJson.data.confirmation_token },
      }),
    })
  );
  assert.equal(cancelRes.status, 200);

  // Confirming a cancelled token MUST fail with 404
  const reuseRes = await chatgptActionsPost(
    new Request('http://localhost/api/chatgpt/actions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${TEST_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({
        operation: 'confirm_action',
        params: { confirmation_token: proposeJson.data.confirmation_token },
      }),
    })
  );
  assert.equal(reuseRes.status, 404);

  // OpenAPI spec accessible with valid ChatGPT bearer token
  const specRes = await chatgptOpenApiGet(
    new Request('http://localhost/api/chatgpt/openapi', {
      headers: { authorization: `Bearer ${TEST_CHATGPT_TOKEN}` },
    })
  );
  assert.equal(specRes.status, 200);
  assert.match(await specRes.text(), /openapi:\s*3\.1\.0/);
});

test('8. Duplicate receipt rejection, transactional rollback on failure, and confirmed void cleanup', async (t) => {
  if (!dbAvailable) {
    t.skip('DATABASE_URL not reachable in this environment');
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  const failedReceiptId = `TST-ROLLBACK-${Date.now()}`;

  // 8a. Transaction rollback: line 2 references non-existent UNI-9999 -> whole transaction must roll back
  await assert.rejects(
    () =>
      handleLogRefill({
        receipt_id: failedReceiptId,
        transaction_date: today,
        store_brand: 'Keells Super',
        outlet_location: 'Keells - Kandy 2',
        payment_method: 'Credit Card',
        lines: [
          {
            unified_product_id: 'UNI-0001',
            product_name: 'Ambewela Fresh Milk 1L',
            department: 'Dairy',
            unit_of_measure: 'Unit',
            qty: 1,
            unit_price_lkr: 450,
            discount_amount_lkr: 0,
          },
          {
            unified_product_id: 'UNI-9999',
            product_name: 'Ghost Item',
            department: 'Dairy',
            unit_of_measure: 'Unit',
            qty: 1,
            unit_price_lkr: 100,
            discount_amount_lkr: 0,
          },
        ],
      }),
    (err: unknown) => (err as { statusCode?: number }).statusCode === 400
  );

  const orphanCheck = await dbQuery(
    `SELECT 1 FROM public.receipt_log WHERE receipt_id = $1`,
    [failedReceiptId]
  );
  assert.equal(orphanCheck.rowCount, 0, 'Failed refill must leave zero orphaned receipt rows');

  // 8b. Create a valid test receipt, verify duplicate rejection (409), verify confirmed void + repeated void rejection (404)
  const testReceiptId = `TST-DUP-${Date.now()}`;
  const created = await handleLogRefill(
    {
      receipt_id: testReceiptId,
      transaction_date: today,
      store_brand: 'Keells Super',
      outlet_location: 'Keells - Kandy 2',
      payment_method: 'Credit Card',
      lines: [
        {
          unified_product_id: 'UNI-0001',
          product_name: 'Ambewela Fresh Milk 1L',
          department: 'Dairy',
          unit_of_measure: 'Unit',
          qty: 1,
          unit_price_lkr: 450,
          discount_amount_lkr: 0,
        },
      ],
    },
    { actorType: 'system', actorId: 'security_test' }
  );
  assert.equal(created.ok, true);

  try {
    // Duplicate receipt must throw 409
    await assert.rejects(
      () =>
        handleLogRefill({
          receipt_id: testReceiptId,
          transaction_date: today,
          store_brand: 'Keells Super',
          outlet_location: 'Keells - Kandy 2',
          payment_method: 'Credit Card',
          lines: [
            {
              unified_product_id: 'UNI-0001',
              product_name: 'Ambewela Fresh Milk 1L',
              department: 'Dairy',
              unit_of_measure: 'Unit',
              qty: 1,
              unit_price_lkr: 450,
              discount_amount_lkr: 0,
            },
          ],
        }),
      (err: unknown) => (err as { statusCode?: number; code?: string }).statusCode === 409
    );

    // ChatGPT request_receipt_void returns confirmation prompt without deleting
    const voidReqRes = await chatgptActionsPost(
      new Request('http://localhost/api/chatgpt/actions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${TEST_CHATGPT_TOKEN}`,
        },
        body: JSON.stringify({
          operation: 'request_receipt_void',
          params: { receipt_id: testReceiptId, reason: 'Automated test cleanup' },
        }),
      })
    );
    assert.equal(voidReqRes.status, 200);
    const voidReqJson = (await voidReqRes.json()) as {
      status: string;
      data: { confirmation_token: string };
    };
    assert.equal(voidReqJson.status, 'confirmation_required');

    // Confirm void via ChatGPT confirm_action
    const confirmVoidRes = await chatgptActionsPost(
      new Request('http://localhost/api/chatgpt/actions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${TEST_CHATGPT_TOKEN}`,
        },
        body: JSON.stringify({
          operation: 'confirm_action',
          params: { confirmation_token: voidReqJson.data.confirmation_token },
        }),
      })
    );
    assert.equal(confirmVoidRes.status, 200);

    // Repeated void must fail with 404
    await assert.rejects(
      () => handleVoidReceipt({ receipt_id: testReceiptId, confirm: true }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404
    );
  } finally {
    // Safety cleanup in case an assertion failed before voiding
    await handleVoidReceipt({ receipt_id: testReceiptId, confirm: true }).catch(() => {});
  }
});

test('9. Authenticated dashboard pagination works and secret redaction strips credentials', async (t) => {
  const redacted = redactSensitiveData({
    token: 'secret_abc',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9',
    note: 'postgresql://user:pass@ep-cool.neon.tech/neondb',
    safe: 'Ambewela Fresh Milk',
  }) as Record<string, unknown>;

  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.note, '[REDACTED_CONNECTION_URI]');
  assert.equal(redacted.safe, 'Ambewela Fresh Milk');

  if (!dbAvailable) {
    t.skip('DATABASE_URL not reachable in this environment');
    return;
  }

  const cookie = `${SESSION_COOKIE_NAME}=${createSessionToken('owner')}`;
  const res = await dashboardGet(
    new Request(
      'http://localhost/api/dashboard?receiptsLimit=5&productsLimit=10&includeTransactions=false',
      { headers: { cookie } }
    )
  );
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    products: unknown[];
    receipts: unknown[];
    transactions: unknown[];
    pagination: { receipts: { limit: number; returned: number; total: number } };
  };
  assert.ok(data.products.length <= 10);
  assert.ok(data.receipts.length <= 5);
  assert.equal(data.transactions.length, 0);
  assert.equal(data.pagination.receipts.limit, 5);
});
