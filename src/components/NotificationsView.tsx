import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  Download,
  HardDrive,
  Lock,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Send,
  Upload,
} from 'lucide-react';
import { formatPrice, formatTimeUk, formatUsdt } from '../utils/clientApi';
import type {
  AlertLogItem,
  AutonomousStatusResponse,
  BotConfig,
  NotificationConfig,
  PortfolioState,
} from '../utils/types';

interface NotificationsViewProps {
  notifications: NotificationConfig;
  botConfig: BotConfig;
  portfolio: PortfolioState;
  alertLog: AlertLogItem[];
  onUpdateNotifications: (next: NotificationConfig) => void;
  onAutonomousStatusUpdated?: (status: AutonomousStatusResponse) => void;
  onApplyServerState?: (serverPortfolio: PortfolioState | null, serverConfig: BotConfig | null) => void;
  onClearAlerts: () => void;
}

export function NotificationsView({
  notifications,
  botConfig,
  portfolio,
  alertLog,
  onUpdateNotifications,
  onAutonomousStatusUpdated,
  onApplyServerState,
  onClearAlerts,
}: NotificationsViewProps) {
  const [discovering, setDiscovering] = useState(false);
  const [testingTg, setTestingTg] = useState(false);
  const [runningCron, setRunningCron] = useState(false);
  const [syncingCloud, setSyncingCloud] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [tgStatus, setTgStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [cronStatus, setCronStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [serverStatus, setServerStatus] = useState<AutonomousStatusResponse | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<'curl' | 'gcloud' | null>(null);
  const onStatusUpdatedRef = useRef(onAutonomousStatusUpdated);
  onStatusUpdatedRef.current = onAutonomousStatusUpdated;

  const authHeaders = useCallback((): Record<string, string> => {
    const secret = notifications.cronWebhookSecret.trim();
    return secret ? { 'x-cron-secret': secret } : {};
  }, [notifications.cronWebhookSecret]);

  const fetchServerStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const resp = await fetch('/api/bot/autonomous/status', {
        headers: authHeaders(),
      });
      if (!resp.ok) return;
      const data = (await resp.json()) as AutonomousStatusResponse;
      if (data?.ok) {
        setServerStatus(data);
        onStatusUpdatedRef.current?.(data);
      }
    } catch {
      // тихо ігноруємо тимчасовий збій
    } finally {
      setLoadingStatus(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    void fetchServerStatus();
  }, [fetchServerStatus]);

  const handleRequestBrowserPermission = async () => {
    if (typeof Notification === 'undefined') {
      setTgStatus({ ok: false, text: 'Ваш браузер не підтримує системні Web Notifications.' });
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        onUpdateNotifications({ ...notifications, browserAlertsEnabled: true });
        setTgStatus({ ok: true, text: 'Системні сповіщення браузера увімкнено.' });
      } else {
        setTgStatus({
          ok: false,
          text: 'Доступ до сповіщень браузера відхилено в налаштуваннях сайту.',
        });
      }
    } catch {
      setTgStatus({
        ok: false,
        text: 'Не вдалося запросити дозвіл на сповіщення у поточному вікні браузера.',
      });
    }
  };

  const handleDiscoverChatId = async () => {
    setDiscovering(true);
    setTgStatus(null);
    try {
      const resp = await fetch('/api/telegram/discover-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botToken: notifications.telegramBotToken }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        chatId?: string;
        error?: string;
      };
      if (!resp.ok || !data.ok || !data.chatId) {
        setTgStatus({ ok: false, text: data.error || 'Не вдалося знайти Chat ID.' });
      } else {
        onUpdateNotifications({
          ...notifications,
          telegramChatId: data.chatId,
          telegramEnabled: true,
        });
        setTgStatus({
          ok: true,
          text: `Знайдено Chat ID: ${data.chatId}. Канал Telegram активовано.`,
        });
      }
    } catch {
      setTgStatus({ ok: false, text: 'Мережева помилка при пошуку Chat ID.' });
    } finally {
      setDiscovering(false);
    }
  };

  const handleTestTelegram = async () => {
    setTestingTg(true);
    setTgStatus(null);
    try {
      const resp = await fetch('/api/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botToken: notifications.telegramBotToken,
          chatId: notifications.telegramChatId,
        }),
      });
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        setTgStatus({ ok: false, text: data.error || 'Помилка тесту Telegram.' });
      } else {
        setTgStatus({ ok: true, text: 'Тестове повідомлення успішно доставлено в Telegram.' });
      }
    } catch {
      setTgStatus({ ok: false, text: 'Не вдалося звернутися до сервера Telegram-проксі.' });
    } finally {
      setTestingTg(false);
    }
  };

  const handleSyncToServer = async (options: {
    enabled?: boolean;
    syncPortfolioFromClient?: boolean;
    resetPortfolio?: boolean;
    successMessage: string;
  }) => {
    setSyncingCloud(true);
    setCronStatus(null);
    try {
      const resp = await fetch('/api/bot/autonomous/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify({
          enabled: options.enabled,
          botConfig:
            options.enabled === true
              ? { ...botConfig, autoPaperTrade: true }
              : options.enabled === false
                ? { ...botConfig, autoPaperTrade: false }
                : botConfig,
          minAlertConfidence: notifications.minAlertConfidence,
          telegramEnabled: notifications.telegramEnabled,
          telegramBotToken: notifications.telegramBotToken.trim() || undefined,
          telegramChatId: notifications.telegramChatId.trim() || undefined,
          syncPortfolioFromClient: options.syncPortfolioFromClient === true,
          portfolio: options.syncPortfolioFromClient === true ? portfolio : undefined,
          resetPortfolio: options.resetPortfolio === true,
        }),
      });
      const data = (await resp.json()) as AutonomousStatusResponse & { error?: string };
      if (!resp.ok || !data.ok) {
        setCronStatus({ ok: false, text: data.error || 'Не вдалося оновити стан на сервері.' });
      } else {
        setServerStatus(data);
        onAutonomousStatusUpdated?.(data);
        setCronStatus({ ok: true, text: options.successMessage });
      }
    } catch {
      setCronStatus({ ok: false, text: 'Мережева помилка при синхронізації зі сховищем.' });
    } finally {
      setSyncingCloud(false);
    }
  };

  const handleTestCronScan = async () => {
    setRunningCron(true);
    setCronStatus(null);
    try {
      const resp = await fetch('/api/bot/autonomous/run-now', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify({ useStoredConfig: true }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        scanned?: number;
        triggeredCount?: number;
        openedCount?: number;
        closedCount?: number;
        telegramSent?: number;
        status?: AutonomousStatusResponse;
        error?: string;
      };
      if (!resp.ok || !data.ok) {
        setCronStatus({ ok: false, text: data.error || 'Помилка запуску 24/7 тику.' });
      } else {
        if (data.status) {
          setServerStatus(data.status);
          onAutonomousStatusUpdated?.(data.status);
        }
        setCronStatus({
          ok: true,
          text: `Тик виконано · Пар: ${data.scanned ?? 0} · Сигналів: ${
            data.triggeredCount ?? 0
          } · Відкрито: ${data.openedCount ?? 0} · Закрито: ${
            data.closedCount ?? 0
          } · Telegram: ${data.telegramSent ?? 0}.`,
        });
      }
    } catch {
      setCronStatus({ ok: false, text: 'Не вдалося виконати автономний 24/7 тик.' });
    } finally {
      setRunningCron(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-app.run.app';
  const curlSnippet = `curl -X POST "${origin}/api/bot/cron-scan" \\\n  -H "Content-Type: application/json" \\\n  -H "x-cron-secret: YOUR_CRON_SECRET" \\\n  -d '{"useStoredConfig":true}'`;
  const gcloudSnippet = `gcloud scheduler jobs create http quantpulse-bot-24-7 \\\n  --location=us-central1 \\\n  --schedule="*/5 * * * *" \\\n  --uri="${origin}/api/bot/cron-scan" \\\n  --http-method=POST \\\n  --headers="Content-Type=application/json,x-cron-secret=YOUR_CRON_SECRET" \\\n  --message-body='{"useStoredConfig":true}'`;

  const handleCopy = async (kind: 'curl' | 'gcloud', text: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API недоступний');
      }
      await navigator.clipboard.writeText(text);
      setCopiedCmd(kind);
      setTimeout(() => setCopiedCmd(null), 2000);
    } catch {
      setCronStatus({
        ok: false,
        text: 'Браузер обмежив автоматичне копіювання. Виділіть команду нижче вручну (Ctrl+C).',
      });
    }
  };

  const isCloudBucket =
    serverStatus?.storageDriver === 'gcs' || serverStatus?.storageDriver === 'upstash_redis';

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Налаштування Telegram та браузера */}
        <section className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-5">
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              Сповіщення та Telegram-бот
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Автоматичне доставлення підтверджених точок входу в застосунок і ваш Telegram через захищений серверний проксі
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs border-y border-slate-200 dark:border-slate-800 py-4">
            <label className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3 cursor-pointer">
              <span className="font-medium text-slate-800 dark:text-slate-200">Звук сигналу</span>
              <input
                type="checkbox"
                checked={notifications.soundEnabled}
                onChange={(e) =>
                  onUpdateNotifications({ ...notifications, soundEnabled: e.target.checked })
                }
                className="accent-sky-500"
              />
            </label>

            <button
              type="button"
              onClick={handleRequestBrowserPermission}
              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50"
            >
              <span className="font-medium text-slate-800 dark:text-slate-200">
                Push у браузері
              </span>
              <Bell className="h-4 w-4 text-sky-500 shrink-0" />
            </button>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
              <div className="flex justify-between mb-1">
                <span>Мін. скор алерту</span>
                <span className="font-mono font-semibold">{notifications.minAlertConfidence}</span>
              </div>
              <input
                type="range"
                min={55}
                max={90}
                value={notifications.minAlertConfidence}
                onChange={(e) =>
                  onUpdateNotifications({
                    ...notifications,
                    minAlertConfidence: Number(e.target.value),
                  })
                }
                className="w-full accent-sky-500"
              />
            </div>
          </div>

          {/* Майстер Telegram */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Підключення власного Telegram-бота
              </h2>
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={notifications.telegramEnabled}
                  onChange={(e) =>
                    onUpdateNotifications({ ...notifications, telegramEnabled: e.target.checked })
                  }
                  className="accent-sky-500"
                />
                <span>Надсилати в Telegram</span>
              </label>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label htmlFor="tg-token" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  1. Токен бота (отримайте у @BotFather)
                </label>
                <input
                  id="tg-token"
                  type="password"
                  value={notifications.telegramBotToken}
                  onChange={(e) =>
                    onUpdateNotifications({ ...notifications, telegramBotToken: e.target.value })
                  }
                  placeholder="123456789:AAH..."
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
                <div className="sm:col-span-7">
                  <label htmlFor="tg-chatid" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    2. Chat ID (натисніть /start у боті та виконайте пошук)
                  </label>
                  <input
                    id="tg-chatid"
                    type="text"
                    value={notifications.telegramChatId}
                    onChange={(e) =>
                      onUpdateNotifications({ ...notifications, telegramChatId: e.target.value })
                    }
                    placeholder="Наприклад, 482910421"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="sm:col-span-5 flex gap-2">
                  <button
                    type="button"
                    onClick={handleDiscoverChatId}
                    disabled={discovering}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    {discovering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                    Знайти ID
                  </button>
                  <button
                    type="button"
                    onClick={handleTestTelegram}
                    disabled={testingTg}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                  >
                    {testingTg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    Тест
                  </button>
                </div>
              </div>
            </div>

            {tgStatus && (
              <div
                className={`flex items-start gap-2 rounded-lg border p-3 text-xs ${
                  tgStatus.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                }`}
              >
                {tgStatus.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span>{tgStatus.text}</span>
              </div>
            )}
          </div>
        </section>

        {/* Автономний 24/7 режим (Cloud Run + Cloud Storage + Cloud Scheduler) */}
        <section className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {isCloudBucket ? (
                <Cloud className="h-4 w-4 text-sky-400" />
              ) : (
                <HardDrive className="h-4 w-4 text-sky-400" />
              )}
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Автономний 24/7 бот (Хмарне сховище + Планувальник)
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium border ${
                  serverStatus?.enabled
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300'
                    : 'border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                }`}
              >
                {serverStatus?.enabled ? '24/7 Авто-вхід: УВІМК' : '24/7 Авто-вхід: ВИМК'}
              </span>
              <button
                type="button"
                onClick={() => void fetchServerStatus()}
                aria-label="Оновити статус 24/7"
                className="rounded-lg border border-slate-200 dark:border-slate-700 p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Увесь стан бота (параметри стратегії, відкриті угоди, історія та cooldown сигналів) зберігається в одному JSON-обʼєкті у безкоштовному шарі{' '}
            <strong className="text-slate-800 dark:text-slate-200">
              {serverStatus?.storageDriver === 'upstash_redis'
                ? `Upstash Redis (${serverStatus?.bucketName ?? 'Cloud REST'})`
                : serverStatus?.storageDriver === 'gcs'
                  ? `Google Cloud Storage (${serverStatus?.bucketName})`
                  : 'локального сховища (.data/autonomous-state.json)'}
            </strong>
            . Під час пауз між викликами планувальника безкоштовний сервер засинає без жодних витрат.
          </p>

          {/* Зведення серверного портфеля */}
          {serverStatus && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[10px] font-sans text-slate-500">Баланс 24/7</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  {serverStatus.portfolioSummary.balanceUsdt.toLocaleString('uk-UA', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{' '}
                  USDT
                </div>
              </div>
              <div>
                <div className="text-[10px] font-sans text-slate-500">Позиції / Угоди</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  {serverStatus.portfolioSummary.openPositionsCount} відкр. ·{' '}
                  {serverStatus.portfolioSummary.closedTradesCount} закр.
                </div>
              </div>
              <div>
                <div className="text-[10px] font-sans text-slate-500">Реаліз. PnL</div>
                <div
                  className={`font-semibold ${
                    serverStatus.portfolioSummary.realizedPnlUsdt >= 0
                      ? 'text-emerald-500'
                      : 'text-rose-500'
                  }`}
                >
                  {formatUsdt(serverStatus.portfolioSummary.realizedPnlUsdt)}
                </div>
              </div>
              <div>
                <div className="text-[10px] font-sans text-slate-500">Останній тик</div>
                <div className="font-semibold text-slate-700 dark:text-slate-300">
                  {serverStatus.lastTickAt ? formatTimeUk(serverStatus.lastTickAt) : 'ще не було'}
                </div>
              </div>
            </div>
          )}

          {/* Секрет планувальника (тримається виключно в оперативній памʼяті браузера) */}
          {serverStatus?.requiresSecret && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2 text-xs">
              <label htmlFor="cron-secret-input" className="flex items-center gap-1.5 font-medium text-slate-800 dark:text-slate-200">
                <Lock className="h-3.5 w-3.5 text-amber-500" />
                <span>Секрет керування сервером (CRON_SECRET, лише в памʼяті вкладки)</span>
              </label>
              <div className="flex gap-2">
                <input
                  id="cron-secret-input"
                  type="password"
                  value={notifications.cronWebhookSecret}
                  onChange={(e) =>
                    onUpdateNotifications({ ...notifications, cronWebhookSecret: e.target.value })
                  }
                  placeholder="Введіть CRON_SECRET для керування 24/7 ботом"
                  className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => void fetchServerStatus()}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Увійти
                </button>
              </div>
            </div>
          )}

          {/* Керування 24/7 синхронізацією */}
          <div className="flex flex-wrap gap-2 text-xs">
            <button
              type="button"
              disabled={syncingCloud}
              onClick={() =>
                void handleSyncToServer({
                  enabled: !(serverStatus?.enabled ?? false),
                  successMessage: !(serverStatus?.enabled ?? false)
                    ? 'Автономний 24/7 авто-вхід увімкнено і збережено на сервері.'
                    : 'Автономний 24/7 авто-вхід вимкнено (сигнали в Telegram залишаються активними).',
                })
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 font-semibold transition-colors disabled:opacity-50 ${
                serverStatus?.enabled
                  ? 'border border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                  : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
              }`}
            >
              {syncingCloud && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {serverStatus?.enabled ? 'Вимкнути 24/7 авто-вхід' : 'Увімкнути 24/7 авто-вхід'}
            </button>

            <button
              type="button"
              disabled={syncingCloud}
              onClick={() =>
                void handleSyncToServer({
                  successMessage: 'Поточну стратегію та налаштування Telegram збережено у хмару.',
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              Зберегти стратегію на сервер
            </button>

            <button
              type="button"
              disabled={syncingCloud}
              onClick={() =>
                void handleSyncToServer({
                  syncPortfolioFromClient: true,
                  successMessage: 'Локальний портфель і баланс перенесено на 24/7 сервер.',
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              Перенести портфель на сервер
            </button>

            {serverStatus?.authorized && serverStatus.portfolio && onApplyServerState && (
              <button
                type="button"
                onClick={() => onApplyServerState(serverStatus.portfolio, serverStatus.botConfig)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 font-medium text-sky-600 dark:text-sky-300 hover:bg-sky-500/20"
              >
                <Download className="h-3.5 w-3.5" />
                Завантажити з сервера в браузер
              </button>
            )}

            <button
              type="button"
              onClick={handleTestCronScan}
              disabled={runningCron}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-2 font-semibold text-white dark:text-slate-900 disabled:opacity-50"
            >
              {runningCron ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Запустити 1 тик зараз
            </button>
          </div>

          {cronStatus && (
            <div
              className={`rounded-lg border p-3 text-xs ${
                cronStatus.ok
                  ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
              }`}
            >
              {cronStatus.text}
            </div>
          )}

          {/* Команда Cloud Scheduler (Always Free) */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-300">
                <Clock className="h-3.5 w-3.5 text-sky-400" />
                Команда для Cloud Scheduler (раз на 5 хв, 0 витрат):
              </span>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => handleCopy('gcloud', gcloudSnippet)}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Copy className="h-3 w-3" />
                  {copiedCmd === 'gcloud' ? 'Скопійовано' : 'gcloud'}
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy('curl', curlSnippet)}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Copy className="h-3 w-3" />
                  {copiedCmd === 'curl' ? 'Скопійовано' : 'curl'}
                </button>
              </div>
            </div>
            <pre className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-2.5 text-[11px] font-mono text-slate-700 dark:text-slate-300 overflow-x-auto">
              {gcloudSnippet}
            </pre>
          </div>

          {/* Останні автономні тики */}
          {serverStatus?.recentTickLogs && serverStatus.recentTickLogs.length > 0 && (
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Журнал автономного планувальника (останні {Math.min(5, serverStatus.recentTickLogs.length)}):
              </div>
              <div className="space-y-1 text-[11px] font-mono">
                {serverStatus.recentTickLogs.slice(0, 5).map((log) => (
                  <div
                    key={log.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-50 dark:bg-slate-950/60 px-2.5 py-1.5 text-slate-700 dark:text-slate-300"
                  >
                    <span>{log.summaryUk}</span>
                    <span className="text-slate-400">{formatTimeUk(log.timestamp)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Журнал доставлених сигналів (локальні + хмарні 24/7 входи й виходи) */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Журнал сповіщень ({alertLog.length})
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Обʼєднана стрічка браузерних сигналів, локальних закриттів і 24/7 угод із хмарного сховища
            </p>
          </div>
          {alertLog.length > 0 && (
            <button
              type="button"
              onClick={onClearAlerts}
              className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              Очистити журнал
            </button>
          )}
        </div>

        {serverStatus?.enabled && serverStatus?.requiresSecret && !serverStatus?.authorized && (
          <div className="mx-4 mt-3 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>
              Введіть <span className="font-mono font-semibold">CRON_SECRET</span> вище й натисніть «Увійти», щоб автоматично завантажити всі нічні 24/7 входи та виходи з хмарного сховища.
            </span>
          </div>
        )}

        {alertLog.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Підтверджених сигналів і закритих угод поки немає. Щойно алгоритм зафіксує вхід або вихід, запис зʼявиться тут.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800/70 text-xs">
            {alertLog.map((a) => {
              const kind = a.eventKind ?? 'signal';
              const isCloud = a.channels.includes('cron');
              const isClose = kind === 'trade_close';
              const isAutoEntry = kind === 'auto_entry';
              const pnlPositive = (a.netPnlUsdt ?? 0) >= 0;

              return (
                <div key={a.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 font-mono font-semibold text-slate-900 dark:text-slate-100">
                      <span>
                        {a.symbol} ·{' '}
                        <span className={a.direction === 'LONG' ? 'text-emerald-500' : 'text-rose-500'}>
                          {a.direction}
                        </span>{' '}
                        · {a.confidenceScore}/100 · {a.timeframe}
                      </span>

                      {isAutoEntry && (
                        <span className="rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-sans font-semibold text-sky-600 dark:text-sky-300">
                          24/7 Авто-вхід{a.leverage ? ` · ${a.leverage}x` : ''}
                        </span>
                      )}

                      {isClose && (
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-sans font-semibold ${
                            pnlPositive
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300'
                              : 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                          }`}
                        >
                          {isCloud ? '24/7 Вихід' : 'Локальний вихід'} · {a.exitReason ?? 'CLOSED'}
                        </span>
                      )}

                      {!isAutoEntry && !isClose && isCloud && (
                        <span className="rounded border border-slate-300 dark:border-slate-700 px-1.5 py-0.5 text-[10px] font-sans text-slate-600 dark:text-slate-300">
                          24/7 Хмара
                        </span>
                      )}
                    </div>

                    <div className="text-slate-500 dark:text-slate-400">
                      {isClose ? (
                        <>
                          {a.message} · Вхід {formatPrice(a.entryPrice)} → Вихід{' '}
                          {formatPrice(a.exitPrice ?? a.takeProfit1)}
                        </>
                      ) : (
                        <>
                          {a.message} · {isAutoEntry ? 'Факт. вхід' : 'Вхід'} {formatPrice(a.entryPrice)} · SL{' '}
                          {formatPrice(a.stopLoss)} · TP1 {formatPrice(a.takeProfit1)}
                        </>
                      )}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums text-[11px] text-slate-500 shrink-0">
                    <div>{formatTimeUk(a.timestamp)}</div>
                    <div>
                      Telegram:{' '}
                      {a.telegramStatus === 'sent'
                        ? 'надіслано'
                        : a.telegramStatus === 'pending'
                          ? 'передано на 24/7 сервер'
                          : a.telegramStatus === 'error'
                            ? 'помилка'
                            : 'вимкнено'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

