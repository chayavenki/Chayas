import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/agents/derivativesIntelligence.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
const { analyzeOptionChain, evaluateOptionReadiness } = await import(moduleUrl);

const now = Date.UTC(2026, 0, 1, 0, 0, 0);
function leg(side, overrides = {}) {
  return {
    instrumentKey: `NSE_FO|TEST-${side}`,
    ltp: 100,
    volume: 10_000,
    oi: 50_000,
    bid: 99,
    bidQuantity: 100,
    ask: 101,
    askQuantity: 100,
    delta: side === "CE" ? 0.45 : -0.45,
    gamma: 0.01,
    theta: -0.02,
    vega: 0.1,
    iv: 25,
    ...overrides,
  };
}
function strike(overrides = {}) {
  return {
    strike: 22_000,
    expiry: "2026-01-15",
    call: leg("CE"),
    put: leg("PE"),
    ...overrides,
  };
}

test("neutral underlying bias never returns a CE or PE candidate", () => {
  const result = analyzeOptionChain([strike()], "neutral", now);
  assert.equal(result.status, "blocked");
  assert.equal(result.call, null);
  assert.equal(result.put, null);
});

test("bullish bias returns only a screened call; bearish bias returns only a screened put", () => {
  const bullish = analyzeOptionChain([strike()], "bullish", now);
  assert.equal(bullish.status, "ready");
  assert.equal(bullish.call?.side, "CE");
  assert.equal(bullish.put, null);

  const bearish = analyzeOptionChain([strike()], "bearish", now);
  assert.equal(bearish.status, "ready");
  assert.equal(bearish.put?.side, "PE");
  assert.equal(bearish.call, null);
});

test("missing Greeks or quotes fail closed instead of ranking the contract", () => {
  const missingDelta = strike({ call: leg("CE", { delta: null }) });
  const missingIv = strike({ put: leg("PE", { iv: null }) });
  assert.equal(analyzeOptionChain([missingDelta], "bullish", now).status, "blocked");
  assert.equal(analyzeOptionChain([missingIv], "bearish", now).status, "blocked");
});

test("crossed, zero, or otherwise invalid bid/ask data is rejected", () => {
  const crossed = strike({ call: leg("CE", { bid: 102, ask: 101 }) });
  const zeroBid = strike({ call: leg("CE", { bid: 0 }) });
  assert.equal(analyzeOptionChain([crossed], "bullish", now).status, "blocked");
  assert.equal(analyzeOptionChain([zeroBid], "bullish", now).status, "blocked");
});

test("contracts with an empty top-of-book size are rejected", () => {
  const noBidSize = strike({ call: leg("CE", { bidQuantity: 0 }) });
  const noAskSize = strike({ call: leg("CE", { askQuantity: null }) });
  assert.equal(analyzeOptionChain([noBidSize], "bullish", now).status, "blocked");
  assert.equal(analyzeOptionChain([noAskSize], "bullish", now).status, "blocked");
});

test("expired contracts are rejected", () => {
  const expired = strike({ expiry: "2025-12-31" });
  const result = analyzeOptionChain([expired], "bullish", now);
  assert.equal(result.status, "blocked");
  assert.equal(result.call, null);
});

test("option shortlist readiness fails closed unless every independent data gate is fresh", () => {
  const ready = {
    tradeGateAllowed: true,
    analysisUpdatedAt: now - 1_000,
    underlyingQuoteReceivedAt: now - 1_000,
    chainUpdatedAt: now - 1_000,
    exchange: "NSE",
    loading: false,
    hasError: false,
    now,
  };
  assert.equal(evaluateOptionReadiness(ready).allowed, true);
  assert.equal(evaluateOptionReadiness({ ...ready, tradeGateAllowed: false }).allowed, false);
  assert.equal(evaluateOptionReadiness({ ...ready, analysisUpdatedAt: now - 31_000 }).allowed, false);
  assert.equal(evaluateOptionReadiness({ ...ready, underlyingQuoteReceivedAt: now - 61_000 }).allowed, false);
  assert.equal(evaluateOptionReadiness({ ...ready, chainUpdatedAt: now - 21_000 }).allowed, false);
  assert.equal(evaluateOptionReadiness({ ...ready, loading: true }).allowed, false);
  assert.equal(evaluateOptionReadiness({ ...ready, hasError: true }).allowed, false);
});

test("MCX option shortlist remains blocked while Greeks are unavailable", () => {
  const result = evaluateOptionReadiness({
    tradeGateAllowed: true,
    analysisUpdatedAt: now,
    underlyingQuoteReceivedAt: now,
    chainUpdatedAt: now,
    exchange: "MCX",
    loading: false,
    hasError: false,
    now,
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.some((reason) => reason.includes("MCX option Greeks")));
});
