import { analyzeConfluence } from './confluenceEngine';
import { calcATR } from './indicators';
import {
  applyEarlyBreakevenOnBarClose,
  assessSignalCorrelation,
  calcLiquidationPrice,
  calcPositionSize,
  evaluateKillSwitch,
  evaluatePositionTick,
  getFeeRate,
  openPaperPosition,
  sanitizeStrategyGeometry,
} from './paperTrading';
import type {
  BacktestOptimizationRow,
  BacktestResult,
  BotConfig,
  Candle,
  ClosedPaperTrade,
  MarketMode,
  PaperPosition,
  PortfolioBacktestResult,
  PortfolioState,
  SignalAnalysis,
  Timeframe,
  TradeOrderOverride,
} from './types';

export function runWalkForwardBacktest(params: {
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  candles: Candle[];
  higherCandles?: Candle[];
  config: BotConfig;
  initialCapitalUsdt?: number;
}): BacktestResult {
  const {
    symbol,
    marketMode,
    timeframe,
    candles,
    higherCandles,
    config: rawConfig,
    initialCapitalUsdt = 10_000,
  } = params;
  const geom = sanitizeStrategyGeometry(rawConfig);
  const config: BotConfig = { ...rawConfig, ...geom };

  const warmup = Math.min(120, Math.floor(candles.length * 0.25));
  let equity = initialCapitalUsdt;
  let peakEquity = initialCapitalUsdt;
  let maxDrawdownPct = 0;
  let activePos: PaperPosition | null = null;
  let lastSignalTs: number | undefined;
  const trades: ClosedPaperTrade[] = [];
  const equityCurve: { time: number; equity: number }[] = [];

  if (candles.length <= warmup + 5) {
    return {
      symbol,
      marketMode,
      timeframe,
      barsTested: 0,
      higherTfBarsTested: higherCandles?.length ?? 0,
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      winRatePct: 0,
      profitFactor: 0,
      netProfitUsdt: 0,
      netReturnPct: 0,
      maxDrawdownPct: 0,
      expectancyUsdt: 0,
      sharpeProxy: 0,
      equityCurve: [],
      trades: [],
    };
  }

  const feeRate = getFeeRate(marketMode, config.bnbFeeDiscount);
  const atrSeries = calcATR(candles, 14);
  const sortedHtf = higherCandles
    ? [...higherCandles].sort((a, b) => a.openTime - b.openTime)
    : [];
  let htfEndIdx = 0;

  for (let i = warmup; i < candles.length; i++) {
    const bar = candles[i];
    const barAtr = Number.isFinite(atrSeries[i]) ? atrSeries[i] : 0;

    while (htfEndIdx < sortedHtf.length && sortedHtf[htfEndIdx].closeTime <= bar.closeTime) {
      htfEndIdx += 1;
    }

    // 1. Оновлення активної позиції по поточній свічці (без зазирання в майбутнє)
    if (activePos) {
      const tickRes = evaluatePositionTick(
        activePos,
        bar.high,
        bar.low,
        config,
        bar.closeTime,
        barAtr,
      );
      if (tickRes.closedTrades.length > 0) {
        for (const closed of tickRes.closedTrades) {
          trades.push(closed);
          equity = Math.max(0, equity + closed.netPnlUsdt);
        }
      }
      activePos = tickRes.updatedPos
        ? applyEarlyBreakevenOnBarClose(tickRes.updatedPos, bar.close, config, bar.closeTime).updatedPos
        : null;
    }

    // 2. Пошук нового сигналу, якщо позиція не відкрита
    if (!activePos && equity > 50) {
      const slice = candles.slice(Math.max(0, i - 180), i + 1);
      const htfSlice =
        htfEndIdx >= 60 ? sortedHtf.slice(Math.max(0, htfEndIdx - 140), htfEndIdx) : undefined;

      const analysis = analyzeConfluence({
        symbol,
        marketMode,
        timeframe,
        candles: slice,
        higherCandles: htfSlice,
        dataSource: 'offline_sim',
        minConfidence: config.minConfidence,
        lastSignalTimestamp: lastSignalTs,
        cooldownMinutes: config.cooldownMinutes,
        useClosedCandle: false,
        frvpPrecision: config.frvpPrecision ?? 'standard',
        antiManipulationEnabled: config.antiManipulationEnabled !== false,
        mtfStrictGate: config.mtfStrictGate === true,
        slAtrMult: config.slAtrMult,
        tp1AtrMult: config.tp1AtrMult,
        tp2AtrMult: config.tp2AtrMult,
      });

      const canEnter =
        (analysis.lifecycle === 'CONFIRMED_LONG' ||
          (analysis.lifecycle === 'CONFIRMED_SHORT' && marketMode === 'futures')) &&
        analysis.direction !== 'NEUTRAL';

      if (canEnter) {
        const dir = analysis.direction === 'SHORT' ? 'SHORT' : 'LONG';
        const slippage = 0.0004;
        const entry =
          dir === 'LONG' ? bar.close * (1 + slippage) : bar.close * (1 - slippage);
        const leverage = marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, config.leverage));
        const fixedMargin =
          config.positionSizingMode === 'fixed_margin'
            ? (config.fixedMarginUsdt ?? 500)
            : undefined;
        const maxMarginShare =
          config.maxMarginSharePct !== undefined ? config.maxMarginSharePct / 100 : 0.35;

        const sizing = calcPositionSize({
          equityUsdt: equity,
          riskPct: config.riskPerTradePct,
          entryPrice: entry,
          stopLoss: analysis.stopLoss,
          leverage,
          marketMode,
          maxMarginShare,
          fixedMarginUsdt: fixedMargin,
        });

        const entryFee = sizing.notionalUsdt * feeRate;
        if (sizing.marginUsdt >= 10 && sizing.marginUsdt + entryFee <= equity) {
          lastSignalTs = bar.closeTime;
          activePos = {
            id: `bt_${i}`,
            symbol,
            timeframe,
            marketMode,
            direction: dir,
            entryPrice: entry,
            quantity: sizing.quantity,
            notionalUsdt: sizing.notionalUsdt,
            marginUsdt: sizing.marginUsdt,
            leverage,
            stopLoss: analysis.stopLoss,
            initialStopLoss: analysis.stopLoss,
            takeProfit1: analysis.takeProfit1,
            takeProfit2: analysis.takeProfit2,
            liquidationPrice:
              marketMode === 'futures' ? calcLiquidationPrice(entry, leverage, dir) : null,
            tp1Hit: false,
            breakevenActive: false,
            trailingActive: false,
            entryFeeUsdt: entryFee,
            openedAt: bar.closeTime,
            lastEvaluatedAt: bar.closeTime,
            highestPriceSeen: entry,
            lowestPriceSeen: entry,
            maePct: 0,
            mfePct: 0,
            confidenceScore: analysis.confidenceScore,
            regime: analysis.regime,
          };
        }
      }
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;

    equityCurve.push({ time: bar.closeTime, equity: Number(equity.toFixed(2)) });
  }

  const winningTrades = trades.filter((t) => t.netPnlUsdt > 0);
  const losingTrades = trades.filter((t) => t.netPnlUsdt <= 0);
  const grossWin = winningTrades.reduce((s, t) => s + t.netPnlUsdt, 0);
  const grossLoss = Math.abs(losingTrades.reduce((s, t) => s + t.netPnlUsdt, 0));

  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
  const winRatePct =
    trades.length > 0 ? Number(((winningTrades.length / trades.length) * 100).toFixed(1)) : 0;
  const netProfitUsdt = Number((equity - initialCapitalUsdt).toFixed(2));
  const netReturnPct = Number(((netProfitUsdt / initialCapitalUsdt) * 100).toFixed(2));
  const expectancyUsdt =
    trades.length > 0 ? Number((netProfitUsdt / trades.length).toFixed(2)) : 0;

  let sharpeProxy = 0;
  if (trades.length >= 2) {
    const returns = trades.map((t) => t.pnlPct);
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
    const std = Math.sqrt(variance);
    sharpeProxy = std > 0 ? Number(((mean / std) * Math.sqrt(trades.length)).toFixed(2)) : 0;
  }

  return {
    symbol,
    marketMode,
    timeframe,
    barsTested: candles.length - warmup,
    higherTfBarsTested: sortedHtf.length,
    totalTrades: trades.length,
    winningTrades: winningTrades.length,
    losingTrades: losingTrades.length,
    winRatePct,
    profitFactor,
    netProfitUsdt,
    netReturnPct,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    expectancyUsdt,
    sharpeProxy,
    equityCurve,
    trades: trades.slice().reverse(),
  };
}

/**
 * Детермінований перебір матриці параметрів (поріг скору, суворий MTF-фільтр,
 * SL / TP1 / TP2 множники ATR і трейлінг) із ранжуванням за Profit Factor та просадкою.
 */
export function optimizeBacktestStrategy(params: {
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  candles: Candle[];
  higherCandles?: Candle[];
  baseConfig: BotConfig;
  initialCapitalUsdt?: number;
}): BacktestOptimizationRow[] {
  const {
    symbol,
    marketMode,
    timeframe,
    candles,
    higherCandles,
    baseConfig,
    initialCapitalUsdt = 10_000,
  } = params;

  const evalCandles = candles.length > 900 ? candles.slice(-900) : candles;
  const minTs = evalCandles[0]?.openTime ?? 0;
  const evalHtf = higherCandles
    ? higherCandles.filter((c) => c.closeTime >= minTs - 120 * 3_600_000)
    : undefined;

  const exitPresets = [
    { slAtrMult: 1.5, tp1AtrMult: 1.8, tp2AtrMult: 3.2, atrTrailingMult: 1.5, partialTp1Enabled: true },
    { slAtrMult: 1.5, tp1AtrMult: 2.1, tp2AtrMult: 3.6, atrTrailingMult: 1.5, partialTp1Enabled: true },
    { slAtrMult: 1.5, tp1AtrMult: 2.6, tp2AtrMult: 4.5, atrTrailingMult: 2.0, partialTp1Enabled: true },
    { slAtrMult: 1.4, tp1AtrMult: 2.4, tp2AtrMult: 4.2, atrTrailingMult: 2.2, partialTp1Enabled: true },
    { slAtrMult: 1.6, tp1AtrMult: 2.8, tp2AtrMult: 5.0, atrTrailingMult: 2.2, partialTp1Enabled: false },
  ];
  const confThresholds = [62, 68, 72];
  const mtfOptions = [false, true];

  const rows: BacktestOptimizationRow[] = [];

  for (const mtfStrictGate of mtfOptions) {
    for (const minConfidence of confThresholds) {
      for (const preset of exitPresets) {
        const res = runWalkForwardBacktest({
          symbol,
          marketMode,
          timeframe,
          candles: evalCandles,
          higherCandles: evalHtf,
          initialCapitalUsdt,
          config: {
            ...baseConfig,
            marketMode,
            timeframe,
            minConfidence,
            mtfStrictGate,
            ...preset,
          },
        });

        const tradePenalty = res.totalTrades < 4 ? 0.35 : res.totalTrades < 8 ? 0.75 : 1;
        const ddPenalty = 1 + res.maxDrawdownPct * 0.04;
        const score = Number(
          (((res.profitFactor * 10 + Math.max(-10, res.netReturnPct) * 0.45) * tradePenalty) / ddPenalty).toFixed(2),
        );

        rows.push({
          id: `opt_${mtfStrictGate ? 'mtf' : 'any'}_${minConfidence}_${preset.slAtrMult}_${preset.tp1AtrMult}_${preset.tp2AtrMult}_${preset.partialTp1Enabled ? 'p1' : 'full'}`,
          minConfidence,
          mtfStrictGate,
          slAtrMult: preset.slAtrMult,
          tp1AtrMult: preset.tp1AtrMult,
          tp2AtrMult: preset.tp2AtrMult,
          atrTrailingMult: preset.atrTrailingMult,
          partialTp1Enabled: preset.partialTp1Enabled,
          totalTrades: res.totalTrades,
          winRatePct: res.winRatePct,
          profitFactor: res.profitFactor,
          netProfitUsdt: res.netProfitUsdt,
          netReturnPct: res.netReturnPct,
          maxDrawdownPct: res.maxDrawdownPct,
          expectancyUsdt: res.expectancyUsdt,
          score,
        });
      }
    }
  }

  return rows.sort((a, b) => {
    const aMin = a.totalTrades >= 4 ? 1 : 0;
    const bMin = b.totalTrades >= 4 ? 1 : 0;
    if (aMin !== bMin) return bMin - aMin;
    if (Math.abs(b.profitFactor - a.profitFactor) > 0.05) {
      return b.profitFactor - a.profitFactor;
    }
    return b.netProfitUsdt - a.netProfitUsdt;
  });
}

/**
 * Хронологічний портфельний бектест одразу по всіх парах watchlist:
 * моделює реальні обмеження симулятора — ліміт позицій в один бік, фільтр кореляції
 * та захисний Kill-Switch.
 */
export function runPortfolioBacktest(params: {
  datasets: Array<{ symbol: string; candles: Candle[]; higherCandles?: Candle[] }>;
  marketMode: MarketMode;
  timeframe: Timeframe;
  config: BotConfig;
  initialCapitalUsdt?: number;
}): PortfolioBacktestResult {
  const {
    datasets,
    marketMode,
    timeframe,
    config: rawConfig,
    initialCapitalUsdt = 10_000,
  } = params;
  const geom = sanitizeStrategyGeometry(rawConfig);
  const config: BotConfig = { ...rawConfig, ...geom };

  const cleanSets = datasets.filter((d) => d.candles.length >= 130);
  if (cleanSets.length === 0) {
    return {
      symbols: [],
      marketMode,
      timeframe,
      barsTested: 0,
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      winRatePct: 0,
      profitFactor: 0,
      netProfitUsdt: 0,
      netReturnPct: 0,
      maxDrawdownPct: 0,
      expectancyUsdt: 0,
      killSwitchTriggers: 0,
      skippedByCorrelationOrLimit: 0,
      perSymbolStats: [],
      equityCurve: [],
      trades: [],
    };
  }

  const prepared = cleanSets.map((ds) => {
    const sorted = [...ds.candles].sort((a, b) => a.openTime - b.openTime);
    const sortedHtf = ds.higherCandles
      ? [...ds.higherCandles].sort((a, b) => a.openTime - b.openTime)
      : [];
    const atrSeries = calcATR(sorted, 14);
    const barByClose = new Map<number, number>();
    for (let i = 0; i < sorted.length; i++) {
      barByClose.set(sorted[i].closeTime, i);
    }
    return {
      symbol: ds.symbol,
      candles: sorted,
      higherCandles: sortedHtf,
      atrSeries,
      barByClose,
      htfPtr: 0,
      lastSignalTs: undefined as number | undefined,
      lastClose: sorted[0]?.close ?? 0,
    };
  });

  const timelineSet = new Set<number>();
  for (const p of prepared) {
    const warmup = Math.min(120, Math.floor(p.candles.length * 0.25));
    for (let i = warmup; i < p.candles.length; i++) {
      timelineSet.add(p.candles[i].closeTime);
    }
  }
  const timeline = Array.from(timelineSet).sort((a, b) => a - b);

  let portfolio: PortfolioState = {
    initialBalanceUsdt: initialCapitalUsdt,
    balanceUsdt: initialCapitalUsdt,
    positions: [],
    closedTrades: [],
  };

  let peakEquity = initialCapitalUsdt;
  let maxDrawdownPct = 0;
  let killSwitchTriggers = 0;
  let wasKillSwitchActive = false;
  let skippedByCorrelationOrLimit = 0;
  const equityCurve: { time: number; equity: number }[] = [];

  for (const ts of timeline) {
    // 1. Оновлюємо відкриті позиції на свічках, що закрились у момент ts
    const nextPositions: PaperPosition[] = [];
    let nextBalance = portfolio.balanceUsdt;
    const newlyClosed: ClosedPaperTrade[] = [];

    for (const pos of portfolio.positions) {
      const ds = prepared.find((p) => p.symbol === pos.symbol);
      const barIdx = ds?.barByClose.get(ts);
      if (!ds || barIdx === undefined) {
        nextPositions.push(pos);
        continue;
      }
      const bar = ds.candles[barIdx];
      ds.lastClose = bar.close;
      const barAtr = Number.isFinite(ds.atrSeries[barIdx]) ? ds.atrSeries[barIdx] : 0;
      const tickRes = evaluatePositionTick(pos, bar.high, bar.low, config, ts, barAtr);
      if (tickRes.closedTrades.length > 0) {
        nextBalance += tickRes.releasedCapitalUsdt;
        newlyClosed.push(...tickRes.closedTrades);
      }
      if (tickRes.updatedPos) {
        const earlyBe = applyEarlyBreakevenOnBarClose(tickRes.updatedPos, bar.close, config, ts);
        nextPositions.push(earlyBe.updatedPos);
      }
    }

    portfolio = {
      ...portfolio,
      balanceUsdt: nextBalance,
      positions: nextPositions,
      closedTrades:
        newlyClosed.length > 0
          ? [...newlyClosed.slice().reverse(), ...portfolio.closedTrades]
          : portfolio.closedTrades,
    };

    // 2. Перевірка захисного Kill-Switch портфеля
    const ks = evaluateKillSwitch(portfolio, config, ts);
    if (ks.triggered) {
      if (!wasKillSwitchActive) {
        killSwitchTriggers += 1;
        portfolio = {
          ...portfolio,
          autoTradePausedUntil: ks.pausedUntil ?? ts + 4 * 3_600_000,
          autoTradePauseReason: ks.reasonUk,
        };
      }
      wasKillSwitchActive = true;
    } else {
      wasKillSwitchActive = false;
      if (portfolio.autoTradePausedUntil && portfolio.autoTradePausedUntil <= ts) {
        portfolio = {
          ...portfolio,
          killSwitchResetAt: Math.max(
            portfolio.killSwitchResetAt ?? 0,
            portfolio.autoTradePausedUntil,
          ),
          autoTradePausedUntil: null,
          autoTradePauseReason: null,
        };
      }
    }

    // 3. Якщо Kill-Switch не активний — аналізуємо пари та відкриваємо підтверджені сигнали
    if (!ks.triggered && portfolio.balanceUsdt > 50) {
      const candidates: Array<{ ds: (typeof prepared)[number]; sig: SignalAnalysis }> = [];
      const signalsBySymbol = new Map<string, SignalAnalysis>();

      for (const ds of prepared) {
        const barIdx = ds.barByClose.get(ts);
        if (barIdx === undefined || barIdx < 60) continue;
        const bar = ds.candles[barIdx];
        ds.lastClose = bar.close;

        while (ds.htfPtr < ds.higherCandles.length && ds.higherCandles[ds.htfPtr].closeTime <= ts) {
          ds.htfPtr += 1;
        }
        const slice = ds.candles.slice(Math.max(0, barIdx - 180), barIdx + 1);
        const htfSlice =
          ds.htfPtr >= 60 ? ds.higherCandles.slice(Math.max(0, ds.htfPtr - 140), ds.htfPtr) : undefined;

        const sig = analyzeConfluence({
          symbol: ds.symbol,
          marketMode,
          timeframe,
          candles: slice,
          higherCandles: htfSlice,
          dataSource: 'offline_sim',
          minConfidence: config.minConfidence,
          lastSignalTimestamp: ds.lastSignalTs,
          cooldownMinutes: config.cooldownMinutes,
          useClosedCandle: false,
          frvpPrecision: config.frvpPrecision ?? 'standard',
          antiManipulationEnabled: config.antiManipulationEnabled !== false,
          mtfStrictGate: config.mtfStrictGate === true,
          slAtrMult: config.slAtrMult,
          tp1AtrMult: config.tp1AtrMult,
          tp2AtrMult: config.tp2AtrMult,
        });
        signalsBySymbol.set(ds.symbol, sig);

        const canEnter =
          (sig.lifecycle === 'CONFIRMED_LONG' ||
            (sig.lifecycle === 'CONFIRMED_SHORT' && marketMode === 'futures')) &&
          sig.direction !== 'NEUTRAL';

        if (canEnter) {
          candidates.push({ ds, sig });
        }
      }

      // Пріоритизуємо найсильніші за скором конфлюенсу сигнали
      candidates.sort((a, b) => b.sig.confidenceScore - a.sig.confidenceScore);

      for (const { ds, sig } of candidates) {
        if (portfolio.positions.some((p) => p.symbol === ds.symbol)) continue;

        const corr = assessSignalCorrelation({
          candidate: sig,
          positions: portfolio.positions,
          signalsBySymbol,
          config,
        });
        if (corr.blocked) {
          skippedByCorrelationOrLimit += 1;
          continue;
        }

        let override: TradeOrderOverride | undefined;
        if (corr.shouldHalve) {
          const lev = marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, config.leverage));
          const fixedMargin =
            config.positionSizingMode === 'fixed_margin' ? (config.fixedMarginUsdt ?? 500) : undefined;
          const baseSizing = calcPositionSize({
            equityUsdt: portfolio.balanceUsdt,
            riskPct: config.riskPerTradePct,
            entryPrice: sig.entryPrice,
            stopLoss: sig.stopLoss,
            leverage: lev,
            marketMode,
            maxMarginShare: (config.maxMarginSharePct ?? 35) / 100,
            fixedMarginUsdt: fixedMargin,
          });
          override = { marginUsdt: Math.max(10, Math.round(baseSizing.marginUsdt * 0.5)), leverage: lev };
        }

        const openRes = openPaperPosition(
          portfolio,
          sig,
          { ...config, marketMode, timeframe },
          ts,
          0.0004,
          override,
        );
        if (openRes.error || !openRes.position) {
          skippedByCorrelationOrLimit += 1;
          continue;
        }
        ds.lastSignalTs = ts;
        portfolio = openRes.portfolio;
      }
    }

    // 4. Загальний капітал портфеля з урахуванням активних угод
    let lockedAndUnrealized = 0;
    for (const pos of portfolio.positions) {
      const ds = prepared.find((p) => p.symbol === pos.symbol);
      const mark = ds?.lastClose ?? pos.entryPrice;
      const diff = pos.direction === 'LONG' ? mark - pos.entryPrice : pos.entryPrice - mark;
      lockedAndUnrealized += pos.marginUsdt + diff * pos.quantity - pos.entryFeeUsdt;
    }
    const equity = Math.max(0, portfolio.balanceUsdt + lockedAndUnrealized);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    equityCurve.push({ time: ts, equity: Number(equity.toFixed(2)) });
  }

  // Закриваємо залишкові відкриті позиції по останній ціні в кінці історії
  const finalTs = timeline[timeline.length - 1] ?? Date.now();
  const feeRate = getFeeRate(marketMode, config.bnbFeeDiscount);
  const allTrades = [...portfolio.closedTrades];
  let finalBalance = portfolio.balanceUsdt;

  for (const pos of portfolio.positions) {
    const ds = prepared.find((p) => p.symbol === pos.symbol);
    const mark = ds?.candles[ds.candles.length - 1]?.close ?? pos.entryPrice;
    const diff = pos.direction === 'LONG' ? mark - pos.entryPrice : pos.entryPrice - mark;
    const grossPnlUsdt = diff * pos.quantity;
    const exitFee = pos.quantity * mark * feeRate;
    const totalFees = pos.entryFeeUsdt + exitFee;
    const netPnlUsdt = grossPnlUsdt - totalFees;
    finalBalance += Math.max(0, pos.marginUsdt + grossPnlUsdt - exitFee);
    allTrades.unshift({
      id: `pbt_end_${pos.symbol}_${finalTs}`,
      symbol: pos.symbol,
      timeframe: pos.timeframe,
      marketMode: pos.marketMode,
      direction: pos.direction,
      entryPrice: pos.entryPrice,
      exitPrice: mark,
      quantity: pos.quantity,
      notionalUsdt: pos.notionalUsdt,
      marginUsdt: pos.marginUsdt,
      leverage: pos.leverage,
      exitReason: 'MANUAL',
      grossPnlUsdt,
      feesUsdt: totalFees,
      netPnlUsdt,
      pnlPct: pos.marginUsdt > 0 ? (netPnlUsdt / pos.marginUsdt) * 100 : 0,
      openedAt: pos.openedAt,
      closedAt: finalTs,
      confidenceScore: pos.confidenceScore,
      regime: pos.regime,
    });
  }

  const winningTrades = allTrades.filter((t) => t.netPnlUsdt > 0);
  const losingTrades = allTrades.filter((t) => t.netPnlUsdt <= 0);
  const grossWin = winningTrades.reduce((s, t) => s + t.netPnlUsdt, 0);
  const grossLoss = Math.abs(losingTrades.reduce((s, t) => s + t.netPnlUsdt, 0));

  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
  const winRatePct =
    allTrades.length > 0 ? Number(((winningTrades.length / allTrades.length) * 100).toFixed(1)) : 0;
  const netProfitUsdt = Number((finalBalance - initialCapitalUsdt).toFixed(2));
  const netReturnPct = Number(((netProfitUsdt / initialCapitalUsdt) * 100).toFixed(2));
  const expectancyUsdt =
    allTrades.length > 0 ? Number((netProfitUsdt / allTrades.length).toFixed(2)) : 0;

  const perSymbolStats = prepared.map((ds) => {
    const list = allTrades.filter((t) => t.symbol === ds.symbol);
    const wins = list.filter((t) => t.netPnlUsdt > 0).length;
    const net = list.reduce((s, t) => s + t.netPnlUsdt, 0);
    return {
      symbol: ds.symbol,
      trades: list.length,
      winRatePct: list.length > 0 ? Number(((wins / list.length) * 100).toFixed(1)) : 0,
      netPnlUsdt: Number(net.toFixed(2)),
    };
  });

  return {
    symbols: prepared.map((p) => p.symbol),
    marketMode,
    timeframe,
    barsTested: timeline.length,
    totalTrades: allTrades.length,
    winningTrades: winningTrades.length,
    losingTrades: losingTrades.length,
    winRatePct,
    profitFactor,
    netProfitUsdt,
    netReturnPct,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    expectancyUsdt,
    killSwitchTriggers,
    skippedByCorrelationOrLimit,
    perSymbolStats,
    equityCurve,
    trades: allTrades,
  };
}

