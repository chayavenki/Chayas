import type { Candle, Timeframe } from "../market";
import { ema } from "./technicalIndicators";
import type { MarketBias } from "./marketAnalysisAgents";

export const CONFIRMATION_TIMEFRAMES: readonly Timeframe[] = ["5m", "15m", "1h"];

export interface TimeframeFinding {
  timeframe: Timeframe;
  bias: MarketBias;
  status: "ready" | "warming";
  candleCount: number;
  detail: string;
}

export interface MultiTimeframeConfirmation {
  allowed: boolean;
  bias: MarketBias;
  findings: TimeframeFinding[];
  reasons: string[];
}

function timeframeBias(candles: readonly Candle[], timeframe: Timeframe): TimeframeFinding {
  // Normalize provider ordering, then exclude the newest candle because it may still be forming.
  const ordered = [...candles].filter((candle) => Number.isFinite(candle.time)
    && Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.time - b.time);
  const completed = ordered.slice(0, -1);
  const closes = completed.map((candle) => candle.close);
  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  if (fast === null || slow === null || closes.length < 21) {
    return {
      timeframe,
      bias: "neutral",
      status: "warming",
      candleCount: closes.length,
      detail: `Waiting for 21 completed candles; currently have ${closes.length}.`,
    };
  }
  const lastClose = closes[closes.length - 1];
  const bias: MarketBias = fast > slow && lastClose > slow
    ? "bullish"
    : fast < slow && lastClose < slow
      ? "bearish"
      : "neutral";
  return {
    timeframe,
    bias,
    status: "ready",
    candleCount: closes.length,
    detail: `EMA9 ${fast.toFixed(2)} · EMA21 ${slow.toFixed(2)} · close ${lastClose.toFixed(2)}.`,
  };
}

export function evaluateMultiTimeframeConfirmation(
  candlesByTimeframe: Partial<Record<Timeframe, readonly Candle[]>>,
): MultiTimeframeConfirmation {
  const findings = CONFIRMATION_TIMEFRAMES.map((timeframe) =>
    timeframeBias(candlesByTimeframe[timeframe] ?? [], timeframe));
  const ready = findings.filter((item) => item.status === "ready");
  const biases = new Set(ready.map((item) => item.bias));
  const reasons: string[] = [];
  if (ready.length !== CONFIRMATION_TIMEFRAMES.length) {
    reasons.push("Waiting for completed 5-minute, 15-minute and 1-hour candle history.");
  } else if (biases.size !== 1 || ready[0]?.bias === "neutral") {
    reasons.push("5-minute, 15-minute and 1-hour trends do not all agree directionally.");
  }
  const agreedBias = ready[0]?.bias ?? "neutral";
  const bias = reasons.length === 0 ? agreedBias : "neutral";
  return { allowed: reasons.length === 0, bias, findings, reasons };
}
