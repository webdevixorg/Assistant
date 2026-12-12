import { neon } from '@neondatabase/serverless';
import { GoogleGenAI } from '@google/genai';

function getSql() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('Missing DATABASE_URL environment variable');
  }
  return neon(url);
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function nullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isoDateStr(v: unknown): string {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

export async function handleGetDashboard() {
  const sql = getSql();

  const [products, skus, receipts, transactions, storeSavings, departmentForecast, overrides] =
    await Promise.all([
      sql`SELECT * FROM public.unified_product_catalog ORDER BY purchase_count DESC`,
      sql`SELECT * FROM public.product_catalog ORDER BY item_code`,
      sql`SELECT * FROM public.receipt_log ORDER BY transaction_date DESC, receipt_id DESC`,
      sql`SELECT * FROM public.itemized_transactions ORDER BY line_id ASC`,
      sql`SELECT * FROM public.vw_store_savings_analysis ORDER BY store_brand`,
      sql`SELECT * FROM public.vw_department_monthly_forecast ORDER BY total_forecast_lkr DESC`,
      sql`SELECT * FROM public.pantry_utilization_overrides`,
    ]);

  const remoteOverrides: Record<
    string,
    { manual_utilization_pct: number; note?: string; updated_at: string }
  > = {};
  for (const row of overrides) {
    remoteOverrides[String(row.unified_product_id)] = {
      manual_utilization_pct: num(row.manual_utilization_pct),
      note: row.note ? String(row.note) : undefined,
      updated_at: row.updated_at ? String(row.updated_at) : new Date().toISOString(),
    };
  }

  return {
    provider: 'neon' as const,
    products: products.map((p) => ({
      ...p,
      sku_count: num(p.sku_count),
      purchase_count: num(p.purchase_count),
      total_qty_purchased: num(p.total_qty_purchased),
      total_gross_spend_lkr: num(p.total_gross_spend_lkr),
      total_discount_lkr: num(p.total_discount_lkr),
      total_net_spend_lkr: num(p.total_net_spend_lkr),
      min_unit_price: num(p.min_unit_price),
      max_unit_price: num(p.max_unit_price),
      latest_unit_price: num(p.latest_unit_price),
      avg_interval_days: nullableNum(p.avg_interval_days),
      monthly_run_rate: num(p.monthly_run_rate),
      forecast_30d_qty: num(p.forecast_30d_qty),
      forecast_30d_spend: num(p.forecast_30d_spend),
    })),
    skus,
    receipts: receipts.map((r) => ({
      ...r,
      gross_amount: num(r.gross_amount),
      discount_amount: num(r.discount_amount),
      net_paid: num(r.net_paid),
      loyalty_points_earned: nullableNum(r.loyalty_points_earned),
      loyalty_balance: nullableNum(r.loyalty_balance),
    })),
    transactions: transactions.map((t) => ({
      ...t,
      line_id: num(t.line_id),
      transaction_date: isoDateStr(t.transaction_date),
      qty: num(t.qty),
      unit_price_lkr: num(t.unit_price_lkr),
      gross_amount_lkr: num(t.gross_amount_lkr),
      discount_amount_lkr: num(t.discount_amount_lkr),
      net_amount_lkr: num(t.net_amount_lkr),
    })),
    storeSavings: storeSavings.map((s) => ({
      ...s,
      total_visits: num(s.total_visits),
      total_gross: num(s.total_gross),
      total_savings: num(s.total_savings),
      total_net_paid: num(s.total_net_paid),
      effective_discount_pct: num(s.effective_discount_pct),
    })),
    departmentForecast: departmentForecast.map((d) => ({
      ...d,
      combined_products_tracked: num(d.combined_products_tracked),
      total_store_skus: num(d.total_store_skus),
      total_line_item_purchases: num(d.total_line_item_purchases),
      historical_net_spend_lkr: num(d.historical_net_spend_lkr),
      total_forecast_units: num(d.total_forecast_units),
      total_forecast_lkr: num(d.total_forecast_lkr),
    })),
    remoteOverrides,
  };
}

export async function handleSetUtilization(body: {
  unified_product_id?: string;
  manual_utilization_pct?: number | null;
  note?: string;
}) {
  const sql = getSql();
  const uid = body.unified_product_id?.trim();
  if (!uid) throw new Error('Missing unified_product_id');

  if (body.manual_utilization_pct === null || body.manual_utilization_pct === undefined) {
    await sql`DELETE FROM public.pantry_utilization_overrides WHERE unified_product_id = ${uid}`;
    return { ok: true, cleared: uid };
  }

  const pct = Math.min(100, Math.max(0, Math.round(Number(body.manual_utilization_pct))));
  await sql`
    INSERT INTO public.pantry_utilization_overrides (unified_product_id, manual_utilization_pct, note, updated_at)
    VALUES (${uid}, ${pct}, ${body.note ?? null}, NOW())
    ON CONFLICT (unified_product_id)
    DO UPDATE SET manual_utilization_pct = EXCLUDED.manual_utilization_pct,
                  note = EXCLUDED.note,
                  updated_at = NOW()
  `;
  return { ok: true, unified_product_id: uid, manual_utilization_pct: pct };
}

interface RefillLinePayload {
  unified_product_id?: string;
  product_name: string;
  department: string;
  unit_of_measure: string;
  qty: number;
  unit_price_lkr: number;
  discount_amount_lkr: number;
}

interface RefillBody {
  receipt_id: string;
  transaction_date: string;
  transaction_time?: string;
  store_brand: 'Keells Super' | 'Glomark';
  outlet_location: string;
  payment_method: string;
  lines: RefillLinePayload[];
}

export async function handleLogRefill(input: RefillBody) {
  const sql = getSql();
  if (!input.lines || input.lines.length === 0) {
    throw new Error('At least one refill line item is required');
  }

  const gross = Math.round(
    input.lines.reduce((s, l) => s + Number(l.qty) * Number(l.unit_price_lkr), 0) * 100
  ) / 100;
  const disc = Math.round(
    input.lines.reduce((s, l) => s + Number(l.discount_amount_lkr || 0), 0) * 100
  ) / 100;
  const net = Math.round(Math.max(0, gross - disc) * 100) / 100;

  const dateTimeStr = input.transaction_time
    ? `${input.transaction_date} ${input.transaction_time}`
    : input.transaction_date;
  const sourceFilename = `PantryPulse_Neon_${input.transaction_date}_${input.receipt_id}`;

  await sql`
    INSERT INTO public.receipt_log (
      receipt_id, transaction_date, store_brand, outlet_location,
      gross_amount, discount_amount, net_paid, payment_method,
      loyalty_points_earned, source_filename
    ) VALUES (
      ${input.receipt_id}, ${dateTimeStr}, ${input.store_brand}, ${input.outlet_location},
      ${gross}, ${disc}, ${net}, ${input.payment_method || 'Credit Card'},
      0.00, ${sourceFilename}
    )
  `;

  const [maxLineRow] = await sql`SELECT COALESCE(MAX(line_id), 0)::INT AS mx FROM public.itemized_transactions`;
  const [maxUniRow] = await sql`
    SELECT COALESCE(MAX(SUBSTRING(unified_product_id FROM 5)::INT), 622)::INT AS mx
    FROM public.unified_product_catalog
    WHERE unified_product_id ~ '^UNI-[0-9]+$'
  `;

  let nextLine = num(maxLineRow?.mx);
  let nextUni = num(maxUniRow?.mx);
  const prefix = input.store_brand === 'Glomark' ? 'GLM' : 'KLS';

  for (const line of input.lines) {
    let uid = line.unified_product_id?.trim() || '';
    let skuCode = '';

    if (!uid) {
      nextUni += 1;
      uid = `UNI-${String(nextUni).padStart(4, '0')}`;
      const rawCode = `M${nextUni}`;
      skuCode = `${prefix}-${rawCode}`;

      await sql`
        INSERT INTO public.unified_product_catalog (
          unified_product_id, unified_product_name, department, unit_of_measure,
          sku_count, linked_skus, stores_sold, raw_descriptions,
          purchase_count, total_qty_purchased, total_gross_spend_lkr, total_discount_lkr, total_net_spend_lkr,
          min_unit_price, max_unit_price, latest_unit_price, latest_purchase_store,
          avg_interval_days, monthly_run_rate, forecast_30d_qty, forecast_30d_spend, velocity_tier
        ) VALUES (
          ${uid}, ${line.product_name}, ${line.department || 'General Groceries'}, ${line.unit_of_measure || 'Unit'},
          1, ${skuCode}, ${input.store_brand}, ${line.product_name.toUpperCase()},
          0, 0, 0, 0, 0,
          ${line.unit_price_lkr}, ${line.unit_price_lkr}, ${line.unit_price_lkr}, ${input.store_brand},
          NULL, 0, 0, 0, 'Low'
        )
      `;

      await sql`
        INSERT INTO public.product_catalog (
          item_code, unified_product_id, raw_sku_code, store_brand, product_name, department, unit_of_measure,
          purchase_count, total_qty_purchased, total_net_spend_lkr, avg_interval_days,
          monthly_run_rate, forecast_30d_qty, latest_unit_price, forecast_30d_spend, velocity_tier
        ) VALUES (
          ${skuCode}, ${uid}, ${rawCode}, ${input.store_brand}, ${line.product_name.toUpperCase()},
          ${line.department || 'General Groceries'}, ${line.unit_of_measure || 'Unit'},
          0, 0, 0, NULL, 0, 0, ${line.unit_price_lkr}, 0, 'Low'
        )
      `;
    } else {
      const existingSku = await sql`
        SELECT item_code FROM public.product_catalog
        WHERE unified_product_id = ${uid} AND store_brand = ${input.store_brand}
        LIMIT 1
      `;
      if (existingSku.length > 0) {
        skuCode = String(existingSku[0].item_code);
      } else {
        const rawCode = `M${uid.replace('UNI-', '')}`;
        skuCode = `${prefix}-${rawCode}`;
        await sql`
          INSERT INTO public.product_catalog (
            item_code, unified_product_id, raw_sku_code, store_brand, product_name, department, unit_of_measure,
            purchase_count, total_qty_purchased, total_net_spend_lkr, avg_interval_days,
            monthly_run_rate, forecast_30d_qty, latest_unit_price, forecast_30d_spend, velocity_tier
          ) VALUES (
            ${skuCode}, ${uid}, ${rawCode}, ${input.store_brand}, ${line.product_name.toUpperCase()},
            ${line.department || 'General Groceries'}, ${line.unit_of_measure || 'Unit'},
            0, 0, 0, NULL, 0, 0, ${line.unit_price_lkr}, 0, 'Low'
          )
          ON CONFLICT (item_code) DO NOTHING
        `;
      }
    }

    nextLine += 1;
    const lineGross = Math.round(Number(line.qty) * Number(line.unit_price_lkr) * 100) / 100;
    const lineDisc = Math.round(Number(line.discount_amount_lkr || 0) * 100) / 100;
    const lineNet = Math.round(Math.max(0, lineGross - lineDisc) * 100) / 100;
    const rawItemCode = skuCode.replace(/^(GLM|KLS)-/, '');

    await sql`
      INSERT INTO public.itemized_transactions (
        line_id, transaction_date, transaction_time, receipt_id, store_brand, outlet_location,
        unified_product_id, catalog_item_code, raw_item_code, product_name, promotion_discount,
        qty, unit_price_lkr, gross_amount_lkr, discount_amount_lkr, net_amount_lkr,
        payment_method, source_filename
      ) VALUES (
        ${nextLine}, ${input.transaction_date}, ${input.transaction_time || null},
        ${input.receipt_id}, ${input.store_brand}, ${input.outlet_location},
        ${uid}, ${skuCode}, ${rawItemCode}, ${line.product_name.toUpperCase()},
        ${lineDisc > 0 ? 'Promo' : 'Standard'},
        ${line.qty}, ${line.unit_price_lkr}, ${lineGross}, ${lineDisc}, ${lineNet},
        ${input.payment_method || 'Credit Card'}, ${sourceFilename}
      )
    `;

    // Clear manual utilization override so refilled item resets to 0% used
    await sql`DELETE FROM public.pantry_utilization_overrides WHERE unified_product_id = ${uid}`;
  }

  await sql`SELECT public.refresh_all_rollups()`;
  return { ok: true, receipt_id: input.receipt_id, items_refilled: input.lines.length };
}

export async function handleVoidReceipt(body: { receipt_id?: string }) {
  const sql = getSql();
  const receiptId = body.receipt_id?.trim();
  if (!receiptId) throw new Error('Missing receipt_id');
  const rows = await sql`SELECT public.void_receipt(${receiptId}) AS result`;
  return { ok: true, result: rows[0]?.result };
}

export async function handleGemini(body: {
  prompt?: string;
  model?: string;
  systemInstruction?: string;
}) {
  const prompt = body.prompt?.trim();
  if (!prompt) throw new Error('Missing required `prompt` field');
  const model = body.model?.trim() || 'gemini-2.5-flash';
  const systemInstruction = body.systemInstruction?.trim();

  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    throw new Error('Missing GEMINI_API_KEY in .env.local. Add your Google AI Studio key to enable /api/gemini.');
  }

  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const result = await ai.models.generateContent({
    model,
    contents: prompt,
    ...(systemInstruction ? { config: { systemInstruction } } : {}),
  });
  return {
    model,
    text: result.text ?? '',
    usage: result.usageMetadata ?? null,
  };
}
