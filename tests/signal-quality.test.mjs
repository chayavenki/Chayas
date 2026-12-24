import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSignalQuality } from "../src/agents/signalQuality.ts";

const now = 1_700_000_000_000;
const bias = "bullish";
const ids = ["trend", "structure", "volume", "technical", "smart-money", "model"];
const analysis = {
  updatedAt: now,
  consensus: { status: "ready", bias },
  agents: ids.map((id) => ({
    id, name: id, task: id, status: "ready", bias, confidence: 0.7,
    detail: "validated", updatedAt: now,
  })),
};
const model = {
  instrumentKey: "NSE_EQ|TEST", horizonSeconds: 5, observedTicks: 1000,
  labeledSamples: 150, neuralUpProbability: 0.67, logisticUpProbability: 0.63,
  neuralRollingAccuracy: 0.61, logisticRollingAccuracy: 0.59, lastTickAt: now,
};
const multiTimeframe = { allowed: true, bias, findings: [], reasons: [] };

test("qualifies a fresh, fully aligned setup without calling the score a probability", () => {
  const result = evaluateSignalQuality({
    analysis, model, multiTimeframe, quoteReceivedAt: now, now,
  });
  assert.equal(result.score, 100);
  assert.equal(result.allowed, true);
  assert.equal(result.tier, "qualified");
});

test("blocks stale quotes even when the other evidence is aligned", () => {
  const result = evaluateSignalQuality({
    analysis, model, multiTimeframe, quoteReceivedAt: now - 16_000, now,
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.some((reason) => reason.includes("older than 15 seconds")));
});

test("does not qualify conflicting agents", () => {
  const conflicting = {
    ...analysis,
    agents: analysis.agents.map((agent) => agent.id === "volume" ? { ...agent, bias: "bearish" } : agent),
  };
  const result = evaluateSignalQuality({
    analysis: conflicting, model, multiTimeframe, quoteReceivedAt: now, now,
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.some((reason) => reason.includes("must be fresh, ready and directionally aligned")));
});

test("does not qualify models before the warmup and rolling validation threshold", () => {
  const coldModel = { ...model, labeledSamples: 99 };
  const result = evaluateSignalQuality({
    analysis, model: coldModel, multiTimeframe, quoteReceivedAt: now, now,
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.some((reason) => reason.includes("100 matured labels")));
});
