import { useEffect, useMemo, useState } from "react";
import type { Candle, Timeframe } from "./market";
import {
  DEFAULT_BACKTEST_CONFIG,
  runEmaBacktest,
  runWalkForwardBacktest,
  type BacktestConfig,
} from "./agents/backtesting";

interface Props {
  instrumentKey: string;
  symbol: string;
  connected: boolean;
  defaultTimeframe: Timeframe;
  onClose: () => void;
}

const PERIODS: Timeframe[] = ["5m", "15m", "30m", "1h", "4h", "1D"];

function money(value: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(value);
}

export function BacktestingPanel({ instrumentKey, symbol, connected, defaultTimeframe, onClose }: Props) {
  const [timeframe, setTimeframe] = useState<Timeframe>(defaultTimeframe === "1M" ? "1D" : defaultTimeframe);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [config, setConfig] = useState<BacktestConfig>(DEFAULT_BACKTEST_CONFIG);
  const result = useMemo(() => runEmaBacktest(candles, config), [candles, config]);
  const walkForward = useMemo(() => runWalkForwardBacktest(candles, config, 3), [candles, config]);

  useEffect(() => {
    if (!connected || !instrumentKey) {
      setLoading(false);
      setCandles([]);
      setError("Connect Upstox and select an instrument to load real historical candles.");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setCandles([]);
    const params = new URLSearchParams({ instrumentKey, timeframe });
    fetch(`/api/candles?${params.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error ?? `Historical data request failed (${response.status}).`);
        return body as { candles?: Candle[] };
      })
      .then((body) => {
        if (!Array.isArray(body.candles)) throw new Error("The provider did not return a candle history.");
        setCandles(body.candles);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load historical candles.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [instrumentKey, timeframe, connected]);

  const update = <K extends keyof BacktestConfig>(key: K, value: BacktestConfig[K]) => {
    setConfig((current) => ({ ...current, [key]: value }));
  };

  return (
    <section className="panel bottom-panel backtest-panel" aria-label="Historical backtesting">
      <div className="panel-head">
        <div><h3>Historical strategy backtest · {symbol}</h3><span className="panel-subtitle">Real Upstox candle history · EMA crossover research simulation</span></div>
        <button className="secondary-button" type="button" onClick={onClose}>Close</button>
      </div>
      <div className="backtest-controls">
        <label>Timeframe<select value={timeframe} onChange={(event) => setTimeframe(event.target.value as Timeframe)}>{PERIODS.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
        <label>Fast EMA<input type="number" min="2" max="100" value={config.fastPeriod} onChange={(event) => update("fastPeriod", Number(event.target.value))} /></label>
        <label>Slow EMA<input type="number" min="3" max="250" value={config.slowPeriod} onChange={(event) => update("slowPeriod", Number(event.target.value))} /></label>
        <label>Starting capital (₹)<input type="number" min="1" step="1000" value={config.initialCapital} onChange={(event) => update("initialCapital", Number(event.target.value))} /></label>
        <label>Fee per side (bps)<input type="number" min="0" step="0.5" value={config.feeBpsPerSide} onChange={(event) => update("feeBpsPerSide", Number(event.target.value))} /></label>
        <label>Slippage per side (bps)<input type="number" min="0" step="0.5" value={config.slippageBpsPerSide} onChange={(event) => update("slippageBpsPerSide", Number(event.target.value))} /></label>
        <label>Position fraction<input type="number" min="0.01" max="1" step="0.05" value={config.positionFraction} onChange={(event) => update("positionFraction", Number(event.target.value))} /></label>
        <label>Quantity step<input type="number" min="1" step="1" value={config.quantityStep} onChange={(event) => update("quantityStep", Math.max(1, Math.floor(Number(event.target.value) || 1)))} /></label>
        <label className="backtest-check"><input type="checkbox" checked={config.allowShort} onChange={(event) => update("allowShort", event.target.checked)} /> Allow simulated shorts</label>
      </div>
      <div className="backtest-status">{loading ? "Loading provider history…" : `${candles.length.toLocaleString("en-IN")} candles loaded · ${timeframe}`}</div>
      {error && <div className="auth-error" role="alert">{error}</div>}
      {!loading && !error && result.status !== "ready" && <div className="empty-positions">{result.notes.join(" ")}</div>}
      {result.status === "ready" && <>
        <div className="backtest-metrics">
          <div className="metric"><span>NET P&amp;L</span><b className={result.netPnl >= 0 ? "positive" : "negative"}>{money(result.netPnl)}</b></div>
          <div className="metric"><span>NET RETURN</span><b className={result.netReturnPercent >= 0 ? "positive" : "negative"}>{result.netReturnPercent.toFixed(2)}%</b></div>
          <div className="metric"><span>MAX DRAWDOWN</span><b className="negative">{result.maxDrawdownPercent.toFixed(2)}%</b></div>
          <div className="metric"><span>WIN RATE</span><b>{result.winRatePercent.toFixed(1)}%</b></div>
          <div className="metric"><span>PROFIT FACTOR</span><b>{result.profitFactor === null ? "∞ / no losses" : result.profitFactor.toFixed(2)}</b></div>
          <div className="metric"><span>TRADES</span><b>{result.trades.length}</b></div>
          <div className="metric"><span>MODELED COSTS</span><b>{money(result.totalCosts)}</b></div>
          <div className="metric"><span>MARKET EXPOSURE</span><b>{result.exposurePercent.toFixed(1)}%</b></div>
        </div>
        <div className="backtest-subline">Quantity step: <b>{config.quantityStep}</b> units · Final simulated capital: <b>{money(result.finalCapital)}</b> · Average trade: <b>{money(result.averageTradePnl)}</b></div>
        {result.trades.length > 0 ? <div className="backtest-table-wrap"><table className="backtest-table"><thead><tr><th>Side</th><th>Entry</th><th>Exit</th><th>Units</th><th>Entry price</th><th>Exit price</th><th>Net P&amp;L</th></tr></thead><tbody>{result.trades.slice(-30).reverse().map((trade, index) => <tr key={`${trade.entryTime}-${index}`}><td>{trade.side}</td><td>{new Date(trade.entryTime).toLocaleString("en-IN")}</td><td>{new Date(trade.exitTime).toLocaleString("en-IN")}</td><td>{trade.quantity}</td><td>{money(trade.entryPrice)}</td><td>{money(trade.exitPrice)}</td><td className={trade.netPnl >= 0 ? "positive" : "negative"}>{money(trade.netPnl)}</td></tr>)}</tbody></table><div className="microcopy">Showing the latest 30 of {result.trades.length} simulated trades.</div></div> : <div className="empty-positions">No EMA crossover trades occurred in the loaded history.</div>}
      </>}
      {walkForward.status === "ready" && <div className="backtest-walkforward"><h4>Walk-forward · 3 expanding folds</h4><div className="backtest-metrics"><div className="metric"><span>AVERAGE OUT-OF-SAMPLE RETURN</span><b className={walkForward.averageNetReturnPercent >= 0 ? "positive" : "negative"}>{walkForward.averageNetReturnPercent.toFixed(2)}%</b></div><div className="metric"><span>PROFITABLE FOLDS</span><b>{walkForward.profitableFolds} / {walkForward.folds.length}</b></div><div className="metric"><span>AVERAGE FOLD DRAWDOWN</span><b>{walkForward.averageMaxDrawdownPercent.toFixed(2)}%</b></div><div className="metric"><span>OUT-OF-SAMPLE TRADES</span><b>{walkForward.totalTrades}</b></div></div><div className="microcopy">{walkForward.notes.join(" ")}</div><div className="backtest-table-wrap"><table className="backtest-table"><thead><tr><th>Fold</th><th>Training bars</th><th>Test bars</th><th>Trades</th><th>Net return</th></tr></thead><tbody>{walkForward.folds.map((fold) => <tr key={fold.index}><td>{fold.index}</td><td>{fold.trainingCandles}</td><td>{fold.testingCandles}</td><td>{fold.result.trades.length}</td><td className={fold.result.netReturnPercent >= 0 ? "positive" : "negative"}>{fold.result.netReturnPercent.toFixed(2)}%</td></tr>)}</tbody></table></div></div>}
      {walkForward.status !== "ready" && !loading && <div className="empty-positions">Walk-forward evaluation: {walkForward.notes.join(" ")}</div>}
      <ul className="backtest-notes">{(result.status === "ready" ? result.notes : ["Results are not available until enough valid candles are loaded."]).map((note) => <li key={note}>{note}</li>)}</ul>
      <p className="microcopy">This backtest currently supports underlying price candles only. CE/PE option-chain contracts require a separate historical options dataset and expiry-aware execution model; they are not represented by these results.</p>
    </section>
  );
}
