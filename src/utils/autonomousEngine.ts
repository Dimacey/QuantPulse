import {
  assessSignalCorrelation,
  calcPositionSize,
  evaluateKillSwitch,
  evaluatePositionAcrossCandles,
  evaluatePositionTick,
  openPaperPosition,
  sanitizeStrategyGeometry,
} from './paperTrading';
import { evaluateSetupFreshness } from './setupFreshness';
import type {
  AlertLogItem,
  AutonomousBotState,
  AutonomousStatusResponse,
  AutonomousTickLog,
  BotConfig,
  ClosedPaperTrade,
  DataSourceType,
  ExitReason,
  MarketMode,
  PaperPosition,
  PortfolioState,
  SignalAnalysis,
  StorageDriver,
  TabAnalyticsState,
  Timeframe,
  TradeOrderOverride,
} from './types';

export const DEFAULT_AUTONOMOUS_BOT_CONFIG: BotConfig = {
  watchlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'],
  marketMode: 'futures',
  timeframe: '1h',
  minConfidence: 68,
  cooldownMinutes: 120,
  riskPerTradePct: 1.5,
  leverage: 5,
  positionSizingMode: 'risk',
  fixedMarginUsdt: 500,
  maxMarginSharePct: 35,
  autoBreakevenAtTp1: true,
  earlyBreakeven15mCloseEnabled: false,
  partialTp1Enabled: true,
  atrTrailingEnabled: true,
  atrTrailingMult: 1.5,
  slAtrMult: 1.5,
  tp1AtrMult: 1.8,
  tp2AtrMult: 3.2,
  mtfStrictGate: true,
  dailyLossLimitPct: 5,
  maxConsecutiveLosses: 3,
  correlationFilterEnabled: true,
  correlationThreshold: 0.78,
  correlationAction: 'halve',
  antiManipulationEnabled: true,
  maxSameDirectionPositions: 2,
  frvpPrecision: 'standard',
  autoPaperTrade: true,
  bnbFeeDiscount: false,
};

export const DEFAULT_AUTONOMOUS_PORTFOLIO: PortfolioState = {
  initialBalanceUsdt: 10_000,
  balanceUsdt: 10_000,
  positions: [],
  closedTrades: [],
  autoTradePausedUntil: null,
  autoTradePauseReason: null,
};

const VALID_TFS = new Set<Timeframe>(['5m', '15m', '1h', '4h']);
const SYMBOL_RE = /^[A-Z0-9]{4,18}$/;
export const VALID_SPA_TABS = new Set([
  'scanner',
  'terminal',
  'backtest',
  'simulator',
  'notifications',
]);

export function sanitizeTabViews(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_SPA_TABS.has(k)) continue;
    const count = Math.floor(Number(v));
    if (Number.isFinite(count) && count > 0) {
      out[k] = count;
    }
  }
  return out;
}

export function mergeTabAnalytics(
  base: TabAnalyticsState | undefined,
  deltas: Record<string, number>,
  now = Date.now(),
): TabAnalyticsState {
  const merged = sanitizeTabViews(base?.tabViews);
  for (const [k, v] of Object.entries(deltas)) {
    if (!VALID_SPA_TABS.has(k)) continue;
    const delta = Math.floor(Number(v));
    if (Number.isFinite(delta) && delta > 0) {
      merged[k] = (merged[k] ?? 0) + delta;
    }
  }
  return {
    tabViews: merged,
    updatedAt: now,
  };
}

export function sanitizeBotConfig(raw: Partial<BotConfig> | undefined | null): BotConfig {
  const base = DEFAULT_AUTONOMOUS_BOT_CONFIG;
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawList = Array.isArray(src.watchlist) ? src.watchlist : base.watchlist;
  const watchlist = rawList
    .map((s) => String(s).toUpperCase().trim())
    .filter((s) => SYMBOL_RE.test(s))
    .slice(0, 12);

  const marketMode: MarketMode = src.marketMode === 'spot' ? 'spot' : 'futures';
  const timeframe: Timeframe =
    src.timeframe && VALID_TFS.has(src.timeframe) ? src.timeframe : base.timeframe;

  const geom = sanitizeStrategyGeometry({
    slAtrMult: src.slAtrMult ?? base.slAtrMult,
    tp1AtrMult: src.tp1AtrMult ?? base.tp1AtrMult,
    tp2AtrMult: src.tp2AtrMult ?? base.tp2AtrMult,
    atrTrailingMult: src.atrTrailingMult ?? base.atrTrailingMult,
  });

  return {
    watchlist: watchlist.length > 0 ? watchlist : base.watchlist,
    marketMode,
    timeframe,
    minConfidence: Math.max(50, Math.min(95, Number(src.minConfidence) || base.minConfidence)),
    cooldownMinutes: Math.max(5, Math.min(240, Number(src.cooldownMinutes) || base.cooldownMinutes)),
    riskPerTradePct: Math.max(0.5, Math.min(5, Number(src.riskPerTradePct) || base.riskPerTradePct)),
    leverage: marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, Math.round(Number(src.leverage) || base.leverage))),
    positionSizingMode: src.positionSizingMode === 'fixed_margin' ? 'fixed_margin' : 'risk',
    fixedMarginUsdt: Math.max(10, Math.min(100_000, Number(src.fixedMarginUsdt) || 500)),
    maxMarginSharePct: Math.max(5, Math.min(50, Number(src.maxMarginSharePct) || 35)),
    autoBreakevenAtTp1: src.autoBreakevenAtTp1 !== false,
    earlyBreakeven15mCloseEnabled: src.earlyBreakeven15mCloseEnabled === true,
    partialTp1Enabled: src.partialTp1Enabled !== false,
    atrTrailingEnabled: src.atrTrailingEnabled !== false,
    atrTrailingMult: geom.atrTrailingMult,
    slAtrMult: geom.slAtrMult,
    tp1AtrMult: geom.tp1AtrMult,
    tp2AtrMult: geom.tp2AtrMult,
    mtfStrictGate: src.mtfStrictGate === true,
    dailyLossLimitPct: Math.max(0, Math.min(25, Number(src.dailyLossLimitPct ?? base.dailyLossLimitPct))),
    maxConsecutiveLosses: Math.max(
      0,
      Math.min(10, Math.round(Number(src.maxConsecutiveLosses ?? base.maxConsecutiveLosses))),
    ),
    correlationFilterEnabled: src.correlationFilterEnabled !== false,
    correlationThreshold: Math.max(0.5, Math.min(0.95, Number(src.correlationThreshold ?? 0.78))),
    correlationAction:
      src.correlationAction === 'warn' || src.correlationAction === 'block'
        ? src.correlationAction
        : 'halve',
    antiManipulationEnabled: src.antiManipulationEnabled !== false,
    maxSameDirectionPositions: Math.max(1, Math.min(5, Math.round(Number(src.maxSameDirectionPositions ?? 2)))),
    frvpPrecision:
      src.frvpPrecision === 'high' || src.frvpPrecision === 'atr_auto' ? src.frvpPrecision : 'standard',
    autoPaperTrade: src.autoPaperTrade === true,
    bnbFeeDiscount: src.bnbFeeDiscount === true,
  };
}

export function sanitizePortfolioState(raw: Partial<PortfolioState> | undefined | null): PortfolioState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_AUTONOMOUS_PORTFOLIO, positions: [], closedTrades: [] };
  }
  const initialBalanceUsdt =
    Number.isFinite(Number(raw.initialBalanceUsdt)) && Number(raw.initialBalanceUsdt) > 0
      ? Number(raw.initialBalanceUsdt)
      : 10_000;
  const balanceUsdt = Number.isFinite(Number(raw.balanceUsdt))
    ? Math.max(0, Number(raw.balanceUsdt))
    : initialBalanceUsdt;

  const positions = Array.isArray(raw.positions)
    ? raw.positions.filter(
        (p): p is PaperPosition =>
          Boolean(p && typeof p.id === 'string' && SYMBOL_RE.test(String(p.symbol || '')) && p.quantity > 0),
      )
    : [];
  const closedTrades = Array.isArray(raw.closedTrades)
    ? raw.closedTrades
        .filter(
          (t): t is ClosedPaperTrade =>
            Boolean(t && typeof t.id === 'string' && SYMBOL_RE.test(String(t.symbol || ''))),
        )
        .slice(0, 200)
    : [];

  return {
    initialBalanceUsdt,
    balanceUsdt,
    positions,
    closedTrades,
    autoTradePausedUntil:
      typeof raw.autoTradePausedUntil === 'number' && Number.isFinite(raw.autoTradePausedUntil)
        ? raw.autoTradePausedUntil
        : null,
    autoTradePauseReason: typeof raw.autoTradePauseReason === 'string' ? raw.autoTradePauseReason : null,
    killSwitchResetAt:
      typeof raw.killSwitchResetAt === 'number' && Number.isFinite(raw.killSwitchResetAt)
        ? raw.killSwitchResetAt
        : undefined,
  };
}

export function formatAutonomousExitReasonUk(reason: ExitReason): string {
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

export function isServerPortfolioAuthoritative(status: {
  enabled?: boolean;
  authorized?: boolean;
}): boolean {
  return Boolean(status.enabled && status.authorized);
}

export function buildTradeCloseAlert(
  trade: ClosedPaperTrade,
  options?: {
    source?: 'cron' | 'app';
    channels?: AlertLogItem['channels'];
    telegramStatus?: AlertLogItem['telegramStatus'];
    defaultTimeframe?: Timeframe;
  },
): AlertLogItem {
  const source = options?.source ?? 'cron';
  const isCloud = source === 'cron';
  const sign = trade.netPnlUsdt >= 0 ? '+' : '';
  const label = isCloud ? '24/7 Вихід' : 'Локальний вихід';
  return {
    id: `${isCloud ? 'srv_close_' : 'loc_close_'}${trade.id}`,
    timestamp: trade.closedAt,
    eventKind: 'trade_close',
    symbol: trade.symbol,
    marketMode: trade.marketMode,
    timeframe: trade.timeframe ?? options?.defaultTimeframe ?? '1h',
    direction: trade.direction,
    confidenceScore: trade.confidenceScore,
    entryPrice: trade.entryPrice,
    stopLoss: trade.exitPrice,
    takeProfit1: trade.exitPrice,
    takeProfit2: trade.exitPrice,
    exitPrice: trade.exitPrice,
    exitReason: trade.exitReason,
    netPnlUsdt: trade.netPnlUsdt,
    pnlPct: trade.pnlPct,
    marginUsdt: trade.marginUsdt,
    leverage: trade.leverage,
    channels: options?.channels ?? (isCloud ? ['cron'] : ['app']),
    telegramStatus: options?.telegramStatus ?? 'skipped',
    message: `${label} · ${formatAutonomousExitReasonUk(trade.exitReason)} · ${sign}${trade.netPnlUsdt.toFixed(2)} USDT (${sign}${trade.pnlPct.toFixed(2)}%)`,
  };
}

export function sanitizeAlertEvents(raw: unknown): AlertLogItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is AlertLogItem =>
        Boolean(
          item &&
            typeof item.id === 'string' &&
            typeof item.timestamp === 'number' &&
            Number.isFinite(item.timestamp) &&
            SYMBOL_RE.test(String(item.symbol || '')) &&
            (item.direction === 'LONG' || item.direction === 'SHORT'),
        ),
    )
    .slice(0, 100);
}

export function mergeAlertLogs(
  localLogs: AlertLogItem[],
  serverLogs: AlertLogItem[],
  limit = 100,
): AlertLogItem[] {
  const merged = new Map<string, AlertLogItem>();

  // 1. Локальні браузерні записи
  for (const item of localLogs) {
    merged.set(item.id, item);
  }

  // 2. Серверні 24/7 записи мають пріоритет по id та замінюють дублікат сигналу в межах 90 с
  for (const srv of serverLogs) {
    const srvKind = srv.eventKind ?? 'signal';
    if (srvKind !== 'trade_close') {
      for (const [existingId, existing] of merged.entries()) {
        if (existingId === srv.id) continue;
        const exKind = existing.eventKind ?? 'signal';
        if (exKind === 'trade_close') continue;
        if (
          existing.marketMode === srv.marketMode &&
          existing.symbol === srv.symbol &&
          existing.timeframe === srv.timeframe &&
          existing.direction === srv.direction &&
          Math.abs(existing.timestamp - srv.timestamp) <= 90_000
        ) {
          merged.delete(existingId);
        }
      }
    }
    merged.set(srv.id, srv);
  }

  return Array.from(merged.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit);
}

export function createInitialAutonomousState(now = Date.now()): AutonomousBotState {
  return {
    version: 1,
    enabled: false,
    botConfig: { ...DEFAULT_AUTONOMOUS_BOT_CONFIG },
    minAlertConfidence: 68,
    telegramEnabled: false,
    telegramBotToken: '',
    telegramChatId: '',
    portfolio: sanitizePortfolioState(DEFAULT_AUTONOMOUS_PORTFOLIO),
    cooldownsByKey: {},
    lastTickAt: null,
    tickCount: 0,
    lastTickSummaryUk: null,
    recentTickLogs: [],
    recentAlertEvents: [],
    analytics: { tabViews: {}, updatedAt: now },
    updatedAt: now,
  };
}

export function normalizeAutonomousState(raw: unknown, now = Date.now()): AutonomousBotState {
  if (!raw || typeof raw !== 'object') {
    return createInitialAutonomousState(now);
  }
  const obj = raw as Partial<AutonomousBotState>;
  const cooldownsByKey: Record<string, number> = {};
  if (obj.cooldownsByKey && typeof obj.cooldownsByKey === 'object') {
    for (const [k, v] of Object.entries(obj.cooldownsByKey)) {
      if (typeof v === 'number' && Number.isFinite(v) && now - v < 24 * 3_600_000) {
        cooldownsByKey[k] = v;
      }
    }
  }

  const recentTickLogs: AutonomousTickLog[] = Array.isArray(obj.recentTickLogs)
    ? obj.recentTickLogs
        .filter(
          (item): item is AutonomousTickLog =>
            Boolean(item && typeof item.id === 'string' && typeof item.timestamp === 'number'),
        )
        .slice(0, 25)
    : [];

  const recentAlertEvents = sanitizeAlertEvents(obj.recentAlertEvents);

  const rawAnalytics = obj.analytics;
  const analytics: TabAnalyticsState = {
    tabViews: sanitizeTabViews(rawAnalytics?.tabViews),
    updatedAt:
      typeof rawAnalytics?.updatedAt === 'number' && Number.isFinite(rawAnalytics.updatedAt)
        ? rawAnalytics.updatedAt
        : now,
  };

  return {
    version: typeof obj.version === 'number' && obj.version > 0 ? obj.version : 1,
    enabled: obj.enabled === true,
    botConfig: sanitizeBotConfig(obj.botConfig),
    minAlertConfidence: Math.max(50, Math.min(95, Number(obj.minAlertConfidence) || 68)),
    telegramEnabled: obj.telegramEnabled === true,
    telegramBotToken: typeof obj.telegramBotToken === 'string' ? obj.telegramBotToken.trim() : '',
    telegramChatId: typeof obj.telegramChatId === 'string' ? obj.telegramChatId.trim() : '',
    portfolio: sanitizePortfolioState(obj.portfolio),
    cooldownsByKey,
    lastTickAt: typeof obj.lastTickAt === 'number' ? obj.lastTickAt : null,
    tickCount: typeof obj.tickCount === 'number' && obj.tickCount >= 0 ? obj.tickCount : 0,
    lastTickSummaryUk: typeof obj.lastTickSummaryUk === 'string' ? obj.lastTickSummaryUk : null,
    recentTickLogs,
    recentAlertEvents,
    analytics,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : now,
  };
}

export interface PositionCatchupBars {
  atr: number;
  source?: DataSourceType;
  bars: Array<{ openTime: number; closeTime: number; high: number; low: number; close: number }>;
}

export interface AutonomousTickResult {
  nextState: AutonomousBotState;
  triggeredSignals: SignalAnalysis[];
  openedPositions: PaperPosition[];
  closedTrades: ClosedPaperTrade[];
  newAlertEvents: AlertLogItem[];
  telegramMessages: string[];
  notes: string[];
  summaryUk: string;
}

export function formatAutonomousSignalTelegramHtml(
  sig: SignalAnalysis,
  openedPos?: PaperPosition,
): string {
  const dirLabel =
    sig.direction === 'LONG'
      ? '🟢 КУПІВЛЯ / LONG'
      : sig.marketMode === 'futures'
        ? '🔴 ПРОДАЖ / SHORT'
        : '🟠 ФІКСАЦІЯ / ВИХІД';
  const header = openedPos
    ? `<b>QuantPulse 24/7 · АВТО-ВХІД ${sig.symbol}</b>`
    : `<b>QuantPulse 24/7 · ${sig.symbol}</b>`;

  const lines = [
    header,
    `${dirLabel} · <b>${sig.confidenceScore}/100</b>`,
    `ТФ: ${sig.timeframe} (MTF ${sig.higherTimeframe}) · ${sig.marketMode === 'futures' ? 'Фʼючерси' : 'Спот'}`,
    `Режим: ${sig.regimeLabel}`,
    ``,
    `Вхід: <code>${sig.entryPrice.toFixed(4)}</code>`,
    `Stop-Loss: <code>${sig.stopLoss.toFixed(4)}</code>`,
    `TP1: <code>${sig.takeProfit1.toFixed(4)}</code> · TP2: <code>${sig.takeProfit2.toFixed(4)}</code>`,
    `R:R: <b>1:${sig.riskRewardRatio}</b>`,
  ];

  if (openedPos) {
    lines.push(
      `Маржа: <b>${openedPos.marginUsdt.toFixed(2)} USDT</b> (${openedPos.leverage}x)`,
    );
  }

  return lines.join('\n');
}

export function formatAutonomousTradeCloseHtml(trade: ClosedPaperTrade): string {
  const icon = trade.netPnlUsdt >= 0 ? '✅' : '🛑';
  const sign = trade.netPnlUsdt >= 0 ? '+' : '';
  return [
    `${icon} <b>QuantPulse 24/7 · ${trade.symbol} (${trade.exitReason})</b>`,
    `Напрямок: ${trade.direction} · ${trade.leverage}x`,
    `Вхід: <code>${trade.entryPrice.toFixed(4)}</code> → Вихід: <code>${trade.exitPrice.toFixed(4)}</code>`,
    `Результат: <b>${sign}${trade.netPnlUsdt.toFixed(2)} USDT (${sign}${trade.pnlPct.toFixed(2)}%)</b>`,
  ].join('\n');
}

const TG_TOKEN_FORMAT_RE = /^\d{6,16}:[A-Za-z0-9_-]{25,64}$/;
const TG_CHAT_ID_FORMAT_RE = /^-?\d{5,20}$/;

export async function sendTelegramWithRetry(params: {
  botToken: string;
  chatId: string;
  htmlText: string;
  apiBase?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; error?: string; attempts: number }> {
  const token = params.botToken.trim();
  const chatId = params.chatId.trim();
  if (!TG_TOKEN_FORMAT_RE.test(token)) {
    return { ok: false, error: 'Некоректний формат токена Telegram-бота.', attempts: 0 };
  }
  if (!TG_CHAT_ID_FORMAT_RE.test(chatId)) {
    return { ok: false, error: 'Некоректний формат Chat ID (очікується число).', attempts: 0 };
  }

  const apiBase = params.apiBase ?? 'https://api.telegram.org';
  const url = `${apiBase}/bot${token}/sendMessage`;
  const timeoutMs = params.timeoutMs ?? 8000;
  const baseRetryDelayMs = params.retryDelayMs ?? 1200;
  const maxAttempts = Math.max(1, Math.min(3, params.maxAttempts ?? 2));
  const doFetch = params.fetchImpl ?? fetch;

  let lastError = 'Мережева помилка при зверненні до Telegram Bot API.';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let shouldRetry = false;
    let retryAfterMs = baseRetryDelayMs;

    try {
      const resp = await doFetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: params.htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        parameters?: { retry_after?: number };
      };
      if (resp.ok && data.ok) {
        return { ok: true, attempts: attempt };
      }
      lastError = data.description
        ? `Telegram відхилив запит: ${data.description}`
        : `Помилка Telegram HTTP ${resp.status}`;

      if (resp.status === 429 || resp.status >= 500) {
        shouldRetry = true;
        const raSec = Number(data.parameters?.retry_after);
        if (Number.isFinite(raSec) && raSec > 0) {
          retryAfterMs = Math.min(2500, raSec * 1000);
        }
      }
    } catch {
      lastError = 'Мережева помилка при зверненні до Telegram Bot API.';
      shouldRetry = true;
    } finally {
      clearTimeout(timer);
    }

    if (!shouldRetry || attempt >= maxAttempts) {
      return { ok: false, error: lastError, attempts: attempt };
    }

    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
  }

  return { ok: false, error: lastError, attempts: maxAttempts };
}

export function runAutonomousBotTick(params: {
  state: AutonomousBotState;
  analyses: SignalAnalysis[];
  barsByPositionKey?: Map<string, PositionCatchupBars>;
  now?: number;
}): AutonomousTickResult {
  const now = params.now ?? Date.now();
  const cfg = params.state.botConfig;
  let portfolio = sanitizePortfolioState(params.state.portfolio);
  const cooldowns = { ...params.state.cooldownsByKey };

  // Очищуємо прострочені cooldown-мітки
  const cooldownMs = Math.max(5, cfg.cooldownMinutes) * 60_000;
  for (const [k, ts] of Object.entries(cooldowns)) {
    if (now - ts > Math.max(cooldownMs * 2, 12 * 3_600_000)) {
      delete cooldowns[k];
    }
  }

  const sigMap = new Map<string, SignalAnalysis>();
  for (const sig of params.analyses) {
    sigMap.set(`${sig.marketMode}:${sig.symbol}:${sig.timeframe}`, sig);
    sigMap.set(sig.symbol, sig);
  }

  const notes: string[] = [];
  const closedTrades: ClosedPaperTrade[] = [];
  const telegramMessages: string[] = [];

  // 1. Оцінюємо відкриті позиції на закриття / частковий TP1 / беззбитковість / трейлінг
  if (portfolio.positions.length > 0) {
    let balanceUsdt = portfolio.balanceUsdt;
    const nextPositions: PaperPosition[] = [];
    const newClosed: ClosedPaperTrade[] = [];

    for (const pos of portfolio.positions) {
      const tf = pos.timeframe ?? cfg.timeframe;
      const posKey = `${pos.marketMode}:${pos.symbol}:${tf}`;
      const catchup = params.barsByPositionKey?.get(posKey);
      const sig = sigMap.get(posKey) ?? sigMap.get(pos.symbol);

      // Сувора заборона: ніколи не оцінювати і не закривати реальні позиції на синтетичних офлайн-свічках
      const catchupOffline = catchup?.source === 'offline_sim';
      const liveSig = sig && sig.dataSource !== 'offline_sim' ? sig : undefined;
      const bars = !catchupOffline && catchup?.bars?.length ? catchup.bars : liveSig?.recentBars;
      const atr = !catchupOffline && catchup?.bars?.length ? catchup.atr : (liveSig?.atr ?? 0);

      if (catchupOffline && !liveSig) {
        notes.push(`Пропущено перевірку ${pos.symbol}: Binance тимчасово недоступний (офлайн-режим)`);
        nextPositions.push(pos);
        continue;
      }

      if (bars && bars.length > 0) {
        const res = evaluatePositionAcrossCandles(pos, bars, cfg, atr, now);
        balanceUsdt += res.releasedCapitalUsdt;
        newClosed.push(...res.closedTrades);
        notes.push(...res.notes);
        for (const t of res.closedTrades) {
          telegramMessages.push(formatAutonomousTradeCloseHtml(t));
        }
        if (res.updatedPos) {
          nextPositions.push(res.updatedPos);
        }
      } else if (liveSig) {
        const tick = evaluatePositionTick(pos, liveSig.price, liveSig.price, cfg, now, atr);
        balanceUsdt += tick.releasedCapitalUsdt;
        newClosed.push(...tick.closedTrades);
        if (tick.eventNote) notes.push(tick.eventNote);
        for (const t of tick.closedTrades) {
          telegramMessages.push(formatAutonomousTradeCloseHtml(t));
        }
        if (tick.updatedPos) {
          nextPositions.push(tick.updatedPos);
        }
      } else {
        if (sig?.dataSource === 'offline_sim') {
          notes.push(`Пропущено перевірку ${pos.symbol}: Binance тимчасово недоступний (офлайн-режим)`);
        }
        nextPositions.push(pos);
      }
    }

    closedTrades.push(...newClosed);
    portfolio = {
      ...portfolio,
      balanceUsdt,
      positions: nextPositions,
      closedTrades: [...newClosed.reverse(), ...portfolio.closedTrades].slice(0, 200),
    };
  }

  // 2. Перевіряємо й оновлюємо Kill-Switch (автоскидання серії після завершення 4h cooldown)
  if (portfolio.autoTradePausedUntil && portfolio.autoTradePausedUntil <= now) {
    portfolio = {
      ...portfolio,
      killSwitchResetAt: Math.max(portfolio.killSwitchResetAt ?? 0, portfolio.autoTradePausedUntil),
      autoTradePausedUntil: null,
      autoTradePauseReason: null,
    };
  }

  const triggeredSignals: SignalAnalysis[] = [];
  const openedPositions: PaperPosition[] = [];
  const minConf = Math.max(cfg.minConfidence, params.state.minAlertConfidence);
  const symbolSignalMap = new Map(params.analyses.map((s) => [s.symbol, s]));
  let skippedOfflineEntries = 0;

  for (const sig of params.analyses) {
    if (sig.dataSource === 'offline_sim') {
      skippedOfflineEntries += 1;
      continue;
    }
    const isConfirmed =
      sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT';
    if (!isConfirmed || sig.confidenceScore < minConf || sig.direction === 'NEUTRAL') {
      continue;
    }

    const cooldownKey = `${sig.marketMode}:${sig.symbol}:${sig.timeframe}`;
    const lastTs = cooldowns[cooldownKey] ?? 0;
    if (now - lastTs < cooldownMs) {
      continue;
    }
    cooldowns[cooldownKey] = now;
    triggeredSignals.push(sig);

    let openedPos: PaperPosition | undefined;
    if (params.state.enabled && cfg.autoPaperTrade) {
      const ks = evaluateKillSwitch(portfolio, cfg, now);
      if (ks.triggered) {
        if (!portfolio.autoTradePausedUntil || portfolio.autoTradePausedUntil <= now) {
          portfolio = {
            ...portfolio,
            autoTradePausedUntil: ks.pausedUntil ?? now + 4 * 3_600_000,
            autoTradePauseReason: ks.reasonUk,
          };
          if (ks.reasonUk) {
            notes.push(ks.reasonUk);
            telegramMessages.push(`⛔ <b>QuantPulse 24/7 · Kill-Switch</b>\n${ks.reasonUk}`);
          }
        }
      } else {
        const freshness = evaluateSetupFreshness(sig, { resumeAfterGap: false, now });
        const trapBlocked =
          cfg.antiManipulationEnabled !== false &&
          sig.manipulationTrap?.active &&
          (sig.manipulationTrap.kind === 'anti_whip' ||
            sig.manipulationTrap.blockedDirections.includes(sig.direction));

        if (!freshness.isFresh) {
          notes.push(`Пропущено запізнілий 24/7 вхід ${sig.symbol}: ${freshness.shortBadgeUk}`);
        } else if (!trapBlocked) {
          const corr = assessSignalCorrelation({
            candidate: sig,
            positions: portfolio.positions,
            signalsBySymbol: symbolSignalMap,
            config: cfg,
          });
          if (!corr.blocked) {
            let override: TradeOrderOverride | undefined;
            if (corr.shouldHalve) {
              const lev = cfg.marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, cfg.leverage));
              const fixedMargin =
                cfg.positionSizingMode === 'fixed_margin' ? (cfg.fixedMarginUsdt ?? 500) : undefined;
              const maxShare = (cfg.maxMarginSharePct ?? 35) / 100;
              const baseSizing = calcPositionSize({
                equityUsdt: portfolio.balanceUsdt,
                riskPct: cfg.riskPerTradePct,
                entryPrice: sig.entryPrice,
                stopLoss: sig.stopLoss,
                leverage: lev,
                marketMode: cfg.marketMode,
                maxMarginShare: maxShare,
                fixedMarginUsdt: fixedMargin,
              });
              override = {
                marginUsdt: Math.max(10, Math.round(baseSizing.marginUsdt * 0.5)),
                leverage: lev,
              };
            }
            const opened = openPaperPosition(portfolio, sig, cfg, now, 0.0004, override);
            if (opened.position) {
              portfolio = opened.portfolio;
              openedPos = opened.position;
              openedPositions.push(opened.position);
              notes.push(
                `Відкрито 24/7 ${opened.position.direction} ${opened.position.symbol} @ ${opened.position.entryPrice.toFixed(4)}`,
              );
            }
          }
        }
      }
    }

    telegramMessages.push(formatAutonomousSignalTelegramHtml(sig, openedPos));
  }

  const newAlertEvents: AlertLogItem[] = [];
  const defaultTgStatus: AlertLogItem['telegramStatus'] = params.state.telegramEnabled
    ? 'sent'
    : 'skipped';
  const defaultChannels: AlertLogItem['channels'] = params.state.telegramEnabled
    ? ['cron', 'telegram']
    : ['cron'];

  for (const t of closedTrades) {
    newAlertEvents.push(
      buildTradeCloseAlert(t, {
        source: 'cron',
        channels: defaultChannels,
        telegramStatus: defaultTgStatus,
        defaultTimeframe: cfg.timeframe,
      }),
    );
  }

  for (const sig of triggeredSignals) {
    const openedPos = openedPositions.find(
      (p) => p.symbol === sig.symbol && p.marketMode === sig.marketMode,
    );
    const dir: 'LONG' | 'SHORT' = sig.direction === 'SHORT' ? 'SHORT' : 'LONG';
    newAlertEvents.push({
      id: `srv_${openedPos ? 'entry' : 'sig'}_${sig.marketMode}_${sig.symbol}_${sig.timeframe}_${now}`,
      timestamp: now,
      eventKind: openedPos ? 'auto_entry' : 'signal',
      symbol: sig.symbol,
      marketMode: sig.marketMode,
      timeframe: sig.timeframe,
      direction: dir,
      confidenceScore: sig.confidenceScore,
      entryPrice: openedPos ? openedPos.entryPrice : sig.entryPrice,
      stopLoss: openedPos ? openedPos.stopLoss : sig.stopLoss,
      takeProfit1: openedPos ? openedPos.takeProfit1 : sig.takeProfit1,
      takeProfit2: openedPos ? openedPos.takeProfit2 : sig.takeProfit2,
      marginUsdt: openedPos?.marginUsdt,
      leverage: openedPos?.leverage,
      channels: defaultChannels,
      telegramStatus: defaultTgStatus,
      message: openedPos
        ? `24/7 Авто-вхід (${openedPos.leverage}x · маржа ${openedPos.marginUsdt.toFixed(2)} USDT) · R:R 1:${sig.riskRewardRatio}`
        : sig.summaryUk,
    });
  }

  if (skippedOfflineEntries > 0 && skippedOfflineEntries === params.analyses.length) {
    notes.push('Binance API тимчасово недоступний — відкриття й перевірку 24/7 угод призупинено');
  }

  const prevAlerts = sanitizeAlertEvents(params.state.recentAlertEvents);
  const nextAlertEvents = mergeAlertLogs(prevAlerts, newAlertEvents, 100);

  const summaryUk =
    skippedOfflineEntries > 0 && skippedOfflineEntries === params.analyses.length
      ? `Пари: ${params.analyses.length} (офлайн-пауза) · Відкрито: 0 · Закрито: ${closedTrades.length}`
      : `Пари: ${params.analyses.length} · Сигнали: ${triggeredSignals.length} · Відкрито: ${openedPositions.length} · Закрито: ${closedTrades.length}`;
  const tickLog: AutonomousTickLog = {
    id: `tick_${now}`,
    timestamp: now,
    scannedCount: params.analyses.length,
    triggeredCount: triggeredSignals.length,
    openedCount: openedPositions.length,
    closedCount: closedTrades.length,
    telegramSent: 0,
    summaryUk,
  };

  const nextState: AutonomousBotState = {
    ...params.state,
    version: params.state.version + 1,
    portfolio,
    cooldownsByKey: cooldowns,
    lastTickAt: now,
    tickCount: params.state.tickCount + 1,
    lastTickSummaryUk: summaryUk,
    recentTickLogs: [tickLog, ...params.state.recentTickLogs].slice(0, 25),
    recentAlertEvents: nextAlertEvents,
    updatedAt: now,
  };

  return {
    nextState,
    triggeredSignals,
    openedPositions,
    closedTrades,
    newAlertEvents,
    telegramMessages,
    notes,
    summaryUk,
  };
}

export function maskAutonomousStateForClient(params: {
  state: AutonomousBotState;
  storageDriver: StorageDriver;
  bucketName: string | null;
  objectName: string;
  requiresSecret: boolean;
  authorized: boolean;
}): AutonomousStatusResponse {
  const { state, storageDriver, bucketName, objectName, requiresSecret, authorized } = params;
  const realizedPnlUsdt = Number(
    state.portfolio.closedTrades.reduce((s, t) => s + t.netPnlUsdt, 0).toFixed(2),
  );

  return {
    ok: true,
    authorized,
    requiresSecret,
    storageDriver,
    bucketName,
    objectName,
    enabled: state.enabled,
    hasTelegramToken: state.telegramBotToken.trim().length > 0,
    hasTelegramChatId: state.telegramChatId.trim().length > 0,
    telegramEnabled: state.telegramEnabled,
    minAlertConfidence: state.minAlertConfidence,
    botConfig: authorized ? state.botConfig : null,
    portfolio: authorized ? state.portfolio : null,
    portfolioSummary: {
      balanceUsdt: Number(state.portfolio.balanceUsdt.toFixed(2)),
      openPositionsCount: state.portfolio.positions.length,
      closedTradesCount: state.portfolio.closedTrades.length,
      realizedPnlUsdt,
    },
    lastTickAt: state.lastTickAt,
    tickCount: state.tickCount,
    lastTickSummaryUk: state.lastTickSummaryUk,
    recentTickLogs: authorized ? state.recentTickLogs : [],
    recentAlertEvents: authorized ? (state.recentAlertEvents ?? []) : [],
    updatedAt: state.updatedAt,
  };
}

export function shouldRunAwakeAutonomousCheck(params: {
  hasConnectedClients: boolean;
  enabledHint: boolean | null;
  hasConfirmedSignal: boolean;
  lastCheckAt: number;
  now?: number;
}): boolean {
  if (!params.hasConnectedClients) return false;
  const now = params.now ?? Date.now();
  const elapsed = Math.max(0, now - params.lastCheckAt);

  // Коли 24/7 режим явно вимкнений на сервері — опитуємо сховище не частіше разу на 5 хв
  if (params.enabledHint === false) {
    return elapsed >= 5 * 60_000;
  }

  // Як тільки сканер зафіксував підтверджений сигнал — запускаємо 24/7 вхід негайно (мінімальний бар'єр 12 с)
  if (params.hasConfirmedSignal) {
    return elapsed >= 12_000;
  }

  // Поки вкладка відкрита — підтримуємо автономний контроль позицій щохвилини навіть при затримці зовнішнього cron
  return elapsed >= 60_000;
}

export function shouldPersistAwakeTickResult(params: {
  tickResult: AutonomousTickResult;
  previousLastTickAt: number | null;
  previousOpenPositionsCount?: number;
  hasPendingTabAnalytics?: boolean;
  now?: number;
}): boolean {
  const { tickResult, previousLastTickAt, previousOpenPositionsCount = 0, hasPendingTabAnalytics = false } =
    params;
  const now = params.now ?? Date.now();

  if (
    tickResult.triggeredSignals.length > 0 ||
    tickResult.openedPositions.length > 0 ||
    tickResult.closedTrades.length > 0 ||
    tickResult.notes.length > 0 ||
    hasPendingTabAnalytics
  ) {
    return true;
  }

  if (previousOpenPositionsCount > 0 && (previousLastTickAt === null || now - previousLastTickAt >= 60_000)) {
    return true;
  }

  return previousLastTickAt === null || now - previousLastTickAt >= 5 * 60_000;
}

