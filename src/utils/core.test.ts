import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isValidAsciiApiKey, resolveAiAccessPolicy } from './aiAccessPolicy';
import {
  buildTradeCloseAlert,
  createInitialAutonomousState,
  isServerPortfolioAuthoritative,
  maskAutonomousStateForClient,
  mergeAlertLogs,
  mergeTabAnalytics,
  normalizeAutonomousState,
  runAutonomousBotTick,
  sanitizeTabViews,
  sendTelegramWithRetry,
  shouldPersistAwakeTickResult,
  shouldRunAwakeAutonomousCheck,
} from './autonomousEngine';
import {
  readAutonomousState,
  resolveBotControlAccess,
  resolveStorageBackend,
  writeAutonomousState,
} from './cloudStateStore';
import {
  calcATR,
  calcEMA,
  calcLinearRegressionChannel,
  calcLiquidityLevels,
  calcOrderBookImbalance,
  calcPearsonCorrelation,
  calcRSI,
  calcVolumeProfile,
  rebinVolumeProfileForChart,
  recalcChannelPosition,
} from './indicators';
import {
  analyzeConfluence,
  detectManipulationTrap,
  detectPostSweepSetup,
  generateSyntheticCandles,
} from './confluenceEngine';
import {
  TIMEFRAME_STRATEGY_PROFILES,
  applyEarlyBreakevenOnBarClose,
  assessSignalCorrelation,
  buildJournalDiagnostics,
  calcLiquidationPrice,
  calcUnrealizedPnl,
  closePositionManually,
  evaluateKillSwitch,
  evaluatePositionAcrossCandles,
  evaluatePositionTick,
  openPaperPosition,
  sanitizeStrategyGeometry,
  validateBarsForPosition,
  validateStrategyGeometry,
} from './paperTrading';
import {
  optimizeBacktestStrategy,
  runPortfolioBacktest,
  runWalkForwardBacktest,
} from './backtester';
import { fetchDirectBinanceAnalysis, parseDirectBinanceKlines } from './binanceDirectFallback';
import { applyLiveTickToCandles, isGridLabelClear, layoutAxisBadges, parseBinanceStreamTick } from './liveTicker';
import {
  evaluateBrowserAutoEntryGate,
  evaluateOverextensionGuard,
  evaluateSetupFreshness,
  isSessionResumeGap,
  pruneCooldownMap,
} from './setupFreshness';
import type { BotConfig, ClosedPaperTrade, PaperPosition, PortfolioState, SignalAnalysis } from './types';

test('resolveAiAccessPolicy: у development на ais-dev-* або localhost серверний ключ розблоковується автоматично', () => {
  const localRes = resolveAiAccessPolicy({
    nodeEnv: 'development',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    hostHeader: 'localhost:3000',
  });
  assert.equal(localRes.allowed, true);
  assert.equal(localRes.mode, 'ai_studio_dev_bypass');
  assert.equal(localRes.devAutoUnlock, true);
  assert.equal(localRes.apiKey, 'srv_key_123');

  const aisDevRes = resolveAiAccessPolicy({
    nodeEnv: 'development',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    hostHeader: 'ais-dev-abc123.europe-west2.run.app',
  });
  assert.equal(aisDevRes.allowed, true);
  assert.equal(aisDevRes.mode, 'ai_studio_dev_bypass');
  assert.equal(aisDevRes.devAutoUnlock, true);
});

test('resolveAiAccessPolicy: блокує доступ при підміні Host: localhost разом із x-forwarded-host: ais-pre-*.run.app', () => {
  const spoofedRes = resolveAiAccessPolicy({
    nodeEnv: 'development',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    hostHeader: 'localhost:3000',
    xForwardedHostHeader: 'ais-pre-btggg6any375oz2yqtocdz.europe-west2.run.app',
  });
  assert.equal(spoofedRes.allowed, false);
  assert.equal(spoofedRes.mode, 'guest_strict');
  assert.equal(spoofedRes.reason, 'guest_strict_blocked');
  assert.equal(spoofedRes.devAutoUnlock, false);
  assert.equal(spoofedRes.apiKey, null);
});

test('resolveAiAccessPolicy: у production серверний ключ заблокований для анонімних гостей, але BYOK і DEVELOPER_ACCESS_TOKEN працюють', () => {
  const anonProd = resolveAiAccessPolicy({
    nodeEnv: 'production',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    hostHeader: 'localhost:3000',
  });
  assert.equal(anonProd.allowed, false);
  assert.equal(anonProd.reason, 'guest_strict_blocked');
  assert.equal(anonProd.devAutoUnlock, false);

  const byokProd = resolveAiAccessPolicy({
    nodeEnv: 'production',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    clientApiKeyHeader: 'user_byok_456',
    hostHeader: 'ais-pre-public.run.app',
  });
  assert.equal(byokProd.allowed, true);
  assert.equal(byokProd.mode, 'byok');
  assert.equal(byokProd.apiKey, 'user_byok_456');

  const devTokenProd = resolveAiAccessPolicy({
    nodeEnv: 'production',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'srv_key_123',
    developerAccessTokenEnv: 'secret_dev_tok',
    developerAccessTokenHeader: 'secret_dev_tok',
    hostHeader: 'custom.domain.com',
  });
  assert.equal(devTokenProd.allowed, true);
  assert.equal(devTokenProd.mode, 'developer_token');
  assert.equal(devTokenProd.apiKey, 'srv_key_123');
});

test('Технічні індикатори: EMA, RSI, ATR та OrderBook Imbalance рахуються без NaN у робочому вікні', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 120, 1_760_000_000_000);
  const closes = candles.map((c) => c.close);
  const ema20 = calcEMA(closes, 20);
  const rsi = calcRSI(closes, 14);
  const atr = calcATR(candles, 14);

  const last = candles.length - 1;
  assert.ok(Number.isFinite(ema20[last]));
  assert.ok(rsi[last] >= 0 && rsi[last] <= 100);
  assert.ok(atr[last] > 0);

  const ob = calcOrderBookImbalance(
    [
      [100, 10],
      [99, 5],
    ],
    [
      [101, 5],
      [102, 5],
    ],
  );
  assert.ok(ob.imbalance > 0);
  assert.ok(ob.spreadPct > 0);
});

test('Ядро конфлюенсу формує коректну оцінку, 6 факторів і дотримується cooldown', () => {
  const candles = generateSyntheticCandles('ETHUSDT', '15m', 180, 1_760_000_000_000);
  const analysis = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    minConfidence: 50,
  });

  assert.equal(analysis.factors.length, 6);
  assert.ok(analysis.confidenceScore >= 0 && analysis.confidenceScore <= 100);
  assert.ok(analysis.riskRewardRatio >= 1.4);

  const cooled = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    minConfidence: 10,
    lastSignalTimestamp: candles[candles.length - 2].closeTime,
    cooldownMinutes: 60,
  });
  if (cooled.direction !== 'NEUTRAL') {
    assert.equal(cooled.lifecycle, 'COOLDOWN');
  }
});

test('Paper Trading: спот забороняє SHORT, фʼючерси рахують ліквідацію і переведення SL у беззбитковість на TP1', () => {
  const candles = generateSyntheticCandles('SOLUSDT', '15m', 160, 1_760_000_000_000);
  const baseSignal = analyzeConfluence({
    symbol: 'SOLUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
  });

  const forcedShort = { ...baseSignal, direction: 'SHORT' as const };
  const spotConfig: BotConfig = {
    watchlist: ['SOLUSDT'],
    marketMode: 'spot',
    timeframe: '15m',
    minConfidence: 68,
    cooldownMinutes: 30,
    riskPerTradePct: 2,
    leverage: 1,
    autoBreakevenAtTp1: true,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const emptyPortfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 10_000,
    positions: [],
    closedTrades: [],
  };

  const spotReject = openPaperPosition(emptyPortfolio, forcedShort, spotConfig);
  assert.ok(spotReject.error);

  const liqLong = calcLiquidationPrice(100, 10, 'LONG');
  assert.ok(liqLong !== null && liqLong > 89 && liqLong < 92);

  const futuresConfig: BotConfig = { ...spotConfig, marketMode: 'futures', leverage: 5 };
  const forcedLong = {
    ...baseSignal,
    direction: 'LONG' as const,
    entryPrice: 100,
    stopLoss: 95,
    takeProfit1: 106,
    takeProfit2: 112,
  };
  const opened = openPaperPosition(emptyPortfolio, forcedLong, futuresConfig, 1000);
  assert.ok(opened.position);
  assert.ok(opened.portfolio.balanceUsdt < 10_000);

  // Частковий вихід 50% на TP1 + беззбитковість + ATR трейлінг-стоп
  const trailCfg: BotConfig = {
    ...futuresConfig,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
  };
  const tp1Tick = evaluatePositionTick(opened.position!, 106.5, 99.5, trailCfg, 2000, 1.0);
  assert.ok(tp1Tick.updatedPos?.tp1Hit);
  assert.ok(tp1Tick.updatedPos?.breakevenActive);
  assert.ok(tp1Tick.updatedPos?.trailingActive);
  assert.equal(tp1Tick.closedTrades.length, 1);
  assert.equal(tp1Tick.closedTrades[0].exitReason, 'TP1_PARTIAL');
  assert.ok(tp1Tick.releasedCapitalUsdt > 0);
  // Залишилась рівно половина позиції після 50% фіксації на TP1
  assert.ok(Math.abs(tp1Tick.updatedPos!.quantity - opened.position!.quantity * 0.5) < 1e-8);
  assert.ok(Math.abs(tp1Tick.updatedPos!.marginUsdt - opened.position!.marginUsdt * 0.5) < 1e-8);
  assert.ok(tp1Tick.updatedPos!.stopLoss > opened.position!.entryPrice);

  // Трейлінг підтягується вище на наступній бичачій свічці та спрацьовує на відкаті
  const ratchetTick = evaluatePositionTick(
    tp1Tick.updatedPos!,
    110.5,
    106.0,
    trailCfg,
    3000,
    1.0,
  );
  assert.ok(ratchetTick.updatedPos !== null);
  assert.ok(ratchetTick.updatedPos!.stopLoss >= 109.0 - 1e-6);

  const trailExitTick = evaluatePositionTick(
    ratchetTick.updatedPos!,
    109.5,
    108.5,
    trailCfg,
    4000,
    1.0,
  );
  assert.equal(trailExitTick.updatedPos, null);
  assert.equal(trailExitTick.closedTrades.length, 1);
  assert.equal(trailExitTick.closedTrades[0].exitReason, 'STOP_LOSS');
  assert.ok(trailExitTick.releasedCapitalUsdt > 0);

  // Ручний режим: фіксована маржа в конфігурації + індивідуальне перевизначення на угоду
  const fixedCfg: BotConfig = {
    ...futuresConfig,
    positionSizingMode: 'fixed_margin',
    fixedMarginUsdt: 250,
    leverage: 10,
  };
  const openedFixed = openPaperPosition(emptyPortfolio, forcedLong, fixedCfg, 3000);
  assert.ok(openedFixed.position);
  assert.equal(openedFixed.position!.marginUsdt, 250);
  assert.equal(openedFixed.position!.leverage, 10);
  assert.equal(Math.round(openedFixed.position!.notionalUsdt), 2500);

  const openedManual = openPaperPosition(emptyPortfolio, forcedLong, futuresConfig, 4000, 0.0004, {
    marginUsdt: 300,
    leverage: 8,
  });
  assert.ok(openedManual.position);
  assert.equal(openedManual.position!.marginUsdt, 300);
  assert.equal(openedManual.position!.leverage, 8);
  assert.equal(Math.round(openedManual.position!.notionalUsdt), 2400);

  const tooBigManual = openPaperPosition(emptyPortfolio, forcedLong, futuresConfig, 5000, 0.0004, {
    marginUsdt: 10_500,
    leverage: 5,
  });
  assert.ok(tooBigManual.error);
});

test('evaluatePositionAcrossCandles: перевіряє пропущені свічки хронологічно та ігнорує тінь до входу на свічці відкриття', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 150, 1_760_000_000_000);
  const sig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
  });
  const cfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 60,
    cooldownMinutes: 15,
    riskPerTradePct: 2,
    leverage: 5,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const portfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 10_000,
    positions: [],
    closedTrades: [],
  };
  const opened = openPaperPosition(
    portfolio,
    {
      ...sig,
      direction: 'LONG',
      entryPrice: 100,
      stopLoss: 96,
      takeProfit1: 105,
      takeProfit2: 112,
    },
    cfg,
    10_500,
    0,
  );
  assert.ok(opened.position);

  // Свічка 1 (відкрилась о 10_000, до входу о 10_500 мала глибокий low=94, але close=101) — не повинна закрити по SL
  // Свічка 2 (відкрилась о 20_000) пробиває TP1=105
  // Свічка 3 (відкрилась о 30_000) доходить до TP2=112
  const res = evaluatePositionAcrossCandles(
    opened.position!,
    [
      { openTime: 10_000, closeTime: 19_999, high: 102, low: 94, close: 101 },
      { openTime: 20_000, closeTime: 29_999, high: 106, low: 100.5, close: 105.5 },
      { openTime: 30_000, closeTime: 39_999, high: 113, low: 105, close: 112.5 },
    ],
    cfg,
    1.0,
  );

  assert.equal(res.updatedPos, null);
  assert.equal(res.closedTrades.length, 2);
  assert.equal(res.closedTrades[0].exitReason, 'TP1_PARTIAL');
  assert.equal(res.closedTrades[1].exitReason, 'TP2');
  assert.ok(res.releasedCapitalUsdt > opened.position!.marginUsdt);
});

test('Walk-Forward бектестер коректно завершує глибокий прогін з реальним старшим ТФ', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 600, 1_760_000_000_000);
  const higherCandles = generateSyntheticCandles('BTCUSDT', '1h', 300, 1_760_000_000_000 - 150 * 3_600_000);
  const cfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 55,
    cooldownMinutes: 15,
    riskPerTradePct: 1.5,
    leverage: 3,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    positionSizingMode: 'fixed_margin',
    fixedMarginUsdt: 400,
    autoPaperTrade: true,
    bnbFeeDiscount: false,
  };
  const res = runWalkForwardBacktest({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    higherCandles,
    config: cfg,
  });
  assert.ok(res.barsTested >= 450);
  assert.equal(res.higherTfBarsTested, 300);
  assert.ok(res.equityCurve.length === res.barsTested);
  assert.ok(res.maxDrawdownPct >= 0);
});

test('FRVP (POC, VAH, VAL): профіль обсягу рахує Value Area та інтегрується в ядро конфлюенсу', () => {
  const candles = generateSyntheticCandles('ETHUSDT', '15m', 200, 1_760_000_000_000);
  const vp = calcVolumeProfile(candles, 24, 150);
  assert.ok(vp !== null);
  assert.equal(vp!.windowBars, 150);
  assert.equal(vp!.buckets.length, 24);
  assert.ok(vp!.val <= vp!.poc && vp!.poc <= vp!.vah);
  const vaVol = vp!.buckets.filter((b) => b.isInValueArea).reduce((s, b) => s + b.volume, 0);
  assert.ok(vaVol / vp!.totalVolume >= 0.68);

  const analysis = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
  });
  assert.ok(analysis.volumeProfile);
  assert.ok(Array.isArray(analysis.recentReturns) && analysis.recentReturns.length >= 20);
});

test('Фільтр кореляції між активами виявляє дублювання ризику та застосовує політику', () => {
  const baseReturns = Array.from({ length: 40 }, (_, i) => Math.sin(i * 0.4) * 0.012 + 0.001);
  const correlatedReturns = baseReturns.map((r, i) => r * 1.15 + (i % 2 === 0 ? 0.0005 : -0.0004));
  const corr = calcPearsonCorrelation(baseReturns, correlatedReturns);
  assert.ok(corr !== null && corr > 0.95);

  const candles = generateSyntheticCandles('SOLUSDT', '15m', 120, 1_760_000_000_000);
  const sigBtc = {
    ...analyzeConfluence({
      symbol: 'BTCUSDT',
      marketMode: 'futures',
      timeframe: '15m',
      candles,
      dataSource: 'offline_sim',
    }),
    symbol: 'BTCUSDT',
    direction: 'LONG' as const,
    recentReturns: baseReturns,
  };
  const sigSol = {
    ...sigBtc,
    symbol: 'SOLUSDT',
    direction: 'LONG' as const,
    recentReturns: correlatedReturns,
  };

  const cfg: BotConfig = {
    watchlist: ['BTCUSDT', 'SOLUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 65,
    cooldownMinutes: 30,
    riskPerTradePct: 1.5,
    leverage: 5,
    autoBreakevenAtTp1: true,
    autoPaperTrade: true,
    bnbFeeDiscount: false,
    correlationFilterEnabled: true,
    correlationThreshold: 0.78,
    correlationAction: 'halve',
  };

  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    sigBtc,
    cfg,
    1000,
  );
  assert.ok(opened.position);

  const signalsBySymbol = new Map([
    ['BTCUSDT', sigBtc],
    ['SOLUSDT', sigSol],
  ]);

  const halveRes = assessSignalCorrelation({
    candidate: sigSol,
    positions: opened.portfolio.positions,
    signalsBySymbol,
    config: cfg,
  });
  assert.equal(halveRes.shouldWarn, true);
  assert.equal(halveRes.shouldHalve, true);
  assert.equal(halveRes.blocked, false);

  const blockRes = assessSignalCorrelation({
    candidate: sigSol,
    positions: opened.portfolio.positions,
    signalsBySymbol,
    config: { ...cfg, correlationAction: 'block' },
  });
  assert.equal(blockRes.blocked, true);

  // Граничний випадок: першою йде протилежна позиція (ETH SHORT) із вищою абсолютною кореляцією,
  // а другою — реальний дублікат ризику (SOL LONG) із трохи нижчою кореляцією.
  const altReturns = baseReturns.map((r, i) => r * 0.92 + (i % 3 === 0 ? 0.003 : -0.002));
  const sigEthShort = {
    ...sigBtc,
    symbol: 'ETHUSDT',
    direction: 'SHORT' as const,
    recentReturns: baseReturns.map((r) => r * 1.01),
  };
  const sigSolDup = {
    ...sigBtc,
    symbol: 'SOLUSDT',
    direction: 'LONG' as const,
    recentReturns: altReturns,
  };
  const openedEthShort = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    sigEthShort,
    cfg,
    1000,
  );
  const openedBoth = openPaperPosition(openedEthShort.portfolio, sigSolDup, cfg, 2000);
  assert.ok(openedBoth.position);

  const mixedMap = new Map<string, SignalAnalysis>([
    ['BTCUSDT', sigBtc],
    ['ETHUSDT', sigEthShort],
    ['SOLUSDT', sigSolDup],
  ]);
  const mixedRes = assessSignalCorrelation({
    candidate: sigBtc,
    positions: openedBoth.portfolio.positions,
    signalsBySymbol: mixedMap,
    config: { ...cfg, correlationAction: 'block' },
  });
  assert.equal(mixedRes.sameRiskDirection, true);
  assert.equal(mixedRes.pairedSymbol, 'SOLUSDT');
  assert.equal(mixedRes.blocked, true);
});

test('Торговий щоденник MAE / MFE відстежує екстремуми позиції та будує діагностику', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 120, 1_760_000_000_000);
  const sig = {
    ...analyzeConfluence({
      symbol: 'BTCUSDT',
      marketMode: 'futures',
      timeframe: '15m',
      candles,
      dataSource: 'offline_sim',
    }),
    direction: 'LONG' as const,
    entryPrice: 100,
    stopLoss: 94,
    takeProfit1: 106,
    takeProfit2: 110,
  };
  const cfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 60,
    cooldownMinutes: 15,
    riskPerTradePct: 2,
    leverage: 3,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: false,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    sig,
    cfg,
    1000,
    0,
  );
  assert.ok(opened.position);
  assert.equal(opened.position!.timeframe, '15m');

  // Спочатку просів до 97 (-3% MAE), потім зріст до 104 (+4% MFE), потім закриття на TP2=110
  const tick1 = evaluatePositionTick(opened.position!, 104, 97, cfg, 2000);
  assert.ok(tick1.updatedPos);
  assert.equal(tick1.updatedPos!.maePct, 3);
  assert.equal(tick1.updatedPos!.mfePct, 4);

  const tick2 = evaluatePositionTick(tick1.updatedPos!, 110.5, 102, cfg, 3000);
  assert.equal(tick2.updatedPos, null);
  assert.equal(tick2.closedTrades.length, 1);
  assert.equal(tick2.closedTrades[0].timeframe, '15m');
  assert.equal(tick2.closedTrades[0].maePct, 3);
  assert.ok((tick2.closedTrades[0].mfePct ?? 0) >= 10);
  assert.ok((tick2.closedTrades[0].captureRatioPct ?? 0) > 85);

  const diag = buildJournalDiagnostics(tick2.closedTrades);
  assert.equal(diag.totalCount, 1);
  assert.equal(diag.avgMaePct, 3);
  assert.ok(diag.insightUk.length > 10);
});

test('Точність FRVP (28 / 56 / Авто по ATR) та візуальне перерозбиття на 32–48 смужок зберігають обсяг', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 200, 1_760_000_000_000);
  const vpStd = calcVolumeProfile(candles, undefined, 160, 'standard');
  const vpHigh = calcVolumeProfile(candles, undefined, 160, 'high');
  const vpAuto = calcVolumeProfile(candles, undefined, 160, 'atr_auto');

  assert.ok(vpStd && vpHigh && vpAuto);
  assert.equal(vpStd.buckets.length, 28);
  assert.equal(vpHigh.buckets.length, 56);
  assert.ok(vpAuto.buckets.length >= 32 && vpAuto.buckets.length <= 64);

  const rebinned = rebinVolumeProfileForChart(vpHigh, 40);
  assert.equal(rebinned.length, 40);
  const origVol = vpHigh.buckets.reduce((s, b) => s + b.volume, 0);
  const rebinVol = rebinned.reduce((s, b) => s + b.volume, 0);
  assert.ok(Math.abs(origVol - rebinVol) / origVol < 1e-6);

  const sigHigh = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    frvpPrecision: 'high',
  });
  assert.equal(sigHigh.volumeProfile?.binsCount, 56);
  assert.equal(sigHigh.volumeProfile?.precisionMode, 'high');
});

test('Фільтр маніпуляцій: detectManipulationTrap розпізнає Anti-Whip та SFP (хибні пробої)', () => {
  const baseTime = 1_760_000_000_000;
  const makeBar = (i: number, open: number, high: number, low: number, close: number) => ({
    openTime: baseTime + i * 900_000,
    closeTime: baseTime + (i + 1) * 900_000 - 1,
    open,
    high,
    low,
    close,
    volume: 100,
    quoteVolume: 100 * close,
    trades: 200,
    takerBuyBaseVolume: 50,
    takerBuyQuoteVolume: 50 * close,
  });

  // 1. Чиста консолідація 100..102 (ATR ~ 2)
  const cleanBars = Array.from({ length: 42 }, (_, i) =>
    makeBar(i, 100.8, 102.0, 100.0, i % 2 === 0 ? 101.2 : 100.8),
  );
  assert.equal(detectManipulationTrap(cleanBars, 2).active, false);

  // 2. Anti-Whip: спочатку винос вище 102 до 106, потім злив нижче 100 до 96, повернення у 101
  const whipBars = [
    ...cleanBars.slice(0, 36),
    makeBar(36, 101.2, 106.0, 101.0, 102.2),
    makeBar(37, 102.2, 102.5, 96.0, 99.5),
    makeBar(38, 99.5, 101.4, 99.2, 101.0),
    makeBar(39, 101.0, 101.5, 100.4, 101.2),
    makeBar(40, 101.2, 101.6, 100.6, 101.1),
    makeBar(41, 101.1, 101.4, 100.5, 101.0),
  ];
  const whipRes = detectManipulationTrap(whipBars, 2);
  assert.equal(whipRes.active, true);
  assert.equal(whipRes.kind, 'anti_whip');
  assert.deepEqual(whipRes.blockedDirections, ['LONG', 'SHORT']);

  // 3. SFP High: прокол вище 102 (до 104.2) із закриттям назад під 102 -> блокує LONG
  const sfpHighBars = [
    ...cleanBars.slice(0, 40),
    makeBar(40, 101.4, 104.2, 101.2, 101.5),
    makeBar(41, 101.5, 101.8, 100.9, 101.2),
  ];
  const sfpHighRes = detectManipulationTrap(sfpHighBars, 2);
  assert.equal(sfpHighRes.active, true);
  assert.equal(sfpHighRes.kind, 'sweep_high');
  assert.deepEqual(sfpHighRes.blockedDirections, ['LONG']);

  // 4. SFP Low: прокол нижче 100 (до 97.8) із закриттям назад над 100 -> блокує SHORT
  const sfpLowBars = [
    ...cleanBars.slice(0, 40),
    makeBar(40, 100.6, 100.9, 97.8, 100.5),
    makeBar(41, 100.5, 101.1, 100.2, 100.9),
  ];
  const sfpLowRes = detectManipulationTrap(sfpLowBars, 2);
  assert.equal(sfpLowRes.active, true);
  assert.equal(sfpLowRes.kind, 'sweep_low');
  assert.deepEqual(sfpLowRes.blockedDirections, ['SHORT']);
});

test('Жорсткий ліміт позицій в один напрямок дозволяє макс. 2 LONG, але дозволяє SHORT', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 120, 1_760_000_000_000);
  const baseSig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    antiManipulationEnabled: false,
  });
  const cfg: BotConfig = {
    watchlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 60,
    cooldownMinutes: 15,
    riskPerTradePct: 1.5,
    maxMarginSharePct: 10,
    leverage: 5,
    autoBreakevenAtTp1: true,
    maxSameDirectionPositions: 2,
    autoPaperTrade: true,
    bnbFeeDiscount: false,
  };
  let portfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 10_000,
    positions: [],
    closedTrades: [],
  };

  const r1 = openPaperPosition(portfolio, { ...baseSig, symbol: 'BTCUSDT', direction: 'LONG' }, cfg, 1000);
  assert.ok(r1.position);
  portfolio = r1.portfolio;

  const r2 = openPaperPosition(portfolio, { ...baseSig, symbol: 'ETHUSDT', direction: 'LONG' }, cfg, 2000);
  assert.ok(r2.position);
  portfolio = r2.portfolio;

  const r3 = openPaperPosition(portfolio, { ...baseSig, symbol: 'SOLUSDT', direction: 'LONG' }, cfg, 3000);
  assert.equal(r3.position, undefined);
  assert.ok(r3.error && r3.error.includes('2'));

  // Протилежний напрямок SHORT не заблокований лімітом LONG
  const r4 = openPaperPosition(portfolio, { ...baseSig, symbol: 'XRPUSDT', direction: 'SHORT' }, cfg, 4000);
  assert.ok(r4.position);
  assert.equal(r4.portfolio.positions.length, 3);
});

test('Паралельний канал ціни (OLS): коректно розпізнає висхідний, низхідний та боковий канали', () => {
  const baseTime = 1_760_000_000_000;
  const makeSeries = (slope: number, amp: number, n = 80) =>
    Array.from({ length: n }, (_, i) => {
      const c = 100 + slope * i + Math.sin(i * 0.55) * amp;
      return {
        openTime: baseTime + i * 900_000,
        closeTime: baseTime + (i + 1) * 900_000 - 1,
        open: c - 0.1,
        high: c + 0.3,
        low: c - 0.3,
        close: c,
        volume: 100,
        quoteVolume: 100 * c,
        trades: 50,
        takerBuyBaseVolume: 50,
        takerBuyQuoteVolume: 50 * c,
      };
    });

  const asc = calcLinearRegressionChannel(makeSeries(0.35, 0.8), 80, 2.0);
  assert.ok(asc !== null);
  assert.equal(asc!.trend, 'ascending');
  assert.ok(asc!.r2 > 0.8);
  assert.ok(asc!.lower < asc!.midline && asc!.midline < asc!.upper);
  assert.ok(asc!.endMid > asc!.startMid);

  const desc = calcLinearRegressionChannel(makeSeries(-0.35, 0.8), 80, 2.0);
  assert.ok(desc !== null);
  assert.equal(desc!.trend, 'descending');
  assert.ok(desc!.r2 > 0.8);
  assert.ok(desc!.endMid < desc!.startMid);

  const flat = calcLinearRegressionChannel(makeSeries(0, 1.5), 80, 2.0);
  assert.ok(flat !== null);
  assert.equal(flat!.trend, 'flat');
  assert.ok(flat!.r2 < 0.25);
});

test('detectManipulationTrap: адаптує вікно пошуку AMD під таймфрейм (5m vs 1h vs 4h)', () => {
  const baseTime = 1_760_000_000_000;
  const makeBar = (i: number, open: number, high: number, low: number, close: number) => ({
    openTime: baseTime + i * 3_600_000,
    closeTime: baseTime + (i + 1) * 3_600_000 - 1,
    open,
    high,
    low,
    close,
    volume: 100,
    quoteVolume: 100 * close,
    trades: 200,
    takerBuyBaseVolume: 50,
    takerBuyQuoteVolume: 50 * close,
  });

  // Подвійний винос стався 8 барів тому (індекс 42-43 із 50).
  // На 5m (вікно 12) він ще активний; на 1h (вікно 6) і 4h (вікно 4) вже поза вікном і не блокує ринок.
  const bars = Array.from({ length: 50 }, (_, i) =>
    makeBar(i, 100.8, 102.0, 100.0, i % 2 === 0 ? 101.2 : 100.8),
  );
  bars[41] = makeBar(41, 101.2, 106.5, 100.8, 102.0);
  bars[42] = makeBar(42, 102.0, 102.4, 95.5, 100.9);

  const trap5m = detectManipulationTrap(bars, 2, '5m');
  const trap1h = detectManipulationTrap(bars, 2, '1h');
  const trap4h = detectManipulationTrap(bars, 2, '4h');

  assert.equal(trap5m.active, true);
  assert.equal(trap5m.kind, 'anti_whip');
  assert.equal(trap1h.active, false);
  assert.equal(trap4h.active, false);
});

test('detectPostSweepSetup: фіксує AMD-дистрибуцію (SHORT) й акумуляцію (LONG) після зняття ліквідності та поважає канал', () => {
  const baseTime = 1_760_000_000_000;
  const makeBar = (i: number, open: number, high: number, low: number, close: number) => ({
    openTime: baseTime + i * 900_000,
    closeTime: baseTime + (i + 1) * 900_000 - 1,
    open,
    high,
    low,
    close,
    volume: 150,
    quoteVolume: 150 * close,
    trades: 200,
    takerBuyBaseVolume: close >= open ? 95 : 55,
    takerBuyQuoteVolume: 150 * close * 0.5,
  });

  // Консолідація 100..102 (ATR ~ 2)
  const base = Array.from({ length: 42 }, (_, i) =>
    makeBar(i, 100.8, 102.0, 100.0, i % 2 === 0 ? 101.2 : 100.8),
  );

  // 1. AMD Short: винос вгору до 105.5 (бар 42), злам структури вниз (бар 43), відкат/ретест (44), дистрибуція вниз (45)
  const amdShortBars = [
    ...base,
    makeBar(42, 101.3, 105.5, 101.2, 102.4),
    makeBar(43, 102.4, 102.6, 99.6, 100.1),
    makeBar(44, 100.1, 101.7, 100.0, 101.4),
    makeBar(45, 101.4, 101.5, 99.8, 100.3),
  ];
  const shortRes = detectPostSweepSetup(amdShortBars, 2.0, '15m');
  assert.equal(shortRes.active, true);
  assert.equal(shortRes.direction, 'SHORT');
  assert.ok(shortRes.sweepLevel >= 105.5);

  // Якщо ціна вже на самій підлозі якісного каналу (positionPct <= 14), SHORT не пропонується
  const floorChannel = {
    windowBars: 80,
    startIndexOffset: 0,
    endIndexOffset: 45,
    startUpper: 110,
    endUpper: 110,
    startMid: 105,
    endMid: 105,
    startLower: 100,
    endLower: 100,
    upper: 110,
    midline: 105,
    lower: 100,
    slopePctPerBar: 0,
    r2: 0.72,
    trend: 'flat' as const,
    positionPct: 8,
    channelWidthPct: 9.5,
    labelUk: 'Боковий канал (R² 0.72)',
    summaryUk: 'Боковий канал',
  };
  const suppressedFloor = detectPostSweepSetup(amdShortBars, 2.0, '15m', floorChannel);
  assert.equal(suppressedFloor.active, false);

  // 2. AMD Long: винос вниз до 96.2 (бар 42), злам вгору (43), стабілізація (44-45)
  const amdLongBars = [
    ...base,
    makeBar(42, 100.7, 100.9, 96.2, 99.7),
    makeBar(43, 99.7, 102.2, 99.5, 101.9),
    makeBar(44, 101.9, 102.0, 100.6, 100.9),
    makeBar(45, 100.9, 102.1, 100.7, 101.8),
  ];
  const longRes = detectPostSweepSetup(amdLongBars, 2.0, '15m');
  assert.equal(longRes.active, true);
  assert.equal(longRes.direction, 'LONG');

  // 3. Якщо остання свічка сама по собі вибухова (>= 2.35 ATR), рання активація заборонена
  const wildLatest = [...amdShortBars.slice(0, -1), makeBar(45, 102.5, 103.5, 97.5, 98.5)];
  assert.equal(detectPostSweepSetup(wildLatest, 2.0, '15m').active, false);
});

test('recalcChannelPosition і calcUnrealizedPnl (BNB знижка) рахують точно', () => {
  const series = Array.from({ length: 60 }, (_, i) => {
    const c = 100 + i * 0.2 + Math.sin(i * 0.7) * 0.8;
    return {
      openTime: 1_760_000_000_000 + i * 900_000,
      closeTime: 1_760_000_000_000 + (i + 1) * 900_000 - 1,
      open: c - 0.1,
      high: c + 0.5,
      low: c - 0.5,
      close: c,
      volume: 100,
      quoteVolume: 10_000,
      trades: 20,
      takerBuyBaseVolume: 50,
      takerBuyQuoteVolume: 5000,
    };
  });
  const ch = calcLinearRegressionChannel(series, 60, 2.0);
  assert.ok(ch !== null && ch!.upper > ch!.lower);
  assert.equal(ch!.endIndexOffset, 59);
  const updated = recalcChannelPosition(ch!, ch!.upper);
  assert.equal(updated.positionPct, 100);

  const pos = {
    id: 'p1',
    symbol: 'BTCUSDT',
    timeframe: '15m' as const,
    marketMode: 'spot' as const,
    direction: 'LONG' as const,
    entryPrice: 100,
    quantity: 10,
    notionalUsdt: 1000,
    marginUsdt: 1000,
    leverage: 1,
    stopLoss: 95,
    initialStopLoss: 95,
    takeProfit1: 105,
    takeProfit2: 110,
    liquidationPrice: null,
    tp1Hit: false,
    breakevenActive: false,
    entryFeeUsdt: 1,
    openedAt: 1000,
    confidenceScore: 75,
    regime: 'trending_bull' as const,
  };
  const stdPnl = calcUnrealizedPnl(pos, 110, false);
  const bnbPnl = calcUnrealizedPnl(pos, 110, true);
  assert.ok(bnbPnl.netPnlUsdt > stdPnl.netPnlUsdt);
});

test('calcLiquidityLevels: визначає PDH/PDL, PWH/PWL, Swing та фіксує зняття PDH у пастці', () => {
  const hourMs = 3_600_000;
  // Починаємо рівно з початку UTC-тижня (четвер + 3 дні = понеділок 2025-10-13 00:00Z = 1760313600000)
  const mondayStart = 1_760_313_600_000;
  const totalHours = 10 * 24; // 10 діб по 1h свічці -> є і попередній тиждень, і попередній UTC-день
  const candles = Array.from({ length: totalHours }, (_, i) => {
    const openTime = mondayStart + i * hourMs;
    const dayKey = Math.floor(openTime / 86_400_000);
    const lastDayKey = Math.floor((mondayStart + (totalHours - 1) * hourMs) / 86_400_000);
    const isPrevDay = dayKey === lastDayKey - 1;
    const isCurDay = dayKey === lastDayKey;
    const high = isPrevDay ? 105 : isCurDay ? 103.5 : 103;
    const low = isPrevDay ? 95 : isCurDay ? 101.5 : 97;
    return {
      openTime,
      closeTime: openTime + hourMs - 1,
      open: isCurDay ? 102.5 : 100,
      high,
      low,
      close: isCurDay ? 102.8 : 101,
      volume: 150,
      quoteVolume: 15_000,
      trades: 40,
      takerBuyBaseVolume: 75,
      takerBuyQuoteVolume: 7500,
    };
  });

  // На передостанній свічці пробиваємо PDH=105 догори (105.8) і повертаємось назад під 105
  const lastIdx = candles.length - 1;
  candles[lastIdx - 1] = {
    ...candles[lastIdx - 1],
    open: 103.0,
    high: 105.8,
    low: 102.5,
    close: 103.5,
  };
  candles[lastIdx] = {
    ...candles[lastIdx],
    open: 103.5,
    high: 104.0,
    low: 102.5,
    close: 103.2,
  };

  const liq = calcLiquidityLevels(candles, '1h');
  assert.ok(liq !== null);
  assert.equal(liq!.pdhSource, 'prev_utc_day');
  assert.equal(liq!.pdh, 105);
  assert.equal(liq!.pdl, 95);
  assert.ok(liq!.pwh !== null && liq!.pwl !== null);
  assert.equal(liq!.sweptPdhRecently, true);
  assert.equal(liq!.sweptPdlRecently, false);

  const trap = detectManipulationTrap(candles, 2.0, '1h', liq);
  assert.equal(trap.active, true);
  assert.equal(trap.kind, 'sweep_high');
  assert.ok(trap.detailUk.includes('PDH'));
});

test('evaluateKillSwitch: зупиняє автоторгівлю при денній просадці або серії стопів і відновлюється після ручного скидання', () => {
  const now = 1_760_443_200_000; // середина UTC-дня
  const makeLossTrade = (id: string, closedAt: number, netPnlUsdt: number): ClosedPaperTrade => ({
    id,
    symbol: 'BTCUSDT',
    timeframe: '15m',
    marketMode: 'futures',
    direction: 'LONG',
    entryPrice: 100,
    exitPrice: netPnlUsdt < 0 ? 96 : 105,
    quantity: 10,
    notionalUsdt: 1000,
    marginUsdt: 200,
    leverage: 5,
    exitReason: netPnlUsdt < 0 ? 'STOP_LOSS' : 'TP2',
    grossPnlUsdt: netPnlUsdt,
    feesUsdt: 0,
    netPnlUsdt,
    pnlPct: (netPnlUsdt / 200) * 100,
    openedAt: closedAt - 600_000,
    closedAt,
    confidenceScore: 72,
  });

  const baseCfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 68,
    cooldownMinutes: 30,
    riskPerTradePct: 1.5,
    leverage: 5,
    autoBreakevenAtTp1: true,
    autoPaperTrade: true,
    bnbFeeDiscount: false,
    dailyLossLimitPct: 5,
    maxConsecutiveLosses: 3,
  };

  // 1. 3 стопи поспіль (сумарно -300 USDT при балансі 9700 -> -3% < ліміту -5%, але серія = 3)
  const streakPortfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 9_700,
    positions: [],
    closedTrades: [
      makeLossTrade('t3', now - 60_000, -100),
      makeLossTrade('t2', now - 120_000, -100),
      makeLossTrade('t1', now - 180_000, -100),
    ],
  };
  const ksStreak = evaluateKillSwitch(streakPortfolio, baseCfg, now);
  assert.equal(ksStreak.triggered, true);
  assert.equal(ksStreak.consecutiveLosses, 3);
  assert.ok(ksStreak.reasonUk?.includes('3 збиткових угод поспіль'));

  // 2. Ручне відновлення (killSwitchResetAt > часу останніх стопів) скидає блокування
  const resetPortfolio: PortfolioState = {
    ...streakPortfolio,
    killSwitchResetAt: now - 10_000,
  };
  const ksReset = evaluateKillSwitch(resetPortfolio, baseCfg, now);
  assert.equal(ksReset.triggered, false);
  assert.equal(ksReset.consecutiveLosses, 0);

  // 3. Денний ліміт збитку (-600 USDT з 10_000 -> -6.0% <= -5%)
  const ddPortfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 9_400,
    positions: [],
    closedTrades: [makeLossTrade('big', now - 30_000, -600)],
  };
  const ksDaily = evaluateKillSwitch(ddPortfolio, { ...baseCfg, maxConsecutiveLosses: 0 }, now);
  assert.equal(ksDaily.triggered, true);
  assert.ok(ksDaily.dailyPnlPct <= -5);
  assert.ok(ksDaily.reasonUk?.includes('денна просадка'));
});

test('mtfStrictGate і налаштовувані ATR-мультиплікатори керують допусками та геометрією R:R', () => {
  const baseTime = 1_760_000_000_000;
  // Старший ТФ у чіткому ведмежому тренді (ціна падає впродовж 120 годин)
  const htfBear = Array.from({ length: 120 }, (_, i) => {
    const close = 200 - i * 0.45;
    return {
      openTime: baseTime + i * 3_600_000,
      closeTime: baseTime + (i + 1) * 3_600_000 - 1,
      open: close + 0.3,
      high: close + 0.6,
      low: close - 0.3,
      close,
      volume: 500,
      quoteVolume: 500 * close,
      trades: 80,
      takerBuyBaseVolume: 180,
      takerBuyQuoteVolume: 180 * close,
    };
  });

  // Молодший ТФ дав короткий бичачий відскок угору наприкінці
  const ltfBull = Array.from({ length: 140 }, (_, i) => {
    const base = i < 100 ? 155 - i * 0.2 : 135 + (i - 100) * 0.55;
    return {
      openTime: baseTime + i * 900_000,
      closeTime: baseTime + (i + 1) * 900_000 - 1,
      open: base - 0.2,
      high: base + 0.4,
      low: base - 0.3,
      close: base,
      volume: 300 + (i > 125 ? 400 : 0),
      quoteVolume: 300 * base,
      trades: 50,
      takerBuyBaseVolume: i > 125 ? 520 : 160,
      takerBuyQuoteVolume: 200 * base,
    };
  });

  const strictRes = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles: ltfBull,
    higherCandles: htfBear,
    dataSource: 'offline_sim',
    minConfidence: 55,
    mtfStrictGate: true,
    antiManipulationEnabled: false,
    slAtrMult: 1.5,
    tp1AtrMult: 2.8,
    tp2AtrMult: 5.0,
  });

  assert.ok(strictRes.riskRewardRatio >= 2.5);
  if (strictRes.direction === 'LONG') {
    assert.equal(strictRes.lifecycle, 'WAIT');
    assert.ok(strictRes.summaryUk.includes('MTF-фільтр'));
  }

  const defaultRR = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles: ltfBull,
    higherCandles: htfBear,
    dataSource: 'offline_sim',
    minConfidence: 55,
    slAtrMult: 1.5,
    tp1AtrMult: 2.1,
    tp2AtrMult: 3.6,
  });
  assert.ok(strictRes.riskRewardRatio > defaultRR.riskRewardRatio);
});

test('optimizeBacktestStrategy та runPortfolioBacktest ранжують параметри й симулюють мультивалютний портфель', () => {
  const baseTs = 1_760_000_000_000;
  const btc = generateSyntheticCandles('BTCUSDT', '15m', 260, baseTs, 1);
  const eth = generateSyntheticCandles('ETHUSDT', '15m', 260, baseTs, 3);
  const btcHtf = generateSyntheticCandles('BTCUSDT', '1h', 160, baseTs, 1);

  const cfg: BotConfig = {
    watchlist: ['BTCUSDT', 'ETHUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 60,
    cooldownMinutes: 15,
    riskPerTradePct: 1.5,
    leverage: 3,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    slAtrMult: 1.5,
    tp1AtrMult: 2.1,
    tp2AtrMult: 3.6,
    dailyLossLimitPct: 5,
    maxConsecutiveLosses: 3,
    maxSameDirectionPositions: 2,
    correlationFilterEnabled: true,
    correlationAction: 'halve',
    autoPaperTrade: true,
    bnbFeeDiscount: false,
  };

  const optRows = optimizeBacktestStrategy({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles: btc,
    higherCandles: btcHtf,
    baseConfig: cfg,
  });
  assert.equal(optRows.length, 30);
  assert.ok(typeof optRows[0].profitFactor === 'number');
  assert.ok(typeof optRows[0].slAtrMult === 'number');

  const portfolioBt = runPortfolioBacktest({
    datasets: [
      { symbol: 'BTCUSDT', candles: btc, higherCandles: btcHtf },
      { symbol: 'ETHUSDT', candles: eth },
    ],
    marketMode: 'futures',
    timeframe: '15m',
    config: cfg,
    initialCapitalUsdt: 10_000,
  });
  assert.deepEqual(portfolioBt.symbols, ['BTCUSDT', 'ETHUSDT']);
  assert.equal(portfolioBt.perSymbolStats.length, 2);
  assert.ok(portfolioBt.barsTested >= 130);
  assert.ok(portfolioBt.equityCurve.length === portfolioBt.barsTested);
});

test('parseBinanceStreamTick і applyLiveTickToCandles розбирають @bookTicker/@aggTrade та синхронізують останню свічку', () => {
  const bookTick = parseBinanceStreamTick(
    {
      stream: 'btcusdt@bookTicker',
      data: { s: 'BTCUSDT', b: '45610.00', a: '45612.00' },
    },
    'futures',
  );
  assert.ok(bookTick !== null);
  assert.equal(bookTick!.symbol, 'BTCUSDT');
  assert.equal(bookTick!.price, 45611);
  assert.equal(bookTick!.sourceKind, 'bookTicker');

  const tradeTick = parseBinanceStreamTick(
    {
      stream: 'ethusdt@aggTrade',
      data: { e: 'aggTrade', s: 'ETHUSDT', p: '2512.45' },
    },
    'spot',
  );
  assert.ok(tradeTick !== null);
  assert.equal(tradeTick!.price, 2512.45);
  assert.equal(tradeTick!.sourceKind, 'aggTrade');

  assert.equal(parseBinanceStreamTick({ stream: 'btcusdt@bookTicker', data: { b: '0', a: '10' } }, 'futures'), null);

  const bars = generateSyntheticCandles('BTCUSDT', '15m', 5, 1_760_000_000_000);
  const prevClose = bars[bars.length - 1].close;
  const pumped = prevClose * 1.03;
  const patched = applyLiveTickToCandles(bars, pumped);
  assert.notEqual(patched, bars);
  assert.equal(bars[bars.length - 1].close, prevClose);
  assert.equal(patched[patched.length - 1].close, pumped);
  assert.ok(patched[patched.length - 1].high >= pumped);

  const offlineUntouched = applyLiveTickToCandles(bars, pumped * 1.8, pumped * 1.8, pumped * 1.8, 'offline_sim');
  assert.equal(offlineUntouched, bars);
  assert.equal(offlineUntouched[offlineUntouched.length - 1].close, prevClose);

  assert.equal(typeof fetchDirectBinanceAnalysis, 'function');
  const parsedDirect = parseDirectBinanceKlines([
    [1797192000000, '144.68', '145.10', '144.20', '144.95', '3719.37', 1797195599999, '538410.48', 2565, '2126.69', '308000.1'],
    ['bad', '0', '0', '0', '0', '0', 0],
  ]);
  assert.equal(parsedDirect.length, 1);
  assert.equal(parsedDirect[0].open, 144.68);
  assert.equal(parsedDirect[0].close, 144.95);
  assert.equal(parsedDirect[0].quoteVolume, 538410.48);
});

test('layoutAxisBadges розводить сусідні плашки без накладання та зберігає точний lineY', () => {
  const res = layoutAxisBadges(
    [
      { id: 'entry', targetY: 120, priority: 1 },
      { id: 'live', targetY: 120, priority: 10 },
      { id: 'tp1', targetY: 128, priority: 1 },
    ],
    25,
    240,
    19,
  );
  assert.equal(res.length, 3);
  const sortedByBadge = [...res].sort((a, b) => a.badgeY - b.badgeY);
  assert.ok(sortedByBadge[1].badgeY - sortedByBadge[0].badgeY >= 19);
  assert.ok(sortedByBadge[2].badgeY - sortedByBadge[1].badgeY >= 19);
  const live = res.find((r) => r.id === 'live')!;
  const tp1 = res.find((r) => r.id === 'tp1')!;
  assert.equal(live.lineY, 120);
  assert.equal(tp1.lineY, 128);

  const clampedBottom = layoutAxisBadges(
    [
      { id: 'a', targetY: 238 },
      { id: 'b', targetY: 242 },
    ],
    25,
    240,
    19,
  );
  assert.ok(clampedBottom[1].badgeY <= 240);
  assert.ok(clampedBottom[1].badgeY - clampedBottom[0].badgeY >= 19);

  assert.equal(isGridLabelClear(110, [{ badgeY: 120 }], 16), false);
  assert.equal(isGridLabelClear(140, [{ badgeY: 120 }], 16), true);
});

test('applyEarlyBreakevenOnBarClose і evaluatePositionAcrossCandles спрацьовують лише на закритій 15m свічці >= 1.0× SL', () => {
  const baseCfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '15m',
    minConfidence: 68,
    cooldownMinutes: 30,
    riskPerTradePct: 1.5,
    leverage: 5,
    autoBreakevenAtTp1: true,
    earlyBreakeven15mCloseEnabled: true,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };

  const candles = generateSyntheticCandles('BTCUSDT', '15m', 80, 1_760_000_000_000);
  const sig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    antiManipulationEnabled: false,
  });

  const openRes = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...sig,
      direction: 'LONG',
      entryPrice: 1000,
      stopLoss: 980,
      takeProfit1: 1045,
      takeProfit2: 1080,
    },
    baseCfg,
    1_000,
    0,
  );
  assert.ok(openRes.position);
  const pos15m = openRes.position!;

  // 1. Закриття < 1.0× SL (1019 < 1020) не переводить у БЗ
  const notEnough = applyEarlyBreakevenOnBarClose(pos15m, 1019, baseCfg, 2_000);
  assert.equal(notEnough.triggered, false);
  assert.equal(notEnough.updatedPos.breakevenActive, false);

  // 2. На 1h таймфреймі опція не спрацьовує
  const pos1h = { ...pos15m, timeframe: '1h' as const };
  const skipped1h = applyEarlyBreakevenOnBarClose(pos1h, 1025, baseCfg, 2_000);
  assert.equal(skipped1h.triggered, false);

  // 3. Коли вимкнено в конфігу — не спрацьовує
  const disabledRes = applyEarlyBreakevenOnBarClose(
    pos15m,
    1025,
    { ...baseCfg, earlyBreakeven15mCloseEnabled: false },
    2_000,
  );
  assert.equal(disabledRes.triggered, false);

  // 4. Формуюча (ще незакрита) свічка в evaluatePositionAcrossCandles НЕ активує ранню БЗ,
  // а після закриття (now >= closeTime) переводить SL у беззбитковість з покриттям комісії
  const formingBar = [{ openTime: 1_500, closeTime: 10_000, high: 1026, low: 999, close: 1025 }];
  const midCandle = evaluatePositionAcrossCandles(pos15m, formingBar, baseCfg, 10, 5_000);
  assert.ok(midCandle.updatedPos);
  assert.equal(midCandle.updatedPos!.breakevenActive, false);
  assert.equal(midCandle.updatedPos!.stopLoss, 980);

  const afterClose = evaluatePositionAcrossCandles(midCandle.updatedPos!, formingBar, baseCfg, 10, 10_500);
  assert.ok(afterClose.updatedPos);
  assert.equal(afterClose.updatedPos!.breakevenActive, true);
  assert.ok(afterClose.updatedPos!.stopLoss > 1000 && afterClose.updatedPos!.stopLoss < 1005);
});

test('optimizeBacktestStrategy містить пресет 1.5 / 1.8 / 3.2 / 1.5×', () => {
  const candles = generateSyntheticCandles('BTCUSDT', '1h', 240, 1_760_000_000_000);
  const cfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '1h',
    minConfidence: 68,
    cooldownMinutes: 60,
    riskPerTradePct: 1.5,
    leverage: 5,
    autoBreakevenAtTp1: true,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const rows = optimizeBacktestStrategy({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    baseConfig: cfg,
  });
  const has18Preset = rows.some(
    (r) => r.slAtrMult === 1.5 && r.tp1AtrMult === 1.8 && r.tp2AtrMult === 3.2 && r.atrTrailingMult === 1.5,
  );
  assert.equal(has18Preset, true);
});

test('evaluateKillSwitch скидає серію стопів після завершення 4-годинного cooldown і не зациклюється', () => {
  const dayBase = Date.UTC(2026, 5, 10, 6, 0, 0);
  const mkLoss = (id: string, closedAt: number, netPnlUsdt = -50): ClosedPaperTrade => ({
    id,
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    direction: 'LONG',
    leverage: 5,
    entryPrice: 50_000,
    exitPrice: 49_500,
    quantity: 0.1,
    notionalUsdt: 5_000,
    marginUsdt: 1_000,
    grossPnlUsdt: netPnlUsdt + 2,
    feesUsdt: 2,
    netPnlUsdt,
    pnlPct: (netPnlUsdt / 1_000) * 100,
    exitReason: 'STOP_LOSS',
    confidenceScore: 72,
    openedAt: closedAt - 3_600_000,
    closedAt,
  });

  const cfg: BotConfig = {
    watchlist: ['BTCUSDT'],
    marketMode: 'futures',
    timeframe: '1h',
    minConfidence: 68,
    cooldownMinutes: 60,
    riskPerTradePct: 1.5,
    leverage: 5,
    autoBreakevenAtTp1: true,
    autoPaperTrade: true,
    bnbFeeDiscount: false,
    dailyLossLimitPct: 5,
    maxConsecutiveLosses: 3,
  };

  const t1 = dayBase + 10 * 60_000;
  const t2 = dayBase + 20 * 60_000;
  const t3 = dayBase + 30 * 60_000;
  const initialPortfolio: PortfolioState = {
    initialBalanceUsdt: 10_000,
    balanceUsdt: 9_850, // -1.5% (нижче денного ліміту 5%)
    positions: [],
    closedTrades: [mkLoss('l3', t3), mkLoss('l2', t2), mkLoss('l1', t1)],
  };

  // 1. Перше спрацювання на серії 3 стопів
  const ks1 = evaluateKillSwitch(initialPortfolio, cfg, t3 + 1_000);
  assert.equal(ks1.triggered, true);
  assert.equal(ks1.consecutiveLosses, 3);
  assert.equal(ks1.pausedUntil, t3 + 1_000 + 4 * 3_600_000);

  // 2. Під час паузи ще заблоковано
  const pausedPortfolio: PortfolioState = {
    ...initialPortfolio,
    autoTradePausedUntil: ks1.pausedUntil,
    autoTradePauseReason: ks1.reasonUk,
  };
  const duringPause = evaluateKillSwitch(pausedPortfolio, cfg, ks1.pausedUntil! - 5_000);
  assert.equal(duringPause.triggered, true);

  // 3. Одразу після завершення cooldown старі 3 стопи не рахуються в серію
  const afterPause = evaluateKillSwitch(pausedPortfolio, cfg, ks1.pausedUntil! + 1_000);
  assert.equal(afterPause.triggered, false);
  assert.equal(afterPause.consecutiveLosses, 0);

  // 4. При очищенні autoTradePausedUntil з оновленням killSwitchResetAt потрібно знову 3 НОВИХ стопи
  const resumedPortfolio: PortfolioState = {
    ...initialPortfolio,
    autoTradePausedUntil: null,
    autoTradePauseReason: null,
    killSwitchResetAt: ks1.pausedUntil!,
  };
  const twoNewLosses: PortfolioState = {
    ...resumedPortfolio,
    balanceUsdt: 9_750,
    closedTrades: [
      mkLoss('l5', ks1.pausedUntil! + 120_000),
      mkLoss('l4', ks1.pausedUntil! + 60_000),
      ...resumedPortfolio.closedTrades,
    ],
  };
  const stillOpen = evaluateKillSwitch(twoNewLosses, cfg, ks1.pausedUntil! + 180_000);
  assert.equal(stillOpen.triggered, false);
  assert.equal(stillOpen.consecutiveLosses, 2);

  // 5. Денний ліміт просадки (-5%) усе одно захищає портфель навіть після завершення 4h паузи в той самий UTC-день
  const heavyDailyLossPortfolio: PortfolioState = {
    ...pausedPortfolio,
    balanceUsdt: 9_400,
    closedTrades: [
      mkLoss('l3h', t3, -250),
      mkLoss('l2h', t2, -200),
      mkLoss('l1h', t1, -150),
    ],
  };
  const dailyBlocked = evaluateKillSwitch(heavyDailyLossPortfolio, cfg, ks1.pausedUntil! + 1_000);
  assert.equal(dailyBlocked.triggered, true);
  assert.ok(dailyBlocked.dailyPnlPct <= -5);
});

test('validateStrategyGeometry, sanitizeStrategyGeometry та TIMEFRAME_STRATEGY_PROFILES захищають R:R параметри', () => {
  for (const profile of TIMEFRAME_STRATEGY_PROFILES) {
    const res = validateStrategyGeometry(profile.patch);
    assert.equal(res.hasBlockingError, false);
  }

  const badTp2 = validateStrategyGeometry({
    slAtrMult: 1.5,
    tp1AtrMult: 2.1,
    tp2AtrMult: 1.8,
    atrTrailingMult: 1.5,
  });
  assert.equal(badTp2.hasBlockingError, true);
  assert.ok(badTp2.warnings.length >= 1);

  const sanitized = sanitizeStrategyGeometry({
    slAtrMult: 1.5,
    tp1AtrMult: 2.1,
    tp2AtrMult: 1.8,
    atrTrailingMult: 1.5,
  });
  assert.equal(sanitized.tp1AtrMult, 2.1);
  assert.equal(sanitized.tp2AtrMult, 2.5);

  const tightSl = validateStrategyGeometry({
    slAtrMult: 1.0,
    tp1AtrMult: 0.9,
    tp2AtrMult: 2.4,
    atrTrailingMult: 1.2,
  });
  assert.equal(tightSl.hasBlockingError, false);
  assert.ok(tightSl.warnings.some((w) => w.includes('надто тісний')));
});

test('runAutonomousBotTick відкриває 24/7 угоду, тримає cooldown і закриває по свічках без втрати стану', () => {
  const baseTime = 1_760_000_000_000;
  const candles = generateSyntheticCandles('BTCUSDT', '1h', 240, baseTime);
  const rawSig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'binance_fapi',
    minConfidence: 68,
    useClosedCandle: true,
  });

  const confirmedSig: SignalAnalysis = {
    ...rawSig,
    direction: 'LONG',
    lifecycle: 'CONFIRMED_LONG',
    confidenceScore: 76,
    entryPrice: 50_000,
    stopLoss: 49_200,
    takeProfit1: 51_000,
    takeProfit2: 52_000,
    riskRewardRatio: 2.5,
    atr: 500,
    manipulationTrap: undefined,
  };

  const state0 = createInitialAutonomousState(baseTime);
  state0.enabled = true;
  state0.botConfig = {
    ...state0.botConfig,
    autoPaperTrade: true,
    timeframe: '1h',
    cooldownMinutes: 120,
    partialTp1Enabled: true,
  };

  // Тик 1: підтверджений сигнал відкриває позицію й фіксує cooldown
  const tick1 = runAutonomousBotTick({
    state: state0,
    analyses: [confirmedSig],
    now: baseTime + 1_000,
  });
  assert.equal(tick1.triggeredSignals.length, 1);
  assert.equal(tick1.openedPositions.length, 1);
  assert.equal(tick1.nextState.portfolio.positions.length, 1);
  assert.ok(tick1.telegramMessages.some((m) => m.includes('АВТО-ВХІД BTCUSDT')));
  assert.ok(tick1.nextState.cooldownsByKey['futures:BTCUSDT:1h'] > 0);

  // Тик 2 (через 5 хв): повторний сигнал заблоковано persisted cooldown-ом,
  // а дві послідовні свічки (TP1 -> TP2) повністю закривають угоду
  const tick2 = runAutonomousBotTick({
    state: tick1.nextState,
    analyses: [confirmedSig],
    barsByPositionKey: new Map([
      [
        'futures:BTCUSDT:1h',
        {
          atr: 500,
          bars: [
            {
              openTime: baseTime + 60_000,
              closeTime: baseTime + 3_600_000,
              high: 51_200,
              low: 49_950,
              close: 51_100,
            },
            {
              openTime: baseTime + 3_600_000,
              closeTime: baseTime + 7_200_000,
              high: 52_200,
              low: 50_900,
              close: 52_100,
            },
          ],
        },
      ],
    ]),
    now: baseTime + 5 * 60_000,
  });
  assert.equal(tick2.triggeredSignals.length, 0);
  assert.equal(tick2.closedTrades.length, 2); // TP1_PARTIAL + TP2
  assert.equal(tick2.nextState.portfolio.positions.length, 0);
  assert.ok(tick2.nextState.portfolio.balanceUsdt > state0.portfolio.initialBalanceUsdt);
  assert.ok(tick2.telegramMessages.some((m) => m.includes('TP2')));
});

test('maskAutonomousStateForClient і normalizeAutonomousState ніколи не розкривають токен Telegram', () => {
  const normalized = normalizeAutonomousState({
    enabled: true,
    telegramBotToken: '123456789:AAH_SECRET_BOT_TOKEN_1234567890',
    telegramChatId: '482910421',
    cooldownsByKey: {
      stale: 1_000,
      fresh: Date.now() - 1_000,
    },
  });
  assert.equal(normalized.cooldownsByKey.stale, undefined);
  assert.ok(normalized.cooldownsByKey.fresh > 0);

  const guestMasked = maskAutonomousStateForClient({
    state: normalized,
    storageDriver: 'gcs',
    bucketName: 'quantpulse-state-test',
    objectName: 'quantpulse-state.json',
    requiresSecret: true,
    authorized: false,
  });
  assert.equal(guestMasked.hasTelegramToken, true);
  assert.equal(guestMasked.botConfig, null);
  assert.equal(guestMasked.portfolio, null);
  assert.equal(JSON.stringify(guestMasked).includes('SECRET_BOT_TOKEN'), false);
});

test('resolveBotControlAccess захищає керування 24/7 у prod та розблоковує dev preview', () => {
  // Prod без CRON_SECRET блокує модифікації
  const prodNoSecret = resolveBotControlAccess({
    nodeEnv: 'production',
    cronSecretEnv: '',
    hostHeader: 'localhost:3000',
  });
  assert.equal(prodNoSecret.allowed, false);
  assert.equal(prodNoSecret.mode, 'blocked_missing_secret');

  // Prod із CRON_SECRET вимагає точного збігу
  const prodWrongSecret = resolveBotControlAccess({
    nodeEnv: 'production',
    cronSecretEnv: 'super-secret-24-7',
    providedSecretHeader: 'wrong',
  });
  assert.equal(prodWrongSecret.allowed, false);
  assert.equal(prodWrongSecret.mode, 'blocked_invalid_secret');

  const prodOkSecret = resolveBotControlAccess({
    nodeEnv: 'production',
    cronSecretEnv: 'super-secret-24-7',
    providedBearerHeader: 'Bearer super-secret-24-7',
  });
  assert.equal(prodOkSecret.allowed, true);
  assert.equal(prodOkSecret.mode, 'cron_secret');

  // Dev на ais-dev-* розблоковує UI-маршрути (allowDevAutoUnlock=true),
  // але зовнішній cron-scan (allowDevAutoUnlock=false) при заданому CRON_SECRET усе одно вимагає токен
  const devUiWithSecret = resolveBotControlAccess({
    nodeEnv: 'development',
    cronSecretEnv: 'super-secret-24-7',
    hostHeader: 'ais-dev-abc-123.europe-west2.run.app',
    allowDevAutoUnlock: true,
  });
  assert.equal(devUiWithSecret.allowed, true);
  assert.equal(devUiWithSecret.mode, 'dev_auto_unlock');

  const devCronWithSecretBlocked = resolveBotControlAccess({
    nodeEnv: 'development',
    cronSecretEnv: 'super-secret-24-7',
    hostHeader: 'ais-dev-abc-123.europe-west2.run.app',
    allowDevAutoUnlock: false,
  });
  assert.equal(devCronWithSecretBlocked.allowed, false);
  assert.equal(devCronWithSecretBlocked.mode, 'blocked_invalid_secret');

  const devPreviewOk = resolveBotControlAccess({
    nodeEnv: 'development',
    cronSecretEnv: '',
    hostHeader: 'ais-dev-abc-123.europe-west2.run.app',
    allowDevAutoUnlock: true,
  });
  assert.equal(devPreviewOk.allowed, true);

  const devSpoofBlocked = resolveBotControlAccess({
    nodeEnv: 'development',
    cronSecretEnv: '',
    hostHeader: 'localhost:3000',
    xForwardedHostHeader: 'ais-pre-abc-123.europe-west2.run.app',
    allowDevAutoUnlock: true,
  });
  assert.equal(devSpoofBlocked.allowed, false);
});

test('resolveStorageBackend та локальний файловий запис/читання захищені від path traversal', async () => {
  const gcsCfg = resolveStorageBackend({
    GCS_STATE_BUCKET: 'quantpulse-state-prod',
    GCS_STATE_OBJECT: '../etc/passwd',
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(gcsCfg.driver, 'gcs');
  assert.equal(gcsCfg.bucketName, 'quantpulse-state-prod');
  assert.equal(gcsCfg.objectName, 'quantpulse-state.json');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qp-state-'));
  try {
    const filePath = path.join(tmpDir, 'autonomous-state.json');
    const localCfg = {
      driver: 'local_file' as const,
      bucketName: null,
      objectName: 'autonomous-state.json',
      localFilePath: filePath,
    };
    const initial = createInitialAutonomousState(1_760_000_000_000);
    initial.enabled = true;
    initial.telegramChatId = '1234567';
    await writeAutonomousState(localCfg, initial);
    const loaded = await readAutonomousState(localCfg);
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.telegramChatId, '1234567');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('evaluateSetupFreshness блокує старі або розтягнуті сетапи після паузи та пропускає свіжий вхід', () => {
  const baseTime = 1_760_000_000_000;
  const barClosedAt = baseTime + 3_600_000;
  const candles = generateSyntheticCandles('BNBUSDT', '1h', 120, baseTime);
  const rawSig = analyzeConfluence({
    symbol: 'BNBUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'offline_sim',
    useClosedCandle: true,
  });

  const makeSig = (
    price: number,
    signalAgeBars: number,
    formingLow = 439.6,
  ): SignalAnalysis => ({
    ...rawSig,
    symbol: 'BNBUSDT',
    timeframe: '1h',
    direction: 'SHORT',
    lifecycle: 'CONFIRMED_SHORT',
    atr: 3.0,
    price,
    entryPrice: price,
    stopLoss: 444.5,
    takeProfit1: 434.6,
    takeProfit2: 430.4,
    signalAgeBars,
    candles: undefined,
    recentBars: [
      {
        openTime: baseTime,
        closeTime: barClosedAt,
        high: 441,
        low: 439.2,
        close: 440.0,
      },
      {
        openTime: barClosedAt,
        closeTime: barClosedAt + 3_600_000,
        high: 440.5,
        low: formingLow,
        close: price,
      },
    ],
  });

  // 1. Свіжий сетап через 5 хв після закриття свічки з мінімальним відхиленням ціни
  const fresh = evaluateSetupFreshness(makeSig(439.8, 1), {
    resumeAfterGap: true,
    now: barClosedAt + 5 * 60_000,
  });
  assert.equal(fresh.isFresh, true);
  assert.equal(fresh.status, 'fresh');

  // 2. Старий сетап (вже горів 2 закриті свічки поспіль) при відкритті вкладки після паузи
  const staleAge = evaluateSetupFreshness(makeSig(439.8, 2), {
    resumeAfterGap: true,
    now: barClosedAt + 5 * 60_000,
  });
  assert.equal(staleAge.isFresh, false);
  assert.equal(staleAge.status, 'stale_age');

  // 3. Ціна вже втекла вниз на 0.5 ATR (1.5 із ATR=3.0)
  const staleExtended = evaluateSetupFreshness(makeSig(438.5, 1, 438.3), {
    resumeAfterGap: true,
    now: barClosedAt + 5 * 60_000,
  });
  assert.equal(staleExtended.isFresh, false);
  assert.equal(staleExtended.status, 'stale_extended');

  // 4. Минуло 65% свічки 1h (39 хв) — вхід після паузи відкладається до наступної свічки
  const staleLateCandle = evaluateSetupFreshness(makeSig(439.8, 1), {
    resumeAfterGap: true,
    now: barClosedAt + 39 * 60_000,
  });
  assert.equal(staleLateCandle.isFresh, false);
  assert.equal(staleLateCandle.status, 'stale_late_candle');
});

test('evaluateBrowserAutoEntryGate виключає дублі при активному 24/7 сервері та пропускає чистий локальний вхід', () => {
  const baseTime = 1_760_000_000_000;
  const barClosedAt = baseTime + 900_000;
  const candles = generateSyntheticCandles('BTCUSDT', '15m', 120, baseTime);
  const rawSig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '15m',
    candles,
    dataSource: 'offline_sim',
    useClosedCandle: true,
  });
  const freshSig: SignalAnalysis = {
    ...rawSig,
    timeframe: '15m',
    direction: 'LONG',
    lifecycle: 'CONFIRMED_LONG',
    atr: 200,
    price: 50_020,
    entryPrice: 50_020,
    stopLoss: 49_720,
    takeProfit1: 50_420,
    takeProfit2: 50_720,
    signalAgeBars: 1,
    candles: undefined,
    recentBars: [
      { openTime: baseTime, closeTime: barClosedAt, high: 50_080, low: 49_950, close: 50_000 },
      { openTime: barClosedAt, closeTime: barClosedAt + 900_000, high: 50_040, low: 49_990, close: 50_020 },
    ],
  };

  const blockedByServer = evaluateBrowserAutoEntryGate({
    signal: freshSig,
    server247Enabled: true,
    resumeAfterGap: false,
    cooldownActive: false,
    now: barClosedAt + 60_000,
  });
  assert.equal(blockedByServer.allowAutoEntry, false);
  assert.equal(blockedByServer.reason, 'server_24_7_active');

  const allowedLocal = evaluateBrowserAutoEntryGate({
    signal: freshSig,
    server247Enabled: false,
    resumeAfterGap: true,
    cooldownActive: false,
    now: barClosedAt + 60_000,
  });
  assert.equal(allowedLocal.allowAutoEntry, true);
  assert.equal(allowedLocal.reason, 'allowed');
});

test('isSessionResumeGap і pruneCooldownMap зберігають активні cooldown і фіксують паузу сесії', () => {
  const now = 1_760_000_000_000;
  assert.equal(isSessionResumeGap(null, '1h', now), true);
  assert.equal(isSessionResumeGap(now - 60_000, '1h', now), false);
  assert.equal(isSessionResumeGap(now - 20 * 60_000, '1h', now), true);

  const pruned = pruneCooldownMap(
    {
      'futures:BTCUSDT:1h': now - 30 * 60_000,
      'futures:OLDUSDT:1h': now - 30 * 3_600_000,
    },
    now,
  );
  assert.equal(pruned['futures:BTCUSDT:1h'], now - 30 * 60_000);
  assert.equal(pruned['futures:OLDUSDT:1h'], undefined);
});

test('evaluateOverextensionGuard блокує SHORT при відриві >1.8 ATR або в VAL із перепроданим RSI й дозволяє після ретесту POC/VAH', () => {
  const baseTime = 1_760_000_000_000;
  const makeBar = (i: number, open: number, high: number, low: number, close: number) => ({
    openTime: baseTime + i * 3_600_000,
    closeTime: baseTime + (i + 1) * 3_600_000 - 1,
    open,
    high,
    low,
    close,
    volume: 1000,
    quoteVolume: 1000 * close,
    trades: 100,
    takerBuyBaseVolume: 400,
    takerBuyQuoteVolume: 400 * close,
  });

  const vp = {
    poc: 441.5,
    vah: 442.2,
    val: 436.7,
    totalVolume: 50_000,
    windowBars: 168,
    buckets: [],
  };

  // 1. Відрив униз на >1.8 ATR від EMA20/POC без ретесту
  const dumpBars = [
    makeBar(0, 444, 444.5, 441.2, 441.5),
    makeBar(1, 441.5, 441.8, 439.0, 439.2),
    makeBar(2, 439.2, 439.4, 437.4, 437.5),
  ];
  const overextendedDump = evaluateOverextensionGuard({
    direction: 'SHORT',
    price: 437.5,
    ema20: 441.4,
    atr: 1.8,
    rsi: 38,
    volumeProfile: vp,
    recentCandles: dumpBars,
  });
  assert.equal(overextendedDump.blocked, true);
  assert.ok(overextendedDump.distanceAtr > 1.8);
  assert.ok(overextendedDump.reasonUk.includes('ретест'));

  // 2. Вхід у зону VAL із перепроданим RSI <= 36 (навіть якщо ATR ширший)
  const valOversold = evaluateOverextensionGuard({
    direction: 'SHORT',
    price: 436.9,
    ema20: 440.0,
    atr: 3.0,
    rsi: 29.5,
    volumeProfile: vp,
    recentCandles: [makeBar(0, 439, 439.5, 438, 438.2), makeBar(1, 438.2, 438.4, 436.5, 436.9)],
  });
  assert.equal(valOversold.blocked, true);
  assert.ok(valOversold.reasonUk.includes('VAL'));

  // 3. Відскік на ретест POC/VAH (441.5 -> 442.2) і відбій униз — SHORT дозволено!
  const retestBars = [
    makeBar(0, 437.0, 439.8, 436.5, 439.5),
    makeBar(1, 439.5, 442.2, 439.3, 441.0),
    makeBar(2, 441.0, 441.7, 440.4, 440.6),
  ];
  const afterRetest = evaluateOverextensionGuard({
    direction: 'SHORT',
    price: 440.6,
    ema20: 440.9,
    atr: 1.8,
    rsi: 48,
    volumeProfile: vp,
    recentCandles: retestBars,
  });
  assert.equal(afterRetest.blocked, false);
  assert.equal(afterRetest.retestConfirmed, true);

  // 4. Симетричне блокування LONG при перерозтягненні в VAH із перекупленим RSI >= 64
  const overextendedLong = evaluateOverextensionGuard({
    direction: 'LONG',
    price: 442.3,
    ema20: 439.8,
    atr: 1.8,
    rsi: 72,
    volumeProfile: vp,
    recentCandles: [makeBar(0, 439, 441, 438.9, 440.8), makeBar(1, 440.8, 442.5, 440.7, 442.3)],
  });
  assert.equal(overextendedLong.blocked, true);
  assert.ok(overextendedLong.reasonUk.includes('VAH'));
});

test('isValidAsciiApiKey та resolveAiAccessPolicy ізолюють не-ASCII/кириличні ключі без збоїв заголовків', () => {
  assert.equal(isValidAsciiApiKey('AIzaSyTestKey123456'), true);
  assert.equal(isValidAsciiApiKey('тест-ключ-123'), false);
  assert.equal(isValidAsciiApiKey('key with spaces'), false);
  assert.equal(isValidAsciiApiKey('   '), false);

  const prodCyrillic = resolveAiAccessPolicy({
    nodeEnv: 'production',
    guestStrictModeEnv: 'true',
    serverGeminiApiKey: 'AIzaServerSecretKey',
    clientApiKeyHeader: 'тест-кирилиця',
    hostHeader: 'quantpulse.run.app',
  });
  assert.equal(prodCyrillic.allowed, false);
  assert.equal(prodCyrillic.mode, 'guest_strict');
  assert.equal(prodCyrillic.apiKey, null);
});

test('sanitizeTabViews, mergeTabAnalytics і normalizeAutonomousState персистентно зберігають аналітику вкладок без втрат при тиках', () => {
  const sanitized = sanitizeTabViews({
    scanner: 4.8,
    terminal: '3',
    unknown_tab: 99,
    backtest: -5,
    simulator: 0,
    notifications: 2,
  });
  assert.deepEqual(sanitized, { scanner: 4, terminal: 3, notifications: 2 });

  const merged = mergeTabAnalytics(
    { tabViews: sanitized, updatedAt: 1000 },
    { terminal: 2, backtest: 1, __proto_bad: 5 },
    2500,
  );
  assert.deepEqual(merged.tabViews, { scanner: 4, terminal: 5, backtest: 1, notifications: 2 });
  assert.equal(merged.updatedAt, 2500);
  assert.equal(sanitized.terminal, 3);

  const initial = createInitialAutonomousState(1_760_000_000_000);
  const normalized = normalizeAutonomousState({
    ...initial,
    analytics: merged,
  });
  assert.deepEqual(normalized.analytics?.tabViews, merged.tabViews);

  const tickRes = runAutonomousBotTick({
    state: normalized,
    analyses: [],
    now: 1_760_000_060_000,
  });
  assert.deepEqual(tickRes.nextState.analytics?.tabViews, merged.tabViews);
});

test('Upstash Redis REST драйвер (resolveStorageBackend + read/write) працює без зовнішніх залежностей і зберігає стан', async () => {
  const kv = new Map<string, string>();
  const mockServer = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test-upstash-token') {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const cmd = JSON.parse(body) as string[];
    res.setHeader('Content-Type', 'application/json');
    if (cmd[0] === 'GET') {
      res.end(JSON.stringify({ result: kv.get(cmd[1]) ?? null }));
      return;
    }
    if (cmd[0] === 'SET') {
      kv.set(cmd[1], cmd[2]);
      res.end(JSON.stringify({ result: 'OK' }));
      return;
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'Unsupported command' }));
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  try {
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const cfg = resolveStorageBackend({
      UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${addr.port}`,
      UPSTASH_REDIS_REST_TOKEN: 'test-upstash-token',
      UPSTASH_STATE_KEY: '../bad-key',
    } as unknown as NodeJS.ProcessEnv);

    assert.equal(cfg.driver, 'upstash_redis');
    assert.equal(cfg.bucketName, '127.0.0.1');
    assert.equal(cfg.objectName, 'quantpulse-state.json');

    const emptyLoaded = await readAutonomousState(cfg);
    assert.equal(emptyLoaded.enabled, false);

    emptyLoaded.enabled = true;
    emptyLoaded.analytics = { tabViews: { scanner: 3, terminal: 5 }, updatedAt: 1_760_000_000_000 };
    await writeAutonomousState(cfg, emptyLoaded);

    const reloaded = await readAutonomousState(cfg);
    assert.equal(reloaded.enabled, true);
    assert.deepEqual(reloaded.analytics?.tabViews, { scanner: 3, terminal: 5 });
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test('shouldRunAwakeAutonomousCheck та shouldPersistAwakeTickResult миттєво тригерять авто-вхід на сигналі й бережуть квоту сховища', () => {
  const baseNow = 1_760_000_000_000;

  // 1. Без підключених клієнтів пробуджений цикл не запускається
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: false,
      enabledHint: true,
      hasConfirmedSignal: true,
      lastCheckAt: 0,
      now: baseNow,
    }),
    false,
  );

  // 2. Коли 24/7 вимкнений на сервері — опитуємо не частіше разу на 5 хв
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: true,
      enabledHint: false,
      hasConfirmedSignal: true,
      lastCheckAt: baseNow - 60_000,
      now: baseNow,
    }),
    false,
  );
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: true,
      enabledHint: false,
      hasConfirmedSignal: false,
      lastCheckAt: baseNow - 5 * 60_000,
      now: baseNow,
    }),
    true,
  );

  // 3. Підтверджений сигнал миттєво запускає серверний авто-вхід через >= 12 с після попередньої перевірки
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: true,
      enabledHint: true,
      hasConfirmedSignal: true,
      lastCheckAt: baseNow - 15_000,
      now: baseNow,
    }),
    true,
  );

  // 4. У тихому стані (без сигналів) контроль позицій запускається кожні 60 с
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: true,
      enabledHint: true,
      hasConfirmedSignal: false,
      lastCheckAt: baseNow - 30_000,
      now: baseNow,
    }),
    false,
  );
  assert.equal(
    shouldRunAwakeAutonomousCheck({
      hasConnectedClients: true,
      enabledHint: true,
      hasConfirmedSignal: false,
      lastCheckAt: baseNow - 60_000,
      now: baseNow,
    }),
    true,
  );

  // 5. Порожній тик без подій не витрачає запис у Redis між 5-хв heartbeat, а сигнал чи угода зберігаються негайно
  const state = createInitialAutonomousState(baseNow - 10 * 60_000);
  state.enabled = true;
  const emptyTick = runAutonomousBotTick({ state, analyses: [], now: baseNow });
  assert.equal(
    shouldPersistAwakeTickResult({
      tickResult: emptyTick,
      previousLastTickAt: baseNow - 60_000,
      previousOpenPositionsCount: 0,
      hasPendingTabAnalytics: false,
      now: baseNow,
    }),
    false,
  );
  assert.equal(
    shouldPersistAwakeTickResult({
      tickResult: emptyTick,
      previousLastTickAt: baseNow - 5 * 60_000,
      previousOpenPositionsCount: 0,
      hasPendingTabAnalytics: false,
      now: baseNow,
    }),
    true,
  );
  assert.equal(
    shouldPersistAwakeTickResult({
      tickResult: { ...emptyTick, notes: ['Відкрито 24/7 LONG BTCUSDT'] },
      previousLastTickAt: baseNow - 15_000,
      previousOpenPositionsCount: 0,
      hasPendingTabAnalytics: false,
      now: baseNow,
    }),
    true,
  );
});

test('runAutonomousBotTick, maskAutonomousStateForClient та mergeAlertLogs синхронізують хмарні 24/7 входи й виходи без дублів', () => {
  const baseTime = 1_760_000_000_000;
  const candles = generateSyntheticCandles('BTCUSDT', '1h', 120, baseTime - 120 * 3_600_000);
  const rawSig = analyzeConfluence({
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'binance_fapi',
    useClosedCandle: true,
  });

  const confirmedSig: SignalAnalysis = {
    ...rawSig,
    symbol: 'BTCUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    direction: 'LONG',
    lifecycle: 'CONFIRMED_LONG',
    confidenceScore: 76,
    atr: 500,
    price: 50_000,
    entryPrice: 50_000,
    stopLoss: 49_250,
    takeProfit1: 50_900,
    takeProfit2: 51_600,
    riskRewardRatio: 2.13,
    signalAgeBars: 1,
    candles: undefined,
    recentBars: [
      { openTime: baseTime - 3_600_000, closeTime: baseTime - 1, high: 50_050, low: 49_850, close: 50_000 },
      { openTime: baseTime, closeTime: baseTime + 3_599_999, high: 50_050, low: 49_950, close: 50_000 },
    ],
  };

  const state0 = createInitialAutonomousState(baseTime - 60_000);
  state0.enabled = true;
  state0.telegramEnabled = true;
  state0.telegramBotToken = '123:SECRET';
  state0.telegramChatId = '999';
  state0.botConfig = { ...state0.botConfig, watchlist: ['BTCUSDT'], timeframe: '1h', autoPaperTrade: true };

  // 1. Сервер відкриває позицію
  const tickOpen = runAutonomousBotTick({
    state: state0,
    analyses: [confirmedSig],
    now: baseTime + 60_000,
  });
  assert.equal(tickOpen.openedPositions.length, 1);
  assert.equal(tickOpen.newAlertEvents.length, 1);
  assert.equal(tickOpen.newAlertEvents[0].eventKind, 'auto_entry');
  assert.ok(tickOpen.nextState.recentAlertEvents && tickOpen.nextState.recentAlertEvents.length === 1);

  // 2. Без авторизації приватні події приховані, з авторизацією — доступні
  const guestView = maskAutonomousStateForClient({
    state: tickOpen.nextState,
    storageDriver: 'upstash_redis',
    bucketName: 'upstash',
    objectName: 'quantpulse-state.json',
    requiresSecret: true,
    authorized: false,
  });
  assert.deepEqual(guestView.recentAlertEvents, []);

  const authView = maskAutonomousStateForClient({
    state: tickOpen.nextState,
    storageDriver: 'upstash_redis',
    bucketName: 'upstash',
    objectName: 'quantpulse-state.json',
    requiresSecret: false,
    authorized: true,
  });
  assert.equal(authView.recentAlertEvents?.length, 1);

  // 3. Потім угода закривається по TP1 + TP2 (навіть коли браузер закритий)
  const tickClose = runAutonomousBotTick({
    state: tickOpen.nextState,
    analyses: [],
    barsByPositionKey: new Map([
      [
        'futures:BTCUSDT:1h',
        {
          atr: 500,
          bars: [
            { openTime: baseTime + 120_000, closeTime: baseTime + 3_599_999, high: 51_000, low: 49_950, close: 50_950 },
            { openTime: baseTime + 3_600_000, closeTime: baseTime + 7_199_999, high: 51_800, low: 50_800, close: 51_750 },
          ],
        },
      ],
    ]),
    now: baseTime + 7_200_000,
  });
  assert.equal(tickClose.closedTrades.length, 2);
  assert.ok((tickClose.nextState.recentAlertEvents?.length ?? 0) === 3); // 1 вхід + 2 виходи (TP1_PARTIAL + TP2)
  assert.equal(tickClose.nextState.recentAlertEvents?.[0].eventKind, 'trade_close');

  // 4. mergeAlertLogs прибирає локальний дублікат сигналу в межах 90с, але лишає старіші та виходи
  const localDuplicate = {
    id: 'al_BTCUSDT_local',
    timestamp: baseTime + 55_000,
    symbol: 'BTCUSDT',
    marketMode: 'futures' as const,
    timeframe: '1h' as const,
    direction: 'LONG' as const,
    confidenceScore: 76,
    entryPrice: 50_000,
    stopLoss: 49_250,
    takeProfit1: 50_900,
    takeProfit2: 51_600,
    channels: ['app'] as ('app' | 'telegram' | 'cron')[],
    telegramStatus: 'pending' as const,
    message: 'Локальний сигнал',
  };
  const olderLocal = {
    ...localDuplicate,
    id: 'al_ETH_old',
    symbol: 'ETHUSDT',
    timestamp: baseTime - 600_000,
  };
  const merged = mergeAlertLogs([localDuplicate, olderLocal], tickClose.nextState.recentAlertEvents ?? [], 100);
  assert.equal(merged.length, 4); // 2 виходи + 1 24/7 авто-вхід (замінив localDuplicate) + 1 старий ETH
  assert.equal(merged.some((x) => x.id === 'al_BTCUSDT_local'), false);
  assert.equal(merged.some((x) => x.id === 'al_ETH_old'), true);
  assert.equal(merged.find((x) => x.eventKind === 'auto_entry')?.telegramStatus, 'sent');
});

test('evaluatePositionAcrossCandles (LONG): не спрацьовує SL/трейлінг на старому Low поточної свічки після TP1 всередині тієї ж години', () => {
  const cfg: BotConfig = {
    watchlist: ['ARBUSDT'],
    marketMode: 'futures',
    timeframe: '1h',
    minConfidence: 68,
    cooldownMinutes: 30,
    riskPerTradePct: 1.5,
    leverage: 2,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const candles = generateSyntheticCandles('ARBUSDT', '1h', 80, 1_760_000_000_000);
  const sig = analyzeConfluence({
    symbol: 'ARBUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'offline_sim',
    antiManipulationEnabled: false,
  });

  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...sig,
      direction: 'LONG',
      entryPrice: 0.10752,
      stopLoss: 0.10537,
      takeProfit1: 0.11002,
      takeProfit2: 0.11199,
    },
    cfg,
    1_760_000_013_000, // відкрито о 08:00:13
    0,
  );
  assert.ok(opened.position);
  const barOpen = 1_760_003_600_000; // 09:00:00
  const barClose = barOpen + 3_599_999; // 09:59:59.999
  const atr = 0.00143;

  // 1. О 09:05 на формуючій свічці low=0.1069 (ще до пробою TP1)
  const tick1 = evaluatePositionAcrossCandles(
    opened.position!,
    [{ openTime: barOpen, closeTime: barClose, high: 0.1078, low: 0.1069, close: 0.1072 }],
    cfg,
    atr,
    barOpen + 5 * 60_000,
  );
  assert.ok(tick1.updatedPos);
  assert.equal(tick1.closedTrades.length, 0);
  assert.equal(tick1.updatedPos!.lastBarOpenTime, barOpen);
  assert.equal(tick1.updatedPos!.lastBarLow, 0.1069);

  // 2. О 09:31:44 ціна пробиває TP1=0.11002 і підтягує SL (БЗ + ATR-трейлінг ~0.10790)
  const tick2Tp1 = evaluatePositionAcrossCandles(
    tick1.updatedPos!,
    [{ openTime: barOpen, closeTime: barClose, high: 0.11005, low: 0.1069, close: 0.11005 }],
    cfg,
    atr,
    barOpen + 31 * 60_000 + 44_000,
  );
  assert.equal(tick2Tp1.closedTrades.length, 1);
  assert.equal(tick2Tp1.closedTrades[0].exitReason, 'TP1_PARTIAL');
  assert.ok(tick2Tp1.updatedPos);
  assert.ok(tick2Tp1.updatedPos!.stopLoss > 0.1078);

  // 3. О 09:32:00 ціна тримається вище на 0.1104, а low свічки досі 0.1069 (з 09:05) -> НЕ має закрити по SL!
  const tick3NextCron = evaluatePositionAcrossCandles(
    tick2Tp1.updatedPos!,
    [{ openTime: barOpen, closeTime: barClose, high: 0.1104, low: 0.1069, close: 0.1104 }],
    cfg,
    atr,
    barOpen + 32 * 60_000,
  );
  assert.equal(tick3NextCron.closedTrades.length, 0);
  assert.ok(tick3NextCron.updatedPos);
  assert.ok(tick3NextCron.updatedPos!.stopLoss >= 0.1082);

  // 4. Навіть після закриття тієї ж 1h свічки о 10:00:05 старий low=0.1069 не закриває угоду, якщо close=0.1112
  const tick4AtClose = evaluatePositionAcrossCandles(
    tick3NextCron.updatedPos!,
    [{ openTime: barOpen, closeTime: barClose, high: 0.1115, low: 0.1069, close: 0.1112 }],
    cfg,
    atr,
    barClose + 5_000,
  );
  assert.equal(tick4AtClose.closedTrades.length, 0);
  assert.ok(tick4AtClose.updatedPos);

  // 5. А якщо в новій свічці 10:00..11:00 ціна реально опускається під трейлінг-стоп — позиція закривається чисто
  const nextBarOpen = barOpen + 3_600_000;
  const tick5RealDrop = evaluatePositionAcrossCandles(
    tick4AtClose.updatedPos!,
    [{ openTime: nextBarOpen, closeTime: nextBarOpen + 3_599_999, high: 0.1112, low: 0.1085, close: 0.1086 }],
    cfg,
    atr,
    nextBarOpen + 10 * 60_000,
  );
  assert.equal(tick5RealDrop.updatedPos, null);
  assert.equal(tick5RealDrop.closedTrades.length, 1);
  assert.equal(tick5RealDrop.closedTrades[0].exitReason, 'STOP_LOSS');
});

test('evaluatePositionAcrossCandles (SHORT і legacy-позиція): симетрично ігнорує старий High до TP1 і дотримується close при реальному відкаті', () => {
  const cfg: BotConfig = {
    watchlist: ['ETHUSDT'],
    marketMode: 'futures',
    timeframe: '1h',
    minConfidence: 68,
    cooldownMinutes: 30,
    riskPerTradePct: 1.5,
    leverage: 3,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const candles = generateSyntheticCandles('ETHUSDT', '1h', 80, 1_760_000_000_000);
  const sig = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'offline_sim',
    antiManipulationEnabled: false,
  });

  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...sig,
      direction: 'SHORT',
      entryPrice: 2000,
      stopLoss: 2030,
      takeProfit1: 1964,
      takeProfit2: 1936,
    },
    cfg,
    1_760_000_000_000,
    0,
  );
  assert.ok(opened.position);
  const barOpen = 1_760_003_600_000;
  const barClose = barOpen + 3_599_999;

  // Симулюємо legacy-позицію (без lastBarOpenTime), де TP1 вже спрацював усередині поточної години о barOpen+20м
  const legacyAfterTp1: PaperPosition = {
    ...opened.position!,
    tp1Hit: true,
    breakevenActive: true,
    trailingActive: true,
    stopLoss: 1994,
    lastEvaluatedAt: barOpen + 20 * 60_000,
  };

  // На наступному тику high свічки досі 2010 (з початку години), але поточна ціна close=1960 -> не має вибити по 1994!
  const stayOpen = evaluatePositionAcrossCandles(
    legacyAfterTp1,
    [{ openTime: barOpen, closeTime: barClose, high: 2010, low: 1958, close: 1960 }],
    cfg,
    20,
    barOpen + 25 * 60_000,
  );
  assert.equal(stayOpen.closedTrades.length, 0);
  assert.ok(stayOpen.updatedPos);
  assert.equal(stayOpen.updatedPos!.lastBarOpenTime, barOpen);

  // Якщо ж close реально повернувся вище трейлінг-стопу (1995 > 1994), позиція закривається
  const realBounceStop = evaluatePositionAcrossCandles(
    stayOpen.updatedPos!,
    [{ openTime: barOpen, closeTime: barClose, high: 2010, low: 1958, close: 1995 }],
    cfg,
    20,
    barOpen + 30 * 60_000,
  );
  assert.equal(realBounceStop.updatedPos, null);
  assert.equal(realBounceStop.closedTrades.length, 1);
  assert.equal(realBounceStop.closedTrades[0].exitReason, 'STOP_LOSS');
});

test('isServerPortfolioAuthoritative вимикає локальний цикл лише коли 24/7 сервер активний і авторизований', () => {
  assert.equal(isServerPortfolioAuthoritative({ enabled: true, authorized: true }), true);
  assert.equal(isServerPortfolioAuthoritative({ enabled: true, authorized: false }), false);
  assert.equal(isServerPortfolioAuthoritative({ enabled: false, authorized: true }), false);
  assert.equal(isServerPortfolioAuthoritative({ enabled: false, authorized: false }), false);
});

test('buildTradeCloseAlert формує локальні та 24/7 записи виходу і зберігає їх у журналі без дублів', () => {
  const cfg: BotConfig = {
    watchlist: ['BNBUSDT'],
    marketMode: 'futures',
    timeframe: '1h',
    minConfidence: 68,
    cooldownMinutes: 60,
    riskPerTradePct: 1.5,
    leverage: 2,
    autoBreakevenAtTp1: true,
    partialTp1Enabled: true,
    atrTrailingEnabled: true,
    atrTrailingMult: 1.5,
    autoPaperTrade: false,
    bnbFeeDiscount: false,
  };
  const candles = generateSyntheticCandles('BNBUSDT', '1h', 80, 1_760_000_000_000);
  const sig = analyzeConfluence({
    symbol: 'BNBUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'offline_sim',
    antiManipulationEnabled: false,
  });

  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...sig,
      direction: 'LONG',
      entryPrice: 457.563,
      stopLoss: 450,
      takeProfit1: 463.043,
      takeProfit2: 470,
    },
    cfg,
    1_760_000_000_000,
    0,
  );
  assert.ok(opened.position);

  const manualClose = closePositionManually(
    opened.portfolio,
    opened.position!.id,
    460.448,
    cfg,
    1_760_003_600_000,
  );
  assert.ok(manualClose.closedTrade);

  const localAlert = buildTradeCloseAlert(manualClose.closedTrade!, {
    source: 'app',
    channels: ['app'],
    telegramStatus: 'skipped',
    defaultTimeframe: cfg.timeframe,
  });
  assert.equal(localAlert.id, `loc_close_${manualClose.closedTrade!.id}`);
  assert.equal(localAlert.eventKind, 'trade_close');
  assert.equal(localAlert.channels.includes('cron'), false);
  assert.equal(localAlert.telegramStatus, 'skipped');
  assert.ok(localAlert.message.startsWith('Локальний вихід · Закрито вручну'));

  const cloudAlert = buildTradeCloseAlert(
    { ...manualClose.closedTrade!, id: 'srv_trade_2', exitReason: 'STOP_LOSS', closedAt: 1_760_003_630_000 },
    {
      source: 'cron',
      channels: ['cron', 'telegram'],
      telegramStatus: 'sent',
      defaultTimeframe: cfg.timeframe,
    },
  );
  assert.equal(cloudAlert.id, 'srv_close_srv_trade_2');
  assert.equal(cloudAlert.channels.includes('cron'), true);
  assert.ok(cloudAlert.message.startsWith('24/7 Вихід · Stop-Loss / Трейлінг'));

  // Повторне об'єднання не дублює записи і зберігає як локальні, так і 24/7 закриття навіть у межах 90с
  const merged = mergeAlertLogs([localAlert], [cloudAlert, localAlert], 100);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, cloudAlert.id);
  assert.equal(merged[1].id, localAlert.id);
});

test('runAutonomousBotTick при збої Binance (offline_sim) не закриває відкриту позицію і не відкриває 24/7 угод', () => {
  const baseTime = 1_760_000_000_000;
  const candlesReal = generateSyntheticCandles('ETHUSDT', '1h', 120, baseTime - 3_600_000);
  const liveSig = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles: candlesReal,
    dataSource: 'binance_fapi',
    useClosedCandle: true,
  });

  const cfg: BotConfig = {
    ...createInitialAutonomousState(baseTime).botConfig,
    watchlist: ['ETHUSDT', 'BTCUSDT'],
    timeframe: '1h',
    autoPaperTrade: true,
  };

  // Відкрита реальна позиція ETHUSDT @ 1543.59 із TP2 = 1587.95 (як на бойовому скріні)
  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...liveSig,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      lifecycle: 'CONFIRMED_LONG',
      entryPrice: 1543.59,
      stopLoss: 1521.89,
      takeProfit1: 1568.27,
      takeProfit2: 1587.95,
    },
    cfg,
    baseTime,
    0,
  );
  assert.ok(opened.position);

  const state = createInitialAutonomousState(baseTime);
  state.enabled = true;
  state.botConfig = cfg;
  state.portfolio = opened.portfolio;

  // Імітуємо збій Binance: getMarketCandles повернув offline_sim зі старою синтетичною ціною ~3340–3480
  const offlineBars = generateSyntheticCandles('ETHUSDT', '1h', 60, baseTime + 3_600_000).map((c) => ({
    openTime: c.openTime,
    closeTime: c.closeTime,
    high: c.high,
    low: c.low,
    close: c.close,
  }));

  const offlineSignal: SignalAnalysis = {
    ...liveSig,
    symbol: 'BTCUSDT',
    direction: 'LONG',
    lifecycle: 'CONFIRMED_LONG',
    confidenceScore: 84,
    dataSource: 'offline_sim',
    signalAgeBars: 0,
    manipulationTrap: undefined,
  };

  const outageTick = runAutonomousBotTick({
    state,
    analyses: [
      offlineSignal,
      {
        ...liveSig,
        symbol: 'ETHUSDT',
        direction: 'LONG',
        lifecycle: 'CONFIRMED_LONG',
        confidenceScore: 82,
        dataSource: 'offline_sim',
        price: 3480,
        recentBars: offlineBars,
      },
    ],
    barsByPositionKey: new Map([
      [
        'futures:ETHUSDT:1h',
        {
          atr: 20,
          source: 'offline_sim',
          bars: offlineBars,
        },
      ],
    ]),
    now: baseTime + 2 * 3_600_000,
  });

  // Відкрита позиція ETHUSDT утримана без змін, жодного фейкового TP2 або +125% MFE, 0 нових входів
  assert.equal(outageTick.closedTrades.length, 0);
  assert.equal(outageTick.openedPositions.length, 0);
  assert.equal(outageTick.triggeredSignals.length, 0);
  assert.equal(outageTick.nextState.portfolio.positions.length, 1);
  assert.equal(outageTick.nextState.portfolio.positions[0].entryPrice, 1543.59);
  assert.equal(outageTick.nextState.portfolio.positions[0].mfePct ?? 0, 0);
  assert.ok(outageTick.notes.some((n) => n.includes('офлайн-режим') || n.includes('тимчасово недоступний')));
});

test('Sanity Guard (validateBarsForPosition і evaluatePositionTick) блокує викиди >35% і пропускає плавний тренд', () => {
  const baseTime = 1_760_000_000_000;
  const candles = generateSyntheticCandles('ETHUSDT', '1h', 80, baseTime);
  const sig = analyzeConfluence({
    symbol: 'ETHUSDT',
    marketMode: 'futures',
    timeframe: '1h',
    candles,
    dataSource: 'binance_fapi',
    antiManipulationEnabled: false,
  });
  const cfg = createInitialAutonomousState(baseTime).botConfig;
  const opened = openPaperPosition(
    { initialBalanceUsdt: 10_000, balanceUsdt: 10_000, positions: [], closedTrades: [] },
    {
      ...sig,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      entryPrice: 1543.59,
      stopLoss: 1521.89,
      takeProfit1: 1568.27,
      takeProfit2: 1587.95,
    },
    cfg,
    baseTime,
    0,
  );
  const pos = opened.position!;

  // 1. Аномальний викид до 3480 (+125%) навіть із позначкою live-джерела блокується санітарним фільтром
  const spikedBars = [
    {
      openTime: baseTime + 10_000,
      closeTime: baseTime + 3_599_999,
      high: 3480,
      low: 3310,
      close: 3420,
    },
  ];
  assert.equal(validateBarsForPosition(pos, spikedBars).ok, false);
  const blockedRes = evaluatePositionAcrossCandles(pos, spikedBars, cfg, 15, baseTime + 60_000);
  assert.equal(blockedRes.anomalyBlocked, true);
  assert.equal(blockedRes.closedTrades.length, 0);
  assert.equal(blockedRes.updatedPos?.id, pos.id);

  // 2. Поодинокий тик-викид до 3480 у evaluatePositionTick теж ігнорується
  const spikedTick = evaluatePositionTick(pos, 3480, 1550, cfg, baseTime + 60_000, 15);
  assert.equal(spikedTick.closedTrades.length, 0);
  assert.equal(spikedTick.updatedPos?.mfePct ?? 0, 0);

  // 3. Реальний плавний рух (покроково +1.5%..+3% до TP2) проходить без блокування
  const normalBars = [
    { openTime: baseTime + 10_000, closeTime: baseTime + 3_599_999, high: 1570, low: 1540, close: 1568 },
    { openTime: baseTime + 3_600_000, closeTime: baseTime + 7_199_999, high: 1592, low: 1564, close: 1589 },
  ];
  assert.equal(validateBarsForPosition(pos, normalBars).ok, true);
  const normalRes = evaluatePositionAcrossCandles(pos, normalBars, cfg, 15, baseTime + 7_300_000);
  assert.equal(normalRes.anomalyBlocked, undefined);
  assert.equal(normalRes.closedTrades.length, 2); // TP1_PARTIAL + TP2
});

test('sendTelegramWithRetry повторює тимчасові збої мережі/5xx та не повторює 400 Bad Request', async () => {
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const chatId = '371195898';

  // 1. Тимчасова мережева помилка на 1-й спробі, успіх на 2-й
  let calls1 = 0;
  const resTransient = await sendTelegramWithRetry({
    botToken: token,
    chatId,
    htmlText: '<b>Test</b>',
    retryDelayMs: 5,
    maxAttempts: 2,
    fetchImpl: (async () => {
      calls1 += 1;
      if (calls1 === 1) throw new Error('ECONNRESET');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(resTransient.ok, true);
  assert.equal(resTransient.attempts, 2);
  assert.equal(calls1, 2);

  // 2. Постійна помилка 400 (невірний запит) не витрачає зайві спроби
  let calls2 = 0;
  const res400 = await sendTelegramWithRetry({
    botToken: token,
    chatId,
    htmlText: '<b>Test</b>',
    retryDelayMs: 5,
    maxAttempts: 2,
    fetchImpl: (async () => {
      calls2 += 1;
      return new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), {
        status: 400,
      });
    }) as typeof fetch,
  });
  assert.equal(res400.ok, false);
  assert.equal(res400.attempts, 1);
  assert.equal(calls2, 1);
});


