import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Bot, KeyRound, Loader2, Send, TrendingUp } from 'lucide-react';
import { CandlestickChart } from './CandlestickChart';
import { authFetch, dataSourceLabel, formatPrice } from '../utils/clientApi';
import {
  assessSignalCorrelation,
  calcLiquidationPrice,
  calcPositionSize,
  getFeeRate,
} from '../utils/paperTrading';
import type { BotConfig, PortfolioState, SignalAnalysis, TradeOrderOverride } from '../utils/types';

interface TerminalViewProps {
  analysis: SignalAnalysis | null;
  signals: SignalAnalysis[];
  loading: boolean;
  config: BotConfig;
  portfolio: PortfolioState;
  watchlist: string[];
  onSelectSymbol: (symbol: string) => void;
  onOpenPaperTrade: (signal: SignalAnalysis, override?: TradeOrderOverride) => void;
  onSendTelegramSignal: (signal: SignalAnalysis) => void;
  onPromptByok: (notice?: string) => void;
}

const LEVERAGE_PRESETS = [1, 2, 3, 5, 10, 15, 20];

export function TerminalView({
  analysis,
  signals,
  loading,
  config,
  portfolio,
  watchlist,
  onSelectSymbol,
  onOpenPaperTrade,
  onSendTelegramSignal,
  onPromptByok,
}: TerminalViewProps) {
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResult, setAiResult] = useState<{
    symbol: string;
    text: string;
    modelUsed: string;
    requiresByok: boolean;
  } | null>(null);

  const [useManualOrder, setUseManualOrder] = useState(false);
  const [manualMarginInput, setManualMarginInput] = useState<string>(
    String(config.fixedMarginUsdt ?? 250),
  );
  const [orderLeverage, setOrderLeverage] = useState<number>(config.leverage);

  useEffect(() => {
    setOrderLeverage(config.marketMode === 'spot' ? 1 : config.leverage);
  }, [config.leverage, config.marketMode]);

  if (loading && !analysis) {
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-6">
        <div className="h-72 rounded-lg bg-slate-100 dark:bg-slate-800/60 animate-pulse" />
      </div>
    );
  }

  if (!analysis) {
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-8 text-center">
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Оберіть торгову пару для перегляду графіка та декомпозиції конфлюенсу.
        </p>
      </div>
    );
  }

  const effectiveLeverage = config.marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, orderLeverage));
  const parsedManualMargin = Number(manualMarginInput);
  const activeFixedMargin = useManualOrder
    ? Number.isFinite(parsedManualMargin) && parsedManualMargin > 0
      ? parsedManualMargin
      : 0
    : config.positionSizingMode === 'fixed_margin'
      ? (config.fixedMarginUsdt ?? 500)
      : undefined;

  const sizing = calcPositionSize({
    equityUsdt: portfolio.balanceUsdt,
    riskPct: config.riskPerTradePct,
    entryPrice: analysis.entryPrice,
    stopLoss: analysis.stopLoss,
    leverage: effectiveLeverage,
    marketMode: config.marketMode,
    maxMarginShare: (config.maxMarginSharePct ?? 35) / 100,
    fixedMarginUsdt: activeFixedMargin,
  });

  const estFeeUsdt = sizing.notionalUsdt * getFeeRate(config.marketMode, config.bnbFeeDiscount);
  const totalNeededUsdt = sizing.marginUsdt + estFeeUsdt;
  const insufficientBalance = totalNeededUsdt > portfolio.balanceUsdt || sizing.marginUsdt < 10;
  const riskPctOfBalance =
    portfolio.balanceUsdt > 0 ? (sizing.riskUsdt / portfolio.balanceUsdt) * 100 : 0;

  const liqPrice =
    config.marketMode === 'futures' && analysis.direction !== 'NEUTRAL'
      ? calcLiquidationPrice(
          analysis.entryPrice,
          effectiveLeverage,
          analysis.direction === 'SHORT' ? 'SHORT' : 'LONG',
        )
      : null;

  const signalsMap = new Map(signals.map((s) => [s.symbol, s]));
  const corrCheck = assessSignalCorrelation({
    candidate: analysis,
    positions: portfolio.positions,
    signalsBySymbol: signalsMap,
    config,
  });

  const handleExplainAi = async () => {
    setAiLoading(true);
    try {
      const { candles: _c, orderBook: _ob, volumeProfile: _vp, recentReturns: _rr, ...cleanAnalysis } =
        analysis;
      const resp = await authFetch('/api/ai/explain-setup', {
        method: 'POST',
        body: JSON.stringify({ analysis: cleanAnalysis }),
      });
      const data = (await resp.json()) as {
        explanation?: string;
        modelUsed?: string;
        requiresByok?: boolean;
        error?: string;
      };
      setAiResult({
        symbol: analysis.symbol,
        text: data.explanation || data.error || 'Аналіз сформовано.',
        modelUsed: data.modelUsed || 'local-heuristic',
        requiresByok: Boolean(data.requiresByok),
      });
    } catch {
      setAiResult({
        symbol: analysis.symbol,
        text: 'Не вдалося отримати розбір сетапу. Перевірте мережеве зʼєднання.',
        modelUsed: 'error',
        requiresByok: false,
      });
    } finally {
      setAiLoading(false);
    }
  };

  const maxSameDir = Math.max(1, Math.min(10, Math.round(config.maxSameDirectionPositions ?? 2)));
  const sameDirCount =
    analysis.direction !== 'NEUTRAL'
      ? portfolio.positions.filter((p) => p.direction === analysis.direction).length
      : 0;
  const directionLimitReached = analysis.direction !== 'NEUTRAL' && sameDirCount >= maxSameDir;

  const canExecuteTrade =
    analysis.direction !== 'NEUTRAL' &&
    !(config.marketMode === 'spot' && analysis.direction === 'SHORT') &&
    !insufficientBalance &&
    !directionLimitReached;

  const handleExecuteClick = () => {
    const override: TradeOrderOverride = {
      leverage: effectiveLeverage,
      ...(useManualOrder && Number.isFinite(parsedManualMargin) && parsedManualMargin > 0
        ? { marginUsdt: parsedManualMargin }
        : {}),
    };
    onOpenPaperTrade(analysis, override);
  };

  return (
    <div className="space-y-6">
      {/* Перемикач пар і заголовок активу */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {watchlist.map((sym) => (
            <button
              key={sym}
              type="button"
              onClick={() => onSelectSymbol(sym)}
              className={`rounded-lg px-3 py-1.5 text-xs font-mono font-semibold transition-colors ${
                sym === analysis.symbol
                  ? 'bg-sky-500 text-slate-950'
                  : 'border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:border-slate-400'
              }`}
            >
              {sym}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
          <span>ТФ: {analysis.timeframe} / MTF {analysis.higherTimeframe}</span>
          <span aria-hidden="true">·</span>
          <span>{dataSourceLabel(analysis.dataSource)}</span>
          <span aria-hidden="true">·</span>
          <span>ATR {analysis.atrPct}%</span>
        </div>
      </div>

      {/* Основна сітка: Графік (ліворуч) + Торговий ордер-тікет і книга ордерів (праворуч) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <h2 className="text-xl font-bold font-mono text-slate-900 dark:text-slate-100">
                  {analysis.symbol}
                </h2>
                <span className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatPrice(analysis.price)}
                </span>
                <span
                  className={`text-xs font-mono tabular-nums font-semibold ${
                    analysis.change24hPct >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {analysis.change24hPct >= 0 ? '+' : ''}
                  {analysis.change24hPct.toFixed(2)}%
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Режим ринку: {analysis.regimeLabel} · {analysis.summaryUk}
              </p>
            </div>

            <div className="text-right shrink-0">
              <div className="text-xs text-slate-500 dark:text-slate-400">Скор конфлюенсу</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-sky-500">
                {analysis.confidenceScore}/100
              </div>
            </div>
          </div>

          <CandlestickChart
            candles={analysis.candles ?? []}
            analysis={analysis}
            frvpPrecision={config.frvpPrecision ?? 'standard'}
          />

          {analysis.volumeProfile && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3 py-2 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
              <span className="font-sans font-medium text-slate-700 dark:text-slate-300">
                Профіль обсягу ({analysis.volumeProfile.windowBars} барів ·{' '}
                {analysis.volumeProfile.binsCount ?? analysis.volumeProfile.buckets.length} рядків):
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sky-500">VAL: {formatPrice(analysis.volumeProfile.val)}</span>
                <span className="text-amber-500 font-semibold">
                  POC: {formatPrice(analysis.volumeProfile.poc)}
                </span>
                <span className="text-sky-400">VAH: {formatPrice(analysis.volumeProfile.vah)}</span>
              </div>
            </div>
          )}

          {analysis.priceChannel && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3 py-2 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
              <span className="font-sans font-medium text-slate-700 dark:text-slate-300">
                Канал ціни ({analysis.priceChannel.windowBars} барів ·{' '}
                {analysis.priceChannel.trend === 'ascending'
                  ? 'Висхідний'
                  : analysis.priceChannel.trend === 'descending'
                    ? 'Низхідний'
                    : 'Боковий'}{' '}
                · R² {analysis.priceChannel.r2.toFixed(2)} · позиція {analysis.priceChannel.positionPct}%
                {analysis.priceChannel.r2 < 0.3 ? ' · слабка структура, на графіку приховано' : ''}):
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-blue-500">
                  Нижня: {formatPrice(analysis.priceChannel.lower)}
                </span>
                <span className="text-violet-500 font-semibold">
                  Медіана: {formatPrice(analysis.priceChannel.midline)}
                </span>
                <span className="text-blue-400">
                  Верхня: {formatPrice(analysis.priceChannel.upper)}
                </span>
              </div>
            </div>
          )}

          {analysis.liquidityLevels && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3 py-2 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
              <span className="font-sans font-medium text-slate-700 dark:text-slate-300">
                Рівні ліквідності (
                {analysis.liquidityLevels.pdhSource === 'prev_utc_day'
                  ? 'попередній день UTC'
                  : analysis.liquidityLevels.pdhSource === 'rolling_24h'
                    ? 'попередні 24 год'
                    : 'структура Swing'}
                ):
              </span>
              <div className="flex flex-wrap items-center gap-3">
                {analysis.liquidityLevels.pdl !== null && (
                  <span className="text-cyan-600 dark:text-cyan-400">
                    PDL: {formatPrice(analysis.liquidityLevels.pdl)}
                    {analysis.liquidityLevels.sweptPdlRecently ? ' (Sweep)' : ''}
                  </span>
                )}
                {analysis.liquidityLevels.pdh !== null && (
                  <span className="text-cyan-500 font-semibold">
                    PDH: {formatPrice(analysis.liquidityLevels.pdh)}
                    {analysis.liquidityLevels.sweptPdhRecently ? ' (Sweep)' : ''}
                  </span>
                )}
                {analysis.liquidityLevels.pwh !== null && analysis.liquidityLevels.pwl !== null && (
                  <span className="text-slate-500 dark:text-slate-400">
                    PWL/PWH: {formatPrice(analysis.liquidityLevels.pwl)}–{formatPrice(analysis.liquidityLevels.pwh)}
                  </span>
                )}
                <span className="text-slate-500 dark:text-slate-400">
                  Swing: {formatPrice(analysis.liquidityLevels.swingLow)}–{formatPrice(analysis.liquidityLevels.swingHigh)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Ордер-тікет та стакан */}
        <aside className="xl:col-span-4 space-y-5">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Параметри торгового сигналу
              </h3>
              <span
                className={`inline-flex items-center gap-1 text-xs font-bold ${
                  analysis.direction === 'LONG'
                    ? 'text-emerald-500'
                    : analysis.direction === 'SHORT'
                      ? 'text-rose-500'
                      : 'text-slate-400'
                }`}
              >
                {analysis.direction === 'LONG' && <ArrowUpRight className="h-4 w-4" />}
                {analysis.direction === 'SHORT' && <ArrowDownRight className="h-4 w-4" />}
                {analysis.direction}
              </span>
            </div>

            {/* Ручне керування маржею та плечем для угоди */}
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-700 dark:text-slate-300">
                  Сума з балансу (маржа)
                </span>
                <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5">
                  <button
                    type="button"
                    onClick={() => setUseManualOrder(false)}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                      !useManualOrder
                        ? 'bg-sky-500 text-slate-950 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Авто
                  </button>
                  <button
                    type="button"
                    onClick={() => setUseManualOrder(true)}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                      useManualOrder
                        ? 'bg-sky-500 text-slate-950 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Вручну
                  </button>
                </div>
              </div>

              {useManualOrder ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={10}
                      max={Math.max(10, Math.floor(portfolio.balanceUsdt))}
                      step={10}
                      aria-label="Сума маржі в USDT"
                      value={manualMarginInput}
                      onChange={(e) => setManualMarginInput(e.target.value)}
                      className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                    <span className="font-mono text-slate-500 shrink-0">USDT</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {[100, 250, 500].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => setManualMarginInput(String(amt))}
                        className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[11px] font-mono text-slate-700 dark:text-slate-300 hover:border-sky-500"
                      >
                        {amt}
                      </button>
                    ))}
                    {[10, 25].map((pct) => {
                      const val = Math.max(10, Math.floor((portfolio.balanceUsdt * pct) / 100));
                      return (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => setManualMarginInput(String(val))}
                          className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[11px] font-mono text-slate-700 dark:text-slate-300 hover:border-sky-500"
                        >
                          {pct}%
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {(config.positionSizingMode ?? 'risk') === 'fixed_margin'
                    ? `За правилом ядра: фіксована маржа ${config.fixedMarginUsdt ?? 500} USDT`
                    : `За правилом ядра: ризик ${config.riskPerTradePct}% (ліміт ${config.maxMarginSharePct ?? 35}% балансу)`}
                </div>
              )}

              <div className="pt-1 border-t border-slate-200 dark:border-slate-800/80 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700 dark:text-slate-300">
                    Кредитне плече
                  </span>
                  <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                    {config.marketMode === 'spot' ? '1x (Спот)' : `${effectiveLeverage}x`}
                  </span>
                </div>
                {config.marketMode === 'futures' && (
                  <div className="flex flex-wrap gap-1">
                    {LEVERAGE_PRESETS.map((lev) => (
                      <button
                        key={lev}
                        type="button"
                        onClick={() => setOrderLeverage(lev)}
                        className={`rounded px-2 py-0.5 text-[11px] font-mono transition-colors ${
                          effectiveLeverage === lev
                            ? 'bg-sky-500 text-slate-950 font-semibold'
                            : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-sky-500'
                        }`}
                      >
                        {lev}x
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <dl className="grid grid-cols-2 gap-y-2.5 gap-x-4 text-xs border-y border-slate-200 dark:border-slate-800 py-3 font-mono tabular-nums">
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Вхід (орієнтир)</dt>
                <dd className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {formatPrice(analysis.entryPrice)}
                </dd>
              </div>
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Stop-Loss</dt>
                <dd className="font-semibold text-rose-500 mt-0.5">
                  {formatPrice(analysis.stopLoss)}
                </dd>
              </div>
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Take-Profit 1</dt>
                <dd className="font-semibold text-emerald-500 mt-0.5">
                  {formatPrice(analysis.takeProfit1)}
                </dd>
              </div>
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Take-Profit 2</dt>
                <dd className="font-semibold text-emerald-400 mt-0.5">
                  {formatPrice(analysis.takeProfit2)}
                </dd>
              </div>
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Маржа / Номінал</dt>
                <dd className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {sizing.marginUsdt.toFixed(1)} / {sizing.notionalUsdt.toFixed(0)} USDT
                </dd>
              </div>
              <div>
                <dt className="font-sans text-slate-500 dark:text-slate-400">Ризик до SL</dt>
                <dd className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {sizing.riskUsdt.toFixed(1)} USDT ({riskPctOfBalance.toFixed(2)}%)
                </dd>
              </div>
              {liqPrice !== null && (
                <div className="col-span-2">
                  <dt className="font-sans text-slate-500 dark:text-slate-400">
                    Орієнтовна ліквідація (Isolated)
                  </dt>
                  <dd className="font-semibold text-amber-500 mt-0.5">{formatPrice(liqPrice)}</dd>
                </div>
              )}
            </dl>

            {corrCheck.shouldWarn && corrCheck.warningText && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300 space-y-1.5">
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" />
                  <span>{corrCheck.warningText}</span>
                </div>
                {corrCheck.shouldHalve && sizing.marginUsdt >= 20 && (
                  <button
                    type="button"
                    onClick={() => {
                      setUseManualOrder(true);
                      setManualMarginInput(String(Math.max(10, Math.round(sizing.marginUsdt * 0.5))));
                    }}
                    className="rounded border border-amber-500/50 bg-amber-500/20 px-2 py-0.5 font-semibold hover:bg-amber-500/30 transition-colors"
                  >
                    Застосувати 50% маржі ({Math.max(10, Math.round(sizing.marginUsdt * 0.5))} USDT)
                  </button>
                )}
              </div>
            )}

            {analysis.manipulationTrap?.active && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-[11px] text-rose-700 dark:text-rose-300 flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-500" />
                <div>
                  <div className="font-semibold">{analysis.manipulationTrap.labelUk}</div>
                  <div className="opacity-90">{analysis.manipulationTrap.detailUk}</div>
                </div>
              </div>
            )}

            {analysis.overextension?.blocked && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300 flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" />
                <div>
                  <div className="font-semibold">{analysis.overextension.labelUk}</div>
                  <div className="opacity-90">{analysis.overextension.reasonUk}</div>
                </div>
              </div>
            )}

            {analysis.postSweepSetup?.active && (
              <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 p-2.5 text-[11px] text-sky-700 dark:text-sky-300 flex items-start gap-1.5">
                <TrendingUp className="h-3.5 w-3.5 shrink-0 mt-0.5 text-sky-500" />
                <div>
                  <div className="font-semibold">{analysis.postSweepSetup.phaseUk}</div>
                  <div className="opacity-90">{analysis.postSweepSetup.detailUk}</div>
                </div>
              </div>
            )}

            {directionLimitReached && (
              <p className="text-[11px] text-amber-500">
                Досягнуто ліміт: {sameDirCount}/{maxSameDir} одночасних позицій {analysis.direction}.
              </p>
            )}

            {insufficientBalance && (
              <p className="text-[11px] text-rose-500">
                {sizing.marginUsdt < 10
                  ? 'Мінімальна сума маржі — 10 USDT.'
                  : `Недостатньо вільного балансу (${portfolio.balanceUsdt.toFixed(2)} USDT).`}
              </p>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={!canExecuteTrade}
                onClick={handleExecuteClick}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40 transition-colors"
              >
                <TrendingUp className="h-3.5 w-3.5" />
                Відкрити угоду
              </button>
              <button
                type="button"
                onClick={() => onSendTelegramSignal(analysis)}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2.5 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <Send className="h-3.5 w-3.5" />
                У Telegram
              </button>
            </div>
          </div>

          {/* Дисбаланс книги ордерів */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Глибина стакана (Depth 20)
              </span>
              <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                Спред {(analysis.orderBook?.spreadPct ?? 0.03).toFixed(3)}%
              </span>
            </div>

            <div>
              <div className="flex justify-between text-[11px] font-mono tabular-nums mb-1">
                <span className="text-emerald-500">
                  Покупці {Math.round(((analysis.orderBookImbalance + 1) / 2) * 100)}%
                </span>
                <span className="text-rose-500">
                  Продавці {Math.round((1 - (analysis.orderBookImbalance + 1) / 2) * 100)}%
                </span>
              </div>
              <div className="h-2 rounded-full bg-rose-500/40 overflow-hidden">
                <div
                  className="h-full bg-emerald-500"
                  style={{
                    width: `${Math.max(10, Math.min(90, ((analysis.orderBookImbalance + 1) / 2) * 100))}%`,
                  }}
                />
              </div>
            </div>
          </div>
        </aside>
      </div>

      {/* Декомпозиція 6 факторів та ШІ-аналітик */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">
            Декомпозиція мислячого ядра (6 факторів конфлюенсу)
          </h3>
          <div className="divide-y divide-slate-200 dark:divide-slate-800/80">
            {analysis.factors.map((f) => (
              <div key={f.id} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-900 dark:text-slate-100">
                    {f.label} <span className="text-slate-500 font-mono">({f.weight}%)</span>
                  </span>
                  <span className="font-mono tabular-nums font-semibold text-sky-500">
                    {f.score}/100 · {f.bias}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {f.metricText}
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {f.rationale}
                </p>
              </div>
            ))}
          </div>
        </section>

        <section className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Контекстний ШІ-розбір сетапу
              </h3>
            </div>
            <button
              type="button"
              onClick={handleExplainAi}
              disabled={aiLoading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              {aiLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Пояснити сетап
            </button>
          </div>

          {aiResult && aiResult.symbol === analysis.symbol ? (
            <div className="space-y-3">
              <div className="text-xs text-slate-700 dark:text-slate-300 whitespace-pre-line leading-relaxed">
                {aiResult.text}
              </div>
              {aiResult.requiresByok && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300">
                  <span>
                    Працює гостьовий локальний аналітик. Для генерації через Gemini у публічному режимі підключіть власний ключ.
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onPromptByok(
                        'У публічному режимі серверний ключ вимкнено для захисту квоти. Вставте власний Gemini API-ключ для персональних ШІ-пояснень.',
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1.5 font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    Підключити ключ
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Натисніть «Пояснити сетап», щоб отримати структуроване пояснення сильних сторін та ризиків скасування ідеї для {analysis.symbol}.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
