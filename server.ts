import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI } from '@google/genai';
import {
  isDevAutoUnlockEligible,
  isValidAsciiApiKey,
  resolveAiAccessPolicy,
} from './src/utils/aiAccessPolicy';
import {
  maskAutonomousStateForClient,
  mergeAlertLogs,
  mergeTabAnalytics,
  runAutonomousBotTick,
  sanitizeAlertEvents,
  sanitizeBotConfig,
  sanitizePortfolioState,
  shouldPersistAwakeTickResult,
  shouldRunAwakeAutonomousCheck,
  VALID_SPA_TABS,
  type PositionCatchupBars,
} from './src/utils/autonomousEngine';
import {
  readAutonomousState,
  resolveBotControlAccess,
  resolveStorageBackend,
  writeAutonomousState,
} from './src/utils/cloudStateStore';
import {
  analyzeConfluence,
  generateSyntheticCandles,
  generateSyntheticOrderBook,
  higherTimeframeFor,
  timeframeMs,
} from './src/utils/confluenceEngine';
import { calcATR, calcOrderBookImbalance } from './src/utils/indicators';
import { applyLiveTickToCandles, parseBinanceStreamTick } from './src/utils/liveTicker';
import type {
  Candle,
  DataSourceType,
  FrvpPrecisionMode,
  MarketMode,
  OrderBookSnapshot,
  SignalAnalysis,
  TabAnalyticsState,
  Timeframe,
} from './src/utils/types';

function parseFrvpPrecision(raw: unknown): FrvpPrecisionMode {
  if (raw === 'high' || raw === 'atr_auto') return raw;
  return 'standard';
}

const PORT = Number(process.env.PORT || 3000);
const NODE_ENV = process.env.NODE_ENV || 'development';
const GUEST_STRICT_MODE = process.env.GUEST_STRICT_MODE !== 'false';
const PRIMARY_MODEL = process.env.GEMINI_MODEL_PRIMARY || 'gemini-helium';
const FALLBACK_MODEL = process.env.GEMINI_MODEL_FALLBACK || 'gemini-3.5-flash-lite';
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const AI_TIMEOUT_MS = 20_000;

const SYMBOL_RE = /^[A-Z0-9]{4,18}$/;
const VALID_TIMEFRAMES = new Set<Timeframe>(['5m', '15m', '1h', '4h']);
const TELEGRAM_TOKEN_RE = /^\d{6,16}:[A-Za-z0-9_-]{25,64}$/;
const CHAT_ID_RE = /^-?\d{5,20}$/;

const POPULAR_PAIRS = [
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

// Rate limiter для ШІ-маршрутів (30/хв) та Telegram/Cron (20/хв)
const aiRateLimitMap = new Map<string, number[]>();
const telegramRateLimitMap = new Map<string, number[]>();

function checkSlidingRateLimit(
  bucketMap: Map<string, number[]>,
  ip: string,
  limitPerMin: number,
): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (bucketMap.get(ip) ?? []).filter((t) => t > windowStart);
  if (timestamps.length >= limitPerMin) {
    bucketMap.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  bucketMap.set(ip, timestamps);
  return true;
}

function checkAiRateLimit(ip: string): boolean {
  return checkSlidingRateLimit(aiRateLimitMap, ip, 30);
}

function checkTelegramRateLimit(ip: string): boolean {
  return checkSlidingRateLimit(telegramRateLimitMap, ip, 20);
}

// Короткий кеш ринкових даних, щоб не перевищувати ліміти Binance
interface CachedCandles {
  candles: Candle[];
  source: DataSourceType;
  fetchedAt: number;
}
interface LivePriceTick {
  symbol: string;
  marketMode: MarketMode;
  price: number;
  high: number;
  low: number;
  ts: number;
  sourceKind: 'bookTicker' | 'aggTrade' | 'kline' | 'rest';
}
const klineCache = new Map<string, CachedCandles>();
const liveTicks = new Map<string, LivePriceTick>();
const symbolDataSources = new Map<string, DataSourceType>();

function getFreshLiveTick(marketMode: MarketMode, symbol: string, maxAgeMs = 12_000): LivePriceTick | null {
  const tick = liveTicks.get(`${marketMode}:${symbol}`);
  if (!tick || Date.now() - tick.ts > maxAgeMs) return null;
  return tick;
}

async function fetchRestLivePrice(symbol: string, marketMode: MarketMode): Promise<number | null> {
  try {
    if (marketMode === 'futures') {
      try {
        const res = await fetchJsonWithTimeout<{ price?: string }>(
          `https://fapi.binance.com/fapi/v1/ticker/price?symbol=${encodeURIComponent(symbol)}`,
          2500,
        );
        const p = Number(res?.price);
        if (Number.isFinite(p) && p > 0) return p;
      } catch {
        // fallback на data-api.binance.vision
      }
    }
    const res = await fetchJsonWithTimeout<{ price?: string }>(
      `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`,
      2500,
    );
    const p = Number(res?.price);
    if (Number.isFinite(p) && p > 0) return p;
  } catch {
    // ігноруємо тимчасовий збій
  }
  return null;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function normalizeGeminiErrorUk(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const lower = msg.toLowerCase();
  if (
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('bytestring') ||
    lower.includes('iso-8859-1') ||
    lower.includes('400')
  ) {
    return 'Недійсний формат або значення Gemini API-ключа. Перевірте ключ і повторіть спробу.';
  }
  if (lower.includes('permission_denied') || lower.includes('403')) {
    return 'Доступ відхилено (403). Переконайтеся, що ключ активний і має потрібні дозволи.';
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return 'Перевищено квоту запитів до Gemini API (429). Спробуйте трохи пізніше або використайте інший ключ.';
  }
  if (lower.includes('timeout') || lower.includes('abort')) {
    return 'Час очікування відповіді від моделі вичерпано (20 с).';
  }
  return 'Не вдалося зʼєднатися з Gemini API. Перевірте мережу та дійсність ключа.';
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 5500): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function parseBinanceKlines(raw: unknown[][]): Candle[] {
  return raw.map((row) => ({
    openTime: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: Number(row[6]),
    quoteVolume: Number(row[7]),
    trades: Number(row[8]),
    takerBuyBaseVolume: Number(row[9]),
    takerBuyQuoteVolume: Number(row[10]),
  }));
}

async function getMarketCandles(
  symbol: string,
  timeframe: Timeframe,
  marketMode: MarketMode,
  limit = 200,
): Promise<{ candles: Candle[]; source: DataSourceType }> {
  const key = `${marketMode}:${symbol}:${timeframe}:${limit}`;
  const symKey = `${marketMode}:${symbol}`;
  const cached = klineCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < 4_000) {
    symbolDataSources.set(symKey, cached.source);
    return { candles: cached.candles, source: cached.source };
  }

  try {
    if (marketMode === 'futures') {
      const fapiUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(
        symbol,
      )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}`;
      try {
        const raw = await fetchJsonWithTimeout<unknown[][]>(fapiUrl, 4500);
        if (Array.isArray(raw) && raw.length >= 60) {
          const candles = parseBinanceKlines(raw);
          klineCache.set(key, { candles, source: 'binance_fapi', fetchedAt: Date.now() });
          symbolDataSources.set(symKey, 'binance_fapi');
          return { candles, source: 'binance_fapi' };
        }
      } catch {
        // Якщо fapi.binance.com повернув 451 у дата-центрі, fallback на data-api.binance.vision
      }
    }

    const visionUrl = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(
      symbol,
    )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}`;
    const raw = await fetchJsonWithTimeout<unknown[][]>(visionUrl, 4500);
    if (Array.isArray(raw) && raw.length >= 60) {
      const candles = parseBinanceKlines(raw);
      klineCache.set(key, { candles, source: 'binance_vision', fetchedAt: Date.now() });
      symbolDataSources.set(symKey, 'binance_vision');
      return { candles, source: 'binance_vision' };
    }
  } catch {
    // Продовжуємо до детермінованої локальної симуляції
  }

  const fallback = generateSyntheticCandles(symbol, timeframe, limit, Date.now());
  klineCache.set(key, { candles: fallback, source: 'offline_sim', fetchedAt: Date.now() });
  symbolDataSources.set(symKey, 'offline_sim');
  return { candles: fallback, source: 'offline_sim' };
}

async function fetchBinanceBatch(
  symbol: string,
  timeframe: Timeframe,
  marketMode: MarketMode,
  limit: number,
  endTime?: number,
): Promise<{ candles: Candle[]; source: DataSourceType } | null> {
  const endParam = endTime !== undefined ? `&endTime=${Math.floor(endTime)}` : '';
  if (marketMode === 'futures') {
    const fapiUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(
      symbol,
    )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}${endParam}`;
    try {
      const raw = await fetchJsonWithTimeout<unknown[][]>(fapiUrl, 5000);
      if (Array.isArray(raw) && raw.length > 0) {
        return { candles: parseBinanceKlines(raw), source: 'binance_fapi' };
      }
    } catch {
      // fallback на data-api.binance.vision
    }
  }

  const visionUrl = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(
    symbol,
  )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}${endParam}`;
  try {
    const raw = await fetchJsonWithTimeout<unknown[][]>(visionUrl, 5000);
    if (Array.isArray(raw) && raw.length > 0) {
      return { candles: parseBinanceKlines(raw), source: 'binance_vision' };
    }
  } catch {
    // ігноруємо мережевий збій
  }
  return null;
}

async function getPaginatedMarketCandles(
  symbol: string,
  timeframe: Timeframe,
  marketMode: MarketMode,
  totalLimit = 1500,
): Promise<{ candles: Candle[]; source: DataSourceType }> {
  const target = Math.min(3000, Math.max(200, Math.round(totalLimit)));
  if (target <= 1000) {
    return getMarketCandles(symbol, timeframe, marketMode, target);
  }

  const cacheKey = `deep:${marketMode}:${symbol}:${timeframe}:${target}`;
  const cached = klineCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 30_000) {
    return { candles: cached.candles, source: cached.source };
  }

  const map = new Map<number, Candle>();
  let endTime: number | undefined;
  let source: DataSourceType = 'offline_sim';

  const maxBatches = Math.ceil(target / 1000);
  for (let b = 0; b < maxBatches; b++) {
    const batchSize = Math.min(1000, target - map.size);
    if (batchSize <= 0) break;
    const batch = await fetchBinanceBatch(symbol, timeframe, marketMode, batchSize, endTime);
    if (!batch || batch.candles.length === 0) break;
    source = batch.source;
    for (const c of batch.candles) {
      map.set(c.openTime, c);
    }
    const earliest = batch.candles[0]?.openTime;
    if (!earliest || batch.candles.length < batchSize) break;
    endTime = earliest - 1;
  }

  if (map.size >= 200) {
    const sorted = Array.from(map.values())
      .sort((a, b) => a.openTime - b.openTime)
      .slice(-target);
    klineCache.set(cacheKey, { candles: sorted, source, fetchedAt: Date.now() });
    return { candles: sorted, source };
  }

  const fallback = generateSyntheticCandles(symbol, timeframe, target, Date.now());
  klineCache.set(cacheKey, { candles: fallback, source: 'offline_sim', fetchedAt: Date.now() });
  return { candles: fallback, source: 'offline_sim' };
}

async function getOrderBookAndFunding(
  symbol: string,
  marketMode: MarketMode,
  refPrice: number,
): Promise<{ orderBook: OrderBookSnapshot; fundingRatePct: number }> {
  let fundingRatePct = marketMode === 'futures' ? 0.01 : 0;
  try {
    if (marketMode === 'futures') {
      try {
        const prem = await fetchJsonWithTimeout<{ lastFundingRate?: string }>(
          `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
          3000,
        );
        if (prem?.lastFundingRate) {
          fundingRatePct = Number((Number(prem.lastFundingRate) * 100).toFixed(4));
        }
      } catch {
        // залишаємо базове значення funding
      }
    }

    const depthUrl =
      marketMode === 'futures'
        ? `https://fapi.binance.com/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=20`
        : `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=20`;

    let depthRaw: { bids?: [string, string][]; asks?: [string, string][] } | null = null;
    try {
      depthRaw = await fetchJsonWithTimeout(depthUrl, 3200);
    } catch {
      if (marketMode === 'futures') {
        depthRaw = await fetchJsonWithTimeout(
          `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=20`,
          3200,
        );
      }
    }

    if (depthRaw?.bids?.length && depthRaw?.asks?.length) {
      const bids: [number, number][] = depthRaw.bids.map(([p, q]) => [Number(p), Number(q)]);
      const asks: [number, number][] = depthRaw.asks.map(([p, q]) => [Number(p), Number(q)]);
      return { orderBook: calcOrderBookImbalance(bids, asks), fundingRatePct };
    }
  } catch {
    // резервний синтетичний стакан
  }

  return { orderBook: generateSyntheticOrderBook(refPrice), fundingRatePct };
}

async function analyzeSymbolFull(
  symbol: string,
  marketMode: MarketMode,
  timeframe: Timeframe,
  minConfidence = 68,
  cooldownMinutes = 30,
  frvpPrecision: FrvpPrecisionMode = 'standard',
  antiManipulationEnabled = true,
  lastSignalTimestamp?: number,
  mtfStrictGate = false,
  slAtrMult?: number,
  tp1AtrMult?: number,
  tp2AtrMult?: number,
): Promise<SignalAnalysis> {
  const htf = higherTimeframeFor(timeframe);
  const primaryLimit = timeframe === '5m' ? 320 : 240;
  const [{ candles: rawCandles, source }, htfRes] = await Promise.all([
    getMarketCandles(symbol, timeframe, marketMode, primaryLimit),
    htf === timeframe
      ? Promise.resolve(null)
      : getMarketCandles(symbol, htf, marketMode, 140),
  ]);

  let freshTick = getFreshLiveTick(marketMode, symbol, 5_000);
  if (!freshTick && source !== 'offline_sim') {
    const restPrice = await fetchRestLivePrice(symbol, marketMode);
    if (restPrice !== null) {
      freshTick = {
        symbol,
        marketMode,
        price: restPrice,
        high: restPrice,
        low: restPrice,
        ts: Date.now(),
        sourceKind: 'rest',
      };
      liveTicks.set(`${marketMode}:${symbol}`, freshTick);
    }
  }

  const candles =
    source !== 'offline_sim' && freshTick
      ? applyLiveTickToCandles(rawCandles, freshTick.price, freshTick.high, freshTick.low, source)
      : rawCandles;
  const lastPrice = candles[candles.length - 1]?.close ?? 0;
  const { orderBook, fundingRatePct } = await getOrderBookAndFunding(
    symbol,
    marketMode,
    lastPrice,
  );

  const analysis = analyzeConfluence({
    symbol,
    marketMode,
    timeframe,
    candles,
    higherCandles: htfRes?.candles,
    orderBook,
    fundingRatePct,
    dataSource: source,
    minConfidence,
    lastSignalTimestamp,
    cooldownMinutes,
    useClosedCandle: true,
    frvpPrecision,
    antiManipulationEnabled,
    mtfStrictGate,
    slAtrMult,
    tp1AtrMult,
    tp2AtrMult,
  });

  const recentBars = candles.slice(-20).map((c) => ({
    openTime: c.openTime,
    closeTime: c.closeTime,
    high: c.high,
    low: c.low,
    close: c.close,
  }));

  return { ...analysis, recentBars };
}

function buildLocalSetupExplanation(analysis: SignalAnalysis): string {
  const topFactors = [...analysis.factors]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((f) => `${f.label} (${f.score}/100): ${f.rationale}`)
    .join(' ');
  const marketText =
    analysis.marketMode === 'futures'
      ? `Фʼючерсний ринок (Funding ${analysis.fundingRatePct.toFixed(4)}%)`
      : 'Спотовий ринок';

  const contextParts: string[] = [];
  if (analysis.priceChannel) {
    contextParts.push(`Канал ціни: ${analysis.priceChannel.summaryUk}`);
  }
  if (analysis.liquidityLevels) {
    contextParts.push(`Ключові рівні ліквідності: ${analysis.liquidityLevels.summaryUk}.`);
  }
  if (analysis.manipulationTrap?.active) {
    contextParts.push(`Увага на структуру: ${analysis.manipulationTrap.labelUk}.`);
  }
  if (analysis.postSweepSetup?.active) {
    contextParts.push(`Фаза AMD: ${analysis.postSweepSetup.phaseUk}.`);
  }

  return [
    `Аналіз ${analysis.symbol} (${analysis.timeframe} / старший ${analysis.higherTimeframe}) · ${marketText}.`,
    `Поточний режим: «${analysis.regimeLabel}» (ADX ${analysis.adx}, волатильність ATR ${analysis.atrPct}%).`,
    `Висновок ядра: напрямок ${analysis.direction}, індекс конфлюенсу ${analysis.confidenceScore}/100, співвідношення R:R 1:${analysis.riskRewardRatio}.`,
    ...(contextParts.length > 0 ? [contextParts.join(' ')] : []),
    `Ключові аргументи: ${topFactors}`,
    `Ризик-орієнтири: вхід біля ${analysis.entryPrice.toFixed(4)}, Stop-Loss ${analysis.stopLoss.toFixed(
      4,
    )}, TP1 ${analysis.takeProfit1.toFixed(4)}, TP2 ${analysis.takeProfit2.toFixed(
      4,
    )}. Дотримуйтеся фіксованого ризику на угоду та дочекайтеся підтвердження закритої свічки.`,
  ].join('\n\n');
}

async function runGeminiWithTimeout(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const controller = new AbortController();
  const timeoutPromise = new Promise<never>((_, reject) => {
    const id = setTimeout(() => {
      controller.abort();
      reject(new Error('Request timeout after 20s'));
    }, AI_TIMEOUT_MS);
    controller.signal.addEventListener('abort', () => clearTimeout(id));
  });

  const callPromise = ai.interactions.create({
    model,
    input: prompt,
    system_instruction:
      'Ти — досвідчений кількісний аналітик криптовалютних ринків. Пиши виключно літературною українською мовою. Пояснюй знайдений алгоритмом торговий сетап стисло (4–6 речень), професійно, без обіцянок гарантованого прибутку, з акцентом на ризики, режим ринку та ключові рівні SL/TP.',
    generation_config: {
      thinking_level: 'low',
    },
    store: false,
  });

  const interaction = await Promise.race([callPromise, timeoutPromise]);
  const text = interaction.output_text?.trim();
  if (!text) {
    throw new Error('Порожня відповідь від моделі');
  }
  return text;
}

function formatTelegramSignalHtml(analysis: SignalAnalysis): string {
  const dirLabel =
    analysis.direction === 'LONG'
      ? '🟢 КУПІВЛЯ / LONG'
      : analysis.direction === 'SHORT'
        ? analysis.marketMode === 'futures'
          ? '🔴 ПРОДАЖ / SHORT'
          : '🟠 ФІКСАЦІЯ / ВИХІД'
        : '⚪ ОЧІКУВАННЯ';
  const modeLabel = analysis.marketMode === 'futures' ? 'Фʼючерси USDT-M' : 'Спот';

  return [
    `<b>QuantPulse · ${analysis.symbol}</b>`,
    `${dirLabel} · <b>${analysis.confidenceScore}/100</b>`,
    `Ринок: ${modeLabel} · ТФ: ${analysis.timeframe} (MTF ${analysis.higherTimeframe})`,
    `Режим: ${analysis.regimeLabel}`,
    ``,
    `Вхід: <code>${analysis.entryPrice.toFixed(4)}</code>`,
    `Stop-Loss: <code>${analysis.stopLoss.toFixed(4)}</code>`,
    `Take-Profit 1: <code>${analysis.takeProfit1.toFixed(4)}</code>`,
    `Take-Profit 2: <code>${analysis.takeProfit2.toFixed(4)}</code>`,
    `Співвідношення R:R: <b>1:${analysis.riskRewardRatio}</b>`,
    ``,
    `<i>Симуляційне сповіщення. Не є фінансовою порадою.</i>`,
  ].join('\n');
}

async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  htmlText: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!TELEGRAM_TOKEN_RE.test(botToken.trim())) {
    return { ok: false, error: 'Некоректний формат токена Telegram-бота.' };
  }
  if (!CHAT_ID_RE.test(chatId.trim())) {
    return { ok: false, error: 'Некоректний формат Chat ID (очікується число).' };
  }
  const url = `${TELEGRAM_API_BASE}/bot${botToken.trim()}/sendMessage`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId.trim(),
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    const data = (await resp.json()) as { ok?: boolean; description?: string };
    if (!resp.ok || !data.ok) {
      return {
        ok: false,
        error: data.description
          ? `Telegram відхилив запит: ${data.description}`
          : 'Не вдалося надіслати повідомлення в Telegram.',
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Мережева помилка при зверненні до Telegram Bot API.' };
  } finally {
    clearTimeout(timer);
  }
}

async function createServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '512kb' }));

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 300_000;

  const storageBackend = resolveStorageBackend();

  // Серіалізуємо читання/запис автономного стану (cron, ручний run-now, sync, ws_awake та аналітика вкладок),
  // щоб виключити гонки й перезапис позицій у Upstash Redis / GCS.
  let autonomousStateChain: Promise<unknown> = Promise.resolve();
  const withAutonomousLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = autonomousStateChain.then(fn, fn);
    autonomousStateChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  let cachedAutonomousEnabledHint: boolean | null = null;
  let lastAwakeAutoCheckAt = 0;

  // Легка персистентна безкукова аналітика переглядів вкладок SPA (з коалесцентним записом)
  let cachedAnalyticsBase: TabAnalyticsState | null = null;
  const pendingTabDeltas = new Map<string, number>();
  let tabFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let tabFlushInFlight: Promise<void> | null = null;

  const snapshotPendingDeltas = (): Record<string, number> => {
    const deltas: Record<string, number> = {};
    for (const [k, v] of pendingTabDeltas.entries()) {
      if (v > 0) deltas[k] = v;
    }
    return deltas;
  };

  const acknowledgePendingDeltas = (deltas: Record<string, number>) => {
    for (const [k, v] of Object.entries(deltas)) {
      if (v <= 0) continue;
      const next = (pendingTabDeltas.get(k) ?? 0) - v;
      if (next <= 0) pendingTabDeltas.delete(k);
      else pendingTabDeltas.set(k, next);
    }
  };

  const peekCombinedAnalytics = (base: TabAnalyticsState | null): TabAnalyticsState =>
    mergeTabAnalytics(base ?? undefined, snapshotPendingDeltas(), base?.updatedAt ?? Date.now());

  const flushTabAnalytics = async (): Promise<void> => {
    if (tabFlushTimer) {
      clearTimeout(tabFlushTimer);
      tabFlushTimer = null;
    }
    if (tabFlushInFlight) {
      await tabFlushInFlight;
    }
    const deltas = snapshotPendingDeltas();
    if (Object.keys(deltas).length === 0) return;

    tabFlushInFlight = withAutonomousLock(async () => {
      try {
        const current = await readAutonomousState(storageBackend);
        cachedAutonomousEnabledHint = current.enabled;
        const nextAnalytics = mergeTabAnalytics(current.analytics, deltas, Date.now());
        await writeAutonomousState(storageBackend, {
          ...current,
          analytics: nextAnalytics,
        });
        cachedAnalyticsBase = nextAnalytics;
        acknowledgePendingDeltas(deltas);
      } catch {
        // Залишаємо незбережені дельти у пам'яті для наступної спроби
      }
    });

    try {
      await tabFlushInFlight;
    } finally {
      tabFlushInFlight = null;
    }
  };

  const scheduleTabAnalyticsFlush = () => {
    if (tabFlushTimer) return;
    tabFlushTimer = setTimeout(() => {
      tabFlushTimer = null;
      void flushTabAnalytics();
    }, 10_000);
    tabFlushTimer.unref();
  };

  // WebSocket-шлюз монтується ТІЛЬКИ на /ws через noServer (без знищення сокетів Vite HMR)
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }

    if (NODE_ENV === 'production') {
      socket.destroy();
    }
  });

  interface ClientSession {
    watchlist: string[];
    positionSymbols: string[];
    marketMode: MarketMode;
    timeframe: Timeframe;
    minConfidence: number;
    cooldownMinutes: number;
    frvpPrecision: FrvpPrecisionMode;
    antiManipulationEnabled: boolean;
    mtfStrictGate: boolean;
    slAtrMult?: number;
    tp1AtrMult?: number;
    tp2AtrMult?: number;
  }
  const clientSessions = new Map<WebSocket, ClientSession>();
  let liveTicksDirty = false;
  let binanceSpotWs: WebSocket | null = null;
  let binanceFuturesWs: WebSocket | null = null;
  let spotStreamKey = '';
  let futuresStreamKey = '';
  let binanceReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let binanceRetryMs = 5000;

  const compactAnalysis = (sig: SignalAnalysis): SignalAnalysis => {
    const { candles: _c, ...rest } = sig;
    return {
      ...rest,
      volumeProfile: rest.volumeProfile ? { ...rest.volumeProfile, buckets: [] } : undefined,
    };
  };

  const broadcastWs = (payload: unknown) => {
    const raw = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  };

  const executeServerAutonomousCycle = (options: {
    source: 'http_cron' | 'http_manual' | 'ws_awake';
    useStoredConfig?: boolean;
    body?: Record<string, unknown>;
  }) =>
    withAutonomousLock(async () => {
      const savedState = await readAutonomousState(storageBackend);
      cachedAutonomousEnabledHint = savedState.enabled;

      if (options.source === 'ws_awake' && !savedState.enabled) {
        return {
          skipped: true as const,
          scanned: 0,
          triggeredSignals: [] as SignalAnalysis[],
          openedPositions: [],
          closedTrades: [],
          telegramSent: 0,
          summaryUk: '24/7 режим вимкнено.',
          nextState: savedState,
        };
      }

      const body = options.body ?? {};
      const useStoredConfig = options.useStoredConfig !== false;
      const mergedConfig = useStoredConfig
        ? savedState.botConfig
        : sanitizeBotConfig({
            ...savedState.botConfig,
            ...(Array.isArray(body.symbols) ? { watchlist: body.symbols } : {}),
            ...(body.marketMode ? { marketMode: body.marketMode as MarketMode } : {}),
            ...(body.timeframe ? { timeframe: body.timeframe as Timeframe } : {}),
            ...(body.minConfidence !== undefined ? { minConfidence: Number(body.minConfidence) } : {}),
            ...(body.cooldownMinutes !== undefined
              ? { cooldownMinutes: Number(body.cooldownMinutes) }
              : {}),
            ...(body.frvpPrecision ? { frvpPrecision: parseFrvpPrecision(body.frvpPrecision) } : {}),
            ...(body.antiManipulationEnabled !== undefined
              ? { antiManipulationEnabled: body.antiManipulationEnabled !== false }
              : {}),
            ...(body.mtfStrictGate !== undefined ? { mtfStrictGate: body.mtfStrictGate === true } : {}),
          });

      const workingState = {
        ...savedState,
        botConfig: mergedConfig,
      };

      const symbols = mergedConfig.watchlist.slice(0, 10);
      const analyses = await Promise.all(
        symbols.map((sym) => {
          const cooldownKey = `${mergedConfig.marketMode}:${sym}:${mergedConfig.timeframe}`;
          return analyzeSymbolFull(
            sym,
            mergedConfig.marketMode,
            mergedConfig.timeframe,
            mergedConfig.minConfidence,
            mergedConfig.cooldownMinutes,
            mergedConfig.frvpPrecision ?? 'standard',
            mergedConfig.antiManipulationEnabled !== false,
            workingState.cooldownsByKey[cooldownKey],
            mergedConfig.mtfStrictGate === true,
            mergedConfig.slAtrMult,
            mergedConfig.tp1AtrMult,
            mergedConfig.tp2AtrMult,
          );
        }),
      );

      // Підтягуємо точні свічки для відкритих серверних позицій (у т.ч. на інших ТФ або парах)
      const barsByPositionKey = new Map<string, PositionCatchupBars>();
      const posPairs = new Map<
        string,
        { symbol: string; marketMode: MarketMode; timeframe: Timeframe }
      >();
      for (const pos of workingState.portfolio.positions) {
        const tf: Timeframe =
          pos.timeframe && VALID_TIMEFRAMES.has(pos.timeframe)
            ? pos.timeframe
            : mergedConfig.timeframe;
        posPairs.set(`${pos.marketMode}:${pos.symbol}:${tf}`, {
          symbol: pos.symbol,
          marketMode: pos.marketMode,
          timeframe: tf,
        });
      }
      await Promise.all(
        Array.from(posPairs.entries()).map(async ([k, item]) => {
          const { candles } = await getMarketCandles(item.symbol, item.timeframe, item.marketMode, 120);
          const atrSeries = calcATR(candles, 14);
          const atr = atrSeries[candles.length - 1] ?? 0;
          barsByPositionKey.set(k, {
            atr: Number.isFinite(atr) ? atr : 0,
            bars: candles.map((c) => ({
              openTime: c.openTime,
              closeTime: c.closeTime,
              high: c.high,
              low: c.low,
              close: c.close,
            })),
          });
        }),
      );

      const tickNow = Date.now();
      const tickResult = runAutonomousBotTick({
        state: workingState,
        analyses,
        barsByPositionKey,
        now: tickNow,
      });

      const bodyToken = typeof body.telegramBotToken === 'string' ? body.telegramBotToken.trim() : '';
      const bodyChat = typeof body.telegramChatId === 'string' ? body.telegramChatId.trim() : '';
      const effToken =
        bodyToken || workingState.telegramBotToken || (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
      const effChat =
        bodyChat || workingState.telegramChatId || (process.env.TELEGRAM_CHAT_ID ?? '').trim();
      const shouldSendTg = Boolean(
        effToken && effChat && (workingState.telegramEnabled || (bodyToken && bodyChat)),
      );

      let telegramSent = 0;
      if (shouldSendTg && tickResult.telegramMessages.length > 0) {
        for (const html of tickResult.telegramMessages.slice(0, 8)) {
          const tgRes = await sendTelegramMessage(effToken, effChat, html);
          if (tgRes.ok) telegramSent += 1;
        }
      }

      if (tickResult.newAlertEvents.length > 0 && tickResult.nextState.recentAlertEvents) {
        const newIds = new Set(tickResult.newAlertEvents.map((e) => e.id));
        const actualStatus = !shouldSendTg
          ? ('skipped' as const)
          : telegramSent > 0
            ? ('sent' as const)
            : ('error' as const);
        const actualChannels: ('cron' | 'telegram')[] =
          actualStatus === 'sent' ? ['cron', 'telegram'] : ['cron'];
        tickResult.nextState.recentAlertEvents = tickResult.nextState.recentAlertEvents.map((item) =>
          newIds.has(item.id)
            ? { ...item, telegramStatus: actualStatus, channels: actualChannels }
            : item,
        );
      }

      if (tickResult.nextState.recentTickLogs.length > 0) {
        tickResult.nextState.recentTickLogs[0] = {
          ...tickResult.nextState.recentTickLogs[0],
          telegramSent,
        };
      }

      const mustPersist =
        options.source !== 'ws_awake' ||
        shouldPersistAwakeTickResult({
          tickResult,
          previousLastTickAt: savedState.lastTickAt,
          previousOpenPositionsCount: savedState.portfolio.positions.length,
          hasPendingTabAnalytics: pendingTabDeltas.size > 0,
          now: tickNow,
        });

      if (mustPersist) {
        const tabDeltas = snapshotPendingDeltas();
        const nextAnalytics = mergeTabAnalytics(tickResult.nextState.analytics, tabDeltas, tickNow);
        tickResult.nextState.analytics = nextAnalytics;

        await writeAutonomousState(storageBackend, tickResult.nextState);
        cachedAnalyticsBase = nextAnalytics;
        cachedAutonomousEnabledHint = tickResult.nextState.enabled;
        acknowledgePendingDeltas(tabDeltas);

        if (options.source !== 'ws_awake') {
          for (const sig of tickResult.triggeredSignals) {
            broadcastWs({ type: 'signal:triggered', signal: compactAnalysis(sig) });
          }
        }
        broadcastWs({
          type: 'autonomous:tick',
          timestamp: tickNow,
          lastTickAt: tickResult.nextState.lastTickAt,
          tickCount: tickResult.nextState.tickCount,
          triggeredCount: tickResult.triggeredSignals.length,
          openedCount: tickResult.openedPositions.length,
          closedCount: tickResult.closedTrades.length,
          telegramSent,
        });
      }

      return {
        skipped: false as const,
        scanned: analyses.length,
        triggeredSignals: tickResult.triggeredSignals,
        openedPositions: tickResult.openedPositions,
        closedTrades: tickResult.closedTrades,
        telegramSent,
        summaryUk: tickResult.summaryUk,
        nextState: tickResult.nextState,
      };
    });

  const closeUpstreamWs = () => {
    if (binanceReconnectTimer) {
      clearTimeout(binanceReconnectTimer);
      binanceReconnectTimer = null;
    }
    if (binanceSpotWs) {
      try {
        binanceSpotWs.close();
      } catch {
        // ignore
      }
      binanceSpotWs = null;
      spotStreamKey = '';
    }
    if (binanceFuturesWs) {
      try {
        binanceFuturesWs.close();
      } catch {
        // ignore
      }
      binanceFuturesWs = null;
      futuresStreamKey = '';
    }
  };

  const openBinanceCombinedStream = (mode: MarketMode, symbols: string[]) => {
    if (symbols.length === 0) return null;
    const streams = symbols
      .flatMap((s) => {
        const lower = s.toLowerCase();
        return [`${lower}@bookTicker`, `${lower}@aggTrade`, `${lower}@kline_1m`];
      })
      .join('/');
    const base =
      mode === 'futures'
        ? 'wss://fstream.binance.com/stream?streams='
        : 'wss://stream.binance.com:9443/stream?streams=';

    try {
      const upstream = new WebSocket(`${base}${streams}`);
      upstream.on('open', () => {
        binanceRetryMs = 5000;
      });
      upstream.on('message', (raw) => {
        try {
          const parsed = JSON.parse(raw.toString()) as unknown;
          const tick = parseBinanceStreamTick(parsed, mode);
          if (!tick) return;

          const key = `${mode}:${tick.symbol}`;
          const prev = liveTicks.get(key);
          const now = Date.now();
          // Не перетираємо свіжий миттєвий тік bookTicker/aggTrade повільнішим kline-кадром
          if (tick.sourceKind === 'kline' && prev && prev.sourceKind !== 'kline' && now - prev.ts < 2000) {
            return;
          }

          liveTicks.set(key, {
            symbol: tick.symbol,
            marketMode: mode,
            price: tick.price,
            high: prev ? Math.max(prev.high, tick.high) : tick.high,
            low: prev ? Math.min(prev.low, tick.low) : tick.low,
            ts: now,
            sourceKind: tick.sourceKind,
          });
          liveTicksDirty = true;
        } catch {
          // ігноруємо невалідний тік
        }
      });
      upstream.on('error', () => {
        // тихий фолбек на REST/2s-опитування
      });
      upstream.on('close', () => {
        if (mode === 'spot' && binanceSpotWs === upstream) {
          binanceSpotWs = null;
          spotStreamKey = '';
        }
        if (mode === 'futures' && binanceFuturesWs === upstream) {
          binanceFuturesWs = null;
          futuresStreamKey = '';
        }
        if (clientSessions.size > 0 && !binanceReconnectTimer) {
          const wait = binanceRetryMs;
          binanceRetryMs = Math.min(30_000, binanceRetryMs * 2);
          binanceReconnectTimer = setTimeout(() => {
            binanceReconnectTimer = null;
            syncUpstreamStreams();
          }, wait);
        }
      });
      return upstream;
    } catch {
      return null;
    }
  };

  const syncUpstreamStreams = () => {
    if (clientSessions.size === 0) {
      closeUpstreamWs();
      return;
    }
    const spotSet = new Set<string>();
    const futSet = new Set<string>();
    for (const s of clientSessions.values()) {
      for (const sym of s.watchlist.slice(0, 12)) {
        if (s.marketMode === 'spot') spotSet.add(sym);
        else futSet.add(sym);
      }
      for (const sym of s.positionSymbols.slice(0, 10)) {
        if (s.marketMode === 'spot') spotSet.add(sym);
        else futSet.add(sym);
      }
    }

    const spotList = Array.from(spotSet).sort();
    const futList = Array.from(futSet).sort();
    const nextSpotKey = spotList.join(',');
    const nextFutKey = futList.join(',');

    if (nextSpotKey !== spotStreamKey) {
      if (binanceSpotWs) {
        try {
          binanceSpotWs.close();
        } catch {
          // ignore
        }
        binanceSpotWs = null;
      }
      spotStreamKey = nextSpotKey;
      if (spotList.length > 0) {
        binanceSpotWs = openBinanceCombinedStream('spot', spotList);
      }
    }

    if (nextFutKey !== futuresStreamKey) {
      if (binanceFuturesWs) {
        try {
          binanceFuturesWs.close();
        } catch {
          // ignore
        }
        binanceFuturesWs = null;
      }
      futuresStreamKey = nextFutKey;
      if (futList.length > 0) {
        binanceFuturesWs = openBinanceCombinedStream('futures', futList);
      }
    }
  };

  wss.on('connection', (ws) => {
    clientSessions.set(ws, {
      watchlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      positionSymbols: [],
      marketMode: 'futures',
      timeframe: '15m',
      minConfidence: 68,
      cooldownMinutes: 30,
      frvpPrecision: 'standard',
      antiManipulationEnabled: true,
      mtfStrictGate: false,
    });
    syncUpstreamStreams();

    ws.send(
      JSON.stringify({
        type: 'ws:connected',
        timestamp: Date.now(),
      }),
    );

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as {
          type?: string;
          watchlist?: string[];
          positionSymbols?: string[];
          marketMode?: MarketMode;
          timeframe?: Timeframe;
          minConfidence?: number;
          cooldownMinutes?: number;
          frvpPrecision?: FrvpPrecisionMode;
          antiManipulationEnabled?: boolean;
          mtfStrictGate?: boolean;
          slAtrMult?: number;
          tp1AtrMult?: number;
          tp2AtrMult?: number;
        };
        if (msg.type === 'scanner:subscribe') {
          const prev = clientSessions.get(ws);
          if (!prev) return;
          const cleanList = Array.isArray(msg.watchlist)
            ? msg.watchlist
                .map((s) => String(s).toUpperCase().trim())
                .filter((s) => SYMBOL_RE.test(s))
                .slice(0, 12)
            : prev.watchlist;
          const cleanPosSymbols = Array.isArray(msg.positionSymbols)
            ? msg.positionSymbols
                .map((s) => String(s).toUpperCase().trim())
                .filter((s) => SYMBOL_RE.test(s))
                .slice(0, 10)
            : prev.positionSymbols;
          clientSessions.set(ws, {
            watchlist: cleanList.length > 0 ? cleanList : prev.watchlist,
            positionSymbols: cleanPosSymbols,
            marketMode: msg.marketMode === 'spot' ? 'spot' : 'futures',
            timeframe:
              msg.timeframe && VALID_TIMEFRAMES.has(msg.timeframe)
                ? msg.timeframe
                : prev.timeframe,
            minConfidence: Number(msg.minConfidence) || prev.minConfidence,
            cooldownMinutes: Number(msg.cooldownMinutes) || prev.cooldownMinutes,
            frvpPrecision: msg.frvpPrecision ? parseFrvpPrecision(msg.frvpPrecision) : prev.frvpPrecision,
            antiManipulationEnabled:
              typeof msg.antiManipulationEnabled === 'boolean'
                ? msg.antiManipulationEnabled
                : prev.antiManipulationEnabled,
            mtfStrictGate:
              typeof msg.mtfStrictGate === 'boolean' ? msg.mtfStrictGate : prev.mtfStrictGate,
            slAtrMult: Number.isFinite(Number(msg.slAtrMult)) ? Number(msg.slAtrMult) : prev.slAtrMult,
            tp1AtrMult: Number.isFinite(Number(msg.tp1AtrMult)) ? Number(msg.tp1AtrMult) : prev.tp1AtrMult,
            tp2AtrMult: Number.isFinite(Number(msg.tp2AtrMult)) ? Number(msg.tp2AtrMult) : prev.tp2AtrMult,
          });
          syncUpstreamStreams();
        }
      } catch {
        // ігноруємо пошкоджені фрейми
      }
    });

    ws.on('close', () => {
      clientSessions.delete(ws);
      syncUpstreamStreams();
    });
  });

  // Легка 1-секундна розсилка цінових тіків (тільки арифметика на клієнті без перерахунку індикаторів)
  const tickInterval = setInterval(() => {
    if (clientSessions.size === 0 || !liveTicksDirty || liveTicks.size === 0) return;
    liveTicksDirty = false;
    const ticks = Array.from(liveTicks.values()).filter(
      (v) => symbolDataSources.get(`${v.marketMode}:${v.symbol}`) !== 'offline_sim',
    );
    // Скидаємо накопичений high/low вікна на поточну ціну після відправлення батчу
    for (const [k, v] of liveTicks.entries()) {
      liveTicks.set(k, { ...v, high: v.price, low: v.price });
    }
    if (ticks.length === 0) return;
    broadcastWs({
      type: 'price:ticks',
      timestamp: Date.now(),
      ticks,
    });
  }, 1000);

  // Резервний REST-підхват ціни кожні 2 с для пар, по яких WS-тік не оновлювався > 2.5 с
  let restTickerBusy = false;
  const restTickerInterval = setInterval(async () => {
    if (clientSessions.size === 0 || restTickerBusy) return;
    restTickerBusy = true;
    try {
      const pairs = new Map<string, { symbol: string; marketMode: MarketMode }>();
      for (const s of clientSessions.values()) {
        for (const sym of [...s.watchlist.slice(0, 12), ...s.positionSymbols.slice(0, 10)]) {
          pairs.set(`${s.marketMode}:${sym}`, { symbol: sym, marketMode: s.marketMode });
        }
      }
      const now = Date.now();
      const stale = Array.from(pairs.entries())
        .filter(([k]) => {
          if (symbolDataSources.get(k) === 'offline_sim') return false;
          const cur = liveTicks.get(k);
          return !cur || now - cur.ts > 2500;
        })
        .slice(0, 12);

      if (stale.length > 0) {
        await Promise.all(
          stale.map(async ([k, item]) => {
            const p = await fetchRestLivePrice(item.symbol, item.marketMode);
            if (p !== null) {
              const prev = liveTicks.get(k);
              liveTicks.set(k, {
                symbol: item.symbol,
                marketMode: item.marketMode,
                price: p,
                high: prev ? Math.max(prev.high, p) : p,
                low: prev ? Math.min(prev.low, p) : p,
                ts: Date.now(),
                sourceKind: 'rest',
              });
              liveTicksDirty = true;
            }
          }),
        );
      }
    } finally {
      restTickerBusy = false;
    }
  }, 2000);

  // Активний фоновий сканер працює, лише коли підключений хоча б 1 WebSocket-клієнт
  let scannerBusy = false;
  const scannerInterval = setInterval(async () => {
    if (clientSessions.size === 0 || scannerBusy) return;
    scannerBusy = true;
    try {
      const uniqueTasks = new Map<
        string,
        {
          symbol: string;
          marketMode: MarketMode;
          timeframe: Timeframe;
          minConfidence: number;
          cooldownMinutes: number;
          frvpPrecision: FrvpPrecisionMode;
          antiManipulationEnabled: boolean;
          mtfStrictGate: boolean;
          slAtrMult?: number;
          tp1AtrMult?: number;
          tp2AtrMult?: number;
        }
      >();
      for (const session of clientSessions.values()) {
        for (const symbol of session.watchlist) {
          const taskKey = `${session.marketMode}:${symbol}:${session.timeframe}:${session.frvpPrecision}:${session.antiManipulationEnabled ? 1 : 0}:${session.mtfStrictGate ? 1 : 0}:${session.slAtrMult ?? ''}:${session.tp1AtrMult ?? ''}:${session.tp2AtrMult ?? ''}`;
          if (!uniqueTasks.has(taskKey)) {
            uniqueTasks.set(taskKey, {
              symbol,
              marketMode: session.marketMode,
              timeframe: session.timeframe,
              minConfidence: session.minConfidence,
              cooldownMinutes: session.cooldownMinutes,
              frvpPrecision: session.frvpPrecision,
              antiManipulationEnabled: session.antiManipulationEnabled,
              mtfStrictGate: session.mtfStrictGate,
              slAtrMult: session.slAtrMult,
              tp1AtrMult: session.tp1AtrMult,
              tp2AtrMult: session.tp2AtrMult,
            });
          }
        }
      }

      const tasks = Array.from(uniqueTasks.entries()).slice(0, 18);
      const resultsByKey = new Map<string, SignalAnalysis>();
      for (const [taskKey, t] of tasks) {
        const res = await analyzeSymbolFull(
          t.symbol,
          t.marketMode,
          t.timeframe,
          t.minConfidence,
          t.cooldownMinutes,
          t.frvpPrecision,
          t.antiManipulationEnabled,
          undefined,
          t.mtfStrictGate,
          t.slAtrMult,
          t.tp1AtrMult,
          t.tp2AtrMult,
        );
        resultsByKey.set(taskKey, compactAnalysis(res));
      }

      for (const [client, session] of clientSessions.entries()) {
        if (client.readyState !== WebSocket.OPEN) continue;
        const clientSignals: SignalAnalysis[] = [];
        for (const sym of session.watchlist) {
          const key = `${session.marketMode}:${sym}:${session.timeframe}:${session.frvpPrecision}:${session.antiManipulationEnabled ? 1 : 0}:${session.mtfStrictGate ? 1 : 0}:${session.slAtrMult ?? ''}:${session.tp1AtrMult ?? ''}:${session.tp2AtrMult ?? ''}`;
          const item = resultsByKey.get(key);
          if (item) clientSignals.push(item);
        }
        if (clientSignals.length > 0) {
          client.send(
            JSON.stringify({
              type: 'scanner:batch',
              timestamp: Date.now(),
              signals: clientSignals,
            }),
          );
        }
      }

      // Коли 24/7 сервер активний і відкрита вкладка — не чекаємо затримок зовнішнього cron,
      // а виконуємо серверний авто-вхід і супровід позицій напряму
      const hasConfirmedSignal = Array.from(resultsByKey.values()).some(
        (s) => s.lifecycle === 'CONFIRMED_LONG' || s.lifecycle === 'CONFIRMED_SHORT',
      );
      const checkNow = Date.now();
      if (
        shouldRunAwakeAutonomousCheck({
          hasConnectedClients: clientSessions.size > 0,
          enabledHint: cachedAutonomousEnabledHint,
          hasConfirmedSignal,
          lastCheckAt: lastAwakeAutoCheckAt,
          now: checkNow,
        })
      ) {
        lastAwakeAutoCheckAt = checkNow;
        await executeServerAutonomousCycle({ source: 'ws_awake', useStoredConfig: true });
      }
    } catch {
      // тихо пропускаємо цикл при тимчасовій мережевій помилці
    } finally {
      scannerBusy = false;
    }
  }, 15_000);

  // 1. Healthcheck для Cloud Run та політики доступу
  app.get('/api/health', (req: Request, res: Response) => {
    const devAutoUnlock = isDevAutoUnlockEligible({
      nodeEnv: NODE_ENV,
      hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      xForwardedHostHeader:
        typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host']
          : undefined,
    });
    res.json({
      status: 'ok',
      guestStrictMode: GUEST_STRICT_MODE,
      devAutoUnlock,
    });
  });

  // 2. Публічний перелік доступних пар і аналітика вкладок
  app.get('/api/market/symbols', (_req: Request, res: Response) => {
    res.json({ symbols: POPULAR_PAIRS });
  });

  app.post('/api/analytics/tab', (req: Request, res: Response) => {
    const tab = typeof req.body?.tab === 'string' ? req.body.tab.trim().slice(0, 32) : '';
    const valid = VALID_SPA_TABS.has(tab);
    if (valid) {
      pendingTabDeltas.set(tab, (pendingTabDeltas.get(tab) ?? 0) + 1);
      scheduleTabAnalyticsFlush();
    }
    res.json({ ok: true, tracked: valid });
  });

  app.get('/api/analytics/summary', async (_req: Request, res: Response) => {
    if (!cachedAnalyticsBase) {
      try {
        const state = await readAutonomousState(storageBackend);
        cachedAnalyticsBase = state.analytics ?? { tabViews: {}, updatedAt: state.updatedAt };
      } catch {
        cachedAnalyticsBase = null;
      }
    }
    const combined = peekCombinedAnalytics(cachedAnalyticsBase);
    res.json({
      tabs: combined.tabViews,
      persistent: true,
      storageDriver: storageBackend.driver,
      updatedAt: combined.updatedAt,
    });
  });

  // 3. Отримання аналізу по одній або кількох парах
  app.get('/api/market/analysis', async (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase().trim();
    const marketMode: MarketMode = req.query.marketMode === 'spot' ? 'spot' : 'futures';
    const timeframe = (String(req.query.timeframe || '15m') as Timeframe);
    const minConfidence = Math.min(95, Math.max(40, Number(req.query.minConfidence || 68)));
    const cooldownMinutes = Math.min(240, Math.max(1, Number(req.query.cooldownMinutes || 30)));
    const frvpPrecision = parseFrvpPrecision(req.query.frvpPrecision);
    const antiManipulationEnabled = req.query.antiManipulation !== 'false';
    const mtfStrictGate = req.query.mtfStrictGate === 'true';
    const slAtrMult = Number.isFinite(Number(req.query.slAtrMult))
      ? Number(req.query.slAtrMult)
      : undefined;
    const tp1AtrMult = Number.isFinite(Number(req.query.tp1AtrMult))
      ? Number(req.query.tp1AtrMult)
      : undefined;
    const tp2AtrMult = Number.isFinite(Number(req.query.tp2AtrMult))
      ? Number(req.query.tp2AtrMult)
      : undefined;

    if (!SYMBOL_RE.test(symbol)) {
      res.status(400).json({ error: 'Некоректний тікер торгової пари (приклад: BTCUSDT).' });
      return;
    }
    if (!VALID_TIMEFRAMES.has(timeframe)) {
      res.status(400).json({ error: 'Непідтримуваний таймфрейм.' });
      return;
    }

    const analysis = await analyzeSymbolFull(
      symbol,
      marketMode,
      timeframe,
      minConfidence,
      cooldownMinutes,
      frvpPrecision,
      antiManipulationEnabled,
      undefined,
      mtfStrictGate,
      slAtrMult,
      tp1AtrMult,
      tp2AtrMult,
    );
    res.json(analysis);
  });

  // 3b. Глибока історія для Walk-Forward бектестера (1500–3000 свічок + реальний старший ТФ)
  app.get('/api/market/backtest-history', async (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase().trim();
    const marketMode: MarketMode = req.query.marketMode === 'spot' ? 'spot' : 'futures';
    const timeframe = String(req.query.timeframe || '15m') as Timeframe;
    const limit = Math.min(3000, Math.max(300, Number(req.query.limit || 1500)));

    if (!SYMBOL_RE.test(symbol)) {
      res.status(400).json({ error: 'Некоректний тікер торгової пари.' });
      return;
    }
    if (!VALID_TIMEFRAMES.has(timeframe)) {
      res.status(400).json({ error: 'Непідтримуваний таймфрейм.' });
      return;
    }

    const htf = higherTimeframeFor(timeframe);
    const ratio = Math.max(1, Math.round(timeframeMs(htf) / timeframeMs(timeframe)));
    const htfNeeded = Math.min(1800, Math.ceil(limit / ratio) + 150);

    const [primaryRes, htfRes] = await Promise.all([
      getPaginatedMarketCandles(symbol, timeframe, marketMode, limit),
      htf === timeframe
        ? Promise.resolve(null)
        : getPaginatedMarketCandles(symbol, htf, marketMode, htfNeeded),
    ]);

    res.json({
      symbol,
      marketMode,
      timeframe,
      higherTimeframe: htf,
      dataSource: primaryRes.source,
      candles: primaryRes.candles,
      higherCandles: htfRes?.candles ?? [],
    });
  });

  // 3c. Свічки для наздоганяючої перевірки активних угод за пропущений час
  app.get('/api/market/catchup-bars', async (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase().trim();
    const marketMode: MarketMode = req.query.marketMode === 'spot' ? 'spot' : 'futures';
    const timeframe = String(req.query.timeframe || '15m') as Timeframe;
    const limit = Math.min(1000, Math.max(60, Number(req.query.limit || 500)));

    if (!SYMBOL_RE.test(symbol) || !VALID_TIMEFRAMES.has(timeframe)) {
      res.status(400).json({ error: 'Некоректні параметри запиту свічок.' });
      return;
    }

    const { candles, source } = await getMarketCandles(symbol, timeframe, marketMode, limit);
    const atrSeries = calcATR(candles, 14);
    const latestAtr = atrSeries[candles.length - 1] ?? 0;

    res.json({
      symbol,
      marketMode,
      timeframe,
      source,
      atr: Number.isFinite(latestAtr) ? latestAtr : 0,
      bars: candles.map((c) => ({
        openTime: c.openTime,
        closeTime: c.closeTime,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    });
  });

  app.post('/api/market/scan', async (req: Request, res: Response) => {
    const rawSymbols = Array.isArray(req.body?.symbols) ? req.body.symbols : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
    const symbols = rawSymbols
      .map((s: unknown) => String(s).toUpperCase().trim())
      .filter((s: string) => SYMBOL_RE.test(s))
      .slice(0, 12);
    const marketMode: MarketMode = req.body?.marketMode === 'spot' ? 'spot' : 'futures';
    const timeframe: Timeframe = VALID_TIMEFRAMES.has(req.body?.timeframe)
      ? req.body.timeframe
      : '15m';
    const minConfidence = Math.min(95, Math.max(40, Number(req.body?.minConfidence || 68)));
    const cooldownMinutes = Math.min(240, Math.max(1, Number(req.body?.cooldownMinutes || 30)));
    const frvpPrecision = parseFrvpPrecision(req.body?.frvpPrecision);
    const antiManipulationEnabled = req.body?.antiManipulationEnabled !== false;
    const mtfStrictGate = req.body?.mtfStrictGate === true;
    const slAtrMult = Number.isFinite(Number(req.body?.slAtrMult))
      ? Number(req.body.slAtrMult)
      : undefined;
    const tp1AtrMult = Number.isFinite(Number(req.body?.tp1AtrMult))
      ? Number(req.body.tp1AtrMult)
      : undefined;
    const tp2AtrMult = Number.isFinite(Number(req.body?.tp2AtrMult))
      ? Number(req.body.tp2AtrMult)
      : undefined;

    const results = await Promise.all(
      symbols.map(async (sym: string) => {
        const full = await analyzeSymbolFull(
          sym,
          marketMode,
          timeframe,
          minConfidence,
          cooldownMinutes,
          frvpPrecision,
          antiManipulationEnabled,
          undefined,
          mtfStrictGate,
          slAtrMult,
          tp1AtrMult,
          tp2AtrMult,
        );
        return compactAnalysis(full);
      }),
    );

    res.json({ signals: results, scannedAt: Date.now() });
  });

  // Періодичне очищення застарілих кешів і rate-limit вікон
  const cacheCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of klineCache.entries()) {
      const ttl = k.startsWith('deep:') ? 45_000 : 20_000;
      if (now - v.fetchedAt > ttl) klineCache.delete(k);
    }
    for (const [ip, tsList] of aiRateLimitMap.entries()) {
      const fresh = tsList.filter((t) => now - t < 60_000);
      if (fresh.length === 0) aiRateLimitMap.delete(ip);
      else aiRateLimitMap.set(ip, fresh);
    }
    for (const [ip, tsList] of telegramRateLimitMap.entries()) {
      const fresh = tsList.filter((t) => now - t < 60_000);
      if (fresh.length === 0) telegramRateLimitMap.delete(ip);
      else telegramRateLimitMap.set(ip, fresh);
    }
  }, 60_000);
  cacheCleanupInterval.unref();

  const checkControlAccess = (req: Request, allowDevAutoUnlock: boolean) =>
    resolveBotControlAccess({
      nodeEnv: NODE_ENV,
      cronSecretEnv: process.env.CRON_SECRET,
      providedSecretHeader:
        typeof req.headers['x-cron-secret'] === 'string'
          ? req.headers['x-cron-secret']
          : typeof req.body?.cronSecret === 'string'
            ? req.body.cronSecret
            : undefined,
      providedBearerHeader:
        typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      xForwardedHostHeader:
        typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host']
          : undefined,
      allowDevAutoUnlock,
    });

  // 4. Автономний 24/7 стан (Cloud Storage / Upstash Redis / локальний JSON) + планувальник
  app.get('/api/bot/autonomous/status', async (req: Request, res: Response) => {
    const access = checkControlAccess(req, true);
    try {
      const state = await readAutonomousState(storageBackend);
      cachedAutonomousEnabledHint = state.enabled;
      res.json(
        maskAutonomousStateForClient({
          state,
          storageDriver: storageBackend.driver,
          bucketName: storageBackend.bucketName,
          objectName: storageBackend.objectName,
          requiresSecret: access.requiresSecret && !access.allowed,
          authorized: access.allowed,
        }),
      );
    } catch {
      res.status(503).json({
        ok: false,
        error:
          storageBackend.driver === 'upstash_redis'
            ? 'Не вдалося прочитати стан з Upstash Redis. Перевірте UPSTASH_REDIS_REST_URL та UPSTASH_REDIS_REST_TOKEN.'
            : 'Не вдалося прочитати стан із Google Cloud Storage. Перевірте GCS_STATE_BUCKET та права сервісного акаунту.',
      });
    }
  });

  app.post('/api/bot/autonomous/sync', async (req: Request, res: Response) => {
    if (!checkTelegramRateLimit(getClientIp(req))) {
      res.status(429).json({ ok: false, error: 'Забагато запитів синхронізації. Зачекайте хвилину.' });
      return;
    }
    const access = checkControlAccess(req, true);
    if (!access.allowed) {
      res.status(access.mode === 'blocked_invalid_secret' ? 401 : 403).json({
        ok: false,
        error: access.errorUk ?? 'Доступ заборонено.',
      });
      return;
    }

    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.clearTelegram !== true) {
        if (typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim()) {
          if (!TELEGRAM_TOKEN_RE.test(body.telegramBotToken.trim())) {
            res.status(400).json({ ok: false, error: 'Некоректний формат токена Telegram-бота.' });
            return;
          }
        }
        if (typeof body.telegramChatId === 'string' && body.telegramChatId.trim()) {
          if (!CHAT_ID_RE.test(body.telegramChatId.trim())) {
            res.status(400).json({ ok: false, error: 'Некоректний формат Telegram Chat ID.' });
            return;
          }
        }
      }

      const nextState = await withAutonomousLock(async () => {
        const current = await readAutonomousState(storageBackend);

        let nextToken = current.telegramBotToken;
        let nextChatId = current.telegramChatId;
        if (body.clearTelegram === true) {
          nextToken = '';
          nextChatId = '';
        } else {
          if (typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim()) {
            nextToken = body.telegramBotToken.trim();
          }
          if (typeof body.telegramChatId === 'string' && body.telegramChatId.trim()) {
            nextChatId = body.telegramChatId.trim();
          }
        }

        let nextPortfolio = current.portfolio;
        if (body.resetPortfolio === true) {
          nextPortfolio = sanitizePortfolioState(null);
        } else if (body.syncPortfolioFromClient === true && body.portfolio) {
          nextPortfolio = sanitizePortfolioState(body.portfolio);
        }

        let nextAlertEvents =
          body.clearAlertEvents === true ? [] : (current.recentAlertEvents ?? []);
        if (
          body.clearAlertEvents !== true &&
          Array.isArray(body.appendAlertEvents) &&
          body.appendAlertEvents.length > 0
        ) {
          const incomingAlerts = sanitizeAlertEvents(body.appendAlertEvents);
          if (incomingAlerts.length > 0) {
            nextAlertEvents = mergeAlertLogs(nextAlertEvents, incomingAlerts, 100);
          }
        }

        const tabDeltas = snapshotPendingDeltas();
        const nextAnalytics = mergeTabAnalytics(current.analytics, tabDeltas, Date.now());
        const updated = {
          ...current,
          version: current.version + 1,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
          botConfig: body.botConfig ? sanitizeBotConfig(body.botConfig) : current.botConfig,
          minAlertConfidence:
            Number.isFinite(Number(body.minAlertConfidence))
              ? Math.max(50, Math.min(95, Number(body.minAlertConfidence)))
              : current.minAlertConfidence,
          telegramEnabled:
            typeof body.telegramEnabled === 'boolean' ? body.telegramEnabled : current.telegramEnabled,
          telegramBotToken: nextToken,
          telegramChatId: nextChatId,
          portfolio: nextPortfolio,
          recentAlertEvents: nextAlertEvents,
          analytics: nextAnalytics,
          updatedAt: Date.now(),
        };

        await writeAutonomousState(storageBackend, updated);
        cachedAnalyticsBase = nextAnalytics;
        cachedAutonomousEnabledHint = updated.enabled;
        lastAwakeAutoCheckAt = Date.now();
        acknowledgePendingDeltas(tabDeltas);
        return updated;
      });

      res.json(
        maskAutonomousStateForClient({
          state: nextState,
          storageDriver: storageBackend.driver,
          bucketName: storageBackend.bucketName,
          objectName: storageBackend.objectName,
          requiresSecret: access.requiresSecret && !access.allowed,
          authorized: true,
        }),
      );
    } catch {
      res.status(503).json({
        ok: false,
        error: 'Не вдалося зберегти конфігурацію 24/7 бота у сховище стану.',
      });
    }
  });

  app.post('/api/bot/autonomous/resume-killswitch', async (req: Request, res: Response) => {
    const access = checkControlAccess(req, true);
    if (!access.allowed) {
      res.status(access.mode === 'blocked_invalid_secret' ? 401 : 403).json({
        ok: false,
        error: access.errorUk ?? 'Доступ заборонено.',
      });
      return;
    }

    try {
      const nextState = await withAutonomousLock(async () => {
        const current = await readAutonomousState(storageBackend);
        const tabDeltas = snapshotPendingDeltas();
        const nextAnalytics = mergeTabAnalytics(current.analytics, tabDeltas, Date.now());
        const updated = {
          ...current,
          version: current.version + 1,
          portfolio: {
            ...current.portfolio,
            autoTradePausedUntil: null,
            autoTradePauseReason: null,
            killSwitchResetAt: Date.now(),
          },
          analytics: nextAnalytics,
          updatedAt: Date.now(),
        };
        await writeAutonomousState(storageBackend, updated);
        cachedAnalyticsBase = nextAnalytics;
        cachedAutonomousEnabledHint = updated.enabled;
        acknowledgePendingDeltas(tabDeltas);
        return updated;
      });

      res.json(
        maskAutonomousStateForClient({
          state: nextState,
          storageDriver: storageBackend.driver,
          bucketName: storageBackend.bucketName,
          objectName: storageBackend.objectName,
          requiresSecret: access.requiresSecret && !access.allowed,
          authorized: true,
        }),
      );
    } catch {
      res.status(503).json({ ok: false, error: 'Не вдалося скинути Kill-Switch у сховищі.' });
    }
  });

  const executeAutonomousTickHandler = async (
    req: Request,
    res: Response,
    allowDevAutoUnlock: boolean,
  ) => {
    const ip = getClientIp(req);
    if (!checkTelegramRateLimit(ip)) {
      res.status(429).json({ ok: false, error: 'Забагато запитів cron-сканування. Зачекайте хвилину.' });
      return;
    }

    const access = checkControlAccess(req, allowDevAutoUnlock);
    if (!access.allowed) {
      res.status(access.mode === 'blocked_invalid_secret' ? 401 : 403).json({
        ok: false,
        error: access.errorUk ?? 'Недійсний токен доступу для cron-сканування.',
      });
      return;
    }

    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const cycleRes = await executeServerAutonomousCycle({
        source: allowDevAutoUnlock ? 'http_manual' : 'http_cron',
        useStoredConfig: body.useStoredConfig !== false,
        body,
      });

      res.json({
        ok: true,
        scanned: cycleRes.scanned,
        triggeredCount: cycleRes.triggeredSignals.length,
        openedCount: cycleRes.openedPositions.length,
        closedCount: cycleRes.closedTrades.length,
        telegramSent: cycleRes.telegramSent,
        summaryUk: cycleRes.summaryUk,
        triggered: cycleRes.triggeredSignals.map(compactAnalysis),
        status: maskAutonomousStateForClient({
          state: cycleRes.nextState,
          storageDriver: storageBackend.driver,
          bucketName: storageBackend.bucketName,
          objectName: storageBackend.objectName,
          requiresSecret: access.requiresSecret && !access.allowed,
          authorized: true,
        }),
      });
    } catch {
      res.status(500).json({
        ok: false,
        error: 'Помилка виконання тику автономного бота. Перевірте сховище стану.',
      });
    }
  };

  app.post('/api/bot/autonomous/run-now', (req: Request, res: Response) =>
    executeAutonomousTickHandler(req, res, true),
  );

  app.post('/api/bot/cron-scan', (req: Request, res: Response) =>
    executeAutonomousTickHandler(req, res, false),
  );

  // 5. Безпечний Telegram-проксі (без CORS і витоку токена)
  app.post('/api/telegram/discover-chat', async (req: Request, res: Response) => {
    if (!checkTelegramRateLimit(getClientIp(req))) {
      res.status(429).json({ ok: false, error: 'Забагато запитів до Telegram. Зачекайте хвилину.' });
      return;
    }
    const botToken = String(req.body?.botToken || '').trim();
    if (!TELEGRAM_TOKEN_RE.test(botToken)) {
      res.status(400).json({
        ok: false,
        error: 'Некоректний формат токена бота. Перевірте токен, отриманий у @BotFather.',
      });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/getUpdates?limit=15`, {
        signal: controller.signal,
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        description?: string;
        result?: Array<{
          message?: { chat?: { id?: number; username?: string; first_name?: string; title?: string } };
          channel_post?: { chat?: { id?: number; username?: string; first_name?: string; title?: string } };
        }>;
      };

      if (!resp.ok || !data.ok) {
        res.status(400).json({
          ok: false,
          error: data.description
            ? `Telegram повернув помилку: ${data.description}`
            : 'Не вдалося звернутися до бота. Перевірте правильність токена.',
        });
        return;
      }

      const chats = new Map<string, { chatId: string; label: string }>();
      for (const item of data.result ?? []) {
        const chat = item.message?.chat || item.channel_post?.chat;
        if (chat?.id !== undefined) {
          const idStr = String(chat.id);
          const label =
            chat.username
              ? `@${chat.username}`
              : chat.title || chat.first_name || `Чат ${idStr}`;
          chats.set(idStr, { chatId: idStr, label });
        }
      }

      if (chats.size === 0) {
        res.status(404).json({
          ok: false,
          error:
            'Діалог не знайдено. Відкрийте свого бота в Telegram, натисніть /start або надішліть будь-яке повідомлення й повторіть пошук.',
        });
        return;
      }

      const list = Array.from(chats.values());
      res.json({ ok: true, chatId: list[list.length - 1].chatId, chats: list });
    } catch {
      res.status(502).json({
        ok: false,
        error: 'Не вдалося зʼєднатися із сервером Telegram. Спробуйте за хвилину.',
      });
    } finally {
      clearTimeout(timer);
    }
  });

  app.post('/api/telegram/test', async (req: Request, res: Response) => {
    if (!checkTelegramRateLimit(getClientIp(req))) {
      res.status(429).json({ ok: false, error: 'Забагато запитів до Telegram. Зачекайте хвилину.' });
      return;
    }
    const botToken = String(req.body?.botToken || '').trim();
    const chatId = String(req.body?.chatId || '').trim();
    const result = await sendTelegramMessage(
      botToken,
      chatId,
      '<b>QuantPulse Binance</b>\n✅ Тестове зʼєднання успішне! Бот готовий надсилати торгові сигнали.',
    );
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/telegram/notify', async (req: Request, res: Response) => {
    if (!checkTelegramRateLimit(getClientIp(req))) {
      res.status(429).json({ ok: false, error: 'Забагато запитів до Telegram. Зачекайте хвилину.' });
      return;
    }
    const botToken = String(req.body?.botToken || '').trim();
    const chatId = String(req.body?.chatId || '').trim();
    const analysis = req.body?.analysis as SignalAnalysis | undefined;

    if (!analysis || !SYMBOL_RE.test(String(analysis.symbol || ''))) {
      res.status(400).json({ ok: false, error: 'Некоректні дані торгового сигналу.' });
      return;
    }

    const result = await sendTelegramMessage(
      botToken,
      chatId,
      formatTelegramSignalHtml(analysis),
    );
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }

    res.json({ ok: true });
  });

  // 6. ШІ-маршрути: Ping ключа (BYOK) та пояснення сетапу з Auto-Cascade Quota Guard
  app.post('/api/ai/ping-key', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!checkAiRateLimit(ip)) {
      res.status(429).json({
        ok: false,
        error: 'Забагато запитів перевірки ключа. Зачекайте хвилину.',
      });
      return;
    }

    const headerKey =
      typeof req.headers['x-gemini-api-key'] === 'string'
        ? req.headers['x-gemini-api-key']
        : '';
    const bodyKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : '';
    const keyToTest = (bodyKey || headerKey).trim();

    if (!keyToTest) {
      res.status(400).json({
        ok: false,
        error: 'API-ключ порожній. Вставте свій Gemini API-ключ перед перевіркою.',
      });
      return;
    }

    if (!isValidAsciiApiKey(keyToTest)) {
      res.status(400).json({
        ok: false,
        error:
          'Недійсний формат API-ключа: дозволені лише латинські символи та знаки без пробілів або кирилиці.',
      });
      return;
    }

    try {
      await runGeminiWithTimeout(
        keyToTest,
        FALLBACK_MODEL,
        'Відповідай лише словом: ПРАЦЮЄ',
      );
      res.json({ ok: true, message: 'Зʼєднання з Gemini API підтверджено.' });
    } catch (err) {
      res.status(400).json({ ok: false, error: normalizeGeminiErrorUk(err) });
    }
  });

  app.post('/api/ai/explain-setup', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!checkAiRateLimit(ip)) {
      res.status(429).json({
        error: 'Перевищено ліміт запитів до ШІ (30/хв). Зачекайте кілька секунд.',
      });
      return;
    }

    const analysis = req.body?.analysis as SignalAnalysis | undefined;
    if (!analysis || !SYMBOL_RE.test(String(analysis.symbol || ''))) {
      res.status(400).json({ error: 'Передайте коректний обʼєкт аналізу торгової пари.' });
      return;
    }

    const policy = resolveAiAccessPolicy({
      nodeEnv: NODE_ENV,
      guestStrictModeEnv: process.env.GUEST_STRICT_MODE,
      serverGeminiApiKey: process.env.GEMINI_API_KEY,
      developerAccessTokenEnv: process.env.DEVELOPER_ACCESS_TOKEN,
      clientApiKeyHeader:
        typeof req.headers['x-gemini-api-key'] === 'string'
          ? req.headers['x-gemini-api-key']
          : undefined,
      developerAccessTokenHeader:
        typeof req.headers['x-developer-access-token'] === 'string'
          ? req.headers['x-developer-access-token']
          : undefined,
      hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      xForwardedHostHeader:
        typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host']
          : undefined,
    });

    if (!policy.allowed || !policy.apiKey) {
      res.json({
        explanation: buildLocalSetupExplanation(analysis),
        engine: 'guest_strict_offline',
        modelUsed: 'local-heuristic',
        requiresByok: true,
      });
      return;
    }

    const channelLine = analysis.priceChannel
      ? `Канал ціни: ${analysis.priceChannel.summaryUk} (Нижня ${analysis.priceChannel.lower.toFixed(4)}, Медіана ${analysis.priceChannel.midline.toFixed(4)}, Верхня ${analysis.priceChannel.upper.toFixed(4)}).`
      : '';
    const liqLine = analysis.liquidityLevels
      ? `Рівні ліквідності: ${analysis.liquidityLevels.summaryUk}.`
      : '';
    const trapLine = analysis.manipulationTrap?.active
      ? `Фільтр маніпуляцій: ${analysis.manipulationTrap.labelUk} — ${analysis.manipulationTrap.detailUk}`
      : '';
    const amdLine = analysis.postSweepSetup?.active
      ? `Фаза AMD / Post-Sweep: ${analysis.postSweepSetup.phaseUk} — ${analysis.postSweepSetup.detailUk}`
      : '';

    const prompt = [
      `Проаналізуй торговий сетап для ${analysis.symbol} (${analysis.marketMode}, ТФ ${analysis.timeframe}, старший ТФ ${analysis.higherTimeframe}).`,
      `Ціна: ${analysis.price}, Режим: ${analysis.regimeLabel}, ADX: ${analysis.adx}, RSI: ${analysis.rsi}, ATR%: ${analysis.atrPct}%.`,
      `Скор конфлюенсу: ${analysis.confidenceScore}/100, Напрямок: ${analysis.direction}, Статус: ${analysis.lifecycle}.`,
      `Рівні: Вхід ${analysis.entryPrice.toFixed(4)}, SL ${analysis.stopLoss.toFixed(
        4,
      )}, TP1 ${analysis.takeProfit1.toFixed(4)}, TP2 ${analysis.takeProfit2.toFixed(
        4,
      )}, R:R 1:${analysis.riskRewardRatio}.`,
      ...(channelLine ? [channelLine] : []),
      ...(liqLine ? [liqLine] : []),
      ...(trapLine ? [trapLine] : []),
      ...(amdLine ? [amdLine] : []),
      `Фактори: ${analysis.factors
        .map((f) => `${f.label}=${f.score}/100 (${f.metricText})`)
        .join('; ')}.`,
      `Дай короткий експертний розбір українською: сильні сторони, головний ризик скасування ідеї та на що звернути увагу перед входом.`,
    ].join('\n');

    try {
      const explanation = await runGeminiWithTimeout(policy.apiKey, PRIMARY_MODEL, prompt);
      res.json({
        explanation,
        engine: policy.mode,
        modelUsed: PRIMARY_MODEL,
        requiresByok: false,
      });
    } catch {
      try {
        const explanation = await runGeminiWithTimeout(policy.apiKey, FALLBACK_MODEL, prompt);
        res.json({
          explanation,
          engine: `${policy.mode}_fallback`,
          modelUsed: FALLBACK_MODEL,
          requiresByok: false,
        });
      } catch {
        // Фінальний фолбек на локальний рушій: завжди 200 OK без зависань
        res.json({
          explanation: buildLocalSetupExplanation(analysis),
          engine: 'local_quota_fallback',
          modelUsed: 'local-heuristic',
          requiresByok: false,
        });
      }
    }
  });

  // 7. Vite middleware у dev або статичні файли у prod
  if (NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server, path: '/vite-hmr' },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const candidateSameDir = path.resolve(import.meta.dirname, 'dist');
    const candidateParentDir = path.resolve(import.meta.dirname, '..', 'dist');
    const distDir = fs.existsSync(path.join(candidateSameDir, 'index.html'))
      ? candidateSameDir
      : candidateParentDir;
    app.use(express.static(distDir, { index: false }));
    app.get('*', (_req: Request, res: Response) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Збірку фронтенду не знайдено.');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`QuantPulse сервер запущено на http://0.0.0.0:${PORT} (${NODE_ENV})`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(tickInterval);
    clearInterval(restTickerInterval);
    clearInterval(scannerInterval);
    clearInterval(cacheCleanupInterval);
    if (tabFlushTimer) {
      clearTimeout(tabFlushTimer);
      tabFlushTimer = null;
    }
    closeUpstreamWs();
    wss.close();
    Promise.race([
      flushTabAnalytics(),
      new Promise<void>((resolve) => setTimeout(resolve, 1500).unref()),
    ]).finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

createServer().catch((err) => {
  console.error('Критична помилка запуску сервера:', err);
  process.exit(1);
});
