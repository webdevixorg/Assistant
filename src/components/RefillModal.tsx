import { useState } from 'react';
import { Plus, RefreshCw, Trash2, X, Zap } from 'lucide-react';
import type { RefillLineInput, RefillReceiptInput, UnifiedProduct } from '../types/db';
import { formatLkr, nowTimeStr, todayIsoDate } from '../lib/format';

interface Props {
  initialLines: RefillLineInput[];
  initialStore: 'Keells Super' | 'Glomark';
  initialReceiptId?: string;
  initialDate?: string;
  products: UnifiedProduct[];
  onClose: () => void;
  onConfirm: (receipt: RefillReceiptInput) => Promise<void>;
}

const OUTLETS: Record<'Keells Super' | 'Glomark', string[]> = {
  'Keells Super': ['Keells - Kandy 2', 'Keells - Kandy', 'Keells - Katugasthota'],
  Glomark: ['Glomark - Kandy MCC'],
};

export function RefillModal({
  initialLines,
  initialStore,
  initialReceiptId,
  initialDate,
  products,
  onClose,
  onConfirm,
}: Props) {
  const [storeBrand, setStoreBrand] = useState<'Keells Super' | 'Glomark'>(initialStore);
  const [outlet, setOutlet] = useState(OUTLETS[initialStore][0]);
  const [receiptId, setReceiptId] = useState(
    initialReceiptId || `RFL-${Date.now().toString().slice(-6)}`
  );
  const [txDate, setTxDate] = useState(initialDate || todayIsoDate());
  const [paymentMethod, setPaymentMethod] = useState('Credit Card');
  const [lines, setLines] = useState<RefillLineInput[]>(initialLines);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleStoreChange = (next: 'Keells Super' | 'Glomark') => {
    setStoreBrand(next);
    setOutlet(OUTLETS[next][0]);
  };

  const updateLine = (idx: number, patch: Partial<RefillLineInput>) => {
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  };

  const removeLine = (idx: number) => {
    setLines((prev) => prev.filter((_, i) => i !== idx));
  };

  const addBlankLine = () => {
    setLines((prev) => [
      ...prev,
      {
        product_name: '',
        department: 'General Groceries',
        unit_of_measure: 'Unit',
        qty: 1,
        unit_price_lkr: 0,
        discount_amount_lkr: 0,
      },
    ]);
  };

  const gross = lines.reduce((s, l) => s + l.qty * l.unit_price_lkr, 0);
  const disc = lines.reduce((s, l) => s + l.discount_amount_lkr, 0);
  const net = Math.max(0, gross - disc);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const valid = lines.filter((l) => l.product_name.trim() && l.qty > 0);
    if (valid.length === 0) {
      setError('Add at least one item to refill.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await onConfirm({
        receipt_id: receiptId.trim() || `RFL-${Date.now().toString().slice(-6)}`,
        transaction_date: txDate,
        transaction_time: nowTimeStr(),
        store_brand: storeBrand,
        outlet_location: outlet,
        payment_method: paymentMethod,
        lines: valid,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving refill');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
              <Zap className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-extrabold text-slate-900">
                Confirm Pantry Refill
              </h2>
              <p className="text-xs text-slate-500">
                Logs receipt to Neon Postgres, refreshes cycles, and resets utilization to 0%
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-xl p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
                {error}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Store
                </label>
                <select
                  value={storeBrand}
                  onChange={(e) => handleStoreChange(e.target.value as 'Keells Super' | 'Glomark')}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-semibold text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
                >
                  <option value="Keells Super">Keells Super</option>
                  <option value="Glomark">Glomark</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Outlet
                </label>
                <select
                  value={outlet}
                  onChange={(e) => setOutlet(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-medium text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
                >
                  {OUTLETS[storeBrand].map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Date
                </label>
                <input
                  type="date"
                  value={txDate}
                  onChange={(e) => setTxDate(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-medium text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Bill / Ref No.
                </label>
                <input
                  type="text"
                  value={receiptId}
                  onChange={(e) => setReceiptId(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                Payment Method
              </label>
              <input
                type="text"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
              />
            </div>

            {/* Items */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  Items to Refill ({lines.length})
                </h3>
                <button
                  type="button"
                  onClick={addBlankLine}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Item
                </button>
              </div>

              <datalist id="catalog-product-list">
                {products.map((p) => (
                  <option key={p.unified_product_id} value={p.unified_product_name} />
                ))}
              </datalist>

              <div className="space-y-2">
                {lines.map((line, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-12 items-center gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-2.5"
                  >
                    <div className="col-span-12 sm:col-span-5">
                      <input
                        list="catalog-product-list"
                        value={line.product_name}
                        onChange={(e) => {
                          const val = e.target.value;
                          const matched = products.find(
                            (p) => p.unified_product_name.toLowerCase() === val.toLowerCase()
                          );
                          if (matched) {
                            updateLine(idx, {
                              unified_product_id: matched.unified_product_id,
                              product_name: matched.unified_product_name,
                              department: matched.department,
                              unit_of_measure: matched.unit_of_measure || 'Unit',
                              unit_price_lkr: matched.latest_unit_price,
                            });
                          } else {
                            updateLine(idx, { product_name: val, unified_product_id: undefined });
                          }
                        }}
                        placeholder="Product name…"
                        className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:border-emerald-500 focus:outline-none"
                      />
                    </div>
                    <div className="col-span-4 sm:col-span-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={line.qty}
                        onChange={(e) => updateLine(idx, { qty: Number(e.target.value) || 0 })}
                        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-xs text-slate-900 tabular-nums focus:border-emerald-500 focus:outline-none"
                        title="Quantity"
                      />
                    </div>
                    <div className="col-span-4 sm:col-span-2">
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        value={line.unit_price_lkr}
                        onChange={(e) =>
                          updateLine(idx, { unit_price_lkr: Number(e.target.value) || 0 })
                        }
                        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-xs text-slate-900 tabular-nums focus:border-emerald-500 focus:outline-none"
                        title="Unit Price (LKR)"
                      />
                    </div>
                    <div className="col-span-3 sm:col-span-2">
                      <input
                        type="number"
                        step="1"
                        min="0"
                        value={line.discount_amount_lkr}
                        onChange={(e) =>
                          updateLine(idx, { discount_amount_lkr: Number(e.target.value) || 0 })
                        }
                        placeholder="Disc."
                        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-xs text-emerald-700 tabular-nums focus:border-emerald-500 focus:outline-none"
                        title="Discount (LKR)"
                      />
                    </div>
                    <div className="col-span-1 flex justify-end">
                      <button
                        type="button"
                        onClick={() => removeLine(idx)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Footer Summary */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/80 px-6 py-4">
            <div className="flex items-center gap-4 text-xs tabular-nums">
              <div>
                <span className="text-slate-400 block">Gross</span>
                <strong className="text-slate-700">{formatLkr(gross)}</strong>
              </div>
              {disc > 0 && (
                <div>
                  <span className="text-emerald-600 block">Discount</span>
                  <strong className="text-emerald-700">−{formatLkr(disc)}</strong>
                </div>
              )}
              <div>
                <span className="text-slate-500 block font-semibold">Net Total</span>
                <strong className="text-base font-extrabold text-slate-950">
                  {formatLkr(net)}
                </strong>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-emerald-700 disabled:opacity-60 cursor-pointer"
              >
                {saving ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
                {saving ? 'Saving to Neon…' : 'Confirm Refill'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
