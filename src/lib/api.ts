import type {
  DashboardData,
  ItemizedTransaction,
  PantryUtilizationItem,
  RefillReceiptInput,
  UnifiedProduct,
  UtilizationOverride,
} from '../types/db';

const SYSTEM_UIDS = new Set(['UNI-0016', 'UNI-0010', 'UNI-0034']);

export interface AuthSessionState {
  configured: boolean;
  authenticated: boolean;
  actor?: string;
}

export class AuthRequiredError extends Error {
  constructor(message = 'Authentication required') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

export async function checkAuthSession(): Promise<AuthSessionState> {
  const res = await fetch('/api/auth/session', { credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed checking session (HTTP ${res.status})`);
  }
  return {
    configured: Boolean(data.configured),
    authenticated: Boolean(data.authenticated),
    actor: typeof data.actor === 'string' ? data.actor : undefined,
  };
}

export async function loginWithPasscode(passcode: string): Promise<void> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Sign-in failed (HTTP ${res.status})`);
  }
}

export async function logoutSession(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
  });
}

export async function loadLiveDashboardData(): Promise<DashboardData> {
  const res = await fetch('/api/dashboard', { credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw new AuthRequiredError(data.error || 'Authentication required');
  }
  if (!res.ok) {
    throw new Error(data.error || `Failed to load dashboard (HTTP ${res.status})`);
  }
  return data as DashboardData;
}

/**
 * Computes progressive utilization (0–100%+) for every active household staple,
 * blending historical consumption cycles with any manual user utilization updates.
 */
export function buildPantryUtilizationList(
  products: UnifiedProduct[],
  transactions: ItemizedTransaction[],
  overrides: Record<string, UtilizationOverride>,
  pinnedIds: Set<string>
): PantryUtilizationItem[] {
  const lastDateByUid = new Map<string, string>();
  for (const t of transactions) {
    const prev = lastDateByUid.get(t.unified_product_id);
    if (!prev || t.transaction_date > prev) {
      lastDateByUid.set(t.unified_product_id, t.transaction_date);
    }
  }

  const nowMs = Date.now();
  const list: PantryUtilizationItem[] = [];

  for (const u of products) {
    if (SYSTEM_UIDS.has(u.unified_product_id)) continue;

    const lastPurchased = lastDateByUid.get(u.unified_product_id);
    const hasOverride = u.unified_product_id in overrides;
    const isPinned = pinnedIds.has(u.unified_product_id);

    if (!lastPurchased && !hasOverride && !isPinned) continue;

    const lastMs = lastPurchased
      ? new Date(`${lastPurchased}T00:00:00Z`).getTime()
      : nowMs;
    const daysSinceLast = Math.max(0, Math.floor((nowMs - lastMs) / 86_400_000));
    const cycle = u.avg_interval_days && u.avg_interval_days > 0 ? u.avg_interval_days : 30;

    if (!hasOverride && !isPinned) {
      if (u.purchase_count <= 1) continue;
      if (u.purchase_count === 2 && daysSinceLast > 180) continue;
      if (daysSinceLast > Math.max(120, 2.5 * cycle)) continue;
    }

    const autoRatio = cycle > 0 ? daysSinceLast / cycle : 0;
    const autoUtilPct = Math.min(100, Math.max(0, Math.round(autoRatio * 100)));

    const manual = overrides[u.unified_product_id];
    const effectiveUtilPct = manual
      ? Math.min(100, Math.max(0, Math.round(manual.manual_utilization_pct)))
      : autoUtilPct;

    const effectiveRatio = manual
      ? Math.round((effectiveUtilPct / 100) * 100) / 100
      : Math.round(autoRatio * 100) / 100;

    const daysRemaining = Math.max(0, Math.round(cycle * (1 - effectiveUtilPct / 100)));

    let effectiveStatus: 'BUY_NOW' | 'BUY_SOON' | 'STOCKED';
    if (effectiveUtilPct >= 95) effectiveStatus = 'BUY_NOW';
    else if (effectiveUtilPct >= 70) effectiveStatus = 'BUY_SOON';
    else effectiveStatus = 'STOCKED';

    const avgQty =
      u.purchase_count > 0
        ? Math.round((u.total_qty_purchased / u.purchase_count) * 100) / 100
        : 1;
    const recommendedQty = avgQty < 1 ? avgQty : Math.max(1, Math.round(avgQty));

    list.push({
      unified_product_id: u.unified_product_id,
      unified_product_name: u.unified_product_name,
      department: u.department,
      unit_of_measure: u.unit_of_measure,
      purchase_count: u.purchase_count,
      cycle_days: Math.round(cycle),
      last_purchased: lastPurchased ?? new Date().toISOString().slice(0, 10),
      days_since_last: daysSinceLast,
      auto_utilization_pct: autoUtilPct,
      effective_utilization_pct: effectiveUtilPct,
      is_manual_override: !!manual,
      due_ratio: effectiveRatio,
      days_remaining: daysRemaining,
      effective_status: effectiveStatus,
      recommended_qty: recommendedQty,
      latest_unit_price: u.latest_unit_price,
      latest_purchase_store: u.latest_purchase_store,
      velocity_tier: u.velocity_tier,
    });
  }

  const statusRank = { BUY_NOW: 1, BUY_SOON: 2, STOCKED: 3 };
  list.sort((a, b) => {
    if (statusRank[a.effective_status] !== statusRank[b.effective_status]) {
      return statusRank[a.effective_status] - statusRank[b.effective_status];
    }
    if (b.effective_utilization_pct !== a.effective_utilization_pct) {
      return b.effective_utilization_pct - a.effective_utilization_pct;
    }
    return b.purchase_count - a.purchase_count;
  });

  return list;
}

export async function syncUtilizationOverride(
  uid: string,
  pct: number | null,
  note?: string
): Promise<void> {
  const res = await fetch('/api/utilization', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unified_product_id: uid,
      manual_utilization_pct: pct,
      note,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to sync utilization to Neon');
  }
}

export async function logRefillReceipt(input: RefillReceiptInput): Promise<void> {
  const res = await fetch('/api/refill', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed logging refill (HTTP ${res.status})`);
  }
}

export async function voidReceiptById(receiptId: string): Promise<void> {
  const res = await fetch('/api/void-receipt', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ receipt_id: receiptId, confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed voiding receipt (HTTP ${res.status})`);
  }
}
