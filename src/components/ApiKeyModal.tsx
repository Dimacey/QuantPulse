import { useState } from 'react';
import { CheckCircle2, KeyRound, Loader2, Trash2, X, AlertCircle } from 'lucide-react';
import { getSavedGeminiKey, isAsciiApiKey, setSavedGeminiKey } from '../utils/clientApi';

interface ApiKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
  onKeyChanged: () => void;
  guestNotice?: string;
}

export function ApiKeyModal({ isOpen, onClose, onKeyChanged, guestNotice }: ApiKeyModalProps) {
  const [keyInput, setKeyInput] = useState(() => getSavedGeminiKey());
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  if (!isOpen) return null;

  const handleSave = () => {
    const clean = keyInput.trim();
    if (clean && !isAsciiApiKey(clean)) {
      setStatus({
        type: 'err',
        text: 'API-ключ має містити лише латинські літери, цифри та символи без пробілів або кирилиці.',
      });
      return;
    }
    setSavedGeminiKey(clean);
    onKeyChanged();
    setStatus({
      type: 'ok',
      text: clean
        ? 'Ключ збережено локально у вашому браузері.'
        : 'Збережений ключ очищено.',
    });
  };

  const handleClear = () => {
    setKeyInput('');
    setSavedGeminiKey('');
    onKeyChanged();
    setStatus({ type: 'ok', text: 'Ключ видалено з локального сховища браузера.' });
  };

  const handlePing = async () => {
    const clean = keyInput.trim();
    if (!clean) {
      setStatus({
        type: 'err',
        text: 'API-ключ порожній. Вставте свій Gemini API-ключ перед перевіркою.',
      });
      return;
    }
    if (!isAsciiApiKey(clean)) {
      setStatus({
        type: 'err',
        text: 'Некоректні символи в ключі: дозволені лише латинські символи та знаки без пробілів або кирилиці.',
      });
      return;
    }
    setTesting(true);
    setStatus(null);
    try {
      const resp = await fetch('/api/ai/ping-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: clean }),
      });
      const data = (await resp.json()) as { ok?: boolean; message?: string; error?: string };
      if (!resp.ok || !data.ok) {
        setStatus({
          type: 'err',
          text: data.error || 'Помилка перевірки ключа.',
        });
      } else {
        setSavedGeminiKey(clean);
        onKeyChanged();
        setStatus({
          type: 'ok',
          text: data.message || 'Ключ дійсний і готовий до роботи.',
        });
      }
    } catch {
      setStatus({
        type: 'err',
        text: 'Не вдалося виконати перевірку зʼєднання із сервером.',
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="byok-modal-title"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-5 w-5 text-sky-400 shrink-0" />
            <h2 id="byok-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Власний Gemini API-ключ (BYOK)
            </h2>
          </div>
          <button
            type="button"
            aria-label="Закрити вікно API-ключа"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
          Усі індикатори, конфлюенс-сигнали, бектестер і паперові угоди працюють повністю без ШІ. Власний ключ потрібен лише для інтерактивних ШІ-пояснень сетапів у публічному режимі.
        </p>

        {guestNotice && (
          <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
            {guestNotice}
          </div>
        )}

        <div className="mt-4">
          <label
            htmlFor="byok-gemini-input"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Ваш Gemini API-ключ (зберігається тільки в localStorage)
          </label>
          <input
            id="byok-gemini-input"
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            placeholder="AIza..."
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
          />
        </div>

        {status && (
          <div
            className={`mt-3 flex items-start gap-2 rounded-lg border p-3 text-xs ${
              status.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
            }`}
          >
            {status.type === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            )}
            <span>{status.text}</span>
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Очистити
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePing}
              disabled={testing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-700 dark:text-sky-300 hover:bg-sky-500/20 disabled:opacity-50 transition-colors"
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Перевірити (Ping)
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors"
            >
              Зберегти
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
