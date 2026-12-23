import type { OptionLeg, OptionStrike } from "../market";
import type { MarketBias } from "./marketAnalysisAgents";

export type OptionSide = "CE" | "PE";

export interface OptionScreenConfig {
  minOpenInterest: number;
  minVolume: number;
  maxSpreadPercent: number;
  minAbsoluteDelta: number;
  maxAbsoluteDelta: number;
  maxImpliedVolatility: number;
  minDaysToExpiry: number;
  maxDaysToExpiry: number;
}

export interface OptionCandidate {
  side: OptionSide;
  instrumentKey: string;
  strike: number;
  expiry: string;
  premium: number;
  bid: number;
  ask: number;
  spreadPercent: number;
  delta: number;
  iv: number;
  openInterest: number;
  volume: number;
  score: number;
  reasons: string[];
}

export interface OptionAnalysis {
  bias: MarketBias;
  status: "ready" | "blocked";
  call: OptionCandidate | null;
  put: OptionCandidate | null;
  blockedReasons: string[];
}

export interface OptionReadinessInput {
  tradeGateAllowed: boolean;
  analysisUpdatedAt: number | null;
  underlyingQuoteReceivedAt: number | null;
  chainUpdatedAt: number | null;
  exchange: string;
  loading: boolean;
  hasError: boolean;
  now?: number;
}

/** Fail-closed readiness gate for showing a derivatives research shortlist. */
export function evaluateOptionReadiness(input: OptionReadinessInput): { allowed: boolean; reasons: string[] } {
  const now = input.now ?? Date.now();
  const reasons: string[] = [];
  if (!Number.isFinite(now)) reasons.push("Current time is invalid.");
  if (input.exchange === "MCX") reasons.push("MCX option Greeks are unavailable; delta and IV screening is disabled.");
  if (!input.tradeGateAllowed) reasons.push("Full trade gate and 5m/15m/1h confirmation have not passed.");
  const fresh = (timestamp: number | null, maxAgeMs: number) => timestamp !== null
    && Number.isFinite(timestamp) && now - timestamp >= 0 && now - timestamp <= maxAgeMs;
  if (!fresh(input.analysisUpdatedAt, 30_000)) reasons.push("Market-agent analysis is stale or unavailable.");
  if (!fresh(input.underlyingQuoteReceivedAt, 60_000)) reasons.push("Underlying quote is stale or unavailable.");
  if (!fresh(input.chainUpdatedAt, 20_000)) reasons.push("Option-chain snapshot is stale or unavailable.");
  if (input.loading) reasons.push("Option-chain refresh is still in progress.");
  if (input.hasError) reasons.push("Option-chain refresh failed.");
  return { allowed: reasons.length === 0, reasons };
}

export const DEFAULT_OPTION_SCREEN: OptionScreenConfig = {
  minOpenInterest: 1_000,
  minVolume: 100,
  maxSpreadPercent: 8,
  minAbsoluteDelta: 0.25,
  maxAbsoluteDelta: 0.65,
  maxImpliedVolatility: 80,
  minDaysToExpiry: 1,
  maxDaysToExpiry: 45,
};

/**
 * Upstox commonly supplies expiry as YYYY-MM-DD. Treat that as the NSE/MCX
 * trading date ending at 15:30 IST (10:00 UTC), rather than midnight UTC.
 * Explicit timestamps retain their supplied timezone semantics.
 */
function expiryTimestamp(expiry: string): number | null {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const timestamp = Date.UTC(year, month - 1, day, 10, 0);
    const parsed = new Date(timestamp);
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
    return timestamp;
  }
  const parsed = Date.parse(expiry);
  return Number.isFinite(parsed) ? parsed : null;
}

function daysToExpiry(expiry: string, now: number): number | null {
  const timestamp = expiryTimestamp(expiry);
  if (timestamp === null) return null;
  return (timestamp - now) / 86_400_000;
}

function validConfig(config: OptionScreenConfig): boolean {
  const values = Object.values(config);
  return values.every(Number.isFinite)
    && config.minOpenInterest >= 0
    && config.minVolume >= 0
    && config.maxSpreadPercent > 0
    && config.minAbsoluteDelta >= 0
    && config.maxAbsoluteDelta <= 1
    && config.minAbsoluteDelta <= config.maxAbsoluteDelta
    && config.maxImpliedVolatility >= 0
    && config.minDaysToExpiry >= 0
    && config.maxDaysToExpiry >= config.minDaysToExpiry;
}

function candidate(
  side: OptionSide,
  strike: OptionStrike,
  leg: OptionLeg | null,
  config: OptionScreenConfig,
  now: number,
): { value: OptionCandidate | null; reasons: string[] } {
  const reasons: string[] = [];
  if (!leg) return { value: null, reasons: [`${side} contract is missing.`] };
  if (typeof leg.instrumentKey !== "string" || leg.instrumentKey.trim().length === 0) {
    return { value: null, reasons: [`${side} contract has no instrument identifier.`] };
  }
  if (!Number.isFinite(strike.strike) || strike.strike <= 0) {
    return { value: null, reasons: [`${side} contract has an invalid strike.`] };
  }
  const required = [leg.ltp, leg.volume, leg.oi, leg.bid, leg.ask, leg.bidQuantity, leg.askQuantity, leg.delta, leg.iv];
  if (required.some((value) => value === null || !Number.isFinite(value))) {
    return { value: null, reasons: [`${side} contract has incomplete quote or Greeks data.`] };
  }
  const ltp = leg.ltp!;
  const bid = leg.bid!;
  const ask = leg.ask!;
  const volume = leg.volume!;
  const oi = leg.oi!;
  const delta = leg.delta!;
  const iv = leg.iv!;
  const bidQuantity = leg.bidQuantity!;
  const askQuantity = leg.askQuantity!;
  if (ltp <= 0 || bid <= 0 || ask < bid || ask <= 0 || bidQuantity <= 0 || askQuantity <= 0 || volume < 0 || oi < 0 || iv < 0 || Math.abs(delta) > 1) {
    return { value: null, reasons: [`${side} contract has invalid market data.`] };
  }
  const spreadPercent = ((ask - bid) / ((ask + bid) / 2)) * 100;
  const absoluteDelta = Math.abs(delta);
  const days = daysToExpiry(strike.expiry, now);
  if (oi < config.minOpenInterest) reasons.push("Open interest is below the liquidity threshold.");
  if (volume < config.minVolume) reasons.push("Traded volume is below the liquidity threshold.");
  if (spreadPercent > config.maxSpreadPercent) reasons.push("Bid/ask spread is too wide.");
  if (absoluteDelta < config.minAbsoluteDelta || absoluteDelta > config.maxAbsoluteDelta) reasons.push("Absolute delta is outside the configured range.");
  if (iv > config.maxImpliedVolatility) reasons.push("Implied volatility is above the configured ceiling.");
  if (days === null || days < config.minDaysToExpiry || days > config.maxDaysToExpiry) reasons.push("Expiry is outside the configured holding window.");
  if (side === "CE" && delta <= 0) reasons.push("Call delta is not positive.");
  if (side === "PE" && delta >= 0) reasons.push("Put delta is not negative.");
  if (reasons.length) return { value: null, reasons };

  const liquidityScore = Math.min(1, oi / Math.max(1, config.minOpenInterest * 5)) * 25
    + Math.min(1, volume / Math.max(1, config.minVolume * 5)) * 25;
  const spreadScore = Math.max(0, 25 * (1 - spreadPercent / config.maxSpreadPercent));
  const deltaScore = Math.max(0, 25 * (1 - Math.abs(absoluteDelta - 0.45) / 0.45));
  return {
    value: {
      side,
      instrumentKey: leg.instrumentKey,
      strike: strike.strike,
      expiry: strike.expiry,
      premium: ask,
      bid,
      ask,
      spreadPercent,
      delta,
      iv,
      openInterest: oi,
      volume,
      score: Math.round((liquidityScore + spreadScore + deltaScore) * 100) / 100,
      reasons: ["Passes configured liquidity, spread, delta, IV and expiry screens."],
    },
    reasons: [],
  };
}

/**
 * Screens calls and puts independently. A candidate is a paper-research shortlist,
 * not an order instruction. No candidate is returned when the underlying bias is neutral.
 */
export function analyzeOptionChain(
  strikes: readonly OptionStrike[],
  bias: MarketBias,
  now = Date.now(),
  config: OptionScreenConfig = DEFAULT_OPTION_SCREEN,
): OptionAnalysis {
  if (bias === "neutral") {
    return { bias, status: "blocked", call: null, put: null, blockedReasons: ["Underlying direction is neutral; do not select an option."] };
  }
  if (!Number.isFinite(now) || strikes.length === 0) {
    return { bias, status: "blocked", call: null, put: null, blockedReasons: ["No valid option-chain snapshot is available."] };
  }
  if (!validConfig(config)) {
    return { bias, status: "blocked", call: null, put: null, blockedReasons: ["Option-screen configuration is invalid; no contracts were ranked."] };
  }
  const calls = strikes.map((strike) => candidate("CE", strike, strike.call, config, now).value).filter((item): item is OptionCandidate => item !== null);
  const puts = strikes.map((strike) => candidate("PE", strike, strike.put, config, now).value).filter((item): item is OptionCandidate => item !== null);
  const sort = (a: OptionCandidate, b: OptionCandidate) => b.score - a.score || a.spreadPercent - b.spreadPercent;
  calls.sort(sort);
  puts.sort(sort);
  const call = bias === "bullish" ? calls[0] ?? null : null;
  const put = bias === "bearish" ? puts[0] ?? null : null;
  const blockedReasons = bias === "bullish" && !call
    ? ["No call contract passed the configured quality filters."]
    : bias === "bearish" && !put
      ? ["No put contract passed the configured quality filters."]
      : [];
  return { bias, status: (call || put) ? "ready" : "blocked", call, put, blockedReasons };
}
