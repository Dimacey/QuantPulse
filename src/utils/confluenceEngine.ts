import {
  calcADX,
  calcATR,
  calcBollingerBands,
  calcEMA,
  calcLinearRegressionChannel,
  calcLiquidityLevels,
  calcMACD,
  calcOBV,
  calcReturns,
  calcRSI,
  calcSessionVWAP,
  calcSMA,
  calcVolumeProfile,
  detectRSIDivergence,
} from './indicators';
import { evaluateOverextensionGuard, evaluateSetupFreshness } from './setupFreshness';
import type {
  Candle,
  ConfluenceFactor,
  DataSourceType,
  FrvpPrecisionMode,
  LiquidityLevelsInfo,
  ManipulationTrapInfo,
  MarketMode,
  MarketRegime,
  OrderBookSnapshot,
  PostSweepSetupInfo,
  PriceChannelInfo,
  SignalAnalysis,
  SignalDirection,
  SignalLifecycle,
  Timeframe,
} from './types';

export function higherTimeframeFor(tf: Timeframe): Timeframe {
  switch (tf) {
    case '5m':
      return '1h';
    case '15m':
      return '1h';
    case '1h':
      return '4h';
    case '4h':
      return '4h';
  }
}

export function timeframeMs(tf: Timeframe): number {
  switch (tf) {
    case '5m':
      return 5 * 60_000;
    case '15m':
      return 15 * 60_000;
    case '1h':
      return 60 * 60_000;
    case '4h':
      return 4 * 60 * 60_000;
  }
}

export function frvpWindowForTimeframe(tf: Timeframe, available: number): number {
  const target = tf === '5m' ? 240 : tf === '15m' ? 192 : tf === '1h' ? 168 : 180;
  return Math.max(24, Math.min(available, target));
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function basePriceForSymbol(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.startsWith('BTC')) return 92400;
  if (s.startsWith('ETH')) return 3340;
  if (s.startsWith('SOL')) return 194;
  if (s.startsWith('BNB')) return 675;
  if (s.startsWith('XRP')) return 2.28;
  if (s.startsWith('AVAX')) return 41.5;
  if (s.startsWith('ADA')) return 0.94;
  if (s.startsWith('LINK')) return 23.4;
  if (s.startsWith('DOGE')) return 0.36;
  if (s.startsWith('DOT')) return 7.8;
  return 25 + (hashSeed(s) % 150);
}

/**
 * Детермінований генератор реалістичних свічок для офлайн-режиму або при повному блокуванні API.
 */
export function generateSyntheticCandles(
  symbol: string,
  timeframe: Timeframe,
  count = 240,
  nowMs = Date.now(),
  seedOffset = 0,
): Candle[] {
  const stepMs = timeframeMs(timeframe);
  const alignedEnd = Math.floor(nowMs / stepMs) * stepMs;
  let state = hashSeed(`${symbol}:${timeframe}:${seedOffset}`) || 1337;
  const nextRand = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  let price = basePriceForSymbol(symbol);
  const candles: Candle[] = [];

  for (let i = 0; i < count; i++) {
    const openTime = alignedEnd - (count - 1 - i) * stepMs;
    const wave = Math.sin((i + seedOffset) * 0.085) * 0.0045 + Math.cos((i + seedOffset) * 0.03) * 0.003;
    const noise = (nextRand() - 0.5) * 0.011;
    const drift = wave + noise;

    const open = price;
    const close = Math.max(open * 0.5, open * (1 + drift));
    const bodyMax = Math.max(open, close);
    const bodyMin = Math.min(open, close);
    const wickUp = bodyMax * (0.001 + nextRand() * 0.0045);
    const wickDown = bodyMin * (0.001 + nextRand() * 0.0045);
    const high = bodyMax + wickUp;
    const low = Math.max(0.0001, bodyMin - wickDown);

    const volBase = (120_000 / Math.max(price, 0.2)) * (0.65 + nextRand() * 1.45);
    const spike = Math.abs(drift) > 0.007 ? 1.85 : 1;
    const volume = volBase * spike;
    const bullShare = close >= open ? 0.53 + nextRand() * 0.16 : 0.31 + nextRand() * 0.16;

    candles.push({
      openTime,
      open,
      high,
      low,
      close,
      volume,
      closeTime: openTime + stepMs - 1,
      quoteVolume: volume * close,
      trades: Math.round(140 + nextRand() * 480),
      takerBuyBaseVolume: volume * bullShare,
      takerBuyQuoteVolume: volume * close * bullShare,
    });
    price = close;
  }

  return candles;
}

export function generateSyntheticOrderBook(price: number, imbalanceBias = 0.08): OrderBookSnapshot {
  const spread = price * 0.00035;
  const bids: [number, number][] = [];
  const asks: [number, number][] = [];
  const baseQty = Math.max(0.1, 2500 / Math.max(price, 0.2));

  for (let i = 0; i < 12; i++) {
    const bidPrice = price - spread / 2 - i * price * 0.00025;
    const askPrice = price + spread / 2 + i * price * 0.00025;
    const bidMult = 1 + Math.max(-0.4, imbalanceBias) + (i % 3 === 0 ? 0.35 : 0);
    const askMult = 1 - Math.max(-0.4, imbalanceBias) + (i % 4 === 0 ? 0.25 : 0);
    bids.push([Number(bidPrice.toFixed(6)), Number((baseQty * bidMult).toFixed(4))]);
    asks.push([Number(askPrice.toFixed(6)), Number((baseQty * askMult).toFixed(4))]);
  }

  const bidVol = bids.reduce((s, [, q]) => s + q, 0);
  const askVol = asks.reduce((s, [, q]) => s + q, 0);
  const imbalance = bidVol + askVol > 0 ? (bidVol - askVol) / (bidVol + askVol) : 0;

  return {
    bids,
    asks,
    bestBid: bids[0][0],
    bestAsk: asks[0][0],
    spreadPct: ((asks[0][0] - bids[0][0]) / price) * 100,
    imbalance,
  };
}

export function detectMarketRegime(candles: Candle[]): {
  regime: MarketRegime;
  regimeLabel: string;
  adx: number;
  bbWidthPct: number;
  emaSlopePct: number;
} {
  if (candles.length < 60) {
    return {
      regime: 'consolidation',
      regimeLabel: 'Консолідація',
      adx: 16,
      bbWidthPct: 2.0,
      emaSlopePct: 0,
    };
  }

  const closes = candles.map((c) => c.close);
  const ema50 = calcEMA(closes, 50);
  const ema200 = calcEMA(closes, Math.min(200, Math.max(60, closes.length - 10)));
  const bb = calcBollingerBands(closes, 20, 2);
  const { adx, plusDi, minusDi } = calcADX(candles, 14);

  const idx = candles.length - 1;
  const curAdx = Number.isFinite(adx[idx]) ? adx[idx] : 18;
  const curBbW = Number.isFinite(bb.widthPct[idx]) ? bb.widthPct[idx] : 2.2;
  const curEma50 = Number.isFinite(ema50[idx]) ? ema50[idx] : closes[idx];
  const prevEma50 = Number.isFinite(ema50[idx - 5]) ? ema50[idx - 5] : curEma50;
  const emaSlopePct = prevEma50 > 0 ? ((curEma50 - prevEma50) / prevEma50) * 100 : 0;
  const curEma200 = Number.isFinite(ema200[idx]) ? ema200[idx] : curEma50;

  if (curBbW > 6.8 && curAdx < 24) {
    return {
      regime: 'high_volatility',
      regimeLabel: 'Висока волатильність',
      adx: curAdx,
      bbWidthPct: curBbW,
      emaSlopePct,
    };
  }

  if (curAdx >= 23) {
    const bullBias = (plusDi[idx] ?? 0) >= (minusDi[idx] ?? 0) && curEma50 >= curEma200 * 0.996;
    if (bullBias || emaSlopePct > 0.25) {
      return {
        regime: 'trending_bull',
        regimeLabel: 'Висхідний тренд',
        adx: curAdx,
        bbWidthPct: curBbW,
        emaSlopePct,
      };
    }
    return {
      regime: 'trending_bear',
      regimeLabel: 'Спадний тренд',
      adx: curAdx,
      bbWidthPct: curBbW,
      emaSlopePct,
    };
  }

  return {
    regime: 'consolidation',
    regimeLabel: 'Консолідація (боковик)',
    adx: curAdx,
    bbWidthPct: curBbW,
    emaSlopePct,
  };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Детектор маніпуляцій (Anti-Whip / AMD «вертоліт» та SFP — хибні пробої зі збором ліквідності).
 * Визначає фази, де класичні індикатори часто потрапляють у пастку після різких виносів.
 */
export function detectManipulationTrap(
  candles: Candle[],
  atr: number,
  timeframe?: Timeframe,
  liquidityLevels?: LiquidityLevelsInfo | null,
): ManipulationTrapInfo {
  const none: ManipulationTrapInfo = {
    active: false,
    kind: 'none',
    labelUk: 'Чиста структура',
    detailUk: 'Ознак свіжого збору ліквідності або двосторонньої маніпуляції немає.',
    blockedDirections: [],
    rangeSpanAtrRatio: 0,
  };

  if (candles.length < 28 || !Number.isFinite(atr) || atr <= 0) {
    return none;
  }

  // Адаптивне вікно під таймфрейм: на 5m/15m AMD-виноси тривають більше барів,
  // а на 1h/4h стискаються у 4–6 свічок, щоб не тримати блокування десятки годин.
  const tfRecentTarget =
    timeframe === '5m' ? 12 : timeframe === '15m' ? 10 : timeframe === '1h' ? 6 : timeframe === '4h' ? 4 : 10;
  const recentBarsCount = Math.max(3, Math.min(tfRecentTarget, Math.floor(candles.length * 0.25)));
  const recent = candles.slice(-recentBarsCount);
  const lookbackStart = Math.max(0, candles.length - recentBarsCount - 32);
  const lookbackEnd = candles.length - recentBarsCount;
  const baseline = candles.slice(lookbackStart, lookbackEnd);
  if (baseline.length < 12 || recent.length < 3) {
    return none;
  }

  let baseHigh = -Infinity;
  let baseLow = Infinity;
  for (const c of baseline) {
    if (c.high > baseHigh) baseHigh = c.high;
    if (c.low < baseLow) baseLow = c.low;
  }

  let recentHigh = -Infinity;
  let recentLow = Infinity;
  let maxSingleBarAtr = 0;
  for (const c of recent) {
    if (c.high > recentHigh) recentHigh = c.high;
    if (c.low < recentLow) recentLow = c.low;
    const barSpanAtr = (c.high - c.low) / atr;
    if (barSpanAtr > maxSingleBarAtr) maxSingleBarAtr = barSpanAtr;
  }

  const lastClose = recent[recent.length - 1].close;
  const rangeSpanAtrRatio = Number(((recentHigh - recentLow) / atr).toFixed(2));
  const sweptHighInRecent = recentHigh > baseHigh + atr * 0.2;
  const sweptLowInRecent = recentLow < baseLow - atr * 0.2;
  const backInsideRange = lastClose <= baseHigh + atr * 0.35 && lastClose >= baseLow - atr * 0.35;

  // 1. Anti-Whip («вертоліт» / AMD Seek & Destroy — подвійний винос в обидва боки)
  if (
    (sweptHighInRecent && sweptLowInRecent && rangeSpanAtrRatio >= 2.8) ||
    (maxSingleBarAtr >= 2.9 && backInsideRange) ||
    (rangeSpanAtrRatio >= 4.2 && backInsideRange)
  ) {
    const tfNote = timeframe ? ` на ${timeframe}` : '';
    return {
      active: true,
      kind: 'anti_whip',
      labelUk: 'Маніпуляція (Anti-Whip / AMD)',
      detailUk: `За останні ${recent.length} барів${tfNote} зафіксовано двосторонній збір ліквідності (${rangeSpanAtrRatio}× ATR, модель Seek & Destroy). Очікується ретест і стабілізація структури.`,
      blockedDirections: ['LONG', 'SHORT'],
      rangeSpanAtrRatio,
    };
  }

  // 2. SFP / хибний пробій верхньої межі діапазону або PDH (захист від входу в LONG у пастку)
  const lastThree = recent.slice(-3);
  const pdhLevel = liquidityLevels?.pdh ?? null;
  const pdlLevel = liquidityLevels?.pdl ?? null;
  const sfpHigh = lastThree.some((c) => {
    const wickAbove = c.high - baseHigh;
    const upperWick = c.high - Math.max(c.open, c.close);
    const barRange = Math.max(c.high - c.low, 1e-9);
    const hitBase =
      wickAbove >= Math.max(atr * 0.22, baseHigh * 0.001) &&
      c.close < baseHigh &&
      upperWick / barRange >= 0.35;
    const hitPdh =
      pdhLevel !== null &&
      c.high - pdhLevel >= Math.max(atr * 0.15, pdhLevel * 0.0006) &&
      c.close < pdhLevel &&
      upperWick / barRange >= 0.32;
    return hitBase || hitPdh;
  });

  if (sfpHigh && (lastClose <= baseHigh + atr * 0.15 || (pdhLevel !== null && lastClose < pdhLevel))) {
    const hitPdhLabel = pdhLevel !== null && recentHigh > pdhLevel && lastClose < pdhLevel;
    return {
      active: true,
      kind: 'sweep_high',
      labelUk: hitPdhLabel ? 'Зняття PDH / Хибний пробій (SFP)' : 'Хибний пробій вгору (SFP)',
      detailUk: hitPdhLabel
        ? `Знято ліквідність вище максимуму попереднього дня PDH (${pdhLevel!.toFixed(2)}) із поверненням під рівень — вхід у LONG тимчасово заблоковано.`
        : `Знято ліквідність вище ${baseHigh.toFixed(2)} із поверненням під рівень — вхід у LONG тимчасово заблоковано.`,
      blockedDirections: ['LONG'],
      rangeSpanAtrRatio,
    };
  }

  // 3. SFP / хибний пробій нижньої межі діапазону або PDL (захист від входу в SHORT у ведмежу пастку)
  const sfpLow = lastThree.some((c) => {
    const wickBelow = baseLow - c.low;
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const barRange = Math.max(c.high - c.low, 1e-9);
    const hitBase =
      wickBelow >= Math.max(atr * 0.22, baseLow * 0.001) &&
      c.close > baseLow &&
      lowerWick / barRange >= 0.35;
    const hitPdl =
      pdlLevel !== null &&
      pdlLevel - c.low >= Math.max(atr * 0.15, pdlLevel * 0.0006) &&
      c.close > pdlLevel &&
      lowerWick / barRange >= 0.32;
    return hitBase || hitPdl;
  });

  if (sfpLow && (lastClose >= baseLow - atr * 0.15 || (pdlLevel !== null && lastClose > pdlLevel))) {
    const hitPdlLabel = pdlLevel !== null && recentLow < pdlLevel && lastClose > pdlLevel;
    return {
      active: true,
      kind: 'sweep_low',
      labelUk: hitPdlLabel ? 'Зняття PDL / Хибний пробій (SFP)' : 'Хибний пробій вниз (SFP)',
      detailUk: hitPdlLabel
        ? `Знято ліквідність нижче мінімуму попереднього дня PDL (${pdlLevel!.toFixed(2)}) із поверненням над рівень — вхід у SHORT тимчасово заблоковано.`
        : `Знято ліквідність нижче ${baseLow.toFixed(2)} із поверненням над рівень — вхід у SHORT тимчасово заблоковано.`,
      blockedDirections: ['SHORT'],
      rangeSpanAtrRatio,
    };
  }

  return none;
}

/**
 * Детектор післяманіпуляційного входу (AMD: Консолідація → Зняття ліквідності → Злам структури та Дистрибуція/Акумуляція).
 * На відміну від detectManipulationTrap (який лише блокує вхід під час самого виносу),
 * шукає момент стабілізації після виносу + зміщення структури (MSS) у робочий бік.
 */
export function detectPostSweepSetup(
  candles: Candle[],
  atr: number,
  timeframe?: Timeframe,
  priceChannel?: PriceChannelInfo,
  liquidityLevels?: LiquidityLevelsInfo | null,
): PostSweepSetupInfo {
  const none: PostSweepSetupInfo = {
    active: false,
    direction: 'NEUTRAL',
    phaseUk: 'Немає фази AMD',
    detailUk: 'Підтвердженого пост-маніпуляційного зламу структури не виявлено.',
    sweepLevel: 0,
    scoreBoost: 0,
  };

  if (candles.length < 30 || !Number.isFinite(atr) || atr <= 0) {
    return none;
  }

  const tfRecentTarget =
    timeframe === '5m' ? 14 : timeframe === '15m' ? 12 : timeframe === '1h' ? 8 : timeframe === '4h' ? 6 : 12;
  const recentBarsCount = Math.max(5, Math.min(tfRecentTarget, Math.floor(candles.length * 0.25)));
  const recent = candles.slice(-recentBarsCount);
  const lookbackStart = Math.max(0, candles.length - recentBarsCount - 32);
  const lookbackEnd = candles.length - recentBarsCount;
  const baseline = candles.slice(lookbackStart, lookbackEnd);
  if (baseline.length < 12 || recent.length < 5) {
    return none;
  }

  let baseHigh = -Infinity;
  let baseLow = Infinity;
  for (const c of baseline) {
    if (c.high > baseHigh) baseHigh = c.high;
    if (c.low < baseLow) baseLow = c.low;
  }
  const baseMid = (baseHigh + baseLow) / 2;

  // Перевіряємо, що останні 2 свічки вже не є хаотичним вибуховим «вертольотом»
  const lastTwo = recent.slice(-2);
  const maxLast2Atr = Math.max(...lastTwo.map((c) => (c.high - c.low) / atr));
  if (maxLast2Atr >= 2.35) {
    return none;
  }

  const cur = recent[recent.length - 1];
  const prev = recent[recent.length - 2];
  const minSweep = Math.max(atr * 0.22, baseHigh * 0.0008);
  const pdhLevel = liquidityLevels?.pdh ?? null;
  const pdlLevel = liquidityLevels?.pdl ?? null;
  const upperTarget = pdhLevel !== null ? Math.min(baseHigh, pdhLevel) : baseHigh;
  const lowerTarget = pdlLevel !== null ? Math.max(baseLow, pdlLevel) : baseLow;

  // Пошук виносу зверху (Sweep High / PDH) у барах 0 .. recent.length - 3
  let highSweepIdx = -1;
  let highSweepMax = -Infinity;
  for (let i = 0; i <= recent.length - 3; i++) {
    const sweptBase = recent[i].high >= baseHigh + minSweep;
    const sweptPdh = pdhLevel !== null && recent[i].high >= pdhLevel + minSweep * 0.6;
    if ((sweptBase || sweptPdh) && recent[i].high > highSweepMax) {
      highSweepMax = recent[i].high;
      highSweepIdx = i;
    }
  }

  // Пошук виносу знизу (Sweep Low / PDL) у барах 0 .. recent.length - 3
  let lowSweepIdx = -1;
  let lowSweepMin = Infinity;
  for (let i = 0; i <= recent.length - 3; i++) {
    const sweptBase = recent[i].low <= baseLow - minSweep;
    const sweptPdl = pdlLevel !== null && recent[i].low <= pdlLevel - minSweep * 0.6;
    if ((sweptBase || sweptPdl) && recent[i].low < lowSweepMin) {
      lowSweepMin = recent[i].low;
      lowSweepIdx = i;
    }
  }

  const chValid = priceChannel && priceChannel.r2 >= 0.35;

  // 1. Ведмежа дистрибуція після зняття верхньої ліквідності (AMD Short)
  if (highSweepIdx >= 0 && !(chValid && priceChannel.positionPct <= 14)) {
    const sweepBar = recent[highSweepIdx];
    const afterSweep = recent.slice(highSweepIdx + 1);
    const hasLowerCloseThanSweep = afterSweep.some((b) => b.close < sweepBar.low || b.close < baseMid);
    const refCap = pdhLevel !== null && highSweepMax >= pdhLevel ? Math.max(baseHigh, pdhLevel) : upperTarget;
    const bearishReclaim = cur.close < refCap && cur.close < Math.max(sweepBar.open, sweepBar.close);
    const bearishImpulse = cur.close < cur.open || cur.close < prev.low;
    const staysBelowSweepPeak = cur.high < highSweepMax - atr * 0.15;

    if (hasLowerCloseThanSweep && bearishReclaim && bearishImpulse && staysBelowSweepPeak) {
      const sweptPdh = pdhLevel !== null && highSweepMax > pdhLevel && cur.close < pdhLevel;
      const channelHint =
        chValid && priceChannel.positionPct >= 45
          ? ` із зони ${priceChannel.positionPct}% каналу`
          : '';
      return {
        active: true,
        direction: 'SHORT',
        phaseUk: sweptPdh ? 'AMD Дистрибуція (Sweep PDH)' : 'AMD Дистрибуція (Post-Sweep Short)',
        detailUk: sweptPdh
          ? `Після зняття максимуму попереднього дня PDH (${pdhLevel!.toFixed(2)}, пік ${highSweepMax.toFixed(2)}) зафіксовано злам структури вниз (MSS) та повернення під рівень${channelHint}.`
          : `Після зняття ліквідності вище ${baseHigh.toFixed(2)} (пік ${highSweepMax.toFixed(2)}) зафіксовано злам структури вниз (MSS) та повернення під діапазон${channelHint}.`,
        sweepLevel: highSweepMax,
        scoreBoost: sweptPdh ? 18 : 15,
      };
    }
  }

  // 2. Бичача акумуляція після зняття нижньої ліквідності (AMD Long)
  if (lowSweepIdx >= 0 && !(chValid && priceChannel.positionPct >= 86)) {
    const sweepBar = recent[lowSweepIdx];
    const afterSweep = recent.slice(lowSweepIdx + 1);
    const hasHigherCloseThanSweep = afterSweep.some((b) => b.close > sweepBar.high || b.close > baseMid);
    const refFloor = pdlLevel !== null && lowSweepMin <= pdlLevel ? Math.min(baseLow, pdlLevel) : lowerTarget;
    const bullishReclaim = cur.close > refFloor && cur.close > Math.min(sweepBar.open, sweepBar.close);
    const bullishImpulse = cur.close > cur.open || cur.close > prev.high;
    const staysAboveSweepBottom = cur.low > lowSweepMin + atr * 0.15;

    if (hasHigherCloseThanSweep && bullishReclaim && bullishImpulse && staysAboveSweepBottom) {
      const sweptPdl = pdlLevel !== null && lowSweepMin < pdlLevel && cur.close > pdlLevel;
      const channelHint =
        chValid && priceChannel.positionPct <= 55
          ? ` із зони ${priceChannel.positionPct}% каналу`
          : '';
      return {
        active: true,
        direction: 'LONG',
        phaseUk: sweptPdl ? 'AMD Акумуляція (Sweep PDL)' : 'AMD Акумуляція (Post-Sweep Long)',
        detailUk: sweptPdl
          ? `Після зняття мінімуму попереднього дня PDL (${pdlLevel!.toFixed(2)}, мінімум ${lowSweepMin.toFixed(2)}) зафіксовано злам структури вгору (MSS) та повернення над рівень${channelHint}.`
          : `Після зняття ліквідності нижче ${baseLow.toFixed(2)} (мінімум ${lowSweepMin.toFixed(2)}) зафіксовано злам структури вгору (MSS) та повернення над діапазон${channelHint}.`,
        sweepLevel: lowSweepMin,
        scoreBoost: sweptPdl ? 18 : 15,
      };
    }
  }

  return none;
}

export function analyzeConfluence(params: {
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  candles: Candle[];
  higherCandles?: Candle[];
  orderBook?: OrderBookSnapshot;
  fundingRatePct?: number;
  dataSource: DataSourceType;
  minConfidence?: number;
  previousLifecycle?: SignalLifecycle;
  lastSignalTimestamp?: number;
  cooldownMinutes?: number;
  useClosedCandle?: boolean;
  frvpPrecision?: FrvpPrecisionMode;
  antiManipulationEnabled?: boolean;
  mtfStrictGate?: boolean;
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  skipAgeCheck?: boolean;
}): SignalAnalysis {
  const {
    symbol,
    marketMode,
    timeframe,
    candles,
    higherCandles,
    orderBook,
    fundingRatePct = 0.01,
    dataSource,
    minConfidence = 68,
    lastSignalTimestamp,
    cooldownMinutes = 30,
    useClosedCandle = true,
    frvpPrecision = 'standard',
    antiManipulationEnabled = true,
    mtfStrictGate = false,
    slAtrMult = 1.5,
    tp1AtrMult = 2.1,
    tp2AtrMult = 3.6,
    skipAgeCheck = false,
  } = params;

  const htf = higherTimeframeFor(timeframe);
  const effectiveCandles =
    useClosedCandle && candles.length > 60 ? candles.slice(0, candles.length - 1) : candles;
  const latestTick = candles[candles.length - 1] ?? effectiveCandles[effectiveCandles.length - 1];
  const idx = effectiveCandles.length - 1;
  const price = latestTick?.close ?? 0;

  const closes = effectiveCandles.map((c) => c.close);
  const volumes = effectiveCandles.map((c) => c.volume);
  const ema20 = calcEMA(closes, 20);
  const ema50 = calcEMA(closes, 50);
  const ema200 = calcEMA(closes, Math.min(200, Math.max(60, closes.length - 5)));
  const vwap = calcSessionVWAP(effectiveCandles, 48);
  const rsiSeries = calcRSI(closes, 14);
  const macd = calcMACD(closes);
  const bb = calcBollingerBands(closes, 20, 2);
  const atrSeries = calcATR(effectiveCandles, 14);
  const obv = calcOBV(effectiveCandles);
  const volSma = calcSMA(volumes, 20);
  const regimeInfo = detectMarketRegime(effectiveCandles);

  const curEma20 = ema20[idx] || price;
  const curEma50 = ema50[idx] || price;
  const curEma200 = ema200[idx] || price;
  const curVwap = vwap[idx] || price;
  const curRsi = Number.isFinite(rsiSeries[idx]) ? rsiSeries[idx] : 50;
  const curHist = Number.isFinite(macd.histogram[idx]) ? macd.histogram[idx] : 0;
  const prevHist = Number.isFinite(macd.histogram[idx - 1]) ? macd.histogram[idx - 1] : 0;
  const curAtr = Number.isFinite(atrSeries[idx]) && atrSeries[idx] > 0 ? atrSeries[idx] : price * 0.012;
  const atrPct = price > 0 ? (curAtr / price) * 100 : 1.2;

  const curCandle = effectiveCandles[idx];
  const takerBuyRatio =
    curCandle && curCandle.volume > 0 ? curCandle.takerBuyBaseVolume / curCandle.volume : 0.5;
  const avgVol = Number.isFinite(volSma[idx]) && volSma[idx] > 0 ? volSma[idx] : curCandle?.volume || 1;
  const volumeSpikeRatio = curCandle ? curCandle.volume / avgVol : 1;

  const obvSlope = idx >= 6 ? obv[idx] - obv[idx - 6] : 0;
  const div = detectRSIDivergence(effectiveCandles, rsiSeries);
  const volumeProfile = calcVolumeProfile(
    effectiveCandles,
    undefined,
    frvpWindowForTimeframe(timeframe, effectiveCandles.length),
    frvpPrecision,
    curAtr,
  );
  const channelWindow = timeframe === '4h' ? 64 : timeframe === '1h' ? 80 : 96;
  const priceChannel = calcLinearRegressionChannel(effectiveCandles, channelWindow, 2.0) ?? undefined;
  const liquidityLevels = calcLiquidityLevels(effectiveCandles, timeframe) ?? undefined;
  const recentReturns = calcReturns(effectiveCandles, 60);

  // Старший таймфрейм (MTF Bias)
  const htfSource = higherCandles && higherCandles.length >= 60 ? higherCandles : effectiveCandles;
  const htfRegime = detectMarketRegime(htfSource);
  const htfCloses = htfSource.map((c) => c.close);
  const htfEma20 = calcEMA(htfCloses, 20);
  const htfEma50 = calcEMA(htfCloses, 50);
  const htfLast = htfCloses.length - 1;
  const htfBullish = (htfEma20[htfLast] || 0) > (htfEma50[htfLast] || 0);
  const htfBearish = (htfEma20[htfLast] || 0) < (htfEma50[htfLast] || 0);

  // 1. Фактор структури тренду та MTF (вага 25%)
  let bullPts1 = 0;
  let bearPts1 = 0;
  if (price > curEma20) bullPts1 += 25;
  else bearPts1 += 25;
  if (curEma20 > curEma50) bullPts1 += 25;
  else bearPts1 += 25;
  if (price > curVwap) bullPts1 += 20;
  else bearPts1 += 20;
  if (htfBullish || htfRegime.regime === 'trending_bull') bullPts1 += 30;
  else if (htfBearish || htfRegime.regime === 'trending_bear') bearPts1 += 30;

  // 2. Фактор імпульсу та дивергенцій (вага 20%)
  let bullPts2 = 30;
  let bearPts2 = 30;
  if (curRsi <= 36) bullPts2 += 35;
  else if (curRsi >= 48 && curRsi <= 64 && regimeInfo.regime === 'trending_bull') bullPts2 += 25;
  if (curRsi >= 64) bearPts2 += 35;
  else if (curRsi <= 52 && curRsi >= 36 && regimeInfo.regime === 'trending_bear') bearPts2 += 25;
  if (curHist > prevHist && curHist > -curAtr * 0.15) bullPts2 += 20;
  if (curHist < prevHist && curHist < curAtr * 0.15) bearPts2 += 20;
  if (div === 'bullish') bullPts2 += 20;
  if (div === 'bearish') bearPts2 += 20;

  // 3. Обсяг, OBV, Taker Buy Delta та профіль обсягу FRVP (вага 20%)
  let bullPts3 = 22;
  let bearPts3 = 22;
  if (takerBuyRatio >= 0.54) bullPts3 += clamp((takerBuyRatio - 0.5) * 200, 0, 35);
  if (takerBuyRatio <= 0.46) bearPts3 += clamp((0.5 - takerBuyRatio) * 200, 0, 35);
  if (obvSlope > 0) bullPts3 += 16;
  else if (obvSlope < 0) bearPts3 += 16;
  if (volumeSpikeRatio >= 1.25 && curCandle.close >= curCandle.open) bullPts3 += 15;
  if (volumeSpikeRatio >= 1.25 && curCandle.close < curCandle.open) bearPts3 += 15;

  let frvpNote = 'Профіль обсягу у стані формування.';
  if (volumeProfile && price > 0) {
    const nearVal = price <= volumeProfile.val * 1.005 && price >= volumeProfile.val * 0.992;
    const nearVah = price >= volumeProfile.vah * 0.995 && price <= volumeProfile.vah * 1.008;
    const abovePoc = price > volumeProfile.poc;
    const pocUpDist = (volumeProfile.poc - price) / price;
    const pocDownDist = (price - volumeProfile.poc) / price;

    if (regimeInfo.regime === 'consolidation') {
      if (nearVal || (price <= volumeProfile.poc && curCandle.close > curCandle.open)) {
        bullPts3 += 14;
        frvpNote = `У консолідації ціна отримала підтримку біля ${nearVal ? 'VAL' : 'POC'} профілю обсягу.`;
      } else if (nearVah || (price >= volumeProfile.poc && curCandle.close < curCandle.open)) {
        bearPts3 += 14;
        frvpNote = `У консолідації зафіксовано відбій від ${nearVah ? 'VAH' : 'POC'} профілю обсягу.`;
      } else {
        frvpNote = `Ціна всередині Value Area (${volumeProfile.val.toFixed(2)}–${volumeProfile.vah.toFixed(2)}).`;
      }
    } else {
      if (abovePoc && price >= volumeProfile.vah * 0.998) {
        bullPts3 += 14;
        frvpNote = 'Ціна утримується вище VAH/POC — покупці контролюють зону вартості.';
      } else if (!abovePoc && price <= volumeProfile.val * 1.002) {
        bearPts3 += 14;
        frvpNote = 'Ціна закріпилась нижче VAL/POC — перевага продавців за профілем обсягу.';
      } else {
        frvpNote = `Ключовий обʼємний вузол POC на ${volumeProfile.poc.toFixed(2)}.`;
      }
    }

    // Захист «не купувати/не продавати в стіну обсягу»
    if (pocUpDist > 0.0005 && pocUpDist < 0.0045) {
      bullPts3 -= 14;
      frvpNote += ' Увага: зверху близько масивний POC (локальний опір).';
    }
    if (pocDownDist > 0.0005 && pocDownDist < 0.0045) {
      bearPts3 -= 14;
      frvpNote += ' Увага: знизу близько масивний POC (локальна підтримка).';
    }
  }

  // 4. Мікроструктура книги ордерів (вага 15%)
  const obImbalance = orderBook?.imbalance ?? (takerBuyRatio - 0.5) * 0.7;
  let bullPts4 = 45 + obImbalance * 55;
  let bearPts4 = 45 - obImbalance * 55;

  // 5. Свічкове підтвердження та фільтр Боллінджера/ATR (вага 10%)
  const bodySize = curCandle ? Math.abs(curCandle.close - curCandle.open) : 0;
  const fullRange = curCandle ? Math.max(curCandle.high - curCandle.low, 1e-9) : 1;
  const bodyRatio = bodySize / fullRange;
  const lowerBB = bb.lower[idx] || price * 0.98;
  const upperBB = bb.upper[idx] || price * 1.02;
  let bullPts5 = 35;
  let bearPts5 = 35;
  if (curCandle && curCandle.close > curCandle.open && bodyRatio > 0.45) bullPts5 += 35;
  if (curCandle && curCandle.close < curCandle.open && bodyRatio > 0.45) bearPts5 += 35;
  if (price <= lowerBB * 1.003 && curCandle.close > curCandle.open) bullPts5 += 25;
  if (price >= upperBB * 0.997 && curCandle.close < curCandle.open) bearPts5 += 25;

  // 6. Фʼючерсний контекст або макрофільтр EMA200 (вага 10%)
  let bullPts6 = 50;
  let bearPts6 = 50;
  if (marketMode === 'futures') {
    if (fundingRatePct < -0.015) bullPts6 += 35; // перепроданість шортами
    else if (fundingRatePct > 0.045) bearPts6 += 35; // перегрів лонгами
    if (price > curEma200) bullPts6 += 15;
    else bearPts6 += 15;
  } else {
    if (price > curEma200) bullPts6 += 35;
    else bearPts6 += 35;
  }

  const weights = [0.25, 0.2, 0.2, 0.15, 0.1, 0.1];
  const bullScores = [bullPts1, bullPts2, bullPts3, bullPts4, bullPts5, bullPts6].map((v) =>
    clamp(Math.round(v), 0, 100),
  );
  const bearScores = [bearPts1, bearPts2, bearPts3, bearPts4, bearPts5, bearPts6].map((v) =>
    clamp(Math.round(v), 0, 100),
  );

  let bullTotal = bullScores.reduce((acc, s, i) => acc + s * weights[i], 0);
  let bearTotal = bearScores.reduce((acc, s, i) => acc + s * weights[i], 0);

  // Фільтр маніпуляцій (Anti-Whip / AMD / SFP) та пост-маніпуляційний вхід (Post-Sweep MSS)
  const manipulationTrap = detectManipulationTrap(effectiveCandles, curAtr, timeframe, liquidityLevels);
  const postSweepSetup = detectPostSweepSetup(
    effectiveCandles,
    curAtr,
    timeframe,
    priceChannel,
    liquidityLevels,
  );

  // Режимний штраф проти сліпої контртрендової торгівлі (помʼякшується при дивергенції або підтвердженому Post-Sweep MSS)
  if (regimeInfo.regime === 'trending_bear' && div !== 'bullish' && !(postSweepSetup.active && postSweepSetup.direction === 'LONG')) {
    bullTotal *= 0.78;
  }
  if (regimeInfo.regime === 'trending_bull' && div !== 'bearish' && !(postSweepSetup.active && postSweepSetup.direction === 'SHORT')) {
    bearTotal *= 0.78;
  }
  if (regimeInfo.regime === 'high_volatility') {
    bullTotal *= 0.9;
    bearTotal *= 0.9;
  }

  // Захисний фільтр меж паралельного каналу ціни (OLS + R²):
  // не купувати в стелю опору каналу та не шортити в підлогу підтримки.
  if (priceChannel && priceChannel.r2 >= 0.42) {
    if (priceChannel.positionPct >= 86) {
      bullTotal -= 10;
    }
    if (priceChannel.positionPct <= 14) {
      bearTotal -= 10;
    }
  }

  // Підсилення сигналу при підтвердженні дистрибуції/акумуляції після зняття ліквідності
  if (postSweepSetup.active) {
    if (postSweepSetup.direction === 'LONG') {
      bullTotal += postSweepSetup.scoreBoost;
    } else if (postSweepSetup.direction === 'SHORT') {
      bearTotal += postSweepSetup.scoreBoost;
    }
  }

  const bullRounded = Math.round(clamp(bullTotal, 0, 99));
  const bearRounded = Math.round(clamp(bearTotal, 0, 99));

  let direction: SignalDirection = 'NEUTRAL';
  let confidenceScore = Math.max(bullRounded, bearRounded);

  if (bullRounded >= bearRounded + 7) {
    direction = 'LONG';
    confidenceScore = bullRounded;
  } else if (bearRounded >= bullRounded + 7) {
    direction = 'SHORT';
    confidenceScore = bearRounded;
  } else {
    direction = 'NEUTRAL';
    confidenceScore = Math.min(58, Math.max(bullRounded, bearRounded));
  }

  // Якщо винос уже охолов і Post-Sweep MSS чітко підтвердив напрямок, дозволяємо вхід у напрямку дистрибуції/акумуляції
  const postSweepUnlocksAntiWhip =
    manipulationTrap.kind === 'anti_whip' &&
    postSweepSetup.active &&
    postSweepSetup.direction === direction;

  const trapBlocksCurrentDir =
    antiManipulationEnabled &&
    manipulationTrap.active &&
    !postSweepUnlocksAntiWhip &&
    (manipulationTrap.kind === 'anti_whip' ||
      (direction !== 'NEUTRAL' && manipulationTrap.blockedDirections.includes(direction)));

  if (trapBlocksCurrentDir) {
    if (manipulationTrap.kind === 'anti_whip') {
      direction = 'NEUTRAL';
      confidenceScore = Math.min(confidenceScore, 52);
    } else {
      confidenceScore = Math.min(confidenceScore, Math.max(40, minConfidence - 10));
    }
  }

  // Суворий MTF-фільтр: блокуємо вхід проти старшого таймфрейму, якщо немає підтвердженого розвороту Post-Sweep
  const htfBiasDir: SignalDirection =
    htfBullish || htfRegime.regime === 'trending_bull'
      ? 'LONG'
      : htfBearish || htfRegime.regime === 'trending_bear'
        ? 'SHORT'
        : 'NEUTRAL';
  const mtfGateBlocked =
    mtfStrictGate &&
    direction !== 'NEUTRAL' &&
    htfBiasDir !== 'NEUTRAL' &&
    htfBiasDir !== direction &&
    !(postSweepSetup.active && postSweepSetup.direction === direction);

  // Розрахунок рівнів ризик-менеджменту на базі ATR + корекція за FRVP (POC/VAH/VAL)
  const effSlMult = clamp(slAtrMult, 0.8, 3.5);
  const effTp1Mult = clamp(tp1AtrMult, 1.2, 5.5);
  const effTp2Mult = clamp(tp2AtrMult, effTp1Mult + 0.5, 9.0);
  const isLong = direction !== 'SHORT';
  const entryPrice = price;
  let slDist = Math.max(curAtr * effSlMult, price * 0.004);
  let tp1Dist = Math.max(curAtr * effTp1Mult, price * 0.006);
  const tp2Dist = Math.max(curAtr * effTp2Mult, tp1Dist + curAtr * 0.8, price * 0.011);

  let stopLoss = isLong ? entryPrice - slDist : entryPrice + slDist;
  let takeProfit1 = isLong ? entryPrice + tp1Dist : entryPrice - tp1Dist;
  const takeProfit2 = isLong ? entryPrice + tp2Dist : entryPrice - tp2Dist;

  if (volumeProfile && price > 0) {
    if (isLong) {
      // Якщо на шляху до TP1 лежить VAH або POC — фіксуємо 50% трохи перед стіною обсягу
      const barriers = [volumeProfile.poc, volumeProfile.vah]
        .filter((lvl) => lvl > entryPrice + slDist * 1.05 && lvl < takeProfit1)
        .sort((a, b) => a - b);
      if (barriers.length > 0) {
        takeProfit1 = barriers[0] * 0.999;
        tp1Dist = takeProfit1 - entryPrice;
      }
      // Якщо обʼємна подушка POC/VAL поруч із SL — обережно ховаємо стоп за неї (макс +25% до ширини)
      const cushions = [volumeProfile.poc, volumeProfile.val].filter(
        (lvl) => lvl < entryPrice && lvl >= stopLoss - curAtr * 0.35 && lvl <= stopLoss + curAtr * 0.25,
      );
      if (cushions.length > 0) {
        const padded = Math.min(...cushions) - curAtr * 0.15;
        if (entryPrice - padded <= slDist * 1.25) {
          stopLoss = padded;
          slDist = entryPrice - stopLoss;
        }
      }
    } else {
      const barriers = [volumeProfile.poc, volumeProfile.val]
        .filter((lvl) => lvl < entryPrice - slDist * 1.05 && lvl > takeProfit1)
        .sort((a, b) => b - a);
      if (barriers.length > 0) {
        takeProfit1 = barriers[0] * 1.001;
        tp1Dist = entryPrice - takeProfit1;
      }
      const cushions = [volumeProfile.poc, volumeProfile.vah].filter(
        (lvl) => lvl > entryPrice && lvl <= stopLoss + curAtr * 0.35 && lvl >= stopLoss - curAtr * 0.25,
      );
      if (cushions.length > 0) {
        const padded = Math.max(...cushions) + curAtr * 0.15;
        if (padded - entryPrice <= slDist * 1.25) {
          stopLoss = padded;
          slDist = stopLoss - entryPrice;
        }
      }
    }
  }

  const riskRewardRatio = Number((tp2Dist / Math.max(slDist, 1e-9)).toFixed(2));

  // Машина станів сигналів та Cooldown
  const nowTs = latestTick?.closeTime ?? Date.now();
  const inCooldown =
    typeof lastSignalTimestamp === 'number' &&
    nowTs - lastSignalTimestamp < cooldownMinutes * 60_000;

  const overextension =
    antiManipulationEnabled && direction !== 'NEUTRAL'
      ? evaluateOverextensionGuard({
          direction,
          price,
          ema20: curEma20,
          atr: curAtr,
          rsi: curRsi,
          volumeProfile,
          recentCandles: effectiveCandles,
          postSweepConfirmed: postSweepSetup.active && postSweepSetup.direction === direction,
        })
      : undefined;

  let lifecycle: SignalLifecycle = 'WAIT';
  if (trapBlocksCurrentDir || mtfGateBlocked) {
    lifecycle = 'WAIT';
  } else if (
    inCooldown &&
    direction !== 'NEUTRAL' &&
    confidenceScore >= minConfidence &&
    riskRewardRatio >= 1.8
  ) {
    lifecycle = 'COOLDOWN';
  } else if (overextension?.blocked) {
    lifecycle = 'WAIT';
  } else if (direction !== 'NEUTRAL' && confidenceScore >= minConfidence && riskRewardRatio >= 1.8) {
    lifecycle = direction === 'LONG' ? 'CONFIRMED_LONG' : 'CONFIRMED_SHORT';
  } else if (direction !== 'NEUTRAL' && confidenceScore >= minConfidence - 10) {
    lifecycle = 'FORMING';
  }

  const pickBias = (b: number, s: number): SignalDirection =>
    b >= s + 6 ? 'LONG' : s >= b + 6 ? 'SHORT' : 'NEUTRAL';

  const factors: ConfluenceFactor[] = [
    {
      id: 'trend_mtf',
      label: `Структура тренду та MTF (${htf})`,
      weight: 25,
      score: isLong ? bullScores[0] : bearScores[0],
      bias: pickBias(bullScores[0], bearScores[0]),
      metricText: `EMA20/50 ${curEma20 >= curEma50 ? '↑' : '↓'} · ${htf} ${htfBullish ? 'Бичачий' : 'Ведмежий'}`,
      rationale:
        htfBullish === isLong
          ? `Робочий графік узгоджений зі старшим таймфреймом ${htf} відносно VWAP та EMA.`
          : `Зафіксовано розбіжність зі старшим трендом ${htf}, потрібен обережніший контроль ризику.`,
    },
    {
      id: 'momentum',
      label: 'Імпульс (RSI, MACD, дивергенції)',
      weight: 20,
      score: isLong ? bullScores[1] : bearScores[1],
      bias: pickBias(bullScores[1], bearScores[1]),
      metricText: `RSI ${curRsi.toFixed(1)} · MACD ${curHist >= 0 ? '+' : ''}${curHist.toFixed(4)}`,
      rationale:
        div !== 'none'
          ? `Виявлено ${div === 'bullish' ? 'бичачу' : 'ведмежу'} дивергенцію RSI разом із розворотом гістограми MACD.`
          : `Динаміка RSI (${curRsi.toFixed(1)}) та гістограми MACD оцінена в контексті поточного режиму.`,
    },
    {
      id: 'volume_delta',
      label: 'Обсяг, Delta та FRVP (POC/VA)',
      weight: 20,
      score: isLong ? bullScores[2] : bearScores[2],
      bias: pickBias(bullScores[2], bearScores[2]),
      metricText: volumeProfile
        ? `Покупці ${(takerBuyRatio * 100).toFixed(0)}% · Vol ${volumeSpikeRatio.toFixed(2)}x · POC ${volumeProfile.poc.toFixed(2)}`
        : `Покупці ${(takerBuyRatio * 100).toFixed(0)}% · Vol ${volumeSpikeRatio.toFixed(2)}x`,
      rationale: `${
        takerBuyRatio >= 0.54
          ? 'Ринкові покупці домінують у стрічці угод із підтримкою OBV.'
          : takerBuyRatio <= 0.46
            ? 'Переважає агресивний тиск продавців по маркету.'
            : 'Баланс агресивних покупок і продажів близький до нейтрального.'
      } ${frvpNote}`,
    },
    {
      id: 'orderbook',
      label: 'Дисбаланс книги ордерів (Depth)',
      weight: 15,
      score: isLong ? bullScores[3] : bearScores[3],
      bias: pickBias(bullScores[3], bearScores[3]),
      metricText: `Imbalance ${(obImbalance * 100).toFixed(1)}% · Спред ${(orderBook?.spreadPct ?? 0.03).toFixed(3)}%`,
      rationale:
        obImbalance > 0.1
          ? 'Лімітна підтримка покупців у верхніх рівнях стакана перевищує пропозицію.'
          : obImbalance < -0.1
            ? 'Щільність лімітних заявок на продаж створює локальний опір зверху.'
            : 'Ліквідність по обидва боки спреду розподілена рівномірно.',
    },
    {
      id: 'candle_atr',
      label: 'Свічкове підтвердження та ATR',
      weight: 10,
      score: isLong ? bullScores[4] : bearScores[4],
      bias: pickBias(bullScores[4], bearScores[4]),
      metricText: `ATR ${atrPct.toFixed(2)}% · Тіло ${(bodyRatio * 100).toFixed(0)}%`,
      rationale: 'Аналіз виконано за закритою свічкою з урахуванням волатильності ATR.',
    },
    {
      id: 'macro_funding',
      label: marketMode === 'futures' ? 'Фʼючерсний Funding та EMA200' : 'Макрофільтр EMA200',
      weight: 10,
      score: isLong ? bullScores[5] : bearScores[5],
      bias: pickBias(bullScores[5], bearScores[5]),
      metricText:
        marketMode === 'futures'
          ? `Funding ${fundingRatePct.toFixed(4)}% · EMA200 ${price >= curEma200 ? 'Вище' : 'Нижче'}`
          : `Ціна ${price >= curEma200 ? 'вище' : 'нижче'} EMA200`,
      rationale:
        marketMode === 'futures'
          ? 'Враховано ставку фінансування (перегрів позицій) та глобальний тренд EMA200.'
          : 'Оцінено глобальне положення ціни відносно довгострокової середньої EMA200.',
    },
  ];

  const firstClose = effectiveCandles[Math.max(0, effectiveCandles.length - 96)]?.close || price;
  const change24hPct = firstClose > 0 ? ((price - firstClose) / firstClose) * 100 : 0;

  let summaryUk = '';
  if (trapBlocksCurrentDir) {
    summaryUk = `${manipulationTrap.labelUk}: ${manipulationTrap.detailUk}`;
  } else if (mtfGateBlocked) {
    summaryUk = `MTF-фільтр: напрямок ${direction} (${confidenceScore}/100) суперечить старшому таймфрейму ${htf} — вхід відкладено.`;
  } else if (lifecycle === 'COOLDOWN') {
    summaryUk = `Сетап ${direction} активний (${confidenceScore}/100), але діє антиспам-пауза ${cooldownMinutes} хв.`;
  } else if (overextension?.blocked) {
    summaryUk = overextension.reasonUk;
  } else if (lifecycle === 'CONFIRMED_LONG') {
    summaryUk = `${postSweepSetup.active && postSweepSetup.direction === 'LONG' ? `${postSweepSetup.phaseUk} · ` : ''}Підтверджено вхід у LONG (скор ${confidenceScore}/100, R:R 1:${riskRewardRatio}) у режимі «${regimeInfo.regimeLabel}».`;
  } else if (lifecycle === 'CONFIRMED_SHORT') {
    summaryUk =
      marketMode === 'futures'
        ? `${postSweepSetup.active && postSweepSetup.direction === 'SHORT' ? `${postSweepSetup.phaseUk} · ` : ''}Підтверджено вхід у SHORT (скор ${confidenceScore}/100, R:R 1:${riskRewardRatio}) у режимі «${regimeInfo.regimeLabel}».`
        : `Сигнал фіксації / виходу з активу (скор ${confidenceScore}/100) у режимі «${regimeInfo.regimeLabel}».`;
  } else if (lifecycle === 'FORMING') {
    summaryUk = `Формується потенційний сетап ${direction} (${confidenceScore}/100). Очікується підтвердження вище порогу ${minConfidence}.`;
  } else {
    summaryUk = `Переконливого збігу факторів немає (${confidenceScore}/100). Режим «${regimeInfo.regimeLabel}» — рекомендовано очікування.`;
  }

  let signalAgeBars = 1;
  if (
    !skipAgeCheck &&
    useClosedCandle &&
    (lifecycle === 'CONFIRMED_LONG' || lifecycle === 'CONFIRMED_SHORT') &&
    candles.length > 64
  ) {
    for (let back = 1; back <= 3; back += 1) {
      const sliced = candles.slice(0, candles.length - back);
      if (sliced.length <= 60) break;
      const prevAnalysis = analyzeConfluence({
        ...params,
        candles: sliced,
        lastSignalTimestamp: undefined,
        skipAgeCheck: true,
      });
      if (prevAnalysis.lifecycle === lifecycle) {
        signalAgeBars += 1;
      } else {
        break;
      }
    }
  }

  const baseResult: SignalAnalysis = {
    symbol,
    marketMode,
    timeframe,
    higherTimeframe: htf,
    timestamp: nowTs,
    price,
    change24hPct,
    regime: regimeInfo.regime,
    regimeLabel: regimeInfo.regimeLabel,
    adx: Number(regimeInfo.adx.toFixed(1)),
    atr: curAtr,
    atrPct: Number(atrPct.toFixed(2)),
    rsi: Number(curRsi.toFixed(1)),
    macdHistogram: curHist,
    takerBuyRatio: Number(takerBuyRatio.toFixed(3)),
    volumeSpikeRatio: Number(volumeSpikeRatio.toFixed(2)),
    orderBookImbalance: Number(obImbalance.toFixed(3)),
    fundingRatePct,
    direction,
    confidenceScore,
    lifecycle,
    entryPrice,
    stopLoss,
    takeProfit1,
    takeProfit2,
    riskRewardRatio,
    factors,
    summaryUk,
    dataSource,
    candles,
    orderBook,
    volumeProfile: volumeProfile ?? undefined,
    priceChannel,
    liquidityLevels,
    recentReturns,
    manipulationTrap,
    postSweepSetup: postSweepSetup.active ? postSweepSetup : undefined,
    signalAgeBars,
    overextension,
  };

  if (lifecycle === 'CONFIRMED_LONG' || lifecycle === 'CONFIRMED_SHORT') {
    baseResult.setupFreshness = evaluateSetupFreshness(baseResult, {
      resumeAfterGap: false,
      now: nowTs,
    });
  }

  return baseResult;
}
