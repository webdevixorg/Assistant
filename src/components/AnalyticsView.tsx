import { useMemo, useState } from 'react';
import {
  BadgePercent,
  CalendarRange,
  Receipt,
  Store,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import type {
  DepartmentForecastRow,
  ItemizedTransaction,
  ReceiptHeader,
  StoreSavingsRow,
  UnifiedProduct,
} from '../types/db';
import { formatLkr } from '../lib/format';

interface Props {
  receipts: ReceiptHeader[];
  transactions: ItemizedTransaction[];
  products: UnifiedProduct[];
  storeSavings: StoreSavingsRow[];
  departmentForecast: DepartmentForecastRow[];
}

export function AnalyticsView({
  receipts,
  transactions,
  products,
  storeSavings,
  departmentForecast,
}: Props) {
  const [range, setRange] = useState<'12M' | '24M' | 'YEARLY'>('12M');

  const kpis = useMemo(() => {
    const gross = receipts.reduce((s, r) => s + r.gross_amount, 0);
    const savings = receipts.reduce((s, r) => s + r.discount_amount, 0);
    const net = receipts.reduce((s, r) => s + r.net_paid, 0);
    const forecast30d = departmentForecast.reduce((s, d) => s + d.total_forecast_lkr, 0);
    const avgBasket = receipts.length > 0 ? net / receipts.length : 0;
    const discPct = gross > 0 ? (savings * 100) / gross : 0;
    return { gross, savings, net, forecast30d, avgBasket, discPct };
  }, [receipts, departmentForecast]);

  const series = useMemo(() => {
    const map = new Map<string, { label: string; net: number; savings: number; visits: number }>();
    for (const r of receipts) {
      const key = range === 'YEARLY' ? r.transaction_date.slice(0, 4) : r.transaction_date.slice(0, 7);
      const cur = map.get(key) ?? { label: key, net: 0, savings: 0, visits: 0 };
      cur.net += r.net_paid;
      cur.savings += r.discount_amount;
      cur.visits += 1;
      map.set(key, cur);
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
    if (range === '12M') return sorted.slice(-12);
    if (range === '24M') return sorted.slice(-24);
    return sorted;
  }, [receipts, range]);

  const maxBar = useMemo(() => Math.max(1, ...series.map((s) => s.net)), [series]);

  const activeDepts = useMemo(
    () => departmentForecast.filter((d) => d.department !== 'Fees & Adjustments'),
    [departmentForecast]
  );
  const maxDept = useMemo(
    () => Math.max(1, ...activeDepts.map((d) => d.total_forecast_lkr)),
    [activeDepts]
  );

  return (
    <div className="space-y-5 pb-16">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Lifetime Net Spend</span>
            <Wallet className="h-4 w-4 text-slate-400" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
            {formatLkr(kpis.net)}
          </div>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">Gross: {formatLkr(kpis.gross)}</p>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-800">
            <span>Promotional Savings</span>
            <BadgePercent className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-emerald-950 tabular-nums">
            {formatLkr(kpis.savings)}
          </div>
          <p className="mt-1 text-xs font-semibold text-emerald-700 tabular-nums">
            {kpis.discPct.toFixed(2)}% lifetime discount rate
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>30-Day Spend Forecast</span>
            <TrendingUp className="h-4 w-4 text-sky-600" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
            {formatLkr(kpis.forecast30d)}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Across {products.length} unified products
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Avg Basket Size</span>
            <Receipt className="h-4 w-4 text-slate-400" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
            {formatLkr(kpis.avgBasket)}
          </div>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {receipts.length} receipts • {transactions.length} synced lines
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="lg:col-span-8 rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-5">
            <div>
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <CalendarRange className="h-4 w-4 text-emerald-600" />
                Grocery Spend Timeline
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">Net spend per month/year (hover for details)</p>
            </div>
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
              {(['12M', '24M', 'YEARLY'] as const).map((r) => (
                <button
                  key={r}
                  onClick={() => setRange(r)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer ${
                    range === r ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {r === 'YEARLY' ? 'Yearly' : r}
                </button>
              ))}
            </div>
          </div>

          <div className="flex h-56 items-end gap-1.5 sm:gap-2.5 pt-4">
            {series.map((bar) => {
              const hPct = Math.max(4, Math.round((bar.net / maxBar) * 100));
              return (
                <div
                  key={bar.label}
                  className="group relative flex flex-1 flex-col items-center h-full justify-end"
                >
                  <div className="pointer-events-none absolute -top-11 z-10 hidden whitespace-nowrap rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11px] text-white shadow-lg group-hover:block">
                    <div className="font-bold">{bar.label}</div>
                    <div className="tabular-nums text-emerald-300">
                      {formatLkr(bar.net)} ({bar.visits} trips)
                    </div>
                  </div>
                  <div
                    className="w-full max-w-[44px] rounded-t-lg bg-emerald-600/90 transition-all group-hover:bg-emerald-500"
                    style={{ height: `${hPct}%` }}
                  />
                  <span className="mt-2 text-[10px] font-mono text-slate-500 truncate max-w-full">
                    {range === 'YEARLY' ? bar.label : bar.label.slice(2)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-4 rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Store className="h-4 w-4 text-emerald-600" />
            Glomark vs. Keells Super
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">Effective discount rate by chain</p>

          <div className="mt-4 space-y-3">
            {storeSavings.map((s) => {
              const isGlomark = s.store_brand === 'Glomark';
              const avg = s.total_visits > 0 ? s.total_net_paid / s.total_visits : 0;
              return (
                <div
                  key={s.store_brand}
                  className={`rounded-xl border p-3.5 ${
                    isGlomark ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200 bg-slate-50/60'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-slate-900">{s.store_brand}</span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-bold tabular-nums ${
                        isGlomark ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {s.effective_discount_pct.toFixed(2)}% off
                    </span>
                  </div>
                  <div className="mt-2.5 grid grid-cols-2 gap-2 text-xs tabular-nums">
                    <div>
                      <span className="text-slate-500 block">Net Paid</span>
                      <strong className="text-slate-900">{formatLkr(s.total_net_paid)}</strong>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Saved</span>
                      <strong className="text-emerald-700">{formatLkr(s.total_savings)}</strong>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Trips</span>
                      <strong className="text-slate-800">{s.total_visits}</strong>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Avg Basket</span>
                      <strong className="text-slate-800">{formatLkr(avg)}</strong>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Department 30-day Forecast */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs">
        <h3 className="text-sm font-bold text-slate-900">Department 30-Day Spend Forecast</h3>
        <p className="text-xs text-slate-500 mt-0.5">Projected monthly run-rate vs. lifetime historical spend</p>
        <div className="mt-4 grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {activeDepts.map((d) => {
            const pct = Math.max(3, Math.round((d.total_forecast_lkr / maxDept) * 100));
            return (
              <div key={d.department}>
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-slate-800">{d.department}</span>
                  <div className="tabular-nums">
                    <span className="font-bold text-slate-900">{formatLkr(d.total_forecast_lkr)}/mo</span>
                    <span className="ml-1.5 text-[11px] text-slate-400">
                      ({formatLkr(d.historical_net_spend_lkr)})
                    </span>
                  </div>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div className="h-full rounded-full bg-emerald-600/85" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
