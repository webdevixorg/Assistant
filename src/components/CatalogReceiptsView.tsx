import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Package,
  Pin,
  Plus,
  ReceiptText,
  Search,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  ItemizedTransaction,
  ReceiptHeader,
  RefillLineInput,
  UnifiedProduct,
} from '../types/db';
import { formatLkr, formatShortDate, getDeptBadgeClass } from '../lib/format';

interface Props {
  products: UnifiedProduct[];
  receipts: ReceiptHeader[];
  transactions: ItemizedTransaction[];
  pinnedIds: Set<string>;
  onTogglePin: (uid: string) => void;
  onQuickRefill: (lines: RefillLineInput[], store: 'Keells Super' | 'Glomark') => void;
  onVoidReceipt: (receiptId: string) => Promise<void>;
}

export function CatalogReceiptsView({
  products,
  receipts,
  transactions,
  pinnedIds,
  onTogglePin,
  onQuickRefill,
  onVoidReceipt,
}: Props) {
  const [subTab, setSubTab] = useState<'catalog' | 'receipts'>('catalog');
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('ALL');
  const [expandedReceipt, setExpandedReceipt] = useState<string | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);

  const departments = useMemo(
    () => Array.from(new Set(products.map((p) => p.department))).sort(),
    [products]
  );

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products
      .filter((p) => !['UNI-0016', 'UNI-0010', 'UNI-0034'].includes(p.unified_product_id))
      .filter((p) => {
        if (dept !== 'ALL' && p.department !== dept) return false;
        if (
          q &&
          !p.unified_product_name.toLowerCase().includes(q) &&
          !p.unified_product_id.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .slice(0, 120);
  }, [products, search, dept]);

  const txnsByReceipt = useMemo(() => {
    const m = new Map<string, ItemizedTransaction[]>();
    for (const t of transactions) {
      const arr = m.get(t.receipt_id) ?? [];
      arr.push(t);
      m.set(t.receipt_id, arr);
    }
    return m;
  }, [transactions]);

  const filteredReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return receipts.filter((r) => {
      if (!q) return true;
      return (
        r.receipt_id.toLowerCase().includes(q) ||
        r.store_brand.toLowerCase().includes(q) ||
        r.outlet_location.toLowerCase().includes(q) ||
        r.transaction_date.includes(q)
      );
    });
  }, [receipts, search]);

  return (
    <div className="space-y-4 pb-16">
      {/* Sub-tabs & Search */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-3.5 shadow-2xs flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setSubTab('catalog')}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
              subTab === 'catalog'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80'
            }`}
          >
            <Package className="h-3.5 w-3.5" />
            Product Catalog ({products.length})
          </button>
          <button
            onClick={() => setSubTab('receipts')}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
              subTab === 'receipts'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80'
            }`}
          >
            <ReceiptText className="h-3.5 w-3.5" />
            Receipts Ledger ({receipts.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={subTab === 'catalog' ? 'Search 590 products…' : 'Search bill no, date, store…'}
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
            />
          </div>

          {subTab === 'catalog' ? (
            <select
              value={dept}
              onChange={(e) => setDept(e.target.value)}
              className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-medium text-slate-700 focus:border-emerald-500 focus:bg-white focus:outline-none"
            >
              <option value="ALL">All Departments</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          ) : (
            <button
              onClick={() =>
                onQuickRefill(
                  [
                    {
                      product_name: '',
                      department: 'General Groceries',
                      unit_of_measure: 'Unit',
                      qty: 1,
                      unit_price_lkr: 0,
                      discount_amount_lkr: 0,
                    },
                  ],
                  'Keells Super'
                )
              }
              className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              Log Receipt
            </button>
          )}
        </div>
      </div>

      {/* CATALOG VIEW */}
      {subTab === 'catalog' && (
        <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="py-3 pl-4 pr-3">Product</th>
                  <th className="py-3 px-2">Department</th>
                  <th className="py-3 px-2 text-right">Trips</th>
                  <th className="py-3 px-2 text-right">Cycle</th>
                  <th className="py-3 px-2 text-right">Latest Price</th>
                  <th className="py-3 pl-2 pr-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredProducts.map((p) => {
                  const pinned = pinnedIds.has(p.unified_product_id);
                  return (
                    <tr key={p.unified_product_id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pl-4 pr-3">
                        <div className="font-bold text-slate-900">{p.unified_product_name}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {p.unified_product_id} • {p.stores_sold}
                        </div>
                      </td>
                      <td className="py-2.5 px-2">
                        <span
                          className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-medium ${getDeptBadgeClass(
                            p.department
                          )}`}
                        >
                          {p.department}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-700">
                        {p.purchase_count}×
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-500">
                        {p.avg_interval_days ? `${Math.round(p.avg_interval_days)}d` : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                        <span className="font-bold text-slate-900">{formatLkr(p.latest_unit_price)}</span>
                        <span className="block text-[10px] text-slate-400">
                          {formatLkr(p.min_unit_price)}–{formatLkr(p.max_unit_price)}
                        </span>
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            onClick={() => onTogglePin(p.unified_product_id)}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-semibold transition cursor-pointer ${
                              pinned
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
                            }`}
                            title="Pin to Progressive Utilization Tracker"
                          >
                            <Pin className="h-3 w-3" />
                            {pinned ? 'Tracked' : 'Track'}
                          </button>
                          <button
                            onClick={() =>
                              onQuickRefill(
                                [
                                  {
                                    unified_product_id: p.unified_product_id,
                                    product_name: p.unified_product_name,
                                    department: p.department,
                                    unit_of_measure: p.unit_of_measure || 'Unit',
                                    qty: 1,
                                    unit_price_lkr: p.latest_unit_price,
                                    discount_amount_lkr: 0,
                                  },
                                ],
                                p.latest_purchase_store === 'Glomark' ? 'Glomark' : 'Keells Super'
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 cursor-pointer"
                          >
                            <Zap className="h-3 w-3" />
                            Refill
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* RECEIPTS LEDGER VIEW */}
      {subTab === 'receipts' && (
        <div className="space-y-2">
          {filteredReceipts.slice(0, 60).map((r) => {
            const open = expandedReceipt === r.receipt_id;
            const lines = txnsByReceipt.get(r.receipt_id) ?? [];
            return (
              <div
                key={r.receipt_id}
                className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xs"
              >
                <button
                  onClick={() => setExpandedReceipt(open ? null : r.receipt_id)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50/80 cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-slate-900">{r.outlet_location}</span>
                      <span className="font-mono text-[11px] text-slate-400">#{r.receipt_id}</span>
                      {r.discount_amount > 0 && (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 tabular-nums">
                          Saved {formatLkr(r.discount_amount)}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      {formatShortDate(r.transaction_date)} • {r.payment_method || 'Card'}
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-sm font-extrabold text-slate-900 tabular-nums">
                      {formatLkr(r.net_paid)}
                    </span>
                    {open ? (
                      <ChevronUp className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    )}
                  </div>
                </button>

                {open && (
                  <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-3 space-y-2.5">
                    {lines.length === 0 ? (
                      <p className="text-xs text-slate-500">
                        No itemized lines recorded for this receipt.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {lines.map((l) => (
                          <div
                            key={l.line_id}
                            className="flex items-center justify-between text-xs py-1 border-b border-slate-200/60 last:border-0"
                          >
                            <span className="text-slate-800 font-medium truncate pr-3">
                              {l.product_name}
                            </span>
                            <span className="font-mono text-slate-600 tabular-nums shrink-0">
                              {l.qty} × {formatLkr(l.unit_price_lkr)} ={' '}
                              <strong className="text-slate-900">{formatLkr(l.net_amount_lkr)}</strong>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex justify-end pt-1">
                      <button
                        onClick={async () => {
                          if (!confirm(`Void receipt #${r.receipt_id} from Neon Postgres?`)) return;
                          setVoidingId(r.receipt_id);
                          try {
                            await onVoidReceipt(r.receipt_id);
                          } finally {
                            setVoidingId(null);
                          }
                        }}
                        disabled={voidingId === r.receipt_id}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                        {voidingId === r.receipt_id ? 'Voiding…' : 'Void Receipt'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
