import type { Candle } from "../market";
import { ema } from "./technicalIndicators";

export interface BacktestConfig {
  fastPeriod: number;
  slowPeriod: number;
  allowShort: boolean;
  feeBpsPerSide: number;
  slippageBpsPerSide: number;
  initialCapital: number;
  positionFraction: number;
  quantityStep: number;
}

export interface BacktestTrade {
  side: "LONG" | "SHORT";
  quantity: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  fees: number;
  slippage: number;
  costs: number;
  netPnl: number;
  returnPercent: number;
}

export interface BacktestResult {
  status: "ready" | "insufficient-data" | "invalid-config";
  trades: BacktestTrade[];
  initialCapital: number;
  finalCapital: number;
  netPnl: number;
  netReturnPercent: number;
  maxDrawdownPercent: number;
  winRatePercent: number;
  profitFactor: number | null;
  averageTradePnl: number;
  totalCosts: number;
  exposurePercent: number;
  notes: string[];
}

export const DEFAULT_BACKTEST_CONFIG: BacktestConfig = {
  fastPeriod: 9,
  slowPeriod: 21,
  allowShort: false,
  feeBpsPerSide: 3,
  slippageBpsPerSide: 5,
  initialCapital: 100_000,
  positionFraction: 1,
  quantityStep: 1,
};

interface OpenPosition {
  side: "LONG" | "SHORT";
  entryTime: number;
  entryPrice: number;
  quantity: number;
  entryCost: number;
  entryNotional: number;
  entryReferencePrice: number;
  entrySlippage: number;
}

function validConfig(config: BacktestConfig): boolean {
  return Number.isInteger(config.fastPeriod)
    && Number.isInteger(config.slowPeriod)
    && config.fastPeriod > 0
    && config.slowPeriod > config.fastPeriod
    && typeof config.allowShort === "boolean"
    && Number.isFinite(config.feeBpsPerSide)
    && config.feeBpsPerSide >= 0
    && Number.isFinite(config.slippageBpsPerSide)
    && config.slippageBpsPerSide >= 0
    && Number.isFinite(config.initialCapital)
    && config.initialCapital > 0
    && Number.isFinite(config.positionFraction)
    && config.positionFraction > 0
    && config.positionFraction <= 1
    && Number.isInteger(config.quantityStep)
    && config.quantityStep > 0;
}

function emptyResult(status: BacktestResult["status"], capital: number, notes: string[]): BacktestResult {
  return {
    status, trades: [], initialCapital: capital, finalCapital: capital, netPnl: 0,
    netReturnPercent: 0, maxDrawdownPercent: 0, winRatePercent: 0,
    profitFactor: null, averageTradePnl: 0, totalCosts: 0, exposurePercent: 0, notes,
  };
}

/**
 * EMA crossover research simulation. Signals are calculated using the close of
 * completed bar i; fills occur no earlier than the open of bar i+1.
 * A position is marked/exited at the final close for end-of-test accounting.
 * No leverage, compounding, taxes, funding, market impact or partial fills are modeled.
 */
export function runEmaBacktest(
  inputCandles: readonly Candle[],
  config: BacktestConfig = DEFAULT_BACKTEST_CONFIG,
): BacktestResult {
  if (!validConfig(config)) {
    return emptyResult("invalid-config", Number.isFinite(config.initialCapital) && config.initialCapital > 0 ? config.initialCapital : 0,
      ["Backtest configuration is invalid."]);
  }
  const sortedCandles = [...new Map([...inputCandles]
    .filter((c) => Number.isFinite(c.time) && [c.open,c.high,c.low,c.close].every(Number.isFinite)
      && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0
      && c.high >= Math.max(c.open,c.close) && c.low <= Math.min(c.open,c.close))
    .sort((a,b) => a.time-b.time)
    .map((candle) => [candle.time, candle] as const)).values()];
  // Upstox can include the still-forming current interval; exclude the newest
  // timestamp conservatively rather than risk trading on an unfinished candle.
  const candles = sortedCandles.slice(0, -1);
  if (candles.length < config.slowPeriod + 2) {
    return emptyResult("insufficient-data", config.initialCapital,
      [`At least ${config.slowPeriod + 2} valid candles are required.`]);
  }

  const feeRate = config.feeBpsPerSide / 10_000;
  const slippageRate = config.slippageBpsPerSide / 10_000;
  let capital = config.initialCapital;
  let position: OpenPosition | null = null;
  const trades: BacktestTrade[] = [];
  let exposureBars = 0;
  let peak = capital;
  let maxDrawdown = 0;
  let equity = capital;

  const closePosition = (bar: Candle, rawPrice: number) => {
    if (!position) return;
    const exitPrice = position.side === "LONG" ? rawPrice * (1 - slippageRate) : rawPrice * (1 + slippageRate);
    const exitNotional = position.quantity * exitPrice;
    const exitFee = exitNotional * feeRate;
    const exitSlippage = position.quantity * Math.abs(exitPrice - rawPrice);
    const grossPnl = position.side === "LONG"
      ? position.quantity * (rawPrice - position.entryReferencePrice)
      : position.quantity * (position.entryReferencePrice - rawPrice);
    const fees = position.entryCost + exitFee;
    const slippage = position.entrySlippage + exitSlippage;
    const costs = fees + slippage;
    const netPnl = grossPnl - costs;
    capital += netPnl;
    trades.push({
      side: position.side, quantity: position.quantity, entryTime: position.entryTime, exitTime: bar.time,
      entryPrice: position.entryPrice, exitPrice, grossPnl, fees, slippage, costs, netPnl,
      returnPercent: position.entryNotional > 0 ? netPnl / position.entryNotional * 100 : 0,
    });
    position = null;
  };

  const openPosition = (bar: Candle, side: "LONG" | "SHORT") => {
    const budget = capital * config.positionFraction;
    const rawPrice = bar.open;
    const entryPrice = side === "LONG" ? rawPrice * (1 + slippageRate) : rawPrice * (1 - slippageRate);
    const perLotNotional = entryPrice * config.quantityStep;
    const perLotRequired = perLotNotional * (1 + feeRate);
    const lots = Math.floor(budget / perLotRequired);
    if (lots < 1) return;
    const quantity = lots * config.quantityStep;
    const entryNotional = quantity * entryPrice;
    const entryCost = entryNotional * feeRate;
    const entrySlippage = quantity * Math.abs(entryPrice - rawPrice);
    position = {
      side, entryTime: bar.time, entryPrice, quantity, entryCost, entryNotional,
      entryReferencePrice: rawPrice, entrySlippage,
    };
  };

  let previousFast: number | null = null;
  let previousSlow: number | null = null;
  const warmup = config.slowPeriod - 1;
  for (let index = 0; index < candles.length; index += 1) {
    const closes = candles.slice(0, index + 1).map((c) => c.close);
    const fast = ema(closes, config.fastPeriod);
    const slow = ema(closes, config.slowPeriod);
    if (index > 0 && position) exposureBars += 1;

    // Mark-to-market open position on this completed close for drawdown tracking.
    equity = capital;
    if (position) {
      const unrealized = position.side === "LONG"
        ? position.quantity * (candles[index].close - position.entryReferencePrice)
        : position.quantity * (position.entryReferencePrice - candles[index].close);
      const estimatedExitSlippage = position.quantity * candles[index].close * slippageRate;
      equity += unrealized - position.entryCost - position.entrySlippage - position.quantity * candles[index].close * feeRate - estimatedExitSlippage;
    }
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak * 100);

    if (fast === null || slow === null || index < warmup) {
      previousFast = fast;
      previousSlow = slow;
      continue;
    }
    const next = candles[index + 1];
    if (!next) {
      // Close at the final bar close, with costs, so the report is fully realized.
      if (position) closePosition(candles[index], candles[index].close);
      break;
    }
    const crossedUp = previousFast !== null && previousSlow !== null && previousFast <= previousSlow && fast > slow;
    const crossedDown = previousFast !== null && previousSlow !== null && previousFast >= previousSlow && fast < slow;
    if (crossedUp) {
      if (position) closePosition(next, next.open);
      openPosition(next, "LONG");
    } else if (crossedDown) {
      if (position) closePosition(next, next.open);
      if (config.allowShort) openPosition(next, "SHORT");
    }
    previousFast = fast;
    previousSlow = slow;
  }

  const netPnl = capital - config.initialCapital;
  const winners = trades.filter((trade) => trade.netPnl > 0);
  const grossWins = winners.reduce((sum, trade) => sum + trade.netPnl, 0);
  const grossLosses = Math.abs(trades.filter((trade) => trade.netPnl < 0).reduce((sum, trade) => sum + trade.netPnl, 0));
  const totalCosts = trades.reduce((sum, trade) => sum + trade.costs, 0);
  const notes = [
    "Historical simulation only; results do not predict future performance.",
    "Signals use completed candle closes and next-candle open fills; the newest provider candle is excluded as potentially incomplete.",
    "Fees and slippage are separately estimated and both deducted; taxes, exchange charges, market impact, funding and partial fills are excluded.",
    "One unleveraged position is modeled in whole quantityStep units; margin, taxes and expiry settlement are not modeled.",
    "EMA crossover is a baseline research strategy, not a recommended trading system.",
  ];
  return {
    status: "ready", trades, initialCapital: config.initialCapital, finalCapital: capital,
    netPnl, netReturnPercent: netPnl / config.initialCapital * 100,
    maxDrawdownPercent: maxDrawdown,
    winRatePercent: trades.length ? winners.length / trades.length * 100 : 0,
    profitFactor: grossLosses > 0 ? grossWins / grossLosses : grossWins > 0 ? null : 0,
    averageTradePnl: trades.length ? trades.reduce((sum, trade) => sum + trade.netPnl, 0) / trades.length : 0,
    totalCosts,
    exposurePercent: candles.length > 1 ? exposureBars / (candles.length - 1) * 100 : 0,
    notes,
  };
}
