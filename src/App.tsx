import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  Database,
  Droplets,
  Lock,
  LogOut,
  Package,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type {
  DashboardData,
  RefillLineInput,
  RefillReceiptInput,
  UtilizationOverride,
} from './types/db';
import {
  AuthRequiredError,
  buildPantryUtilizationList,
  loadLiveDashboardData,
  logRefillReceipt,
  loginWithPasscode,
  logoutSession,
  syncUtilizationOverride,
  voidReceiptById,
} from './lib/api';
import { PantryListView } from './components/PantryListView';
import { GroqCopilotView } from './components/GroqCopilotView';
import { AnalyticsView } from './components/AnalyticsView';
import { CatalogReceiptsView } from './components/CatalogReceiptsView';
import { RefillModal } from './components/RefillModal';

type NavTab = 'pantry' | 'ai' | 'analytics' | 'catalog';

const STORAGE_OVERRIDES = 'pantrypulse_util_overrides_v1';
const STORAGE_PINNED = 'pantrypulse_pinned_v1';

export function App() {
  const [tab, setTab] = useState<NavTab>('pantry');
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'err' } | null>(null);

  const [localOverrides, setLocalOverrides] = useState<Record<string, UtilizationOverride>>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_OVERRIDES) || '{}');
    } catch {
      return {};
    }
  });

  const [pinnedArr, setPinnedArr] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_PINNED) || '[]');
    } catch {
      return [];
    }
  });

  const [refillModal, setRefillModal] = useState<{
    lines: RefillLineInput[];
    store: 'Keells Super' | 'Glomark';
    receiptId?: string;
    date?: string;
  } | null>(null);

  const showToast = useCallback((msg: string, tone: 'ok' | 'err' = 'ok') => {
    setToast({ msg, tone });
    setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev));
    }, 4000);
  }, []);

  const refreshData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const live = await loadLiveDashboardData();
      setAuthRequired(false);
      setData(live);
      if (Object.keys(live.remoteOverrides).length > 0) {
        setLocalOverrides((prev) => ({ ...prev, ...live.remoteOverrides }));
      }
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        setAuthRequired(true);
        setData(null);
      } else {
        setError(err instanceof Error ? err.message : 'Failed loading Neon Postgres data');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const handleLogin = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!passcode.trim()) return;
      setAuthSubmitting(true);
      setAuthError(null);
      try {
        await loginWithPasscode(passcode);
        setPasscode('');
        setAuthRequired(false);
        await refreshData();
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Sign-in failed');
      } finally {
        setAuthSubmitting(false);
      }
    },
    [passcode, refreshData]
  );

  const handleLogout = useCallback(async () => {
    await logoutSession();
    setData(null);
    setAuthRequired(true);
  }, []);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_OVERRIDES, JSON.stringify(localOverrides));
    } catch {
      // ignore
    }
  }, [localOverrides]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PINNED, JSON.stringify(pinnedArr));
    } catch {
      // ignore
    }
  }, [pinnedArr]);

  const pinnedSet = useMemo(() => new Set(pinnedArr), [pinnedArr]);

  const pantryItems = useMemo(() => {
    if (!data) return [];
    return buildPantryUtilizationList(
      data.products,
      data.transactions,
      localOverrides,
      pinnedSet
    );
  }, [data, localOverrides, pinnedSet]);

  const handleSetUtilization = useCallback((uid: string, pct: number | null) => {
    setLocalOverrides((prev) => {
      const next = { ...prev };
      if (pct === null) {
        delete next[uid];
      } else {
        next[uid] = {
          manual_utilization_pct: pct,
          updated_at: new Date().toISOString(),
        };
      }
      return next;
    });
    syncUtilizationOverride(uid, pct).catch((err) => {
      showToast(err instanceof Error ? err.message : 'Failed syncing utilization', 'err');
    });
  }, [showToast]);

  const handleTogglePin = useCallback((uid: string) => {
    setPinnedArr((prev) =>
      prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid]
    );
  }, []);

  const handleConfirmRefill = useCallback(
    async (receipt: RefillReceiptInput) => {
      if (!data) return;
      await logRefillReceipt(receipt);

      // Reset local overrides for refilled items -> 0% used
      setLocalOverrides((prev) => {
        const next = { ...prev };
        for (const l of receipt.lines) {
          if (l.unified_product_id) delete next[l.unified_product_id];
        }
        return next;
      });

      showToast(
        `Refilled ${receipt.lines.length} item(s) into Neon Postgres & reset utilization to 0%!`
      );
      await refreshData();
    },
    [data, refreshData, showToast]
  );

  const handleVoidReceipt = useCallback(
    async (receiptId: string) => {
      await voidReceiptById(receiptId);
      showToast(`Voided receipt #${receiptId} and refreshed rollups.`);
      await refreshData();
    },
    [refreshData, showToast]
  );

  const urgentCount = useMemo(
    () => pantryItems.filter((i) => i.effective_status === 'BUY_NOW').length,
    [pantryItems]
  );

  if (authRequired) {
    return (
      <div className="min-h-screen bg-[#F6F6F3] flex items-center justify-center p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-3xl border border-slate-200 bg-white p-6 shadow-sm space-y-4"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white">
              <Lock className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-extrabold text-slate-950">PantryPulse</h1>
              <p className="text-xs text-slate-500">Sign in to access your pantry & receipts</p>
            </div>
          </div>

          {authError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800">
              {authError}
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Access Passcode
            </label>
            <input
              type="password"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Enter server passcode"
              autoComplete="current-password"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={authSubmitting || !passcode.trim()}
            className="w-full rounded-xl bg-emerald-600 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-60 cursor-pointer"
          >
            {authSubmitting ? 'Signing in…' : 'Sign In'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F6F6F3] text-slate-900">
      {/* Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-xs">
              <Droplets className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-extrabold tracking-tight text-slate-950 leading-none">
                PantryPulse
              </h1>
              <p className="mt-0.5 text-[11px] font-medium text-slate-500">
                Progressive Utilization • Refill • Groq AI
              </p>
            </div>
          </div>

          {/* Nav Tabs */}
          <nav className="flex items-center gap-1 rounded-2xl bg-slate-100 p-1">
            {(
              [
                ['pantry', 'Shopping & Usage', Droplets, urgentCount],
                ['ai', 'Groq AI', Sparkles, 0],
                ['analytics', 'Analytics', BarChart3, 0],
                ['catalog', 'Catalog & Receipts', Package, 0],
              ] as const
            ).map(([key, label, Icon, badge]) => (
              <button
                key={key}
                onClick={() => setTab(key)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                  tab === key
                    ? 'bg-white text-slate-950 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${
                    tab === key && key === 'ai' ? 'text-emerald-600' : ''
                  }`}
                />
                <span className="hidden sm:inline">{label}</span>
                <span className="sm:hidden">{label.split(' ')[0]}</span>
                {badge > 0 && (
                  <span className="rounded-full bg-rose-500 px-1.5 py-0.2 text-[10px] font-extrabold text-white tabular-nums">
                    {badge}
                  </span>
                )}
              </button>
            ))}
          </nav>

          {/* Live Status Pill */}
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800">
              <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
              <Database className="h-3 w-3" />
              Live Neon Postgres
            </span>
            <button
              onClick={refreshData}
              disabled={loading}
              className="rounded-xl border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
              title="Refresh from Neon Postgres"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={handleLogout}
              className="rounded-xl border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
              title="Sign Out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {error && (
          <div className="mb-5 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-medium text-rose-800">
            {error}
          </div>
        )}

        {loading && !data ? (
          <div className="flex flex-col items-center justify-center py-24 text-slate-400">
            <RefreshCw className="h-7 w-7 animate-spin text-emerald-600 mb-3" />
            <p className="text-sm font-semibold text-slate-600">
              Loading live pantry data from Neon Postgres…
            </p>
          </div>
        ) : data ? (
          <>
            {tab === 'pantry' && (
              <PantryListView
                items={pantryItems}
                onSetUtilization={handleSetUtilization}
                onOpenRefill={(lines, store) => setRefillModal({ lines, store })}
                onQuickAiCommand={() => setTab('ai')}
              />
            )}

            {tab === 'ai' && (
              <GroqCopilotView
                pantryItems={pantryItems}
                products={data.products}
                storeSavings={data.storeSavings}
                onApplyUtilization={(uid, pct) => handleSetUtilization(uid, pct)}
                onOpenRefill={(lines, store, receiptId, date) =>
                  setRefillModal({ lines, store, receiptId, date })
                }
                onToast={showToast}
              />
            )}

            {tab === 'analytics' && (
              <AnalyticsView
                receipts={data.receipts}
                transactions={data.transactions}
                products={data.products}
                storeSavings={data.storeSavings}
                departmentForecast={data.departmentForecast}
              />
            )}

            {tab === 'catalog' && (
              <CatalogReceiptsView
                products={data.products}
                receipts={data.receipts}
                transactions={data.transactions}
                pinnedIds={pinnedSet}
                onTogglePin={handleTogglePin}
                onQuickRefill={(lines, store) => setRefillModal({ lines, store })}
                onVoidReceipt={handleVoidReceipt}
              />
            )}
          </>
        ) : null}
      </main>

      {/* Refill Modal */}
      {refillModal && data && (
        <RefillModal
          initialLines={refillModal.lines}
          initialStore={refillModal.store}
          initialReceiptId={refillModal.receiptId}
          initialDate={refillModal.date}
          products={data.products}
          onClose={() => setRefillModal(null)}
          onConfirm={handleConfirmRefill}
        />
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed right-4 top-20 z-50 flex items-center gap-2 rounded-2xl border border-slate-800 bg-slate-900 px-4 py-3 text-xs font-semibold text-white shadow-xl">
          <CheckCircle2
            className={`h-4 w-4 shrink-0 ${
              toast.tone === 'err' ? 'text-rose-400' : 'text-emerald-400'
            }`}
          />
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
}
export default App;
