import { calcPearsonCorrelation } from './indicators';
import type {
  BotConfig,
  ClosedPaperTrade,
  ExitReason,
  MarketMode,
  PaperPosition,
  PortfolioState,
  SignalAnalysis,
} from './types';

export interface CorrelationAssessment {
  maxAbsCorr: number;
  pairedSymbol: string | null;
  sameRiskDirection: boolean;
  shouldWarn: boolean;
  shouldHalve: boolean;
  blocked: boolean;
  warningText: string | null;
}

export function assessSignalCorrelation(params: {
  candidate: SignalAnalysis;
  positions: PaperPosition[];
  signalsBySymbol: Map<string, SignalAnalysis>;
  config: BotConfig;
}): CorrelationAssessment {
  const { candidate, positions, signalsBySymbol, config } = params;
  const enabled = config.correlationFilterEnabled !== false;
  const threshold = Math.max(0.5, Math.min(0.95, config.correlationThreshold ?? 0.78));
  const action = config.correlationAction ?? 'halve';

  const empty: CorrelationAssessment = {
    maxAbsCorr: 0,
    pairedSymbol: null,
    sameRiskDirection: false,
    shouldWarn: false,
    shouldHalve: false,
    blocked: false,
    warningText: null,
  };

  if (!enabled || positions.length === 0 || candidate.direction === 'NEUTRAL') {
    return empty;
  }

  const candReturns = candidate.recentReturns ?? signalsBySymbol.get(candidate.symbol)?.recentReturns;
  if (!candReturns || candReturns.length < 15) return empty;

  let bestRiskCorr = 0;
  let bestRiskSymbol: string | null = null;
  let bestOtherCorr = 0;
  let bestOtherSymbol: string | null = null;

  for (const pos of positions) {
    if (pos.symbol === candidate.symbol) continue;
    const posReturns = signalsBySymbol.get(pos.symbol)?.recentReturns;
    if (!posReturns || posReturns.length < 15) continue;

    const corr = calcPearsonCorrelation(candReturns, posReturns);
    if (corr === null) continue;

    const sameDir = candidate.direction === pos.direction;
    // Позитивна кореляція в один бік або сильна зворотна в протилежні боки дублюють ризик
    const riskDup = (corr >= threshold && sameDir) || (corr <= -threshold && !sameDir);
    if (riskDup) {
      if (bestRiskSymbol === null || Math.abs(corr) > Math.abs(bestRiskCorr)) {
        bestRiskCorr = corr;
        bestRiskSymbol = pos.symbol;
      }
    } else if (bestOtherSymbol === null || Math.abs(corr) > Math.abs(bestOtherCorr)) {
      bestOtherCorr = corr;
      bestOtherSymbol = pos.symbol;
    }
  }

  if (!bestRiskSymbol) {
    return {
      ...empty,
      maxAbsCorr: Math.abs(bestOtherCorr),
      pairedSymbol: bestOtherSymbol,
    };
  }

  const bestCorr = bestRiskCorr;
  const bestSymbol = bestRiskSymbol;

  const corrFmt = bestCorr.toFixed(2);
  const actionHint =
    action === 'block'
      ? 'Автовхід заблоковано фільтром кореляції.'
      : action === 'halve'
        ? 'Рекомендовано зменшити маржу вдвічі (-50%).'
        : 'Ризик дублювання напрямку руху.';

  return {
    maxAbsCorr: Math.abs(bestCorr),
    pairedSymbol: bestSymbol,
    sameRiskDirection: true,
    shouldWarn: true,
    shouldHalve: action === 'halve',
    blocked: action === 'block',
    warningText: `Висока кореляція (${corrFmt}) із відкритою позицією ${bestSymbol}. ${actionHint}`,
  };
}

export function updatePositionExcursion(
  pos: PaperPosition,
  high: number,
  low: number,
): PaperPosition {
  const prevHigh = pos.highestPriceSeen ?? pos.entryPrice;
  const prevLow = pos.lowestPriceSeen ?? pos.entryPrice;
  const nextHigh = Math.max(prevHigh, high);
  const nextLow = Math.min(prevLow, low);

  let maePct = 0;
  let mfePct = 0;
  if (pos.entryPrice > 0) {
    if (pos.direction === 'LONG') {
      maePct = Math.max(0, ((pos.entryPrice - nextLow) / pos.entryPrice) * 100);
      mfePct = Math.max(0, ((nextHigh - pos.entryPrice) / pos.entryPrice) * 100);
    } else {
      maePct = Math.max(0, ((nextHigh - pos.entryPrice) / pos.entryPrice) * 100);
      mfePct = Math.max(0, ((pos.entryPrice - nextLow) / pos.entryPrice) * 100);
    }
  }

  return {
    ...pos,
    highestPriceSeen: nextHigh,
    lowestPriceSeen: nextLow,
    maePct: Number(maePct.toFixed(2)),
    mfePct: Number(mfePct.toFixed(2)),
  };
}

export interface JournalDiagnostics {
  totalCount: number;
  avgMaePct: number;
  avgMfePct: number;
  avgCaptureRatioPct: number;
  winAvgMaePct: number;
  insightUk: string;
}

export function buildJournalDiagnostics(trades: ClosedPaperTrade[]): JournalDiagnostics {
  if (trades.length === 0) {
    return {
      totalCount: 0,
      avgMaePct: 0,
      avgMfePct: 0,
      avgCaptureRatioPct: 0,
      winAvgMaePct: 0,
      insightUk: 'Закрийте кілька угод у симуляторі, щоб отримати діагностику Stop-Loss і Take-Profit за метриками MAE/MFE.',
    };
  }

  const withMetrics = trades.filter((t) => typeof t.maePct === 'number' && typeof t.mfePct === 'number');
  if (withMetrics.length === 0) {
    return {
      totalCount: trades.length,
      avgMaePct: 0,
      avgMfePct: 0,
      avgCaptureRatioPct: 0,
      winAvgMaePct: 0,
      insightUk: 'Для нових угод автоматично фіксуватимуться просів (MAE) і потенціал руху (MFE).',
    };
  }

  const avgMaePct =
    withMetrics.reduce((s, t) => s + (t.maePct ?? 0), 0) / withMetrics.length;
  const avgMfePct =
    withMetrics.reduce((s, t) => s + (t.mfePct ?? 0), 0) / withMetrics.length;
  const wins = withMetrics.filter((t) => t.netPnlUsdt > 0);
  const winAvgMaePct =
    wins.length > 0 ? wins.reduce((s, t) => s + (t.maePct ?? 0), 0) / wins.length : 0;

  const caps = withMetrics
    .map((t) => t.captureRatioPct)
    .filter((v): v is number => typeof v === 'number');
  const avgCaptureRatioPct =
    caps.length > 0 ? caps.reduce((s, v) => s + v, 0) / caps.length : 0;

  let insightUk = '';
  if (avgMfePct > 0.8 && avgCaptureRatioPct > 0 && avgCaptureRatioPct < 45) {
    insightUk = `Середній потенціал руху MFE (+${avgMfePct.toFixed(2)}%) суттєво вищий за зафіксовану частку (${avgCaptureRatioPct.toFixed(0)}%). Спробуйте збільшити множник ATR трейлінгу або дати залишку йти до TP2.`;
  } else if (wins.length >= 3 && avgMaePct > winAvgMaePct * 1.9 && winAvgMaePct > 0) {
    insightUk = `Виграшні угоди просідають у середньому лише на -${winAvgMaePct.toFixed(2)}%, тоді як загальний MAE сягає -${avgMaePct.toFixed(2)}%. Варто перевірити, чи не запізно відбувається вхід або чи не заширокий Stop-Loss.`;
  } else {
    insightUk = `Баланс ризику та реалізації руху стабільний: середній MAE -${avgMaePct.toFixed(2)}%, MFE +${avgMfePct.toFixed(2)}%, захоплення прибутку ${avgCaptureRatioPct.toFixed(0)}%.`;
  }

  return {
    totalCount: trades.length,
    avgMaePct: Number(avgMaePct.toFixed(2)),
    avgMfePct: Number(avgMfePct.toFixed(2)),
    avgCaptureRatioPct: Number(avgCaptureRatioPct.toFixed(0)),
    winAvgMaePct: Number(winAvgMaePct.toFixed(2)),
    insightUk,
  };
}

export function getFeeRate(marketMode: MarketMode, bnbDiscount: boolean): number {
  if (marketMode === 'spot') {
    return bnbDiscount ? 0.00075 : 0.001;
  }
  return bnbDiscount ? 0.00045 : 0.0005;
}

export function calcLiquidationPrice(
  entryPrice: number,
  leverage: number,
  direction: 'LONG' | 'SHORT',
): number | null {
  if (leverage <= 1 || entryPrice <= 0) return null;
  const maintenanceMargin = 0.005; // 0.5% для стандартних USDT-M контрактів
  const marginFraction = 1 / leverage - maintenanceMargin;
  if (marginFraction <= 0) return entryPrice;
  return direction === 'LONG'
    ? entryPrice * (1 - marginFraction)
    : entryPrice * (1 + marginFraction);
}

export function calcPositionSize(params: {
  equityUsdt: number;
  riskPct: number;
  entryPrice: number;
  stopLoss: number;
  leverage: number;
  marketMode: MarketMode;
  maxMarginShare?: number;
  fixedMarginUsdt?: number;
}): { quantity: number; notionalUsdt: number; marginUsdt: number; riskUsdt: number } {
  const {
    equityUsdt,
    riskPct,
    entryPrice,
    stopLoss,
    leverage,
    marketMode,
    maxMarginShare = 0.35,
    fixedMarginUsdt,
  } = params;

  if (equityUsdt <= 0 || entryPrice <= 0) {
    return { quantity: 0, notionalUsdt: 0, marginUsdt: 0, riskUsdt: 0 };
  }

  const effectiveLeverage = marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, leverage));
  const stopDist = Math.abs(entryPrice - stopLoss);

  if (fixedMarginUsdt !== undefined && Number.isFinite(fixedMarginUsdt) && fixedMarginUsdt > 0) {
    const marginUsdt = Math.max(0, fixedMarginUsdt);
    const notionalUsdt = marginUsdt * effectiveLeverage;
    const quantity = notionalUsdt / entryPrice;
    return {
      quantity,
      notionalUsdt,
      marginUsdt,
      riskUsdt: quantity * stopDist,
    };
  }

  const riskUsdt = equityUsdt * (Math.max(0.2, Math.min(10, riskPct)) / 100);
  const rawQty = stopDist > 0 ? riskUsdt / stopDist : (equityUsdt * 0.1) / entryPrice;

  const clampedShare = Math.max(0.05, Math.min(1, maxMarginShare));
  const maxMarginUsdt = equityUsdt * clampedShare;
  const maxNotionalUsdt = maxMarginUsdt * effectiveLeverage;
  const rawNotional = rawQty * entryPrice;
  const notionalUsdt = Math.min(rawNotional, maxNotionalUsdt);
  const quantity = notionalUsdt / entryPrice;
  const marginUsdt = notionalUsdt / effectiveLeverage;

  return {
    quantity,
    notionalUsdt,
    marginUsdt,
    riskUsdt: quantity * stopDist,
  };
}

export function calcUnrealizedPnl(
  pos: PaperPosition,
  markPrice: number,
  bnbFeeDiscount = false,
): { grossPnlUsdt: number; netPnlUsdt: number; roiPct: number } {
  const diff = pos.direction === 'LONG' ? markPrice - pos.entryPrice : pos.entryPrice - markPrice;
  const grossPnlUsdt = diff * pos.quantity;
  const estExitFee = pos.quantity * markPrice * getFeeRate(pos.marketMode, bnbFeeDiscount);
  const netPnlUsdt = grossPnlUsdt - pos.entryFeeUsdt - estExitFee;
  const roiPct = pos.marginUsdt > 0 ? (netPnlUsdt / pos.marginUsdt) * 100 : 0;
  return { grossPnlUsdt, netPnlUsdt, roiPct };
}

export function openPaperPosition(
  portfolio: PortfolioState,
  signal: SignalAnalysis,
  config: BotConfig,
  now = Date.now(),
  slippagePct = 0.0004,
  override?: { marginUsdt?: number; leverage?: number },
): { portfolio: PortfolioState; position?: PaperPosition; error?: string } {
  const direction = signal.direction === 'SHORT' ? 'SHORT' : 'LONG';

  if (config.marketMode === 'spot' && direction === 'SHORT') {
    return {
      portfolio,
      error: 'На спотовому ринку відкриття Short-позиції недоступне. Перемкніть режим на Фʼючерси.',
    };
  }

  const existingSame = portfolio.positions.find(
    (p) => p.symbol === signal.symbol && p.marketMode === config.marketMode,
  );
  if (existingSame) {
    return {
      portfolio,
      error: `По парі ${signal.symbol} уже є активна симуляційна позиція.`,
    };
  }

  const maxSameDir = Math.max(1, Math.min(10, Math.round(config.maxSameDirectionPositions ?? 2)));
  const sameDirCount = portfolio.positions.filter((p) => p.direction === direction).length;
  if (sameDirCount >= maxSameDir) {
    return {
      portfolio,
      error: `Досягнуто ліміт: максимум ${maxSameDir} одночасних позицій ${direction}. Закрийте одну з відкритих угод.`,
    };
  }

  const effectiveEntry =
    direction === 'LONG'
      ? signal.entryPrice * (1 + slippagePct)
      : signal.entryPrice * (1 - slippagePct);

  const rawLeverage = override?.leverage ?? config.leverage;
  const leverage = config.marketMode === 'spot' ? 1 : Math.max(1, Math.min(20, rawLeverage));

  const explicitMargin =
    override?.marginUsdt !== undefined && Number.isFinite(override.marginUsdt)
      ? override.marginUsdt
      : config.positionSizingMode === 'fixed_margin'
        ? (config.fixedMarginUsdt ?? 500)
        : undefined;

  const maxMarginShare =
    config.maxMarginSharePct !== undefined && Number.isFinite(config.maxMarginSharePct)
      ? config.maxMarginSharePct / 100
      : 0.35;

  const sizing = calcPositionSize({
    equityUsdt: portfolio.balanceUsdt,
    riskPct: config.riskPerTradePct,
    entryPrice: effectiveEntry,
    stopLoss: signal.stopLoss,
    leverage,
    marketMode: config.marketMode,
    maxMarginShare,
    fixedMarginUsdt: explicitMargin,
  });

  if (sizing.marginUsdt < 10) {
    return {
      portfolio,
      error: 'Мінімальна сума маржі для відкриття угоди — 10 USDT.',
    };
  }

  const feeRate = getFeeRate(config.marketMode, config.bnbFeeDiscount);
  const entryFeeUsdt = sizing.notionalUsdt * feeRate;

  if (sizing.marginUsdt + entryFeeUsdt > portfolio.balanceUsdt) {
    return {
      portfolio,
      error:
        explicitMargin !== undefined
          ? `Недостатньо вільного балансу: потрібно ${(sizing.marginUsdt + entryFeeUsdt).toFixed(
              2,
            )} USDT із комісією, доступно ${portfolio.balanceUsdt.toFixed(2)} USDT.`
          : 'Недостатньо вільного віртуального балансу для дотримання ризик-менеджменту.',
    };
  }

  const liquidationPrice =
    config.marketMode === 'futures'
      ? calcLiquidationPrice(effectiveEntry, leverage, direction)
      : null;

  const position: PaperPosition = {
    id: `pos_${signal.symbol}_${now}_${Math.floor(Math.random() * 1000)}`,
    symbol: signal.symbol,
    timeframe: signal.timeframe ?? config.timeframe,
    marketMode: config.marketMode,
    direction,
    entryPrice: effectiveEntry,
    quantity: sizing.quantity,
    notionalUsdt: sizing.notionalUsdt,
    marginUsdt: sizing.marginUsdt,
    leverage,
    stopLoss: signal.stopLoss,
    initialStopLoss: signal.stopLoss,
    takeProfit1: signal.takeProfit1,
    takeProfit2: signal.takeProfit2,
    liquidationPrice,
    tp1Hit: false,
    breakevenActive: false,
    entryFeeUsdt,
    openedAt: now,
    highestPriceSeen: effectiveEntry,
    lowestPriceSeen: effectiveEntry,
    maePct: 0,
    mfePct: 0,
    confidenceScore: signal.confidenceScore,
    regime: signal.regime,
  };

  return {
    portfolio: {
      ...portfolio,
      balanceUsdt: portfolio.balanceUsdt - sizing.marginUsdt - entryFeeUsdt,
      positions: [position, ...portfolio.positions],
    },
    position,
  };
}

function finalizeTrade(
  pos: PaperPosition,
  exitPrice: number,
  exitReason: ExitReason,
  config: BotConfig,
  closedAt: number,
): ClosedPaperTrade {
  const diff = pos.direction === 'LONG' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
  const grossPnlUsdt = diff * pos.quantity;
  const exitFee = pos.quantity * exitPrice * getFeeRate(pos.marketMode, config.bnbFeeDiscount);
  const totalFees = pos.entryFeeUsdt + exitFee;
  const netPnlUsdt =
    exitReason === 'LIQUIDATION' ? -pos.marginUsdt : grossPnlUsdt - totalFees;
  const pnlPct = pos.marginUsdt > 0 ? (netPnlUsdt / pos.marginUsdt) * 100 : 0;

  const rawMovePct =
    pos.entryPrice > 0
      ? ((pos.direction === 'LONG' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice) /
          pos.entryPrice) *
        100
      : 0;
  const mfeVal = pos.mfePct ?? Math.max(0, rawMovePct);
  const maeVal = pos.maePct ?? Math.max(0, -rawMovePct);
  const captureRatioPct =
    mfeVal > 0.01 && rawMovePct > 0
      ? Math.round(Math.max(0, Math.min(100, (rawMovePct / mfeVal) * 100)))
      : rawMovePct > 0
        ? 100
        : 0;

  return {
    id: `tr_${pos.symbol}_${closedAt}_${Math.floor(Math.random() * 1000)}`,
    symbol: pos.symbol,
    timeframe: pos.timeframe,
    marketMode: pos.marketMode,
    direction: pos.direction,
    entryPrice: pos.entryPrice,
    exitPrice,
    quantity: pos.quantity,
    notionalUsdt: pos.notionalUsdt,
    marginUsdt: pos.marginUsdt,
    leverage: pos.leverage,
    exitReason,
    grossPnlUsdt,
    feesUsdt: totalFees,
    netPnlUsdt,
    pnlPct,
    openedAt: pos.openedAt,
    closedAt,
    confidenceScore: pos.confidenceScore,
    maePct: Number(maeVal.toFixed(2)),
    mfePct: Number(mfeVal.toFixed(2)),
    captureRatioPct,
    journalNote: pos.journalNote,
    regime: pos.regime,
  };
}

export interface TickEvalResult {
  updatedPos: PaperPosition | null;
  closedTrades: ClosedPaperTrade[];
  releasedCapitalUsdt: number;
  eventNote?: string;
}

function calcReleasedCapital(pos: PaperPosition, trade: ClosedPaperTrade): number {
  if (trade.exitReason === 'LIQUIDATION') return 0;
  const exitFee = trade.feesUsdt - pos.entryFeeUsdt;
  return Math.max(0, pos.marginUsdt + trade.grossPnlUsdt - exitFee);
}

export function evaluatePositionTick(
  rawPos: PaperPosition,
  high: number,
  low: number,
  config: BotConfig,
  now = Date.now(),
  currentAtr = 0,
): TickEvalResult {
  if (isAnomalousTickPrice(rawPos, high, low)) {
    return {
      updatedPos: rawPos,
      closedTrades: [],
      releasedCapitalUsdt: 0,
    };
  }
  const pos = updatePositionExcursion(rawPos, high, low);
  // 1. Перевірка ліквідації (найконсервативніший пріоритет)
  if (pos.liquidationPrice !== null) {
    const liquidated =
      pos.direction === 'LONG' ? low <= pos.liquidationPrice : high >= pos.liquidationPrice;
    if (liquidated) {
      const ct = finalizeTrade(pos, pos.liquidationPrice, 'LIQUIDATION', config, now);
      return {
        updatedPos: null,
        closedTrades: [ct],
        releasedCapitalUsdt: 0,
        eventNote: `Ліквідація позиції ${pos.symbol} (${pos.leverage}x)`,
      };
    }
  }

  // 2. Перевірка Stop-Loss / Трейлінг-стопу
  const hitSl = pos.direction === 'LONG' ? low <= pos.stopLoss : high >= pos.stopLoss;
  if (hitSl) {
    const ct = finalizeTrade(pos, pos.stopLoss, 'STOP_LOSS', config, now);
    return {
      updatedPos: null,
      closedTrades: [ct],
      releasedCapitalUsdt: calcReleasedCapital(pos, ct),
      eventNote: pos.trailingActive
        ? `Спрацював ATR трейлінг-стоп по ${pos.symbol}`
        : pos.breakevenActive
          ? `Закриття у беззбитковість по ${pos.symbol}`
          : `Спрацював Stop-Loss по ${pos.symbol}`,
    };
  }

  // 3. Перевірка Take-Profit 2 (повний вихід залишком позиції)
  const hitTp2 = pos.direction === 'LONG' ? high >= pos.takeProfit2 : low <= pos.takeProfit2;
  if (hitTp2) {
    const ct = finalizeTrade(pos, pos.takeProfit2, 'TP2', config, now);
    return {
      updatedPos: null,
      closedTrades: [ct],
      releasedCapitalUsdt: calcReleasedCapital(pos, ct),
      eventNote: `Досягнуто ціль TP2 по ${pos.symbol}`,
    };
  }

  const atrMult = Math.max(0.5, Math.min(4, config.atrTrailingMult ?? 1.5));
  const trailingEnabled = config.atrTrailingEnabled !== false;

  // 4. Перевірка Take-Profit 1 (частковий вихід 50% + беззбитковість + запуск трейлінгу)
  const hitTp1 = pos.direction === 'LONG' ? high >= pos.takeProfit1 : low <= pos.takeProfit1;
  if (hitTp1 && !pos.tp1Hit) {
    const closedTrades: ClosedPaperTrade[] = [];
    let releasedCapitalUsdt = 0;
    let remainingPos: PaperPosition = {
      ...pos,
      tp1Hit: true,
      lastEvaluatedAt: now,
    };

    if (config.partialTp1Enabled !== false) {
      const closedSlice: PaperPosition = {
        ...pos,
        quantity: pos.quantity * 0.5,
        marginUsdt: pos.marginUsdt * 0.5,
        notionalUsdt: pos.notionalUsdt * 0.5,
        entryFeeUsdt: pos.entryFeeUsdt * 0.5,
      };
      const partialTrade = finalizeTrade(closedSlice, pos.takeProfit1, 'TP1_PARTIAL', config, now);
      closedTrades.push(partialTrade);
      releasedCapitalUsdt = calcReleasedCapital(closedSlice, partialTrade);
      remainingPos = {
        ...remainingPos,
        quantity: pos.quantity - closedSlice.quantity,
        marginUsdt: pos.marginUsdt - closedSlice.marginUsdt,
        notionalUsdt: pos.notionalUsdt - closedSlice.notionalUsdt,
        entryFeeUsdt: pos.entryFeeUsdt - closedSlice.entryFeeUsdt,
      };
    }

    const feeBuffer = pos.entryPrice * getFeeRate(pos.marketMode, config.bnbFeeDiscount) * 2.2;
    const beStop =
      pos.direction === 'LONG' ? pos.entryPrice + feeBuffer : pos.entryPrice - feeBuffer;

    let nextStop = remainingPos.stopLoss;
    let breakevenActive = remainingPos.breakevenActive;
    if (config.autoBreakevenAtTp1) {
      breakevenActive = true;
      nextStop =
        pos.direction === 'LONG' ? Math.max(nextStop, beStop) : Math.min(nextStop, beStop);
    }

    let trailingActive = remainingPos.trailingActive ?? false;
    if (trailingEnabled && currentAtr > 0) {
      const trailDist = currentAtr * atrMult;
      const cand = pos.direction === 'LONG' ? high - trailDist : low + trailDist;
      if (pos.direction === 'LONG' && cand > nextStop && cand < high) {
        nextStop = cand;
        trailingActive = true;
      } else if (pos.direction === 'SHORT' && cand < nextStop && cand > low) {
        nextStop = cand;
        trailingActive = true;
      }
    }

    remainingPos = {
      ...remainingPos,
      breakevenActive,
      trailingActive,
      stopLoss: nextStop,
    };

    const parts: string[] = [`Досягнуто TP1 по ${pos.symbol}`];
    if (closedTrades.length > 0) parts.push('зафіксовано 50%');
    if (breakevenActive) parts.push('SL у беззбитковості');
    if (trailingActive) parts.push('активовано ATR трейлінг');

    return {
      updatedPos: remainingPos,
      closedTrades,
      releasedCapitalUsdt,
      eventNote: parts.join(', '),
    };
  }

  // 5. Оновлення ATR трейлінг-стопу після TP1 (підтягується лише у бік прибутку)
  if (pos.tp1Hit && trailingEnabled && currentAtr > 0) {
    const trailDist = currentAtr * atrMult;
    const cand = pos.direction === 'LONG' ? high - trailDist : low + trailDist;
    let nextStop = pos.stopLoss;
    let trailingActive = pos.trailingActive ?? false;

    if (pos.direction === 'LONG' && cand > nextStop && cand < high) {
      nextStop = cand;
      trailingActive = true;
    } else if (pos.direction === 'SHORT' && cand < nextStop && cand > low) {
      nextStop = cand;
      trailingActive = true;
    }

    return {
      updatedPos: {
        ...pos,
        stopLoss: nextStop,
        trailingActive,
        lastEvaluatedAt: now,
      },
      closedTrades: [],
      releasedCapitalUsdt: 0,
    };
  }

  return {
    updatedPos: { ...pos, lastEvaluatedAt: now },
    closedTrades: [],
    releasedCapitalUsdt: 0,
  };
}

/**
 * Рання беззбитковість (1.0× SL) лише по ЗАКРИТТЮ свічки для таймфрейму 15m.
 * Спрацьовує тільки якщо ціна закриття свічки пройшла >= 1.0× початкового SL у бік прибутку,
 * переводячи стоп у беззбитковість із покриттям подвійної комісії (для наступних свічок).
 */
export function applyEarlyBreakevenOnBarClose(
  pos: PaperPosition,
  barClose: number,
  config: BotConfig,
  now = Date.now(),
): { updatedPos: PaperPosition; triggered: boolean; eventNote?: string } {
  if (!config.earlyBreakeven15mCloseEnabled) {
    return { updatedPos: pos, triggered: false };
  }
  const effectiveTf = pos.timeframe ?? config.timeframe;
  if (effectiveTf !== '15m' || pos.tp1Hit || pos.breakevenActive) {
    return { updatedPos: pos, triggered: false };
  }

  const slDist = Math.abs(pos.entryPrice - pos.initialStopLoss);
  if (slDist <= 0 || !Number.isFinite(barClose) || barClose <= 0) {
    return { updatedPos: pos, triggered: false };
  }

  const favorableClose =
    pos.direction === 'LONG' ? barClose - pos.entryPrice : pos.entryPrice - barClose;
  if (favorableClose < slDist) {
    return { updatedPos: pos, triggered: false };
  }

  const feeBuffer = pos.entryPrice * getFeeRate(pos.marketMode, config.bnbFeeDiscount) * 2.2;
  const beStop =
    pos.direction === 'LONG' ? pos.entryPrice + feeBuffer : pos.entryPrice - feeBuffer;

  const isTighterAndSafe =
    pos.direction === 'LONG'
      ? beStop > pos.stopLoss && beStop < barClose
      : beStop < pos.stopLoss && beStop > barClose;

  if (!isTighterAndSafe) {
    return { updatedPos: pos, triggered: false };
  }

  return {
    updatedPos: {
      ...pos,
      stopLoss: beStop,
      breakevenActive: true,
      lastEvaluatedAt: now,
    },
    triggered: true,
    eventNote: `Рання беззбитковість (1.0× SL по закриттю 15m) активована для ${pos.symbol}`,
  };
}

export interface BarSanityResult {
  ok: boolean;
  reasonUk?: string;
}

/**
 * Санітарний фільтр: блокує пошкоджені свічки, підміну базової ціни (наприклад, при офлайн-фолбеку)
 * та нереалістичні одиничні шпильки/телепортації ціни >35% за один крок.
 */
export function validateBarsForPosition(
  pos: PaperPosition,
  bars: Array<{ openTime: number; closeTime: number; high: number; low: number; close: number }>,
): BarSanityResult {
  if (!Array.isArray(bars) || bars.length === 0) {
    return { ok: false, reasonUk: `Порожні свічки для ${pos.symbol}` };
  }
  const checkpoint = pos.lastEvaluatedAt ?? pos.openedAt;
  const relevant = [...bars]
    .filter((b) => b.closeTime >= pos.openedAt && b.closeTime > checkpoint)
    .sort((a, b) => a.openTime - b.openTime);
  if (relevant.length === 0) {
    return { ok: true };
  }

  const knownHigh = Math.max(pos.entryPrice, pos.highestPriceSeen || pos.entryPrice);
  const knownLow = Math.min(pos.entryPrice, pos.lowestPriceSeen || pos.entryPrice);
  if (!Number.isFinite(knownHigh) || !Number.isFinite(knownLow) || knownLow <= 0) {
    return { ok: false, reasonUk: `Некоректна опорна ціна позиції ${pos.symbol}` };
  }

  const first = relevant[0];
  if (
    !Number.isFinite(first.high) ||
    !Number.isFinite(first.low) ||
    !Number.isFinite(first.close) ||
    first.high <= 0 ||
    first.low <= 0 ||
    first.close <= 0 ||
    first.high < first.low
  ) {
    return { ok: false, reasonUk: `Некоректні котирування свічки для ${pos.symbol}` };
  }

  if (first.high > knownHigh * 1.35 || first.low < knownLow * 0.65) {
    return {
      ok: false,
      reasonUk: `Заблоковано аномальний викид ціни ${pos.symbol} (${first.high.toFixed(4)} проти ${knownHigh.toFixed(4)})`,
    };
  }

  for (let i = 0; i < relevant.length; i++) {
    const b = relevant[i];
    if (
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      b.high <= 0 ||
      b.low <= 0 ||
      b.close <= 0 ||
      b.high < b.low
    ) {
      return { ok: false, reasonUk: `Некоректні котирування свічки для ${pos.symbol}` };
    }
    if (b.high / b.low > 1.35) {
      return {
        ok: false,
        reasonUk: `Заблоковано аномальний розкид свічки ${pos.symbol} (>35% за один бар)`,
      };
    }
    if (i > 0) {
      const prev = relevant[i - 1];
      if (Math.abs(b.close - prev.close) / prev.close > 0.30) {
        return {
          ok: false,
          reasonUk: `Заблоковано аномальний розрив ціни ${pos.symbol} між сусідніми барами (>30%)`,
        };
      }
    }
  }

  return { ok: true };
}

export function isAnomalousTickPrice(pos: PaperPosition, high: number, low: number): boolean {
  if (!Number.isFinite(high) || !Number.isFinite(low) || high <= 0 || low <= 0 || high < low) {
    return true;
  }
  const knownHigh = Math.max(pos.entryPrice, pos.highestPriceSeen || pos.entryPrice);
  const knownLow = Math.min(pos.entryPrice, pos.lowestPriceSeen || pos.entryPrice);
  if (knownLow <= 0) return true;
  return high > knownHigh * 1.35 || low < knownLow * 0.65 || high / low > 1.35;
}

/**
 * Послідовна перевірка активної позиції по реальних High/Low свічок,
 * включно зі свічками, пропущеними поки браузер був закритий.
 */
export function evaluatePositionAcrossCandles(
  pos: PaperPosition,
  bars: Array<{ openTime: number; closeTime: number; high: number; low: number; close: number }>,
  config: BotConfig,
  currentAtr = 0,
  now = Date.now(),
): {
  updatedPos: PaperPosition | null;
  closedTrades: ClosedPaperTrade[];
  releasedCapitalUsdt: number;
  notes: string[];
  anomalyBlocked?: boolean;
} {
  const sanity = validateBarsForPosition(pos, bars);
  if (!sanity.ok) {
    return {
      updatedPos: pos,
      closedTrades: [],
      releasedCapitalUsdt: 0,
      notes: sanity.reasonUk ? [sanity.reasonUk] : [],
      anomalyBlocked: true,
    };
  }
  const checkpoint = pos.lastEvaluatedAt ?? pos.openedAt;
  const relevantBars = [...bars]
    .filter((b) => b.closeTime >= pos.openedAt && b.closeTime > checkpoint)
    .sort((a, b) => a.openTime - b.openTime);

  let cur: PaperPosition | null = pos;
  const closedTrades: ClosedPaperTrade[] = [];
  let releasedCapitalUsdt = 0;
  const notes: string[] = [];

  for (const bar of relevantBars) {
    if (!cur) break;
    const prevPos: PaperPosition = cur;
    // Для свічки, всередині якої позицію щойно відкрито, або яку ми вже оцінювали на цьому ТФ,
    // не використовуємо застарілі тіні (до входу чи до підтягування SL/TP1/трейлінгу)
    const isEntryBar = bar.openTime < prevPos.openedAt && bar.closeTime >= prevPos.openedAt;
    const hasBarTracking = prevPos.lastBarOpenTime === bar.openTime;
    const isLegacySameBar =
      prevPos.lastBarOpenTime === undefined &&
      checkpoint > bar.openTime &&
      Boolean(prevPos.tp1Hit || prevPos.breakevenActive || prevPos.trailingActive);

    let barHigh: number;
    let barLow: number;
    if (hasBarTracking) {
      barHigh =
        prevPos.lastBarHigh !== undefined && bar.high > prevPos.lastBarHigh
          ? bar.high
          : bar.close;
      barLow =
        prevPos.lastBarLow !== undefined && bar.low < prevPos.lastBarLow
          ? bar.low
          : bar.close;
    } else if (isLegacySameBar) {
      barHigh = bar.close;
      barLow = bar.close;
    } else if (isEntryBar) {
      barHigh = Math.max(bar.close, prevPos.entryPrice);
      barLow = Math.min(bar.close, prevPos.entryPrice);
    } else {
      barHigh = bar.high;
      barLow = bar.low;
    }

    const isBarClosed = bar.closeTime <= now;
    const evalTs = isBarClosed ? bar.closeTime : now;

    const tick = evaluatePositionTick(
      prevPos,
      barHigh,
      barLow,
      config,
      evalTs,
      currentAtr,
    );
    if (tick.closedTrades.length > 0) {
      closedTrades.push(...tick.closedTrades);
      releasedCapitalUsdt += tick.releasedCapitalUsdt;
    }
    if (tick.eventNote) {
      notes.push(tick.eventNote);
    }
    if (tick.updatedPos) {
      cur = {
        ...tick.updatedPos,
        lastBarOpenTime: bar.openTime,
        lastBarHigh:
          hasBarTracking && prevPos.lastBarHigh !== undefined
            ? Math.max(prevPos.lastBarHigh, bar.high)
            : bar.high,
        lastBarLow:
          hasBarTracking && prevPos.lastBarLow !== undefined
            ? Math.min(prevPos.lastBarLow, bar.low)
            : bar.low,
      };
    } else {
      cur = null;
    }

    // Ранню БЗ перевіряємо тільки коли свічка справді вже закрилася
    if (cur && isBarClosed) {
      const earlyBe = applyEarlyBreakevenOnBarClose(cur, bar.close, config, bar.closeTime);
      cur = earlyBe.updatedPos;
      if (earlyBe.triggered && earlyBe.eventNote) {
        notes.push(earlyBe.eventNote);
      }
    }
  }

  return {
    updatedPos: cur,
    closedTrades,
    releasedCapitalUsdt,
    notes,
  };
}

export function closePositionManually(
  portfolio: PortfolioState,
  positionId: string,
  markPrice: number,
  config: BotConfig,
  now = Date.now(),
): { portfolio: PortfolioState; closedTrade?: ClosedPaperTrade } {
  const rawPos = portfolio.positions.find((p) => p.id === positionId);
  if (!rawPos) return { portfolio };

  const pos = updatePositionExcursion(rawPos, markPrice, markPrice);
  const closedTrade = finalizeTrade(pos, markPrice, 'MANUAL', config, now);
  const returnedCapital = calcReleasedCapital(pos, closedTrade);

  return {
    portfolio: {
      ...portfolio,
      balanceUsdt: portfolio.balanceUsdt + returnedCapital,
      positions: portfolio.positions.filter((p) => p.id !== positionId),
      closedTrades: [closedTrade, ...portfolio.closedTrades].slice(0, 200),
    },
    closedTrade,
  };
}

export interface KillSwitchStatus {
  triggered: boolean;
  reasonUk: string | null;
  dailyPnlUsdt: number;
  dailyPnlPct: number;
  consecutiveLosses: number;
  dailyLossLimitPct: number;
  maxConsecutiveLosses: number;
  pausedUntil: number | null;
}

export function countConsecutiveLossesSince(
  closedTrades: ClosedPaperTrade[],
  resetAt = 0,
): number {
  const ordered = [...closedTrades]
    .filter((t) => t.closedAt >= resetAt)
    .sort((a, b) => b.closedAt - a.closedAt);

  let streak = 0;
  for (const t of ordered) {
    if (t.netPnlUsdt < 0) {
      streak += 1;
    } else if (t.netPnlUsdt > 0) {
      break;
    }
  }
  return streak;
}

export interface StrategyGeometryValidation {
  slAtrMult: number;
  tp1AtrMult: number;
  tp2AtrMult: number;
  atrTrailingMult: number;
  hasBlockingError: boolean;
  warnings: string[];
}

export interface TimeframeStrategyProfile {
  id: '15m' | '1h' | '4h';
  timeframe: '15m' | '1h' | '4h';
  labelUk: string;
  subtitleUk: string;
  patch: Partial<BotConfig>;
}

export const TIMEFRAME_STRATEGY_PROFILES: TimeframeStrategyProfile[] = [
  {
    id: '15m',
    timeframe: '15m',
    labelUk: 'Профіль 15m',
    subtitleUk: '1.5 / 2.1 / 3.6 · Рання БЗ 1.0× SL',
    patch: {
      timeframe: '15m',
      cooldownMinutes: 45,
      minConfidence: 68,
      slAtrMult: 1.5,
      tp1AtrMult: 2.1,
      tp2AtrMult: 3.6,
      atrTrailingMult: 1.5,
      partialTp1Enabled: true,
      atrTrailingEnabled: true,
      mtfStrictGate: false,
      earlyBreakeven15mCloseEnabled: true,
    },
  },
  {
    id: '1h',
    timeframe: '1h',
    labelUk: 'Профіль 1h',
    subtitleUk: '1.5 / 1.8 / 3.2 · MTF суворий',
    patch: {
      timeframe: '1h',
      cooldownMinutes: 120,
      minConfidence: 68,
      slAtrMult: 1.5,
      tp1AtrMult: 1.8,
      tp2AtrMult: 3.2,
      atrTrailingMult: 1.5,
      partialTp1Enabled: true,
      atrTrailingEnabled: true,
      mtfStrictGate: true,
      earlyBreakeven15mCloseEnabled: false,
    },
  },
  {
    id: '4h',
    timeframe: '4h',
    labelUk: 'Профіль 4h',
    subtitleUk: '1.5 / 2.1 / 3.6 · MTF суворий',
    patch: {
      timeframe: '4h',
      cooldownMinutes: 240,
      minConfidence: 68,
      slAtrMult: 1.5,
      tp1AtrMult: 2.1,
      tp2AtrMult: 3.6,
      atrTrailingMult: 1.5,
      partialTp1Enabled: true,
      atrTrailingEnabled: true,
      mtfStrictGate: true,
      earlyBreakeven15mCloseEnabled: false,
    },
  },
];

function round1(val: number): number {
  return Number(val.toFixed(1));
}

export function validateStrategyGeometry(input: {
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  atrTrailingMult?: number;
}): StrategyGeometryValidation {
  const rawSl = Number.isFinite(input.slAtrMult) ? Number(input.slAtrMult) : 1.5;
  const rawTp1 = Number.isFinite(input.tp1AtrMult) ? Number(input.tp1AtrMult) : 2.1;
  const rawTp2 = Number.isFinite(input.tp2AtrMult) ? Number(input.tp2AtrMult) : 3.6;
  const rawTrail = Number.isFinite(input.atrTrailingMult) ? Number(input.atrTrailingMult) : 1.5;

  const slAtrMult = round1(Math.max(0.8, Math.min(3.5, rawSl)));
  const tp1AtrMult = round1(Math.max(1.2, Math.min(6.0, rawTp1)));
  const tp2AtrMult = round1(Math.max(1.2, Math.min(9.0, rawTp2)));
  const atrTrailingMult = round1(Math.max(0.8, Math.min(4.0, rawTrail)));

  const warnings: string[] = [];
  let hasBlockingError = false;

  if (tp2AtrMult <= tp1AtrMult + 0.19) {
    hasBlockingError = true;
    warnings.push(
      `Ціль TP2 (${tp2AtrMult.toFixed(1)}×) має бути вищою за TP1 (${tp1AtrMult.toFixed(1)}×) щонайменше на +0.4× ATR — при збереженні буде автоматично скориговано до ${round1(Math.min(9.0, tp1AtrMult + 0.4)).toFixed(1)}×.`,
    );
  }
  if (slAtrMult < 1.2) {
    warnings.push(
      `Stop-Loss ${slAtrMult.toFixed(1)}× ATR надто тісний для альткоїнів — тіні свічок часто збиватимуть позицію.`,
    );
  }
  if (tp1AtrMult < slAtrMult) {
    warnings.push(
      `Ціль TP1 (${tp1AtrMult.toFixed(1)}×) менша за Stop-Loss (${slAtrMult.toFixed(1)}×) — співвідношення до першого тейку нижче 1:1.`,
    );
  }

  return {
    slAtrMult,
    tp1AtrMult,
    tp2AtrMult,
    atrTrailingMult,
    hasBlockingError,
    warnings,
  };
}

export function sanitizeStrategyGeometry(input: {
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  atrTrailingMult?: number;
}): { slAtrMult: number; tp1AtrMult: number; tp2AtrMult: number; atrTrailingMult: number } {
  const v = validateStrategyGeometry(input);
  const safeTp1 = Math.min(5.6, v.tp1AtrMult);
  const safeTp2 = round1(Math.max(Math.max(2.0, v.tp2AtrMult), safeTp1 + 0.4));
  return {
    slAtrMult: v.slAtrMult,
    tp1AtrMult: round1(safeTp1),
    tp2AtrMult: Math.min(9.0, safeTp2),
    atrTrailingMult: v.atrTrailingMult,
  };
}

/**
 * Автоматичний захисний Kill-Switch для портфеля:
 * блокує нові автоматичні входи при перевищенні денного ліміту збитку (%) або серії поспіль стопів.
 * Після завершення тимчасової паузи (cooldown) серія стопів рахується лише для нових угод після паузи.
 */
export function evaluateKillSwitch(
  portfolio: PortfolioState,
  config: BotConfig,
  now = Date.now(),
): KillSwitchStatus {
  const dailyLossLimitPct = Math.max(0, Math.min(25, config.dailyLossLimitPct ?? 5));
  const maxConsecutiveLosses = Math.max(0, Math.min(10, Math.round(config.maxConsecutiveLosses ?? 3)));
  const resetAt = portfolio.killSwitchResetAt ?? 0;

  const DAY_MS = 86_400_000;
  const utcDayStart = now - (now % DAY_MS);
  const windowStart = Math.max(utcDayStart, resetAt);
  const expiredPauseResetAt =
    portfolio.autoTradePausedUntil && portfolio.autoTradePausedUntil <= now
      ? portfolio.autoTradePausedUntil
      : 0;
  const streakResetAt = Math.max(resetAt, expiredPauseResetAt);

  const dailyPnlUsdt = portfolio.closedTrades
    .filter((t) => t.closedAt >= windowStart && t.closedAt <= now)
    .reduce((sum, t) => sum + t.netPnlUsdt, 0);

  const lockedMargin = portfolio.positions.reduce((s, p) => s + p.marginUsdt, 0);
  const dayStartEquity = Math.max(
    100,
    portfolio.balanceUsdt + lockedMargin - dailyPnlUsdt,
  );
  const dailyPnlPct = (dailyPnlUsdt / dayStartEquity) * 100;
  const consecutiveLosses = countConsecutiveLossesSince(portfolio.closedTrades, streakResetAt);

  if (
    portfolio.autoTradePausedUntil &&
    portfolio.autoTradePausedUntil > now &&
    portfolio.autoTradePausedUntil > resetAt
  ) {
    return {
      triggered: true,
      reasonUk:
        portfolio.autoTradePauseReason ??
        'Автовхід тимчасово зупинено захисним Kill-Switch до ручного відновлення або нового дня.',
      dailyPnlUsdt: Number(dailyPnlUsdt.toFixed(2)),
      dailyPnlPct: Number(dailyPnlPct.toFixed(2)),
      consecutiveLosses,
      dailyLossLimitPct,
      maxConsecutiveLosses,
      pausedUntil: portfolio.autoTradePausedUntil,
    };
  }

  if (dailyLossLimitPct > 0 && dailyPnlPct <= -dailyLossLimitPct) {
    const nextUtcMidnight = utcDayStart + DAY_MS;
    return {
      triggered: true,
      reasonUk: `Спрацював Kill-Switch: денна просадка ${dailyPnlPct.toFixed(2)}% перевищила ліміт -${dailyLossLimitPct}%.`,
      dailyPnlUsdt: Number(dailyPnlUsdt.toFixed(2)),
      dailyPnlPct: Number(dailyPnlPct.toFixed(2)),
      consecutiveLosses,
      dailyLossLimitPct,
      maxConsecutiveLosses,
      pausedUntil: nextUtcMidnight,
    };
  }

  if (maxConsecutiveLosses > 0 && consecutiveLosses >= maxConsecutiveLosses) {
    const cooldownUntil = now + 4 * 3_600_000;
    return {
      triggered: true,
      reasonUk: `Спрацював Kill-Switch: ${consecutiveLosses} збиткових угод поспіль (ліміт ${maxConsecutiveLosses}).`,
      dailyPnlUsdt: Number(dailyPnlUsdt.toFixed(2)),
      dailyPnlPct: Number(dailyPnlPct.toFixed(2)),
      consecutiveLosses,
      dailyLossLimitPct,
      maxConsecutiveLosses,
      pausedUntil: cooldownUntil,
    };
  }

  return {
    triggered: false,
    reasonUk: null,
    dailyPnlUsdt: Number(dailyPnlUsdt.toFixed(2)),
    dailyPnlPct: Number(dailyPnlPct.toFixed(2)),
    consecutiveLosses,
    dailyLossLimitPct,
    maxConsecutiveLosses,
    pausedUntil: null,
  };
}

