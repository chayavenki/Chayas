export type MarketGroup = "equity" | "stocks" | "commodity";
export type Timeframe = "5m" | "15m" | "30m" | "1h" | "4h" | "1D" | "1M";

export interface Instrument {
  instrumentKey: string;
  symbol: string;
  name: string;
  group: MarketGroup;
  exchange: string;
  lotSize: number;
  expiry?: string;
}

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  oi: number;
}

export interface Quote {
  instrumentKey: string;
  lastPrice: number;
  previousClose: number | null;
  netChange: number | null;
  volume: number | null;
  openInterest: number | null;
  previousOpenInterest: number | null;
  high: number | null;
  low: number | null;
  lastTradeTime: number | null;
  receivedAt: number;
}

export interface OptionLeg {
  instrumentKey: string;
  ltp: number | null;
  volume: number | null;
  oi: number | null;
  bid: number | null;
  bidQuantity: number | null;
  ask: number | null;
  askQuantity: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  iv: number | null;
}

export interface OptionStrike {
  strike: number;
  expiry: string;
  call: OptionLeg | null;
  put: OptionLeg | null;
}

export const timeframes: Timeframe[] = ["5m", "15m", "30m", "1h", "4h", "1D", "1M"];

export function getRiskPlan(price: number, candles: Candle[], side: "LONG" | "SHORT") {
  if (!Number.isFinite(price) || price <= 0 || candles.length < 3) return null;
  const recent = candles.slice(-20);
  const structuralLevel = side === "LONG"
    ? Math.min(...recent.map((candle) => candle.low))
    : Math.max(...recent.map((candle) => candle.high));
  const stop = side === "LONG"
    ? Math.min(structuralLevel, price)
    : Math.max(structuralLevel, price);
  const riskPerUnit = Math.abs(price - stop);
  if (riskPerUnit <= 0) return null;
  return {
    entry: price,
    stop,
    target: side === "LONG" ? price + riskPerUnit * 3 : price - riskPerUnit * 3,
    riskPerUnit,
    rewardRisk: 3,
  };
}

export function fmtPrice(value: number) {
  return value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtCompact(value: number) {
  return new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function formatTime(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(value);
}
