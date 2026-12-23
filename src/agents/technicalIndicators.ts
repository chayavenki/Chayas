import type { Candle } from "../market";

export interface TechnicalSnapshot {
  ema9: number | null;
  ema21: number | null;
  rsi14: number | null;
  atr14: number | null;
  vwap: number | null;
  relativeVolume: number | null;
}

function valid(values: number[]) {
  return values.every((value) => Number.isFinite(value));
}

export function ema(values: readonly number[], period: number): number | null {
  if (!Number.isInteger(period) || period < 1 || values.length < period || !valid([...values])) return null;
  const seed = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const multiplier = 2 / (period + 1);
  return values.slice(period).reduce((current, value) => value * multiplier + current * (1 - multiplier), seed);
}

export function rsi(values: readonly number[], period = 14): number | null {
  if (!Number.isInteger(period) || period < 1 || values.length <= period || !valid([...values])) return null;
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    gains += Math.max(0, change);
    losses += Math.max(0, -change);
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(0, change)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(0, -change)) / period;
  }
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

export function atr(candles: readonly Candle[], period = 14): number | null {
  if (!Number.isInteger(period) || period < 1 || candles.length <= period) return null;
  const ranges = candles.slice(1).map((candle, index) => {
    const previousClose = candles[index].close;
    return Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
  });
  if (!valid(ranges)) return null;
  const initial = ranges.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  return ranges.slice(period).reduce((current, value) => (current * (period - 1) + value) / period, initial);
}

export function sessionVwap(candles: readonly Candle[]): number | null {
  let weighted = 0;
  let volume = 0;
  for (const candle of candles) {
    const typical = (candle.high + candle.low + candle.close) / 3;
    if (!Number.isFinite(typical) || !Number.isFinite(candle.volume) || candle.volume < 0) return null;
    weighted += typical * candle.volume;
    volume += candle.volume;
  }
  return volume > 0 ? weighted / volume : null;
}

export function relativeVolume(candles: readonly Candle[], lookback = 20): number | null {
  if (!Number.isInteger(lookback) || lookback < 1 || candles.length < lookback + 1) return null;
  const prior = candles.slice(-(lookback + 1), -1).map((candle) => candle.volume);
  const latest = candles[candles.length - 1].volume;
  if (!valid([...prior, latest]) || prior.some((value) => value < 0) || latest < 0) return null;
  const baseline = prior.reduce((sum, value) => sum + value, 0) / prior.length;
  return baseline > 0 ? latest / baseline : null;
}

export function technicalSnapshot(candles: readonly Candle[]): TechnicalSnapshot {
  const closes = candles.map((candle) => candle.close);
  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    rsi14: rsi(closes, 14),
    atr14: atr(candles, 14),
    vwap: sessionVwap(candles),
    relativeVolume: relativeVolume(candles, 20),
  };
}
