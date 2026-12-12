export function formatLkr(amount: number, decimals = 0): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `LKR ${safe.toLocaleString('en-LK', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function formatShortDate(iso: string): string {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nowTimeStr(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export const DEPARTMENT_COLORS: Record<string, string> = {
  'Dairy & Eggs': 'bg-sky-50 text-sky-800 border-sky-200/80',
  'Fresh Produce': 'bg-emerald-50 text-emerald-800 border-emerald-200/80',
  'Pantry & Staples': 'bg-amber-50 text-amber-800 border-amber-200/80',
  'Bakery & Biscuits': 'bg-orange-50 text-orange-800 border-orange-200/80',
  'Meat & Seafood': 'bg-rose-50 text-rose-800 border-rose-200/80',
  'Personal Care & Baby': 'bg-violet-50 text-violet-800 border-violet-200/80',
  'Household & Cleaning': 'bg-cyan-50 text-cyan-800 border-cyan-200/80',
  'Beverages': 'bg-indigo-50 text-indigo-800 border-indigo-200/80',
  'Snacks & Confectionery': 'bg-pink-50 text-pink-800 border-pink-200/80',
  'General Groceries': 'bg-slate-100 text-slate-700 border-slate-200',
  'Fees & Adjustments': 'bg-zinc-100 text-zinc-600 border-zinc-200',
};

export function getDeptBadgeClass(dept: string): string {
  return DEPARTMENT_COLORS[dept] ?? 'bg-slate-100 text-slate-700 border-slate-200';
}
