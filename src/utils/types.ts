export type MarketMode = 'spot' | 'futures';
export type Timeframe = '5m' | '15m' | '1h' | '4h';
export type DataSourceType = 'binance_vision' | 'binance_fapi' | 'binance_ws' | 'offline_sim';
export type MarketRegime = 'trending_bull' | 'trending_bear' | 'consolidation' | 'high_volatility';
export type SignalDirection = 'LONG' | 'SHORT' | 'NEUTRAL';
export type SignalLifecycle = 'WAIT' | 'FORMING' | 'CONFIRMED_LONG' | 'CONFIRMED_SHORT' | 'COOLDOWN';

export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
  quoteVolume: number;
  trades: number;
  takerBuyBaseVolume: number;
  takerBuyQuoteVolume: number;
}

export interface OrderBookSnapshot {
  bids: [number, number][];
  asks: [number, number][];
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  imbalance: number; // [-1, 1], > 0 означає перевагу покупців (Bid)
}

export interface VolumeProfileBucket {
  priceLow: number;
  priceHigh: number;
  priceMid: number;
  volume: number;
  isInValueArea: boolean;
}

export type FrvpPrecisionMode = 'standard' | 'high' | 'atr_auto';

export interface VolumeProfileSummary {
  poc: number;
  vah: number;
  val: number;
  totalVolume: number;
  windowBars: number;
  precisionMode?: FrvpPrecisionMode;
  binsCount?: number;
  buckets: VolumeProfileBucket[];
}

export type ManipulationTrapKind = 'none' | 'anti_whip' | 'sweep_high' | 'sweep_low';

export interface ManipulationTrapInfo {
  active: boolean;
  kind: ManipulationTrapKind;
  labelUk: string;
  detailUk: string;
  blockedDirections: ('LONG' | 'SHORT')[];
  rangeSpanAtrRatio: number;
}

export type PriceChannelTrend = 'ascending' | 'descending' | 'flat';

export interface PriceChannelInfo {
  windowBars: number;
  startIndexOffset: number; // зміщення початку в масиві свічок
  endIndexOffset?: number; // зміщення кінця розрахунку каналу в масиві свічок
  startUpper: number;
  endUpper: number;
  startMid: number;
  endMid: number;
  startLower: number;
  endLower: number;
  upper: number;
  midline: number;
  lower: number;
  slopePctPerBar: number;
  r2: number; // 0..1 якість каналу
  trend: PriceChannelTrend;
  positionPct: number; // 0 = нижня межа, 50 = середина, 100 = верхня межа
  channelWidthPct: number;
  labelUk: string;
  summaryUk: string;
}

export interface PostSweepSetupInfo {
  active: boolean;
  direction: 'LONG' | 'SHORT' | 'NEUTRAL';
  phaseUk: string;
  detailUk: string;
  sweepLevel: number;
  scoreBoost: number;
}

export interface LiquidityLevelsInfo {
  pdh: number | null;
  pdl: number | null;
  pwh: number | null;
  pwl: number | null;
  swingHigh: number;
  swingLow: number;
  pdhSource: 'prev_utc_day' | 'rolling_24h' | 'none';
  sweptPdhRecently: boolean;
  sweptPdlRecently: boolean;
  summaryUk: string;
}

export interface ConfluenceFactor {
  id: string;
  label: string;
  weight: number;
  score: number; // 0..100
  bias: SignalDirection;
  metricText: string;
  rationale: string;
}

export interface SetupFreshnessInfo {
  isFresh: boolean;
  status: 'fresh' | 'stale_age' | 'stale_extended' | 'stale_late_candle';
  signalAgeBars: number;
  barProgressPct: number;
  extensionAtr: number;
  tp1CapturedPct: number;
  shortBadgeUk: string;
  reasonUk: string;
}

export interface OverextensionInfo {
  blocked: boolean;
  direction: 'LONG' | 'SHORT';
  distanceAtr: number;
  rsi: number;
  retestConfirmed: boolean;
  labelUk: string;
  reasonUk: string;
}

export interface SignalAnalysis {
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  higherTimeframe: Timeframe;
  timestamp: number;
  price: number;
  change24hPct: number;
  regime: MarketRegime;
  regimeLabel: string;
  adx: number;
  atr: number;
  atrPct: number;
  rsi: number;
  macdHistogram: number;
  takerBuyRatio: number;
  volumeSpikeRatio: number;
  orderBookImbalance: number;
  fundingRatePct: number;
  direction: SignalDirection;
  confidenceScore: number;
  lifecycle: SignalLifecycle;
  entryPrice: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  riskRewardRatio: number;
  factors: ConfluenceFactor[];
  summaryUk: string;
  dataSource: DataSourceType;
  candles?: Candle[];
  recentBars?: Array<{
    openTime: number;
    closeTime: number;
    high: number;
    low: number;
    close: number;
  }>;
  orderBook?: OrderBookSnapshot;
  volumeProfile?: VolumeProfileSummary;
  recentReturns?: number[];
  manipulationTrap?: ManipulationTrapInfo;
  postSweepSetup?: PostSweepSetupInfo;
  priceChannel?: PriceChannelInfo;
  liquidityLevels?: LiquidityLevelsInfo;
  signalAgeBars?: number;
  setupFreshness?: SetupFreshnessInfo;
  overextension?: OverextensionInfo;
}

export type PositionSizingMode = 'risk' | 'fixed_margin';

export interface TradeOrderOverride {
  marginUsdt?: number;
  leverage?: number;
}

export interface BotConfig {
  watchlist: string[];
  marketMode: MarketMode;
  timeframe: Timeframe;
  minConfidence: number;
  cooldownMinutes: number;
  riskPerTradePct: number;
  leverage: number;
  positionSizingMode?: PositionSizingMode;
  fixedMarginUsdt?: number;
  maxMarginSharePct?: number;
  autoBreakevenAtTp1: boolean;
  earlyBreakeven15mCloseEnabled?: boolean;
  partialTp1Enabled?: boolean;
  atrTrailingEnabled?: boolean;
  atrTrailingMult?: number;
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  mtfStrictGate?: boolean;
  dailyLossLimitPct?: number;
  maxConsecutiveLosses?: number;
  correlationFilterEnabled?: boolean;
  correlationThreshold?: number;
  correlationAction?: 'warn' | 'halve' | 'block';
  antiManipulationEnabled?: boolean;
  maxSameDirectionPositions?: number;
  frvpPrecision?: FrvpPrecisionMode;
  autoPaperTrade: boolean;
  bnbFeeDiscount: boolean;
}

export interface PaperPosition {
  id: string;
  symbol: string;
  timeframe?: Timeframe;
  marketMode: MarketMode;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  quantity: number;
  notionalUsdt: number;
  marginUsdt: number;
  leverage: number;
  stopLoss: number;
  initialStopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  liquidationPrice: number | null;
  tp1Hit: boolean;
  breakevenActive: boolean;
  trailingActive?: boolean;
  entryFeeUsdt: number;
  openedAt: number;
  lastEvaluatedAt?: number;
  lastBarOpenTime?: number;
  lastBarHigh?: number;
  lastBarLow?: number;
  highestPriceSeen?: number;
  lowestPriceSeen?: number;
  maePct?: number;
  mfePct?: number;
  journalNote?: string;
  confidenceScore: number;
  regime: MarketRegime;
}

export type ExitReason = 'TP1_PARTIAL' | 'TP2' | 'STOP_LOSS' | 'LIQUIDATION' | 'MANUAL';

export interface ClosedPaperTrade {
  id: string;
  symbol: string;
  timeframe?: Timeframe;
  marketMode: MarketMode;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  notionalUsdt: number;
  marginUsdt: number;
  leverage: number;
  exitReason: ExitReason;
  grossPnlUsdt: number;
  feesUsdt: number;
  netPnlUsdt: number;
  pnlPct: number;
  openedAt: number;
  closedAt: number;
  confidenceScore: number;
  maePct?: number;
  mfePct?: number;
  captureRatioPct?: number;
  journalNote?: string;
  regime?: MarketRegime;
}

export interface PortfolioState {
  initialBalanceUsdt: number;
  balanceUsdt: number;
  positions: PaperPosition[];
  closedTrades: ClosedPaperTrade[];
  autoTradePausedUntil?: number | null;
  autoTradePauseReason?: string | null;
  killSwitchResetAt?: number;
}

export interface BacktestResult {
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  barsTested: number;
  higherTfBarsTested?: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  netProfitUsdt: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  expectancyUsdt: number;
  sharpeProxy: number;
  equityCurve: { time: number; equity: number }[];
  trades: ClosedPaperTrade[];
}

export interface BacktestOptimizationRow {
  id: string;
  minConfidence: number;
  mtfStrictGate: boolean;
  slAtrMult: number;
  tp1AtrMult: number;
  tp2AtrMult: number;
  atrTrailingMult: number;
  partialTp1Enabled: boolean;
  totalTrades: number;
  winRatePct: number;
  profitFactor: number;
  netProfitUsdt: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  expectancyUsdt: number;
  score: number;
}

export interface PortfolioBacktestResult {
  symbols: string[];
  marketMode: MarketMode;
  timeframe: Timeframe;
  barsTested: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  netProfitUsdt: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  expectancyUsdt: number;
  killSwitchTriggers: number;
  skippedByCorrelationOrLimit: number;
  perSymbolStats: Array<{
    symbol: string;
    trades: number;
    winRatePct: number;
    netPnlUsdt: number;
  }>;
  equityCurve: { time: number; equity: number }[];
  trades: ClosedPaperTrade[];
}

export interface NotificationConfig {
  browserAlertsEnabled: boolean;
  soundEnabled: boolean;
  telegramEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  minAlertConfidence: number;
  cronWebhookSecret: string;
}

export type AlertEventKind = 'signal' | 'auto_entry' | 'trade_close';

export interface AlertLogItem {
  id: string;
  timestamp: number;
  eventKind?: AlertEventKind;
  symbol: string;
  marketMode: MarketMode;
  timeframe: Timeframe;
  direction: 'LONG' | 'SHORT';
  confidenceScore: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  exitPrice?: number;
  exitReason?: ExitReason;
  netPnlUsdt?: number;
  pnlPct?: number;
  marginUsdt?: number;
  leverage?: number;
  channels: ('app' | 'telegram' | 'cron')[];
  telegramStatus: 'sent' | 'pending' | 'skipped' | 'error';
  message: string;
}

export interface HealthResponse {
  status: 'ok';
  guestStrictMode: boolean;
  devAutoUnlock: boolean;
}

export interface AutonomousTickLog {
  id: string;
  timestamp: number;
  scannedCount: number;
  triggeredCount: number;
  openedCount: number;
  closedCount: number;
  telegramSent: number;
  summaryUk: string;
}

export interface TabAnalyticsState {
  tabViews: Record<string, number>;
  updatedAt: number;
}

export interface AutonomousBotState {
  version: number;
  enabled: boolean;
  botConfig: BotConfig;
  minAlertConfidence: number;
  telegramEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  portfolio: PortfolioState;
  cooldownsByKey: Record<string, number>;
  lastTickAt: number | null;
  tickCount: number;
  lastTickSummaryUk: string | null;
  recentTickLogs: AutonomousTickLog[];
  recentAlertEvents?: AlertLogItem[];
  analytics?: TabAnalyticsState;
  updatedAt: number;
}

export type StorageDriver = 'gcs' | 'upstash_redis' | 'local_file';

export interface AutonomousStatusResponse {
  ok: true;
  authorized: boolean;
  requiresSecret: boolean;
  storageDriver: StorageDriver;
  bucketName: string | null;
  objectName: string;
  enabled: boolean;
  hasTelegramToken: boolean;
  hasTelegramChatId: boolean;
  telegramEnabled: boolean;
  minAlertConfidence: number;
  botConfig: BotConfig | null;
  portfolio: PortfolioState | null;
  portfolioSummary: {
    balanceUsdt: number;
    openPositionsCount: number;
    closedTradesCount: number;
    realizedPnlUsdt: number;
  };
  lastTickAt: number | null;
  tickCount: number;
  lastTickSummaryUk: string | null;
  recentTickLogs: AutonomousTickLog[];
  recentAlertEvents?: AlertLogItem[];
  updatedAt: number;
}


