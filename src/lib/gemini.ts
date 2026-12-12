import type {
  AiUtilizationAction,
  PantryUtilizationItem,
  RefillReceiptInput,
  StoreSavingsRow,
  UnifiedProduct,
} from '../types/db';
import { todayIsoDate } from './format';

const GEMINI_API_URL = '/api/gemini';

export interface GeminiCallResult {
  ok: boolean;
  text: string;
  model?: string;
  isBillingError?: boolean;
  error?: string;
}

export async function callGeminiEdgeFunction(params: {
  prompt: string;
  model?: string;
  systemInstruction?: string;
  mode?: 'raw' | 'chat' | 'parse_receipt' | 'update_utilization' | 'optimize_trip';
}): Promise<GeminiCallResult> {
  try {
    const res = await fetch(GEMINI_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: params.prompt,
        model: params.model || 'gemini-2.5-flash',
        ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const rawErr = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
      const isBilling =
        rawErr.includes('402') ||
        rawErr.includes('RESOURCE_EXHAUSTED') ||
        rawErr.includes('prepayment credits') ||
        rawErr.includes('quota');
      return {
        ok: false,
        text: '',
        isBillingError: isBilling,
        error: isBilling
          ? 'Gemini API credits depleted (402 RESOURCE_EXHAUSTED). Top up AI Studio billing or use Smart Local Fallback below.'
          : rawErr,
      };
    }

    return {
      ok: true,
      text: data.text ?? '',
      model: data.model,
    };
  } catch (err) {
    return {
      ok: false,
      text: '',
      error: err instanceof Error ? err.message : 'Network error reaching /api/gemini',
    };
  }
}

export function extractJsonFromText<T>(text: string): T | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
  } catch {
    return null;
  }
}

/**
 * Deterministic local NLP parser for progressive utilization & refill commands
 * so natural-language updates work immediately even when Gemini quota is offline.
 */
export function localParseUtilizationCommand(
  input: string,
  products: UnifiedProduct[],
  pantryItems: PantryUtilizationItem[]
): { summary: string; actions: AiUtilizationAction[] } {
  const clauses = input
    .split(/(?:,|;|\band\b|\bthen\b|\n)+/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const actions: AiUtilizationAction[] = [];

  for (const clause of clauses) {
    const low = clause.toLowerCase();

    let actionType: 'set_utilization' | 'refill' = 'set_utilization';
    let targetPct = 80;

    if (/\b(refill|bought|restock|restocked|purchased|replenish|got)\b/.test(low)) {
      actionType = 'refill';
      targetPct = 0;
    } else if (/\b(finish|finished|empty|out of|ran out|no more|depleted|over|zero|0% left)\b/.test(low)) {
      targetPct = 100;
    } else if (/\b(almost out|almost empty|running low|nearly gone|low on)\b/.test(low)) {
      targetPct = 85;
    } else if (/\b(half|50%|halfway)\b/.test(low)) {
      targetPct = 50;
    } else if (/\b(quarter|25%|started)\b/.test(low)) {
      targetPct = 25;
    } else if (/\b(full|100% left|plenty)\b/.test(low)) {
      targetPct = 0;
    } else {
      const pctMatch = low.match(/(\d{1,3})\s*%/);
      if (pctMatch) {
        const val = Math.min(100, Math.max(0, Number(pctMatch[1])));
        targetPct = /\bleft|remaining\b/.test(low) ? 100 - val : val;
      }
    }

    const qtyMatch = low.match(/\b(\d+(?:\.\d+)?)\s*(?:kg|l|litres?|packs?|pcs?|units?|loaves?|bottles?)?\b/);
    const qty = qtyMatch && Number(qtyMatch[1]) < 20 ? Number(qtyMatch[1]) : undefined;

    // Strip stop words and find best product match
    const cleaned = low
      .replace(
        /\b(we|i|just|have|has|had|the|my|our|some|of|a|an|is|are|was|were|finished|finish|empty|out|ran|almost|nearly|gone|low|on|running|half|used|left|remaining|refill|refilled|bought|restock|restocked|got|add|to|list|for|now|today|please|\d+%?)\b/g,
        ' '
      )
      .replace(/[^a-z0-9 ]/g, ' ')
      .trim();

    const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 3);
    if (tokens.length === 0) continue;

    // Score active pantry items first, then full catalog
    const scorePool = [
      ...pantryItems.map((p) => ({
        uid: p.unified_product_id,
        name: p.unified_product_name,
        boost: 2,
        count: p.purchase_count,
      })),
      ...products.map((p) => ({
        uid: p.unified_product_id,
        name: p.unified_product_name,
        boost: 1,
        count: p.purchase_count,
      })),
    ];

    let best: { uid: string; name: string; score: number } | null = null;
    for (const cand of scorePool) {
      const nameLow = cand.name.toLowerCase();
      let matched = 0;
      for (const tok of tokens) {
        if (nameLow.includes(tok)) matched += 1;
      }
      if (matched === 0) continue;
      const score = matched * 100 * cand.boost + Math.min(50, cand.count);
      if (!best || score > best.score) {
        best = { uid: cand.uid, name: cand.name, score };
      }
    }

    if (best) {
      actions.push({
        type: actionType,
        unified_product_id: best.uid,
        product_name: best.name,
        utilization_pct: targetPct,
        qty,
      });
    }
  }

  return {
    summary:
      actions.length > 0
        ? `Matched ${actions.length} pantry update${actions.length === 1 ? '' : 's'} using local NLP parser.`
        : 'Could not match any known products. Mention item names like "Ambewela milk", "bread", "onions", or "sugar".',
    actions,
  };
}

export function buildGroundedContext(
  pantry: PantryUtilizationItem[],
  storeSavings: StoreSavingsRow[]
): string {
  const dueNow = pantry
    .filter((i) => i.effective_status === 'BUY_NOW')
    .slice(0, 25)
    .map((i) => ({
      id: i.unified_product_id,
      name: i.unified_product_name,
      dept: i.department,
      used_pct: i.effective_utilization_pct,
      qty: i.recommended_qty,
      price_lkr: i.latest_unit_price,
      store: i.latest_purchase_store,
      cycle_days: i.cycle_days,
    }));

  const runningLow = pantry
    .filter((i) => i.effective_status === 'BUY_SOON')
    .slice(0, 15)
    .map((i) => ({
      id: i.unified_product_id,
      name: i.unified_product_name,
      used_pct: i.effective_utilization_pct,
      days_left: i.days_remaining,
      price_lkr: i.latest_unit_price,
      store: i.latest_purchase_store,
    }));

  const stocked = pantry
    .filter((i) => i.effective_status === 'STOCKED')
    .slice(0, 20)
    .map((i) => ({
      id: i.unified_product_id,
      name: i.unified_product_name,
      used_pct: i.effective_utilization_pct,
      days_left: i.days_remaining,
    }));

  return JSON.stringify({
    today: todayIsoDate(),
    currency: 'LKR',
    due_now: dueNow,
    running_low: runningLow,
    stocked,
    store_savings: storeSavings,
  });
}

export function buildReceiptParsePrompt(
  rawReceiptText: string,
  topProducts: UnifiedProduct[]
): { systemInstruction: string; prompt: string } {
  const catalogSample = topProducts.slice(0, 100).map((p) => ({
    id: p.unified_product_id,
    name: p.unified_product_name,
    dept: p.department,
    uom: p.unit_of_measure || 'Unit',
  }));

  return {
    systemInstruction:
      'You are a precise Sri Lankan supermarket receipt parser (Keells Super / Glomark). Return ONLY valid JSON (no markdown commentary) matching the requested schema.',
    prompt: `Parse this receipt and match each item to the closest catalog id (or null if new).

CATALOG_SAMPLE:
${JSON.stringify(catalogSample)}

RAW_RECEIPT:
${rawReceiptText}

RETURN STRICT JSON ONLY:
{
  "receipt_id": "string",
  "transaction_date": "${todayIsoDate()}",
  "transaction_time": "18:00:00",
  "store_brand": "Keells Super",
  "outlet_location": "Keells - Kandy 2",
  "payment_method": "Credit Card",
  "lines": [
    {
      "unified_product_id": "UNI-0001",
      "product_name": "Ambewela Fresh Milk 1L",
      "department": "Dairy & Eggs",
      "unit_of_measure": "Unit",
      "qty": 2,
      "unit_price_lkr": 580,
      "discount_amount_lkr": 0
    }
  ]
}`,
  };
}

export type ParsedReceiptPayload = Partial<RefillReceiptInput>;
