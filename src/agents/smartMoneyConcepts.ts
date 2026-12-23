import type { Candle } from "../market";
import { atr } from "./technicalIndicators";

export type SmartMoneyDirection = "bullish" | "bearish" | "neutral";
export type SmartMoneyState = "confirmed" | "watching" | "invalidated" | "not-detected" | "warming";

export interface SmartMoneyEvidence {
  id: "order-block" | "liquidity-sweep" | "displacement" | "ifvg" | "irl-fvg" | "mss" | "bos";
  label: string;
  state: SmartMoneyState;
  direction: SmartMoneyDirection;
  detail: string;
  zone?: { low: number; high: number };
  candleTime?: number;
}

export interface SmartMoneySnapshot {
  status: "ready" | "warming";
  bias: SmartMoneyDirection;
  confidence: number | null;
  completedCandles: number;
  evidence: SmartMoneyEvidence[];
  detail: string;
}

interface Swing {
  index: number;
  price: number;
}

interface Gap {
  direction: "bullish" | "bearish";
  low: number;
  high: number;
  index: number;
}

const NEUTRAL: SmartMoneyDirection = "neutral";
const LEFT_RIGHT = 2;

function normalize(candles: readonly Candle[]): Candle[] {
  const ordered = [...new Map(candles
    .filter((c) => Number.isFinite(c.time) && [c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite)
      && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0
      && c.high >= Math.max(c.open,c.close) && c.low <= Math.min(c.open,c.close))
    .sort((a,b) => a.time-b.time)
    .map((c) => [c.time,c] as const)).values()];
  // Conservatively exclude the latest candle because the provider may still be building it.
  return ordered.slice(0, -1);
}

function findSwings(candles: readonly Candle[]): { highs: Swing[]; lows: Swing[] } {
  const highs: Swing[] = [];
  const lows: Swing[] = [];
  for (let i = LEFT_RIGHT; i < candles.length - LEFT_RIGHT; i += 1) {
    const window = candles.slice(i - LEFT_RIGHT, i + LEFT_RIGHT + 1);
    if (candles[i].high === Math.max(...window.map((c) => c.high))
      && window.filter((c) => c.high === candles[i].high).length === 1) {
      highs.push({ index: i, price: candles[i].high });
    }
    if (candles[i].low === Math.min(...window.map((c) => c.low))
      && window.filter((c) => c.low === candles[i].low).length === 1) {
      lows.push({ index: i, price: candles[i].low });
    }
  }
  return { highs, lows };
}

function makeEvidence(
  id: SmartMoneyEvidence["id"],
  label: string,
  state: SmartMoneyState,
  direction: SmartMoneyDirection,
  detail: string,
  extra: Partial<Pick<SmartMoneyEvidence, "zone" | "candleTime">> = {},
): SmartMoneyEvidence {
  return { id, label, state, direction, detail, ...extra };
}

function findGaps(candles: readonly Candle[]): Gap[] {
  const gaps: Gap[] = [];
  for (let i = 2; i < candles.length; i += 1) {
    const older = candles[i - 2];
    const current = candles[i];
    if (current.low > older.high) {
      gaps.push({ direction: "bullish", low: older.high, high: current.low, index: i });
    } else if (current.high < older.low) {
      gaps.push({ direction: "bearish", low: current.high, high: older.low, index: i });
    }
  }
  return gaps;
}

function orderBlock(
  candles: readonly Candle[],
  swings: ReturnType<typeof findSwings>,
  atrValue: number,
): SmartMoneyEvidence {
  const start = Math.max(2, candles.length - 18);
  for (let i = candles.length - 1; i >= start; i -= 1) {
    const candle = candles[i];
    const range = candle.high - candle.low;
    const body = Math.abs(candle.close - candle.open);
    if (range <= 0 || body < atrValue * 1.1 || body / range < 0.6) continue;
    const bullish = candle.close > candle.open;
    const relevantSwing = bullish
      ? [...swings.highs].reverse().find((s) => s.index < i)
      : [...swings.lows].reverse().find((s) => s.index < i);
    if (!relevantSwing || (bullish ? candle.close <= relevantSwing.price : candle.close >= relevantSwing.price)) continue;
    let origin = -1;
    for (let j = i - 1; j >= Math.max(0, i - 5); j -= 1) {
      if (bullish ? candles[j].close < candles[j].open : candles[j].close > candles[j].open) {
        origin = j;
        break;
      }
    }
    if (origin < 0) continue;
    const source = candles[origin];
    const invalidated = candles.slice(origin + 1).some((c) => bullish ? c.close < source.low : c.close > source.high);
    const touched = candles.slice(origin + 1).some((c) => c.low <= source.high && c.high >= source.low);
    const zone = { low: source.low, high: source.high };
    if (invalidated) {
      return makeEvidence("order-block", "Order block", "watching", bullish ? "bullish" : "bearish",
        "A displacement-origin candle was found, but its zone has been invalidated by a later close.", { zone, candleTime: source.time });
    }
    return makeEvidence("order-block", "Order block", "confirmed", bullish ? "bullish" : "bearish",
      `${bullish ? "Bullish" : "Bearish"} last-opposite-candle zone before a displacement close through a prior swing; ${touched ? "price has revisited the zone" : "zone has not yet been revisited"}.`,
      { zone, candleTime: source.time });
  }
  return makeEvidence("order-block", "Order block", "not-detected", NEUTRAL,
    "No recent opposite candle followed by qualifying displacement and swing break was found.");
}

export function analyzeSmartMoney(candleInput: readonly Candle[]): SmartMoneySnapshot {
  const candles = normalize(candleInput);
  const empty = (detail: string): SmartMoneySnapshot => ({
    status: "warming", bias: NEUTRAL, confidence: null, completedCandles: candles.length,
    evidence: ([
      ["order-block","Order block"],["liquidity-sweep","Liquidity sweep"],["displacement","Displacement"],
      ["ifvg","Inversion FVG"],["irl-fvg","Internal-range FVG"],["mss","Market structure shift"],["bos","Break of structure"],
    ] as const).map(([id,label]) => makeEvidence(id,label,"warming",NEUTRAL,detail)),
    detail,
  });
  if (candles.length < 30) return empty("Need at least 30 valid completed candles to confirm swings and structural context.");
  const swings = findSwings(candles);
  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  const atrValue = atr(candles, 14);
  if (atrValue === null || atrValue <= 0 || swings.highs.length < 2 || swings.lows.length < 2) {
    return empty("Waiting for usable ATR and at least two confirmed swing highs and lows.");
  }
  const latestHigh = [...swings.highs].reverse().find((s) => s.index < candles.length - 2);
  const latestLow = [...swings.lows].reverse().find((s) => s.index < candles.length - 2);
  let sweepEvent: { direction: "bullish" | "bearish"; index: number; level: number; wick: number } | null = null;
  for (let i = candles.length - 1; i >= Math.max(LEFT_RIGHT + 2, candles.length - 8); i -= 1) {
    const priorLow = [...swings.lows].reverse().find((s) => s.index < i - LEFT_RIGHT);
    const priorHigh = [...swings.highs].reverse().find((s) => s.index < i - LEFT_RIGHT);
    const candidate = candles[i];
    if (priorLow && candidate.low < priorLow.price && candidate.close > priorLow.price) {
      sweepEvent = { direction: "bullish", index: i, level: priorLow.price, wick: candidate.low };
      break;
    }
    if (priorHigh && candidate.high > priorHigh.price && candidate.close < priorHigh.price) {
      sweepEvent = { direction: "bearish", index: i, level: priorHigh.price, wick: candidate.high };
      break;
    }
  }
  const sweepDirection: SmartMoneyDirection = sweepEvent?.direction ?? NEUTRAL;
  const sweep = sweepEvent
    ? makeEvidence("liquidity-sweep","Liquidity sweep","confirmed",sweepDirection,
      `${sweepDirection === "bullish" ? "Sell-side" : "Buy-side"} liquidity was pierced and reclaimed by a completed candle within the last seven bars.`,
      { zone: sweepDirection === "bullish" ? { low: sweepEvent.wick, high: sweepEvent.level } : { low: sweepEvent.level, high: sweepEvent.wick }, candleTime: candles[sweepEvent.index].time })
    : makeEvidence("liquidity-sweep","Liquidity sweep","not-detected",NEUTRAL,
      "No confirmed swing-level sweep and reclaim was found in the latest seven completed bars.");
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const displacementDirection: SmartMoneyDirection = range > 0 && body >= atrValue * 1.2 && body / range >= 0.65
    ? last.close > last.open && (last.high - last.close) / range <= 0.2 ? "bullish"
      : last.close < last.open && (last.close - last.low) / range <= 0.2 ? "bearish" : NEUTRAL
    : NEUTRAL;
  const displacement = makeEvidence("displacement","Displacement",displacementDirection === NEUTRAL ? "not-detected" : "confirmed",
    displacementDirection, displacementDirection === NEUTRAL
      ? "No completed candle met the 1.2× ATR body and 65% range-expansion thresholds with a close near its extreme."
      : `Large ${displacementDirection} candle: body ${(body / atrValue).toFixed(2)}× ATR and ${(body / range * 100).toFixed(0)}% of its range.`,
    { candleTime: last.time });
  const recentSwingsHigh = latestHigh;
  const recentSwingsLow = latestLow;
  const bullishBos = Boolean(recentSwingsHigh && last.close > recentSwingsHigh.price && previous.close <= recentSwingsHigh.price);
  const bearishBos = Boolean(recentSwingsLow && last.close < recentSwingsLow.price && previous.close >= recentSwingsLow.price);
  const bosDirection: SmartMoneyDirection = bullishBos && !bearishBos ? "bullish"
    : bearishBos && !bullishBos ? "bearish" : NEUTRAL;
  const bos = makeEvidence("bos","Break of structure",bosDirection === NEUTRAL ? "not-detected" : "confirmed",bosDirection,
    bosDirection === NEUTRAL ? "No latest-close cross through a confirmed swing high or low."
      : `Completed close broke the prior confirmed swing ${bosDirection === "bullish" ? "high" : "low"}.`,
    { candleTime: last.time });
  let mssDirection: SmartMoneyDirection = NEUTRAL;
  let mssTime: number | undefined;
  if (sweepEvent) {
    const opposingSwing = sweepEvent.direction === "bullish"
      ? [...swings.highs].reverse().find((s) => s.index < sweepEvent!.index - LEFT_RIGHT)
      : [...swings.lows].reverse().find((s) => s.index < sweepEvent!.index - LEFT_RIGHT);
    if (opposingSwing) {
      for (let i = sweepEvent.index + 1; i < candles.length; i += 1) {
        const priorClose = candles[i - 1].close;
        const close = candles[i].close;
        const crossed = sweepEvent.direction === "bullish"
          ? close > opposingSwing.price && priorClose <= opposingSwing.price
          : close < opposingSwing.price && priorClose >= opposingSwing.price;
        if (crossed) {
          mssDirection = sweepEvent.direction;
          mssTime = candles[i].time;
          break;
        }
      }
    }
  }
  const mss = makeEvidence("mss","Market structure shift",mssDirection === NEUTRAL ? "not-detected" : "confirmed",mssDirection,
    mssDirection === NEUTRAL
      ? "No recent liquidity sweep followed by a later close through the opposing pre-sweep confirmed swing was detected."
      : `A completed liquidity sweep was followed by a later close through the opposing swing, confirming a ${mssDirection} shift.`,
    mssTime === undefined ? {} : { candleTime: mssTime });
  const gaps = findGaps(candles.slice(-30));
  const latestGap = gaps[gaps.length - 1];
  const dealingHigh = latestHigh?.price ?? Math.max(...candles.slice(-20).map((c) => c.high));
  const dealingLow = latestLow?.price ?? Math.min(...candles.slice(-20).map((c) => c.low));
  const irl = gaps.slice().reverse().find((gap) => gap.low >= dealingLow && gap.high <= dealingHigh) ?? null;
  const irlFvg = makeEvidence("irl-fvg","IRL fair value gap",irl ? "confirmed" : "not-detected",irl?.direction ?? NEUTRAL,
    irl ? `${irl.direction} three-candle imbalance inside the latest confirmed swing dealing range (operational IRL definition).`
      : "No recent three-candle imbalance fully inside the latest confirmed swing dealing range.",
    irl ? { zone: { low: irl.low, high: irl.high }, candleTime: candles.slice(-30)[irl.index].time } : {});
  const oldGaps = findGaps(candles.slice(-30, -1));
  const inverted = oldGaps.slice().reverse().find((gap) => gap.direction === "bearish"
    ? last.close > gap.high && previous.close <= gap.high
    : last.close < gap.low && previous.close >= gap.low);
  const ifvgDirection: SmartMoneyDirection = inverted
    ? inverted.direction === "bearish" ? "bullish" : "bearish" : NEUTRAL;
  const ifvg = makeEvidence("ifvg","Inversion FVG",inverted ? "confirmed" : "not-detected",ifvgDirection,
    inverted ? `A prior ${inverted.direction} FVG was closed through and inverted to ${ifvgDirection}.`
      : "No prior FVG boundary was crossed by the latest completed close.",
    inverted ? { zone: { low: inverted.low, high: inverted.high }, candleTime: candles.slice(-30, -1)[inverted.index].time } : {});
  const ob = orderBlock(candles, swings, atrValue);
  const directionalStructure = mssDirection !== NEUTRAL ? mssDirection : bosDirection;
  const supporting = [sweepDirection, displacementDirection, ifvgDirection, irl?.direction ?? NEUTRAL, ob.direction]
    .filter((direction) => direction !== NEUTRAL);
  const matching = supporting.filter((direction) => direction === directionalStructure).length;
  const bias: SmartMoneyDirection = directionalStructure !== NEUTRAL
    && displacementDirection === directionalStructure && matching >= 2 ? directionalStructure : NEUTRAL;
  const evidence = [ob, sweep, displacement, ifvg, irlFvg, mss, bos];
  const detail = bias === NEUTRAL
    ? "Smart-money confluence is incomplete: a structure break/shift, directional displacement and at least two supporting clues must align."
    : `${bias.toUpperCase()} confluence: structure, displacement and ${matching} supporting liquidity/imbalance clues align.`;
  return { status: "ready", bias, confidence: bias === NEUTRAL ? 0.2 : Math.min(0.85, 0.55 + matching * 0.08),
    completedCandles: candles.length, evidence, detail };
}
