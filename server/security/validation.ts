import { AppError } from './errors.ts';

export const ALLOWED_STORE_BRANDS = ['Keells Super', 'Glomark'] as const;
export type StoreBrand = (typeof ALLOWED_STORE_BRANDS)[number];

export const PRODUCT_ID_REGEX = /^UNI-\d{4,6}$/;
export const RECEIPT_ID_REGEX = /^[A-Za-z0-9._-]{3,50}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIME_REGEX = /^\d{2}:\d{2}(:\d{2})?$/;

function cleanText(value: unknown, fieldName: string, maxLen: number, required = true): string {
  if (value === null || value === undefined) {
    if (required) throw new AppError(400, `Missing required field: ${fieldName}`, 'VALIDATION_ERROR');
    return '';
  }
  if (typeof value !== 'string') {
    throw new AppError(400, `Field ${fieldName} must be a string.`, 'VALIDATION_ERROR');
  }
  // Strip ASCII control characters (except spaces)
  const sanitized = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (required && sanitized.length === 0) {
    throw new AppError(400, `Field ${fieldName} cannot be empty.`, 'VALIDATION_ERROR');
  }
  if (sanitized.length > maxLen) {
    throw new AppError(400, `Field ${fieldName} exceeds maximum length of ${maxLen}.`, 'VALIDATION_ERROR');
  }
  return sanitized;
}

export function validateProductId(value: unknown, fieldName = 'unified_product_id'): string {
  const id = cleanText(value, fieldName, 20, true).toUpperCase();
  if (!PRODUCT_ID_REGEX.test(id)) {
    throw new AppError(
      400,
      `Invalid ${fieldName}. Expected format UNI-XXXX (e.g. UNI-0001).`,
      'VALIDATION_ERROR'
    );
  }
  return id;
}

export function validateReceiptId(value: unknown, fieldName = 'receipt_id'): string {
  const id = cleanText(value, fieldName, 50, true);
  if (!RECEIPT_ID_REGEX.test(id)) {
    throw new AppError(
      400,
      `Invalid ${fieldName}. Use 3-50 alphanumeric characters, dots, dashes, or underscores.`,
      'VALIDATION_ERROR'
    );
  }
  return id;
}

export function validateIsoDate(value: unknown, fieldName = 'transaction_date'): string {
  const dateStr = cleanText(value, fieldName, 10, true);
  if (!ISO_DATE_REGEX.test(dateStr)) {
    throw new AppError(400, `Invalid ${fieldName}. Expected YYYY-MM-DD.`, 'VALIDATION_ERROR');
  }
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateStr) {
    throw new AppError(400, `Invalid calendar date for ${fieldName}.`, 'VALIDATION_ERROR');
  }
  const minMs = Date.UTC(2020, 0, 1);
  const maxMs = Date.now() + 2 * 86_400_000;
  if (parsed.getTime() < minMs || parsed.getTime() > maxMs) {
    throw new AppError(
      400,
      `Field ${fieldName} is outside the permitted date range.`,
      'VALIDATION_ERROR'
    );
  }
  return dateStr;
}

export function validateOptionalTime(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const timeStr = cleanText(value, 'transaction_time', 8, false);
  if (!TIME_REGEX.test(timeStr)) {
    throw new AppError(400, 'Invalid transaction_time. Expected HH:MM or HH:MM:SS.', 'VALIDATION_ERROR');
  }
  const [hh, mm, ss = 0] = timeStr.split(':').map(Number);
  if (hh > 23 || mm > 59 || ss > 59) {
    throw new AppError(400, 'Invalid transaction_time value.', 'VALIDATION_ERROR');
  }
  return timeStr;
}

export function validateBoundedNumber(
  value: unknown,
  fieldName: string,
  min: number,
  max: number,
  opts: { integer?: boolean; exclusiveMin?: boolean } = {}
): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new AppError(400, `Field ${fieldName} must be a valid number.`, 'VALIDATION_ERROR');
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new AppError(400, `Field ${fieldName} must be a valid number.`, 'VALIDATION_ERROR');
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AppError(400, `Field ${fieldName} must be a finite number.`, 'VALIDATION_ERROR');
  }
  if (opts.exclusiveMin ? n <= min : n < min) {
    throw new AppError(
      400,
      `Field ${fieldName} must be ${opts.exclusiveMin ? 'greater than' : 'at least'} ${min}.`,
      'VALIDATION_ERROR'
    );
  }
  if (n > max) {
    throw new AppError(400, `Field ${fieldName} must not exceed ${max}.`, 'VALIDATION_ERROR');
  }
  if (opts.integer && !Number.isInteger(n)) {
    throw new AppError(400, `Field ${fieldName} must be an integer.`, 'VALIDATION_ERROR');
  }
  return n;
}

export interface ValidatedUtilizationInput {
  unified_product_id: string;
  manual_utilization_pct: number | null;
  note: string | null;
}

export function validateUtilizationPayload(body: unknown): ValidatedUtilizationInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const raw = body as Record<string, unknown>;
  const unified_product_id = validateProductId(raw.unified_product_id);

  let manual_utilization_pct: number | null = null;
  if (raw.manual_utilization_pct !== null && raw.manual_utilization_pct !== undefined) {
    manual_utilization_pct = Math.round(
      validateBoundedNumber(raw.manual_utilization_pct, 'manual_utilization_pct', 0, 100)
    );
  }

  const noteStr = cleanText(raw.note, 'note', 240, false);
  return {
    unified_product_id,
    manual_utilization_pct,
    note: noteStr || null,
  };
}

export interface ValidatedRefillLine {
  unified_product_id?: string;
  product_name: string;
  department: string;
  unit_of_measure: string;
  qty: number;
  unit_price_lkr: number;
  discount_amount_lkr: number;
}

export interface ValidatedRefillInput {
  receipt_id: string;
  transaction_date: string;
  transaction_time?: string;
  store_brand: StoreBrand;
  outlet_location: string;
  payment_method: string;
  lines: ValidatedRefillLine[];
}

export function validateRefillPayload(body: unknown): ValidatedRefillInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const raw = body as Record<string, unknown>;

  const receipt_id = validateReceiptId(raw.receipt_id);
  const transaction_date = validateIsoDate(raw.transaction_date);
  const transaction_time = validateOptionalTime(raw.transaction_time);

  const storeBrandRaw = cleanText(raw.store_brand, 'store_brand', 50, true);
  if (!ALLOWED_STORE_BRANDS.includes(storeBrandRaw as StoreBrand)) {
    throw new AppError(
      400,
      `Invalid store_brand. Must be one of: ${ALLOWED_STORE_BRANDS.join(', ')}.`,
      'VALIDATION_ERROR'
    );
  }
  const store_brand = storeBrandRaw as StoreBrand;

  const outlet_location = cleanText(raw.outlet_location, 'outlet_location', 100, true);
  const payment_method = cleanText(raw.payment_method ?? 'Credit Card', 'payment_method', 80, true);

  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    throw new AppError(400, 'At least one refill line item is required.', 'VALIDATION_ERROR');
  }
  if (raw.lines.length > 100) {
    throw new AppError(400, 'A refill receipt cannot exceed 100 line items.', 'VALIDATION_ERROR');
  }

  const lines: ValidatedRefillLine[] = raw.lines.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AppError(400, `Line item #${idx + 1} must be an object.`, 'VALIDATION_ERROR');
    }
    const item = entry as Record<string, unknown>;
    const unified_product_id =
      item.unified_product_id !== undefined &&
      item.unified_product_id !== null &&
      String(item.unified_product_id).trim() !== ''
        ? validateProductId(item.unified_product_id, `lines[${idx}].unified_product_id`)
        : undefined;

    const product_name = cleanText(item.product_name, `lines[${idx}].product_name`, 160, true);
    const department =
      cleanText(item.department ?? 'General Groceries', `lines[${idx}].department`, 50, false) ||
      'General Groceries';
    const unit_of_measure =
      cleanText(item.unit_of_measure ?? 'Unit', `lines[${idx}].unit_of_measure`, 30, false) ||
      'Unit';
    const qty = Math.round(
      validateBoundedNumber(item.qty, `lines[${idx}].qty`, 0, 1000, { exclusiveMin: true }) * 1000
    ) / 1000;
    const unit_price_lkr = Math.round(
      validateBoundedNumber(item.unit_price_lkr, `lines[${idx}].unit_price_lkr`, 0, 500_000) * 100
    ) / 100;
    const lineGross = Math.round(qty * unit_price_lkr * 100) / 100;
    const discount_amount_lkr = Math.round(
      validateBoundedNumber(
        item.discount_amount_lkr ?? 0,
        `lines[${idx}].discount_amount_lkr`,
        0,
        lineGross
      ) * 100
    ) / 100;

    return {
      unified_product_id,
      product_name,
      department,
      unit_of_measure,
      qty,
      unit_price_lkr,
      discount_amount_lkr,
    };
  });

  return {
    receipt_id,
    transaction_date,
    transaction_time,
    store_brand,
    outlet_location,
    payment_method,
    lines,
  };
}

export interface ValidatedVoidReceiptInput {
  receipt_id: string;
  confirm: true;
  reason?: string;
}

export function validateVoidReceiptPayload(body: unknown): ValidatedVoidReceiptInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const raw = body as Record<string, unknown>;
  const receipt_id = validateReceiptId(raw.receipt_id);
  if (raw.confirm !== true) {
    throw new AppError(
      400,
      'Explicit confirmation (`confirm: true`) is required to void a receipt.',
      'CONFIRMATION_REQUIRED'
    );
  }
  const reason = cleanText(raw.reason, 'reason', 200, false);
  return {
    receipt_id,
    confirm: true,
    ...(reason ? { reason } : {}),
  };
}

export interface ValidatedDashboardOptions {
  productsLimit: number;
  productsOffset: number;
  receiptsLimit: number;
  receiptsOffset: number;
  transactionsLimit: number;
  transactionsOffset: number;
  includeTransactions: boolean;
  includeSkus: boolean;
}

export function parseDashboardQuery(searchParams: URLSearchParams): ValidatedDashboardOptions {
  const parseBoundedParam = (name: string, def: number, min: number, max: number): number => {
    const raw = searchParams.get(name);
    if (raw === null || raw === '') return def;
    return validateBoundedNumber(raw, name, min, max, { integer: true });
  };

  const includeTransactions = searchParams.get('includeTransactions') !== 'false';
  const includeSkus = searchParams.get('includeSkus') !== 'false';

  return {
    productsLimit: parseBoundedParam('productsLimit', 650, 1, 1000),
    productsOffset: parseBoundedParam('productsOffset', 0, 0, 100_000),
    receiptsLimit: parseBoundedParam('receiptsLimit', 250, 1, 500),
    receiptsOffset: parseBoundedParam('receiptsOffset', 0, 0, 100_000),
    transactionsLimit: includeTransactions
      ? parseBoundedParam('transactionsLimit', 2500, 1, 5000)
      : 0,
    transactionsOffset: parseBoundedParam('transactionsOffset', 0, 0, 500_000),
    includeTransactions,
    includeSkus,
  };
}

export interface ValidatedAiPromptInput {
  prompt: string;
  model?: string;
  mode: 'raw' | 'chat' | 'parse_receipt' | 'update_utilization' | 'optimize_trip';
}

const ALLOWED_AI_MODES = new Set([
  'raw',
  'chat',
  'parse_receipt',
  'update_utilization',
  'optimize_trip',
]);

export function validateAiPromptPayload(body: unknown): ValidatedAiPromptInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const raw = body as Record<string, unknown>;
  const prompt = cleanText(raw.prompt, 'prompt', 16_000, true);
  const model = cleanText(raw.model, 'model', 80, false) || undefined;
  const modeRaw = cleanText(raw.mode ?? 'chat', 'mode', 40, false) || 'chat';
  if (!ALLOWED_AI_MODES.has(modeRaw)) {
    throw new AppError(400, 'Invalid AI mode specified.', 'VALIDATION_ERROR');
  }
  return {
    prompt,
    model,
    mode: modeRaw as ValidatedAiPromptInput['mode'],
  };
}
