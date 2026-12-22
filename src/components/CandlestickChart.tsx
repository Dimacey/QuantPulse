import { useEffect, useMemo, useState } from 'react';
import { calcEMA, calcVolumeProfile, rebinVolumeProfileForChart } from '../utils/indicators';
import { STORAGE_KEYS, formatPrice } from '../utils/clientApi';
import { isGridLabelClear, layoutAxisBadges } from '../utils/liveTicker';
import type { Candle, FrvpPrecisionMode, SignalAnalysis } from '../utils/types';

interface CandlestickChartProps {
  candles: Candle[];
  analysis: SignalAnalysis;
  frvpPrecision?: FrvpPrecisionMode;
}

type FrvpMode = 'auto' | '80' | '160' | 'off';

export function CandlestickChart({
  candles,
  analysis,
  frvpPrecision = 'standard',
}: CandlestickChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [frvpMode, setFrvpMode] = useState<FrvpMode>('auto');
  const [showChannel, setShowChannel] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.SHOW_CHANNEL) !== 'false';
    } catch {
      return true;
    }
  });
  const [showLiquidityLevels, setShowLiquidityLevels] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.SHOW_LIQUIDITY_LEVELS) !== 'false';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.SHOW_CHANNEL, showChannel ? 'true' : 'false');
    } catch {
      // ігноруємо
    }
  }, [showChannel]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.SHOW_LIQUIDITY_LEVELS, showLiquidityLevels ? 'true' : 'false');
    } catch {
      // ігноруємо
    }
  }, [showLiquidityLevels]);

  const visibleCount = Math.min(84, candles.length);
  const startOffset = Math.max(0, candles.length - visibleCount);

  const chartData = useMemo(() => {
    const closes = candles.map((c) => c.close);
    const ema20All = calcEMA(closes, 20);
    const ema50All = calcEMA(closes, 50);

    const slice = candles.slice(startOffset);
    const ema20 = ema20All.slice(startOffset);
    const ema50 = ema50All.slice(startOffset);

    if (slice.length === 0) {
      return null;
    }

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    let maxVol = 0;

    for (let i = 0; i < slice.length; i++) {
      minPrice = Math.min(minPrice, slice[i].low);
      maxPrice = Math.max(maxPrice, slice[i].high);
      if (Number.isFinite(ema20[i])) {
        minPrice = Math.min(minPrice, ema20[i]);
        maxPrice = Math.max(maxPrice, ema20[i]);
      }
      if (Number.isFinite(ema50[i])) {
        minPrice = Math.min(minPrice, ema50[i]);
        maxPrice = Math.max(maxPrice, ema50[i]);
      }
      maxVol = Math.max(maxVol, slice[i].volume);
    }

    const volumeProfile =
      frvpMode === 'off'
        ? null
        : frvpMode === 'auto' && analysis.volumeProfile?.buckets?.length
          ? analysis.volumeProfile
          : calcVolumeProfile(
              candles,
              undefined,
              frvpMode === '80' ? 80 : frvpMode === '160' ? 160 : candles.length,
              frvpPrecision,
              analysis.atr,
            );

    const visualProfileBuckets = volumeProfile ? rebinVolumeProfileForChart(volumeProfile, 40) : [];

    if (volumeProfile) {
      minPrice = Math.min(minPrice, volumeProfile.val);
      maxPrice = Math.max(maxPrice, volumeProfile.vah);
    }

    if (Number.isFinite(analysis.price) && analysis.price > 0) {
      minPrice = Math.min(minPrice, analysis.price);
      maxPrice = Math.max(maxPrice, analysis.price);
    }

    if (analysis.direction !== 'NEUTRAL') {
      minPrice = Math.min(minPrice, analysis.stopLoss, analysis.takeProfit2);
      maxPrice = Math.max(maxPrice, analysis.stopLoss, analysis.takeProfit2);
    }

    const ch =
      showChannel && analysis.priceChannel && analysis.priceChannel.r2 >= 0.3
        ? analysis.priceChannel
        : null;
    let channelVis: {
      x1Idx: number;
      x2Idx: number;
      u1: number;
      u2: number;
      m1: number;
      m2: number;
      l1: number;
      l2: number;
    } | null = null;

    if (ch && ch.windowBars >= 2) {
      const chEndRef = ch.endIndexOffset ?? ch.startIndexOffset + ch.windowBars - 1;
      const spanBars = Math.max(1, chEndRef - ch.startIndexOffset);
      const slopePerBar = (ch.endMid - ch.startMid) / spanBars;
      const halfWidth = (ch.endUpper - ch.endLower) / 2;
      const chStartGlobal = ch.startIndexOffset;
      const visStartGlobal = Math.max(startOffset, chStartGlobal);
      const visEndGlobal = candles.length - 1;
      if (visEndGlobal > visStartGlobal) {
        const m1 = ch.startMid + slopePerBar * (visStartGlobal - chStartGlobal);
        const m2 = ch.startMid + slopePerBar * (visEndGlobal - chStartGlobal);
        channelVis = {
          x1Idx: visStartGlobal - startOffset,
          x2Idx: visEndGlobal - startOffset,
          u1: m1 + halfWidth,
          u2: m2 + halfWidth,
          m1,
          m2,
          l1: m1 - halfWidth,
          l2: m2 - halfWidth,
        };
        minPrice = Math.min(minPrice, channelVis.l1, channelVis.l2);
        maxPrice = Math.max(maxPrice, channelVis.u1, channelVis.u2);
      }
    }

    if (showLiquidityLevels && analysis.liquidityLevels) {
      if (analysis.liquidityLevels.pdh !== null) {
        minPrice = Math.min(minPrice, analysis.liquidityLevels.pdh);
        maxPrice = Math.max(maxPrice, analysis.liquidityLevels.pdh);
      }
      if (analysis.liquidityLevels.pdl !== null) {
        minPrice = Math.min(minPrice, analysis.liquidityLevels.pdl);
        maxPrice = Math.max(maxPrice, analysis.liquidityLevels.pdl);
      }
    }

    const pad = (maxPrice - minPrice) * 0.08 || maxPrice * 0.01;
    minPrice -= pad;
    maxPrice += pad;

    return {
      slice,
      ema20,
      ema50,
      minPrice,
      maxPrice,
      maxVol: maxVol || 1,
      volumeProfile,
      visualProfileBuckets,
      channelVis,
    };
  }, [
    candles,
    startOffset,
    frvpMode,
    frvpPrecision,
    showChannel,
    showLiquidityLevels,
    analysis.atr,
    analysis.price,
    analysis.volumeProfile,
    analysis.priceChannel,
    analysis.liquidityLevels,
    analysis.direction,
    analysis.stopLoss,
    analysis.takeProfit2,
  ]);

  if (!chartData) {
    return (
      <div className="h-72 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
        Завантаження свічкового графіка...
      </div>
    );
  }

  const W = 880;
  const H = 340;
  const padL = 12;
  const padR = 116;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const priceH = 235;
  const volTop = padT + priceH + 14;
  const volH = H - volTop - padB;

  const {
    slice,
    ema20,
    ema50,
    minPrice,
    maxPrice,
    maxVol,
    volumeProfile,
    visualProfileBuckets,
    channelVis,
  } = chartData;
  const maxProfileVol =
    visualProfileBuckets.length > 0
      ? Math.max(...visualProfileBuckets.map((b) => b.volume), 1e-9)
      : 1;
  const frvpMaxWidth = plotW * 0.22;
  const visualPocIdx =
    volumeProfile && visualProfileBuckets.length > 0
      ? visualProfileBuckets.reduce(
          (bestIdx, b, i, arr) =>
            Math.abs(b.priceMid - volumeProfile.poc) <
            Math.abs(arr[bestIdx].priceMid - volumeProfile.poc)
              ? i
              : bestIdx,
          0,
        )
      : -1;
  const priceSpan = maxPrice - minPrice || 1;
  const yOf = (p: number) => padT + ((maxPrice - p) / priceSpan) * priceH;
  const stepX = plotW / slice.length;
  const candleW = Math.max(3, Math.min(8, stepX * 0.65));

  const buildLinePath = (series: number[]) => {
    let d = '';
    for (let i = 0; i < series.length; i++) {
      if (!Number.isFinite(series[i])) continue;
      const x = padL + i * stepX + stepX / 2;
      const y = yOf(series[i]);
      d += d === '' ? `M ${x.toFixed(1)} ${y.toFixed(1)}` : ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
    }
    return d;
  };

  const ema20Path = buildLinePath(ema20);
  const ema50Path = buildLinePath(ema50);

  const gridLevels = [0, 0.25, 0.5, 0.75, 1].map((t) => minPrice + t * priceSpan);
  const hovered = hoverIdx !== null && slice[hoverIdx] ? slice[hoverIdx] : slice[slice.length - 1];

  const lastSliceBar = slice[slice.length - 1];
  const liveBullish = lastSliceBar ? analysis.price >= lastSliceBar.open : true;
  const livePriceColor = liveBullish ? '#059669' : '#E11D48';
  const liveLineColor = liveBullish ? '#10B981' : '#F43F5E';

  interface AxisLevelDescriptor {
    id: string;
    label: string;
    price: number;
    color: string;
    lineColor: string;
    isLive?: boolean;
  }

  const rawLevels: AxisLevelDescriptor[] = [];
  if (analysis.direction !== 'NEUTRAL') {
    rawLevels.push(
      { id: 'tp2', label: `TP2 ${formatPrice(analysis.takeProfit2)}`, price: analysis.takeProfit2, color: '#10B981', lineColor: '#10B981' },
      { id: 'tp1', label: `TP1 ${formatPrice(analysis.takeProfit1)}`, price: analysis.takeProfit1, color: '#34D399', lineColor: '#34D399' },
      { id: 'entry', label: `Вхід ${formatPrice(analysis.entryPrice)}`, price: analysis.entryPrice, color: '#38BDF8', lineColor: '#38BDF8' },
      { id: 'sl', label: `SL ${formatPrice(analysis.stopLoss)}`, price: analysis.stopLoss, color: '#EF4444', lineColor: '#EF4444' },
    );
  }
  if (Number.isFinite(analysis.price) && analysis.price > 0) {
    rawLevels.push({
      id: 'live',
      label: formatPrice(analysis.price),
      price: analysis.price,
      color: livePriceColor,
      lineColor: liveLineColor,
      isLive: true,
    });
  }

  const laidOutBadges = layoutAxisBadges(
    rawLevels
      .filter((lv) => {
        const y = yOf(lv.price);
        return y >= padT - 4 && y <= padT + priceH + 4;
      })
      .map((lv) => ({
        id: lv.id,
        targetY: yOf(lv.price),
        priority: lv.isLive ? 10 : 1,
      })),
    padT + 9,
    padT + priceH - 9,
    19,
  );
  const badgeById = new Map(laidOutBadges.map((b) => [b.id, b]));
  const levelLines = rawLevels
    .map((lv) => {
      const pos = badgeById.get(lv.id);
      return pos ? { ...lv, lineY: pos.lineY, badgeY: pos.badgeY } : null;
    })
    .filter((x): x is AxisLevelDescriptor & { lineY: number; badgeY: number } => x !== null);

  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 text-xs text-slate-600 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
          <span>В: {formatPrice(hovered.open)}</span>
          <span>Мін: {formatPrice(hovered.low)}</span>
          <span>Макс: {formatPrice(hovered.high)}</span>
          <span>З: {formatPrice(hovered.close)}</span>
          <span>Обс: {hovered.volume.toLocaleString('uk-UA', { maximumFractionDigits: 1 })}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 bg-sky-400 inline-block" />
            EMA 20
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 bg-amber-400 inline-block" />
            EMA 50
          </span>
          <div className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-950 p-0.5">
            <span className="px-1.5 text-[11px] text-slate-500">FRVP:</span>
            {(
              [
                { id: 'auto', label: 'Авто' },
                { id: '80', label: '80' },
                { id: '160', label: '160' },
                { id: 'off', label: 'Вимк' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFrvpMode(opt.id)}
                className={`px-1.5 py-0.5 rounded text-[11px] font-medium transition-colors ${
                  frvpMode === opt.id
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setShowChannel((prev) => !prev)}
            className={`px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors ${
              showChannel
                ? analysis.priceChannel && analysis.priceChannel.r2 < 0.3
                  ? 'border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-900 text-slate-500'
                  : 'border-blue-500/60 bg-blue-500/15 text-blue-600 dark:text-blue-400'
                : 'border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-950 text-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
            title="Показати або приховати паралельний канал лінійної регресії (відображається при R² ≥ 0.30)"
          >
            {showChannel
              ? analysis.priceChannel && analysis.priceChannel.r2 < 0.3
                ? 'Канал: слабкий R²'
                : 'Канал: Увімк'
              : 'Канал: Вимк'}
          </button>
          <button
            type="button"
            onClick={() => setShowLiquidityLevels((prev) => !prev)}
            className={`px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors ${
              showLiquidityLevels
                ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-600 dark:text-cyan-400'
                : 'border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-950 text-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
            title="Показати або приховати ключові рівні ліквідності попереднього дня (PDH / PDL)"
          >
            {showLiquidityLevels ? 'PDH/PDL: Увімк' : 'PDH/PDL: Вимк'}
          </button>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto select-none rounded-lg bg-slate-50 dark:bg-[#080D18] border border-slate-200 dark:border-slate-800/80"
        onMouseLeave={() => setHoverIdx(null)}
        role="img"
        aria-label={`Свічковий графік ${analysis.symbol}`}
      >
        {/* Паралельний канал ціни (лінійна регресія OLS + медіана) */}
        {channelVis && (() => {
          const x1 = padL + channelVis.x1Idx * stepX + stepX / 2;
          const x2 = padL + channelVis.x2Idx * stepX + stepX / 2;
          const yU1 = yOf(channelVis.u1);
          const yU2 = yOf(channelVis.u2);
          const yM1 = yOf(channelVis.m1);
          const yM2 = yOf(channelVis.m2);
          const yL1 = yOf(channelVis.l1);
          const yL2 = yOf(channelVis.l2);
          return (
            <g pointerEvents="none">
              <polygon
                points={`${x1.toFixed(1)},${yU1.toFixed(1)} ${x2.toFixed(1)},${yU2.toFixed(1)} ${x2.toFixed(1)},${yL2.toFixed(1)} ${x1.toFixed(1)},${yL1.toFixed(1)}`}
                fill="#3B82F6"
                opacity="0.06"
              />
              <line
                x1={x1}
                y1={yU1}
                x2={x2}
                y2={yU2}
                stroke="#3B82F6"
                strokeWidth="1.2"
                opacity="0.7"
              />
              <line
                x1={x1}
                y1={yM1}
                x2={x2}
                y2={yM2}
                stroke="#A78BFA"
                strokeWidth="1.15"
                strokeDasharray="5 4"
                opacity="0.82"
              />
              <line
                x1={x1}
                y1={yL1}
                x2={x2}
                y2={yL2}
                stroke="#3B82F6"
                strokeWidth="1.2"
                opacity="0.7"
              />
            </g>
          );
        })()}

        {/* Горизонтальний профіль обсягу FRVP (32–48 контрастних смужок справа в зоні графіка) */}
        {volumeProfile && (
          <g opacity="0.95">
            {visualProfileBuckets.map((b, i) => {
              const yTop = yOf(b.priceHigh);
              const yBot = yOf(b.priceLow);
              const h = Math.max(2, yBot - yTop - 1);
              if (yBot < padT || yTop > padT + priceH) return null;
              const barW = Math.max(3, (b.volume / maxProfileVol) * frvpMaxWidth);
              const isPoc = i === visualPocIdx;
              return (
                <rect
                  key={i}
                  x={W - padR - barW}
                  y={Math.max(padT, yTop)}
                  width={barW}
                  height={h}
                  fill={isPoc ? '#F59E0B' : b.isInValueArea ? '#38BDF8' : '#64748B'}
                  opacity={isPoc ? 0.72 : b.isInValueArea ? 0.36 : 0.2}
                  rx="1"
                />
              );
            })}
            {[
              { label: 'VAH', price: volumeProfile.vah, color: '#38BDF8', dash: '2 3' },
              { label: 'POC', price: volumeProfile.poc, color: '#F59E0B', dash: '4 2' },
              { label: 'VAL', price: volumeProfile.val, color: '#38BDF8', dash: '2 3' },
            ].map((lvl) => {
              const y = yOf(lvl.price);
              if (y < padT || y > padT + priceH) return null;
              return (
                <line
                  key={lvl.label}
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke={lvl.color}
                  strokeWidth={lvl.label === 'POC' ? '1.3' : '0.9'}
                  strokeDasharray={lvl.dash}
                  opacity="0.7"
                />
              );
            })}
          </g>
        )}

        {/* Горизонтальна сітка цін */}
        {gridLevels.map((lvl, idx) => {
          const y = yOf(lvl);
          const showAxisText = isGridLabelClear(y, levelLines, 16);
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke="currentColor"
                className="text-slate-200 dark:text-slate-800/70"
                strokeDasharray="3 4"
              />
              {showAxisText && (
                <text
                  x={W - padR + 8}
                  y={y + 4}
                  fontSize="10"
                  className="fill-slate-500 dark:fill-slate-400 font-mono"
                >
                  {formatPrice(lvl)}
                </text>
              )}
            </g>
          );
        })}

        {/* Рівні ліквідності PDH / PDL */}
        {showLiquidityLevels && analysis.liquidityLevels && (
          <g pointerEvents="none">
            {[
              analysis.liquidityLevels.pdh !== null
                ? { label: 'PDH', price: analysis.liquidityLevels.pdh, color: '#06B6D4' }
                : null,
              analysis.liquidityLevels.pdl !== null
                ? { label: 'PDL', price: analysis.liquidityLevels.pdl, color: '#06B6D4' }
                : null,
            ]
              .filter((x): x is { label: string; price: number; color: string } => x !== null)
              .map((lvl) => {
                const y = yOf(lvl.price);
                if (y < padT || y > padT + priceH) return null;
                return (
                  <g key={lvl.label}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={W - padR}
                      y2={y}
                      stroke={lvl.color}
                      strokeWidth="1.05"
                      strokeDasharray="6 3"
                      opacity="0.72"
                    />
                    <rect
                      x={W - padR - 114}
                      y={y - 14}
                      width="108"
                      height="13"
                      rx="3"
                      fill="#0B111E"
                      fillOpacity="0.82"
                    />
                    <text
                      x={W - padR - 9}
                      y={y - 4.5}
                      fontSize="9"
                      fontWeight="600"
                      textAnchor="end"
                      fill={lvl.color}
                      className="font-mono"
                    >
                      {lvl.label} {formatPrice(lvl.price)}
                    </text>
                  </g>
                );
              })}
          </g>
        )}

        {/* Рівні сигналу (SL / Вхід / TP1 / TP2) та рухома лінія поточної ціни */}
        {levelLines.map((lv) => (
          <g key={lv.id}>
            <line
              x1={padL}
              y1={lv.lineY}
              x2={W - padR}
              y2={lv.lineY}
              stroke={lv.lineColor}
              strokeWidth={lv.isLive ? '1.35' : '1.1'}
              strokeDasharray={lv.isLive ? '2 3' : '5 4'}
              opacity={lv.isLive ? '0.95' : '0.8'}
            />
            <rect
              x={W - padR + 4}
              y={lv.badgeY - 8.5}
              width={padR - 8}
              height={17}
              rx={4}
              fill={lv.isLive ? lv.color : '#0B111E'}
              stroke={lv.isLive ? '#FFFFFF' : lv.color}
              strokeOpacity={lv.isLive ? 0.35 : 1}
              strokeWidth="1"
            />
            <text
              x={W - padR + (padR - 8) / 2 + 4}
              y={lv.badgeY + 3}
              fontSize={lv.isLive ? '9.5' : '8.7'}
              fontWeight={lv.isLive ? '700' : '600'}
              textAnchor="middle"
              fill={lv.isLive ? '#FFFFFF' : lv.color}
              className="font-mono"
            >
              {lv.label}
            </text>
          </g>
        ))}

        {/* Свічки та обсяг */}
        {slice.map((c, i) => {
          const cx = padL + i * stepX + stepX / 2;
          const isBull = c.close >= c.open;
          const color = isBull ? '#10B981' : '#EF4444';
          const bodyTop = yOf(Math.max(c.open, c.close));
          const bodyBot = yOf(Math.min(c.open, c.close));
          const bodyHeight = Math.max(1.5, bodyBot - bodyTop);
          const vH = (c.volume / maxVol) * volH;

          return (
            <g key={c.openTime}>
              <line
                x1={cx}
                y1={yOf(c.high)}
                x2={cx}
                y2={yOf(c.low)}
                stroke={color}
                strokeWidth="1.2"
              />
              <rect
                x={cx - candleW / 2}
                y={bodyTop}
                width={candleW}
                height={bodyHeight}
                fill={color}
                rx="0.8"
              />
              <rect
                x={cx - candleW / 2}
                y={volTop + volH - vH}
                width={candleW}
                height={Math.max(1, vH)}
                fill={color}
                opacity="0.35"
              />
              <rect
                x={padL + i * stepX}
                y={padT}
                width={stepX}
                height={H - padT - padB}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
              />
            </g>
          );
        })}

        {/* Лінії EMA */}
        {ema50Path && (
          <path d={ema50Path} fill="none" stroke="#F59E0B" strokeWidth="1.4" opacity="0.9" />
        )}
        {ema20Path && (
          <path d={ema20Path} fill="none" stroke="#38BDF8" strokeWidth="1.6" opacity="0.95" />
        )}

        {/* Підписи рівнів FRVP поверх свічок і EMA */}
        {volumeProfile && (
          <g pointerEvents="none">
            {[
              { label: 'VAH', price: volumeProfile.vah, color: '#38BDF8' },
              { label: 'POC', price: volumeProfile.poc, color: '#F59E0B' },
              { label: 'VAL', price: volumeProfile.val, color: '#38BDF8' },
            ].map((lvl) => {
              const y = yOf(lvl.price);
              if (y < padT + 6 || y > padT + priceH - 2) return null;
              const labelText = `${lvl.label} ${formatPrice(lvl.price)}`;
              const pillW = Math.max(66, labelText.length * 5.6 + 10);
              return (
                <g key={lvl.label}>
                  <rect
                    x={padL + 4}
                    y={y - 13}
                    width={pillW}
                    height={13}
                    rx={3}
                    fill="#0B111E"
                    opacity="0.88"
                  />
                  <text
                    x={padL + 9}
                    y={y - 3.5}
                    fontSize="9"
                    fontWeight="600"
                    fill={lvl.color}
                    className="font-mono"
                  >
                    {labelText}
                  </text>
                </g>
              );
            })}
          </g>
        )}

        {/* Вертикальна напрямна наведення */}
        {hoverIdx !== null && slice[hoverIdx] && (
          <line
            x1={padL + hoverIdx * stepX + stepX / 2}
            y1={padT}
            x2={padL + hoverIdx * stepX + stepX / 2}
            y2={H - padB}
            stroke="#94A3B8"
            strokeWidth="1"
            strokeDasharray="3 3"
            pointerEvents="none"
          />
        )}

        {/* Часові підписи */}
        {[0, Math.floor(slice.length / 2), slice.length - 1].map((idx) => {
          const item = slice[idx];
          if (!item) return null;
          const x = padL + idx * stepX + stepX / 2;
          const label = new Date(item.openTime).toLocaleTimeString('uk-UA', {
            hour: '2-digit',
            minute: '2-digit',
          });
          return (
            <text
              key={idx}
              x={x}
              y={H - 8}
              fontSize="10"
              textAnchor={idx === 0 ? 'start' : idx === slice.length - 1 ? 'end' : 'middle'}
              className="fill-slate-500 dark:fill-slate-500 font-mono"
            >
              {label}
            </text>
          );
        })}
      </svg>
    </div>
  );
}
