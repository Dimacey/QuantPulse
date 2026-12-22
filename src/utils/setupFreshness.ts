import type {
  Candle,
  OverextensionInfo,
  SetupFreshnessInfo,
  SignalAnalysis,
  Timeframe,
  VolumeProfileSummary,
} from './types';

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

/**
 * Поріг паузи, після якої відкриття/повернення у вкладку вважається виходом із перерви
 * та запускає сувору перевірку актуальності сетапів.
 */
export function resumeGapThresholdMs(tf: Timeframe): number {
  const tfDur = timeframeMs(tf);
  return Math.max(2 * 60_000, Math.min(20 * 60_000, Math.round(tfDur * 0.25)));
}

export function isSessionResumeGap(lastActiveAt: number | null, tf: Timeframe, now = Date.now()): boolean {
  if (!lastActiveAt || !Number.isFinite(lastActiveAt) || lastActiveAt <= 0) {
    return true;
  }
  const elapsed = now - lastActiveAt;
  return elapsed >= resumeGapThresholdMs(tf);
}

/**
 * Оцінює свіжість підтвердженого торгового сетапу, щоб бот не заходив із запізненням
 * після закриття/пробудження вкладки або коли імпульс уже відпрацював значну частину ходу.
 */
export function evaluateSetupFreshness(
  sig: SignalAnalysis,
  options?: {
    resumeAfterGap?: boolean;
    now?: number;
  },
): SetupFreshnessInfo {
  const resumeAfterGap = options?.resumeAfterGap === true;
  const now = options?.now ?? sig.timestamp ?? Date.now();
  const signalAgeBars = Math.max(1, sig.signalAgeBars ?? 1);

  const bars =
    sig.recentBars && sig.recentBars.length >= 2
      ? sig.recentBars
      : sig.candles && sig.candles.length >= 2
        ? sig.candles.slice(-20).map((c) => ({
            openTime: c.openTime,
            closeTime: c.closeTime,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        : undefined;

  let barProgressPct = 0;
  let extensionAtr = 0;
  let tp1CapturedPct = 0;
  let adverseSlPct = 0;

  const isConfirmed =
    sig.lifecycle === 'CONFIRMED_LONG' || sig.lifecycle === 'CONFIRMED_SHORT';

  if (bars && bars.length >= 2 && sig.price > 0 && sig.direction !== 'NEUTRAL') {
    const lastClosedBar = bars[bars.length - 2];
    const formingBar = bars[bars.length - 1];
    const tfDur = timeframeMs(sig.timeframe);

    if (now >= lastClosedBar.closeTime && formingBar.openTime >= lastClosedBar.openTime) {
      const elapsedSinceClose = Math.max(0, now - lastClosedBar.closeTime);
      barProgressPct = Math.max(0, Math.min(200, Math.round((elapsedSinceClose / tfDur) * 100)));
    }

    const atr = Math.max(sig.atr || 0, sig.price * 0.004);
    const anchorClose = lastClosedBar.close;
    const isConsistentCandleAnchor = Math.abs(sig.price - sig.entryPrice) <= atr * 0.35;

    if (anchorClose > 0 && isConsistentCandleAnchor) {
      const isLong = sig.direction === 'LONG';
      const favorableMove = isLong ? sig.price - anchorClose : anchorClose - sig.price;
      const peakFavorableMove = isLong
        ? formingBar.high - anchorClose
        : anchorClose - formingBar.low;
      const effectiveForwardMove = Math.max(favorableMove, peakFavorableMove * 0.72);
      extensionAtr = Number((effectiveForwardMove / atr).toFixed(2));

      const tp1Span = Math.abs(sig.takeProfit1 - anchorClose);
      if (favorableMove > 0 && tp1Span > 1e-9) {
        tp1CapturedPct = Number(((favorableMove / tp1Span) * 100).toFixed(1));
      }

      const slSpan = Math.abs(anchorClose - sig.stopLoss);
      if (favorableMove < 0 && slSpan > 1e-9) {
        adverseSlPct = Number(((-favorableMove / slSpan) * 100).toFixed(1));
      }
    }
  }

  if (!isConfirmed) {
    return {
      isFresh: true,
      status: 'fresh',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: 'Очікування',
      reasonUk: 'Сигнал ще не підтверджений.',
    };
  }

  // 1. Після пробудження/відкриття вкладки блокуємо старий сетап (який горів уже >= 1 закриту свічку тому)
  if (resumeAfterGap && signalAgeBars >= 2) {
    return {
      isFresh: false,
      status: 'stale_age',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: `Вік ${signalAgeBars} св.`,
      reasonUk: `Сетап сформувався ${signalAgeBars} закриті свічки тому — вхід після паузи пропущено, щоб не заходити навздогін.`,
    };
  }

  // 2. Протилежний рух вже зʼїв >55% стопу або ціна вже встигла втекти на значну частину ATR / TP1
  const maxExtAtr = resumeAfterGap ? 0.35 : 0.6;
  const maxTp1Pct = resumeAfterGap ? 30 : 48;
  if (adverseSlPct >= 55) {
    return {
      isFresh: false,
      status: 'stale_extended',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: `Просів ${adverseSlPct.toFixed(0)}% SL`,
      reasonUk: `Ціна вже відійшла проти сигналу на ${adverseSlPct.toFixed(0)}% дистанції Stop-Loss — очікуємо чистіший вхід.`,
    };
  }

  if (extensionAtr >= maxExtAtr || tp1CapturedPct >= maxTp1Pct) {
    return {
      isFresh: false,
      status: 'stale_extended',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: `Хід +${extensionAtr.toFixed(2)} ATR`,
      reasonUk: `Після закриття сигнальної свічки ціна вже пройшла ${extensionAtr.toFixed(2)}× ATR (${tp1CapturedPct.toFixed(0)}% шляху до TP1) — вхід пропущено.`,
    };
  }

  // 3. Якщо вкладка щойно відкрилася посеред свічки, а понад 45% її часу вже минуло — чекаємо наступну свічку
  if (resumeAfterGap && barProgressPct > 45) {
    return {
      isFresh: false,
      status: 'stale_late_candle',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: `${barProgressPct}% свічки`,
      reasonUk: `Минуло ${barProgressPct}% поточної свічки ${sig.timeframe} після сигналу — після паузи чекаємо нового підтвердження.`,
    };
  }

  if (!resumeAfterGap && barProgressPct >= 120) {
    return {
      isFresh: false,
      status: 'stale_late_candle',
      signalAgeBars,
      barProgressPct,
      extensionAtr,
      tp1CapturedPct,
      shortBadgeUk: `Застарілий бар (${barProgressPct}%)`,
      reasonUk: `Останні дані свічки ${sig.timeframe} відстають від поточного часу — очікуємо оновлення.`,
    };
  }

  return {
    isFresh: true,
    status: 'fresh',
    signalAgeBars,
    barProgressPct,
    extensionAtr,
    tp1CapturedPct,
    shortBadgeUk: 'Свіжий вхід',
    reasonUk: 'Сетап щойно підтвердився без критичного відходу ціни.',
  };
}

export interface BrowserEntryDecision {
  allowAutoEntry: boolean;
  reason: 'allowed' | 'server_24_7_active' | 'cooldown_active' | 'stale_setup';
  freshness: SetupFreshnessInfo;
  messageUk?: string;
}

export function evaluateBrowserAutoEntryGate(params: {
  signal: SignalAnalysis;
  server247Enabled: boolean;
  resumeAfterGap: boolean;
  cooldownActive: boolean;
  now?: number;
}): BrowserEntryDecision {
  const freshness = evaluateSetupFreshness(params.signal, {
    resumeAfterGap: params.resumeAfterGap,
    now: params.now,
  });

  if (params.server247Enabled) {
    return {
      allowAutoEntry: false,
      reason: 'server_24_7_active',
      freshness,
      messageUk: `Авто-вхід ${params.signal.symbol} веде активний 24/7 сервер (дубль у браузері вимкнено).`,
    };
  }

  if (params.cooldownActive) {
    return {
      allowAutoEntry: false,
      reason: 'cooldown_active',
      freshness,
      messageUk: `Для ${params.signal.symbol} ще триває збережений cooldown.`,
    };
  }

  if (!freshness.isFresh) {
    return {
      allowAutoEntry: false,
      reason: 'stale_setup',
      freshness,
      messageUk: `${params.signal.symbol}: ${freshness.reasonUk}`,
    };
  }

  return {
    allowAutoEntry: true,
    reason: 'allowed',
    freshness,
  };
}

export function pruneCooldownMap(
  raw: Record<string, number>,
  now = Date.now(),
  maxAgeMs = 24 * 3_600_000,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, ts] of Object.entries(raw)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && now - ts < maxAgeMs) {
      out[key] = ts;
    }
  }
  return out;
}

/**
 * Захист від перерозтягнення (Overextension Guard):
 * - забороняє SHORT, якщо ціна відірвалася вниз від EMA20 або свіжого POC більш ніж на 1.8× ATR,
 *   або зайшла прямо в зону VAL із перепроданим RSI (<= 36) без попереднього ретесту опору;
 * - симетрично для LONG: забороняє вхід вище 1.8× ATR від EMA20/POC або прямо в VAH при RSI >= 64;
 * - дозволяє вхід, коли ціна виконала відкат/ретест опору (POC / VAH / EMA20) чи підтримки (POC / VAL / EMA20).
 */
export function evaluateOverextensionGuard(params: {
  direction: 'LONG' | 'SHORT';
  price: number;
  ema20: number;
  atr: number;
  rsi: number;
  volumeProfile?: VolumeProfileSummary | null;
  recentCandles?: Candle[];
  postSweepConfirmed?: boolean;
}): OverextensionInfo {
  const { direction, price, ema20, rsi, volumeProfile, recentCandles = [], postSweepConfirmed = false } = params;
  const atr = Math.max(params.atr || 0, price * 0.004, 1e-9);
  const recent3 = recentCandles.slice(-3);
  const recent12 = recentCandles.slice(-12);

  if (direction === 'SHORT') {
    const emaDownAtr = (ema20 - price) / atr;
    const recent12High = recent12.length > 0 ? Math.max(...recent12.map((c) => c.high)) : price;
    const pocIsRecentAnchor = Boolean(volumeProfile && recent12High >= volumeProfile.poc - atr * 0.45);
    const pocDownAtr =
      volumeProfile && pocIsRecentAnchor ? (volumeProfile.poc - price) / atr : 0;
    const distanceAtr = Number(Math.max(emaDownAtr, pocDownAtr).toFixed(2));

    const inValZoneOversold = Boolean(
      volumeProfile && price <= volumeProfile.val * 1.006 && rsi <= 36,
    );

    const resistanceTargets = [ema20];
    if (volumeProfile) {
      resistanceTargets.push(volumeProfile.poc, volumeProfile.vah);
    }
    const minResistance = Math.min(...resistanceTargets);
    const recentRetestHigh = recent3.length > 0 ? Math.max(...recent3.map((c) => c.high)) : price;
    const touchedResistanceRecently = recentRetestHigh >= minResistance - atr * 0.25;
    const retestConfirmed =
      (touchedResistanceRecently || postSweepConfirmed) &&
      distanceAtr <= 1.25 &&
      !inValZoneOversold;

    if (!retestConfirmed && (distanceAtr > 1.8 || inValZoneOversold)) {
      const reasonUk = inValZoneOversold
        ? `Захист від перерозтягнення: ціна в зоні VAL при перепроданому RSI (${rsi.toFixed(1)}) — вхід у SHORT лише після відкоту до POC/VAH.`
        : `Захист від перерозтягнення: відрив униз ${distanceAtr.toFixed(2)}× ATR від EMA20/POC — очікуємо ретест опору перед SHORT.`;
      return {
        blocked: true,
        direction,
        distanceAtr,
        rsi: Number(rsi.toFixed(1)),
        retestConfirmed: false,
        labelUk: inValZoneOversold
          ? `Перерозтягнення біля VAL (RSI ${rsi.toFixed(0)})`
          : `Відрив ${distanceAtr.toFixed(2)}× ATR — чекаємо ретест`,
        reasonUk,
      };
    }

    return {
      blocked: false,
      direction,
      distanceAtr,
      rsi: Number(rsi.toFixed(1)),
      retestConfirmed,
      labelUk: retestConfirmed ? 'Ретест опору підтверджено' : 'Нормальна дистанція',
      reasonUk: retestConfirmed
        ? 'Ціна протестувала опір (EMA20/POC/VAH) — перерозтягнення знято.'
        : 'Дистанція до EMA20/POC у межах норми.',
    };
  }

  // Симетричний захист для LONG
  const emaUpAtr = (price - ema20) / atr;
  const recent12Low = recent12.length > 0 ? Math.min(...recent12.map((c) => c.low)) : price;
  const pocIsRecentSupport = Boolean(volumeProfile && recent12Low <= volumeProfile.poc + atr * 0.45);
  const pocUpAtr =
    volumeProfile && pocIsRecentSupport ? (price - volumeProfile.poc) / atr : 0;
  const distanceAtr = Number(Math.max(emaUpAtr, pocUpAtr).toFixed(2));

  const inVahZoneOverbought = Boolean(
    volumeProfile && price >= volumeProfile.vah * 0.994 && rsi >= 64,
  );

  const supportTargets = [ema20];
  if (volumeProfile) {
    supportTargets.push(volumeProfile.poc, volumeProfile.val);
  }
  const maxSupport = Math.max(...supportTargets);
  const recentRetestLow = recent3.length > 0 ? Math.min(...recent3.map((c) => c.low)) : price;
  const touchedSupportRecently = recentRetestLow <= maxSupport + atr * 0.25;
  const retestConfirmed =
    (touchedSupportRecently || postSweepConfirmed) &&
    distanceAtr <= 1.25 &&
    !inVahZoneOverbought;

  if (!retestConfirmed && (distanceAtr > 1.8 || inVahZoneOverbought)) {
    const reasonUk = inVahZoneOverbought
      ? `Захист від перерозтягнення: ціна в зоні VAH при перекупленому RSI (${rsi.toFixed(1)}) — вхід у LONG лише після ретесту POC/VAL.`
      : `Захист від перерозтягнення: відрив угору ${distanceAtr.toFixed(2)}× ATR від EMA20/POC — очікуємо відкат до підтримки перед LONG.`;
    return {
      blocked: true,
      direction,
      distanceAtr,
      rsi: Number(rsi.toFixed(1)),
      retestConfirmed: false,
      labelUk: inVahZoneOverbought
        ? `Перерозтягнення біля VAH (RSI ${rsi.toFixed(0)})`
        : `Відрив +${distanceAtr.toFixed(2)}× ATR — чекаємо відкат`,
      reasonUk,
    };
  }

  return {
    blocked: false,
    direction,
    distanceAtr,
    rsi: Number(rsi.toFixed(1)),
    retestConfirmed,
    labelUk: retestConfirmed ? 'Ретест підтримки підтверджено' : 'Нормальна дистанція',
    reasonUk: retestConfirmed
      ? 'Ціна протестувала підтримку (EMA20/POC/VAL) — перерозтягнення знято.'
      : 'Дистанція до EMA20/POC у межах норми.',
  };
}
