import { useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Droplets,
  Flame,
  Minus,
  PackageCheck,
  Plus,
  RotateCcw,
  Search,
  ShoppingBasket,
  Sparkles,
  Store,
  Zap,
} from 'lucide-react';
import type { PantryUtilizationItem, RefillLineInput } from '../types/db';
import { formatLkr, formatShortDate, getDeptBadgeClass } from '../lib/format';

interface Props {
  items: PantryUtilizationItem[];
  onSetUtilization: (uid: string, pct: number | null) => void;
  onOpenRefill: (lines: RefillLineInput[], defaultStore: 'Keells Super' | 'Glomark') => void;
  onQuickAiCommand: () => void;
}

export function PantryListView({
  items,
  onSetUtilization,
  onOpenRefill,
  onQuickAiCommand,
}: Props) {
  const [tab, setTab] = useState<'ALL' | 'BUY_NOW' | 'BUY_SOON' | 'STOCKED'>('ALL');
  const [deptFilter, setDeptFilter] = useState('ALL');
  const [storeFilter, setStoreFilter] = useState('ALL');
  const [search, setSearch] = useState('');

  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});
  const [qtyOverrides, setQtyOverrides] = useState<Record<string, number>>({});

  const counts = useMemo(() => {
    let buyNow = 0;
    let buySoon = 0;
    let stocked = 0;
    for (const i of items) {
      if (i.effective_status === 'BUY_NOW') buyNow += 1;
      else if (i.effective_status === 'BUY_SOON') buySoon += 1;
      else stocked += 1;
    }
    return { buyNow, buySoon, stocked };
  }, [items]);

  const departments = useMemo(
    () => Array.from(new Set(items.map((i) => i.department))).sort(),
    [items]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (tab !== 'ALL' && item.effective_status !== tab) return false;
      if (deptFilter !== 'ALL' && item.department !== deptFilter) return false;
      if (storeFilter !== 'ALL' && item.latest_purchase_store !== storeFilter) return false;
      if (
        q &&
        !item.unified_product_name.toLowerCase().includes(q) &&
        !item.department.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [items, tab, deptFilter, storeFilter, search]);

  const getQty = (item: PantryUtilizationItem) =>
    qtyOverrides[item.unified_product_id] ?? item.recommended_qty;

  const adjustQty = (item: PantryUtilizationItem, delta: number) => {
    const isFrac = item.unit_of_measure === 'Kg' || item.recommended_qty < 1;
    const step = isFrac ? 0.25 : 1;
    const cur = getQty(item);
    const next = Math.max(step, Math.round((cur + delta * step) * 100) / 100);
    setQtyOverrides((prev) => ({ ...prev, [item.unified_product_id]: next }));
  };

  const toggleChecked = (uid: string) => {
    setCheckedIds((prev) => ({ ...prev, [uid]: !prev[uid] }));
  };

  const { checkedCount, checkedTotal } = useMemo(() => {
    let c = 0;
    let total = 0;
    for (const item of items) {
      if (checkedIds[item.unified_product_id]) {
        c += 1;
        total += getQty(item) * item.latest_unit_price;
      }
    }
    return { checkedCount: c, checkedTotal: total };
  }, [items, checkedIds, qtyOverrides]);

  const handleSingleRefill = (item: PantryUtilizationItem) => {
    const store = item.latest_purchase_store === 'Glomark' ? 'Glomark' : 'Keells Super';
    onOpenRefill(
      [
        {
          unified_product_id: item.unified_product_id,
          product_name: item.unified_product_name,
          department: item.department,
          unit_of_measure: item.unit_of_measure || 'Unit',
          qty: getQty(item),
          unit_price_lkr: item.latest_unit_price,
          discount_amount_lkr: 0,
        },
      ],
      store
    );
  };

  const handleBasketRefill = () => {
    const lines: RefillLineInput[] = [];
    let glm = 0;
    let kls = 0;
    for (const item of items) {
      if (!checkedIds[item.unified_product_id]) continue;
      if (item.latest_purchase_store === 'Glomark') glm += 1;
      else kls += 1;
      lines.push({
        unified_product_id: item.unified_product_id,
        product_name: item.unified_product_name,
        department: item.department,
        unit_of_measure: item.unit_of_measure || 'Unit',
        qty: getQty(item),
        unit_price_lkr: item.latest_unit_price,
        discount_amount_lkr: 0,
      });
    }
    if (lines.length === 0) return;
    onOpenRefill(lines, glm > kls ? 'Glomark' : 'Keells Super');
    setCheckedIds({});
  };

  const meterColor = (pct: number) => {
    if (pct >= 95) return { bar: '#e11d48', track: '#ffe4e6', text: 'text-rose-700', bg: 'bg-rose-50 border-rose-200' };
    if (pct >= 70) return { bar: '#d97706', track: '#fef3c7', text: 'text-amber-800', bg: 'bg-amber-50 border-amber-200' };
    return { bar: '#059669', track: '#d1fae5', text: 'text-emerald-800', bg: 'bg-emerald-50 border-emerald-200' };
  };

  return (
    <div className="space-y-5 pb-28">
      {/* Top KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          onClick={() => setTab('BUY_NOW')}
          className={`text-left rounded-2xl border p-4 transition cursor-pointer ${
            tab === 'BUY_NOW'
              ? 'border-rose-400 bg-rose-50/90 ring-2 ring-rose-200'
              : 'border-slate-200/90 bg-white hover:border-rose-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Depleted / Buy Now</span>
            <Flame className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-extrabold text-slate-900 tabular-nums">{counts.buyNow}</span>
            <span className="text-xs font-semibold text-rose-600">95–100% used</span>
          </div>
        </button>

        <button
          onClick={() => setTab('BUY_SOON')}
          className={`text-left rounded-2xl border p-4 transition cursor-pointer ${
            tab === 'BUY_SOON'
              ? 'border-amber-400 bg-amber-50/90 ring-2 ring-amber-200'
              : 'border-slate-200/90 bg-white hover:border-amber-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Running Low</span>
            <Clock className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-extrabold text-slate-900 tabular-nums">{counts.buySoon}</span>
            <span className="text-xs font-semibold text-amber-700">70–94% used</span>
          </div>
        </button>

        <button
          onClick={() => setTab('STOCKED')}
          className={`text-left rounded-2xl border p-4 transition cursor-pointer ${
            tab === 'STOCKED'
              ? 'border-emerald-400 bg-emerald-50/90 ring-2 ring-emerald-200'
              : 'border-slate-200/90 bg-white hover:border-emerald-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Stocked Pantry</span>
            <PackageCheck className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-extrabold text-slate-900 tabular-nums">{counts.stocked}</span>
            <span className="text-xs font-semibold text-emerald-700">0–69% used</span>
          </div>
        </button>

        <div className="rounded-2xl border border-slate-900 bg-slate-900 p-4 text-white">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
            <span>Refill Basket ({checkedCount})</span>
            <ShoppingBasket className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="text-xl sm:text-2xl font-extrabold text-emerald-400 tabular-nums">
              {formatLkr(checkedTotal)}
            </span>
            <button
              onClick={onQuickAiCommand}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-bold text-emerald-300 hover:bg-emerald-500/30 cursor-pointer"
            >
              <Sparkles className="h-3 w-3" />
              AI Update
            </button>
          </div>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-3.5 shadow-2xs flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['ALL', `All Active (${items.length})`],
              ['BUY_NOW', `Buy Now (${counts.buyNow})`],
              ['BUY_SOON', `Running Low (${counts.buySoon})`],
              ['STOCKED', `Stocked (${counts.stocked})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                tab === key
                  ? 'bg-slate-900 text-white shadow-2xs'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[180px] sm:w-52">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter items…"
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none"
            />
          </div>

          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-medium text-slate-700 focus:border-emerald-500 focus:bg-white focus:outline-none"
          >
            <option value="ALL">All Departments</option>
            {departments.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <select
            value={storeFilter}
            onChange={(e) => setStoreFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-medium text-slate-700 focus:border-emerald-500 focus:bg-white focus:outline-none"
          >
            <option value="ALL">All Stores</option>
            <option value="Keells Super">Keells Super</option>
            <option value="Glomark">Glomark</option>
          </select>
        </div>
      </div>

      {/* Progressive Utilization Cards */}
      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white py-12 text-center">
          <p className="text-sm font-semibold text-slate-700">No items in this view.</p>
          <p className="mt-1 text-xs text-slate-500">
            Adjust filters or pin/refill items from the full Catalog tab.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {filtered.map((item) => {
            const pct = item.effective_utilization_pct;
            const remainingPct = 100 - pct;
            const colors = meterColor(pct);
            const checked = !!checkedIds[item.unified_product_id];
            const qty = getQty(item);

            return (
              <div
                key={item.unified_product_id}
                className={`rounded-2xl border p-4 transition-all ${
                  checked
                    ? 'border-emerald-400 bg-emerald-50/40 shadow-xs'
                    : 'border-slate-200/90 bg-white hover:border-slate-300 shadow-2xs'
                }`}
              >
                {/* Header Row */}
                <div className="flex items-start gap-3">
                  <button
                    onClick={() => toggleChecked(item.unified_product_id)}
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border transition cursor-pointer ${
                      checked
                        ? 'border-emerald-600 bg-emerald-600 text-white'
                        : 'border-slate-300 bg-white hover:border-emerald-500'
                    }`}
                    aria-label={`Select ${item.unified_product_name} for basket`}
                  >
                    {checked && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                  </button>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-bold text-slate-900 leading-snug">
                        {item.unified_product_name}
                      </h3>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide tabular-nums ${colors.bg} ${colors.text}`}
                      >
                        {pct >= 95 ? 'Depleted' : pct >= 70 ? 'Low' : `${remainingPct}% Left`}
                      </span>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${getDeptBadgeClass(
                          item.department
                        )}`}
                      >
                        {item.department}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        <Store className="h-3 w-3 text-slate-400" />
                        {item.latest_purchase_store}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">
                        {item.cycle_days}d cycle • {item.purchase_count}× bought
                      </span>
                    </div>
                  </div>
                </div>

                {/* Progressive Utilization Slider & Quick Steps */}
                <div className="mt-3.5 rounded-xl bg-slate-50/90 border border-slate-100 p-3">
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700">
                      <Droplets className="h-3.5 w-3.5 text-slate-400" />
                      Utilization:{' '}
                      <span className={`font-mono font-bold tabular-nums ${colors.text}`}>
                        {pct}% used
                      </span>
                      {item.is_manual_override && (
                        <button
                          onClick={() => onSetUtilization(item.unified_product_id, null)}
                          className="ml-1 inline-flex items-center gap-0.5 rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-300/70 cursor-pointer"
                          title="Reset to automatic cycle calculation"
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          Auto ({item.auto_utilization_pct}%)
                        </button>
                      )}
                    </span>

                    <span className="text-[11px] text-slate-500 tabular-nums">
                      {pct >= 95
                        ? `Last: ${formatShortDate(item.last_purchased)}`
                        : `~${item.days_remaining}d left`}
                    </span>
                  </div>

                  {/* Interactive Range Slider */}
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={pct}
                    onChange={(e) =>
                      onSetUtilization(item.unified_product_id, Number(e.target.value))
                    }
                    className="utilization-slider w-full"
                    style={{
                      background: `linear-gradient(to right, ${colors.bar} 0%, ${colors.bar} ${pct}%, ${colors.track} ${pct}%, ${colors.track} 100%)`,
                      borderRadius: '9999px',
                      height: '8px',
                    }}
                    aria-label={`Progressive utilization for ${item.unified_product_name}`}
                  />

                  {/* Progressive Consumption Quick Buttons */}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() =>
                          onSetUtilization(item.unified_product_id, Math.min(100, pct + 10))
                        }
                        disabled={pct >= 100}
                        className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        +10% Used
                      </button>
                      <button
                        onClick={() =>
                          onSetUtilization(item.unified_product_id, Math.min(100, pct + 25))
                        }
                        disabled={pct >= 100}
                        className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        +25% Used
                      </button>
                      <button
                        onClick={() => onSetUtilization(item.unified_product_id, 100)}
                        disabled={pct >= 100}
                        className="rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-40 cursor-pointer"
                      >
                        Empty
                      </button>
                    </div>

                    <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                      @ {formatLkr(item.latest_unit_price)}
                    </span>
                  </div>
                </div>

                {/* Refill & Quantity Footer */}
                <div className="mt-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => adjustQty(item, -1)}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 cursor-pointer"
                      aria-label="Decrease refill quantity"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <span className="min-w-[3.5rem] text-center font-mono text-xs font-bold text-slate-800 tabular-nums">
                      {Number.isInteger(qty) ? qty : qty.toFixed(2)}{' '}
                      <span className="font-sans font-normal text-slate-400">
                        {item.unit_of_measure && item.unit_of_measure !== 'Unit'
                          ? item.unit_of_measure
                          : 'u'}
                      </span>
                    </span>
                    <button
                      onClick={() => adjustQty(item, 1)}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 cursor-pointer"
                      aria-label="Increase refill quantity"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <span className="text-sm font-extrabold text-slate-900 tabular-nums">
                      {formatLkr(qty * item.latest_unit_price)}
                    </span>
                    <button
                      onClick={() => handleSingleRefill(item)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white shadow-2xs transition hover:bg-emerald-700 cursor-pointer"
                    >
                      <Zap className="h-3.5 w-3.5" />
                      Refill
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Floating Basket Refill Bar */}
      {checkedCount > 0 && (
        <div className="fixed bottom-4 left-1/2 z-30 w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 rounded-2xl border border-slate-800 bg-slate-900/95 px-4 py-3 text-white shadow-xl backdrop-blur-md">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400">
                <ShoppingBasket className="h-5 w-5" />
              </div>
              <div>
                <div className="text-xs text-slate-300">
                  <strong className="text-white">{checkedCount}</strong> item
                  {checkedCount === 1 ? '' : 's'} ready to refill
                </div>
                <div className="text-base font-extrabold text-emerald-400 tabular-nums">
                  {formatLkr(checkedTotal)}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => setCheckedIds({})}
                className="rounded-xl px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                Clear
              </button>
              <button
                onClick={handleBasketRefill}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 cursor-pointer"
              >
                <Zap className="h-4 w-4" />
                Refill Basket &amp; Reset to 0%
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
