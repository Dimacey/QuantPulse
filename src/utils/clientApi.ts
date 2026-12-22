import type { DataSourceType } from './types';

export const STORAGE_KEYS = {
  GEMINI_KEY: 'quantpulse_gemini_byok_key',
  BOT_CONFIG: 'quantpulse_bot_config_v1',
  PORTFOLIO: 'quantpulse_paper_portfolio_v1',
  NOTIFICATIONS: 'quantpulse_notifications_v1',
  ALERT_LOG: 'quantpulse_alert_log_v1',
  BROWSER_COOLDOWNS: 'quantpulse_browser_cooldowns_v1',
  BROWSER_LAST_ACTIVE: 'quantpulse_browser_last_active_v1',
  THEME: 'quantpulse_theme_v1',
  SHOW_CHANNEL: 'quantpulse_show_channel_v1',
  SHOW_LIQUIDITY_LEVELS: 'quantpulse_show_liq_levels_v1',
} as const;

export function getSavedGeminiKey(): string {
  try {
    return localStorage.getItem(STORAGE_KEYS.GEMINI_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function setSavedGeminiKey(key: string): void {
  try {
    const clean = key.trim();
    if (clean) {
      localStorage.setItem(STORAGE_KEYS.GEMINI_KEY, clean);
    } else {
      localStorage.removeItem(STORAGE_KEYS.GEMINI_KEY);
    }
  } catch {
    // ігноруємо обмеження storage
  }
}

export function isAsciiApiKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && /^[\x21-\x7E]+$/.test(trimmed);
}

/**
 * Уніфікований fetch: підставляє x-gemini-api-key лише якщо користувач зберіг свій ASCII BYOK-ключ.
 * Ніколи не блокує запити при порожньому localStorage.
 */
export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const key = getSavedGeminiKey();
  if (isAsciiApiKey(key)) {
    headers.set('x-gemini-api-key', key);
  }
  if (!headers.has('Content-Type') && init.body && typeof init.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}

export function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '—';
  if (price >= 1000) return price.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (price >= 10) return price.toLocaleString('uk-UA', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  if (price >= 1) return price.toLocaleString('uk-UA', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  return price.toLocaleString('uk-UA', { minimumFractionDigits: 5, maximumFractionDigits: 5 });
}

export function formatUsdt(amount: number): string {
  if (!Number.isFinite(amount)) return '—';
  const sign = amount > 0 ? '+' : '';
  return `${sign}${amount.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`;
}

export function formatTimeUk(ts: number): string {
  return new Date(ts).toLocaleString('uk-UA', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function dataSourceLabel(source: DataSourceType): string {
  switch (source) {
    case 'binance_fapi':
      return 'Binance Futures Live';
    case 'binance_vision':
      return 'Binance Vision Live';
    case 'binance_ws':
      return 'Binance WebSocket';
    case 'offline_sim':
      return 'Локальна симуляція (офлайн/резерв)';
  }
}

export function playSignalChime(direction: 'LONG' | 'SHORT'): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const baseFreq = direction === 'LONG' ? 587.33 : 440;
    osc.frequency.setValueAtTime(baseFreq, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(
      direction === 'LONG' ? 880 : 329.63,
      ctx.currentTime + 0.18,
    );
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
  } catch {
    // браузер може заблокувати автозапуск звуку до першого кліку
  }
}

export function sendBrowserNotification(title: string, body: string): void {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, {
        body,
        icon: '/pwa-192x192.png',
      });
    }
  } catch {
    // ігноруємо в обмежених контекстах
  }
}
