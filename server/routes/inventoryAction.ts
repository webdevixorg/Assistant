import { Router, type Request, type Response } from 'express';
import Groq from 'groq-sdk';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { handleLogRefill } from '../neonHandlers.ts';

type SqlClient = NeonQueryFunction<false, false>;
type ChatCompletionTool = Groq.Chat.Completions.ChatCompletionTool;

interface CatalogMatch {
  unified_product_id: string;
  unified_product_name: string;
  department: string;
  unit_of_measure: string | null;
  latest_unit_price: number;
  latest_purchase_store: string;
  purchase_count: number;
}

export interface ExecutedInventoryAction {
  functionName: string;
  args: Record<string, unknown>;
  executed: boolean;
  result: unknown;
}

const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

const SYSTEM_INSTRUCTION = `You are an inventory action parser for a household pantry and supermarket tracking system backed by Neon PostgreSQL.
Translate the user's natural-language message into one or more tool calls using the declared inventory functions.

Guidelines:
- Consumption updates ("ran out of milk", "halfway through eggs", "coffee is almost empty", "milk is 80% used") -> call update_item_utilization:
  - finished / empty / out of / ran out -> 100
  - almost out / running low / nearly gone -> 85
  - half / halfway -> 50
  - quarter / just opened -> 25
  - full / plenty -> 0
- Resetting a manual override ("reset milk status", "clear eggs override") -> call clear_item_utilization.
- Purchases / restocks ("bought 2 packs of butter at Keells", "refilled 1kg chicken for 1850") -> call log_inventory_refill.
- Status / stock lookups ("do we have eggs?", "check dairy items", "price of olive oil") -> call search_inventory.
- Shopping list requests ("what do I need to buy?", "show buy now items") -> call get_shopping_list.
- If the user mentions multiple items or actions in one sentence, emit multiple tool calls in a single response.
- Only reply with plain text without tool calls if the message is unrelated to inventory or too ambiguous to map to any tool.`;

export const inventoryTools: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'update_item_utilization',
      description:
        'Set the manual consumption/utilization percentage (0-100) for a pantry item in Neon PostgreSQL.',
      parameters: {
        type: 'object',
        properties: {
          product_name: {
            type: 'string',
            description: 'Name or keyword of the product mentioned by the user (e.g. "Fresh Milk", "Eggs").',
          },
          unified_product_id: {
            type: 'string',
            description: 'Optional exact unified product ID (e.g. "UNI-0005") if known.',
          },
          utilization_pct: {
            type: 'integer',
            description: 'Percentage consumed from 0 (full/fresh) to 100 (empty/finished).',
          },
          note: {
            type: 'string',
            description: 'Optional short note capturing context from the user input.',
          },
        },
        required: ['product_name', 'utilization_pct'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clear_item_utilization',
      description:
        'Remove a manual utilization override for an item so it falls back to automatic purchase-cycle forecasting.',
      parameters: {
        type: 'object',
        properties: {
          product_name: {
            type: 'string',
            description: 'Name or keyword of the product to reset.',
          },
          unified_product_id: {
            type: 'string',
            description: 'Optional exact unified product ID (e.g. "UNI-0005") if known.',
          },
        },
        required: ['product_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'log_inventory_refill',
      description:
        'Log a purchase or restock for an inventory item, inserting a receipt and line item, resetting utilization, and refreshing rollups.',
      parameters: {
        type: 'object',
        properties: {
          product_name: {
            type: 'string',
            description: 'Name of the product purchased or restocked.',
          },
          unified_product_id: {
            type: 'string',
            description: 'Optional exact unified product ID if known.',
          },
          qty: {
            type: 'number',
            description: 'Quantity purchased (must be > 0; defaults to 1).',
          },
          unit_price_lkr: {
            type: 'number',
            description: 'Optional unit price in LKR; falls back to catalog latest_unit_price if omitted.',
          },
          store_brand: {
            type: 'string',
            description: 'Store brand where the item was bought.',
            enum: ['Keells Super', 'Glomark'],
          },
          outlet_location: {
            type: 'string',
            description: 'Optional store outlet/branch name.',
          },
          discount_amount_lkr: {
            type: 'number',
            description: 'Optional discount amount in LKR.',
          },
        },
        required: ['product_name', 'qty'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_inventory',
      description:
        'Query inventory items, replenishment status, latest price, and manual utilization overrides from Neon PostgreSQL.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Product name or search keyword.',
          },
          department: {
            type: 'string',
            description: 'Optional department filter (e.g. "Dairy", "Produce", "Beverages").',
          },
          status: {
            type: 'string',
            description: 'Optional replenishment status filter.',
            enum: ['BUY_NOW', 'BUY_SOON', 'STOCKED'],
          },
          limit: {
            type: 'integer',
            description: 'Maximum rows to return (1-50, default 10).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_shopping_list',
      description:
        'Retrieve items currently due for replenishment from the smart shopping list view and high-utilization overrides.',
      parameters: {
        type: 'object',
        properties: {
          department: {
            type: 'string',
            description: 'Optional department filter.',
          },
          status: {
            type: 'string',
            description: 'Filter by urgency tier.',
            enum: ['BUY_NOW', 'BUY_SOON'],
          },
          limit: {
            type: 'integer',
            description: 'Maximum rows to return (1-50, default 20).',
          },
        },
      },
    },
  },
];

function getSql(): SqlClient {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('Missing DATABASE_URL environment variable');
  }
  return neon(url);
}

function getGroq(): Groq {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('Missing GROQ_API_KEY environment variable. Add your Groq API key to .env.local.');
  }
  return new Groq({ apiKey });
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function positiveNum(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseToolArgs(rawArgs: string | undefined): Record<string, unknown> {
  if (!rawArgs || !rawArgs.trim()) return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function resolveProduct(
  sql: SqlClient,
  productId?: string,
  productName?: string
): Promise<CatalogMatch | null> {
  if (productId) {
    const byId = (await sql`
      SELECT
        unified_product_id,
        unified_product_name,
        department,
        unit_of_measure,
        latest_unit_price::FLOAT8 AS latest_unit_price,
        latest_purchase_store,
        purchase_count::INT AS purchase_count
      FROM public.unified_product_catalog
      WHERE unified_product_id = ${productId}
      LIMIT 1
    `) as CatalogMatch[];
    if (byId.length > 0) return byId[0];
  }

  if (!productName) return null;

  const pattern = `%${productName}%`;
  const exactOrPhrase = (await sql`
    SELECT
      unified_product_id,
      unified_product_name,
      department,
      unit_of_measure,
      latest_unit_price::FLOAT8 AS latest_unit_price,
      latest_purchase_store,
      purchase_count::INT AS purchase_count
    FROM public.unified_product_catalog
    WHERE unified_product_name ILIKE ${pattern}
       OR COALESCE(raw_descriptions, '') ILIKE ${pattern}
    ORDER BY
      CASE
        WHEN LOWER(unified_product_name) = LOWER(${productName}) THEN 0
        WHEN unified_product_name ILIKE ${`${productName}%`} THEN 1
        WHEN unified_product_name ILIKE ${pattern} THEN 2
        ELSE 3
      END,
      purchase_count DESC
    LIMIT 1
  `) as CatalogMatch[];

  if (exactOrPhrase.length > 0) return exactOrPhrase[0];

  const tokens = productName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  if (tokens.length === 0) return null;

  const tokenPatterns = tokens.map((t) => `%${t}%`);
  const tokenMatches = (await sql`
    SELECT
      unified_product_id,
      unified_product_name,
      department,
      unit_of_measure,
      latest_unit_price::FLOAT8 AS latest_unit_price,
      latest_purchase_store,
      purchase_count::INT AS purchase_count
    FROM public.unified_product_catalog
    WHERE unified_product_name ILIKE ANY(${tokenPatterns})
       OR COALESCE(raw_descriptions, '') ILIKE ANY(${tokenPatterns})
    ORDER BY purchase_count DESC
    LIMIT 10
  `) as CatalogMatch[];

  if (tokenMatches.length === 0) return null;

  let best = tokenMatches[0];
  let bestScore = -1;
  for (const row of tokenMatches) {
    const hay = row.unified_product_name.toLowerCase();
    const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }
  return best;
}

async function executeInventoryTool(
  sql: SqlClient,
  functionName: string,
  args: Record<string, unknown>,
  dryRun: boolean
): Promise<ExecutedInventoryAction> {
  switch (functionName) {
    case 'update_item_utilization': {
      const productName = asOptionalString(args.product_name);
      const productId = asOptionalString(args.unified_product_id);
      const pct = clampInt(args.utilization_pct, 0, 100, 80);
      const note = asOptionalString(args.note) ?? null;

      const match = await resolveProduct(sql, productId, productName);
      if (!match) {
        return {
          functionName,
          args,
          executed: false,
          result: {
            matched: false,
            error: `No catalog item matched "${productName ?? productId ?? ''}"`,
          },
        };
      }

      if (dryRun) {
        return {
          functionName,
          args,
          executed: false,
          result: {
            dryRun: true,
            matched: true,
            unified_product_id: match.unified_product_id,
            unified_product_name: match.unified_product_name,
            manual_utilization_pct: pct,
            note,
          },
        };
      }

      const [updated] = await sql`
        INSERT INTO public.pantry_utilization_overrides (
          unified_product_id,
          manual_utilization_pct,
          note,
          updated_at
        )
        VALUES (${match.unified_product_id}, ${pct}, ${note}, NOW())
        ON CONFLICT (unified_product_id)
        DO UPDATE SET
          manual_utilization_pct = EXCLUDED.manual_utilization_pct,
          note = EXCLUDED.note,
          updated_at = NOW()
        RETURNING
          unified_product_id,
          manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
          note,
          updated_at
      `;

      return {
        functionName,
        args,
        executed: true,
        result: {
          matched: true,
          unified_product_name: match.unified_product_name,
          department: match.department,
          override: updated,
        },
      };
    }

    case 'clear_item_utilization': {
      const productName = asOptionalString(args.product_name);
      const productId = asOptionalString(args.unified_product_id);
      const match = await resolveProduct(sql, productId, productName);

      if (!match) {
        return {
          functionName,
          args,
          executed: false,
          result: {
            matched: false,
            error: `No catalog item matched "${productName ?? productId ?? ''}"`,
          },
        };
      }

      if (dryRun) {
        return {
          functionName,
          args,
          executed: false,
          result: {
            dryRun: true,
            matched: true,
            unified_product_id: match.unified_product_id,
            unified_product_name: match.unified_product_name,
          },
        };
      }

      const deleted = await sql`
        DELETE FROM public.pantry_utilization_overrides
        WHERE unified_product_id = ${match.unified_product_id}
        RETURNING unified_product_id
      `;

      return {
        functionName,
        args,
        executed: true,
        result: {
          matched: true,
          unified_product_id: match.unified_product_id,
          unified_product_name: match.unified_product_name,
          cleared: deleted.length > 0,
        },
      };
    }

    case 'log_inventory_refill': {
      const productName = asOptionalString(args.product_name);
      const productId = asOptionalString(args.unified_product_id);
      const qty = positiveNum(args.qty, 1);
      const discount = nonNegativeNum(args.discount_amount_lkr, 0);

      const match = await resolveProduct(sql, productId, productName);
      const resolvedName = match?.unified_product_name ?? productName ?? 'Unnamed Item';
      const storeBrand: 'Keells Super' | 'Glomark' =
        args.store_brand === 'Glomark' ||
        (!args.store_brand && match?.latest_purchase_store === 'Glomark')
          ? 'Glomark'
          : 'Keells Super';
      const outletLocation =
        asOptionalString(args.outlet_location) ??
        (storeBrand === 'Glomark' ? 'Glomark Kandy' : 'Keells Super Kandy');
      const unitPrice = positiveNum(args.unit_price_lkr, match?.latest_unit_price ?? 0);
      const now = new Date();
      const transactionDate = now.toISOString().slice(0, 10);
      const transactionTime = now.toTimeString().slice(0, 8);
      const receiptId = `AI-REFILL-${Date.now().toString(36).toUpperCase()}`;

      const payload = {
        receipt_id: receiptId,
        transaction_date: transactionDate,
        transaction_time: transactionTime,
        store_brand: storeBrand,
        outlet_location: outletLocation,
        payment_method: 'AI Action',
        lines: [
          {
            unified_product_id: match?.unified_product_id,
            product_name: resolvedName,
            department: match?.department ?? 'General Groceries',
            unit_of_measure: match?.unit_of_measure ?? 'Unit',
            qty,
            unit_price_lkr: unitPrice,
            discount_amount_lkr: discount,
          },
        ],
      };

      if (dryRun) {
        return {
          functionName,
          args,
          executed: false,
          result: {
            dryRun: true,
            matched: Boolean(match),
            plannedRefill: payload,
          },
        };
      }

      const refillResult = await handleLogRefill(payload);
      return {
        functionName,
        args,
        executed: true,
        result: {
          ...refillResult,
          matched_product: match
            ? {
                unified_product_id: match.unified_product_id,
                unified_product_name: match.unified_product_name,
              }
            : null,
          qty,
          unit_price_lkr: unitPrice,
          store_brand: storeBrand,
        },
      };
    }

    case 'search_inventory': {
      const query = asOptionalString(args.query) ?? null;
      const department = asOptionalString(args.department) ?? null;
      const status = asOptionalString(args.status) ?? null;
      const limit = clampInt(args.limit, 1, 50, 10);
      const queryPattern = query ? `%${query}%` : null;
      const deptPattern = department ? `%${department}%` : null;

      const rows = await sql`
        SELECT
          u.unified_product_id,
          u.unified_product_name,
          u.department,
          u.unit_of_measure,
          u.purchase_count::INT AS purchase_count,
          u.latest_unit_price::FLOAT8 AS latest_unit_price,
          u.latest_purchase_store,
          r.last_purchased,
          r.days_since_last,
          r.cycle_days::FLOAT8 AS cycle_days,
          r.due_ratio::FLOAT8 AS due_ratio,
          r.list_status,
          r.recommended_qty::FLOAT8 AS recommended_qty,
          o.manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
          o.note AS override_note
        FROM public.unified_product_catalog u
        LEFT JOIN public.vw_product_replenishment_status r
          ON u.unified_product_id = r.unified_product_id
        LEFT JOIN public.pantry_utilization_overrides o
          ON u.unified_product_id = o.unified_product_id
        WHERE (${queryPattern}::TEXT IS NULL OR u.unified_product_name ILIKE ${queryPattern} OR COALESCE(u.raw_descriptions, '') ILIKE ${queryPattern})
          AND (${deptPattern}::TEXT IS NULL OR u.department ILIKE ${deptPattern})
          AND (${status}::TEXT IS NULL OR r.list_status = ${status})
        ORDER BY u.purchase_count DESC, r.due_ratio DESC NULLS LAST
        LIMIT ${limit}
      `;

      return {
        functionName,
        args,
        executed: true,
        result: {
          count: rows.length,
          items: rows,
        },
      };
    }

    case 'get_shopping_list': {
      const department = asOptionalString(args.department) ?? null;
      const status = asOptionalString(args.status) ?? null;
      const limit = clampInt(args.limit, 1, 50, 20);
      const deptPattern = department ? `%${department}%` : null;

      const rows = await sql`
        SELECT
          s.list_status,
          s.unified_product_id,
          s.unified_product_name,
          s.department,
          s.unit_of_measure,
          s.purchase_count::INT AS purchase_count,
          s.cycle_days::FLOAT8 AS cycle_days,
          s.last_purchased,
          s.days_since_last,
          s.due_ratio::FLOAT8 AS due_ratio,
          s.recommended_qty::FLOAT8 AS recommended_qty,
          s.latest_unit_price::FLOAT8 AS latest_unit_price,
          s.latest_purchase_store,
          o.manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
          o.note AS override_note
        FROM public.vw_smart_shopping_list s
        LEFT JOIN public.pantry_utilization_overrides o
          ON s.unified_product_id = o.unified_product_id
        WHERE (${deptPattern}::TEXT IS NULL OR s.department ILIKE ${deptPattern})
          AND (${status}::TEXT IS NULL OR s.list_status = ${status})
        ORDER BY
          CASE s.list_status WHEN 'BUY_NOW' THEN 1 ELSE 2 END,
          s.purchase_count DESC,
          s.due_ratio DESC NULLS LAST
        LIMIT ${limit}
      `;

      return {
        functionName,
        args,
        executed: true,
        result: {
          count: rows.length,
          items: rows,
        },
      };
    }

    default:
      return {
        functionName,
        args,
        executed: false,
        result: { error: `Unsupported tool function: ${functionName}` },
      };
  }
}

function classifyErrorStatus(err: unknown): number {
  if (err && typeof err === 'object' && 'status' in err) {
    const status = Number((err as { status?: unknown }).status);
    if (status >= 400 && status < 600) return status;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/401|invalid_api_key|unauthorized/i.test(msg)) return 401;
  if (/429|rate_limit|rate limit|quota/i.test(msg)) return 429;
  if (/Missing (DATABASE_URL|GROQ_API_KEY)/i.test(msg)) return 500;
  return 500;
}

export interface InventoryRouterDeps {
  getSql?: () => SqlClient;
  getGroq?: () => Groq;
}

/**
 * Express router exposing natural-language inventory parsing & execution via Groq + Neon PostgreSQL:
 *   POST /action  (mounted at /api/inventory -> POST /api/inventory/action)
 */
export function createInventoryActionRouter(deps: InventoryRouterDeps = {}): Router {
  const router = Router();
  const resolveSql = deps.getSql ?? getSql;
  const resolveGroq = deps.getGroq ?? getGroq;

  router.post('/action', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      input?: unknown;
      prompt?: unknown;
      message?: unknown;
      model?: unknown;
      dryRun?: unknown;
    };

    const rawInput = body.input ?? body.prompt ?? body.message;
    if (typeof rawInput !== 'string' || rawInput.trim().length === 0) {
      res.status(400).json({
        ok: false,
        error: 'Request body must include a non-empty string `input` field.',
      });
      return;
    }

    const input = rawInput.trim();
    const model =
      typeof body.model === 'string' && body.model.trim().length > 0
        ? body.model.trim()
        : process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
    const dryRun = body.dryRun === true;

    try {
      const groq = resolveGroq();
      const sql = resolveSql();

      const completion = await groq.chat.completions.create({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_INSTRUCTION },
          { role: 'user', content: input },
        ],
        tools: inventoryTools,
        tool_choice: 'auto',
      });

      const message = completion.choices[0]?.message;
      const toolCalls = message?.tool_calls ?? [];

      if (toolCalls.length === 0) {
        res.status(200).json({
          ok: true,
          provider: 'groq',
          model,
          input,
          dryRun,
          actions: [],
          reply: message?.content ?? 'No inventory action was detected in your input.',
          usage: completion.usage ?? null,
        });
        return;
      }

      const executedActions: ExecutedInventoryAction[] = [];
      for (const call of toolCalls) {
        if (call.type !== 'function') continue;
        const fnName = call.function.name;
        const fnArgs = parseToolArgs(call.function.arguments);
        const outcome = await executeInventoryTool(sql, fnName, fnArgs, dryRun);
        executedActions.push(outcome);
      }

      res.status(200).json({
        ok: true,
        provider: 'groq',
        model,
        input,
        dryRun,
        actions: executedActions,
        reply: message?.content ?? null,
        usage: completion.usage ?? null,
      });
    } catch (err) {
      const status = classifyErrorStatus(err);
      res.status(status).json({
        ok: false,
        provider: 'groq',
        error: err instanceof Error ? err.message : 'Failed to process inventory action',
      });
    }
  });

  return router;
}

export const inventoryActionRouter = createInventoryActionRouter();
