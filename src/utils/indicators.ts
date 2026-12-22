import type {
  Candle,
  FrvpPrecisionMode,
  LiquidityLevelsInfo,
  OrderBookSnapshot,
  PriceChannelInfo,
  PriceChannelTrend,
  Timeframe,
  VolumeProfileBucket,
  VolumeProfileSummary,
} from './types';

export function calcSMA(values: number[], period: number): number[] {
  const result = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return result;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) {
      sum -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = sum / period;
    }
  }
  return result;
}

export function calcEMA(values: number[], period: number): number[] {
  const result = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return result;
  const k = 2 / (period + 1);
  let seedSum = 0;
  for (let i = 0; i < period; i++) {
    seedSum += values[i];
  }
  let prev = seedSum / period;
  result[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    result[i] = prev;
  }
  return result;
}

export function calcRSI(closes: number[], period = 14): number[] {
  const result = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    if (avgLoss === 0 && avgGain === 0) {
      result[i] = 50;
    } else if (avgLoss === 0) {
      result[i] = 100;
    } else {
      const rs = avgGain / avgLoss;
      result[i] = 100 - 100 / (1 + rs);
    }
  }
  return result;
}

export function calcMACD(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): { macd: number[]; signal: number[]; histogram: number[] } {
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const macd = closes.map((_, i) =>
    Number.isFinite(emaFast[i]) && Number.isFinite(emaSlow[i]) ? emaFast[i] - emaSlow[i] : NaN,
  );

  const validStart = macd.findIndex((v) => Number.isFinite(v));
  const signal = new Array<number>(closes.length).fill(NaN);
  if (validStart !== -1) {
    const validSlice = macd.slice(validStart);
    const sigSlice = calcEMA(validSlice, signalPeriod);
    for (let i = 0; i < sigSlice.length; i++) {
      signal[validStart + i] = sigSlice[i];
    }
  }

  const histogram = macd.map((m, i) =>
    Number.isFinite(m) && Number.isFinite(signal[i]) ? m - signal[i] : NaN,
  );
  return { macd, signal, histogram };
}

export function calcBollingerBands(
  closes: number[],
  period = 20,
  mult = 2,
): { upper: number[]; middle: number[]; lower: number[]; widthPct: number[] } {
  const middle = calcSMA(closes, period);
  const upper = new Array<number>(closes.length).fill(NaN);
  const lower = new Array<number>(closes.length).fill(NaN);
  const widthPct = new Array<number>(closes.length).fill(NaN);

  for (let i = period - 1; i < closes.length; i++) {
    const mean = middle[i];
    let sqSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j] - mean;
      sqSum += d * d;
    }
    const std = Math.sqrt(sqSum / period);
    upper[i] = mean + mult * std;
    lower[i] = mean - mult * std;
    widthPct[i] = mean > 0 ? ((upper[i] - lower[i]) / mean) * 100 : 0;
  }

  return { upper, middle, lower, widthPct };
}

export function calcATR(candles: Candle[], period = 14): number[] {
  const result = new Array<number>(candles.length).fill(NaN);
  if (candles.length <= period) return result;

  const trs = new Array<number>(candles.length).fill(0);
  trs[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    trs[i] = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose),
    );
  }

  let sum = 0;
  for (let i = 1; i <= period; i++) {
    sum += trs[i];
  }
  let atr = sum / period;
  result[period] = atr;

  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    result[i] = atr;
  }
  return result;
}

export function calcADX(
  candles: Candle[],
  period = 14,
): { adx: number[]; plusDi: number[]; minusDi: number[] } {
  const n = candles.length;
  const adx = new Array<number>(n).fill(NaN);
  const plusDi = new Array<number>(n).fill(NaN);
  const minusDi = new Array<number>(n).fill(NaN);
  if (n <= period * 2) return { adx, plusDi, minusDi };

  const tr = new Array<number>(n).fill(0);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close),
    );
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 1; i <= period; i++) {
    smoothTr += tr[i];
    smoothPlus += plusDm[i];
    smoothMinus += minusDm[i];
  }

  const dx = new Array<number>(n).fill(NaN);
  for (let i = period; i < n; i++) {
    if (i > period) {
      smoothTr = smoothTr - smoothTr / period + tr[i];
      smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
      smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    }
    const pdi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
    const mdi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
    plusDi[i] = pdi;
    minusDi[i] = mdi;
    const denom = pdi + mdi;
    dx[i] = denom > 0 ? (Math.abs(pdi - mdi) / denom) * 100 : 0;
  }

  const adxStart = period * 2 - 1;
  let dxSum = 0;
  for (let i = period; i <= adxStart; i++) {
    dxSum += dx[i];
  }
  let prevAdx = dxSum / period;
  adx[adxStart] = prevAdx;
  for (let i = adxStart + 1; i < n; i++) {
    prevAdx = (prevAdx * (period - 1) + dx[i]) / period;
    adx[i] = prevAdx;
  }

  return { adx, plusDi, minusDi };
}

export function calcOBV(candles: Candle[]): number[] {
  const result = new Array<number>(candles.length).fill(0);
  if (candles.length === 0) return result;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].close > candles[i - 1].close) {
      result[i] = result[i - 1] + candles[i].volume;
    } else if (candles[i].close < candles[i - 1].close) {
      result[i] = result[i - 1] - candles[i].volume;
    } else {
      result[i] = result[i - 1];
    }
  }
  return result;
}

export function calcSessionVWAP(candles: Candle[], window = 48): number[] {
  const result = new Array<number>(candles.length).fill(NaN);
  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - window + 1);
    let pv = 0;
    let vol = 0;
    for (let j = start; j <= i; j++) {
      const typical = (candles[j].high + candles[j].low + candles[j].close) / 3;
      pv += typical * candles[j].volume;
      vol += candles[j].volume;
    }
    result[i] = vol > 0 ? pv / vol : candles[i].close;
  }
  return result;
}

export function calcOrderBookImbalance(
  bids: [number, number][],
  asks: [number, number][],
): OrderBookSnapshot {
  const bidVol = bids.reduce((acc, [, qty]) => acc + qty, 0);
  const askVol = asks.reduce((acc, [, qty]) => acc + qty, 0);
  const bestBid = bids[0]?.[0] ?? 0;
  const bestAsk = asks[0]?.[0] ?? 0;
  const mid = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid || bestAsk;
  const spreadPct = mid > 0 && bestBid > 0 && bestAsk > 0 ? ((bestAsk - bestBid) / mid) * 100 : 0;
  const total = bidVol + askVol;
  const imbalance = total > 0 ? (bidVol - askVol) / total : 0;

  return {
    bids: bids.slice(0, 12),
    asks: asks.slice(0, 12),
    bestBid,
    bestAsk,
    spreadPct,
    imbalance,
  };
}

export function detectRSIDivergence(
  candles: Candle[],
  rsiSeries: number[],
  lookback = 18,
): 'bullish' | 'bearish' | 'none' {
  const idx = candles.length - 1;
  if (idx < lookback + 4) return 'none';
  const curRsi = rsiSeries[idx];
  if (!Number.isFinite(curRsi)) return 'none';

  const start = idx - lookback;
  let prevLowIdx = -1;
  let prevHighIdx = -1;

  for (let i = start; i <= idx - 4; i++) {
    if (!Number.isFinite(rsiSeries[i])) continue;
    if (prevLowIdx === -1 || candles[i].low < candles[prevLowIdx].low) {
      prevLowIdx = i;
    }
    if (prevHighIdx === -1 || candles[i].high > candles[prevHighIdx].high) {
      prevHighIdx = i;
    }
  }

  if (
    prevLowIdx !== -1 &&
    candles[idx].low < candles[prevLowIdx].low * 0.998 &&
    curRsi > rsiSeries[prevLowIdx] + 2.5 &&
    curRsi < 46
  ) {
    return 'bullish';
  }

  if (
    prevHighIdx !== -1 &&
    candles[idx].high > candles[prevHighIdx].high * 1.002 &&
    curRsi < rsiSeries[prevHighIdx] - 2.5 &&
    curRsi > 54
  ) {
    return 'bearish';
  }

  return 'none';
}

/**
 * Визначає кількість цінових рядків FRVP:
 * - standard: 28 рядків (швидкий огляд)
 * - high: 56 рядків (підвищена точність POC/VA)
 * - atr_auto: адаптивно ~0.22 ATR на рядок (у межах 32..64)
 */
export function resolveFrvpBinCount(
  candles: Candle[],
  minLow: number,
  maxHigh: number,
  precisionMode: FrvpPrecisionMode = 'standard',
  explicitBins?: number,
  atrHint?: number,
): number {
  if (explicitBins !== undefined && Number.isFinite(explicitBins)) {
    return Math.max(12, Math.min(96, Math.round(explicitBins)));
  }
  if (precisionMode === 'high') return 56;
  if (precisionMode === 'atr_auto') {
    const span = maxHigh - minLow;
    let refAtr = atrHint && Number.isFinite(atrHint) && atrHint > 0 ? atrHint : 0;
    if (refAtr <= 0) {
      const tail = candles.slice(-14);
      const avgRange =
        tail.reduce((acc, c) => acc + Math.max(0, c.high - c.low), 0) / Math.max(1, tail.length);
      refAtr = avgRange;
    }
    if (refAtr > 0 && span > 0) {
      const stepTarget = refAtr * 0.22;
      const estimated = Math.round(span / stepTarget);
      return Math.max(32, Math.min(64, estimated));
    }
    return 48;
  }
  return 28;
}

/**
 * Профіль обсягу у фіксованому діапазоні свічок (FRVP): POC, VAH, VAL (70% Value Area).
 */
export function calcVolumeProfile(
  candles: Candle[],
  bins?: number,
  windowBars?: number,
  precisionMode: FrvpPrecisionMode = 'standard',
  atrHint?: number,
): VolumeProfileSummary | null {
  const slice =
    windowBars && windowBars > 0 && candles.length > windowBars
      ? candles.slice(-windowBars)
      : candles;
  if (slice.length < 10) return null;

  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of slice) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }

  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    return null;
  }

  const binCount = resolveFrvpBinCount(slice, minLow, maxHigh, precisionMode, bins, atrHint);
  const step = (maxHigh - minLow) / binCount;
  const vols = new Array<number>(binCount).fill(0);
  let totalVolume = 0;

  for (const c of slice) {
    const vol = Math.max(0, c.volume);
    if (vol === 0) continue;
    totalVolume += vol;

    const span = c.high - c.low;
    if (span <= 1e-12) {
      const idx = Math.min(binCount - 1, Math.max(0, Math.floor((c.close - minLow) / step)));
      vols[idx] += vol;
      continue;
    }

    const startBin = Math.min(binCount - 1, Math.max(0, Math.floor((c.low - minLow) / step)));
    const endBin = Math.min(binCount - 1, Math.max(0, Math.floor((c.high - minLow) / step)));
    if (startBin === endBin) {
      vols[startBin] += vol;
      continue;
    }

    for (let b = startBin; b <= endBin; b++) {
      const bLow = minLow + b * step;
      const bHigh = bLow + step;
      const overlap = Math.max(0, Math.min(c.high, bHigh) - Math.max(c.low, bLow));
      vols[b] += vol * (overlap / span);
    }
  }

  if (totalVolume <= 0) return null;

  let pocIdx = 0;
  for (let i = 1; i < binCount; i++) {
    if (vols[i] > vols[pocIdx]) pocIdx = i;
  }

  // Value Area: 70% загального обсягу, розширення від POC до сусідніх барів із більшим обсягом
  const targetVaVol = totalVolume * 0.7;
  let accVol = vols[pocIdx];
  let loIdx = pocIdx;
  let hiIdx = pocIdx;

  while (accVol < targetVaVol && (loIdx > 0 || hiIdx < binCount - 1)) {
    const downVol = loIdx > 0 ? vols[loIdx - 1] : -1;
    const upVol = hiIdx < binCount - 1 ? vols[hiIdx + 1] : -1;
    if (upVol >= downVol && hiIdx < binCount - 1) {
      hiIdx += 1;
      accVol += vols[hiIdx];
    } else if (loIdx > 0) {
      loIdx -= 1;
      accVol += vols[loIdx];
    } else {
      break;
    }
  }

  const buckets: VolumeProfileBucket[] = vols.map((v, i) => {
    const priceLow = minLow + i * step;
    const priceHigh = priceLow + step;
    return {
      priceLow,
      priceHigh,
      priceMid: (priceLow + priceHigh) / 2,
      volume: v,
      isInValueArea: i >= loIdx && i <= hiIdx,
    };
  });

  return {
    poc: buckets[pocIdx].priceMid,
    vah: buckets[hiIdx].priceHigh,
    val: buckets[loIdx].priceLow,
    totalVolume,
    windowBars: slice.length,
    precisionMode,
    binsCount: binCount,
    buckets,
  };
}

/**
 * Перетворює розрахунковий профіль у 32–48 контрастних візуальних смужок (~5–7px у SVG)
 * зі збереженням сумарного обсягу та привʼязкою до POC / Value Area.
 */
export function rebinVolumeProfileForChart(
  profile: VolumeProfileSummary,
  targetBars = 40,
): VolumeProfileBucket[] {
  const src = profile.buckets;
  if (src.length === 0) return [];
  const count = Math.max(32, Math.min(48, Math.round(targetBars)));
  if (src.length === count) return src;

  const minLow = src[0].priceLow;
  const maxHigh = src[src.length - 1].priceHigh;
  const totalSpan = maxHigh - minLow;
  if (totalSpan <= 0) return src;

  const step = totalSpan / count;
  const vols = new Array<number>(count).fill(0);

  for (const b of src) {
    const bSpan = b.priceHigh - b.priceLow;
    if (b.volume <= 0 || bSpan <= 0) continue;
    const startIdx = Math.min(count - 1, Math.max(0, Math.floor((b.priceLow - minLow) / step)));
    const endIdx = Math.min(count - 1, Math.max(0, Math.floor((b.priceHigh - 1e-12 - minLow) / step)));
    for (let j = startIdx; j <= endIdx; j++) {
      const tLow = minLow + j * step;
      const tHigh = tLow + step;
      const overlap = Math.max(0, Math.min(b.priceHigh, tHigh) - Math.max(b.priceLow, tLow));
      vols[j] += b.volume * (overlap / bSpan);
    }
  }

  return vols.map((v, i) => {
    const priceLow = minLow + i * step;
    const priceHigh = priceLow + step;
    const priceMid = (priceLow + priceHigh) / 2;
    return {
      priceLow,
      priceHigh,
      priceMid,
      volume: v,
      isInValueArea: priceMid >= profile.val && priceMid <= profile.vah,
    };
  });
}

export function calcReturns(candles: Candle[], maxBars = 64): number[] {
  if (candles.length < 3) return [];
  const start = Math.max(1, candles.length - maxBars);
  const returns: number[] = [];
  for (let i = start; i < candles.length; i++) {
    const prev = candles[i - 1].close;
    const cur = candles[i].close;
    returns.push(prev > 0 ? (cur - prev) / prev : 0);
  }
  return returns;
}

export function calcPearsonCorrelation(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 15) return null;
  const sliceA = a.slice(a.length - n);
  const sliceB = b.slice(b.length - n);

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += sliceA[i];
    sumB += sliceB[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = sliceA[i] - meanA;
    const db = sliceB[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }

  const denom = Math.sqrt(varA * varB);
  if (denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, cov / denom));
}

/**
 * Паралельний канал лінійної регресії (OLS) зі стандартним відхиленням залишків.
 * Використовується для оцінки напрямку тренду, медіани рівноваги (50%) і захисту
 * від входу в опір (верхня межа) або підтримку (нижня межа) каналу.
 */
export function calcLinearRegressionChannel(
  candles: Candle[],
  windowBars = 96,
  numStd = 2.0,
): PriceChannelInfo | null {
  const n = Math.min(candles.length, Math.max(30, Math.round(windowBars)));
  if (n < 30) return null;

  const slice = candles.slice(candles.length - n);
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;

  for (let i = 0; i < n; i++) {
    const y = slice[i].close;
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumX2 += i * i;
  }

  const denom = n * sumX2 - sumX * sumX;
  if (Math.abs(denom) < 1e-12) return null;

  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  const meanY = sumY / n;

  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const y = slice[i].close;
    const pred = intercept + slope * i;
    const resid = y - pred;
    ssRes += resid * resid;
    const dt = y - meanY;
    ssTot += dt * dt;
  }

  const stdDev = Math.sqrt(ssRes / n);
  const halfWidth = stdDev * numStd;
  const r2 = ssTot > 1e-12 ? Math.max(0, Math.min(1, 1 - ssRes / ssTot)) : 0;

  const startMid = intercept;
  const endMid = intercept + slope * (n - 1);
  const startUpper = startMid + halfWidth;
  const endUpper = endMid + halfWidth;
  const startLower = startMid - halfWidth;
  const endLower = endMid - halfWidth;

  const lastClose = slice[n - 1].close;
  const width = endUpper - endLower;
  const positionPct = width > 1e-9 ? ((lastClose - endLower) / width) * 100 : 50;
  const channelWidthPct = endMid > 1e-9 ? (width / endMid) * 100 : 0;
  const slopePctPerBar = meanY > 1e-9 ? (slope / meanY) * 100 : 0;
  const totalMovePct = slopePctPerBar * n;

  let trend: PriceChannelTrend = 'flat';
  if (totalMovePct >= 1.0 && r2 >= 0.25) trend = 'ascending';
  else if (totalMovePct <= -1.0 && r2 >= 0.25) trend = 'descending';

  const trendLabel =
    trend === 'ascending'
      ? 'Висхідний канал'
      : trend === 'descending'
        ? 'Низхідний канал'
        : 'Боковий канал';

  const posRounded = Math.round(positionPct);
  const zoneText =
    posRounded <= 15
      ? 'біля нижньої підтримки'
      : posRounded >= 85
        ? 'біля верхнього опору'
        : posRounded >= 40 && posRounded <= 60
          ? 'біля медіани (50%)'
          : posRounded < 40
            ? 'нижня половина каналу'
            : 'верхня половина каналу';

  return {
    windowBars: n,
    startIndexOffset: candles.length - n,
    endIndexOffset: candles.length - 1,
    startUpper,
    endUpper,
    startMid,
    endMid,
    startLower,
    endLower,
    upper: endUpper,
    midline: endMid,
    lower: endLower,
    slopePctPerBar: Number(slopePctPerBar.toFixed(4)),
    r2: Number(r2.toFixed(2)),
    trend,
    positionPct: posRounded,
    channelWidthPct: Number(channelWidthPct.toFixed(2)),
    labelUk: `${trendLabel} (R² ${r2.toFixed(2)})`,
    summaryUk: `${trendLabel} · ${zoneText} (${posRounded}%), якість R² ${r2.toFixed(2)}.`,
  };
}

export function recalcChannelPosition(
  channel: PriceChannelInfo,
  livePrice: number,
): PriceChannelInfo {
  if (!Number.isFinite(livePrice) || livePrice <= 0) return channel;
  const width = channel.upper - channel.lower;
  if (width <= 1e-9) return channel;
  const posRounded = Math.round(((livePrice - channel.lower) / width) * 100);
  if (posRounded === channel.positionPct) return channel;
  const trendLabel =
    channel.trend === 'ascending'
      ? 'Висхідний канал'
      : channel.trend === 'descending'
        ? 'Низхідний канал'
        : 'Боковий канал';
  const zoneText =
    posRounded <= 15
      ? 'біля нижньої підтримки'
      : posRounded >= 85
        ? 'біля верхнього опору'
        : posRounded >= 40 && posRounded <= 60
          ? 'біля медіани (50%)'
          : posRounded < 40
            ? 'нижня половина каналу'
            : 'верхня половина каналу';
  return {
    ...channel,
    positionPct: posRounded,
    summaryUk: `${trendLabel} · ${zoneText} (${posRounded}%), якість R² ${channel.r2.toFixed(2)}.`,
  };
}

/**
 * Ключові рівні ліквідності:
 * - PDH / PDL: максимум та мінімум попереднього UTC-дня (або попередніх 24 годин на короткій вибірці);
 * - PWH / PWL: максимум та мінімум попереднього тижня (якщо історія охоплює ≥ 7 днів);
 * - Swing High / Swing Low: структурний діапазон останніх барів без останніх 2 свічок.
 */
export function calcLiquidityLevels(
  candles: Candle[],
  _timeframe?: Timeframe,
): LiquidityLevelsInfo | null {
  if (candles.length < 12) return null;

  const DAY_MS = 86_400_000;
  const WEEK_MS = 7 * DAY_MS;
  const last = candles[candles.length - 1];
  const curDayKey = Math.floor(last.openTime / DAY_MS);
  // 1970-01-01 був четвер, зсув +3 дні вирівнює UTC-тиждень з понеділка
  const curWeekKey = Math.floor((last.openTime + 3 * DAY_MS) / WEEK_MS);

  const prevDayBars = candles.filter((c) => Math.floor(c.openTime / DAY_MS) === curDayKey - 1);
  let pdh: number | null = null;
  let pdl: number | null = null;
  let pdhSource: LiquidityLevelsInfo['pdhSource'] = 'none';

  if (prevDayBars.length >= 2) {
    pdh = Math.max(...prevDayBars.map((c) => c.high));
    pdl = Math.min(...prevDayBars.map((c) => c.low));
    pdhSource = 'prev_utc_day';
  } else {
    const rollingPrev = candles.filter(
      (c) => c.openTime >= last.openTime - 32 * 3_600_000 && c.openTime <= last.openTime - 8 * 3_600_000,
    );
    if (rollingPrev.length >= 6) {
      pdh = Math.max(...rollingPrev.map((c) => c.high));
      pdl = Math.min(...rollingPrev.map((c) => c.low));
      pdhSource = 'rolling_24h';
    }
  }

  const prevWeekBars = candles.filter(
    (c) => Math.floor((c.openTime + 3 * DAY_MS) / WEEK_MS) === curWeekKey - 1,
  );
  let pwh: number | null = null;
  let pwl: number | null = null;
  if (prevWeekBars.length >= 6) {
    pwh = Math.max(...prevWeekBars.map((c) => c.high));
    pwl = Math.min(...prevWeekBars.map((c) => c.low));
  }

  const swingEnd = Math.max(8, candles.length - 2);
  const swingStart = Math.max(0, swingEnd - 48);
  const swingSlice = candles.slice(swingStart, swingEnd);
  const swingHigh = Math.max(...swingSlice.map((c) => c.high));
  const swingLow = Math.min(...swingSlice.map((c) => c.low));

  const recent8 = candles.slice(-8);
  const sweptPdhRecently =
    pdh !== null && recent8.some((c) => c.high > pdh!) && last.close <= pdh;
  const sweptPdlRecently =
    pdl !== null && recent8.some((c) => c.low < pdl!) && last.close >= pdl;

  const parts: string[] = [];
  if (pdh !== null && pdl !== null) {
    parts.push(`PDH ${pdh.toFixed(2)} / PDL ${pdl.toFixed(2)}`);
  }
  if (pwh !== null && pwl !== null) {
    parts.push(`PWH ${pwh.toFixed(2)} / PWL ${pwl.toFixed(2)}`);
  }
  parts.push(`Swing ${swingLow.toFixed(2)}–${swingHigh.toFixed(2)}`);
  if (sweptPdhRecently) parts.push('Зафіксовано зняття PDH із поверненням під рівень.');
  if (sweptPdlRecently) parts.push('Зафіксовано зняття PDL із поверненням над рівень.');

  return {
    pdh,
    pdl,
    pwh,
    pwl,
    swingHigh,
    swingLow,
    pdhSource,
    sweptPdhRecently,
    sweptPdlRecently,
    summaryUk: parts.join(' · '),
  };
}
