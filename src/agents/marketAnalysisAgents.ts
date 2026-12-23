import type { Candle, Quote } from "../market";
import type { LiveTickModelSnapshot } from "../models/liveTickModels";
import { technicalSnapshot } from "./technicalIndicators";
import { analyzeSmartMoney } from "./smartMoneyConcepts";

export type MarketBias = "bullish" | "bearish" | "neutral";

export interface AgentFinding {
  id: string;
  name: string;
  task: string;
  status: "ready" | "warming" | "unavailable";
  bias: MarketBias;
  confidence: number | null;
  detail: string;
  updatedAt: number;
}

export interface AgentAnalysis {
  updatedAt: number;
  consensus: AgentFinding;
  agents: AgentFinding[];
}

export interface MarketAgentContext {
  instrumentKey: string;
  price: number;
  time: number;
  candles: readonly Candle[];
  quote: Quote;
  model: LiveTickModelSnapshot;
}

type MarketAgent = (context: MarketAgentContext) => AgentFinding;

function finding(
  context: MarketAgentContext,
  id: string,
  name: string,
  task: string,
  status: AgentFinding["status"],
  bias: MarketBias,
  confidence: number | null,
  detail: string,
): AgentFinding {
  return { id, name, task, status, bias, confidence, detail, updatedAt: context.time };
}

function trendAgent(context: MarketAgentContext): AgentFinding {
  const closes = context.candles.slice(-20).map((candle) => candle.close);
  if (closes.length < 5) {
    return finding(context, "trend", "Trend", "Compare recent candle closes", "warming", "neutral", null, "Waiting for at least five provider candles.");
  }
  const short = closes.slice(-Math.min(5, closes.length));
  const shortMean = short.reduce((sum, close) => sum + close, 0) / short.length;
  const longMean = closes.reduce((sum, close) => sum + close, 0) / closes.length;
  const relative = longMean > 0 ? (shortMean - longMean) / longMean : 0;
  const bias = relative > 0.0005 ? "bullish" : relative < -0.0005 ? "bearish" : "neutral";
  return finding(
    context,
    "trend",
    "Trend",
    "Compare short and longer candle averages",
    "ready",
    bias,
    Math.min(0.75, Math.abs(relative) * 100),
    `Recent average ${shortMean.toFixed(2)} vs ${closes.length}-candle average ${longMean.toFixed(2)}.`,
  );
}

function structureAgent(context: MarketAgentContext): AgentFinding {
  // Exclude the currently forming candle so a breakout can be confirmed against completed bars.
  const candles = context.candles.slice(-21, -1);
  if (candles.length < 3) {
    return finding(context, "structure", "Price structure", "Track recent support and resistance", "warming", "neutral", null, "Waiting for at least three completed provider candles.");
  }
  const support = Math.min(...candles.map((candle) => candle.low));
  const resistance = Math.max(...candles.map((candle) => candle.high));
  const bias = context.price > resistance ? "bullish" : context.price < support ? "bearish" : "neutral";
  const detail = `Recent range ${support.toFixed(2)}–${resistance.toFixed(2)}; current price ${context.price.toFixed(2)}.`;
  return finding(context, "structure", "Price structure", "Track recent support and resistance", "ready", bias, bias === "neutral" ? 0.25 : 0.6, detail);
}

function openInterestAgent(context: MarketAgentContext): AgentFinding {
  const { openInterest, previousOpenInterest, netChange } = context.quote;
  if (openInterest === null || previousOpenInterest === null || netChange === null) {
    return finding(context, "open-interest", "Open interest", "Compare provider OI and price change", "unavailable", "neutral", null, "Provider has not supplied both current and previous OI with a price change.");
  }
  const oiChange = openInterest - previousOpenInterest;
  const changePercent = previousOpenInterest > 0 ? oiChange / previousOpenInterest * 100 : null;
  const bias = Math.abs(netChange) < 0.000001 || oiChange === 0
    ? "neutral"
    : netChange > 0 && oiChange > 0
      ? "bullish"
      : netChange < 0 && oiChange > 0
        ? "bearish"
        : "neutral";
  const percentText = changePercent === null ? "" : ` (${changePercent >= 0 ? "+" : ""}${changePercent.toFixed(2)}%)`;
  return finding(
    context,
    "open-interest",
    "Open interest",
    "Compare provider OI and price change",
    "ready",
    bias,
    bias === "neutral" ? 0.2 : 0.55,
    `OI ${oiChange >= 0 ? "+" : ""}${oiChange.toLocaleString("en-IN")}${percentText}; price change ${netChange >= 0 ? "+" : ""}${netChange.toFixed(2)}.`,
  );
}

function volumeAgent(context: MarketAgentContext): AgentFinding {
  const candles = context.candles.slice(-6).filter((candle) => candle.volume > 0);
  if (candles.length < 3) {
    return finding(context, "volume", "Volume", "Compare recent provider candle volume", "unavailable", "neutral", null, "Insufficient non-zero provider candle-volume history.");
  }
  const latest = candles[candles.length - 1];
  const baseline = candles.slice(0, -1).reduce((sum, candle) => sum + candle.volume, 0) / (candles.length - 1);
  if (baseline <= 0) {
    return finding(context, "volume", "Volume", "Compare recent provider candle volume", "unavailable", "neutral", null, "A usable provider volume baseline is not available.");
  }
  const ratio = latest.volume / baseline;
  const bias = ratio < 1.5
    ? "neutral"
    : latest.close > latest.open
      ? "bullish"
      : latest.close < latest.open
        ? "bearish"
        : "neutral";
  return finding(
    context,
    "volume",
    "Volume",
    "Compare recent provider candle volume",
    "ready",
    bias,
    bias === "neutral" ? 0.15 : Math.min(0.55, (ratio - 1) * 0.15),
    `Latest provider candle volume is ${ratio.toFixed(2)}× the prior-candle average.`,
  );
}

function modelAgent(context: MarketAgentContext): AgentFinding {
  const neural = context.model.neuralUpProbability;
  const logistic = context.model.logisticUpProbability;
  if (neural === null || logistic === null) {
    return finding(context, "model", "Model ensemble", "Compare online neural and logistic models", "warming", "neutral", null, `${context.model.labeledSamples}/100 matured live labels; no model view yet.`);
  }
  const spread = Math.abs(neural - logistic);
  const average = (neural + logistic) / 2;
  const bias = spread > 0.2
    ? "neutral"
    : average >= 0.55
      ? "bullish"
      : average <= 0.45
        ? "bearish"
        : "neutral";
  const detail = spread > 0.2
    ? `Models disagree (${(neural * 100).toFixed(1)}% neural, ${(logistic * 100).toFixed(1)}% logistic).`
    : `Neural ${(neural * 100).toFixed(1)}%; logistic ${(logistic * 100).toFixed(1)}% for the experimental five-second horizon.`;
  return finding(context, "model", "Model ensemble", "Compare online neural and logistic models", "ready", bias, Math.min(0.5, Math.abs(average - 0.5)), detail);
}


function technicalAgent(context: MarketAgentContext): AgentFinding {
  const indicators = technicalSnapshot(context.candles);
  const { ema9, ema21, rsi14, atr14, vwap, relativeVolume } = indicators;
  if ([ema9, ema21, rsi14, atr14, vwap].some((value) => value === null)) {
    return finding(context, "technical", "Technical indicators", "Confirm EMA, RSI, ATR and VWAP alignment", "warming", "neutral", null, "Waiting for at least 21 valid candles and usable volume.");
  }
  const bullish = ema9! > ema21! && context.price > vwap! && rsi14! >= 50 && rsi14! < 70;
  const bearish = ema9! < ema21! && context.price < vwap! && rsi14! <= 50 && rsi14! > 30;
  const bias = bullish ? "bullish" : bearish ? "bearish" : "neutral";
  const detail = `EMA9 ${ema9!.toFixed(2)} / EMA21 ${ema21!.toFixed(2)}; RSI14 ${rsi14!.toFixed(1)}; VWAP ${vwap!.toFixed(2)}; ATR14 ${atr14!.toFixed(2)}; relative volume ${relativeVolume === null ? "unavailable" : relativeVolume.toFixed(2) + "×"}.`;
  return finding(context, "technical", "Technical indicators", "Confirm EMA, RSI, ATR and VWAP alignment", "ready", bias, bias === "neutral" ? 0.2 : 0.65, detail);
}


function smartMoneyAgent(context: MarketAgentContext): AgentFinding {
  const snapshot = analyzeSmartMoney(context.candles);
  const details = snapshot.evidence.map((item) => `${item.label}: ${item.state.toUpperCase()} — ${item.detail}`).join(" | ");
  return finding(
    context,
    "smart-money",
    "Smart-money structure",
    "Detect order blocks, liquidity sweeps, displacement, IFVG, IRL FVG, MSS and BOS",
    snapshot.status === "ready" ? "ready" : "warming",
    snapshot.bias,
    snapshot.confidence,
    `${snapshot.detail} ${details}`,
  );
}

function dataQualityAgent(context: MarketAgentContext): AgentFinding {
  const ageMs = Date.now() - context.quote.receivedAt;
  const fresh = ageMs >= 0 && ageMs < 60_000;
  const enoughCandles = context.candles.length >= 3;
  const status = fresh && enoughCandles ? "ready" : "unavailable";
  const detail = !fresh
    ? "Quote is stale; analysis must not be used to open a paper position."
    : !enoughCandles
      ? "Insufficient provider candles; analysis must not be used to open a paper position."
      : "Quote is fresh and provider candles are present; other risk gates still apply.";
  return finding(context, "data-quality", "Data quality", "Check freshness and candle availability", status, "neutral", null, detail);
}

const marketAgents: MarketAgent[] = [
  trendAgent,
  structureAgent,
  openInterestAgent,
  volumeAgent,
  technicalAgent,
  smartMoneyAgent,
  modelAgent,
  dataQualityAgent,
];

function consensus(context: MarketAgentContext, agents: AgentFinding[]): AgentFinding {
  const directional = agents.filter((agent) => agent.status === "ready" && agent.confidence !== null && agent.bias !== "neutral");
  const bullish = directional.filter((agent) => agent.bias === "bullish");
  const bearish = directional.filter((agent) => agent.bias === "bearish");
  let bias: MarketBias = "neutral";
  if (bullish.length >= 2 && bullish.length > bearish.length) bias = "bullish";
  if (bearish.length >= 2 && bearish.length > bullish.length) bias = "bearish";
  const count = bias === "bullish" ? bullish.length : bias === "bearish" ? bearish.length : 0;
  const confidence = count > 0
    ? directional.filter((agent) => agent.bias === bias).reduce((sum, agent) => sum + (agent.confidence ?? 0), 0) / count
    : null;
  const detail = directional.length < 2
    ? "Waiting for at least two ready directional agents; this is analysis, not a trade instruction."
    : count === 0
      ? `${bullish.length} bullish and ${bearish.length} bearish views; no directional consensus.`
      : `${count} of ${directional.length} ready directional agents lean ${bias}; no order is submitted.`;
  return finding(context, "consensus", "Coordinator", "Aggregate independent agent findings", directional.length < 2 ? "warming" : "ready", bias, confidence, detail);
}

export class MarketAgentCoordinator {
  private generation = 0;

  async analyze(context: MarketAgentContext, publish: (analysis: AgentAnalysis) => void) {
    const generation = ++this.generation;
    const results = new Map<string, AgentFinding>();
    const publishCurrent = () => {
      if (generation !== this.generation) return;
      const agents = [...results.values()];
      publish({
        updatedAt: context.time,
        consensus: consensus(context, agents),
        agents,
      });
    };

    publishCurrent();
    await Promise.all(marketAgents.map(async (agent) => {
      const result = await Promise.resolve().then(() => {
        try {
          return agent(context);
        } catch (error) {
          return finding(
            context,
            "agent-error",
            "Agent error",
            "Report an analysis-worker failure",
            "unavailable",
            "neutral",
            null,
            error instanceof Error ? `An analysis worker failed: ${error.message}` : "An analysis worker failed unexpectedly.",
          );
        }
      });
      if (generation !== this.generation) return;
      results.set(result.id, result);
      publishCurrent();
    }));
  }
}
