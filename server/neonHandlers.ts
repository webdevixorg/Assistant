import Groq from 'groq-sdk';
import { dbQuery, withTransaction } from './db/client.ts';
import { recordAuditLog } from './security/auditLog.ts';
import { AppError } from './security/errors.ts';
import {
  ALLOWED_STORE_BRANDS,
  validateAiPromptPayload,
  validateBoundedNumber,
  validateProductId,
  validateReceiptId,
  validateRefillPayload,
  validateUtilizationPayload,
  validateVoidReceiptPayload,
  type StoreBrand,
  type ValidatedDashboardOptions,
} from './security/validation.ts';

export interface OperationActor {
  actorType: 'web_session' | 'whatsapp' | 'chatgpt' | 'system';
  actorId: string;
  ipAddress?: string;
}

const DEFAULT_ACTOR: OperationActor = {
  actorType: 'system',
  actorId: 'internal',
};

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

const DEFAULT_DASHBOARD_OPTIONS: ValidatedDashboardOptions = {
  productsLimit: 650,
  productsOffset: 0,
  receiptsLimit: 250,
  receiptsOffset: 0,
  transactionsLimit: 2500,
  transactionsOffset: 0,
  includeTransactions: true,
  includeSkus: true,
};

/**
 * Paginated, bounded dashboard loader preserving compatibility with the PantryPulse UI.
 */
export async function handleGetDashboard(
  options: Partial<ValidatedDashboardOptions> = {}
) {
  const opts: ValidatedDashboardOptions = { ...DEFAULT_DASHBOARD_OPTIONS, ...options };

  const [
    productsRes,
    productsCountRes,
    skusRes,
    receiptsRes,
    receiptsCountRes,
    transactionsRes,
    transactionsCountRes,
    storeSavingsRes,
    departmentForecastRes,
    overridesRes,
  ] = await Promise.all([
    dbQuery(
      `SELECT * FROM public.unified_product_catalog
       ORDER BY purchase_count DESC, unified_product_id ASC
       LIMIT $1 OFFSET $2`,
      [opts.productsLimit, opts.productsOffset]
    ),
    dbQuery<{ total: number }>(`SELECT COUNT(*)::INT AS total FROM public.unified_product_catalog`),
    opts.includeSkus
      ? dbQuery(`SELECT * FROM public.product_catalog ORDER BY item_code LIMIT 1500`)
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    dbQuery(
      `SELECT * FROM public.receipt_log
       ORDER BY transaction_date DESC, receipt_id DESC
       LIMIT $1 OFFSET $2`,
      [opts.receiptsLimit, opts.receiptsOffset]
    ),
    dbQuery<{ total: number }>(`SELECT COUNT(*)::INT AS total FROM public.receipt_log`),
    opts.includeTransactions && opts.transactionsLimit > 0
      ? dbQuery(
          `SELECT * FROM public.itemized_transactions
           ORDER BY transaction_date DESC, line_id DESC
           LIMIT $1 OFFSET $2`,
          [opts.transactionsLimit, opts.transactionsOffset]
        )
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    dbQuery<{ total: number }>(`SELECT COUNT(*)::INT AS total FROM public.itemized_transactions`),
    dbQuery(`SELECT * FROM public.vw_store_savings_analysis ORDER BY store_brand`),
    dbQuery(`SELECT * FROM public.vw_department_monthly_forecast ORDER BY total_forecast_lkr DESC`),
    dbQuery(`SELECT * FROM public.pantry_utilization_overrides`),
  ]);

  const remoteOverrides: Record<
    string,
    { manual_utilization_pct: number; note?: string; updated_at: string }
  > = {};
  for (const row of overridesRes.rows) {
    remoteOverrides[String(row.unified_product_id)] = {
      manual_utilization_pct: num(row.manual_utilization_pct),
      note: row.note ? String(row.note) : undefined,
      updated_at: row.updated_at ? String(row.updated_at) : new Date().toISOString(),
    };
  }

  return {
    provider: 'neon' as const,
    products: productsRes.rows.map((p) => ({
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
    skus: skusRes.rows,
    receipts: receiptsRes.rows.map((r) => ({
      ...r,
      gross_amount: num(r.gross_amount),
      discount_amount: num(r.discount_amount),
      net_paid: num(r.net_paid),
      loyalty_points_earned: nullableNum(r.loyalty_points_earned),
      loyalty_balance: nullableNum(r.loyalty_balance),
    })),
    transactions: transactionsRes.rows.map((t) => ({
      ...t,
      line_id: num(t.line_id),
      transaction_date: isoDateStr(t.transaction_date),
      qty: num(t.qty),
      unit_price_lkr: num(t.unit_price_lkr),
      gross_amount_lkr: num(t.gross_amount_lkr),
      discount_amount_lkr: num(t.discount_amount_lkr),
      net_amount_lkr: num(t.net_amount_lkr),
    })),
    storeSavings: storeSavingsRes.rows.map((s) => ({
      ...s,
      total_visits: num(s.total_visits),
      total_gross: num(s.total_gross),
      total_savings: num(s.total_savings),
      total_net_paid: num(s.total_net_paid),
      effective_discount_pct: num(s.effective_discount_pct),
    })),
    departmentForecast: departmentForecastRes.rows.map((d) => ({
      ...d,
      combined_products_tracked: num(d.combined_products_tracked),
      total_store_skus: num(d.total_store_skus),
      total_line_item_purchases: num(d.total_line_item_purchases),
      historical_net_spend_lkr: num(d.historical_net_spend_lkr),
      total_forecast_units: num(d.total_forecast_units),
      total_forecast_lkr: num(d.total_forecast_lkr),
    })),
    remoteOverrides,
    pagination: {
      products: {
        limit: opts.productsLimit,
        offset: opts.productsOffset,
        returned: productsRes.rows.length,
        total: productsCountRes.rows[0]?.total ?? 0,
      },
      receipts: {
        limit: opts.receiptsLimit,
        offset: opts.receiptsOffset,
        returned: receiptsRes.rows.length,
        total: receiptsCountRes.rows[0]?.total ?? 0,
      },
      transactions: {
        limit: opts.transactionsLimit,
        offset: opts.transactionsOffset,
        returned: transactionsRes.rows.length,
        total: transactionsCountRes.rows[0]?.total ?? 0,
      },
    },
  };
}

/**
 * Validated & audited pantry utilization update (strict 0-100 range or null to clear).
 */
export async function handleSetUtilization(
  body: unknown,
  actor: OperationActor = DEFAULT_ACTOR
) {
  const input = validateUtilizationPayload(body);

  const productRes = await dbQuery<{ unified_product_id: string; unified_product_name: string }>(
    `SELECT unified_product_id, unified_product_name
     FROM public.unified_product_catalog
     WHERE unified_product_id = $1
     LIMIT 1`,
    [input.unified_product_id]
  );

  const product = productRes.rows[0];
  if (!product) {
    throw new AppError(
      404,
      `Product ${input.unified_product_id} was not found in the catalog.`,
      'PRODUCT_NOT_FOUND'
    );
  }

  if (input.manual_utilization_pct === null) {
    await dbQuery(
      `DELETE FROM public.pantry_utilization_overrides WHERE unified_product_id = $1`,
      [input.unified_product_id]
    );
    await recordAuditLog({
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: 'utilization.clear',
      targetType: 'unified_product',
      targetId: input.unified_product_id,
      status: 'success',
      ipAddress: actor.ipAddress,
      details: { product_name: product.unified_product_name },
    });
    return {
      ok: true,
      cleared: input.unified_product_id,
      product_name: product.unified_product_name,
    };
  }

  await dbQuery(
    `INSERT INTO public.pantry_utilization_overrides (
       unified_product_id, manual_utilization_pct, note, updated_at
     ) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (unified_product_id)
     DO UPDATE SET
       manual_utilization_pct = EXCLUDED.manual_utilization_pct,
       note = EXCLUDED.note,
       updated_at = NOW()`,
    [input.unified_product_id, input.manual_utilization_pct, input.note]
  );

  await recordAuditLog({
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'utilization.set',
    targetType: 'unified_product',
    targetId: input.unified_product_id,
    status: 'success',
    ipAddress: actor.ipAddress,
    details: {
      product_name: product.unified_product_name,
      manual_utilization_pct: input.manual_utilization_pct,
      note: input.note,
    },
  });

  return {
    ok: true,
    unified_product_id: input.unified_product_id,
    product_name: product.unified_product_name,
    manual_utilization_pct: input.manual_utilization_pct,
  };
}

/**
 * Atomic, transactional refill receipt insertion with duplicate-receipt protection,
 * advisory locking for ID generation, rollup refresh, and audit logging.
 */
export async function handleLogRefill(
  body: unknown,
  actor: OperationActor = DEFAULT_ACTOR
) {
  const input = validateRefillPayload(body);

  const gross =
    Math.round(input.lines.reduce((s, l) => s + l.qty * l.unit_price_lkr, 0) * 100) / 100;
  const disc =
    Math.round(input.lines.reduce((s, l) => s + l.discount_amount_lkr, 0) * 100) / 100;
  const net = Math.round(Math.max(0, gross - disc) * 100) / 100;

  const dateTimeStr = input.transaction_time
    ? `${input.transaction_date} ${input.transaction_time}`
    : input.transaction_date;
  const sourceFilename = `PantryPulse_${actor.actorType}_${input.transaction_date}_${input.receipt_id}`;

  const result = await withTransaction(async (client) => {
    // Serialize concurrent ID calculations & duplicate checks safely
    await client.query(`SELECT pg_advisory_xact_lock(7421901)`);

    const dup = await client.query(
      `SELECT 1 FROM public.receipt_log WHERE receipt_id = $1 LIMIT 1`,
      [input.receipt_id]
    );
    if (dup.rowCount && dup.rowCount > 0) {
      throw new AppError(
        409,
        `Receipt ${input.receipt_id} already exists. Duplicate submission rejected.`,
        'DUPLICATE_RECEIPT'
      );
    }

    // Verify all explicitly provided unified_product_ids exist before writing anything
    const referencedIds = Array.from(
      new Set(input.lines.map((l) => l.unified_product_id).filter((id): id is string => Boolean(id)))
    );
    if (referencedIds.length > 0) {
      const existingProducts = await client.query<{ unified_product_id: string }>(
        `SELECT unified_product_id FROM public.unified_product_catalog WHERE unified_product_id = ANY($1::TEXT[])`,
        [referencedIds]
      );
      const foundSet = new Set(existingProducts.rows.map((r) => r.unified_product_id));
      const missing = referencedIds.filter((id) => !foundSet.has(id));
      if (missing.length > 0) {
        throw new AppError(
          400,
          `Unknown product ID(s): ${missing.join(', ')}`,
          'PRODUCT_NOT_FOUND'
        );
      }
    }

    await client.query(
      `INSERT INTO public.receipt_log (
         receipt_id, transaction_date, store_brand, outlet_location,
         gross_amount, discount_amount, net_paid, payment_method,
         loyalty_points_earned, source_filename
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0.00, $9)`,
      [
        input.receipt_id,
        dateTimeStr,
        input.store_brand,
        input.outlet_location,
        gross,
        disc,
        net,
        input.payment_method,
        sourceFilename,
      ]
    );

    const maxLineRes = await client.query<{ mx: number }>(
      `SELECT COALESCE(MAX(line_id), 0)::INT AS mx FROM public.itemized_transactions`
    );
    const maxUniRes = await client.query<{ mx: number }>(
      `SELECT COALESCE(MAX(SUBSTRING(unified_product_id FROM 5)::INT), 622)::INT AS mx
       FROM public.unified_product_catalog
       WHERE unified_product_id ~ '^UNI-[0-9]+$'`
    );

    let nextLine = num(maxLineRes.rows[0]?.mx);
    let nextUni = num(maxUniRes.rows[0]?.mx);
    const prefix = input.store_brand === 'Glomark' ? 'GLM' : 'KLS';
    const createdProducts: string[] = [];

    for (const line of input.lines) {
      let uid = line.unified_product_id || '';
      let skuCode = '';

      if (!uid) {
        nextUni += 1;
        uid = `UNI-${String(nextUni).padStart(4, '0')}`;
        const rawCode = `M${nextUni}`;
        skuCode = `${prefix}-${rawCode}`;
        createdProducts.push(uid);

        await client.query(
          `INSERT INTO public.unified_product_catalog (
             unified_product_id, unified_product_name, department, unit_of_measure,
             sku_count, linked_skus, stores_sold, raw_descriptions,
             purchase_count, total_qty_purchased, total_gross_spend_lkr, total_discount_lkr, total_net_spend_lkr,
             min_unit_price, max_unit_price, latest_unit_price, latest_purchase_store,
             avg_interval_days, monthly_run_rate, forecast_30d_qty, forecast_30d_spend, velocity_tier
           ) VALUES (
             $1, $2, $3, $4,
             1, $5, $6, $7,
             0, 0, 0, 0, 0,
             $8, $8, $8, $6,
             NULL, 0, 0, 0, 'Low'
           )`,
          [
            uid,
            line.product_name,
            line.department,
            line.unit_of_measure,
            skuCode,
            input.store_brand,
            line.product_name.toUpperCase(),
            line.unit_price_lkr,
          ]
        );

        await client.query(
          `INSERT INTO public.product_catalog (
             item_code, unified_product_id, raw_sku_code, store_brand, product_name, department, unit_of_measure,
             purchase_count, total_qty_purchased, total_net_spend_lkr, avg_interval_days,
             monthly_run_rate, forecast_30d_qty, latest_unit_price, forecast_30d_spend, velocity_tier
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             0, 0, 0, NULL, 0, 0, $8, 0, 'Low'
           )`,
          [
            skuCode,
            uid,
            rawCode,
            input.store_brand,
            line.product_name.toUpperCase(),
            line.department,
            line.unit_of_measure,
            line.unit_price_lkr,
          ]
        );
      } else {
        const existingSku = await client.query<{ item_code: string }>(
          `SELECT item_code FROM public.product_catalog
           WHERE unified_product_id = $1 AND store_brand = $2
           LIMIT 1`,
          [uid, input.store_brand]
        );
        if (existingSku.rows.length > 0) {
          skuCode = String(existingSku.rows[0].item_code);
        } else {
          const rawCode = `M${uid.replace('UNI-', '')}`;
          skuCode = `${prefix}-${rawCode}`;
          await client.query(
            `INSERT INTO public.product_catalog (
               item_code, unified_product_id, raw_sku_code, store_brand, product_name, department, unit_of_measure,
               purchase_count, total_qty_purchased, total_net_spend_lkr, avg_interval_days,
               monthly_run_rate, forecast_30d_qty, latest_unit_price, forecast_30d_spend, velocity_tier
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               0, 0, 0, NULL, 0, 0, $8, 0, 'Low'
             )
             ON CONFLICT (item_code) DO NOTHING`,
            [
              skuCode,
              uid,
              rawCode,
              input.store_brand,
              line.product_name.toUpperCase(),
              line.department,
              line.unit_of_measure,
              line.unit_price_lkr,
            ]
          );
        }
      }

      nextLine += 1;
      const lineGross = Math.round(line.qty * line.unit_price_lkr * 100) / 100;
      const lineDisc = Math.round(line.discount_amount_lkr * 100) / 100;
      const lineNet = Math.round(Math.max(0, lineGross - lineDisc) * 100) / 100;
      const rawItemCode = skuCode.replace(/^(GLM|KLS)-/, '');

      await client.query(
        `INSERT INTO public.itemized_transactions (
           line_id, transaction_date, transaction_time, receipt_id, store_brand, outlet_location,
           unified_product_id, catalog_item_code, raw_item_code, product_name, promotion_discount,
           qty, unit_price_lkr, gross_amount_lkr, discount_amount_lkr, net_amount_lkr,
           payment_method, source_filename
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16,
           $17, $18
         )`,
        [
          nextLine,
          input.transaction_date,
          input.transaction_time || null,
          input.receipt_id,
          input.store_brand,
          input.outlet_location,
          uid,
          skuCode,
          rawItemCode,
          line.product_name.toUpperCase(),
          lineDisc > 0 ? 'Promo' : 'Standard',
          line.qty,
          line.unit_price_lkr,
          lineGross,
          lineDisc,
          lineNet,
          input.payment_method,
          sourceFilename,
        ]
      );

      await client.query(
        `DELETE FROM public.pantry_utilization_overrides WHERE unified_product_id = $1`,
        [uid]
      );
    }

    await client.query(`SELECT public.refresh_all_rollups()`);

    return {
      ok: true,
      receipt_id: input.receipt_id,
      store_brand: input.store_brand,
      outlet_location: input.outlet_location,
      transaction_date: input.transaction_date,
      items_refilled: input.lines.length,
      gross_amount_lkr: gross,
      discount_amount_lkr: disc,
      net_paid_lkr: net,
      created_products: createdProducts,
    };
  });

  await recordAuditLog({
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'refill.create',
    targetType: 'receipt',
    targetId: input.receipt_id,
    status: 'success',
    ipAddress: actor.ipAddress,
    details: {
      store_brand: input.store_brand,
      outlet_location: input.outlet_location,
      transaction_date: input.transaction_date,
      items_refilled: input.lines.length,
      net_paid_lkr: net,
    },
  });

  return result;
}

/**
 * Transactional, audited receipt voiding with explicit confirmation and existence check.
 */
export async function handleVoidReceipt(
  body: unknown,
  actor: OperationActor = DEFAULT_ACTOR
) {
  const input = validateVoidReceiptPayload(body);

  const voided = await withTransaction(async (client) => {
    const existingRes = await client.query<{
      receipt_id: string;
      store_brand: string;
      outlet_location: string;
      transaction_date: string;
      net_paid: string | number;
    }>(
      `SELECT receipt_id, store_brand, outlet_location, transaction_date, net_paid
       FROM public.receipt_log
       WHERE receipt_id = $1
       FOR UPDATE`,
      [input.receipt_id]
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      throw new AppError(
        404,
        `Receipt ${input.receipt_id} does not exist or was already voided.`,
        'RECEIPT_NOT_FOUND'
      );
    }

    const res = await client.query<{ result: unknown }>(
      `SELECT public.void_receipt($1) AS result`,
      [input.receipt_id]
    );

    return {
      receipt: {
        receipt_id: existing.receipt_id,
        store_brand: existing.store_brand,
        outlet_location: existing.outlet_location,
        transaction_date: String(existing.transaction_date),
        net_paid: num(existing.net_paid),
      },
      dbResult: res.rows[0]?.result,
    };
  });

  await recordAuditLog({
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'receipt.void',
    targetType: 'receipt',
    targetId: input.receipt_id,
    status: 'success',
    ipAddress: actor.ipAddress,
    details: {
      reason: input.reason ?? null,
      voided_receipt: voided.receipt,
      voided_at: new Date().toISOString(),
    },
  });

  return {
    ok: true,
    receipt_id: input.receipt_id,
    voided_receipt: voided.receipt,
    result: voided.dbResult,
  };
}

// ============================================================================
// Controlled Read-Only Domain Queries (used by AI Tool Layer & ChatGPT Actions)
// ============================================================================

export async function queryDashboardSummary() {
  const [totalsRes, statusRes, savingsRes, forecastRes] = await Promise.all([
    dbQuery<{
      total_receipts: number;
      lifetime_gross_lkr: number;
      lifetime_savings_lkr: number;
      lifetime_net_lkr: number;
      latest_receipt_date: string | null;
    }>(`
      SELECT
        COUNT(*)::INT AS total_receipts,
        COALESCE(ROUND(SUM(gross_amount), 2), 0)::FLOAT8 AS lifetime_gross_lkr,
        COALESCE(ROUND(SUM(discount_amount), 2), 0)::FLOAT8 AS lifetime_savings_lkr,
        COALESCE(ROUND(SUM(net_paid), 2), 0)::FLOAT8 AS lifetime_net_lkr,
        MAX(LEFT(transaction_date, 10)) AS latest_receipt_date
      FROM public.receipt_log
    `),
    dbQuery<{ list_status: string; cnt: number }>(`
      SELECT list_status, COUNT(*)::INT AS cnt
      FROM public.vw_product_replenishment_status
      GROUP BY list_status
    `),
    dbQuery(`SELECT * FROM public.vw_store_savings_analysis ORDER BY store_brand`),
    dbQuery<{ forecast_30d_lkr: number; products_tracked: number }>(`
      SELECT
        COALESCE(ROUND(SUM(total_forecast_lkr), 2), 0)::FLOAT8 AS forecast_30d_lkr,
        COALESCE(SUM(combined_products_tracked), 0)::INT AS products_tracked
      FROM public.vw_department_monthly_forecast
    `),
  ]);

  const statusCounts: Record<string, number> = {};
  for (const r of statusRes.rows) {
    statusCounts[r.list_status] = num(r.cnt);
  }

  return {
    totals: totalsRes.rows[0] ?? null,
    pantry_status_counts: statusCounts,
    forecast_30d_lkr: num(forecastRes.rows[0]?.forecast_30d_lkr),
    products_tracked: num(forecastRes.rows[0]?.products_tracked),
    store_savings: savingsRes.rows.map((s) => ({
      store_brand: String(s.store_brand),
      total_visits: num(s.total_visits),
      total_gross_lkr: num(s.total_gross),
      total_savings_lkr: num(s.total_savings),
      total_net_paid_lkr: num(s.total_net_paid),
      effective_discount_pct: num(s.effective_discount_pct),
    })),
  };
}

export async function queryPantryProducts(params: {
  search?: string;
  department?: string;
  status?: 'BUY_NOW' | 'BUY_SOON' | 'STOCKED';
  limit?: number;
  offset?: number;
} = {}) {
  const limit = validateBoundedNumber(params.limit ?? 25, 'limit', 1, 100, { integer: true });
  const offset = validateBoundedNumber(params.offset ?? 0, 'offset', 0, 10_000, { integer: true });
  const searchPattern = params.search?.trim() ? `%${params.search.trim().slice(0, 100)}%` : null;
  const deptPattern = params.department?.trim()
    ? `%${params.department.trim().slice(0, 60)}%`
    : null;
  const status = params.status ?? null;

  const res = await dbQuery(
    `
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
      r.recommended_qty::FLOAT8 AS recommended_qty,
      o.manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
      o.note AS override_note,
      CASE
        WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 95 THEN 'BUY_NOW'
        WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 70 THEN 'BUY_SOON'
        WHEN o.manual_utilization_pct IS NOT NULL THEN 'STOCKED'
        ELSE COALESCE(r.list_status, 'STOCKED')
      END AS effective_status
    FROM public.unified_product_catalog u
    LEFT JOIN public.vw_product_replenishment_status r
      ON u.unified_product_id = r.unified_product_id
    LEFT JOIN public.pantry_utilization_overrides o
      ON u.unified_product_id = o.unified_product_id
    WHERE u.unified_product_id NOT IN ('UNI-0016', 'UNI-0010', 'UNI-0034')
      AND ($1::TEXT IS NULL OR u.unified_product_name ILIKE $1 OR COALESCE(u.raw_descriptions, '') ILIKE $1)
      AND ($2::TEXT IS NULL OR u.department ILIKE $2)
      AND (
        $3::TEXT IS NULL
        OR (
          CASE
            WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 95 THEN 'BUY_NOW'
            WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 70 THEN 'BUY_SOON'
            WHEN o.manual_utilization_pct IS NOT NULL THEN 'STOCKED'
            ELSE COALESCE(r.list_status, 'STOCKED')
          END
        ) = $3
      )
    ORDER BY u.purchase_count DESC, r.due_ratio DESC NULLS LAST
    LIMIT $4 OFFSET $5
    `,
    [searchPattern, deptPattern, status, limit, offset]
  );

  return {
    count: res.rows.length,
    limit,
    offset,
    items: res.rows.map((row) => ({
      ...row,
      last_purchased: row.last_purchased ? isoDateStr(row.last_purchased) : null,
    })),
  };
}

export async function queryLowStockProducts(params: {
  department?: string;
  status?: 'BUY_NOW' | 'BUY_SOON';
  limit?: number;
} = {}) {
  const limit = validateBoundedNumber(params.limit ?? 25, 'limit', 1, 100, { integer: true });
  const deptPattern = params.department?.trim()
    ? `%${params.department.trim().slice(0, 60)}%`
    : null;
  const status = params.status ?? null;

  const res = await dbQuery(
    `
    WITH combined AS (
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
        COALESCE(r.recommended_qty, 1)::FLOAT8 AS recommended_qty,
        o.manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
        o.note AS override_note,
        CASE
          WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 95 THEN 'BUY_NOW'
          WHEN o.manual_utilization_pct IS NOT NULL AND o.manual_utilization_pct >= 70 THEN 'BUY_SOON'
          WHEN o.manual_utilization_pct IS NOT NULL THEN 'STOCKED'
          ELSE COALESCE(r.list_status, 'STOCKED')
        END AS effective_status
      FROM public.unified_product_catalog u
      LEFT JOIN public.vw_product_replenishment_status r
        ON u.unified_product_id = r.unified_product_id
      LEFT JOIN public.pantry_utilization_overrides o
        ON u.unified_product_id = o.unified_product_id
      WHERE u.unified_product_id NOT IN ('UNI-0016', 'UNI-0010', 'UNI-0034')
    )
    SELECT *
    FROM combined
    WHERE effective_status IN ('BUY_NOW', 'BUY_SOON')
      AND ($1::TEXT IS NULL OR department ILIKE $1)
      AND ($2::TEXT IS NULL OR effective_status = $2)
    ORDER BY
      CASE effective_status WHEN 'BUY_NOW' THEN 1 ELSE 2 END,
      COALESCE(manual_utilization_pct, 0) DESC,
      purchase_count DESC,
      due_ratio DESC NULLS LAST
    LIMIT $3
    `,
    [deptPattern, status, limit]
  );

  return {
    count: res.rows.length,
    items: res.rows.map((row) => ({
      ...row,
      last_purchased: row.last_purchased ? isoDateStr(row.last_purchased) : null,
    })),
  };
}

export async function querySpendingSummary(params: {
  storeBrand?: string;
  month?: string; // YYYY-MM
  year?: string; // YYYY
} = {}) {
  let storeFilter: StoreBrand | null = null;
  if (params.storeBrand?.trim()) {
    const low = params.storeBrand.trim().toLowerCase();
    if (low.includes('keells')) storeFilter = 'Keells Super';
    else if (low.includes('glomark')) storeFilter = 'Glomark';
    else if (ALLOWED_STORE_BRANDS.includes(params.storeBrand.trim() as StoreBrand)) {
      storeFilter = params.storeBrand.trim() as StoreBrand;
    } else {
      throw new AppError(
        400,
        `Unknown store brand "${params.storeBrand}". Valid stores: Keells Super, Glomark.`,
        'VALIDATION_ERROR'
      );
    }
  }

  let datePrefix: string | null = null;
  if (params.month?.trim()) {
    if (!/^\d{4}-\d{2}$/.test(params.month.trim())) {
      throw new AppError(400, 'Invalid month format. Expected YYYY-MM.', 'VALIDATION_ERROR');
    }
    datePrefix = `${params.month.trim()}%`;
  } else if (params.year?.trim()) {
    if (!/^\d{4}$/.test(params.year.trim())) {
      throw new AppError(400, 'Invalid year format. Expected YYYY.', 'VALIDATION_ERROR');
    }
    datePrefix = `${params.year.trim()}%`;
  }

  const [overallRes, byStoreRes, monthlyRes] = await Promise.all([
    dbQuery<{
      receipt_count: number;
      gross_lkr: number;
      savings_lkr: number;
      net_paid_lkr: number;
    }>(
      `
      SELECT
        COUNT(*)::INT AS receipt_count,
        COALESCE(ROUND(SUM(gross_amount), 2), 0)::FLOAT8 AS gross_lkr,
        COALESCE(ROUND(SUM(discount_amount), 2), 0)::FLOAT8 AS savings_lkr,
        COALESCE(ROUND(SUM(net_paid), 2), 0)::FLOAT8 AS net_paid_lkr
      FROM public.receipt_log
      WHERE ($1::TEXT IS NULL OR store_brand = $1)
        AND ($2::TEXT IS NULL OR transaction_date LIKE $2)
      `,
      [storeFilter, datePrefix]
    ),
    dbQuery(
      `
      SELECT
        store_brand,
        COUNT(*)::INT AS receipt_count,
        COALESCE(ROUND(SUM(gross_amount), 2), 0)::FLOAT8 AS gross_lkr,
        COALESCE(ROUND(SUM(discount_amount), 2), 0)::FLOAT8 AS savings_lkr,
        COALESCE(ROUND(SUM(net_paid), 2), 0)::FLOAT8 AS net_paid_lkr
      FROM public.receipt_log
      WHERE ($1::TEXT IS NULL OR store_brand = $1)
        AND ($2::TEXT IS NULL OR transaction_date LIKE $2)
      GROUP BY store_brand
      ORDER BY net_paid_lkr DESC
      `,
      [storeFilter, datePrefix]
    ),
    dbQuery(
      `
      SELECT
        LEFT(transaction_date, 7) AS month,
        COUNT(*)::INT AS receipt_count,
        COALESCE(ROUND(SUM(net_paid), 2), 0)::FLOAT8 AS net_paid_lkr,
        COALESCE(ROUND(SUM(discount_amount), 2), 0)::FLOAT8 AS savings_lkr
      FROM public.receipt_log
      WHERE ($1::TEXT IS NULL OR store_brand = $1)
        AND ($2::TEXT IS NULL OR transaction_date LIKE $2)
      GROUP BY LEFT(transaction_date, 7)
      ORDER BY month DESC
      LIMIT 12
      `,
      [storeFilter, datePrefix]
    ),
  ]);

  return {
    filter: {
      store_brand: storeFilter,
      month: params.month?.trim() || null,
      year: params.year?.trim() || null,
    },
    summary: overallRes.rows[0] ?? {
      receipt_count: 0,
      gross_lkr: 0,
      savings_lkr: 0,
      net_paid_lkr: 0,
    },
    by_store: byStoreRes.rows,
    monthly_breakdown: monthlyRes.rows,
  };
}

export async function queryReceiptHistory(params: {
  storeBrand?: string;
  receiptId?: string;
  limit?: number;
  offset?: number;
} = {}) {
  const limit = validateBoundedNumber(params.limit ?? 10, 'limit', 1, 50, { integer: true });
  const offset = validateBoundedNumber(params.offset ?? 0, 'offset', 0, 5000, { integer: true });

  let storeFilter: StoreBrand | null = null;
  if (params.storeBrand?.trim()) {
    const low = params.storeBrand.trim().toLowerCase();
    if (low.includes('keells')) storeFilter = 'Keells Super';
    else if (low.includes('glomark')) storeFilter = 'Glomark';
    else {
      throw new AppError(400, 'Invalid store filter. Use Keells Super or Glomark.', 'VALIDATION_ERROR');
    }
  }

  const receiptId = params.receiptId?.trim() ? validateReceiptId(params.receiptId) : null;

  const receiptsRes = await dbQuery(
    `
    SELECT
      receipt_id,
      transaction_date,
      store_brand,
      outlet_location,
      gross_amount::FLOAT8 AS gross_amount_lkr,
      discount_amount::FLOAT8 AS discount_amount_lkr,
      net_paid::FLOAT8 AS net_paid_lkr,
      payment_method
    FROM public.receipt_log
    WHERE ($1::TEXT IS NULL OR store_brand = $1)
      AND ($2::TEXT IS NULL OR receipt_id = $2)
    ORDER BY transaction_date DESC, receipt_id DESC
    LIMIT $3 OFFSET $4
    `,
    [storeFilter, receiptId, limit, offset]
  );

  // If querying a single receipt ID, include its line items
  let lineItems: Record<string, unknown>[] | undefined;
  if (receiptId && receiptsRes.rows.length > 0) {
    const linesRes = await dbQuery(
      `
      SELECT
        line_id, unified_product_id, product_name, qty::FLOAT8 AS qty,
        unit_price_lkr::FLOAT8 AS unit_price_lkr,
        discount_amount_lkr::FLOAT8 AS discount_amount_lkr,
        net_amount_lkr::FLOAT8 AS net_amount_lkr
      FROM public.itemized_transactions
      WHERE receipt_id = $1
      ORDER BY line_id ASC
      `,
      [receiptId]
    );
    lineItems = linesRes.rows;
  }

  return {
    count: receiptsRes.rows.length,
    limit,
    offset,
    receipts: receiptsRes.rows,
    ...(lineItems !== undefined ? { items: lineItems } : {}),
  };
}

export async function queryProductDetails(params: {
  productId?: string;
  query?: string;
}) {
  if (!params.productId?.trim() && !params.query?.trim()) {
    throw new AppError(400, 'Provide either productId or query.', 'VALIDATION_ERROR');
  }

  const productId = params.productId?.trim() ? validateProductId(params.productId) : null;
  const queryPattern = params.query?.trim() ? `%${params.query.trim().slice(0, 100)}%` : null;

  const productRes = await dbQuery(
    `
    SELECT
      u.unified_product_id,
      u.unified_product_name,
      u.department,
      u.unit_of_measure,
      u.stores_sold,
      u.purchase_count::INT AS purchase_count,
      u.total_qty_purchased::FLOAT8 AS total_qty_purchased,
      u.total_net_spend_lkr::FLOAT8 AS total_net_spend_lkr,
      u.min_unit_price::FLOAT8 AS min_unit_price,
      u.max_unit_price::FLOAT8 AS max_unit_price,
      u.latest_unit_price::FLOAT8 AS latest_unit_price,
      u.latest_purchase_store,
      u.avg_interval_days::FLOAT8 AS avg_interval_days,
      u.velocity_tier,
      r.last_purchased,
      r.days_since_last,
      r.list_status,
      r.recommended_qty::FLOAT8 AS recommended_qty,
      o.manual_utilization_pct::FLOAT8 AS manual_utilization_pct,
      o.note AS override_note
    FROM public.unified_product_catalog u
    LEFT JOIN public.vw_product_replenishment_status r
      ON u.unified_product_id = r.unified_product_id
    LEFT JOIN public.pantry_utilization_overrides o
      ON u.unified_product_id = o.unified_product_id
    WHERE ($1::TEXT IS NOT NULL AND u.unified_product_id = $1)
       OR ($1::TEXT IS NULL AND (u.unified_product_name ILIKE $2 OR COALESCE(u.raw_descriptions, '') ILIKE $2))
    ORDER BY u.purchase_count DESC
    LIMIT 5
    `,
    [productId, queryPattern]
  );

  if (productRes.rows.length === 0) {
    return { found: false, matches: [] };
  }

  const top = productRes.rows[0];
  const recentTxns = await dbQuery(
    `
    SELECT
      transaction_date, receipt_id, store_brand, qty::FLOAT8 AS qty,
      unit_price_lkr::FLOAT8 AS unit_price_lkr, net_amount_lkr::FLOAT8 AS net_amount_lkr
    FROM public.itemized_transactions
    WHERE unified_product_id = $1
    ORDER BY transaction_date DESC, line_id DESC
    LIMIT 5
    `,
    [top.unified_product_id]
  );

  return {
    found: true,
    product: {
      ...top,
      last_purchased: top.last_purchased ? isoDateStr(top.last_purchased) : null,
    },
    recent_purchases: recentTxns.rows.map((t) => ({
      ...t,
      transaction_date: isoDateStr(t.transaction_date),
    })),
    other_matches: productRes.rows.slice(1).map((m) => ({
      unified_product_id: m.unified_product_id,
      unified_product_name: m.unified_product_name,
      department: m.department,
      latest_unit_price: m.latest_unit_price,
    })),
  };
}

// ============================================================================
// Secured AI Copilot Endpoint Handler (Server-Controlled System Prompts)
// ============================================================================

const MODE_SYSTEM_INSTRUCTIONS: Record<string, string> = {
  chat: 'You are PantryPulse AI, a grounded household grocery assistant. Answer ONLY from the provided pantry and spending data. Never invent products, prices, receipts, or totals.',
  update_utilization:
    'Convert household pantry usage updates into strict JSON actions matched ONLY against the provided catalog. Return ONLY JSON: {"summary":"...","actions":[{"type":"set_utilization"|"refill","unified_product_id":"UNI-XXXX","product_name":"...","utilization_pct":0-100,"qty":1}]}.',
  parse_receipt:
    'Extract supermarket receipt line items from the provided receipt text into strict JSON matching the provided catalog. Never fabricate items not present in the receipt.',
  optimize_trip:
    'Optimize the user shopping trip across Keells Super and Glomark using ONLY the provided product prices and store savings data.',
  raw: 'You are PantryPulse AI. Stay grounded in the provided PantryPulse data and do not invent figures.',
};

export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

export async function handleGroqAi(body: unknown) {
  const input = validateAiPromptPayload(body);
  const systemInstruction = MODE_SYSTEM_INSTRUCTIONS[input.mode] ?? MODE_SYSTEM_INSTRUCTIONS.chat;

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (!groqKey) {
    throw new AppError(
      503,
      'Groq AI is not configured on the server. Set GROQ_API_KEY.',
      'AI_NOT_CONFIGURED'
    );
  }

  const model =
    input.model && /^[a-z0-9._/-]+$/i.test(input.model)
      ? input.model
      : process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;

  try {
    const groq = new Groq({ apiKey: groqKey });
    const completion = await groq.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: input.prompt },
      ],
    });
    return {
      provider: 'groq' as const,
      model,
      text: completion.choices[0]?.message?.content ?? '',
      usage: completion.usage ?? null,
    };
  } catch (err) {
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : 0;
    if (status === 401) {
      throw new AppError(502, 'Groq API key is invalid or unauthorized.', 'AI_AUTH_ERROR');
    }
    if (status === 429) {
      throw new AppError(429, 'Groq API rate limit or quota exceeded. Please try again shortly.', 'AI_QUOTA_EXCEEDED');
    }
    if (status === 404) {
      throw new AppError(400, `Groq model "${model}" is unavailable for this account.`, 'AI_MODEL_UNAVAILABLE');
    }
    throw new AppError(502, 'Groq AI service request failed. Please try again later.', 'AI_UPSTREAM_ERROR');
  }
}
