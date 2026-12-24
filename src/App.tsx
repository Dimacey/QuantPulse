import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  DatabaseBackup,
  KeyRound,
  Moon,
  Printer,
  Sun,
  X,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { ApiKeyModal } from './components/ApiKeyModal';
import { DataBackupModal } from './components/DataBackupModal';
import { PrintPreviewModal } from './components/PrintPreviewModal';
import { ScannerView } from './components/ScannerView';
import { TerminalView } from './components/TerminalView';
import { BacktestView } from './components/BacktestView';
import { SimulatorView } from './components/SimulatorView';
import { NotificationsView } from './components/NotificationsView';
import {
  STORAGE_KEYS,
  getSavedGeminiKey,
  playSignalChime,
  sendBrowserNotification,
} from './utils/clientApi';
import {
  buildTradeCloseAlert,
  isServerPortfolioAuthoritative,
  mergeAlertLogs,
} from './utils/autonomousEngine';
import { fetchDirectBinanceAnalysis } from './utils/binanceDirectFallback';
import { recalcChannelPosition } from './utils/indicators';
import {
  assessSignalCorrelation,
  calcPositionSize,
  closePositionManually,
  evaluateKillSwitch,
  evaluatePositionAcrossCandles,
  evaluatePositionTick,
  openPaperPosition,
} from './utils/paperTrading';
import {
  evaluateBrowserAutoEntryGate,
  evaluateSetupFreshness,
  isSessionResumeGap,
  pruneCooldownMap,
} from './utils/setupFreshness';
import type {
  AlertLogItem,
  AutonomousStatusResponse,
  BacktestResult,
  BotConfig,
  HealthResponse,
  NotificationConfig,
  PortfolioState,
  SetupFreshnessInfo,
  SignalAnalysis,
  TradeOrderOverride,
} from './utils/types';

type ActiveTab = 'scanner' | 'terminal' | 'backtest' | 'simulator' | 'notifications';

const DEFAULT_CONFIG: BotConfig = {
  watchlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'],
  marketMode: 'futures',
  timeframe: '15m',
  minConfidence: 68,
  cooldownMinutes: 30,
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
  tp1AtrMult: 2.1,
  tp2AtrMult: 3.6,
  mtfStrictGate: false,
  dailyLossLimitPct: 5,
  maxConsecutiveLosses: 3,
  correlationFilterEnabled: true,
  correlationThreshold: 0.78,
  correlationAction: 'halve',
  antiManipulationEnabled: true,
  maxSameDirectionPositions: 2,
  frvpPrecision: 'standard',
  autoPaperTrade: false,
  bnbFeeDiscount: false,
};

const DEFAULT_PORTFOLIO: PortfolioState = {
  initialBalanceUsdt: 10_000,
  balanceUsdt: 10_000,
  positions: [],
  closedTrades: [],
};

const DEFAULT_NOTIFICATIONS: NotificationConfig = {
  browserAlertsEnabled: false,
  soundEnabled: true,
  telegramEnabled: false,
  telegramBotToken: '',
  telegramChatId: '',
  minAlertConfidence: 68,
  cronWebhookSecret: '',
};

function loadJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

function loadArrayStorage<T>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function loadSavedCooldownMap(): Map<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.BROWSER_COOLDOWNS);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, number>;
    return new Map(Object.entries(pruneCooldownMap(parsed, Date.now())));
  } catch {
    return new Map();
  }
}

function persistCooldownMap(map: Map<string, number>): void {
  try {
    const obj = pruneCooldownMap(Object.fromEntries(map.entries()), Date.now());
    localStorage.setItem(STORAGE_KEYS.BROWSER_COOLDOWNS, JSON.stringify(obj));
  } catch {
    // ігноруємо
  }
}

function loadLastBrowserActiveAt(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.BROWSER_LAST_ACTIVE);
    if (!raw) return null;
    const val = Number(raw);
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

function touchBrowserActiveAt(ts = Date.now()): void {
  try {
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_ACTIVE, String(ts));
  } catch {
    // ігноруємо
  }
}

const NAV_TABS: Array<{ id: ActiveTab; label: string }> = [
  { id: 'scanner', label: 'Сканер' },
  { id: 'terminal', label: 'Термінал' },
  { id: 'backtest', label: 'Бектест' },
  { id: 'simulator', label: 'Симулятор' },
  { id: 'notifications', label: 'Сповіщення' },
];

function QuantPulseApp() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('scanner');
  const [darkTheme, setDarkTheme] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.THEME) !== 'light';
    } catch {
      return true;
    }
  });

  const [botConfig, setBotConfig] = useState<BotConfig>(() =>
    loadJsonStorage(STORAGE_KEYS.BOT_CONFIG, DEFAULT_CONFIG),
  );
  const [portfolio, setPortfolio] = useState<PortfolioState>(() =>
    loadJsonStorage(STORAGE_KEYS.PORTFOLIO, DEFAULT_PORTFOLIO),
  );
  const [notifications, setNotifications] = useState<NotificationConfig>(() => {
    const loaded = loadJsonStorage(STORAGE_KEYS.NOTIFICATIONS, DEFAULT_NOTIFICATIONS);
    return { ...loaded, cronWebhookSecret: '' };
  });
  const [alertLog, setAlertLog] = useState<AlertLogItem[]>(() =>
    loadArrayStorage<AlertLogItem>(STORAGE_KEYS.ALERT_LOG),
  );

  const [signals, setSignals] = useState<SignalAnalysis[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState<string>(botConfig.watchlist[0] || 'BTCUSDT');
  const [terminalAnalysis, setTerminalAnalysis] = useState<SignalAnalysis | null>(null);
  const [loadingScan, setLoadingScan] = useState(false);
  const [loadingTerminal, setLoadingTerminal] = useState(false);
  const [lastBacktest, setLastBacktest] = useState<BacktestResult | null>(null);
  const [toast, setToast] = useState<{ id: number; title: string; body: string } | null>(null);

  const [apiKeyModalOpen, setApiKeyModalOpen] = useState(false);
  const [byokNotice, setByokNotice] = useState<string | undefined>(undefined);
  const [backupModalOpen, setBackupModalOpen] = useState(false);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [hasSavedKey, setHasSavedKey] = useState(() => Boolean(getSavedGeminiKey()));
  const [healthInfo, setHealthInfo] = useState<HealthResponse | null>(null);
  const [serverAutonomous, setServerAutonomous] = useState<{
    checked: boolean;
    enabled: boolean;
    authorized: boolean;
    requiresSecret: boolean;
    telegramActive: boolean;
    minAlertConfidence: number;
    lastTickAt: number | null;
    serverTimeframe: BotConfig['timeframe'] | null;
    serverMarketMode: BotConfig['marketMode'] | null;
    serverWatchlist: string[];
  }>({
    checked: false,
    enabled: false,
    authorized: false,
    requiresSecret: false,
    telegramActive: false,
    minAlertConfidence: 68,
    lastTickAt: null,
    serverTimeframe: null,
    serverMarketMode: null,
    serverWatchlist: [],
  });
  const [lastScanWasResumeGap, setLastScanWasResumeGap] = useState(false);
  const [freshnessBySymbol, setFreshnessBySymbol] = useState<Record<string, SetupFreshnessInfo>>({});
  const [liveStreamActive, setLiveStreamActive] = useState(false);
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});

  const wsRef = useRef<WebSocket | null>(null);
  const alertedTimestampRef = useRef<Map<string, number>>(loadSavedCooldownMap());
  const staleToastTimestampRef = useRef<Map<string, number>>(new Map());
  const initialLastActiveRef = useRef<number | null>(loadLastBrowserActiveAt());
  const resumeGapActiveRef = useRef<boolean>(
    isSessionResumeGap(initialLastActiveRef.current, botConfig.timeframe),
  );
  const serverAutonomousRef = useRef(serverAutonomous);
  serverAutonomousRef.current = serverAutonomous;
  const autonomousStatusReadyRef = useRef<Promise<void>>(Promise.resolve());
  const botConfigRef = useRef(botConfig);
  const notificationsRef = useRef(notifications);
  const signalsRef = useRef(signals);
  const portfolioRef = useRef(portfolio);
  const livePricesRef = useRef(livePrices);
  const selectedSymbolRef = useRef(selectedSymbol);
  const lastLiveTickAtRef = useRef(0);
  const prevClosedIdsRef = useRef<Set<string>>(new Set(portfolio.closedTrades.map((t) => t.id)));
  botConfigRef.current = botConfig;
  notificationsRef.current = notifications;
  signalsRef.current = signals;
  portfolioRef.current = portfolio;
  livePricesRef.current = livePrices;
  selectedSymbolRef.current = selectedSymbol;

  const markClosedTradesSeen = useCallback((closedTrades: PortfolioState['closedTrades'], replace = false) => {
    if (replace) {
      prevClosedIdsRef.current = new Set(closedTrades.map((t) => t.id));
      return;
    }
    for (const t of closedTrades) {
      prevClosedIdsRef.current.add(t.id);
    }
  }, []);

  const positionSymbolsKey = Array.from(
    new Set(portfolio.positions.map((p) => `${p.marketMode}:${p.symbol}:${p.timeframe ?? ''}`)),
  )
    .sort()
    .join(',');

  useEffect(() => {
    const root = document.documentElement;
    if (darkTheme) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(STORAGE_KEYS.THEME, darkTheme ? 'dark' : 'light');
    } catch {
      // ігноруємо
    }
  }, [darkTheme]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.BOT_CONFIG, JSON.stringify(botConfig));
    } catch {
      // ігноруємо
    }
  }, [botConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.PORTFOLIO, JSON.stringify(portfolio));
    } catch {
      // ігноруємо
    }
  }, [portfolio]);

  useEffect(() => {
    try {
      const { cronWebhookSecret: _secret, ...persistable } = notifications;
      localStorage.setItem(STORAGE_KEYS.NOTIFICATIONS, JSON.stringify({ ...persistable, cronWebhookSecret: '' }));
    } catch {
      // ігноруємо
    }
  }, [notifications]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.ALERT_LOG, JSON.stringify(alertLog.slice(0, 80)));
    } catch {
      // ігноруємо
    }
  }, [alertLog]);

  // Локальні автоматичні закриття угод записуємо в «Журнал сповіщень», коли користувач працює без 24/7-сервера
  useEffect(() => {
    const unseen = portfolio.closedTrades.filter((t) => !prevClosedIdsRef.current.has(t.id));
    if (unseen.length === 0) return;
    for (const t of unseen) {
      prevClosedIdsRef.current.add(t.id);
    }
    if (isServerPortfolioAuthoritative(serverAutonomousRef.current)) {
      return;
    }
    const closeAlerts = unseen.map((t) =>
      buildTradeCloseAlert(t, {
        source: 'app',
        channels: ['app'],
        telegramStatus: 'skipped',
        defaultTimeframe: botConfigRef.current.timeframe,
      }),
    );
    setAlertLog((prev) => mergeAlertLogs(prev, closeAlerts, 100));
  }, [portfolio.closedTrades]);

  // Перевірка стану середовища (Guest Strict / Dev Auto-Unlock)
  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((d: HealthResponse) => setHealthInfo(d))
      .catch(() => undefined);
  }, []);

  const applyAutonomousStatusMeta = useCallback((data: AutonomousStatusResponse) => {
    const nextInfo = {
      checked: true,
      enabled: Boolean(data.enabled),
      authorized: Boolean(data.authorized),
      requiresSecret: Boolean(data.requiresSecret),
      telegramActive: Boolean(
        data.enabled && data.telegramEnabled && data.hasTelegramToken && data.hasTelegramChatId,
      ),
      minAlertConfidence: data.minAlertConfidence ?? 68,
      lastTickAt: data.lastTickAt ?? null,
      serverTimeframe: data.botConfig?.timeframe ?? null,
      serverMarketMode: data.botConfig?.marketMode ?? null,
      serverWatchlist: data.botConfig?.watchlist ?? [],
    };
    serverAutonomousRef.current = nextInfo;
    setServerAutonomous((prev) => {
      if (
        prev.checked === nextInfo.checked &&
        prev.enabled === nextInfo.enabled &&
        prev.authorized === nextInfo.authorized &&
        prev.requiresSecret === nextInfo.requiresSecret &&
        prev.telegramActive === nextInfo.telegramActive &&
        prev.minAlertConfidence === nextInfo.minAlertConfidence &&
        prev.lastTickAt === nextInfo.lastTickAt &&
        prev.serverTimeframe === nextInfo.serverTimeframe &&
        prev.serverMarketMode === nextInfo.serverMarketMode
      ) {
        return prev;
      }
      return nextInfo;
    });

    if (data.authorized && Array.isArray(data.recentAlertEvents) && data.recentAlertEvents.length > 0) {
      const serverEvents = data.recentAlertEvents;
      setAlertLog((prev) => {
        const merged = mergeAlertLogs(prev, serverEvents, 100);
        if (
          merged.length === prev.length &&
          merged.every(
            (m, i) =>
              m.id === prev[i]?.id &&
              m.timestamp === prev[i]?.timestamp &&
              m.telegramStatus === prev[i]?.telegramStatus,
          )
        ) {
          return prev;
        }
        return merged;
      });
    }
  }, []);

  const syncAutonomousStatus = useCallback(
    async (syncNewerPortfolio = false, forcePortfolioSync = false) => {
      const secret = notificationsRef.current.cronWebhookSecret.trim();
      const headers: Record<string, string> = secret ? { 'x-cron-secret': secret } : {};
      const markChecked = () => {
        serverAutonomousRef.current = { ...serverAutonomousRef.current, checked: true };
        setServerAutonomous((prev) => (prev.checked ? prev : { ...prev, checked: true }));
      };
      try {
        const resp = await fetch('/api/bot/autonomous/status', { headers });
        if (!resp.ok) {
          markChecked();
          return;
        }
        const data = (await resp.json()) as AutonomousStatusResponse;
        if (!data?.ok) {
          markChecked();
          return;
        }
        applyAutonomousStatusMeta(data);

        // Якщо 24/7 сервер активний і має свіжіший портфель, автоматично синхронізуємо локальний вигляд
        if (
          syncNewerPortfolio &&
          data.authorized &&
          data.enabled &&
          data.portfolio &&
          (forcePortfolioSync ||
            (data.lastTickAt ?? 0) > (initialLastActiveRef.current ?? 0) ||
            data.portfolio.positions.length > 0 ||
            data.portfolio.closedTrades.length > portfolioRef.current.closedTrades.length)
        ) {
          const nextPortfolio = { ...DEFAULT_PORTFOLIO, ...data.portfolio };
          markClosedTradesSeen(nextPortfolio.closedTrades, true);
          setPortfolio(nextPortfolio);
        }
      } catch {
        markChecked();
      }
    },
    [applyAutonomousStatusMeta, markClosedTradesSeen],
  );

  const handleAutonomousStatusUpdated = useCallback(
    (status: AutonomousStatusResponse) => {
      applyAutonomousStatusMeta(status);
      if (status.authorized && status.enabled && status.portfolio) {
        const nextPortfolio = { ...DEFAULT_PORTFOLIO, ...status.portfolio };
        markClosedTradesSeen(nextPortfolio.closedTrades, true);
        setPortfolio(nextPortfolio);
      }
    },
    [applyAutonomousStatusMeta, markClosedTradesSeen],
  );

  const pushServerPortfolioSync = useCallback(
    async (
      nextPortfolio: PortfolioState,
      options?: { appendAlertEvents?: AlertLogItem[]; resetPortfolio?: boolean },
    ) => {
      if (!isServerPortfolioAuthoritative(serverAutonomousRef.current)) return;
      const secret = notificationsRef.current.cronWebhookSecret.trim();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(secret ? { 'x-cron-secret': secret } : {}),
      };
      try {
        const resp = await fetch('/api/bot/autonomous/sync', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            syncPortfolioFromClient: options?.resetPortfolio !== true,
            resetPortfolio: options?.resetPortfolio === true,
            portfolio: nextPortfolio,
            ...(options?.appendAlertEvents && options.appendAlertEvents.length > 0
              ? { appendAlertEvents: options.appendAlertEvents }
              : {}),
          }),
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as AutonomousStatusResponse;
        if (data?.ok) {
          applyAutonomousStatusMeta(data);
        }
      } catch {
        // ігноруємо тимчасовий збій мережі
      }
    },
    [applyAutonomousStatusMeta],
  );

  // Первинна синхронізація із 24/7 сервером та контроль пробудження вкладки
  useEffect(() => {
    const statusPromise = Promise.race([
      syncAutonomousStatus(true),
      new Promise<void>((resolve) => setTimeout(resolve, 1200)),
    ]);
    autonomousStatusReadyRef.current = statusPromise;

    const heartbeatTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        touchBrowserActiveAt();
      }
    }, 30_000);

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        touchBrowserActiveAt();
      } else if (document.visibilityState === 'visible') {
        const prevTs = loadLastBrowserActiveAt();
        if (isSessionResumeGap(prevTs, botConfigRef.current.timeframe)) {
          resumeGapActiveRef.current = true;
        }
        void syncAutonomousStatus(true);
      }
    };

    const handleBeforeUnload = () => touchBrowserActiveAt();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [syncAutonomousStatus]);

  // Періодична синхронізація портфеля й журналу з 24/7 сервером на випадок пропущеного WS-кадру
  useEffect(() => {
    if (!serverAutonomous.enabled || !serverAutonomous.authorized) return;
    const pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncAutonomousStatus(true, true);
      }
    }, 30_000);
    return () => clearInterval(pollTimer);
  }, [serverAutonomous.enabled, serverAutonomous.authorized, syncAutonomousStatus]);

  // Легка безкукова аналітика переглядів вкладок SPA
  const switchTab = (tab: ActiveTab) => {
    setActiveTab(tab);
    fetch('/api/analytics/tab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tab }),
    }).catch(() => undefined);
  };

  const showToast = useCallback((title: string, body: string) => {
    const id = Date.now();
    setToast({ id, title, body });
    setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
    }, 5500);
  }, []);

  const dispatchSignalAlert = useCallback(
    async (
      sig: SignalAnalysis,
      manual = false,
      batchSignals?: SignalAnalysis[],
      options?: { resumeAfterGap?: boolean },
    ) => {
      if (sig.direction === 'NEUTRAL' && !manual) return;
      const dir: 'LONG' | 'SHORT' = sig.direction === 'SHORT' ? 'SHORT' : 'LONG';
      const notifCfg = notificationsRef.current;
      const cfg = botConfigRef.current;
      const nowTs = Date.now();
      const resumeAfterGap = options?.resumeAfterGap === true;

      const alertKey = `${sig.marketMode}:${sig.symbol}:${sig.timeframe}`;
      const lastTs = alertedTimestampRef.current.get(alertKey) ?? 0;
      const cooldownActive = !manual && nowTs - lastTs < cfg.cooldownMinutes * 60_000;
      if (cooldownActive) {
        return;
      }

      if (!manual && cfg.autoPaperTrade) {
        const gate = evaluateBrowserAutoEntryGate({
          signal: sig,
          server247Enabled: serverAutonomousRef.current.enabled,
          resumeAfterGap,
          cooldownActive: false,
          now: nowTs,
        });
        setFreshnessBySymbol((prev) => ({ ...prev, [sig.symbol]: gate.freshness }));

        if (gate.reason === 'stale_setup') {
          const prevStaleToast = staleToastTimestampRef.current.get(alertKey) ?? 0;
          if (nowTs - prevStaleToast > 15 * 60_000) {
            staleToastTimestampRef.current.set(alertKey, nowTs);
            showToast(`Пропущено запізнілий вхід ${sig.symbol}`, gate.freshness.reasonUk);
          }
          return;
        }
      }

      alertedTimestampRef.current.set(alertKey, nowTs);
      persistCooldownMap(alertedTimestampRef.current);

      const msgTitle = `${sig.symbol} · ${dir} (${sig.confidenceScore}/100)`;
      const msgBody = `Вхід ${sig.entryPrice.toFixed(4)} · SL ${sig.stopLoss.toFixed(
        4,
      )} · TP1 ${sig.takeProfit1.toFixed(4)}`;

      showToast(msgTitle, msgBody);
      if (notifCfg.soundEnabled) {
        playSignalChime(dir);
      }
      if (notifCfg.browserAlertsEnabled) {
        sendBrowserNotification(msgTitle, msgBody);
      }

      const srvInfo = serverAutonomousRef.current;
      const serverMatchesSignal =
        !srvInfo.authorized ||
        (srvInfo.serverTimeframe === sig.timeframe &&
          srvInfo.serverMarketMode === sig.marketMode &&
          srvInfo.serverWatchlist.includes(sig.symbol));
      const handledByAwakeServerTelegram =
        !manual &&
        srvInfo.enabled &&
        srvInfo.telegramActive &&
        wsRef.current?.readyState === WebSocket.OPEN &&
        sig.confidenceScore >= srvInfo.minAlertConfidence &&
        serverMatchesSignal;

      let tgStatus: AlertLogItem['telegramStatus'] = 'skipped';
      if (handledByAwakeServerTelegram) {
        // 24/7 сервер із відкритим WS обробить сигнал самостійно (статус оновиться після тику сервера)
        tgStatus = 'pending';
      } else if (
        (notifCfg.telegramEnabled || manual) &&
        notifCfg.telegramBotToken.trim() &&
        notifCfg.telegramChatId.trim()
      ) {
        try {
          const resp = await fetch('/api/telegram/notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              botToken: notifCfg.telegramBotToken,
              chatId: notifCfg.telegramChatId,
              analysis: sig,
            }),
          });
          tgStatus = resp.ok ? 'sent' : 'error';
          if (manual) {
            showToast(
              resp.ok ? 'Telegram надіслано' : 'Помилка Telegram',
              resp.ok
                ? `Сигнал ${sig.symbol} доставлено у ваш чат.`
                : 'Не вдалося надіслати в Telegram. Перевірте токен і Chat ID.',
            );
          }
        } catch {
          tgStatus = 'error';
        }
      } else if (manual) {
        showToast(
          'Telegram не налаштовано',
          'Вкажіть токен бота та Chat ID у вкладці «Сповіщення».',
        );
      }

      const logItem: AlertLogItem = {
        id: `al_${sig.symbol}_${Date.now()}`,
        timestamp: Date.now(),
        symbol: sig.symbol,
        marketMode: sig.marketMode,
        timeframe: sig.timeframe,
        direction: dir,
        confidenceScore: sig.confidenceScore,
        entryPrice: sig.entryPrice,
        stopLoss: sig.stopLoss,
        takeProfit1: sig.takeProfit1,
        takeProfit2: sig.takeProfit2,
        channels: tgStatus === 'sent' ? ['app', 'telegram'] : ['app'],
        telegramStatus: tgStatus,
        message: sig.summaryUk,
      };
      setAlertLog((prev) => [logItem, ...prev].slice(0, 80));

      if (
        !manual &&
        cfg.autoPaperTrade &&
        !serverAutonomousRef.current.enabled &&
        sig.dataSource !== 'offline_sim'
      ) {
        const currentPortfolio = portfolioRef.current;
        const nowTs = Date.now();
        const ks = evaluateKillSwitch(currentPortfolio, cfg, nowTs);
        if (ks.triggered) {
          setPortfolio((prev) => {
            if (prev.autoTradePausedUntil && prev.autoTradePausedUntil > nowTs) {
              return prev;
            }
            return {
              ...prev,
              autoTradePausedUntil: ks.pausedUntil ?? nowTs + 4 * 3_600_000,
              autoTradePauseReason: ks.reasonUk,
            };
          });
          return;
        }
        if (
          cfg.antiManipulationEnabled !== false &&
          sig.manipulationTrap?.active &&
          (sig.manipulationTrap.kind === 'anti_whip' ||
            sig.manipulationTrap.blockedDirections.includes(dir))
        ) {
          return;
        }
        const liveBatch = batchSignals && batchSignals.length > 0 ? batchSignals : signalsRef.current;
        const sigMap = new Map(liveBatch.map((s) => [s.symbol, s]));
        if (!sigMap.has(sig.symbol)) sigMap.set(sig.symbol, sig);

        setPortfolio((prev) => {
          const innerNow = Date.now();
          let baseState = prev;
          if (prev.autoTradePausedUntil && prev.autoTradePausedUntil <= innerNow) {
            baseState = {
              ...prev,
              killSwitchResetAt: Math.max(prev.killSwitchResetAt ?? 0, prev.autoTradePausedUntil),
              autoTradePausedUntil: null,
              autoTradePauseReason: null,
            };
          }
          const ksInner = evaluateKillSwitch(baseState, cfg, innerNow);
          if (ksInner.triggered) {
            return {
              ...baseState,
              autoTradePausedUntil: ksInner.pausedUntil ?? innerNow + 4 * 3_600_000,
              autoTradePauseReason: ksInner.reasonUk,
            };
          }
          const corr = assessSignalCorrelation({
            candidate: sig,
            positions: baseState.positions,
            signalsBySymbol: sigMap,
            config: cfg,
          });
          if (corr.blocked) {
            return baseState;
          }
          let override: TradeOrderOverride | undefined;
          if (corr.shouldHalve) {
            const lev = cfg.marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, cfg.leverage));
            const fixedMargin =
              cfg.positionSizingMode === 'fixed_margin' ? (cfg.fixedMarginUsdt ?? 500) : undefined;
            const maxShare = (cfg.maxMarginSharePct ?? 35) / 100;
            const baseSizing = calcPositionSize({
              equityUsdt: baseState.balanceUsdt,
              riskPct: cfg.riskPerTradePct,
              entryPrice: sig.entryPrice,
              stopLoss: sig.stopLoss,
              leverage: lev,
              marketMode: cfg.marketMode,
              maxMarginShare: maxShare,
              fixedMarginUsdt: fixedMargin,
            });
            const halved = Math.max(10, Math.round(baseSizing.marginUsdt * 0.5));
            override = { marginUsdt: halved, leverage: lev };
          }
          const res = openPaperPosition(baseState, sig, cfg, innerNow, 0.0004, override);
          return res.portfolio;
        });
      }
    },
    [showToast],
  );

  // Оцінка активних позицій симулятора по реальних High/Low свічок і поточній ціні (лише у локальному режимі)
  const evaluatePortfolioWithSignals = useCallback(
    (batch: SignalAnalysis[]) => {
      if (
        batch.length === 0 ||
        !serverAutonomousRef.current.checked ||
        isServerPortfolioAuthoritative(serverAutonomousRef.current)
      ) {
        return;
      }
      const sigMap = new Map(batch.map((s) => [s.symbol, s]));
      const eventsToToast: Array<{ title: string; body: string }> = [];

      setPortfolio((prev) => {
        if (prev.positions.length === 0) return prev;
        let changed = false;
        let balanceUsdt = prev.balanceUsdt;
        const nextPositions = [];
        const newClosed = [];

        for (const pos of prev.positions) {
          const sig = sigMap.get(pos.symbol);
          if (
            !sig ||
            sig.dataSource === 'offline_sim' ||
            sig.marketMode !== pos.marketMode ||
            (pos.timeframe && pos.timeframe !== sig.timeframe)
          ) {
            nextPositions.push(pos);
            continue;
          }

          if (sig.recentBars && sig.recentBars.length > 0) {
            const res = evaluatePositionAcrossCandles(
              pos,
              sig.recentBars,
              botConfigRef.current,
              sig.atr,
            );
            if (
              res.closedTrades.length > 0 ||
              res.updatedPos?.stopLoss !== pos.stopLoss ||
              res.updatedPos?.tp1Hit !== pos.tp1Hit ||
              res.updatedPos?.highestPriceSeen !== pos.highestPriceSeen ||
              res.updatedPos?.lowestPriceSeen !== pos.lowestPriceSeen ||
              res.updatedPos?.lastBarOpenTime !== pos.lastBarOpenTime ||
              res.updatedPos?.lastBarHigh !== pos.lastBarHigh ||
              res.updatedPos?.lastBarLow !== pos.lastBarLow
            ) {
              changed = true;
            }
            if (res.closedTrades.length > 0) {
              balanceUsdt += res.releasedCapitalUsdt;
              newClosed.push(...res.closedTrades);
            }
            for (const note of res.notes) {
              eventsToToast.push({ title: 'Оновлення угоди', body: note });
            }
            if (res.updatedPos) {
              nextPositions.push(res.updatedPos);
            }
          } else {
            const tick = evaluatePositionTick(
              pos,
              sig.price,
              sig.price,
              botConfigRef.current,
              Date.now(),
              sig.atr,
            );
            if (
              tick.closedTrades.length > 0 ||
              tick.updatedPos?.stopLoss !== pos.stopLoss ||
              tick.updatedPos?.tp1Hit !== pos.tp1Hit ||
              tick.updatedPos?.highestPriceSeen !== pos.highestPriceSeen ||
              tick.updatedPos?.lowestPriceSeen !== pos.lowestPriceSeen
            ) {
              changed = true;
            }
            if (tick.closedTrades.length > 0) {
              balanceUsdt += tick.releasedCapitalUsdt;
              newClosed.push(...tick.closedTrades);
            }
            if (tick.eventNote) {
              eventsToToast.push({ title: 'Оновлення угоди', body: tick.eventNote });
            }
            if (tick.updatedPos) {
              nextPositions.push(tick.updatedPos);
            }
          }
        }

        if (!changed) return prev;
        return {
          ...prev,
          balanceUsdt,
          positions: nextPositions,
          closedTrades: [...newClosed.reverse(), ...prev.closedTrades].slice(0, 200),
        };
      });

      for (const ev of eventsToToast.slice(0, 3)) {
        showToast(ev.title, ev.body);
      }
    },
    [showToast],
  );

  // Уніфікований механізм наздоганяючої та фонової перевірки позицій по їхньому власному таймфрейму (лише локально)
  const syncPositionsViaCatchup = useCallback(
    async (positionsToSync: PortfolioState['positions'], toastTitle: string, limit = 500) => {
      if (positionsToSync.length === 0) return;
      await autonomousStatusReadyRef.current;
      if (isServerPortfolioAuthoritative(serverAutonomousRef.current)) return;
      const uniqueKeys = new Map<
        string,
        { symbol: string; marketMode: 'spot' | 'futures'; timeframe: string }
      >();
      for (const p of positionsToSync) {
        const tf = p.timeframe ?? botConfigRef.current.timeframe;
        uniqueKeys.set(`${p.marketMode}:${p.symbol}:${tf}`, {
          symbol: p.symbol,
          marketMode: p.marketMode,
          timeframe: tf,
        });
      }

      const barsByKey = new Map<
        string,
        {
          atr: number;
          bars: Array<{ openTime: number; closeTime: number; high: number; low: number; close: number }>;
        }
      >();
      await Promise.all(
        Array.from(uniqueKeys.entries()).map(async ([k, item]) => {
          try {
            const resp = await fetch(
              `/api/market/catchup-bars?symbol=${encodeURIComponent(item.symbol)}&marketMode=${item.marketMode}&timeframe=${item.timeframe}&limit=${limit}`,
            );
            if (!resp.ok) return;
            const data = (await resp.json()) as {
              source?: string;
              atr?: number;
              bars?: Array<{ openTime: number; closeTime: number; high: number; low: number; close: number }>;
            };
            if (data.source !== 'offline_sim' && Array.isArray(data.bars) && data.bars.length > 0) {
              barsByKey.set(k, { atr: data.atr ?? 0, bars: data.bars });
            }
          } catch {
            // ігноруємо тимчасовий збій мережі
          }
        }),
      );

      if (barsByKey.size === 0 || isServerPortfolioAuthoritative(serverAutonomousRef.current)) return;
      const toasts: string[] = [];
      setPortfolio((prev) => {
        if (prev.positions.length === 0) return prev;
        let changed = false;
        let balanceUsdt = prev.balanceUsdt;
        const nextPositions = [];
        const newClosed = [];

        for (const pos of prev.positions) {
          const tf = pos.timeframe ?? botConfigRef.current.timeframe;
          const payload = barsByKey.get(`${pos.marketMode}:${pos.symbol}:${tf}`);
          if (!payload) {
            nextPositions.push(pos);
            continue;
          }
          const res = evaluatePositionAcrossCandles(
            pos,
            payload.bars,
            botConfigRef.current,
            payload.atr,
          );
          if (
            res.closedTrades.length > 0 ||
            res.updatedPos?.stopLoss !== pos.stopLoss ||
            res.updatedPos?.tp1Hit !== pos.tp1Hit ||
            res.updatedPos?.highestPriceSeen !== pos.highestPriceSeen ||
            res.updatedPos?.lowestPriceSeen !== pos.lowestPriceSeen ||
            res.updatedPos?.lastBarOpenTime !== pos.lastBarOpenTime ||
            res.updatedPos?.lastBarHigh !== pos.lastBarHigh ||
            res.updatedPos?.lastBarLow !== pos.lastBarLow
          ) {
            changed = true;
          }
          if (res.closedTrades.length > 0) {
            balanceUsdt += res.releasedCapitalUsdt;
            newClosed.push(...res.closedTrades);
          }
          toasts.push(...res.notes);
          if (res.updatedPos) {
            nextPositions.push(res.updatedPos);
          }
        }

        if (!changed) return prev;
        return {
          ...prev,
          balanceUsdt,
          positions: nextPositions,
          closedTrades: [...newClosed.reverse(), ...prev.closedTrades].slice(0, 200),
        };
      });

      for (const note of toasts.slice(0, 3)) {
        showToast(toastTitle, note);
      }
    },
    [showToast],
  );

  // Наздоганяюча перевірка відкритих позицій при відновленні сесії (кожна — по своєму ТФ)
  useEffect(() => {
    if (portfolioRef.current.positions.length === 0) return;
    void syncPositionsViaCatchup(portfolioRef.current.positions, 'Пропущена подія по угоді', 500);
  }, [syncPositionsViaCatchup]);

  // Періодичний контроль позицій поза поточним watchlist або на іншому ТФ / ринку
  useEffect(() => {
    const checkOrphanPositions = () => {
      const cfg = botConfigRef.current;
      const orphans = portfolioRef.current.positions.filter(
        (p) =>
          !cfg.watchlist.includes(p.symbol) ||
          p.marketMode !== cfg.marketMode ||
          (p.timeframe !== undefined && p.timeframe !== cfg.timeframe),
      );
      if (orphans.length > 0) {
        void syncPositionsViaCatchup(orphans, 'Оновлення угоди', 60);
      }
    };

    checkOrphanPositions();
    const timer = setInterval(checkOrphanPositions, 30_000);
    return () => clearInterval(timer);
  }, [positionSymbolsKey, botConfig.watchlist, botConfig.marketMode, botConfig.timeframe, syncPositionsViaCatchup]);

  const runScan = useCallback(async () => {
    setLoadingScan(true);
    try {
      await autonomousStatusReadyRef.current;
      const isGapResume = resumeGapActiveRef.current;
      const resp = await fetch('/api/market/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: botConfig.watchlist,
          marketMode: botConfig.marketMode,
          timeframe: botConfig.timeframe,
          minConfidence: botConfig.minConfidence,
          cooldownMinutes: botConfig.cooldownMinutes,
          frvpPrecision: botConfig.frvpPrecision ?? 'standard',
          antiManipulationEnabled: botConfig.antiManipulationEnabled !== false,
          mtfStrictGate: botConfig.mtfStrictGate === true,
          slAtrMult: botConfig.slAtrMult ?? 1.5,
          tp1AtrMult: botConfig.tp1AtrMult ?? 2.1,
          tp2AtrMult: botConfig.tp2AtrMult ?? 3.6,
        }),
      });
      const data = (await resp.json()) as { signals?: SignalAnalysis[] };
      if (Array.isArray(data.signals)) {
        const offlineList = data.signals.filter((s) => s.dataSource === 'offline_sim');
        let resolvedSignals = data.signals;
        if (offlineList.length > 0) {
          const cfgSnap = { ...botConfigRef.current };
          const upgrades = await Promise.all(
            offlineList.map((s) =>
              fetchDirectBinanceAnalysis({ symbol: s.symbol, config: cfgSnap, includeCandles: false }),
            ),
          );
          const upMap = new Map<string, SignalAnalysis>();
          for (const u of upgrades) {
            if (u) upMap.set(u.symbol, u);
          }
          if (upMap.size > 0) {
            resolvedSignals = data.signals.map((s) => upMap.get(s.symbol) ?? s);
          }
        }

        // Синхронно оновлюємо ref до перевірки кореляції, щоб прибрати гонку першого скану
        signalsRef.current = resolvedSignals;
        setSignals(resolvedSignals);
        evaluatePortfolioWithSignals(resolvedSignals);

        const nextFreshMap: Record<string, SetupFreshnessInfo> = {};
        const nowTs = Date.now();
        for (const sig of resolvedSignals) {
          if (sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT') {
            nextFreshMap[sig.symbol] = evaluateSetupFreshness(sig, {
              resumeAfterGap: isGapResume,
              now: nowTs,
            });
          }
        }
        setFreshnessBySymbol(nextFreshMap);
        setLastScanWasResumeGap(isGapResume);

        for (const sig of resolvedSignals) {
          if (
            (sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT') &&
            sig.confidenceScore >= notificationsRef.current.minAlertConfidence
          ) {
            dispatchSignalAlert(sig, false, resolvedSignals, { resumeAfterGap: isGapResume });
          }
        }
        resumeGapActiveRef.current = false;
        touchBrowserActiveAt(nowTs);
      }
    } finally {
      setLoadingScan(false);
    }
  }, [
    botConfig.watchlist,
    botConfig.marketMode,
    botConfig.timeframe,
    botConfig.minConfidence,
    botConfig.cooldownMinutes,
    botConfig.frvpPrecision,
    botConfig.antiManipulationEnabled,
    botConfig.mtfStrictGate,
    botConfig.slAtrMult,
    botConfig.tp1AtrMult,
    botConfig.tp2AtrMult,
    dispatchSignalAlert,
    evaluatePortfolioWithSignals,
  ]);

  const loadTerminalSymbol = useCallback(
    async (sym: string) => {
      setLoadingTerminal(true);
      const reqMode = botConfig.marketMode;
      const reqTf = botConfig.timeframe;
      try {
        const resp = await fetch(
          `/api/market/analysis?symbol=${encodeURIComponent(sym)}&marketMode=${
            reqMode
          }&timeframe=${reqTf}&minConfidence=${
            botConfig.minConfidence
          }&cooldownMinutes=${botConfig.cooldownMinutes}&frvpPrecision=${
            botConfig.frvpPrecision ?? 'standard'
          }&antiManipulation=${botConfig.antiManipulationEnabled !== false ? 'true' : 'false'}&mtfStrictGate=${
            botConfig.mtfStrictGate ? 'true' : 'false'
          }&slAtrMult=${botConfig.slAtrMult ?? 1.5}&tp1AtrMult=${
            botConfig.tp1AtrMult ?? 2.1
          }&tp2AtrMult=${botConfig.tp2AtrMult ?? 3.6}`,
        );
        const data = (await resp.json()) as SignalAnalysis;
        if (data?.symbol) {
          setTerminalAnalysis(data);
          if (data.dataSource === 'offline_sim') {
            const direct = await fetchDirectBinanceAnalysis({
              symbol: sym,
              config: { ...botConfigRef.current, marketMode: reqMode, timeframe: reqTf },
              includeCandles: true,
            });
            if (
              direct &&
              selectedSymbolRef.current === sym &&
              botConfigRef.current.marketMode === reqMode &&
              botConfigRef.current.timeframe === reqTf
            ) {
              setTerminalAnalysis(direct);
            }
          }
        }
      } finally {
        setLoadingTerminal(false);
      }
    },
    [
      botConfig.marketMode,
      botConfig.timeframe,
      botConfig.minConfidence,
      botConfig.cooldownMinutes,
      botConfig.frvpPrecision,
      botConfig.antiManipulationEnabled,
      botConfig.mtfStrictGate,
      botConfig.slAtrMult,
      botConfig.tp1AtrMult,
      botConfig.tp2AtrMult,
    ],
  );

  useEffect(() => {
    runScan();
  }, [runScan]);

  useEffect(() => {
    loadTerminalSymbol(selectedSymbol);
  }, [selectedSymbol, loadTerminalSymbol]);

  // Ізольований WebSocket клієнт на шляху /ws
  useEffect(() => {
    let closedByUser = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'scanner:subscribe',
            watchlist: botConfigRef.current.watchlist,
            positionSymbols: Array.from(
              new Set([
                selectedSymbolRef.current,
                ...portfolioRef.current.positions.map((p) => p.symbol),
              ]),
            ),
            marketMode: botConfigRef.current.marketMode,
            timeframe: botConfigRef.current.timeframe,
            minConfidence: botConfigRef.current.minConfidence,
            cooldownMinutes: botConfigRef.current.cooldownMinutes,
            frvpPrecision: botConfigRef.current.frvpPrecision ?? 'standard',
            antiManipulationEnabled: botConfigRef.current.antiManipulationEnabled !== false,
            mtfStrictGate: botConfigRef.current.mtfStrictGate === true,
            slAtrMult: botConfigRef.current.slAtrMult ?? 1.5,
            tp1AtrMult: botConfigRef.current.tp1AtrMult ?? 2.1,
            tp2AtrMult: botConfigRef.current.tp2AtrMult ?? 3.6,
          }),
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type?: string;
            signals?: SignalAnalysis[];
            signal?: SignalAnalysis;
            openedCount?: number;
            closedCount?: number;
            ticks?: Array<{
              symbol: string;
              marketMode: 'spot' | 'futures';
              price: number;
              high: number;
              low: number;
              ts: number;
            }>;
          };
          if (msg.type === 'price:ticks' && Array.isArray(msg.ticks)) {
            lastLiveTickAtRef.current = Date.now();
            setLiveStreamActive(true);
            const tickMap = new Map(msg.ticks.map((t) => [`${t.marketMode}:${t.symbol}`, t]));

            const offlineKeys = new Set(
              signalsRef.current
                .filter((s) => s.dataSource === 'offline_sim')
                .map((s) => `${s.marketMode}:${s.symbol}`),
            );

            setLivePrices((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const tk of msg.ticks ?? []) {
                const k = `${tk.marketMode}:${tk.symbol}`;
                if (offlineKeys.has(k)) continue;
                if (next[k] !== tk.price) {
                  next[k] = tk.price;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });

            setSignals((prev) => {
              if (prev.length === 0) return prev;
              let anyUpdated = false;
              const next = prev.map((s) => {
                if (s.dataSource === 'offline_sim') return s;
                const tk = tickMap.get(`${s.marketMode}:${s.symbol}`);
                if (!tk || tk.price === s.price) return s;
                anyUpdated = true;
                return { ...s, price: tk.price };
              });
              return anyUpdated ? next : prev;
            });

            setTerminalAnalysis((prev) => {
              if (!prev || prev.dataSource === 'offline_sim') return prev;
              const tk = tickMap.get(`${prev.marketMode}:${prev.symbol}`);
              if (!tk || tk.price === prev.price) return prev;
              const nextCandles = prev.candles?.length
                ? prev.candles.map((c, idx) =>
                    idx === prev.candles!.length - 1
                      ? {
                          ...c,
                          close: tk.price,
                          high: Math.max(c.high, tk.high),
                          low: Math.min(c.low, tk.low),
                        }
                      : c,
                  )
                : prev.candles;
              const nextChannel = prev.priceChannel
                ? recalcChannelPosition(prev.priceChannel, tk.price)
                : prev.priceChannel;
              return { ...prev, price: tk.price, candles: nextCandles, priceChannel: nextChannel };
            });

            // Миттєва перевірка відкритих угод з точністю до 1с — лише коли браузер працює без 24/7-сервера
            if (
              serverAutonomousRef.current.checked &&
              !isServerPortfolioAuthoritative(serverAutonomousRef.current)
            ) {
              const atrBySymbol = new Map(signalsRef.current.map((s) => [s.symbol, s.atr]));
              const liveEvents: string[] = [];
              setPortfolio((prev) => {
                if (prev.positions.length === 0) return prev;
                let changed = false;
                let balanceUsdt = prev.balanceUsdt;
                const nextPositions = [];
                const newClosed = [];

                for (const pos of prev.positions) {
                  const posKey = `${pos.marketMode}:${pos.symbol}`;
                  const tk = offlineKeys.has(posKey) ? undefined : tickMap.get(posKey);
                  if (!tk) {
                    nextPositions.push(pos);
                    continue;
                  }
                  const atr = atrBySymbol.get(pos.symbol) ?? 0;
                  const tickRes = evaluatePositionTick(
                    pos,
                    tk.high,
                    tk.low,
                    botConfigRef.current,
                    tk.ts,
                    atr,
                  );
                  if (
                    tickRes.closedTrades.length > 0 ||
                    tickRes.updatedPos?.stopLoss !== pos.stopLoss ||
                    tickRes.updatedPos?.tp1Hit !== pos.tp1Hit ||
                    tickRes.updatedPos?.highestPriceSeen !== pos.highestPriceSeen ||
                    tickRes.updatedPos?.lowestPriceSeen !== pos.lowestPriceSeen
                  ) {
                    changed = true;
                  }
                  if (tickRes.closedTrades.length > 0) {
                    balanceUsdt += tickRes.releasedCapitalUsdt;
                    newClosed.push(...tickRes.closedTrades);
                  }
                  if (tickRes.eventNote) {
                    liveEvents.push(tickRes.eventNote);
                  }
                  if (tickRes.updatedPos) {
                    nextPositions.push(tickRes.updatedPos);
                  }
                }

                if (!changed) return prev;
                return {
                  ...prev,
                  balanceUsdt,
                  positions: nextPositions,
                  closedTrades: [...newClosed.reverse(), ...prev.closedTrades].slice(0, 200),
                };
              });

              for (const note of liveEvents.slice(0, 2)) {
                showToast('Live 1с виконання', note);
              }
            }
          } else if (msg.type === 'scanner:batch' && Array.isArray(msg.signals)) {
            if (Date.now() - lastLiveTickAtRef.current > 20_000) {
              setLiveStreamActive(false);
            }
            const cfg = botConfigRef.current;
            const dedupMap = new Map<string, SignalAnalysis>();
            for (const s of msg.signals) {
              if (s.marketMode === cfg.marketMode && s.timeframe === cfg.timeframe) {
                dedupMap.set(s.symbol, s);
              }
            }
            const tickFresh = Date.now() - lastLiveTickAtRef.current < 3_000;
            const cleanBatch = Array.from(dedupMap.values()).map((s) => {
              if (!tickFresh || s.dataSource === 'offline_sim') return s;
              const lp = livePricesRef.current[`${s.marketMode}:${s.symbol}`];
              return lp && lp > 0 ? { ...s, price: lp } : s;
            });
            if (cleanBatch.length > 0) {
              const isGapResume = resumeGapActiveRef.current;
              const nowTs = Date.now();
              signalsRef.current = cleanBatch;
              setSignals(cleanBatch);
              evaluatePortfolioWithSignals(cleanBatch);

              const offlineItems = cleanBatch.filter((s) => s.dataSource === 'offline_sim');
              if (offlineItems.length > 0) {
                const cfgSnap = { ...botConfigRef.current };
                void Promise.all(
                  offlineItems.map((s) =>
                    fetchDirectBinanceAnalysis({ symbol: s.symbol, config: cfgSnap, includeCandles: false }),
                  ),
                ).then((upgrades) => {
                  const upMap = new Map<string, SignalAnalysis>();
                  for (const u of upgrades) {
                    if (u) upMap.set(u.symbol, u);
                  }
                  if (upMap.size === 0) return;
                  setSignals((prev) => {
                    const next = prev.map((item) => upMap.get(item.symbol) ?? item);
                    signalsRef.current = next;
                    return next;
                  });
                });
              }

              const nextFreshMap: Record<string, SetupFreshnessInfo> = {};
              for (const sig of cleanBatch) {
                if (sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT') {
                  nextFreshMap[sig.symbol] = evaluateSetupFreshness(sig, {
                    resumeAfterGap: isGapResume,
                    now: nowTs,
                  });
                }
              }
              setFreshnessBySymbol(nextFreshMap);

              for (const sig of cleanBatch) {
                if (
                  (sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT') &&
                  sig.confidenceScore >= notificationsRef.current.minAlertConfidence
                ) {
                  dispatchSignalAlert(sig, false, cleanBatch, { resumeAfterGap: isGapResume });
                }
              }
              resumeGapActiveRef.current = false;
              touchBrowserActiveAt(nowTs);
            }
          } else if (msg.type === 'signal:triggered' && msg.signal) {
            dispatchSignalAlert(msg.signal, false, signalsRef.current, {
              resumeAfterGap: resumeGapActiveRef.current,
            });
          } else if (msg.type === 'autonomous:tick') {
            void syncAutonomousStatus(true, true);
            if ((msg.openedCount ?? 0) > 0 || (msg.closedCount ?? 0) > 0) {
              const parts: string[] = [];
              if ((msg.openedCount ?? 0) > 0) parts.push(`відкрито: ${msg.openedCount}`);
              if ((msg.closedCount ?? 0) > 0) parts.push(`закрито: ${msg.closedCount}`);
              showToast('24/7 Бот оновив позиції', `Сервер виконав операції (${parts.join(', ')}).`);
            }
          }
        } catch {
          // ігноруємо пошкоджені повідомлення
        }
      };

      ws.onclose = () => {
        setLiveStreamActive(false);
        if (!closedByUser) {
          reconnectTimer = setTimeout(connect, 5000);
        }
      };
    };

    connect();
    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [dispatchSignalAlert, evaluatePortfolioWithSignals, showToast, syncAutonomousStatus]);

  useEffect(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'scanner:subscribe',
          watchlist: botConfig.watchlist,
          positionSymbols: Array.from(
            new Set([selectedSymbol, ...portfolioRef.current.positions.map((p) => p.symbol)]),
          ),
          marketMode: botConfig.marketMode,
          timeframe: botConfig.timeframe,
          minConfidence: botConfig.minConfidence,
          cooldownMinutes: botConfig.cooldownMinutes,
          frvpPrecision: botConfig.frvpPrecision ?? 'standard',
          antiManipulationEnabled: botConfig.antiManipulationEnabled !== false,
          mtfStrictGate: botConfig.mtfStrictGate === true,
          slAtrMult: botConfig.slAtrMult ?? 1.5,
          tp1AtrMult: botConfig.tp1AtrMult ?? 2.1,
          tp2AtrMult: botConfig.tp2AtrMult ?? 3.6,
        }),
      );
    }
  }, [botConfig, positionSymbolsKey, selectedSymbol]);

  const handleOpenPaperTrade = (sig: SignalAnalysis, override?: TradeOrderOverride) => {
    const liveBatch = signalsRef.current;
    const sigMap = new Map(liveBatch.map((s) => [s.symbol, s]));
    if (!sigMap.has(sig.symbol)) sigMap.set(sig.symbol, sig);

    const corr = assessSignalCorrelation({
      candidate: sig,
      positions: portfolio.positions,
      signalsBySymbol: sigMap,
      config: botConfig,
    });

    if (corr.blocked) {
      showToast(
        'Обмеження кореляції',
        corr.warningText ??
          `Вхід по ${sig.symbol} заблоковано через високу кореляцію з ${corr.pairedSymbol}.`,
      );
      return;
    }

    let effectiveOverride = override;
    let corrNote = '';

    if (corr.shouldHalve && !override) {
      const lev =
        botConfig.marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, botConfig.leverage));
      const fixedMargin =
        botConfig.positionSizingMode === 'fixed_margin'
          ? (botConfig.fixedMarginUsdt ?? 500)
          : undefined;
      const maxShare = (botConfig.maxMarginSharePct ?? 35) / 100;
      const baseSizing = calcPositionSize({
        equityUsdt: portfolio.balanceUsdt,
        riskPct: botConfig.riskPerTradePct,
        entryPrice: sig.entryPrice,
        stopLoss: sig.stopLoss,
        leverage: lev,
        marketMode: botConfig.marketMode,
        maxMarginShare: maxShare,
        fixedMarginUsdt: fixedMargin,
      });
      const halved = Math.max(10, Math.round(baseSizing.marginUsdt * 0.5));
      effectiveOverride = { marginUsdt: halved, leverage: lev };
      corrNote = ` · Маржа -50% (кореляція ${corr.maxAbsCorr.toFixed(2)} із ${corr.pairedSymbol})`;
    } else if (corr.shouldWarn && corr.pairedSymbol) {
      corrNote = ` · Увага: кореляція ${corr.maxAbsCorr.toFixed(2)} із ${corr.pairedSymbol}`;
    }

    const res = openPaperPosition(
      portfolioRef.current,
      sig,
      botConfig,
      Date.now(),
      0.0004,
      effectiveOverride,
    );
    if (res.error) {
      showToast('Обмеження угоди', res.error);
      return;
    }
    setPortfolio(res.portfolio);
    void pushServerPortfolioSync(res.portfolio);
    showToast(
      `Відкрито ${res.position?.direction} ${sig.symbol}`,
      `Маржа ${res.position?.marginUsdt.toFixed(2)} USDT · Плече ${res.position?.leverage}x${corrNote}`,
    );
  };

  const handleClosePosition = (posId: string, markPrice: number) => {
    const res = closePositionManually(portfolioRef.current, posId, markPrice, botConfigRef.current);
    if (!res.closedTrade) return;
    const closeAlert = buildTradeCloseAlert(res.closedTrade, {
      source: 'app',
      channels: ['app'],
      telegramStatus: 'skipped',
      defaultTimeframe: botConfigRef.current.timeframe,
    });
    prevClosedIdsRef.current.add(res.closedTrade.id);
    setPortfolio(res.portfolio);
    setAlertLog((prev) => mergeAlertLogs(prev, [closeAlert], 100));
    void pushServerPortfolioSync(res.portfolio, { appendAlertEvents: [closeAlert] });
    showToast(
      `Позицію ${res.closedTrade.symbol} закрито`,
      `Чистий результат: ${res.closedTrade.netPnlUsdt.toFixed(2)} USDT`,
    );
  };

  const handleUpdateTradeNote = (tradeId: string, note: string) => {
    const cleanNote = note.trim().slice(0, 180);
    const prevPortfolio = portfolioRef.current;
    const nextPortfolio: PortfolioState = {
      ...prevPortfolio,
      closedTrades: prevPortfolio.closedTrades.map((t) =>
        t.id === tradeId ? { ...t, journalNote: cleanNote || undefined } : t,
      ),
    };
    setPortfolio(nextPortfolio);
    void pushServerPortfolioSync(nextPortfolio);
  };

  const handleSelectSymbol = (sym: string) => {
    setSelectedSymbol(sym);
    switchTab('terminal');
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0B111E] text-slate-900 dark:text-slate-100 flex flex-col">
      {/* Однорядкова шапка (Top Bar Contract: 3 зони) */}
      <header className="no-print sticky top-0 z-40 border-b border-slate-200 dark:border-slate-800/80 bg-white/95 dark:bg-[#0B111E]/95 backdrop-blur-sm">
        <div className="mx-auto max-w-[1440px] px-4 sm:px-6 h-14 flex items-center justify-between gap-4 md:gap-8">
          {/* Зона 1: Логотип та назва */}
          <button
            type="button"
            onClick={() => switchTab('scanner')}
            className="flex items-center gap-2.5 whitespace-nowrap shrink-0 text-left"
          >
            <img src="/icon.svg" alt="QuantPulse" className="h-7 w-7 rounded-lg shrink-0" />
            <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
              QuantPulse
            </span>
          </button>

          {/* Зона 2: 5 однорядкових посилань навігації (десктоп) */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium" aria-label="Головна навігація">
            {NAV_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => switchTab(t.id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                  activeTab === t.id
                    ? 'border-sky-500 text-slate-900 dark:text-slate-100'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>

          {/* Зона 3: Компактні утиліти та первинна дія */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <PWAInstallButton />

            <button
              type="button"
              onClick={() => setDarkTheme((d) => !d)}
              aria-label={darkTheme ? 'Увімкнути світлу тему' : 'Увімкнути темну тему'}
              className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              {darkTheme ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={() => setBackupModalOpen(true)}
              aria-label="Резервна копія JSON"
              className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <DatabaseBackup className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setPrintModalOpen(true)}
              aria-label="Друк А4 та експорт PDF"
              className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <Printer className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                setByokNotice(undefined);
                setApiKeyModalOpen(true);
              }}
              aria-label="Налаштування Gemini API-ключа"
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                hasSavedKey || healthInfo?.devAutoUnlock
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">API-ключ</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 sm:px-6 py-5 sm:py-6 space-y-5">
        {/* Мобільна навігація (не липка, переносна без горизонтального скролу) */}
        <nav className="no-print md:hidden flex flex-wrap gap-1.5" aria-label="Мобільна навігація">
          {NAV_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => switchTab(t.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === t.id
                  ? 'bg-sky-500 text-slate-950 font-semibold'
                  : 'border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>

        {activeTab === 'scanner' && (
          <ScannerView
            config={botConfig}
            signals={signals}
            positions={portfolio.positions}
            liveStreamActive={liveStreamActive}
            server247Enabled={serverAutonomous.enabled}
            resumeGuardActive={lastScanWasResumeGap}
            freshnessBySymbol={freshnessBySymbol}
            loading={loadingScan}
            selectedSymbol={selectedSymbol}
            onUpdateConfig={setBotConfig}
            onSelectSymbol={handleSelectSymbol}
            onRefreshScan={runScan}
            onOpenPaperTrade={handleOpenPaperTrade}
            onSendTelegramSignal={(sig) => dispatchSignalAlert(sig, true)}
          />
        )}

        {activeTab === 'terminal' && (
          <TerminalView
            analysis={terminalAnalysis}
            signals={signals}
            loading={loadingTerminal}
            config={botConfig}
            portfolio={portfolio}
            watchlist={botConfig.watchlist}
            onSelectSymbol={(sym) => setSelectedSymbol(sym)}
            onOpenPaperTrade={handleOpenPaperTrade}
            onSendTelegramSignal={(sig) => dispatchSignalAlert(sig, true)}
            onPromptByok={(notice) => {
              setByokNotice(notice);
              setApiKeyModalOpen(true);
            }}
          />
        )}

        {activeTab === 'backtest' && (
          <BacktestView
            config={botConfig}
            watchlist={botConfig.watchlist}
            selectedSymbol={selectedSymbol}
            lastResult={lastBacktest}
            onResultReady={setLastBacktest}
            onApplyConfig={(patch) => {
              setBotConfig((prev) => ({ ...prev, ...patch }));
              showToast('Оптимізацію застосовано', 'Оновлені параметри ядра та виходів збережено в конфігурацію.');
            }}
          />
        )}

        {activeTab === 'simulator' && (
          <SimulatorView
            portfolio={portfolio}
            config={botConfig}
            signals={signals}
            livePrices={livePrices}
            server247Enabled={serverAutonomous.enabled}
            server247Locked={serverAutonomous.enabled && serverAutonomous.requiresSecret && !serverAutonomous.authorized}
            onUpdateConfig={setBotConfig}
            onClosePosition={handleClosePosition}
            onUpdateTradeNote={handleUpdateTradeNote}
            onResumeAutoTrade={() => {
              const resumedPortfolio: PortfolioState = {
                ...portfolioRef.current,
                autoTradePausedUntil: null,
                autoTradePauseReason: null,
                killSwitchResetAt: Date.now(),
              };
              setPortfolio(resumedPortfolio);
              void pushServerPortfolioSync(resumedPortfolio);
              showToast('Автоторгівлю відновлено', 'Захисний Kill-Switch скинуто до нового відліку.');
            }}
            onResetPortfolio={() => {
              markClosedTradesSeen(DEFAULT_PORTFOLIO.closedTrades, true);
              setPortfolio(DEFAULT_PORTFOLIO);
              void pushServerPortfolioSync(DEFAULT_PORTFOLIO, { resetPortfolio: true });
              showToast('Баланс відновлено', 'Віртуальний депозит скинуто до 10 000 USDT.');
            }}
          />
        )}

        {activeTab === 'notifications' && (
          <NotificationsView
            notifications={notifications}
            botConfig={botConfig}
            portfolio={portfolio}
            alertLog={alertLog}
            onUpdateNotifications={setNotifications}
            onAutonomousStatusUpdated={handleAutonomousStatusUpdated}
            onApplyServerState={(serverPortfolio, serverConfig) => {
              if (serverPortfolio) {
                const nextPortfolio = { ...DEFAULT_PORTFOLIO, ...serverPortfolio };
                markClosedTradesSeen(nextPortfolio.closedTrades, true);
                setPortfolio(nextPortfolio);
              }
              if (serverConfig) setBotConfig({ ...DEFAULT_CONFIG, ...serverConfig });
              showToast('Синхронізовано із сервером', 'Локальний симулятор оновлено даними з хмарного 24/7 сховища.');
            }}
            onClearAlerts={() => {
              setAlertLog([]);
              if (serverAutonomousRef.current.authorized) {
                const secret = notificationsRef.current.cronWebhookSecret.trim();
                const headers: Record<string, string> = {
                  'Content-Type': 'application/json',
                  ...(secret ? { 'x-cron-secret': secret } : {}),
                };
                fetch('/api/bot/autonomous/sync', {
                  method: 'POST',
                  headers,
                  body: JSON.stringify({ clearAlertEvents: true }),
                }).catch(() => undefined);
              }
            }}
          />
        )}
      </main>

      <footer className="no-print border-t border-slate-200 dark:border-slate-800/80 py-4 px-4 sm:px-6 text-xs text-slate-500 dark:text-slate-400">
        <div className="mx-auto max-w-[1440px] flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>
            QuantPulse Binance · Аналітичний симулятор паперової торгівлі (не є фінансовою порадою)
          </span>
          <span>MIT License · Dmytro Terekhov / Dimacey</span>
        </div>
      </footer>

      {/* Спливаюче сповіщення про сигнал */}
      {toast && (
        <div
          role="status"
          className="no-print fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-sky-500/40 bg-slate-900 text-slate-100 p-4 shadow-xl flex items-start gap-3"
        >
          <Bell className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
          <div className="text-xs flex-1">
            <div className="font-semibold">{toast.title}</div>
            <div className="text-slate-300 mt-0.5">{toast.body}</div>
          </div>
          <button
            type="button"
            aria-label="Закрити сповіщення"
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <OfflineIndicator />

      <ApiKeyModal
        isOpen={apiKeyModalOpen}
        onClose={() => setApiKeyModalOpen(false)}
        onKeyChanged={() => setHasSavedKey(Boolean(getSavedGeminiKey()))}
        guestNotice={byokNotice}
      />

      <DataBackupModal
        isOpen={backupModalOpen}
        onClose={() => setBackupModalOpen(false)}
        botConfig={botConfig}
        portfolio={portfolio}
        notifications={notifications}
        alertLog={alertLog}
        onImportAll={(payload) => {
          if (payload.botConfig) setBotConfig({ ...DEFAULT_CONFIG, ...payload.botConfig });
          if (payload.portfolio) {
            const nextPortfolio = { ...DEFAULT_PORTFOLIO, ...payload.portfolio };
            markClosedTradesSeen(nextPortfolio.closedTrades, true);
            setPortfolio(nextPortfolio);
          }
          if (payload.notifications)
            setNotifications({ ...DEFAULT_NOTIFICATIONS, ...payload.notifications });
          if (payload.alertLog) setAlertLog(payload.alertLog);
        }}
      />

      <PrintPreviewModal
        isOpen={printModalOpen}
        onClose={() => setPrintModalOpen(false)}
        portfolio={portfolio}
        signals={signals}
        lastBacktest={lastBacktest}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <QuantPulseApp />
    </ErrorBoundary>
  );
}
