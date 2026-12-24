import type { AgentAnalysis, AgentFinding, MarketBias } from "./marketAnalysisAgents";
import type { LiveTickModelSnapshot } from "../models/liveTickModels";
import type { MultiTimeframeConfirmation } from "./multiTimeframeConfirmation";
import { evaluateSignalQuality } from "./signalQuality";

export interface TradeGateResult {
  allowed: boolean;
  bias: MarketBias;
  reasons: string[];
  qualityScore: number;
}

const REQUIRED_AGENTS = ["trend", "structure", "volume", "technical", "smart-money", "model", "data-quality"];

export function evaluateTradeGate(
  analysis: AgentAnalysis | null,
  model: LiveTickModelSnapshot | null,
  now = Date.now(),
  multiTimeframe: MultiTimeframeConfirmation | null = null,
): TradeGateResult {
  const reasons: string[] = [];
  const quality = evaluateSignalQuality({
    analysis,
    model,
    multiTimeframe,
    // Agent analysis timestamps originate from the live feed tick timestamp.
    quoteReceivedAt: analysis?.updatedAt ?? null,
    now,
  });

  if (!multiTimeframe?.allowed) {
    reasons.push(...(multiTimeframe?.reasons ?? ["Waiting for multi-timeframe confirmation."]));
  }
  if (multiTimeframe?.allowed && analysis && multiTimeframe.bias !== analysis.consensus.bias) {
    reasons.push("Multi-timeframe direction conflicts with market-agent consensus.");
  }
  if (!analysis) {
    reasons.push("Waiting for fresh market-agent analysis.");
    return {
      allowed: false,
      bias: "neutral",
      reasons: [...new Set([...reasons, ...quality.reasons])],
      qualityScore: quality.score,
    };
  }

  const ageMs = now - analysis.updatedAt;
  if (ageMs < -5_000 || ageMs > 30_000) reasons.push("Market-agent analysis is stale.");

  const byId = new Map<string, AgentFinding>(analysis.agents.map((agent) => [agent.id, agent]));
  const required = REQUIRED_AGENTS.map((id) => byId.get(id));
  if (required.some((agent) => !agent)) {
    reasons.push("Waiting for every required analysis agent.");
  } else {
    for (const agent of required as AgentFinding[]) {
      if (agent.status !== "ready") reasons.push(`${agent.name} agent is ${agent.status}; confirmation is missing.`);
    }
  }

  const core = required.filter((agent): agent is AgentFinding => Boolean(agent));
  const directionalBias = core.find((agent) => agent.id === "trend")?.bias ?? "neutral";
  if (directionalBias !== "bullish" && directionalBias !== "bearish") {
    reasons.push("Trend agent has no clear directional view.");
  }
  const directionalAgents = core.filter((agent) => agent.id !== "data-quality");
  if (directionalAgents.some((agent) => agent.bias !== directionalBias)) {
    reasons.push("Trend, structure, volume, technical, smart-money and model agents do not all agree.");
  }
  if (analysis.consensus.status !== "ready" || analysis.consensus.bias !== directionalBias) {
    reasons.push("Coordinator consensus does not confirm the same direction.");
  }

  const oi = byId.get("open-interest");
  if (oi?.status === "ready" && oi.bias !== "neutral" && oi.bias !== directionalBias) {
    reasons.push("Open-interest evidence conflicts with the proposed direction.");
  }

  if (!model || model.labeledSamples < 100
    || model.neuralUpProbability === null || model.logisticUpProbability === null
    || model.neuralRollingAccuracy === null || model.logisticRollingAccuracy === null) {
    reasons.push("Prediction models are not sufficiently warmed up and measured.");
  } else {
    if (model.neuralRollingAccuracy < 0.55 || model.logisticRollingAccuracy < 0.55) {
      reasons.push("Both prediction models must exceed 55% recent directional hit rate.");
    }
    const probabilitiesAgree = directionalBias === "bullish"
      ? model.neuralUpProbability >= 0.58 && model.logisticUpProbability >= 0.58
      : model.neuralUpProbability <= 0.42 && model.logisticUpProbability <= 0.42;
    if (!probabilitiesAgree) reasons.push("Neural and logistic predictions do not strongly confirm the same direction.");
  }

  reasons.push(...quality.reasons);
  const uniqueReasons = [...new Set(reasons)];
  const allowed = uniqueReasons.length === 0 && quality.allowed;
  return {
    allowed,
    bias: allowed ? directionalBias : "neutral",
    reasons: uniqueReasons,
    qualityScore: quality.score,
  };
}
