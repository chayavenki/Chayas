import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const transpile = async (path) => {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
};

const indicatorJs = await transpile("../src/agents/technicalIndicators.ts");
const indicatorUrl = `data:text/javascript;base64,${Buffer.from(indicatorJs).toString("base64")}`;
const backtestJs = (await transpile("../src/agents/backtesting.ts"))
  .replace('from "./technicalIndicators";', `from "${indicatorUrl}";`);
const backtestUrl = `data:text/javascript;base64,${Buffer.from(backtestJs).toString("base64")}`;
const { runEmaBacktest, runWalkForwardBacktest, DEFAULT_BACKTEST_CONFIG } = await import(backtestUrl);

function candle(time, close) {
  return { time, open: close, high: close + 0.5, low: close - 0.5, close, volume: 1000, oi: 0 };
}

const trendCandles = [10,9,8,7,8,9,10,11,12,13,14,13,12,11,10,9,8,7,6]
  .map((close, index) => candle(index * 60_000, close));

test("rejects invalid configuration", () => {
  const result = runEmaBacktest(trendCandles, { ...DEFAULT_BACKTEST_CONFIG, quantityStep: 0 });
  assert.equal(result.status, "invalid-config");
});

test("requires enough completed candles after excluding newest candle", () => {
  const result = runEmaBacktest(trendCandles.slice(0, 5), { ...DEFAULT_BACKTEST_CONFIG, fastPeriod: 2, slowPeriod: 4 });
  assert.equal(result.status, "insufficient-data");
});

test("executes only whole quantity steps and deducts fees plus slippage", () => {
  const result = runEmaBacktest(trendCandles, {
    fastPeriod: 2,
    slowPeriod: 3,
    allowShort: false,
    feeBpsPerSide: 3,
    slippageBpsPerSide: 5,
    initialCapital: 1000,
    positionFraction: 1,
    quantityStep: 10,
  });
  assert.equal(result.status, "ready");
  assert.ok(result.trades.length > 0, "expected at least one completed crossover trade");
  for (const trade of result.trades) {
    assert.equal(trade.quantity % 10, 0);
    assert.ok(trade.fees > 0);
    assert.ok(trade.slippage > 0);
    assert.equal(trade.costs, trade.fees + trade.slippage);
    assert.ok(trade.netPnl < trade.grossPnl);
  }
});

test("walk-forward folds warm up on past data and report independent out-of-sample returns", () => {
  const candles = Array.from({ length: 90 }, (_, index) => {
    const close = 100 + Math.sin(index / 4) * 8 + index * 0.08;
    return candle(index * 60_000, close);
  });
  const result = runWalkForwardBacktest(candles, {
    ...DEFAULT_BACKTEST_CONFIG,
    fastPeriod: 3,
    slowPeriod: 7,
    initialCapital: 10_000,
    quantityStep: 1,
  }, 3);
  assert.equal(result.status, "ready");
  assert.equal(result.folds.length, 3);
  assert.ok(result.folds.every((fold) => fold.trainingCandles >= 9 && fold.testingCandles >= 2));
  assert.equal(result.totalTrades, result.folds.reduce((sum, fold) => sum + fold.result.trades.length, 0));
  assert.equal(result.profitableFolds, result.folds.filter((fold) => fold.result.netReturnPercent > 0).length);
});
