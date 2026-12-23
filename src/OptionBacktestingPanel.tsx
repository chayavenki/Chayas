import { useEffect, useMemo, useState } from "react";
import type { Candle, Timeframe } from "./market";
import { DEFAULT_BACKTEST_CONFIG, runEmaBacktest, runWalkForwardBacktest, type BacktestConfig } from "./agents/backtesting";

type OptionSide = "CE" | "PE";
type Contract = { instrumentKey: string; symbol: string; side: OptionSide; strike: number; expiry: string; lotSize: number };
const FRAMES: Timeframe[] = ["5m", "15m", "30m", "1h", "4h", "1D"];

function inr(value: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(value);
}

export function OptionBacktestingPanel({ instrumentKey, symbol, connected, defaultTimeframe, onClose }: {
  instrumentKey: string; symbol: string; connected: boolean; defaultTimeframe: Timeframe; onClose: () => void;
}) {
  const [side, setSide] = useState<OptionSide>("CE");
  const [expiry, setExpiry] = useState("");
  const [expiries, setExpiries] = useState<string[]>([]);
  const [contracts, setContracts] = useState<Contract[]>([]);
  const [contractKey, setContractKey] = useState("");
  const [timeframe, setTimeframe] = useState<Timeframe>(FRAMES.includes(defaultTimeframe) ? defaultTimeframe : "5m");
  const [candles, setCandles] = useState<Candle[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [config, setConfig] = useState<BacktestConfig>({ ...DEFAULT_BACKTEST_CONFIG, allowShort: false });
  const selected = contracts.find((item) => item.instrumentKey === contractKey) ?? null;
  const result = useMemo(() => runEmaBacktest(candles, config), [candles, config]);
  const walkForward = useMemo(() => runWalkForwardBacktest(candles, config, 3), [candles, config]);

  useEffect(() => {
    if (selected) setConfig((current) => ({ ...current, quantityStep: Math.max(1, Math.floor(selected.lotSize || 1)) }));
  }, [selected?.instrumentKey, selected?.lotSize]);

  useEffect(() => {
    if (!connected || !instrumentKey) {
      setExpiries([]); setExpiry(""); setContracts([]); setContractKey(""); setCandles([]);
      setError("Connect Upstox and select an index or stock with listed options.");
      return;
    }
    const controller = new AbortController();
    setError("");
    fetch(`/api/option-chain?${new URLSearchParams({ instrumentKey })}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? "Could not load available option expiries.");
        return body as { expiries?: string[]; expiry?: string };
      })
      .then((body) => {
        const available = Array.isArray(body.expiries) ? body.expiries : [];
        setExpiries(available);
        setExpiry((current) => available.includes(current) ? current : (body.expiry ?? available[0] ?? ""));
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load option expiries."); });
    return () => controller.abort();
  }, [instrumentKey, connected]);

  useEffect(() => {
    if (!connected || !instrumentKey || !expiry) { setContracts([]); setContractKey(""); return; }
    const controller = new AbortController();
    setContracts([]); setContractKey(""); setCandles([]);
    fetch(`/api/option-contracts?${new URLSearchParams({ instrumentKey, expiry, side })}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? "Could not load option contracts.");
        return body as { contracts?: Contract[] };
      })
      .then((body) => {
        const items = Array.isArray(body.contracts) ? body.contracts : [];
        setContracts(items);
        setContractKey(items[0]?.instrumentKey ?? "");
        if (!items.length) setError(`No ${side} contracts were found for this expiry in the current instrument master.`);
        else setError("");
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load option contracts."); });
    return () => controller.abort();
  }, [instrumentKey, expiry, side, connected]);

  useEffect(() => {
    if (!connected || !contractKey) { setLoading(false); setCandles([]); return; }
    const controller = new AbortController();
    setLoading(true); setCandles([]); setError("");
    const params = new URLSearchParams({ instrumentKey: contractKey, timeframe });
    fetch(`/api/candles?${params}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? "Historical option candles are unavailable for this contract.");
        return body as { candles?: Candle[] };
      })
      .then((body) => {
        if (!Array.isArray(body.candles)) throw new Error("Provider did not return historical option candles.");
        setCandles(body.candles);
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load option candles."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [contractKey, timeframe, connected]);

  const update = <K extends keyof BacktestConfig>(key: K, value: BacktestConfig[K]) => setConfig((current) => ({ ...current, [key]: value }));

  return <section className="panel bottom-panel backtest-panel">
    <div className="panel-head"><div><h3>Historical CE / PE backtest · {symbol}</h3><span className="panel-subtitle">Individual option-contract premium candles · simulated EMA crossover</span></div><button className="secondary-button" onClick={onClose}>Close</button></div>
    <div className="backtest-controls">
      <label>Option side<select value={side} onChange={(event) => setSide(event.target.value as OptionSide)}><option value="CE">CE</option><option value="PE">PE</option></select></label>
      <label>Expiry<select value={expiry} onChange={(event) => setExpiry(event.target.value)}>{expiries.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
      <label>Contract<select value={contractKey} onChange={(event) => setContractKey(event.target.value)}>{contracts.map((item) => <option key={item.instrumentKey} value={item.instrumentKey}>{item.symbol} · {item.strike}</option>)}</select></label>
      <label>Timeframe<select value={timeframe} onChange={(event) => setTimeframe(event.target.value as Timeframe)}>{FRAMES.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
      <label>Fast EMA<input type="number" min="2" max="100" value={config.fastPeriod} onChange={(event) => update("fastPeriod", Number(event.target.value))}/></label>
      <label>Slow EMA<input type="number" min="3" max="250" value={config.slowPeriod} onChange={(event) => update("slowPeriod", Number(event.target.value))}/></label>
      <label>Fee per side (bps)<input type="number" min="0" step="0.5" value={config.feeBpsPerSide} onChange={(event) => update("feeBpsPerSide", Number(event.target.value))}/></label>
      <label>Slippage per side (bps)<input type="number" min="0" step="0.5" value={config.slippageBpsPerSide} onChange={(event) => update("slippageBpsPerSide", Number(event.target.value))}/></label>
      <label>Starting capital (₹)<input type="number" min="1" step="1000" value={config.initialCapital} onChange={(event) => update("initialCapital", Number(event.target.value))}/></label>
      <label>Capital allocation<input type="number" min="0.01" max="1" step="0.05" value={config.positionFraction} onChange={(event) => update("positionFraction", Number(event.target.value))}/></label>
    </div>
    <div className="backtest-status">{loading ? "Loading historical option premium candles…" : selected ? `${selected.symbol} · exchange lot ${selected.lotSize} · ${candles.length} candles` : "Select an available option contract."}</div>
    {error && <div className="auth-error" role="alert">{error}</div>}
    {result.status === "ready" && <div className="backtest-metrics">
      <div className="metric"><span>NET P&amp;L · CAPITAL-SIZED</span><b className={result.netPnl >= 0 ? "positive" : "negative"}>{inr(result.netPnl)}</b></div>
      <div className="metric"><span>NET RETURN</span><b>{result.netReturnPercent.toFixed(2)}%</b></div>
      <div className="metric"><span>MAX DRAWDOWN</span><b className="negative">{result.maxDrawdownPercent.toFixed(2)}%</b></div>
      <div className="metric"><span>WIN RATE</span><b>{result.winRatePercent.toFixed(1)}%</b></div>
      <div className="metric"><span>PROFIT FACTOR</span><b>{result.profitFactor === null ? "∞ / no losses" : result.profitFactor.toFixed(2)}</b></div>
      <div className="metric"><span>TRADES</span><b>{result.trades.length}</b></div>
      <div className="metric"><span>MODELED COSTS</span><b>{inr(result.totalCosts)}</b></div>
    </div>}
    {result.status === "ready" && <div className="backtest-subline">Simulated ending value: <b>{inr(result.finalCapital)}</b> · EMA premium strategy only; exchange lot size is applied to trade quantity: {config.quantityStep} units per lot.</div>}
    {result.status === "ready" && result.trades.length === 0 && <div className="empty-positions">No completed crossover trades. This may mean no signal occurred or available capital could not fund one whole exchange lot after estimated fees.</div>}
    {result.status === "ready" && result.trades.length > 0 && <div className="backtest-table-wrap"><table className="backtest-table"><thead><tr><th>Entry</th><th>Exit</th><th>Lots</th><th>Units</th><th>Entry premium</th><th>Exit premium</th><th>Net P&amp;L</th></tr></thead><tbody>{result.trades.slice(-25).reverse().map((trade, index) => <tr key={`${trade.entryTime}-${index}`}><td>{new Date(trade.entryTime).toLocaleString("en-IN")}</td><td>{new Date(trade.exitTime).toLocaleString("en-IN")}</td><td>{trade.quantity / config.quantityStep}</td><td>{trade.quantity}</td><td>{inr(trade.entryPrice)}</td><td>{inr(trade.exitPrice)}</td><td className={trade.netPnl >= 0 ? "positive" : "negative"}>{inr(trade.netPnl)}</td></tr>)}</tbody></table></div>}
    {walkForward.status === "ready" && <div className="backtest-walkforward"><h4>Walk-forward · 3 expanding folds</h4><div className="backtest-metrics"><div className="metric"><span>AVERAGE OUT-OF-SAMPLE RETURN</span><b className={walkForward.averageNetReturnPercent >= 0 ? "positive" : "negative"}>{walkForward.averageNetReturnPercent.toFixed(2)}%</b></div><div className="metric"><span>PROFITABLE FOLDS</span><b>{walkForward.profitableFolds} / {walkForward.folds.length}</b></div><div className="metric"><span>AVERAGE FOLD DRAWDOWN</span><b>{walkForward.averageMaxDrawdownPercent.toFixed(2)}%</b></div><div className="metric"><span>OUT-OF-SAMPLE TRADES</span><b>{walkForward.totalTrades}</b></div></div><div className="microcopy">{walkForward.notes.join(" ")}</div><div className="backtest-table-wrap"><table className="backtest-table"><thead><tr><th>Fold</th><th>Training bars</th><th>Test bars</th><th>Trades</th><th>Net return</th></tr></thead><tbody>{walkForward.folds.map((fold) => <tr key={fold.index}><td>{fold.index}</td><td>{fold.trainingCandles}</td><td>{fold.testingCandles}</td><td>{fold.result.trades.length}</td><td className={fold.result.netReturnPercent >= 0 ? "positive" : "negative"}>{fold.result.netReturnPercent.toFixed(2)}%</td></tr>)}</tbody></table></div></div>}
    {walkForward.status !== "ready" && !loading && <div className="empty-positions">Walk-forward evaluation: {walkForward.notes.join(" ")}</div>}
    <ul className="backtest-notes"><li>Uses actual historical candles for the selected option contract when Upstox provides them; newest candle is excluded as potentially incomplete. No synthetic option prices are generated.</li><li>Only contracts present in the current instrument master are selectable. This is not yet a full expired-contract historical options archive or expiry settlement simulator.</li><li>EMA crossover is applied to the option premium itself, not to the underlying's CE/PE directional signal. Fees and slippage are estimates; taxes, dynamic bid/ask spreads and market impact are excluded. Exchange lot size is applied to quantity.</li><li>Historical simulation only; it does not predict future performance or place broker orders.</li></ul>
  </section>;
}
