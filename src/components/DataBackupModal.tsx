import { useRef, useState } from 'react';
import { Download, Upload, X, CheckCircle2, AlertCircle } from 'lucide-react';
import type { AlertLogItem, BotConfig, NotificationConfig, PortfolioState } from '../utils/types';

interface DataBackupModalProps {
  isOpen: boolean;
  onClose: () => void;
  botConfig: BotConfig;
  portfolio: PortfolioState;
  notifications: NotificationConfig;
  alertLog: AlertLogItem[];
  onImportAll: (payload: {
    botConfig?: BotConfig;
    portfolio?: PortfolioState;
    notifications?: NotificationConfig;
    alertLog?: AlertLogItem[];
  }) => void;
}

export function DataBackupModal({
  isOpen,
  onClose,
  botConfig,
  portfolio,
  notifications,
  alertLog,
  onImportAll,
}: DataBackupModalProps) {
  const [includeTelegramSecret, setIncludeTelegramSecret] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const handleExport = () => {
    try {
      const safeNotifications: NotificationConfig = includeTelegramSecret
        ? { ...notifications, cronWebhookSecret: '' }
        : { ...notifications, telegramBotToken: '', cronWebhookSecret: '' };

      const backup = {
        app: 'QuantPulse Binance',
        version: 1,
        exportedAt: new Date().toISOString(),
        botConfig,
        portfolio,
        notifications: safeNotifications,
        alertLog: alertLog.slice(0, 100),
      };

      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `quantpulse-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setFeedback({ ok: true, text: 'Резервну копію JSON завантажено.' });
    } catch {
      setFeedback({ ok: false, text: 'Не вдалося сформувати файл резервної копії.' });
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as {
        app?: string;
        botConfig?: BotConfig;
        portfolio?: PortfolioState;
        notifications?: NotificationConfig;
        alertLog?: AlertLogItem[];
      };

      if (!parsed || typeof parsed !== 'object' || (!parsed.botConfig && !parsed.portfolio)) {
        setFeedback({ ok: false, text: 'Файл не містить дійсної резервної копії QuantPulse.' });
        return;
      }

      onImportAll({
        botConfig: parsed.botConfig,
        portfolio: parsed.portfolio,
        notifications: parsed.notifications,
        alertLog: parsed.alertLog,
      });
      setFeedback({ ok: true, text: 'Налаштування, портфель та історію угод успішно відновлено.' });
    } catch {
      setFeedback({ ok: false, text: 'Не вдалося прочитати JSON-файл резервної копії.' });
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-modal-title"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
        <div className="flex items-center justify-between gap-4">
          <h2 id="backup-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Резервна копія даних (JSON)
          </h2>
          <button
            type="button"
            aria-label="Закрити вікно резервної копії"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
          Збережіть ваш watchlist пар, параметри ядра, баланс та журнал паперових угод у локальний файл або відновіть стан на іншому пристрої.
        </p>

        <div className="mt-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3 text-xs text-slate-600 dark:text-slate-400 space-y-1 font-mono tabular-nums">
          <div>Пар у спостереженні: {botConfig.watchlist.length}</div>
          <div>Активних позицій: {portfolio.positions.length}</div>
          <div>Закритих угод: {portfolio.closedTrades.length}</div>
          <div>Записів у журналі сповіщень: {alertLog.length}</div>
        </div>

        <label className="mt-4 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={includeTelegramSecret}
            onChange={(e) => setIncludeTelegramSecret(e.target.checked)}
            className="rounded border-slate-400"
          />
          <span>Додати у файл експорту токен Telegram-бота (лише для особистого архіву)</span>
        </label>

        {feedback && (
          <div
            className={`mt-3 flex items-start gap-2 rounded-lg border p-3 text-xs ${
              feedback.ok
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
            }`}
          >
            {feedback.ok ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        <div className="mt-5 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={handleExport}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-sky-500 px-3 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors"
          >
            <Download className="h-4 w-4" />
            Експортувати JSON
          </button>

          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2.5 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <Upload className="h-4 w-4" />
            Імпортувати JSON
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            onChange={handleFileChange}
            className="hidden"
          />
        </div>
      </div>
    </div>
  );
}
