import { useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Cpu,
  ExternalLink,
  FileText,
  RefreshCw,
  Send,
  Sparkles,
  Wand2,
  Zap,
} from 'lucide-react';
import type {
  AiUtilizationAction,
  PantryUtilizationItem,
  RefillLineInput,
  StoreSavingsRow,
  UnifiedProduct,
} from '../types/db';
import {
  buildGroundedContext,
  buildReceiptParsePrompt,
  callGroqApi,
  DEFAULT_CLIENT_GROQ_MODEL,
  extractJsonFromText,
  localParseUtilizationCommand,
  type ParsedReceiptPayload,
} from '../lib/groq';

interface Props {
  pantryItems: PantryUtilizationItem[];
  products: UnifiedProduct[];
  storeSavings: StoreSavingsRow[];
  onApplyUtilization: (uid: string, pct: number) => void;
  onOpenRefill: (
    lines: RefillLineInput[],
    store: 'Keells Super' | 'Glomark',
    receiptId?: string,
    date?: string
  ) => void;
  onToast: (msg: string, tone?: 'ok' | 'err') => void;
}

type CopilotMode = 'utilization' | 'receipt' | 'chat';

export function GroqCopilotView({
  pantryItems,
  products,
  storeSavings,
  onApplyUtilization,
  onOpenRefill,
  onToast,
}: Props) {
  const [mode, setMode] = useState<CopilotMode>('utilization');
  const [model, setModel] = useState(DEFAULT_CLIENT_GROQ_MODEL);
  const [loading, setLoading] = useState(false);
  const [quotaWarning, setQuotaWarning] = useState<string | null>(null);

  const [usageInput, setUsageInput] = useState('');
  const [usageResult, setUsageResult] = useState<{
    source: 'groq' | 'local';
    summary: string;
    actions: AiUtilizationAction[];
  } | null>(null);

  const [receiptText, setReceiptText] = useState('');
  const [parsedReceipt, setParsedReceipt] = useState<ParsedReceiptPayload | null>(null);

  const [chatInput, setChatInput] = useState('');
  const [chatHistory, setChatHistory] = useState<
    Array<{ role: 'user' | 'assistant'; text: string; model?: string }>
  >([]);

  const runUsageAutomation = async (forceLocal = false) => {
    const q = usageInput.trim();
    if (!q) return;
    setLoading(true);
    setQuotaWarning(null);

    if (forceLocal) {
      const local = localParseUtilizationCommand(q, products, pantryItems);
      setUsageResult({ source: 'local', ...local });
      setLoading(false);
      return;
    }

    const catalogList = products.slice(0, 90).map((p) => ({
      id: p.unified_product_id,
      name: p.unified_product_name,
    }));

    const res = await callGroqApi({
      model,
      mode: 'update_utilization',
      prompt: `CATALOG: ${JSON.stringify(catalogList)}\n\nUSER UPDATE: "${q}"\n\nNote: 100 = completely finished/empty, 50 = half used, 0 = freshly refilled.`,
    });

    if (res.ok) {
      const parsed = extractJsonFromText<{ summary: string; actions: AiUtilizationAction[] }>(
        res.text
      );
      if (parsed && Array.isArray(parsed.actions)) {
        setUsageResult({ source: 'groq', summary: parsed.summary, actions: parsed.actions });
      } else {
        const local = localParseUtilizationCommand(q, products, pantryItems);
        setUsageResult({ source: 'local', ...local });
      }
    } else {
      if (res.isQuotaError) {
        setQuotaWarning(res.error || 'Groq rate limit reached.');
      } else {
        onToast(res.error || 'Groq request failed', 'err');
      }
      const local = localParseUtilizationCommand(q, products, pantryItems);
      setUsageResult({ source: 'local', ...local });
    }
    setLoading(false);
  };

  const handleApplyUsageActions = () => {
    if (!usageResult || usageResult.actions.length === 0) return;

    const refillLines: RefillLineInput[] = [];
    let utilUpdates = 0;

    for (const act of usageResult.actions) {
      if (!act.unified_product_id) continue;
      if (act.type === 'refill') {
        const prod = products.find((p) => p.unified_product_id === act.unified_product_id);
        if (prod) {
          refillLines.push({
            unified_product_id: prod.unified_product_id,
            product_name: prod.unified_product_name,
            department: prod.department,
            unit_of_measure: prod.unit_of_measure || 'Unit',
            qty: act.qty || 1,
            unit_price_lkr: prod.latest_unit_price,
            discount_amount_lkr: 0,
          });
        }
      } else {
        onApplyUtilization(act.unified_product_id, act.utilization_pct);
        utilUpdates += 1;
      }
    }

    if (utilUpdates > 0) {
      onToast(`Updated progressive utilization for ${utilUpdates} pantry item(s)!`);
    }
    if (refillLines.length > 0) {
      onOpenRefill(refillLines, 'Keells Super');
    }
    setUsageResult(null);
    setUsageInput('');
  };

  const runReceiptParser = async () => {
    const raw = receiptText.trim();
    if (!raw) return;
    setLoading(true);
    setQuotaWarning(null);

    const { prompt } = buildReceiptParsePrompt(raw, products);
    const res = await callGroqApi({ model, mode: 'parse_receipt', prompt });

    if (!res.ok) {
      if (res.isQuotaError) setQuotaWarning(res.error || 'Groq rate limit reached.');
      else onToast(res.error || 'Receipt parse failed', 'err');
      setLoading(false);
      return;
    }

    const parsed = extractJsonFromText<ParsedReceiptPayload>(res.text);
    if (!parsed || !Array.isArray(parsed.lines) || parsed.lines.length === 0) {
      onToast('Groq responded, but no receipt lines could be extracted. Try pasting clearer text.', 'err');
    } else {
      setParsedReceipt(parsed);
      onToast(`Parsed ${parsed.lines.length} receipt items with Groq!`);
    }
    setLoading(false);
  };

  const runGroundedChat = async (customPrompt?: string) => {
    const q = (customPrompt ?? chatInput).trim();
    if (!q) return;
    setChatInput('');
    setChatHistory((prev) => [...prev, { role: 'user', text: q }]);
    setLoading(true);
    setQuotaWarning(null);

    const context = buildGroundedContext(pantryItems, storeSavings);
    const res = await callGroqApi({
      model,
      mode: 'chat',
      prompt: `LIVE_PANTRY_CONTEXT:\n${context}\n\nUSER QUESTION:\n${q}`,
    });

    if (res.ok) {
      setChatHistory((prev) => [
        ...prev,
        { role: 'assistant', text: res.text, model: res.model },
      ]);
    } else {
      if (res.isQuotaError) setQuotaWarning(res.error || 'Groq rate limit reached.');
      setChatHistory((prev) => [
        ...prev,
        { role: 'assistant', text: `⚠️ ${res.error || 'Groq call failed.'}` },
      ]);
    }
    setLoading(false);
  };

  return (
    <div className="space-y-5 pb-16">
      {/* Header Banner */}
      <div className="rounded-3xl border border-slate-900 bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950 p-6 text-white shadow-sm">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[11px] font-bold text-emerald-300">
              <Sparkles className="h-3 w-3" />
              Connected to Server API: /api/ai (Neon Postgres + Groq)
            </div>
            <h2 className="text-xl font-extrabold tracking-tight">
              Groq Shopping List Automation
            </h2>
            <p className="text-xs text-slate-300 max-w-xl">
              Automate progressive utilization updates in plain English, auto-parse Keells/Glomark receipts to refill stock, and optimize your store split with Groq.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <label className="text-[11px] font-semibold text-slate-400">Model</label>
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="rounded-xl border border-slate-700 bg-slate-800/90 px-3 py-1.5 font-mono text-xs text-white focus:border-emerald-400 focus:outline-none"
            >
              <option value="openai/gpt-oss-120b">openai/gpt-oss-120b</option>
              <option value="openai/gpt-oss-20b">openai/gpt-oss-20b</option>
              <option value="qwen/qwen3.8-27b">qwen/qwen3.8-27b</option>
              <option value="qwen/qwen3.6-27b">qwen/qwen3.6-27b</option>
            </select>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="mt-5 flex flex-wrap gap-2">
          {(
            [
              ['utilization', 'Natural-Language Usage Update', Wand2],
              ['receipt', 'Receipt Auto-Parser & Refill', FileText],
              ['chat', 'Smart Trip Optimizer & Chat', Bot],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              onClick={() => setMode(key)}
              className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
                mode === key
                  ? 'bg-emerald-500 text-slate-950 shadow-xs'
                  : 'bg-white/10 text-slate-200 hover:bg-white/15'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Quota Warning if Groq 429 triggers */}
      {quotaWarning && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="text-xs text-amber-950">
              <strong className="font-bold">Groq API Rate Limit / Quota Reached (HTTP 429)</strong>
              <p className="mt-0.5 text-amber-900/90">
                Your <code className="font-mono">/api/ai</code> endpoint connected cleanly, but Groq returned a rate-limit error. Check your <code className="font-mono">GROQ_API_KEY</code> limits in Groq Console. (For Usage Updates, the built-in Local NLP Parser automatically handled your command!)
              </p>
            </div>
          </div>
          <a
            href="https://console.groq.com/keys"
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-800"
          >
            Open Groq Console
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      )}

      {/* MODE 1: PROGRESSIVE UTILIZATION AUTOMATION */}
      {mode === 'utilization' && (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs space-y-4">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Update Pantry Utilization or Refill in Plain English
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Tell Groq what you used or bought — it maps items to your catalog and updates sliders or pre-fills a Refill receipt.
            </p>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {[
              'We finished Ambewela fresh milk and half the brown sugar is gone',
              'Running low on carrots and garlic, refill 1 sandwich bread',
              'Used 75% of Kotmale cheese and finished potatoes',
            ].map((sample) => (
              <button
                key={sample}
                onClick={() => setUsageInput(sample)}
                className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-[11px] font-medium text-slate-600 hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-900 cursor-pointer"
              >
                “{sample}”
              </button>
            ))}
          </div>

          <textarea
            rows={3}
            value={usageInput}
            onChange={(e) => setUsageInput(e.target.value)}
            placeholder="e.g. Finished the Ambewela milk, half the sugar is left, and bought 2 sandwich breads…"
            className="w-full rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none"
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => runUsageAutomation(false)}
              disabled={loading || !usageInput.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-2xs hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {loading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              Parse with Groq
            </button>
            <button
              onClick={() => runUsageAutomation(true)}
              disabled={loading || !usageInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Cpu className="h-3.5 w-3.5 text-slate-500" />
              Instant Local NLP (Zero API Cost)
            </button>
          </div>

          {usageResult && (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-emerald-950 flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  {usageResult.summary}
                </span>
                <span className="rounded-full bg-white px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-emerald-800 border border-emerald-200">
                  {usageResult.source === 'groq' ? 'Groq AI' : 'Local NLP'}
                </span>
              </div>

              {usageResult.actions.length > 0 && (
                <>
                  <div className="space-y-1.5">
                    {usageResult.actions.map((a, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between rounded-xl bg-white border border-emerald-100 px-3 py-2 text-xs"
                      >
                        <div>
                          <span className="font-bold text-slate-900">{a.product_name}</span>
                          <span className="ml-2 font-mono text-[11px] text-slate-400">
                            {a.unified_product_id}
                          </span>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-bold ${
                            a.type === 'refill'
                              ? 'bg-emerald-100 text-emerald-800'
                              : a.utilization_pct >= 95
                                ? 'bg-rose-100 text-rose-700'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {a.type === 'refill'
                            ? `Refill (qty ${a.qty || 1} → 0% used)`
                            : `Set ${a.utilization_pct}% used`}
                        </span>
                      </div>
                    ))}
                  </div>

                  <button
                    onClick={handleApplyUsageActions}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800 cursor-pointer"
                  >
                    <Zap className="h-3.5 w-3.5 text-emerald-400" />
                    Apply All Updates to Pantry
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* MODE 2: RECEIPT AUTO-PARSER */}
      {mode === 'receipt' && (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs space-y-4">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Paste Keells / Glomark Receipt Text → Auto-Refill Pantry
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Groq extracts bill details, prices, discounts, and maps every line item to your Neon Postgres <code className="font-mono">UNI-XXXX</code> catalog.
            </p>
          </div>

          <textarea
            rows={7}
            value={receiptText}
            onChange={(e) => setReceiptText(e.target.value)}
            placeholder="Paste raw receipt text here (e.g. Keells Super Kandy 2, AMBEWELA FRESH MILK 1L 2 x 580.00 = 1160.00, SANDWICH BREAD 750G 1 x 440.00…)"
            className="w-full rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none"
          />

          <div className="flex items-center gap-2">
            <button
              onClick={runReceiptParser}
              disabled={loading || !receiptText.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {loading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              Parse Receipt with Groq
            </button>

            {parsedReceipt && parsedReceipt.lines && (
              <button
                onClick={() =>
                  onOpenRefill(
                    parsedReceipt.lines!,
                    parsedReceipt.store_brand === 'Glomark' ? 'Glomark' : 'Keells Super',
                    parsedReceipt.receipt_id,
                    parsedReceipt.transaction_date
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-800 cursor-pointer"
              >
                <Zap className="h-3.5 w-3.5 text-emerald-400" />
                Review &amp; Refill {parsedReceipt.lines.length} Items
              </button>
            )}
          </div>
        </div>
      )}

      {/* MODE 3: SMART CHAT & TRIP OPTIMIZER */}
      {mode === 'chat' && (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-2xs space-y-4">
          <div className="flex flex-wrap gap-2">
            {[
              'Optimize my current due items between Glomark (15.7% promo) and Keells Super',
              'Build an essentials shopping basket under LKR 5,000 from my depleted items',
              'Suggest 3 quick Sri Lankan dinners using my currently stocked pantry items',
            ].map((q) => (
              <button
                key={q}
                onClick={() => runGroundedChat(q)}
                disabled={loading}
                className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-left text-xs font-medium text-slate-700 hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-950 cursor-pointer"
              >
                {q}
              </button>
            ))}
          </div>

          <div className="min-h-[220px] max-h-[420px] overflow-y-auto rounded-2xl border border-slate-100 bg-slate-50/70 p-4 space-y-3">
            {chatHistory.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-10 text-center text-slate-400">
                <Bot className="h-8 w-8 mb-2 text-emerald-600/60" />
                <p className="text-xs font-semibold text-slate-600">
                  Ask Groq anything about your live pantry &amp; shopping list
                </p>
                <p className="text-[11px] mt-0.5">
                  Automatically grounded in your {pantryItems.length} tracked staples &amp; store discount rates.
                </p>
              </div>
            ) : (
              chatHistory.map((m, i) => (
                <div
                  key={i}
                  className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                      m.role === 'user'
                        ? 'bg-slate-900 text-white'
                        : 'bg-white border border-slate-200 text-slate-800 shadow-2xs'
                    }`}
                  >
                    {m.text}
                  </div>
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              runGroundedChat();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              placeholder="Ask Groq to plan a trip, budget, or meal plan…"
              className="flex-1 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading || !chatInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {loading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Send
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
