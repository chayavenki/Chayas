import type { AgentAnalysis } from "./marketAnalysisAgents";
import type { LiveTickModelSnapshot } from "../models/liveTickModels";
import type { MultiTimeframeConfirmation } from "./multiTimeframeConfirmation";

export interface SignalQualityInput {
  analysis: AgentAnalysis | null;
  model: LiveTickModelSnapshot | null;
  multiTimeframe: MultiTimeframeConfirmation | null;
  quoteReceivedAt: number | null;
  now?: number;
}

export interface SignalQualityResult {
  score: number;
  allowed: boolean;
  tier: "blocked" | "watch" | "qualified";
  reasons: string[];
  components: {
    dataFreshness: number;
    analysisFreshness: number;
    timeframeAlignment: number;
    agentAgreement: number;
    modelValidation: number;
    modelDirection: number;
  };
}

const REQUIRED_DIRECTIONAL_AGENTS = ["trend", "structure", "volume", "technical", "smart-money", "model"];
const MAX_QUOTE_AGE_MS = 15_000;
const MAX_ANALYSIS_AGE_MS = 15_000;
const MIN_LABELS = 100;
const MIN_ROLLING_ACCURACY = 0.55;
const MIN_UP_PROBABILITY = 0.58;
const MAX_DOWN_PROBABILITY = 0.42;
const QUALIFICATION_SCORE = 80;

/**
 * A conservative setup-quality filter, not a prediction or probability of profit.
 * It only scores independently validated data/agent/model confirmations.
 */
export function evaluateSignalQuality(input: SignalQualityInput): SignalQualityResult {
  const now = input.now ?? Date.now();
  const reasons: string[] = [];
  const components = {
    dataFreshness: 0,
    analysisFreshness: 0,
    timeframeAlignment: 0,
    agentAgreement: 0,
    modelValidation: 0,
    modelDirection: 0,
  };

  const quoteAge = input.quoteReceivedAt === null ? Number.POSITIVE_INFINITY : now - input.quoteReceivedAt;
  if (quoteAge >= 0 && quoteAge <= 5_000) components.dataFreshness = 20;
  else if (quoteAge > 5_000 && quoteAge <= MAX_QUOTE_AGE_MS) components.dataFreshness = 10;
  else reasons.push("Quote is missing, future-dated or older than 15 seconds.");

  const analysis = input.analysis;
  const analysisAge = analysis ? now - analysis.updatedAt : Number.POSITIVE_INFINITY;
  if (analysis && analysisAge >= 0 && analysisAge <= 5_000) components.analysisFreshness = 15;
  else if (analysis && analysisAge > 5_000 && analysisAge <= MAX_ANALYSIS_AGE_MS) components.analysisFreshness = 8;
  else reasons.push("Market-agent analysis is missing or older than 15 seconds.");

  if (input.multiTimeframe?.allowed
    && (input.multiTimeframe.bias === "bullish" || input.multiTimeframe.bias === "bearish")) {
    components.timeframeAlignment = 20;
  } else {
    reasons.push("Completed 5-minute, 15-minute and 1-hour trends must agree.");
  }

  if (analysis) {
    const byId = new Map(analysis.agents.map((agent) => [agent.id, agent]));
    const directional = REQUIRED_DIRECTIONAL_AGENTS.map((id) => byId.get(id));
    const trendBias = byId.get("trend")?.bias;
    const allReady = directional.every((agent) => agent?.status === "ready");
    const allAgree = (trendBias === "bullish" || trendBias === "bearish")
      && directional.every((agent) => agent?.bias === trendBias);
    const agentsFresh = directional.every((agent) => agent
      && now - agent.updatedAt >= 0 && now - agent.updatedAt <= MAX_ANALYSIS_AGE_MS);
    if (allReady && allAgree && agentsFresh) components.agentAgreement = 20;
    else reasons.push("Trend, structure, volume, technical, smart-money and model agents must be fresh, ready and directionally aligned.");
  } else {
    reasons.push("Waiting for independent market-agent findings.");
  }

  const model = input.model;
  if (model && model.labeledSamples >= MIN_LABELS
    && model.neuralRollingAccuracy !== null && model.logisticRollingAccuracy !== null
    && model.neuralRollingAccuracy >= MIN_ROLLING_ACCURACY
    && model.logisticRollingAccuracy >= MIN_ROLLING_ACCURACY) {
    components.modelValidation = 15;
  } else {
    reasons.push("Both online models need at least 100 matured labels and 55% rolling hit rate.");
  }

  const direction = input.multiTimeframe?.bias;
  const probabilitiesAgree = model && direction === "bullish"
    ? model.neuralUpProbability !== null && model.logisticUpProbability !== null
      && model.neuralUpProbability >= MIN_UP_PROBABILITY && model.logisticUpProbability >= MIN_UP_PROBABILITY
    : model && direction === "bearish"
      ? model.neuralUpProbability !== null && model.logisticUpProbability !== null
        && model.neuralUpProbability <= MAX_DOWN_PROBABILITY && model.logisticUpProbability <= MAX_DOWN_PROBABILITY
      : false;
  if (probabilitiesAgree) components.modelDirection = 10;
  else reasons.push("Neural and logistic model outputs do not independently confirm the timeframe direction.");

  const score = Object.values(components).reduce((sum, value) => sum + value, 0);
  const allowed = score >= QUALIFICATION_SCORE && reasons.length === 0;
  return {
    score,
    allowed,
    tier: allowed ? "qualified" : score >= 60 ? "watch" : "blocked",
    reasons: [...new Set(reasons)],
    components,
  };
}
