import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/agents/technicalIndicators.ts", import.meta.url), "utf8");
const indicatorJs = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const indicatorUrl = `data:text/javascript;base64,${Buffer.from(indicatorJs).toString("base64")}`;
const smartSource = (await readFile(new URL("../src/agents/smartMoneyConcepts.ts", import.meta.url), "utf8"))
  .replace('from "./technicalIndicators";', `from "${indicatorUrl}";`);
const smartJs = ts.transpileModule(smartSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const smartUrl = `data:text/javascript;base64,${Buffer.from(smartJs).toString("base64")}`;
const { analyzeSmartMoney } = await import(smartUrl);

function candle(time, close, high = close + 1, low = close - 1) {
  return { time, open: close, high, low, close, volume: 1000, oi: 0 };
}

test("returns all seven named concepts and excludes the newest possibly-forming candle", () => {
  const candles = Array.from({ length: 40 }, (_, index) => {
    const close = 100 + Math.sin(index * 0.8) * 4 + index * 0.1;
    return candle(index * 60_000, close, close + 1.2, close - 1.2);
  });
  const result = analyzeSmartMoney(candles);
  assert.equal(result.completedCandles, 39);
  assert.deepEqual(result.evidence.map((item) => item.id), [
    "order-block", "liquidity-sweep", "displacement", "ifvg", "irl-fvg", "mss", "bos",
  ]);
  assert.ok(result.evidence.every((item) => typeof item.detail === "string" && item.detail.length > 0));
});

test("does not manufacture a setup from insufficient candle history", () => {
  const result = analyzeSmartMoney(Array.from({ length: 20 }, (_, index) => candle(index, 100 + index)));
  assert.equal(result.status, "warming");
  assert.equal(result.bias, "neutral");
  assert.ok(result.evidence.every((item) => item.state === "warming"));
});
