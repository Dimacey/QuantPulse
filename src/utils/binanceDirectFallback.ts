import { analyzeConfluence, higherTimeframeFor } from './confluenceEngine';
import { calcOrderBookImbalance } from './indicators';
import type {
  BotConfig,
  Candle,
  DataSourceType,
  MarketMode,
  OrderBookSnapshot,
  SignalAnalysis,
  Timeframe,
} from './types';

export function parseDirectBinanceKlines(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) return [];
  const candles: Candle[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const openTime = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5]);
    const closeTime = Number(row[6]);
    if (
      !Number.isFinite(openTime) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      close <= 0
    ) {
      continue;
    }
    candles.push({
      openTime,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      closeTime: Number.isFinite(closeTime) ? closeTime : openTime,
      quoteVolume: Number.isFinite(Number(row[7])) ? Number(row[7]) : 0,
      trades: Number.isFinite(Number(row[8])) ? Number(row[8]) : 0,
      takerBuyBaseVolume: Number.isFinite(Number(row[9])) ? Number(row[9]) : 0,
      takerBuyQuoteVolume: Number.isFinite(Number(row[10])) ? Number(row[10]) : 0,
    });
  }
  return candles;
}

interface DirectCacheEntry {
  analysis: SignalAnalysis;
  fetchedAt: number;
}

const directAnalysisCache = new Map<string, DirectCacheEntry>();

async function fetchJsonDirect<T>(url: string, timeoutMs = 3800): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDirectKlines(
  symbol: string,
  timeframe: Timeframe,
  marketMode: MarketMode,
  limit: number,
): Promise<{ candles: Candle[]; source: DataSourceType } | null> {
  if (marketMode === 'futures') {
    try {
      const raw = await fetchJsonDirect<unknown[][]>(
        `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(
          symbol,
        )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}`,
      );
      const candles = parseDirectBinanceKlines(raw);
      if (candles.length >= 60) {
        return { candles, source: 'binance_fapi' };
      }
    } catch {
      // Переходимо до spot-дзеркала, якщо доступне
    }
  }

  try {
    const raw = await fetchJsonDirect<unknown[][]>(
      `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(
        symbol,
      )}&interval=${encodeURIComponent(timeframe)}&limit=${limit}`,
    );
    const candles = parseDirectBinanceKlines(raw);
    if (candles.length >= 60) {
      return { candles, source: 'binance_vision' };
    }
  } catch {
    // Ігноруємо, якщо браузер також офлайн або заблокований
  }

  return null;
}

async function fetchDirectOrderBookAndFunding(
  symbol: string,
  marketMode: MarketMode,
  refPrice: number,
): Promise<{ orderBook?: OrderBookSnapshot; fundingRatePct: number }> {
  let fundingRatePct = marketMode === 'futures' ? 0.01 : 0;
  try {
    if (marketMode === 'futures') {
      const [premRes, depthRes] = await Promise.allSettled([
        fetchJsonDirect<{ lastFundingRate?: string }>(
          `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
          2800,
        ),
        fetchJsonDirect<{ bids?: [string, string][]; asks?: [string, string][] }>(
          `https://fapi.binance.com/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=20`,
          2800,
        ),
      ]);
      if (premRes.status === 'fulfilled' && premRes.value?.lastFundingRate) {
        fundingRatePct = Number((Number(premRes.value.lastFundingRate) * 100).toFixed(4));
      }
      if (
        depthRes.status === 'fulfilled' &&
        depthRes.value?.bids?.length &&
        depthRes.value?.asks?.length
      ) {
        const bids: [number, number][] = depthRes.value.bids.map(([p, q]) => [Number(p), Number(q)]);
        const asks: [number, number][] = depthRes.value.asks.map(([p, q]) => [Number(p), Number(q)]);
        return { orderBook: calcOrderBookImbalance(bids, asks), fundingRatePct };
      }
    } else {
      const depth = await fetchJsonDirect<{ bids?: [string, string][]; asks?: [string, string][] }>(
        `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=20`,
        2800,
      );
      if (depth?.bids?.length && depth?.asks?.length) {
        const bids: [number, number][] = depth.bids.map(([p, q]) => [Number(p), Number(q)]);
        const asks: [number, number][] = depth.asks.map(([p, q]) => [Number(p), Number(q)]);
        return { orderBook: calcOrderBookImbalance(bids, asks), fundingRatePct };
      }
    }
  } catch {
    // Без склянки використовується синтетична оцінка всередині analyzeConfluence
  }
  if (refPrice > 0) {
    return { fundingRatePct };
  }
  return { fundingRatePct };
}

/**
 * Прямий клієнтський резерв для пар (наприклад, ф’ючерсних токенів на кшталт SPCXUSDT),
 * коли серверний хостинг (US IP Render) отримує 451 від Binance Futures,
 * а браузер користувача має прямий CORS-доступ до fapi.binance.com.
 */
export async function fetchDirectBinanceAnalysis(params: {
  symbol: string;
  config: BotConfig;
  includeCandles: boolean;
}): Promise<SignalAnalysis | null> {
  const { symbol, config, includeCandles } = params;
  const cacheKey = [
    config.marketMode,
    symbol,
    config.timeframe,
    includeCandles ? 1 : 0,
    config.minConfidence,
    config.frvpPrecision ?? 'standard',
    config.mtfStrictGate ? 1 : 0,
    config.slAtrMult ?? '',
    config.tp1AtrMult ?? '',
    config.tp2AtrMult ?? '',
  ].join(':');

  const cached = directAnalysisCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 12_000) {
    return cached.analysis;
  }

  const htf = higherTimeframeFor(config.timeframe);
  const primaryLimit = config.timeframe === '5m' ? 320 : 240;
  const [primary, higher] = await Promise.all([
    fetchDirectKlines(symbol, config.timeframe, config.marketMode, primaryLimit),
    htf === config.timeframe
      ? Promise.resolve(null)
      : fetchDirectKlines(symbol, htf, config.marketMode, 140),
  ]);

  if (!primary) return null;

  const lastPrice = primary.candles[primary.candles.length - 1]?.close ?? 0;
  const ob = includeCandles
    ? await fetchDirectOrderBookAndFunding(symbol, config.marketMode, lastPrice)
    : { fundingRatePct: config.marketMode === 'futures' ? 0.01 : 0 };

  const full = analyzeConfluence({
    symbol,
    marketMode: config.marketMode,
    timeframe: config.timeframe,
    candles: primary.candles,
    higherCandles: higher?.candles,
    orderBook: ob.orderBook,
    fundingRatePct: ob.fundingRatePct,
    dataSource: primary.source,
    minConfidence: config.minConfidence,
    cooldownMinutes: config.cooldownMinutes,
    useClosedCandle: true,
    frvpPrecision: config.frvpPrecision ?? 'standard',
    antiManipulationEnabled: config.antiManipulationEnabled !== false,
    mtfStrictGate: config.mtfStrictGate === true,
    slAtrMult: config.slAtrMult,
    tp1AtrMult: config.tp1AtrMult,
    tp2AtrMult: config.tp2AtrMult,
  });

  const result: SignalAnalysis = includeCandles
    ? full
    : {
        ...full,
        candles: undefined,
        volumeProfile: full.volumeProfile ? { ...full.volumeProfile, buckets: [] } : undefined,
      };

  directAnalysisCache.set(cacheKey, { analysis: result, fetchedAt: Date.now() });
  return result;
}
