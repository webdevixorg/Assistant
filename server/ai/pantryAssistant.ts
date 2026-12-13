import Groq from 'groq-sdk';
import {
  DEFAULT_GROQ_MODEL,
  handleLogRefill,
  handleSetUtilization,
  handleVoidReceipt,
  queryDashboardSummary,
  queryLowStockProducts,
  queryPantryProducts,
  queryProductDetails,
  queryReceiptHistory,
  querySpendingSummary,
  type OperationActor,
} from '../neonHandlers.js';
import { recordAuditLog } from '../security/auditLog.js';
import {
  cancelPendingConfirmation,
  consumePendingConfirmation,
  createPendingConfirmation,
  getLatestPendingConfirmation,
  type ConfirmationChannel,
  type PendingConfirmation,
} from '../security/confirmations.js';
import { AppError } from '../security/errors.js';
import {
  validateProductId,
  validateReceiptId,
  validateRefillPayload,
  validateUtilizationPayload,
} from '../security/validation.js';

export const ALLOWED_ASSISTANT_TOOLS = [
  'get_dashboard_summary',
  'get_pantry_products',
  'get_low_stock_products',
  'get_spending_summary',
  'get_receipt_history',
  'get_product_details',
  'set_product_utilization',
  'create_refill_receipt',
  'request_receipt_void',
] as const;

export type AssistantToolName = (typeof ALLOWED_ASSISTANT_TOOLS)[number];

export interface AssistantToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface AssistantToolExecution {
  tool: string;
  args: Record<string, unknown>;
  status: 'executed' | 'confirmation_required' | 'rejected';
  result: unknown;
  confirmationToken?: string;
}

export interface AiTurnResult {
  provider: 'groq' | 'mock';
  model: string;
  toolCalls: AssistantToolCall[];
  text: string | null;
}

export interface AiModelAdapter {
  planTools(params: { systemPrompt: string; userMessage: string }): Promise<AiTurnResult>;
  summarizeResults(params: {
    systemPrompt: string;
    userMessage: string;
    toolResults: AssistantToolExecution[];
  }): Promise<string>;
}

const SYSTEM_PROMPT = `You are PantryPulse Assistant, a grounded household grocery and pantry assistant powered by Groq.
You MUST ONLY use the 9 predefined tools to read or propose changes to PantryPulse data.
Strict rules:
1. NEVER invent products, product IDs, prices, quantities, receipts, or spending totals. Always call a read tool first.
2. NEVER generate SQL or attempt direct database access.
3. For pantry availability ("What is currently available in my pantry?") -> call get_pantry_products.
4. For low-stock / running low items -> call get_low_stock_products.
5. For grocery spending ("How much did I spend this month?", "How much at Glomark?", "Show my monthly grocery spending") -> call get_spending_summary.
6. For receipts ("Show my latest Keells receipts") -> call get_receipt_history.
7. For specific product info -> call get_product_details.
8. For utilization changes ("Set utilization of UNI-0623 to 40%") -> call set_product_utilization.
9. For adding refill items ("Add 2 kg of rice at Rs. 250 per kg to today's refill receipt") -> call create_refill_receipt.
10. For voiding a receipt -> call request_receipt_void.
11. Note that write tools (set_product_utilization, create_refill_receipt, request_receipt_void) ALWAYS require explicit user confirmation before executing.`;

export const GROQ_ASSISTANT_TOOLS: Groq.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_dashboard_summary',
      description:
        'Get high-level PantryPulse KPIs: total receipts, lifetime spend, savings, 30-day forecast, and pantry status counts.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_pantry_products',
      description:
        'List or search available pantry products with their latest price, department, and utilization status.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Optional keyword to search products.' },
          department: { type: 'string', description: 'Optional department filter.' },
          status: {
            type: 'string',
            description: 'Optional status filter: BUY_NOW, BUY_SOON, or STOCKED.',
            enum: ['BUY_NOW', 'BUY_SOON', 'STOCKED'],
          },
          limit: { type: 'integer', description: 'Max items (1-50, default 20).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_low_stock_products',
      description: 'Get pantry items running low or due for purchase (BUY_NOW and BUY_SOON).',
      parameters: {
        type: 'object',
        properties: {
          department: { type: 'string', description: 'Optional department filter.' },
          status: {
            type: 'string',
            description: 'Optional urgency filter.',
            enum: ['BUY_NOW', 'BUY_SOON'],
          },
          limit: { type: 'integer', description: 'Max items (1-50, default 20).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_spending_summary',
      description:
        'Get grocery spending totals and monthly breakdown, optionally filtered by store (Keells Super or Glomark), month (YYYY-MM), or year (YYYY).',
      parameters: {
        type: 'object',
        properties: {
          store_brand: {
            type: 'string',
            description: 'Optional store filter: Keells Super or Glomark.',
            enum: ['Keells Super', 'Glomark'],
          },
          month: { type: 'string', description: 'Optional month filter in YYYY-MM format.' },
          year: { type: 'string', description: 'Optional year filter in YYYY format.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_receipt_history',
      description: 'Get recent supermarket receipts or details of a specific receipt by receipt_id.',
      parameters: {
        type: 'object',
        properties: {
          store_brand: {
            type: 'string',
            description: 'Optional store filter.',
            enum: ['Keells Super', 'Glomark'],
          },
          receipt_id: { type: 'string', description: 'Optional specific receipt ID.' },
          limit: { type: 'integer', description: 'Max receipts (1-25, default 10).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_product_details',
      description:
        'Get detailed history, prices, and replenishment status for a specific product by ID or name.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'string', description: 'Unified product ID (e.g. UNI-0001).' },
          query: { type: 'string', description: 'Product name search query.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_product_utilization',
      description:
        'Propose updating a product manual utilization percentage (0-100). Creates a confirmation prompt before changing the database.',
      parameters: {
        type: 'object',
        properties: {
          unified_product_id: {
            type: 'string',
            description: 'Exact unified product ID (e.g. UNI-0623) if provided.',
          },
          product_name: {
            type: 'string',
            description: 'Product name if ID was not provided.',
          },
          manual_utilization_pct: {
            type: 'integer',
            description: 'Utilization percentage from 0 to 100.',
          },
          note: { type: 'string', description: 'Optional short note.' },
        },
        required: ['manual_utilization_pct'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_refill_receipt',
      description:
        'Propose creating a refill receipt with one or more purchased items. Requires explicit user confirmation before writing to the database.',
      parameters: {
        type: 'object',
        properties: {
          store_brand: {
            type: 'string',
            description: 'Store brand.',
            enum: ['Keells Super', 'Glomark'],
          },
          outlet_location: { type: 'string', description: 'Store outlet location.' },
          transaction_date: {
            type: 'string',
            description: 'Receipt date in YYYY-MM-DD (defaults to today).',
          },
          payment_method: {
            type: 'string',
            description: 'Payment method (default Credit Card).',
          },
          lines: {
            type: 'array',
            description: 'Purchased line items.',
            items: {
              type: 'object',
              properties: {
                unified_product_id: {
                  type: 'string',
                  description: 'Optional existing UNI-XXXX product ID.',
                },
                product_name: { type: 'string', description: 'Product name.' },
                department: {
                  type: 'string',
                  description: 'Department (default General Groceries).',
                },
                unit_of_measure: {
                  type: 'string',
                  description: 'Unit such as kg, Unit, Pack, L.',
                },
                qty: { type: 'number', description: 'Quantity (> 0).' },
                unit_price_lkr: { type: 'number', description: 'Unit price in LKR (>= 0).' },
                discount_amount_lkr: {
                  type: 'number',
                  description: 'Optional discount in LKR (>= 0).',
                },
              },
              required: ['product_name', 'qty', 'unit_price_lkr'],
            },
          },
        },
        required: ['lines'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_receipt_void',
      description:
        'Propose voiding (permanently deleting) a receipt by receipt_id. Always requires explicit confirmation before execution.',
      parameters: {
        type: 'object',
        properties: {
          receipt_id: { type: 'string', description: 'The exact receipt_id to void.' },
          reason: { type: 'string', description: 'Optional reason for voiding.' },
        },
        required: ['receipt_id'],
      },
    },
  },
];

function createGroqAiAdapter(): AiModelAdapter {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      503,
      'Groq AI assistant is not configured. Set GROQ_API_KEY on the server.',
      'AI_NOT_CONFIGURED'
    );
  }

  const model = process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;
  const groq = new Groq({ apiKey });

  return {
    async planTools({ systemPrompt, userMessage }) {
      const completion = await groq.chat.completions.create({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
        tools: GROQ_ASSISTANT_TOOLS,
        tool_choice: 'auto',
      });
      const msg = completion.choices[0]?.message;
      const calls: AssistantToolCall[] = [];
      for (const tc of msg?.tool_calls ?? []) {
        if (tc.type !== 'function') continue;
        let parsed: Record<string, unknown> = {};
        try {
          const raw = JSON.parse(tc.function.arguments || '{}');
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            parsed = raw as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
        calls.push({ name: tc.function.name, args: parsed });
      }
      return {
        provider: 'groq',
        model,
        toolCalls: calls,
        text: msg?.content ?? null,
      };
    },

    async summarizeResults({ systemPrompt, userMessage, toolResults }) {
      const completion = await groq.chat.completions.create({
        model,
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content: `${systemPrompt}\nSummarize ONLY the exact JSON tool results below for the user in concise plain text (suitable for WhatsApp). Never invent figures or items not present in the JSON.`,
          },
          {
            role: 'user',
            content: `User message: ${userMessage}\n\nTool results JSON:\n${JSON.stringify(toolResults)}`,
          },
        ],
      });
      return completion.choices[0]?.message?.content?.trim() || formatFallbackReply(toolResults);
    },
  };
}

function formatFallbackReply(executions: AssistantToolExecution[]): string {
  const parts: string[] = [];
  for (const ex of executions) {
    if (ex.status === 'confirmation_required' && ex.result && typeof ex.result === 'object') {
      const r = ex.result as { summary?: string; confirmation_token?: string };
      parts.push(
        `Confirmation required:\n${r.summary ?? 'Proposed change'}\n\nReply "YES" or "CONFIRM ${r.confirmation_token ?? ''}" to proceed, or "CANCEL" to abort.`
      );
    } else if (ex.status === 'rejected' && ex.result && typeof ex.result === 'object') {
      const r = ex.result as { error?: string };
      parts.push(`Could not complete ${ex.tool}: ${r.error ?? 'Invalid request.'}`);
    } else {
      parts.push(`${ex.tool}: ${JSON.stringify(ex.result)}`);
    }
  }
  return parts.join('\n\n') || 'Done.';
}

async function lookupValidatedProduct(productId?: unknown, productName?: unknown) {
  if (typeof productId === 'string' && productId.trim()) {
    const validId = validateProductId(productId);
    const details = await queryProductDetails({ productId: validId });
    if (!details.found || !details.product) {
      throw new AppError(404, `Product ${validId} does not exist in PantryPulse.`, 'PRODUCT_NOT_FOUND');
    }
    return details.product as Record<string, unknown>;
  }
  if (typeof productName === 'string' && productName.trim()) {
    const details = await queryProductDetails({ query: productName.trim() });
    if (!details.found || !details.product) {
      throw new AppError(
        404,
        `No matching product found in PantryPulse for "${productName.trim()}".`,
        'PRODUCT_NOT_FOUND'
      );
    }
    return details.product as Record<string, unknown>;
  }
  throw new AppError(400, 'Please specify a valid product ID or product name.', 'VALIDATION_ERROR');
}

export async function runPredefinedTool(
  call: AssistantToolCall,
  context: {
    channel: ConfirmationChannel;
    actor: OperationActor;
  }
): Promise<AssistantToolExecution> {
  const { name, args } = call;

  if (!ALLOWED_ASSISTANT_TOOLS.includes(name as AssistantToolName)) {
    return {
      tool: name,
      args,
      status: 'rejected',
      result: { error: `Tool "${name}" is not permitted.` },
    };
  }

  try {
    switch (name as AssistantToolName) {
      case 'get_dashboard_summary': {
        const result = await queryDashboardSummary();
        return { tool: name, args, status: 'executed', result };
      }

      case 'get_pantry_products': {
        const result = await queryPantryProducts({
          search: typeof args.search === 'string' ? args.search : undefined,
          department: typeof args.department === 'string' ? args.department : undefined,
          status:
            args.status === 'BUY_NOW' || args.status === 'BUY_SOON' || args.status === 'STOCKED'
              ? args.status
              : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 20,
        });
        return { tool: name, args, status: 'executed', result };
      }

      case 'get_low_stock_products': {
        const result = await queryLowStockProducts({
          department: typeof args.department === 'string' ? args.department : undefined,
          status: args.status === 'BUY_NOW' || args.status === 'BUY_SOON' ? args.status : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 20,
        });
        return { tool: name, args, status: 'executed', result };
      }

      case 'get_spending_summary': {
        const result = await querySpendingSummary({
          storeBrand: typeof args.store_brand === 'string' ? args.store_brand : undefined,
          month: typeof args.month === 'string' ? args.month : undefined,
          year: typeof args.year === 'string' ? args.year : undefined,
        });
        return { tool: name, args, status: 'executed', result };
      }

      case 'get_receipt_history': {
        const result = await queryReceiptHistory({
          storeBrand: typeof args.store_brand === 'string' ? args.store_brand : undefined,
          receiptId: typeof args.receipt_id === 'string' ? args.receipt_id : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 10,
        });
        return { tool: name, args, status: 'executed', result };
      }

      case 'get_product_details': {
        const result = await queryProductDetails({
          productId: typeof args.product_id === 'string' ? args.product_id : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
        });
        return { tool: name, args, status: 'executed', result };
      }

      case 'set_product_utilization': {
        const product = await lookupValidatedProduct(args.unified_product_id, args.product_name);
        const validated = validateUtilizationPayload({
          unified_product_id: String(product.unified_product_id),
          manual_utilization_pct: args.manual_utilization_pct,
          note: typeof args.note === 'string' ? args.note : `Requested via ${context.channel}`,
        });

        const summary =
          validated.manual_utilization_pct === null
            ? `Clear manual utilization override for ${product.unified_product_name} (${validated.unified_product_id}).`
            : `Set utilization of ${product.unified_product_name} (${validated.unified_product_id}) to ${validated.manual_utilization_pct}%.`;

        const confirmation = await createPendingConfirmation({
          channel: context.channel,
          actorId: context.actor.actorId,
          actionType: 'set_product_utilization',
          summary,
          payload: validated as unknown as Record<string, unknown>,
        });

        await recordAuditLog({
          actorType: context.actor.actorType,
          actorId: context.actor.actorId,
          action: 'utilization.confirmation_requested',
          targetType: 'unified_product',
          targetId: validated.unified_product_id,
          status: 'pending',
          ipAddress: context.actor.ipAddress,
          details: { token: confirmation.token, summary },
        });

        return {
          tool: name,
          args,
          status: 'confirmation_required',
          confirmationToken: confirmation.token,
          result: {
            requires_confirmation: true,
            confirmation_token: confirmation.token,
            expires_at: confirmation.expiresAt,
            summary,
            proposed_payload: validated,
          },
        };
      }

      case 'create_refill_receipt': {
        const rawLines = Array.isArray(args.lines) ? args.lines : [];
        if (rawLines.length === 0) {
          throw new AppError(
            400,
            'At least one item with product_name, qty, and unit_price_lkr is required.',
            'VALIDATION_ERROR'
          );
        }

        const today = new Date().toISOString().slice(0, 10);
        const storeBrand = args.store_brand === 'Glomark' ? 'Glomark' : 'Keells Super';
        const outletLocation =
          typeof args.outlet_location === 'string' && args.outlet_location.trim()
            ? args.outlet_location.trim()
            : storeBrand === 'Glomark'
              ? 'Glomark - Kandy MCC'
              : 'Keells - Kandy 2';

        const normalizedLines = [];
        for (const item of rawLines) {
          if (!item || typeof item !== 'object') {
            throw new AppError(400, 'Invalid refill line item.', 'VALIDATION_ERROR');
          }
          const rec = item as Record<string, unknown>;
          let resolvedUid: string | undefined;
          let resolvedDept =
            typeof rec.department === 'string' && rec.department.trim()
              ? rec.department.trim()
              : 'General Groceries';
          let resolvedUom =
            typeof rec.unit_of_measure === 'string' && rec.unit_of_measure.trim()
              ? rec.unit_of_measure.trim()
              : 'Unit';

          if (typeof rec.unified_product_id === 'string' && rec.unified_product_id.trim()) {
            const match = await lookupValidatedProduct(rec.unified_product_id);
            resolvedUid = String(match.unified_product_id);
            resolvedDept = String(match.department || resolvedDept);
            resolvedUom = String(match.unit_of_measure || resolvedUom);
          } else if (typeof rec.product_name === 'string' && rec.product_name.trim()) {
            const lookup = await queryProductDetails({ query: rec.product_name.trim() });
            if (lookup.found && lookup.product) {
              const p = lookup.product as Record<string, unknown>;
              resolvedUid = String(p.unified_product_id);
              resolvedDept = String(p.department || resolvedDept);
              resolvedUom = String(p.unit_of_measure || resolvedUom);
            }
          }

          normalizedLines.push({
            ...(resolvedUid ? { unified_product_id: resolvedUid } : {}),
            product_name: rec.product_name,
            department: resolvedDept,
            unit_of_measure: resolvedUom,
            qty: rec.qty,
            unit_price_lkr: rec.unit_price_lkr,
            discount_amount_lkr: rec.discount_amount_lkr ?? 0,
          });
        }

        const validated = validateRefillPayload({
          receipt_id: `RFL-${context.channel.toUpperCase().slice(0, 2)}-${Date.now().toString(36).toUpperCase()}`,
          transaction_date:
            typeof args.transaction_date === 'string' && args.transaction_date.trim()
              ? args.transaction_date.trim()
              : today,
          store_brand: storeBrand,
          outlet_location: outletLocation,
          payment_method:
            typeof args.payment_method === 'string' && args.payment_method.trim()
              ? args.payment_method.trim()
              : 'Credit Card',
          lines: normalizedLines,
        });

        const netTotal = validated.lines.reduce(
          (sum, l) => sum + Math.max(0, l.qty * l.unit_price_lkr - l.discount_amount_lkr),
          0
        );
        const lineSummary = validated.lines
          .map(
            (l) =>
              `• ${l.qty} ${l.unit_of_measure} ${l.product_name}${l.unified_product_id ? ` (${l.unified_product_id})` : ' (new catalog item)'} @ Rs. ${l.unit_price_lkr.toFixed(2)}`
          )
          .join('\n');

        const summary = `Create refill receipt #${validated.receipt_id} (${validated.store_brand}, ${validated.transaction_date}):\n${lineSummary}\nNet Total: Rs. ${netTotal.toFixed(2)}`;

        const confirmation = await createPendingConfirmation({
          channel: context.channel,
          actorId: context.actor.actorId,
          actionType: 'create_refill_receipt',
          summary,
          payload: validated as unknown as Record<string, unknown>,
        });

        await recordAuditLog({
          actorType: context.actor.actorType,
          actorId: context.actor.actorId,
          action: 'refill.confirmation_requested',
          targetType: 'receipt',
          targetId: validated.receipt_id,
          status: 'pending',
          ipAddress: context.actor.ipAddress,
          details: { token: confirmation.token, net_total_lkr: netTotal },
        });

        return {
          tool: name,
          args,
          status: 'confirmation_required',
          confirmationToken: confirmation.token,
          result: {
            requires_confirmation: true,
            confirmation_token: confirmation.token,
            expires_at: confirmation.expiresAt,
            summary,
            proposed_payload: validated,
          },
        };
      }

      case 'request_receipt_void': {
        const receiptId = validateReceiptId(args.receipt_id);
        const lookup = await queryReceiptHistory({ receiptId, limit: 1 });
        if (lookup.count === 0) {
          throw new AppError(
            404,
            `Receipt ${receiptId} does not exist or has already been voided.`,
            'RECEIPT_NOT_FOUND'
          );
        }
        const rec = lookup.receipts[0] as Record<string, unknown>;
        const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 200) : undefined;
        const summary = `PERMANENTLY VOID receipt #${receiptId} (${rec.store_brand} — ${rec.outlet_location}, ${rec.transaction_date}, Rs. ${Number(rec.net_paid_lkr).toFixed(2)}).`;

        const confirmation = await createPendingConfirmation({
          channel: context.channel,
          actorId: context.actor.actorId,
          actionType: 'request_receipt_void',
          summary,
          payload: { receipt_id: receiptId, confirm: true, ...(reason ? { reason } : {}) },
        });

        await recordAuditLog({
          actorType: context.actor.actorType,
          actorId: context.actor.actorId,
          action: 'receipt.void_confirmation_requested',
          targetType: 'receipt',
          targetId: receiptId,
          status: 'pending',
          ipAddress: context.actor.ipAddress,
          details: { token: confirmation.token, reason: reason ?? null },
        });

        return {
          tool: name,
          args,
          status: 'confirmation_required',
          confirmationToken: confirmation.token,
          result: {
            requires_confirmation: true,
            confirmation_token: confirmation.token,
            expires_at: confirmation.expiresAt,
            summary,
            receipt: rec,
          },
        };
      }
    }
  } catch (err) {
    const message =
      err instanceof AppError ? err.message : 'Unable to execute the requested inventory action.';
    return {
      tool: name,
      args,
      status: 'rejected',
      result: {
        error: message,
        code: err instanceof AppError ? err.code : 'EXECUTION_ERROR',
      },
    };
  }
}

export async function executeConfirmedAction(
  confirmation: PendingConfirmation,
  actor: OperationActor
): Promise<{ actionType: string; result: unknown; message: string }> {
  switch (confirmation.actionType) {
    case 'set_product_utilization': {
      const res = await handleSetUtilization(confirmation.payload, actor);
      const msg =
        'cleared' in res
          ? `Confirmed: Cleared utilization override for ${res.product_name} (${res.cleared}).`
          : `Confirmed: Updated ${res.product_name} (${res.unified_product_id}) utilization to ${res.manual_utilization_pct}%.`;
      return { actionType: confirmation.actionType, result: res, message: msg };
    }
    case 'create_refill_receipt': {
      const res = await handleLogRefill(confirmation.payload, actor);
      const msg = `Confirmed: Logged refill receipt #${res.receipt_id} (${res.items_refilled} item(s), Net Rs. ${res.net_paid_lkr.toFixed(2)}) and refreshed rollups.`;
      return { actionType: confirmation.actionType, result: res, message: msg };
    }
    case 'request_receipt_void': {
      const res = await handleVoidReceipt({ ...confirmation.payload, confirm: true }, actor);
      const msg = `Confirmed: Voided receipt #${res.receipt_id} and refreshed PantryPulse rollups.`;
      return { actionType: confirmation.actionType, result: res, message: msg };
    }
  }
}

export interface ProcessAssistantMessageResult {
  reply: string;
  provider?: string;
  model?: string;
  executions: AssistantToolExecution[];
  pendingConfirmation?: {
    token: string;
    summary: string;
    expiresAt: string;
  };
  confirmedAction?: {
    actionType: string;
    result: unknown;
  };
}

const CONFIRM_REGEX = /^(?:yes|confirm|y|approve)(?:\s+(CNF-[A-Z0-9]+))?$/i;
const CANCEL_REGEX = /^(?:no|cancel|abort|stop)(?:\s+(CNF-[A-Z0-9]+))?$/i;

export async function processPantryAssistantMessage(params: {
  channel: ConfirmationChannel;
  actor: OperationActor;
  text: string;
  aiAdapter?: AiModelAdapter;
}): Promise<ProcessAssistantMessageResult> {
  const cleanText = params.text.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (!cleanText) {
    return {
      reply: 'Please send a pantry question or command (e.g. "Which products are running low?").',
      executions: [],
    };
  }
  if (cleanText.length > 2000) {
    throw new AppError(400, 'Message is too long (max 2,000 characters).', 'VALIDATION_ERROR');
  }

  const confirmMatch = cleanText.match(CONFIRM_REGEX);
  if (confirmMatch) {
    const explicitToken = confirmMatch[1]?.toUpperCase();
    const pending = explicitToken
      ? await consumePendingConfirmation(explicitToken, params.channel, params.actor.actorId)
      : await (async () => {
          const latest = await getLatestPendingConfirmation(params.channel, params.actor.actorId);
          if (!latest) return null;
          return consumePendingConfirmation(latest.token, params.channel, params.actor.actorId);
        })();

    if (!pending) {
      return {
        reply: 'There is no active pending action to confirm. Send a request first.',
        executions: [],
      };
    }

    const executed = await executeConfirmedAction(pending, params.actor);
    return {
      reply: executed.message,
      executions: [],
      confirmedAction: {
        actionType: executed.actionType,
        result: executed.result,
      },
    };
  }

  const cancelMatch = cleanText.match(CANCEL_REGEX);
  if (cancelMatch) {
    const explicitToken = cancelMatch[1]?.toUpperCase();
    const latest = explicitToken
      ? { token: explicitToken }
      : await getLatestPendingConfirmation(params.channel, params.actor.actorId);

    if (
      latest &&
      (await cancelPendingConfirmation(latest.token, params.channel, params.actor.actorId))
    ) {
      await recordAuditLog({
        actorType: params.actor.actorType,
        actorId: params.actor.actorId,
        action: 'confirmation.cancelled',
        targetType: 'pending_confirmation',
        targetId: latest.token,
        status: 'success',
        ipAddress: params.actor.ipAddress,
      });
      return {
        reply: 'Cancelled. No changes were made to PantryPulse.',
        executions: [],
      };
    }
    return {
      reply: 'There is no pending action to cancel.',
      executions: [],
    };
  }

  const adapter = params.aiAdapter ?? createGroqAiAdapter();
  const plan = await adapter.planTools({
    systemPrompt: SYSTEM_PROMPT,
    userMessage: cleanText,
  });

  if (plan.toolCalls.length === 0) {
    return {
      reply:
        plan.text?.trim() ||
        'I can help check your pantry, spending, receipts, or prepare utilization/refill updates. What would you like to check?',
      provider: plan.provider,
      model: plan.model,
      executions: [],
    };
  }

  const boundedCalls = plan.toolCalls.slice(0, 5);
  const executions: AssistantToolExecution[] = [];
  for (const call of boundedCalls) {
    const exec = await runPredefinedTool(call, {
      channel: params.channel,
      actor: params.actor,
    });
    executions.push(exec);
  }

  const pendingExec = executions.find((e) => e.status === 'confirmation_required');
  if (pendingExec && pendingExec.result && typeof pendingExec.result === 'object') {
    const r = pendingExec.result as {
      confirmation_token: string;
      summary: string;
      expires_at: string;
    };
    const reply = `Please confirm this PantryPulse update:\n\n${r.summary}\n\nReply "YES" (or "CONFIRM ${r.confirmation_token}") within 5 minutes to execute, or reply "CANCEL" to abort.`;
    return {
      reply,
      provider: plan.provider,
      model: plan.model,
      executions,
      pendingConfirmation: {
        token: r.confirmation_token,
        summary: r.summary,
        expiresAt: r.expires_at,
      },
    };
  }

  if (executions.every((e) => e.status === 'rejected')) {
    return {
      reply: formatFallbackReply(executions),
      provider: plan.provider,
      model: plan.model,
      executions,
    };
  }

  let reply: string;
  try {
    reply = await adapter.summarizeResults({
      systemPrompt: SYSTEM_PROMPT,
      userMessage: cleanText,
      toolResults: executions,
    });
  } catch {
    reply = formatFallbackReply(executions);
  }

  return {
    reply,
    provider: plan.provider,
    model: plan.model,
    executions,
  };
}
