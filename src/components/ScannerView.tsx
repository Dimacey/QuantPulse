import { useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Minus,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import { dataSourceLabel, formatPrice } from '../utils/clientApi';
import { assessSignalCorrelation } from '../utils/paperTrading';
import type {
  BotConfig,
  MarketMode,
  PaperPosition,
  SetupFreshnessInfo,
  SignalAnalysis,
  Timeframe,
} from '../utils/types';

interface ScannerViewProps {
  config: BotConfig;
  signals: SignalAnalysis[];
  positions: PaperPosition[];
  liveStreamActive?: boolean;
  server247Enabled?: boolean;
  resumeGuardActive?: boolean;
  freshnessBySymbol?: Record<string, SetupFreshnessInfo>;
  loading: boolean;
  selectedSymbol: string;
  onUpdateConfig: (next: BotConfig) => void;
  onSelectSymbol: (symbol: string) => void;
  onRefreshScan: () => void;
  onOpenPaperTrade: (signal: SignalAnalysis) => void;
  onSendTelegramSignal: (signal: SignalAnalysis) => void;
}

const PRESET_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'DOTUSDT',
];

const TIMEFRAMES: Timeframe[] = ['5m', '15m', '1h', '4h'];

export function ScannerView({
  config,
  signals,
  positions,
  liveStreamActive = false,
  server247Enabled = false,
  resumeGuardActive = false,
  freshnessBySymbol = {},
  loading,
  selectedSymbol,
  onUpdateConfig,
  onSelectSymbol,
  onRefreshScan,
  onOpenPaperTrade,
  onSendTelegramSignal,
}: ScannerViewProps) {
  const [tickerInput, setTickerInput] = useState('');
  const [tickerError, setTickerError] = useState('');
  const [showRules, setShowRules] = useState(false);

  const handleAddSymbol = (raw: string) => {
    const clean = raw.toUpperCase().trim();
    if (!/^[A-Z0-9]{4,18}$/.test(clean)) {
      setTickerError('Введіть коректний тікер Binance, наприклад BTCUSDT або TONUSDT.');
      return;
    }
    setTickerError('');
    if (config.watchlist.includes(clean)) {
      onSelectSymbol(clean);
      setTickerInput('');
      return;
    }
    if (config.watchlist.length >= 12) {
      setTickerError('Максимум 12 пар у списку спостереження для швидкого сканування.');
      return;
    }
    onUpdateConfig({ ...config, watchlist: [...config.watchlist, clean] });
    setTickerInput('');
  };

  const handleRemoveSymbol = (sym: string) => {
    if (config.watchlist.length <= 1) return;
    const nextList = config.watchlist.filter((s) => s !== sym);
    onUpdateConfig({ ...config, watchlist: nextList });
  };

  const setMarketMode = (mode: MarketMode) => {
    onUpdateConfig({
      ...config,
      marketMode: mode,
      leverage: mode === 'spot' ? 1 : Math.max(2, config.leverage),
    });
  };

  const activeSource = signals[0]?.dataSource ?? 'binance_vision';
  const signalsMap = new Map(signals.map((s) => [s.symbol, s]));
  const confirmedCount = signals.filter(
    (s) => s.lifecycle === 'CONFIRMED_LONG' || s.lifecycle === 'CONFIRMED_SHORT',
  ).length;

  return (
    <div className="space-y-6">
      {/* Панель керування сканером */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Сканер торгових пар Binance
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span>
                Джерело: {dataSourceLabel(activeSource)}
                {liveStreamActive ? ' · Live 1с WS' : ''}
              </span>
              <span aria-hidden="true">·</span>
              <span>Підтверджених сигналів: {confirmedCount}</span>
              <span aria-hidden="true">·</span>
              <span>Поріг входу: {config.minConfidence}/100</span>
              {server247Enabled && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                    24/7 сервер активний
                  </span>
                </>
              )}
              {!server247Enabled && resumeGuardActive && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-sky-600 dark:text-sky-400 font-medium">
                    Перевірка свіжості після паузи
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Режим ринку: Спот / Фʼючерси */}
            <div
              className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5"
              role="group"
              aria-label="Режим ринку"
            >
              <button
                type="button"
                onClick={() => setMarketMode('spot')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  config.marketMode === 'spot'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Спот
              </button>
              <button
                type="button"
                onClick={() => setMarketMode('futures')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  config.marketMode === 'futures'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Фʼючерси
              </button>
            </div>

            {/* Таймфрейми */}
            <div
              className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5"
              role="group"
              aria-label="Робочий таймфрейм"
            >
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => onUpdateConfig({ ...config, timeframe: tf })}
                  className={`px-2.5 py-1.5 text-xs font-mono font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    config.timeframe === tf
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setShowRules((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Параметри ядра
            </button>

            <button
              type="button"
              onClick={onRefreshScan}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Оновити скан
            </button>
          </div>
        </div>

        {/* Параметри ядра (розгортається) */}
        {showRules && (
          <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4 text-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                Режим обсягу позиції (за замовчуванням для угод та автоторгівлі)
              </span>
              <div
                className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5 self-start sm:self-auto"
                role="group"
                aria-label="Спосіб розрахунку маржі"
              >
                <button
                  type="button"
                  onClick={() =>
                    onUpdateConfig({ ...config, positionSizingMode: 'risk' })
                  }
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    (config.positionSizingMode ?? 'risk') === 'risk'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Авто (ризик %)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateConfig({
                      ...config,
                      positionSizingMode: 'fixed_margin',
                      fixedMarginUsdt: config.fixedMarginUsdt ?? 500,
                    })
                  }
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    config.positionSizingMode === 'fixed_margin'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Фіксована сума (USDT)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div>
                <label htmlFor="min-conf-range" className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                  <span>Поріг конфлюенсу</span>
                  <span className="font-mono tabular-nums">{config.minConfidence}/100</span>
                </label>
                <input
                  id="min-conf-range"
                  type="range"
                  min={50}
                  max={90}
                  step={1}
                  value={config.minConfidence}
                  onChange={(e) =>
                    onUpdateConfig({ ...config, minConfidence: Number(e.target.value) })
                  }
                  className="w-full accent-sky-500"
                />
              </div>

              <div>
                <label htmlFor="cooldown-range" className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                  <span>Антиспам-пауза</span>
                  <span className="font-mono tabular-nums">{config.cooldownMinutes} хв</span>
                </label>
                <input
                  id="cooldown-range"
                  type="range"
                  min={5}
                  max={120}
                  step={5}
                  value={config.cooldownMinutes}
                  onChange={(e) =>
                    onUpdateConfig({ ...config, cooldownMinutes: Number(e.target.value) })
                  }
                  className="w-full accent-sky-500"
                />
              </div>

              {(config.positionSizingMode ?? 'risk') === 'risk' ? (
                <div>
                  <label htmlFor="risk-range" className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                    <span>Ризик на угоду (ліміт {config.maxMarginSharePct ?? 35}%)</span>
                    <span className="font-mono tabular-nums">{config.riskPerTradePct}%</span>
                  </label>
                  <input
                    id="risk-range"
                    type="range"
                    min={0.5}
                    max={5}
                    step={0.5}
                    value={config.riskPerTradePct}
                    onChange={(e) =>
                      onUpdateConfig({ ...config, riskPerTradePct: Number(e.target.value) })
                    }
                    className="w-full accent-sky-500"
                  />
                </div>
              ) : (
                <div>
                  <label htmlFor="fixed-margin-input" className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                    <span>Маржа на угоду</span>
                    <span className="font-mono tabular-nums">{config.fixedMarginUsdt ?? 500} USDT</span>
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="fixed-margin-input"
                      type="number"
                      min={10}
                      max={100000}
                      step={10}
                      value={config.fixedMarginUsdt ?? 500}
                      onChange={(e) =>
                        onUpdateConfig({
                          ...config,
                          fixedMarginUsdt: Math.max(10, Number(e.target.value) || 10),
                        })
                      }
                      className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="leverage-range" className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                  <span>Кредитне плече</span>
                  <span className="font-mono tabular-nums">
                    {config.marketMode === 'spot' ? '1x (Спот)' : `${config.leverage}x`}
                  </span>
                </label>
                <input
                  id="leverage-range"
                  type="range"
                  min={1}
                  max={20}
                  step={1}
                  disabled={config.marketMode === 'spot'}
                  value={config.marketMode === 'spot' ? 1 : config.leverage}
                  onChange={(e) =>
                    onUpdateConfig({ ...config, leverage: Number(e.target.value) })
                  }
                  className="w-full accent-sky-500 disabled:opacity-40"
                />
              </div>
            </div>

            <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={config.correlationFilterEnabled !== false}
                  onChange={(e) =>
                    onUpdateConfig({ ...config, correlationFilterEnabled: e.target.checked })
                  }
                  className="accent-sky-500"
                />
                <span>
                  Фільтр кореляції між активами (поріг {Math.round((config.correlationThreshold ?? 0.78) * 100)}%)
                </span>
              </label>

              {config.correlationFilterEnabled !== false && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'warn', label: 'Лише попереджати' },
                      { id: 'halve', label: 'Зменшити маржу -50%' },
                      { id: 'block', label: 'Блокувати дублікати' },
                    ] as const
                  ).map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      onClick={() => onUpdateConfig({ ...config, correlationAction: act.id })}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${
                        (config.correlationAction ?? 'halve') === act.id
                          ? 'bg-sky-500 text-slate-950 font-semibold'
                          : 'border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {act.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="font-medium text-slate-700 dark:text-slate-300">
                  Точність FRVP (POC / VAH / VAL)
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Кількість цінових рядків для ядра; на графіку завжди 32–48 контрастних смужок
                </div>
              </div>
              <div
                className="inline-flex flex-wrap rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5 self-start sm:self-auto"
                role="group"
                aria-label="Точність FRVP"
              >
                {(
                  [
                    { id: 'standard', label: 'Стандартна (28)' },
                    { id: 'high', label: 'Висока (56)' },
                    { id: 'atr_auto', label: 'Авто по ATR' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, frvpPrecision: opt.id })}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                      (config.frvpPrecision ?? 'standard') === opt.id
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm font-semibold'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800/70 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={config.antiManipulationEnabled !== false}
                    onChange={(e) =>
                      onUpdateConfig({ ...config, antiManipulationEnabled: e.target.checked })
                    }
                    className="accent-sky-500"
                  />
                  <span>Фільтр маніпуляцій (Anti-Whip / SFP-пастки ліквідності)</span>
                </label>

                <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={config.mtfStrictGate === true}
                    onChange={(e) =>
                      onUpdateConfig({ ...config, mtfStrictGate: e.target.checked })
                    }
                    className="accent-sky-500"
                  />
                  <span>Суворий MTF-фільтр (лише у напрямку старшого ТФ, крім AMD-розворотів)</span>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-600 dark:text-slate-400">
                  Ліміт позицій в один бік:
                </span>
                <div
                  className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5"
                  role="group"
                  aria-label="Максимум позицій в один напрямок"
                >
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => onUpdateConfig({ ...config, maxSameDirectionPositions: n })}
                      className={`px-2 py-0.5 text-[11px] font-mono rounded-md transition-colors ${
                        (config.maxSameDirectionPositions ?? 2) === n
                          ? 'bg-sky-500 text-slate-950 font-semibold'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Додавання торгових пар */}
        <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAddSymbol(tickerInput);
            }}
            className="flex items-center gap-2 w-full md:w-auto"
          >
            <input
              type="text"
              value={tickerInput}
              onChange={(e) => setTickerInput(e.target.value)}
              placeholder="Додати пару, напр. ARBUSDT"
              aria-label="Додати торгову пару"
              className="flex-1 md:w-56 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono uppercase placeholder:normal-case placeholder:font-sans text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Додати
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            {PRESET_SYMBOLS.filter((s) => !config.watchlist.includes(s))
              .slice(0, 5)
              .map((sym) => (
                <button
                  key={sym}
                  type="button"
                  onClick={() => handleAddSymbol(sym)}
                  className="rounded-md border border-slate-200 dark:border-slate-800 px-2 py-1 text-[11px] font-mono text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:border-slate-400 transition-colors"
                >
                  + {sym}
                </button>
              ))}
          </div>
        </div>
        {tickerError && <p className="mt-2 text-xs text-rose-500">{tickerError}</p>}
      </section>

      {/* Десктопна таблиця сканера */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        {loading && signals.length === 0 ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((row) => (
              <div
                key={row}
                className="h-11 w-full rounded-lg bg-slate-100 dark:bg-slate-800/60 animate-pulse"
              />
            ))}
          </div>
        ) : (
          <>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-4 font-medium">Пара / Режим</th>
                    <th className="py-3 px-3 font-medium text-right">Ціна (USDT)</th>
                    <th className="py-3 px-3 font-medium text-right">Зміна</th>
                    <th className="py-3 px-3 font-medium text-right">RSI · ADX</th>
                    <th className="py-3 px-3 font-medium">Конфлюенс</th>
                    <th className="py-3 px-3 font-medium">Сигнал / Статус</th>
                    <th className="py-3 px-3 font-medium text-right">R:R</th>
                    <th className="py-3 px-4 font-medium text-right">Дії</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 text-sm">
                  {signals.map((sig) => {
                    const isSelected = sig.symbol === selectedSymbol;
                    const isConfirmed =
                      sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT';
                    const corr = assessSignalCorrelation({
                      candidate: sig,
                      positions,
                      signalsBySymbol: signalsMap,
                      config,
                    });
                    const dirColor =
                      sig.direction === 'LONG'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : sig.direction === 'SHORT'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-slate-500 dark:text-slate-400';

                    return (
                      <tr
                        key={sig.symbol}
                        className={`transition-colors ${
                          isSelected
                            ? 'bg-sky-500/5'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="py-3 px-4">
                          <button
                            type="button"
                            onClick={() => onSelectSymbol(sig.symbol)}
                            className="text-left group"
                          >
                            <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 group-hover:text-sky-500">
                              {sig.symbol}
                            </div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">
                              {sig.regimeLabel}
                            </div>
                            {sig.manipulationTrap?.active && (
                              <div className="text-[11px] text-rose-500 font-medium">
                                {sig.manipulationTrap.labelUk}
                              </div>
                            )}
                            {sig.overextension?.blocked && (
                              <div
                                className="text-[11px] text-amber-600 dark:text-amber-400 font-medium"
                                title={sig.overextension.reasonUk}
                              >
                                {sig.overextension.labelUk}
                              </div>
                            )}
                            {sig.postSweepSetup?.active && (
                              <div className="text-[11px] text-sky-500 font-medium">
                                {sig.postSweepSetup.phaseUk}
                              </div>
                            )}
                            {(sig.liquidityLevels?.sweptPdhRecently || sig.liquidityLevels?.sweptPdlRecently) &&
                              !(sig.postSweepSetup?.active && sig.postSweepSetup.phaseUk.includes('PD')) && (
                                <div className="text-[11px] text-cyan-600 dark:text-cyan-400 font-medium">
                                  {sig.liquidityLevels.sweptPdhRecently ? 'Зняття ліквідності PDH' : 'Зняття ліквідності PDL'}
                                </div>
                              )}
                            {corr.shouldWarn && corr.pairedSymbol && (
                              <div className="text-[11px] text-amber-500 font-medium">
                                Кореляція {corr.maxAbsCorr.toFixed(2)} із {corr.pairedSymbol}
                              </div>
                            )}
                          </button>
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          {formatPrice(sig.price)}
                        </td>

                        <td
                          className={`py-3 px-3 text-right font-mono tabular-nums text-xs ${
                            sig.change24hPct >= 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-rose-600 dark:text-rose-400'
                          }`}
                        >
                          {sig.change24hPct >= 0 ? '+' : ''}
                          {sig.change24hPct.toFixed(2)}%
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-slate-600 dark:text-slate-300">
                          {sig.rsi.toFixed(1)} · {sig.adx.toFixed(1)}
                        </td>

                        <td className="py-3 px-3 w-36">
                          <div className="flex items-center gap-2">
                            <div className="flex-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                              <div
                                className={`h-full ${
                                  sig.direction === 'LONG'
                                    ? 'bg-emerald-500'
                                    : sig.direction === 'SHORT'
                                      ? 'bg-rose-500'
                                      : 'bg-slate-400'
                                }`}
                                style={{ width: `${sig.confidenceScore}%` }}
                              />
                            </div>
                            <span className="font-mono tabular-nums text-xs font-semibold text-slate-800 dark:text-slate-200 w-7 text-right">
                              {sig.confidenceScore}
                            </span>
                          </div>
                        </td>

                        <td className="py-3 px-3">
                          <div className={`inline-flex items-center gap-1 text-xs font-semibold ${dirColor}`}>
                            {sig.direction === 'LONG' && <ArrowUpRight className="h-3.5 w-3.5" />}
                            {sig.direction === 'SHORT' && <ArrowDownRight className="h-3.5 w-3.5" />}
                            {sig.direction === 'NEUTRAL' && <Minus className="h-3.5 w-3.5" />}
                            <span>
                              {sig.direction === 'LONG'
                                ? 'LONG'
                                : sig.direction === 'SHORT'
                                  ? config.marketMode === 'futures'
                                    ? 'SHORT'
                                    : 'ВИХІД'
                                  : 'ОЧІКУВАННЯ'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {isConfirmed
                              ? 'Підтверджено'
                              : sig.lifecycle === 'FORMING'
                                ? 'Формується'
                                : sig.lifecycle === 'COOLDOWN'
                                  ? 'Антиспам-пауза'
                                  : 'Немає збігу'}
                          </div>
                          {isConfirmed &&
                            (freshnessBySymbol[sig.symbol] ?? sig.setupFreshness)?.isFresh === false && (
                              <div
                                className="text-[11px] text-amber-600 dark:text-amber-400 font-medium"
                                title={(freshnessBySymbol[sig.symbol] ?? sig.setupFreshness)?.reasonUk}
                              >
                                Запізнілий вхід · {(freshnessBySymbol[sig.symbol] ?? sig.setupFreshness)?.shortBadgeUk}
                              </div>
                            )}
                        </td>

                        <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300">
                          1:{sig.riskRewardRatio}
                        </td>

                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => onSelectSymbol(sig.symbol)}
                              aria-label={`Відкрити графік ${sig.symbol}`}
                              className="rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              Термінал
                            </button>
                            <button
                              type="button"
                              disabled={
                                sig.direction === 'NEUTRAL' ||
                                (config.marketMode === 'spot' && sig.direction === 'SHORT')
                              }
                              onClick={() => onOpenPaperTrade(sig)}
                              aria-label={`Симулювати угоду ${sig.symbol}`}
                              className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-35"
                            >
                              <TrendingUp className="h-3 w-3" />
                              Угода
                            </button>
                            <button
                              type="button"
                              onClick={() => onSendTelegramSignal(sig)}
                              aria-label={`Надіслати ${sig.symbol} у Telegram`}
                              className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-600 dark:text-slate-300 hover:text-sky-500 hover:border-sky-500/40"
                            >
                              <Send className="h-3.5 w-3.5" />
                            </button>
                            {config.watchlist.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemoveSymbol(sig.symbol)}
                                aria-label={`Видалити ${sig.symbol} зі списку`}
                                className="rounded-md p-1.5 text-slate-400 hover:text-rose-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Мобільний список карток (375px без горизонтального скролу) */}
            <div className="md:hidden divide-y divide-slate-200 dark:divide-slate-800">
              {signals.map((sig) => {
                const corr = assessSignalCorrelation({
                  candidate: sig,
                  positions,
                  signalsBySymbol: signalsMap,
                  config,
                });
                return (
                  <div key={sig.symbol} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-mono font-bold text-slate-900 dark:text-slate-100">
                          {sig.symbol}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {sig.regimeLabel} · RSI {sig.rsi.toFixed(1)}
                        </div>
                        {sig.manipulationTrap?.active && (
                          <div className="text-[11px] text-rose-500 font-medium mt-0.5">
                            {sig.manipulationTrap.labelUk}
                          </div>
                        )}
                        {sig.overextension?.blocked && (
                          <div className="text-[11px] text-amber-600 dark:text-amber-400 font-medium mt-0.5">
                            {sig.overextension.labelUk}
                          </div>
                        )}
                        {sig.postSweepSetup?.active && (
                          <div className="text-[11px] text-sky-500 font-medium mt-0.5">
                            {sig.postSweepSetup.phaseUk}
                          </div>
                        )}
                        {(sig.liquidityLevels?.sweptPdhRecently || sig.liquidityLevels?.sweptPdlRecently) &&
                          !(sig.postSweepSetup?.active && sig.postSweepSetup.phaseUk.includes('PD')) && (
                            <div className="text-[11px] text-cyan-600 dark:text-cyan-400 font-medium mt-0.5">
                              {sig.liquidityLevels.sweptPdhRecently ? 'Зняття ліквідності PDH' : 'Зняття ліквідності PDL'}
                            </div>
                          )}
                        {corr.shouldWarn && corr.pairedSymbol && (
                          <div className="text-[11px] text-amber-500 font-medium mt-0.5">
                            Кореляція {corr.maxAbsCorr.toFixed(2)} із {corr.pairedSymbol}
                          </div>
                        )}
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatPrice(sig.price)}
                        </div>
                        <div
                          className={`text-xs ${
                            sig.change24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {sig.change24hPct >= 0 ? '+' : ''}
                          {sig.change24hPct.toFixed(2)}%
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="font-semibold text-slate-700 dark:text-slate-200">
                          {sig.direction} · {sig.confidenceScore}/100 · R:R 1:{sig.riskRewardRatio}
                        </span>
                        {(sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT') &&
                          (freshnessBySymbol[sig.symbol] ?? sig.setupFreshness)?.isFresh === false && (
                            <div className="text-[11px] text-amber-600 dark:text-amber-400 font-medium mt-0.5">
                              Запізнілий вхід · {(freshnessBySymbol[sig.symbol] ?? sig.setupFreshness)?.shortBadgeUk}
                            </div>
                          )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(sig.symbol)}
                          aria-label={`Відкрити графік ${sig.symbol}`}
                          className="rounded-md border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-medium"
                        >
                          Графік
                        </button>
                        <button
                          type="button"
                          disabled={
                            sig.direction === 'NEUTRAL' ||
                            (config.marketMode === 'spot' && sig.direction === 'SHORT')
                          }
                          onClick={() => onOpenPaperTrade(sig)}
                          aria-label={`Симулювати угоду ${sig.symbol}`}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 disabled:opacity-35"
                        >
                          <TrendingUp className="h-3 w-3" />
                          Угода
                        </button>
                        <button
                          type="button"
                          onClick={() => onSendTelegramSignal(sig)}
                          aria-label={`Надіслати ${sig.symbol} у Telegram`}
                          className="rounded-md border border-slate-300 dark:border-slate-700 p-1.5"
                        >
                          <Send className="h-3.5 w-3.5" />
                        </button>
                        {config.watchlist.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveSymbol(sig.symbol)}
                            aria-label={`Видалити ${sig.symbol} зі списку`}
                            className="rounded-md p-1.5 text-slate-400 hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
