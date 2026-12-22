import { useState } from 'react';
import { Check, Layers, Loader2, Play, SlidersHorizontal } from 'lucide-react';
import {
  optimizeBacktestStrategy,
  runPortfolioBacktest,
  runWalkForwardBacktest,
} from '../utils/backtester';
import { formatPrice, formatTimeUk, formatUsdt } from '../utils/clientApi';
import {
  sanitizeStrategyGeometry,
  TIMEFRAME_STRATEGY_PROFILES,
  validateStrategyGeometry,
  type TimeframeStrategyProfile,
} from '../utils/paperTrading';
import type {
  BacktestOptimizationRow,
  BacktestResult,
  BotConfig,
  Candle,
  MarketMode,
  PortfolioBacktestResult,
  Timeframe,
} from '../utils/types';

interface BacktestViewProps {
  config: BotConfig;
  watchlist: string[];
  selectedSymbol: string;
  lastResult?: BacktestResult | null;
  onResultReady: (res: BacktestResult) => void;
  onApplyConfig?: (patch: Partial<BotConfig>) => void;
}

function buildEquityCurvePath(pts: Array<{ time: number; equity: number }>): string {
  if (pts.length < 2) return '';
  const W = 760;
  const H = 180;
  const minEq = Math.min(...pts.map((p) => p.equity));
  const maxEq = Math.max(...pts.map((p) => p.equity));
  const span = maxEq - minEq || 1;
  return pts
    .map((p, i) => {
      const x = (i / (pts.length - 1)) * W;
      const y = 16 + ((maxEq - p.equity) / span) * (H - 32);
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
}

function exitReasonLabel(reason: string): string {
  switch (reason) {
    case 'TP1_PARTIAL':
      return 'TP1 (50%)';
    case 'TP2':
      return 'TP2 (Фініш)';
    case 'STOP_LOSS':
      return 'Stop-Loss / Трейлінг';
    case 'LIQUIDATION':
      return 'Ліквідація';
    default:
      return 'Вручну';
  }
}

export function BacktestView({
  config,
  watchlist,
  selectedSymbol,
  lastResult = null,
  onResultReady,
  onApplyConfig,
}: BacktestViewProps) {
  const [symbol, setSymbol] = useState(selectedSymbol || watchlist[0] || 'BTCUSDT');
  const [marketMode, setMarketMode] = useState<MarketMode>(config.marketMode);
  const [timeframe, setTimeframe] = useState<Timeframe>(config.timeframe);
  const [minConfidence, setMinConfidence] = useState(config.minConfidence);
  const [leverage, setLeverage] = useState(config.leverage);
  const [historyDepth, setHistoryDepth] = useState<number>(1500);
  const [partialTp1, setPartialTp1] = useState<boolean>(config.partialTp1Enabled !== false);
  const [atrTrailing, setAtrTrailing] = useState<boolean>(config.atrTrailingEnabled !== false);
  const [mtfStrictGate, setMtfStrictGate] = useState<boolean>(config.mtfStrictGate === true);
  const [earlyBreakeven15mClose, setEarlyBreakeven15mClose] = useState<boolean>(
    config.earlyBreakeven15mCloseEnabled === true,
  );
  const [slAtrMult, setSlAtrMult] = useState<number>(config.slAtrMult ?? 1.5);
  const [tp1AtrMult, setTp1AtrMult] = useState<number>(config.tp1AtrMult ?? 2.1);
  const [tp2AtrMult, setTp2AtrMult] = useState<number>(config.tp2AtrMult ?? 3.6);
  const [atrTrailingMult, setAtrTrailingMult] = useState<number>(config.atrTrailingMult ?? 1.5);

  const [running, setRunning] = useState(false);
  const [optimizing, setOptimizing] = useState(false);
  const [portfolioRunning, setPortfolioRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [result, setResult] = useState<BacktestResult | null>(lastResult);
  const [optRows, setOptRows] = useState<BacktestOptimizationRow[]>([]);
  const [appliedOptId, setAppliedOptId] = useState<string | null>(null);
  const [portfolioResult, setPortfolioResult] = useState<PortfolioBacktestResult | null>(null);

  const activeResult = result ?? lastResult;

  const geomValidation = validateStrategyGeometry({
    slAtrMult,
    tp1AtrMult,
    tp2AtrMult,
    atrTrailingMult,
  });

  const buildEvalConfig = (): BotConfig => {
    const safe = sanitizeStrategyGeometry({
      slAtrMult,
      tp1AtrMult,
      tp2AtrMult,
      atrTrailingMult,
    });
    return {
      ...config,
      marketMode,
      timeframe,
      minConfidence,
      leverage: marketMode === 'spot' ? 1 : leverage,
      partialTp1Enabled: partialTp1,
      atrTrailingEnabled: atrTrailing,
      mtfStrictGate,
      earlyBreakeven15mCloseEnabled: earlyBreakeven15mClose,
      slAtrMult: safe.slAtrMult,
      tp1AtrMult: safe.tp1AtrMult,
      tp2AtrMult: safe.tp2AtrMult,
      atrTrailingMult: safe.atrTrailingMult,
    };
  };

  const applyTimeframeProfile = (profile: TimeframeStrategyProfile) => {
    setTimeframe(profile.timeframe);
    if (profile.patch.minConfidence !== undefined) setMinConfidence(profile.patch.minConfidence);
    if (profile.patch.slAtrMult !== undefined) setSlAtrMult(profile.patch.slAtrMult);
    if (profile.patch.tp1AtrMult !== undefined) setTp1AtrMult(profile.patch.tp1AtrMult);
    if (profile.patch.tp2AtrMult !== undefined) setTp2AtrMult(profile.patch.tp2AtrMult);
    if (profile.patch.atrTrailingMult !== undefined) setAtrTrailingMult(profile.patch.atrTrailingMult);
    setPartialTp1(profile.patch.partialTp1Enabled !== false);
    setAtrTrailing(profile.patch.atrTrailingEnabled !== false);
    setMtfStrictGate(profile.patch.mtfStrictGate === true);
    setEarlyBreakeven15mClose(profile.patch.earlyBreakeven15mCloseEnabled === true);
    setAppliedOptId(null);
  };

  const handleGeometryBlur = () => {
    const safe = sanitizeStrategyGeometry({
      slAtrMult,
      tp1AtrMult,
      tp2AtrMult,
      atrTrailingMult,
    });
    setSlAtrMult(safe.slAtrMult);
    setTp1AtrMult(safe.tp1AtrMult);
    setTp2AtrMult(safe.tp2AtrMult);
    setAtrTrailingMult(safe.atrTrailingMult);
  };

  const isSyncedWithBot =
    config.marketMode === marketMode &&
    config.timeframe === timeframe &&
    config.minConfidence === minConfidence &&
    (marketMode === 'spot' || config.leverage === leverage) &&
    (config.partialTp1Enabled !== false) === partialTp1 &&
    (config.atrTrailingEnabled !== false) === atrTrailing &&
    (config.mtfStrictGate === true) === mtfStrictGate &&
    (config.earlyBreakeven15mCloseEnabled === true) === earlyBreakeven15mClose &&
    Math.abs((config.slAtrMult ?? 1.5) - slAtrMult) < 0.01 &&
    Math.abs((config.tp1AtrMult ?? 2.1) - tp1AtrMult) < 0.01 &&
    Math.abs((config.tp2AtrMult ?? 3.6) - tp2AtrMult) < 0.01 &&
    Math.abs((config.atrTrailingMult ?? 1.5) - atrTrailingMult) < 0.01;

  const handleApplyManualConfig = () => {
    const safe = sanitizeStrategyGeometry({
      slAtrMult,
      tp1AtrMult,
      tp2AtrMult,
      atrTrailingMult,
    });
    setSlAtrMult(safe.slAtrMult);
    setTp1AtrMult(safe.tp1AtrMult);
    setTp2AtrMult(safe.tp2AtrMult);
    setAtrTrailingMult(safe.atrTrailingMult);
    setAppliedOptId(null);
    onApplyConfig?.({
      marketMode,
      timeframe,
      minConfidence,
      ...(marketMode === 'futures' ? { leverage } : {}),
      partialTp1Enabled: partialTp1,
      atrTrailingEnabled: atrTrailing,
      mtfStrictGate,
      earlyBreakeven15mCloseEnabled: earlyBreakeven15mClose,
      slAtrMult: safe.slAtrMult,
      tp1AtrMult: safe.tp1AtrMult,
      tp2AtrMult: safe.tp2AtrMult,
      atrTrailingMult: safe.atrTrailingMult,
    });
  };

  const fetchSymbolHistory = async (sym: string, limitOverride?: number) => {
    const limit = limitOverride ?? historyDepth;
    const resp = await fetch(
      `/api/market/backtest-history?symbol=${encodeURIComponent(
        sym,
      )}&marketMode=${marketMode}&timeframe=${timeframe}&limit=${limit}`,
    );
    if (!resp.ok) {
      throw new Error(`Не вдалося завантажити історію ${sym} (${resp.status}).`);
    }
    const data = (await resp.json()) as {
      candles?: Candle[];
      higherCandles?: Candle[];
    };
    return {
      symbol: sym,
      candles: Array.isArray(data.candles) ? data.candles : [],
      higherCandles: Array.isArray(data.higherCandles) ? data.higherCandles : [],
    };
  };

  const handleRunBacktest = async () => {
    setRunning(true);
    setErrorMsg(null);
    try {
      const { candles, higherCandles } = await fetchSymbolHistory(symbol);
      const bt = runWalkForwardBacktest({
        symbol,
        marketMode,
        timeframe,
        candles,
        higherCandles,
        config: buildEvalConfig(),
        initialCapitalUsdt: 10_000,
      });
      setResult(bt);
      onResultReady(bt);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Помилка виконання бектесту.');
    } finally {
      setRunning(false);
    }
  };

  const handleOptimize = async () => {
    setOptimizing(true);
    setErrorMsg(null);
    setAppliedOptId(null);
    try {
      const { candles, higherCandles } = await fetchSymbolHistory(symbol, Math.min(historyDepth, 1500));
      await new Promise((r) => setTimeout(r, 15));
      const ranked = optimizeBacktestStrategy({
        symbol,
        marketMode,
        timeframe,
        candles,
        higherCandles,
        baseConfig: buildEvalConfig(),
        initialCapitalUsdt: 10_000,
      });
      setOptRows(ranked.slice(0, 8));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Помилка оптимізації параметрів.');
    } finally {
      setOptimizing(false);
    }
  };

  const handleApplyOptRow = (row: BacktestOptimizationRow) => {
    setMinConfidence(row.minConfidence);
    setMtfStrictGate(row.mtfStrictGate);
    setSlAtrMult(row.slAtrMult);
    setTp1AtrMult(row.tp1AtrMult);
    setTp2AtrMult(row.tp2AtrMult);
    setAtrTrailingMult(row.atrTrailingMult);
    setPartialTp1(row.partialTp1Enabled);
    setAppliedOptId(row.id);

    onApplyConfig?.({
      minConfidence: row.minConfidence,
      mtfStrictGate: row.mtfStrictGate,
      slAtrMult: row.slAtrMult,
      tp1AtrMult: row.tp1AtrMult,
      tp2AtrMult: row.tp2AtrMult,
      atrTrailingMult: row.atrTrailingMult,
      partialTp1Enabled: row.partialTp1Enabled,
    });
  };

  const handleRunPortfolioBacktest = async () => {
    setPortfolioRunning(true);
    setErrorMsg(null);
    try {
      const targetSymbols = watchlist.slice(0, 6);
      const datasets = await Promise.all(
        targetSymbols.map((sym) => fetchSymbolHistory(sym, Math.min(historyDepth, 1200))),
      );
      await new Promise((r) => setTimeout(r, 15));
      const pbt = runPortfolioBacktest({
        datasets,
        marketMode,
        timeframe,
        config: buildEvalConfig(),
        initialCapitalUsdt: 10_000,
      });
      setPortfolioResult(pbt);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Помилка портфельного бектесту.');
    } finally {
      setPortfolioRunning(false);
    }
  };

  const busy = running || optimizing || portfolioRunning;
  const curvePath = activeResult ? buildEquityCurvePath(activeResult.equityCurve) : '';
  const portfolioCurvePath = portfolioResult
    ? buildEquityCurvePath(portfolioResult.equityCurve)
    : '';

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="max-w-2xl">
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              Walk-Forward бектестер та оптимізатор стратегії
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Послідовний прогін 500–2500 барів із перевіркою старшого ТФ, налаштуванням R:R (SL/TP1/TP2), автопідбором Profit Factor і портфельним тестом
            </p>
          </div>

          <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleRunBacktest}
              disabled={busy}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
              Запустити бектест
            </button>

            <button
              type="button"
              onClick={handleOptimize}
              disabled={busy}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              {optimizing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <SlidersHorizontal className="h-3.5 w-3.5" />
              )}
              Оптимізувати (PF)
            </button>

            <button
              type="button"
              onClick={handleRunPortfolioBacktest}
              disabled={busy || watchlist.length === 0}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              {portfolioRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Layers className="h-3.5 w-3.5" />
              )}
              Портфель ({Math.min(6, watchlist.length)} пар)
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <div>
            <label htmlFor="bt-symbol" className="block text-slate-500 dark:text-slate-400 mb-1">
              Пара
            </label>
            <select
              id="bt-symbol"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2 font-mono text-slate-900 dark:text-slate-100"
            >
              {watchlist.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="bt-mode" className="block text-slate-500 dark:text-slate-400 mb-1">
              Ринок
            </label>
            <select
              id="bt-mode"
              value={marketMode}
              onChange={(e) => setMarketMode(e.target.value as MarketMode)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2 text-slate-900 dark:text-slate-100"
            >
              <option value="spot">Спот</option>
              <option value="futures">Фʼючерси</option>
            </select>
          </div>

          <div>
            <label htmlFor="bt-tf" className="block text-slate-500 dark:text-slate-400 mb-1">
              Таймфрейм
            </label>
            <select
              id="bt-tf"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2 font-mono text-slate-900 dark:text-slate-100"
            >
              <option value="5m">5m</option>
              <option value="15m">15m</option>
              <option value="1h">1h</option>
              <option value="4h">4h</option>
            </select>
          </div>

          <div>
            <label htmlFor="bt-depth" className="block text-slate-500 dark:text-slate-400 mb-1">
              Глибина історії
            </label>
            <select
              id="bt-depth"
              value={historyDepth}
              onChange={(e) => setHistoryDepth(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-2 font-mono text-slate-900 dark:text-slate-100"
            >
              <option value={500}>500 свічок</option>
              <option value={1500}>1500 свічок</option>
              <option value={2500}>2500 свічок</option>
            </select>
          </div>

          <div>
            <label htmlFor="bt-conf" className="block text-slate-500 dark:text-slate-400 mb-1">
              Поріг скору ({minConfidence})
            </label>
            <input
              id="bt-conf"
              type="range"
              min={50}
              max={85}
              value={minConfidence}
              onChange={(e) => setMinConfidence(Number(e.target.value))}
              className="w-full accent-sky-500 mt-2"
            />
          </div>

          <div>
            <label htmlFor="bt-lev" className="block text-slate-500 dark:text-slate-400 mb-1">
              Плече ({marketMode === 'spot' ? '1x' : `${leverage}x`})
            </label>
            <input
              id="bt-lev"
              type="range"
              min={1}
              max={20}
              disabled={marketMode === 'spot'}
              value={marketMode === 'spot' ? 1 : leverage}
              onChange={(e) => setLeverage(Number(e.target.value))}
              className="w-full accent-sky-500 mt-2 disabled:opacity-40"
            />
          </div>
        </div>

        {/* Швидкі профілі параметрів під конкретний таймфрейм */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-slate-800/70 text-xs">
          <span className="font-medium text-slate-600 dark:text-slate-400 shrink-0">
            Швидкі профілі під ТФ:
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {TIMEFRAME_STRATEGY_PROFILES.map((prof) => {
              const isSelected =
                timeframe === prof.timeframe &&
                Math.abs((prof.patch.tp1AtrMult ?? 2.1) - tp1AtrMult) < 0.05 &&
                Math.abs((prof.patch.tp2AtrMult ?? 3.6) - tp2AtrMult) < 0.05 &&
                (prof.patch.earlyBreakeven15mCloseEnabled === true) === earlyBreakeven15mClose;
              return (
                <button
                  key={prof.id}
                  type="button"
                  onClick={() => applyTimeframeProfile(prof)}
                  className={`rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                    isSelected
                      ? 'border-sky-500 bg-sky-500/15 text-sky-600 dark:text-sky-300'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:border-sky-500/60'
                  }`}
                >
                  <span className="font-semibold">{prof.labelUk}</span>
                  <span className="ml-1.5 font-mono text-[11px] opacity-80">{prof.subtitleUk}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Налаштування геометрії виходів (ATR R:R) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-200/70 dark:border-slate-800/70 text-xs">
          <div>
            <label htmlFor="bt-sl-mult" className="flex justify-between text-slate-500 dark:text-slate-400 mb-1">
              <span>Stop-Loss (ATR)</span>
              <span className="font-mono text-rose-500">{slAtrMult.toFixed(1)}×</span>
            </label>
            <input
              id="bt-sl-mult"
              type="number"
              min={0.8}
              max={3.5}
              step={0.1}
              value={slAtrMult}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) setSlAtrMult(Math.max(0.8, Math.min(3.5, v)));
              }}
              onBlur={handleGeometryBlur}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 font-mono tabular-nums text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label htmlFor="bt-tp1-mult" className="flex justify-between text-slate-500 dark:text-slate-400 mb-1">
              <span>Ціль TP1 (ATR)</span>
              <span className="font-mono text-emerald-500">{tp1AtrMult.toFixed(1)}×</span>
            </label>
            <input
              id="bt-tp1-mult"
              type="number"
              min={1.2}
              max={6.0}
              step={0.1}
              value={tp1AtrMult}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) setTp1AtrMult(Math.max(1.2, Math.min(6.0, v)));
              }}
              onBlur={handleGeometryBlur}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 font-mono tabular-nums text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label htmlFor="bt-tp2-mult" className="flex justify-between text-slate-500 dark:text-slate-400 mb-1">
              <span>Ціль TP2 (ATR)</span>
              <span className="font-mono text-emerald-400">{tp2AtrMult.toFixed(1)}×</span>
            </label>
            <input
              id="bt-tp2-mult"
              type="number"
              min={1.2}
              max={9.0}
              step={0.1}
              value={tp2AtrMult}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) setTp2AtrMult(Math.max(1.2, Math.min(9.0, v)));
              }}
              onBlur={handleGeometryBlur}
              className={`w-full rounded-lg border bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 font-mono tabular-nums text-slate-900 dark:text-slate-100 ${
                geomValidation.hasBlockingError
                  ? 'border-amber-500 focus:outline-none'
                  : 'border-slate-300 dark:border-slate-700'
              }`}
            />
          </div>

          <div>
            <label htmlFor="bt-trail-mult" className="flex justify-between text-slate-500 dark:text-slate-400 mb-1">
              <span>Трейлінг (ATR)</span>
              <span className="font-mono text-sky-500">{atrTrailingMult.toFixed(1)}×</span>
            </label>
            <input
              id="bt-trail-mult"
              type="number"
              min={0.8}
              max={4.0}
              step={0.1}
              value={atrTrailingMult}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) setAtrTrailingMult(Math.max(0.8, Math.min(4.0, v)));
              }}
              onBlur={handleGeometryBlur}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 font-mono tabular-nums text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        {geomValidation.warnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300 space-y-1">
            {geomValidation.warnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 text-xs text-slate-700 dark:text-slate-300">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={partialTp1}
                onChange={(e) => setPartialTp1(e.target.checked)}
                className="accent-sky-500"
              />
              <span>Частковий вихід 50% на TP1</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={atrTrailing}
                onChange={(e) => setAtrTrailing(e.target.checked)}
                className="accent-sky-500"
              />
              <span>ATR трейлінг-стоп після TP1</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={mtfStrictGate}
                onChange={(e) => setMtfStrictGate(e.target.checked)}
                className="accent-sky-500"
              />
              <span>Суворий MTF-фільтр (по старшому ТФ)</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={earlyBreakeven15mClose}
                onChange={(e) => setEarlyBreakeven15mClose(e.target.checked)}
                className="accent-sky-500"
              />
              <span>Рання БЗ на 15m (1.0× SL по закриттю свічки)</span>
            </label>
          </div>

          {onApplyConfig && (
            <button
              type="button"
              onClick={handleApplyManualConfig}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto ${
                isSyncedWithBot
                  ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
              {isSyncedWithBot ? 'Параметри збережено в боті' : 'Застосувати ці параметри до бота'}
            </button>
          )}
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-500">
            {errorMsg}
          </div>
        )}
      </section>

      {/* Результати оптимізації стратегії */}
      {optRows.length > 0 && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Оптимізація параметрів {symbol} ({timeframe}) — топ-8 комбінацій за Profit Factor
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Оберіть найкращий баланс Profit Factor, просадки та кількості угод і застосуйте до бота одним кліком
              </p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">#</th>
                  <th className="py-2.5 px-3">Поріг · MTF</th>
                  <th className="py-2.5 px-3">SL / TP1 / TP2 / Trail</th>
                  <th className="py-2.5 px-3 text-right">Угод · WR</th>
                  <th className="py-2.5 px-3 text-right">Profit Factor</th>
                  <th className="py-2.5 px-3 text-right">Чистий PnL</th>
                  <th className="py-2.5 px-3 text-right">Макс. DD</th>
                  <th className="py-2.5 px-4 text-right">Дія</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 font-mono tabular-nums">
                {optRows.map((row, idx) => {
                  const isApplied = appliedOptId === row.id;
                  return (
                    <tr key={row.id} className={idx === 0 ? 'bg-sky-500/5' : ''}>
                      <td className="py-2 px-4 text-slate-500">{idx + 1}</td>
                      <td className="py-2 px-3 font-sans whitespace-nowrap">
                        <span className="font-mono font-semibold">{row.minConfidence}</span> ·{' '}
                        <span className={row.mtfStrictGate ? 'text-sky-500 font-medium' : 'text-slate-500'}>
                          {row.mtfStrictGate ? 'MTF суворий' : 'MTF гнучкий'}
                        </span>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {row.slAtrMult} / {row.tp1AtrMult} / {row.tp2AtrMult} / {row.atrTrailingMult}×
                        {!row.partialTp1Enabled ? ' · без TP1(50%)' : ''}
                      </td>
                      <td className="py-2 px-3 text-right whitespace-nowrap">
                        {row.totalTrades} · {row.winRatePct}%
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-semibold ${
                          row.profitFactor >= 1.25
                            ? 'text-emerald-500'
                            : row.profitFactor >= 1.0
                              ? 'text-sky-500'
                              : 'text-rose-500'
                        }`}
                      >
                        {row.profitFactor}
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-semibold whitespace-nowrap ${
                          row.netProfitUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {formatUsdt(row.netProfitUsdt)} ({row.netReturnPct}%)
                      </td>
                      <td className="py-2 px-3 text-right text-amber-500">
                        {row.maxDrawdownPct}%
                      </td>
                      <td className="py-2 px-4 text-right font-sans">
                        <button
                          type="button"
                          onClick={() => handleApplyOptRow(row)}
                          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                            isApplied
                              ? 'bg-emerald-500 text-slate-950 font-semibold'
                              : 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          {isApplied && <Check className="h-3 w-3" />}
                          {isApplied ? 'Застосовано' : 'Застосувати до бота'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Результати портфельного бектесту */}
      {portfolioResult && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Портфельний бектест ({portfolioResult.symbols.join(', ')}) · {portfolioResult.timeframe}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                З урахуванням ліміту позицій в один бік, кореляції активів (пропущено {portfolioResult.skippedByCorrelationOrLimit}) та Kill-Switch (спрацювань: {portfolioResult.killSwitchTriggers})
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {portfolioResult.barsTested} часових точок
            </span>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Портфельний PnL</div>
              <div
                className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                  portfolioResult.netProfitUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                }`}
              >
                {formatUsdt(portfolioResult.netProfitUsdt)} ({portfolioResult.netReturnPct}%)
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Win Rate / Угод</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {portfolioResult.winRatePct}% ({portfolioResult.totalTrades})
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Profit Factor</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-sky-500">
                {portfolioResult.profitFactor}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Макс. просадка</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-amber-500">
                {portfolioResult.maxDrawdownPct}%
              </div>
            </div>
          </div>

          {portfolioCurvePath && (
            <svg
              viewBox="0 0 760 180"
              className="w-full h-40 rounded-lg bg-slate-50 dark:bg-[#080D18] border border-slate-200 dark:border-slate-800"
              role="img"
              aria-label="Крива капіталу портфельного бектесту"
            >
              <path
                d={portfolioCurvePath}
                fill="none"
                stroke={portfolioResult.netProfitUsdt >= 0 ? '#10B981' : '#EF4444'}
                strokeWidth="2.2"
              />
            </svg>
          )}

          {portfolioResult.perSymbolStats.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-2 px-3">Пара</th>
                    <th className="py-2 px-3 text-right">Угод / Виходів</th>
                    <th className="py-2 px-3 text-right">Win Rate</th>
                    <th className="py-2 px-3 text-right">Чистий внесок PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 font-mono tabular-nums">
                  {portfolioResult.perSymbolStats.map((st) => (
                    <tr key={st.symbol}>
                      <td className="py-1.5 px-3 font-semibold">{st.symbol}</td>
                      <td className="py-1.5 px-3 text-right">{st.trades}</td>
                      <td className="py-1.5 px-3 text-right">{st.winRatePct}%</td>
                      <td
                        className={`py-1.5 px-3 text-right font-semibold ${
                          st.netPnlUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {formatUsdt(st.netPnlUsdt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {activeResult ? (
        <>
          <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Чистий результат</div>
              <div
                className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                  activeResult.netProfitUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                }`}
              >
                {formatUsdt(activeResult.netProfitUsdt)} ({activeResult.netReturnPct}%)
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Win Rate / Виходів</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {activeResult.winRatePct}% ({activeResult.totalTrades})
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Profit Factor</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-sky-500">
                {activeResult.profitFactor}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Макс. просадка</div>
              <div className="mt-1 text-lg font-bold font-mono tabular-nums text-amber-500">
                {activeResult.maxDrawdownPct}%
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Крива капіталу ({activeResult.symbol} · {activeResult.timeframe} · {activeResult.barsTested} свічок
                {activeResult.higherTfBarsTested ? ` · ${activeResult.higherTfBarsTested} барів старшого ТФ` : ''})
              </span>
              <span className="font-mono tabular-nums">
                Expectancy: {formatUsdt(activeResult.expectancyUsdt)} · Sharpe: {activeResult.sharpeProxy}
              </span>
            </div>

            {curvePath && (
              <svg
                viewBox="0 0 760 180"
                className="w-full h-44 rounded-lg bg-slate-50 dark:bg-[#080D18] border border-slate-200 dark:border-slate-800"
                role="img"
                aria-label="Крива капіталу бектесту"
              >
                <path
                  d={curvePath}
                  fill="none"
                  stroke={activeResult.netProfitUsdt >= 0 ? '#10B981' : '#EF4444'}
                  strokeWidth="2.2"
                />
              </svg>
            )}
          </section>

          {activeResult.trades.length > 0 && (
            <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100">
                Журнал угод бектесту ({activeResult.trades.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 px-4">Час закриття</th>
                      <th className="py-2.5 px-3">Напрямок</th>
                      <th className="py-2.5 px-3 text-right">Вхід</th>
                      <th className="py-2.5 px-3 text-right">Вихід</th>
                      <th className="py-2.5 px-3">Причина</th>
                      <th className="py-2.5 px-4 text-right">Чистий PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 font-mono tabular-nums">
                    {activeResult.trades.slice(0, 35).map((t) => (
                      <tr key={t.id}>
                        <td className="py-2 px-4 font-sans text-slate-600 dark:text-slate-400">
                          {formatTimeUk(t.closedAt)}
                        </td>
                        <td
                          className={`py-2 px-3 font-semibold ${
                            t.direction === 'LONG' ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {t.direction} ({t.leverage}x)
                        </td>
                        <td className="py-2 px-3 text-right">{formatPrice(t.entryPrice)}</td>
                        <td className="py-2 px-3 text-right">{formatPrice(t.exitPrice)}</td>
                        <td className="py-2 px-3 font-sans">{exitReasonLabel(t.exitReason)}</td>
                        <td
                          className={`py-2 px-4 text-right font-semibold ${
                            t.netPnlUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {formatUsdt(t.netPnlUsdt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      ) : optRows.length === 0 && !portfolioResult ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-8 text-center text-sm text-slate-500 dark:text-slate-400">
          Натисніть «Запустити бектест», «Оптимізувати (PF)» або «Портфель», щоб перевірити точність ядра конфлюенсу на історії.
        </div>
      ) : null}
    </div>
  );
}
