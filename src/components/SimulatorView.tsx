import { useState } from 'react';
import { Download, MessageSquarePlus, Play, RotateCcw, ShieldAlert, XCircle } from 'lucide-react';
import { formatPrice, formatTimeUk, formatUsdt } from '../utils/clientApi';
import {
  buildJournalDiagnostics,
  calcUnrealizedPnl,
  evaluateKillSwitch,
  sanitizeStrategyGeometry,
  TIMEFRAME_STRATEGY_PROFILES,
  validateStrategyGeometry,
} from '../utils/paperTrading';
import type { BotConfig, PortfolioState, SignalAnalysis } from '../utils/types';

interface SimulatorViewProps {
  portfolio: PortfolioState;
  config: BotConfig;
  signals: SignalAnalysis[];
  livePrices?: Record<string, number>;
  server247Enabled?: boolean;
  server247Locked?: boolean;
  onUpdateConfig: (next: BotConfig) => void;
  onClosePosition: (positionId: string, markPrice: number) => void;
  onUpdateTradeNote: (tradeId: string, note: string) => void;
  onResumeAutoTrade?: () => void;
  onResetPortfolio: () => void;
}

function formatExitReasonUk(reason: string): string {
  switch (reason) {
    case 'TP1_PARTIAL':
      return 'TP1 (50%)';
    case 'TP2':
      return 'TP2 (Фініш)';
    case 'STOP_LOSS':
      return 'Stop-Loss / Трейлінг';
    case 'LIQUIDATION':
      return 'Ліквідація';
    case 'MANUAL':
      return 'Закрито вручну';
    default:
      return reason;
  }
}

export function SimulatorView({
  portfolio,
  config,
  signals,
  livePrices,
  server247Enabled = false,
  server247Locked = false,
  onUpdateConfig,
  onClosePosition,
  onUpdateTradeNote,
  onResumeAutoTrade,
  onResetPortfolio,
}: SimulatorViewProps) {
  const [journalFilter, setJournalFilter] = useState<'all' | 'wins' | 'losses'>('all');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const killSwitch = evaluateKillSwitch(portfolio, config);
  const geomValidation = validateStrategyGeometry(config);

  const priceMap = new Map<string, number>();
  for (const s of signals) {
    priceMap.set(`${s.marketMode}:${s.symbol}`, s.price);
    priceMap.set(s.symbol, s.price);
  }
  if (livePrices) {
    for (const [k, p] of Object.entries(livePrices)) {
      priceMap.set(k, p);
    }
  }

  const diagnostics = buildJournalDiagnostics(portfolio.closedTrades);
  const filteredTrades = portfolio.closedTrades.filter((t) => {
    if (journalFilter === 'wins') return t.netPnlUsdt > 0;
    if (journalFilter === 'losses') return t.netPnlUsdt <= 0;
    return true;
  });

  const handleExportCsv = () => {
    const header = [
      'ClosedAt',
      'Symbol',
      'Timeframe',
      'Market',
      'Direction',
      'Leverage',
      'Entry',
      'Exit',
      'Reason',
      'FeesUSDT',
      'NetPnlUSDT',
      'MAE_Pct',
      'MFE_Pct',
      'Capture_Pct',
      'Note',
    ].join(',');
    const rows = filteredTrades.map((t) =>
      [
        new Date(t.closedAt).toISOString(),
        t.symbol,
        t.timeframe ?? '',
        t.marketMode,
        t.direction,
        t.leverage,
        t.entryPrice,
        t.exitPrice,
        t.exitReason,
        t.feesUsdt.toFixed(4),
        t.netPnlUsdt.toFixed(2),
        (t.maePct ?? 0).toFixed(2),
        (t.mfePct ?? 0).toFixed(2),
        t.captureRatioPct ?? 0,
        `"${(t.journalNote || '').replace(/"/g, '""')}"`,
      ].join(','),
    );
    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `quantpulse-journal-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  let unrealizedTotal = 0;
  let lockedMargin = 0;
  for (const pos of portfolio.positions) {
    const mark =
      priceMap.get(`${pos.marketMode}:${pos.symbol}`) ?? priceMap.get(pos.symbol) ?? pos.entryPrice;
    const { netPnlUsdt } = calcUnrealizedPnl(pos, mark, config.bnbFeeDiscount);
    unrealizedTotal += netPnlUsdt;
    lockedMargin += pos.marginUsdt;
  }

  const totalEquity = portfolio.balanceUsdt + lockedMargin + unrealizedTotal;
  const totalReturnPct =
    portfolio.initialBalanceUsdt > 0
      ? ((totalEquity - portfolio.initialBalanceUsdt) / portfolio.initialBalanceUsdt) * 100
      : 0;

  return (
    <div className="space-y-6">
      {/* Панель стану портфеля */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              Симулятор угод (Paper Trading)
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Віртуальний рахунок із реальними комісіями Binance, прослизанням, плечем і контролем ліквідації
            </p>
          </div>

          <button
            type="button"
            onClick={onResetPortfolio}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Скинути до 10 000 USDT
          </button>
        </div>

        {killSwitch.triggered && (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-xs">
              <ShieldAlert className="h-4 w-4 text-rose-500 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-rose-600 dark:text-rose-400">
                  Автовхід призупинено захисним Kill-Switch
                </div>
                <div className="text-slate-700 dark:text-slate-300 mt-0.5">
                  {killSwitch.reasonUk}
                  {killSwitch.pausedUntil ? ` (до ${formatTimeUk(killSwitch.pausedUntil)})` : ''}
                </div>
              </div>
            </div>
            {onResumeAutoTrade && (
              <button
                type="button"
                onClick={onResumeAutoTrade}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-400 transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="h-3.5 w-3.5" />
                Відновити автоторгівлю
              </button>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pt-2">
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">Загальний капітал</div>
            <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {totalEquity.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT
            </div>
            <div
              className={`text-xs font-mono tabular-nums ${
                totalReturnPct >= 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {totalReturnPct >= 0 ? '+' : ''}
              {totalReturnPct.toFixed(2)}% від старту
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">Вільний баланс</div>
            <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {portfolio.balanceUsdt.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              У маржі: {lockedMargin.toFixed(2)} USDT
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">Нереаліз. / Денний PnL</div>
            <div
              className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                unrealizedTotal >= 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {formatUsdt(unrealizedTotal)}
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              Сьогодні: {formatUsdt(killSwitch.dailyPnlUsdt)} ({killSwitch.dailyPnlPct >= 0 ? '+' : ''}
              {killSwitch.dailyPnlPct.toFixed(2)}%) · Стопів: {killSwitch.consecutiveLosses}/
              {killSwitch.maxConsecutiveLosses || '∞'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 text-xs">
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">Автовхід по сигналу</span>
              <input
                type="checkbox"
                checked={config.autoPaperTrade}
                onChange={(e) =>
                  onUpdateConfig({ ...config, autoPaperTrade: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>
            {server247Enabled && (
              <div className="rounded bg-emerald-500/10 border border-emerald-500/25 px-2 py-1 text-[11px] text-emerald-700 dark:text-emerald-300">
                {server247Locked
                  ? '24/7 сервер активний (автовходи виконує сервер). Введіть CRON_SECRET у «Сповіщеннях», щоб бачити серверні позиції тут.'
                  : '24/7 сервер активний: входи, трейлінг і закриття угод веде сервер без розбіжностей у браузері.'}
              </div>
            )}
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">Частковий TP1 (50%)</span>
              <input
                type="checkbox"
                checked={config.partialTp1Enabled !== false}
                onChange={(e) =>
                  onUpdateConfig({ ...config, partialTp1Enabled: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">Беззбитковість на TP1</span>
              <input
                type="checkbox"
                checked={config.autoBreakevenAtTp1}
                onChange={(e) =>
                  onUpdateConfig({ ...config, autoBreakevenAtTp1: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">Рання БЗ 15m (1.0× SL)</span>
              <input
                type="checkbox"
                checked={config.earlyBreakeven15mCloseEnabled === true}
                onChange={(e) =>
                  onUpdateConfig({ ...config, earlyBreakeven15mCloseEnabled: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">ATR трейлінг після TP1</span>
              <input
                type="checkbox"
                checked={config.atrTrailingEnabled !== false}
                onChange={(e) =>
                  onUpdateConfig({
                    ...config,
                    atrTrailingEnabled: e.target.checked,
                    atrTrailingMult: config.atrTrailingMult ?? 1.5,
                  })
                }
                className="accent-sky-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">Знижка комісії BNB</span>
              <input
                type="checkbox"
                checked={config.bnbFeeDiscount}
                onChange={(e) =>
                  onUpdateConfig({ ...config, bnbFeeDiscount: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>
          </div>
        </div>

        {/* Правило розрахунку суми та плеча для нових угод */}
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3.5 space-y-3 text-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-200">
                Розмір маржі та кредитне плече для нових угод
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Працює для швидкого входу зі сканера й автовходу; у терміналі можна змінити окремо для кожної угоди
              </div>
            </div>

            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5 self-start sm:self-auto">
              <button
                type="button"
                onClick={() => onUpdateConfig({ ...config, positionSizingMode: 'risk' })}
                className={`px-3 py-1 rounded-md font-medium transition-colors whitespace-nowrap ${
                  (config.positionSizingMode ?? 'risk') === 'risk'
                    ? 'bg-sky-500 text-slate-950 font-semibold'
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
                className={`px-3 py-1 rounded-md font-medium transition-colors whitespace-nowrap ${
                  config.positionSizingMode === 'fixed_margin'
                    ? 'bg-sky-500 text-slate-950 font-semibold'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Фіксована сума (USDT)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {(config.positionSizingMode ?? 'risk') === 'fixed_margin' ? (
              <div className="sm:col-span-2 space-y-1.5">
                <label
                  htmlFor="sim-fixed-margin"
                  className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-300"
                >
                  <span>Маржа на 1 угоду:</span>
                  <span className="font-mono tabular-nums text-sky-500">
                    {config.fixedMarginUsdt ?? 500} USDT
                  </span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="sim-fixed-margin"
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
                    className="w-32 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                  {[100, 250, 500, 1000].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => onUpdateConfig({ ...config, fixedMarginUsdt: amt })}
                      className={`rounded-md px-2.5 py-1 font-mono transition-colors ${
                        (config.fixedMarginUsdt ?? 500) === amt
                          ? 'bg-sky-500 text-slate-950 font-semibold'
                          : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:border-sky-500'
                      }`}
                    >
                      {amt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <div>
                  <label
                    htmlFor="sim-risk-pct"
                    className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    <span>Ризик на угоду</span>
                    <span className="font-mono tabular-nums">{config.riskPerTradePct}%</span>
                  </label>
                  <input
                    id="sim-risk-pct"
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
                <div>
                  <label
                    htmlFor="sim-max-share"
                    className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    <span>Ліміт маржі на угоду</span>
                    <span className="font-mono tabular-nums">{config.maxMarginSharePct ?? 35}%</span>
                  </label>
                  <input
                    id="sim-max-share"
                    type="range"
                    min={5}
                    max={50}
                    step={5}
                    value={config.maxMarginSharePct ?? 35}
                    onChange={(e) =>
                      onUpdateConfig({ ...config, maxMarginSharePct: Number(e.target.value) })
                    }
                    className="w-full accent-sky-500"
                  />
                </div>
              </>
            )}

            <div>
              <label
                htmlFor="sim-leverage"
                className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                <span>Кредитне плече</span>
                <span className="font-mono tabular-nums">
                  {config.marketMode === 'spot' ? '1x (Спот)' : `${config.leverage}x`}
                </span>
              </label>
              <input
                id="sim-leverage"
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

          <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={config.correlationFilterEnabled !== false}
                onChange={(e) =>
                  onUpdateConfig({ ...config, correlationFilterEnabled: e.target.checked })
                }
                className="accent-sky-500"
              />
              <span>Фільтр кореляції активів (поріг {Math.round((config.correlationThreshold ?? 0.78) * 100)}%)</span>
            </label>

            {config.correlationFilterEnabled !== false && (
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'warn', label: 'Попереджати' },
                    { id: 'halve', label: 'Маржа -50%' },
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
                        : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/80 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={config.antiManipulationEnabled !== false}
                onChange={(e) =>
                  onUpdateConfig({ ...config, antiManipulationEnabled: e.target.checked })
                }
                className="accent-sky-500"
              />
              <span>Фільтр маніпуляцій (Anti-Whip / SFP)</span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-slate-600 dark:text-slate-400">
                Макс. в один напрямок ({portfolio.positions.filter((p) => p.direction === 'LONG').length} LONG ·{' '}
                {portfolio.positions.filter((p) => p.direction === 'SHORT').length} SHORT):
              </span>
              <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, maxSameDirectionPositions: n })}
                    className={`px-2 py-0.5 text-[11px] font-mono rounded transition-colors ${
                      (config.maxSameDirectionPositions ?? 2) === n
                        ? 'bg-sky-500 text-slate-950 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/80 grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label
                htmlFor="sim-daily-loss-limit"
                className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                <span>Kill-Switch: денний ліміт</span>
                <span className="font-mono tabular-nums text-rose-500">
                  {(config.dailyLossLimitPct ?? 5) === 0
                    ? 'Вимкнено'
                    : `-${config.dailyLossLimitPct ?? 5}%`}
                </span>
              </label>
              <input
                id="sim-daily-loss-limit"
                type="range"
                min={0}
                max={15}
                step={0.5}
                value={config.dailyLossLimitPct ?? 5}
                onChange={(e) =>
                  onUpdateConfig({ ...config, dailyLossLimitPct: Number(e.target.value) })
                }
                className="w-full accent-rose-500"
              />
            </div>

            <div>
              <div className="font-medium text-slate-700 dark:text-slate-300 mb-1">
                Kill-Switch: стопів поспіль
              </div>
              <div
                className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5"
                role="group"
                aria-label="Ліміт збиткових угод поспіль"
              >
                {[
                  { v: 0, label: 'Вимк' },
                  { v: 2, label: '2' },
                  { v: 3, label: '3' },
                  { v: 4, label: '4' },
                  { v: 5, label: '5' },
                ].map((opt) => (
                  <button
                    key={opt.v}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, maxConsecutiveLosses: opt.v })}
                    className={`px-2.5 py-0.5 text-[11px] font-mono rounded transition-colors ${
                      (config.maxConsecutiveLosses ?? 3) === opt.v
                        ? 'bg-rose-500 text-white font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="font-medium text-slate-700 dark:text-slate-300 mb-1">
                ATR трейлінг {(config.atrTrailingMult ?? 1.5).toFixed(1)}× (R:R {config.slAtrMult ?? 1.5} / {config.tp1AtrMult ?? 2.1} / {config.tp2AtrMult ?? 3.6})
              </div>
              <div
                className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5"
                role="group"
                aria-label="Множник ATR трейлінгу"
              >
                {[1.2, 1.5, 2.0, 2.2, 2.5].map((mult) => (
                  <button
                    key={mult}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, atrTrailingMult: mult })}
                    className={`px-2 py-0.5 text-[11px] font-mono rounded transition-colors ${
                      Math.abs((config.atrTrailingMult ?? 1.5) - mult) < 0.05
                        ? 'bg-sky-500 text-slate-950 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {mult}×
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/80 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <span className="font-medium text-slate-700 dark:text-slate-300 shrink-0">
              Профілі параметрів під таймфрейм:
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {TIMEFRAME_STRATEGY_PROFILES.map((prof) => {
                const isActive =
                  config.timeframe === prof.timeframe &&
                  Math.abs((config.tp1AtrMult ?? 2.1) - (prof.patch.tp1AtrMult ?? 2.1)) < 0.05 &&
                  Math.abs((config.tp2AtrMult ?? 3.6) - (prof.patch.tp2AtrMult ?? 3.6)) < 0.05 &&
                  (config.earlyBreakeven15mCloseEnabled === true) ===
                    (prof.patch.earlyBreakeven15mCloseEnabled === true);
                return (
                  <button
                    key={prof.id}
                    type="button"
                    onClick={() => onUpdateConfig({ ...config, ...prof.patch })}
                    className={`rounded-md border px-2.5 py-1 text-left transition-colors ${
                      isActive
                        ? 'border-sky-500 bg-sky-500 text-slate-950 font-semibold'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:border-sky-500'
                    }`}
                  >
                    <span>{prof.labelUk}</span>
                    <span className="ml-1.5 font-mono text-[10px] opacity-85">{prof.subtitleUk}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800/80 grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label
                htmlFor="sim-sl-mult"
                className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                <span>Stop-Loss (ATR)</span>
                <span className="font-mono tabular-nums text-rose-500">
                  {(config.slAtrMult ?? 1.5).toFixed(1)}×
                </span>
              </label>
              <input
                id="sim-sl-mult"
                type="number"
                min={0.8}
                max={3.5}
                step={0.1}
                value={config.slAtrMult ?? 1.5}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) {
                    onUpdateConfig({ ...config, slAtrMult: Math.max(0.8, Math.min(3.5, v)) });
                  }
                }}
                onBlur={() => onUpdateConfig({ ...config, ...sanitizeStrategyGeometry(config) })}
                className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="sim-tp1-mult"
                className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                <span>Ціль TP1 (ATR)</span>
                <span className="font-mono tabular-nums text-emerald-500">
                  {(config.tp1AtrMult ?? 2.1).toFixed(1)}×
                </span>
              </label>
              <input
                id="sim-tp1-mult"
                type="number"
                min={1.2}
                max={6.0}
                step={0.1}
                value={config.tp1AtrMult ?? 2.1}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) {
                    onUpdateConfig({ ...config, tp1AtrMult: Math.max(1.2, Math.min(6.0, v)) });
                  }
                }}
                onBlur={() => onUpdateConfig({ ...config, ...sanitizeStrategyGeometry(config) })}
                className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="sim-tp2-mult"
                className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                <span>Ціль TP2 (ATR)</span>
                <span className="font-mono tabular-nums text-emerald-400">
                  {(config.tp2AtrMult ?? 3.6).toFixed(1)}×
                </span>
              </label>
              <input
                id="sim-tp2-mult"
                type="number"
                min={1.2}
                max={9.0}
                step={0.1}
                value={config.tp2AtrMult ?? 3.6}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) {
                    onUpdateConfig({ ...config, tp2AtrMult: Math.max(1.2, Math.min(9.0, v)) });
                  }
                }}
                onBlur={() => onUpdateConfig({ ...config, ...sanitizeStrategyGeometry(config) })}
                className={`w-full rounded-md border bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 ${
                  geomValidation.hasBlockingError
                    ? 'border-amber-500 focus:outline-none'
                    : 'border-slate-300 dark:border-slate-700'
                }`}
              />
            </div>
          </div>

          {geomValidation.warnings.length > 0 && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300 space-y-0.5">
              {geomValidation.warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Відкриті позиції */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100">
          Активні позиції ({portfolio.positions.length})
        </div>

        {portfolio.positions.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Немає активних позицій. Відкрийте угоду зі сканера або терміналу чи увімкніть «Автовхід по сигналу».
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Пара / Ринок</th>
                  <th className="py-2.5 px-3 text-right">Вхід</th>
                  <th className="py-2.5 px-3 text-right">Поточна</th>
                  <th className="py-2.5 px-3 text-right">SL / TP1 / TP2</th>
                  <th className="py-2.5 px-3 text-right">Ліквідація</th>
                  <th className="py-2.5 px-3 text-right">Нереаліз. PnL</th>
                  <th className="py-2.5 px-4 text-right">Дія</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 font-mono tabular-nums">
                {portfolio.positions.map((pos) => {
                  const mark =
                    priceMap.get(`${pos.marketMode}:${pos.symbol}`) ??
                    priceMap.get(pos.symbol) ??
                    pos.entryPrice;
                  const { netPnlUsdt, roiPct } = calcUnrealizedPnl(pos, mark, config.bnbFeeDiscount);
                  return (
                    <tr key={pos.id}>
                      <td className="py-2.5 px-4 font-sans">
                        <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {pos.symbol} · {pos.direction} ({pos.leverage}x) ·{' '}
                          {pos.timeframe ? (
                            <span className="text-sky-500">{pos.timeframe}</span>
                          ) : (
                            <span
                              className="text-slate-400 dark:text-slate-500 font-normal"
                              title="Угоду відкрито до додавання таймфрейму, тому він не зберігся"
                            >
                              ТФ н/д
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {pos.marketMode === 'futures' ? 'Фʼючерси' : 'Спот'}
                          {pos.tp1Hit ? ' · TP1 (50% зафікс.)' : ''}
                          {pos.trailingActive
                            ? ' · ATR трейлінг активний'
                            : pos.breakevenActive
                              ? ' · Беззбитковість активна'
                              : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right">{formatPrice(pos.entryPrice)}</td>
                      <td className="py-2.5 px-3 text-right">{formatPrice(mark)}</td>
                      <td className="py-2.5 px-3 text-right">
                        <span className="text-rose-500">{formatPrice(pos.stopLoss)}</span> /{' '}
                        <span className="text-emerald-500">{formatPrice(pos.takeProfit1)}</span> /{' '}
                        <span className="text-emerald-400">{formatPrice(pos.takeProfit2)}</span>
                      </td>
                      <td className="py-2.5 px-3 text-right text-amber-500">
                        {pos.liquidationPrice ? formatPrice(pos.liquidationPrice) : '—'}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-semibold ${
                          netPnlUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        <div>
                          {formatUsdt(netPnlUsdt)} ({roiPct >= 0 ? '+' : ''}
                          {roiPct.toFixed(1)}%)
                        </div>
                        <div className="text-[10px] font-normal text-slate-500">
                          MAE -{(pos.maePct ?? 0).toFixed(2)}% · MFE +{(pos.mfePct ?? 0).toFixed(2)}%
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => onClosePosition(pos.id, mark)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-sans font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          Закрити
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Власний торговий щоденник із MAE/MFE-метриками */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Торговий щоденник із MAE / MFE-метриками ({portfolio.closedTrades.length})
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {diagnostics.insightUk}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'Усі' },
                { id: 'wins', label: 'Прибуткові' },
                { id: 'losses', label: 'Збиткові' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setJournalFilter(f.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  journalFilter === f.id
                    ? 'bg-sky-500 text-slate-950 font-semibold'
                    : 'border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {f.label}
              </button>
            ))}

            {portfolio.closedTrades.length > 0 && (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" />
                CSV
              </button>
            )}
          </div>
        </div>

        {portfolio.closedTrades.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 text-xs">
            <div>
              <div className="text-slate-500 dark:text-slate-400">Середній просів (MAE)</div>
              <div className="mt-0.5 font-mono font-semibold text-rose-500">
                -{diagnostics.avgMaePct.toFixed(2)}%
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Середній потенціал (MFE)</div>
              <div className="mt-0.5 font-mono font-semibold text-emerald-500">
                +{diagnostics.avgMfePct.toFixed(2)}%
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Захоплення руху</div>
              <div className="mt-0.5 font-mono font-semibold text-sky-500">
                {diagnostics.avgCaptureRatioPct}%
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">MAE у виграшних</div>
              <div className="mt-0.5 font-mono font-semibold text-slate-800 dark:text-slate-200">
                -{diagnostics.winAvgMaePct.toFixed(2)}%
              </div>
            </div>
          </div>
        )}

        {filteredTrades.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Історія закритих угод за вибраним фільтром порожня.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Закрито</th>
                  <th className="py-2.5 px-3">Пара / Напрямок</th>
                  <th className="py-2.5 px-3 text-right">Вхід → Вихід</th>
                  <th className="py-2.5 px-3">Причина</th>
                  <th className="py-2.5 px-3 text-right">MAE / MFE</th>
                  <th className="py-2.5 px-3 text-right">Чистий PnL</th>
                  <th className="py-2.5 px-4">Нотатка</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70 font-mono tabular-nums">
                {filteredTrades.slice(0, 50).map((t) => (
                  <tr key={t.id}>
                    <td className="py-2 px-4 font-sans text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimeUk(t.closedAt)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className="font-semibold">{t.symbol}</span> ·{' '}
                      <span className={t.direction === 'LONG' ? 'text-emerald-500' : 'text-rose-500'}>
                        {t.direction} {t.leverage}x
                      </span>{' '}
                      ·{' '}
                      {t.timeframe ? (
                        <span className="text-sky-500">{t.timeframe}</span>
                      ) : (
                        <span
                          className="text-slate-400 dark:text-slate-500"
                          title="Угоду відкрито до додавання таймфрейму, тому він не зберігся"
                        >
                          ТФ н/д
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      {formatPrice(t.entryPrice)} → {formatPrice(t.exitPrice)}
                    </td>
                    <td className="py-2 px-3 font-sans whitespace-nowrap">{formatExitReasonUk(t.exitReason)}</td>
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      <span className="text-rose-500">-{(t.maePct ?? 0).toFixed(2)}%</span>
                      {' / '}
                      <span className="text-emerald-500">+{(t.mfePct ?? 0).toFixed(2)}%</span>
                      {typeof t.captureRatioPct === 'number' && t.captureRatioPct > 0 && (
                        <div className="text-[10px] text-slate-500">
                          Захопл. {t.captureRatioPct}%
                        </div>
                      )}
                    </td>
                    <td
                      className={`py-2 px-3 text-right font-semibold whitespace-nowrap ${
                        t.netPnlUsdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      <div>{formatUsdt(t.netPnlUsdt)}</div>
                      <div className="text-[10px] font-normal text-slate-500">
                        ком. -{t.feesUsdt.toFixed(2)}
                      </div>
                    </td>
                    <td className="py-2 px-4 font-sans min-w-[160px]">
                      {editingNoteId === t.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            onUpdateTradeNote(t.id, noteDraft);
                            setEditingNoteId(null);
                          }}
                          className="flex items-center gap-1"
                        >
                          <input
                            type="text"
                            value={noteDraft}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="Короткий висновок..."
                            aria-label="Нотатка по угоді"
                            className="w-36 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[11px] text-slate-900 dark:text-slate-100"
                            autoFocus
                          />
                          <button
                            type="submit"
                            className="rounded bg-sky-500 px-2 py-0.5 text-[11px] font-semibold text-slate-950"
                          >
                            ОК
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingNoteId(t.id);
                            setNoteDraft(t.journalNote || '');
                          }}
                          className="inline-flex items-center gap-1 text-left text-[11px] text-slate-500 hover:text-sky-500 transition-colors"
                        >
                          <MessageSquarePlus className="h-3 w-3 shrink-0" />
                          <span>{t.journalNote ? t.journalNote : 'Додати нотатку'}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
