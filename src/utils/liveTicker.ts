import type { Candle, DataSourceType, MarketMode } from './types';

export interface ParsedLiveTick {
  symbol: string;
  marketMode: MarketMode;
  price: number;
  high: number;
  low: number;
  sourceKind: 'bookTicker' | 'aggTrade' | 'kline';
}

/**
 * Розбирає вхідний WebSocket-фрейм Binance (Combined Stream: @bookTicker, @aggTrade або @kline_1m)
 * у нормалізований ціновий тік.
 */
export function parseBinanceStreamTick(
  rawPayload: unknown,
  marketMode: MarketMode,
): ParsedLiveTick | null {
  if (!rawPayload || typeof rawPayload !== 'object') return null;
  const payload = rawPayload as {
    stream?: string;
    data?: {
      e?: string;
      s?: string;
      b?: string;
      a?: string;
      p?: string;
      k?: { s?: string; c?: string; h?: string; l?: string };
    };
  };

  const data = payload.data;
  if (!data || typeof data !== 'object') return null;
  const stream = typeof payload.stream === 'string' ? payload.stream : '';

  // 1. @bookTicker (оновлюється миттєво при зміні кращого Bid/Ask)
  if (stream.endsWith('@bookTicker') || (data.b !== undefined && data.a !== undefined && !data.k)) {
    const symbol = String(data.s || stream.split('@')[0] || '').toUpperCase().trim();
    const bid = Number(data.b);
    const ask = Number(data.a);
    if (!symbol || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) {
      return null;
    }
    const mid = (bid + ask) / 2;
    const price = mid >= 100 ? Number(mid.toFixed(2)) : mid >= 1 ? Number(mid.toFixed(4)) : Number(mid.toFixed(6));
    return {
      symbol,
      marketMode,
      price,
      high: price,
      low: price,
      sourceKind: 'bookTicker',
    };
  }

  // 2. @aggTrade (реальна ціна останньої угоди)
  if (stream.endsWith('@aggTrade') || data.e === 'aggTrade') {
    const symbol = String(data.s || stream.split('@')[0] || '').toUpperCase().trim();
    const price = Number(data.p);
    if (!symbol || !Number.isFinite(price) || price <= 0) return null;
    return {
      symbol,
      marketMode,
      price,
      high: price,
      low: price,
      sourceKind: 'aggTrade',
    };
  }

  // 3. @kline_1m
  if (data.k?.c) {
    const symbol = String(data.s || data.k.s || stream.split('@')[0] || '').toUpperCase().trim();
    const price = Number(data.k.c);
    const high = Number(data.k.h || data.k.c);
    const low = Number(data.k.l || data.k.c);
    if (!symbol || !Number.isFinite(price) || price <= 0) return null;
    return {
      symbol,
      marketMode,
      price,
      high: Number.isFinite(high) && high > 0 ? Math.max(high, price) : price,
      low: Number.isFinite(low) && low > 0 ? Math.min(low, price) : price,
      sourceKind: 'kline',
    };
  }

  return null;
}

/**
 * Накладає найсвіжіший тік ціни на останню свічку кешованої серії без мутації вихідного масиву.
 */
export function applyLiveTickToCandles(
  candles: Candle[],
  tickPrice: number,
  tickHigh = tickPrice,
  tickLow = tickPrice,
  dataSource?: DataSourceType,
): Candle[] {
  if (
    dataSource === 'offline_sim' ||
    candles.length === 0 ||
    !Number.isFinite(tickPrice) ||
    tickPrice <= 0
  ) {
    return candles;
  }
  const lastIdx = candles.length - 1;
  const last = candles[lastIdx];
  const nextHigh = Math.max(last.high, tickPrice, Number.isFinite(tickHigh) && tickHigh > 0 ? tickHigh : tickPrice);
  const nextLow = Math.min(last.low, tickPrice, Number.isFinite(tickLow) && tickLow > 0 ? tickLow : tickPrice);

  if (last.close === tickPrice && last.high === nextHigh && last.low === nextLow) {
    return candles;
  }

  const next = candles.slice();
  next[lastIdx] = {
    ...last,
    close: tickPrice,
    high: nextHigh,
    low: nextLow,
  };
  return next;
}

export interface AxisBadgeInput {
  id: string;
  targetY: number;
  priority?: number;
}

export interface AxisBadgeLayout {
  id: string;
  lineY: number;
  badgeY: number;
}

/**
 * Розкладає плашки цін на правій осі графіка без накладання, залишаючи саму лінію на точній ціні lineY.
 */
export function layoutAxisBadges(
  items: AxisBadgeInput[],
  minY: number,
  maxY: number,
  minGap = 19,
): AxisBadgeLayout[] {
  if (items.length === 0) return [];
  const clampY = (y: number) => Math.max(minY, Math.min(maxY, y));
  const sorted = items
    .map((item) => ({
      id: item.id,
      lineY: item.targetY,
      badgeY: clampY(item.targetY),
      priority: item.priority ?? 0,
    }))
    .sort((a, b) => (a.badgeY !== b.badgeY ? a.badgeY - b.badgeY : b.priority - a.priority));

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].badgeY - sorted[i - 1].badgeY < minGap) {
      sorted[i].badgeY = sorted[i - 1].badgeY + minGap;
    }
  }

  if (sorted[sorted.length - 1].badgeY > maxY) {
    sorted[sorted.length - 1].badgeY = maxY;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i + 1].badgeY - sorted[i].badgeY < minGap) {
        sorted[i].badgeY = sorted[i + 1].badgeY - minGap;
      }
    }
    if (sorted[0].badgeY < minY) {
      sorted[0].badgeY = minY;
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].badgeY - sorted[i - 1].badgeY < minGap) {
          sorted[i].badgeY = Math.min(maxY, sorted[i - 1].badgeY + minGap);
        }
      }
    }
  }

  return sorted.map(({ id, lineY, badgeY }) => ({ id, lineY, badgeY }));
}

/**
 * Перевіряє, чи не потрапляє підпис фонової цінової сітки в зону перекриття з жодною плашкою осі Y.
 */
export function isGridLabelClear(
  gridY: number,
  badges: ReadonlyArray<{ badgeY: number }>,
  minClearancePx = 16,
): boolean {
  return badges.every((b) => Math.abs(gridY - b.badgeY) >= minClearancePx);
}


