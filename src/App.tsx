import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GoogleAuthProvider,
  RecaptchaVerifier,
  onIdTokenChanged,
  signInWithCustomToken,
  signInWithPhoneNumber,
  signInWithPopup,
  signOut,
  updateProfile,
  type Auth,
  type ConfirmationResult,
} from "firebase/auth";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import {
  fmtCompact,
  fmtPrice,
  formatTime,
  getRiskPlan,
  timeframes,
  type Candle,
  type Instrument,
  type MarketGroup,
  type OptionLeg,
  type OptionStrike,
  type Quote,
  type Timeframe,
} from "./market";
import { initializeFirebaseAuth } from "./firebase";
import { GeminiAssistant } from "./GeminiAssistant";
import { LiveTickModels, type LiveTickModelSnapshot } from "./models/liveTickModels";
import {
  MarketAgentCoordinator,
  type AgentAnalysis,
  type MarketBias,
} from "./agents/marketAnalysisAgents";
import { evaluateTradeGate } from "./agents/tradeDecision";
import { analyzeOptionChain, evaluateOptionReadiness } from "./agents/derivativesIntelligence";
import { evaluateMultiTimeframeConfirmation } from "./agents/multiTimeframeConfirmation";
import { analyzeSmartMoney, type SmartMoneySnapshot } from "./agents/smartMoneyConcepts";
import { BacktestingPanel } from "./BacktestingPanel";
import { OptionBacktestingPanel } from "./OptionBacktestingPanel";

type Page = "home" | "equity" | "stocks" | "commodity";
type FeedStatus = "disconnected" | "connecting" | "connected" | "error";
type Position = {
  instrumentKey: string;
  symbol: string;
  side: "LONG";
  entry: number;
  stop: number;
  target: number;
  quantity: number;
  risk: number;
  automatic: boolean;
  openedAt: number;
};
type ScreenerCandidate = {
  instrumentKey: string; symbol: string; name: string; lastPrice: number | null;
  changePercent: number | null; volume: number | null; expiry: string | null;
  callOi: number | null; putOi: number | null; totalOi: number; pcr: number | null;
  oiStrengthScore: number; dailyMoveScore: number | null; combinedScore: number;
  maxCallOiStrike: number | null; maxPutOiStrike: number | null;
};
type ClosedPaperTrade = Position & {
  exit: number;
  pnl: number;
  closedAt: number;
  reason: "manual" | "stop" | "target" | "day-reset";
};
function indiaDateKey(timestamp = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(timestamp);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
type Profile = {
  user_name?: string;
  user_id?: string;
  email?: string;
  broker?: string;
  exchanges?: string[];
  products?: string[];
};
type AppStatus = {
  appReady: boolean;
  authenticated: boolean;
  user?: {
    uid: string;
    email?: string | null;
    displayName?: string | null;
    role?: "admin" | "user";
    phoneNumber?: string | null;
    pinConfigured?: boolean;
    expiresAt?: number;
  };
  upstoxConnected?: boolean;
  profile?: Profile;
  error?: string;
};
type FeedOhlc = { interval?: string; high?: unknown; low?: unknown; vol?: unknown };
type FeedInstrument = {
  ltpc?: { ltp?: unknown; ltt?: unknown; cp?: unknown };
  fullFeed?: {
    marketFF?: { ltpc?: FeedInstrument["ltpc"]; marketOHLC?: { ohlc?: FeedOhlc[] }; vtt?: unknown; oi?: unknown };
    indexFF?: { ltpc?: FeedInstrument["ltpc"]; marketOHLC?: { ohlc?: FeedOhlc[] } };
  };
};
type StreamMessage = { type: string; status?: FeedStatus; error?: string; currentTs?: unknown; feeds?: Record<string, FeedInstrument> };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? `Request failed (${response.status}).`);
  return result as T;
}

function frameBucket(time: number, timeframe: Timeframe) {
  const date = new Date(time);
  if (timeframe === "1M") return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const duration: Record<Exclude<Timeframe, "1M">, number> = {
    "5m": 5 * 60_000,
    "15m": 15 * 60_000,
    "30m": 30 * 60_000,
    "1h": 60 * 60_000,
    "4h": 4 * 60 * 60_000,
    "1D": 24 * 60 * 60_000,
  };
  return Math.floor(time / duration[timeframe as Exclude<Timeframe, "1M">])
    * duration[timeframe as Exclude<Timeframe, "1M">];
}

function feedNumber(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function authErrorMessage(error: unknown) {
  const code = error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "";
  const known: Record<string, string> = {
    "auth/invalid-phone-number": "Enter a valid phone number in international format, such as +919876543210.",
    "auth/invalid-verification-code": "That verification code is incorrect. Check the SMS and try again.",
    "auth/code-expired": "That verification code expired. Request a new one.",
    "auth/too-many-requests": "Too many attempts. Wait a while before requesting another code.",
    "auth/popup-blocked": "The Google sign-in popup was blocked. Allow popups and try again.",
    "auth/popup-closed-by-user": "Google sign-in was closed before it finished.",
    "auth/operation-not-allowed": "Enable Google and Phone sign-in in Firebase Authentication settings.",
    "auth/unauthorized-domain": "Add this app's hostname to the authorized domains in Firebase Authentication settings.",
  };
  if (known[code]) return known[code];
  return error instanceof Error ? error.message : "Authentication failed. Try again.";
}

function sanitizePhoneInput(value: string) {
  const compact = value.trim().replace(/[^\d+]/g, "");
  return compact.startsWith("00") ? `+${compact.slice(2)}` : compact;
}

function parseEnteredPhone(value: string) {
  const input = sanitizePhoneInput(value);
  const parsed = parsePhoneNumberFromString(input, input.startsWith("+") ? undefined : "IN");
  return parsed?.isValid() ? parsed : null;
}

function detectedPhoneRegion(value: string) {
  const parsed = parseEnteredPhone(value);
  if (!parsed) return value.trim() ? "Enter a valid number; use + and a country code outside India." : "India is assumed for numbers without a country code.";
  const region = parsed.country
    ? new Intl.DisplayNames(["en"], { type: "region" }).of(parsed.country) ?? parsed.country
    : "International";
  return `Detected region: ${region} (+${parsed.countryCallingCode})`;
}

function App() {
  const [page, setPage] = useState<Page>(() => {
    try {
      const saved = sessionStorage.getItem("chayas.activePage");
      return saved === "home" || saved === "equity" || saved === "stocks" || saved === "commodity" ? saved : "equity";
    } catch { return "equity"; }
  });
  const [firebaseAuth, setFirebaseAuth] = useState<Auth | null>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [loginError, setLoginError] = useState("");
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signin");
  const [authStage, setAuthStage] = useState<"token" | "request-token" | "pin">("token");
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [loginPhoneNumber, setLoginPhoneNumber] = useState("");
  const [registrationName, setRegistrationName] = useState("");
  const [registrationEmail, setRegistrationEmail] = useState("");
  const [emailVerificationCode, setEmailVerificationCode] = useState("");
  const [emailVerificationPending, setEmailVerificationPending] = useState(false);
  const [loginCode, setLoginCode] = useState("");
  const [pinValue, setPinValue] = useState("");
  const [pinConfirmation, setPinConfirmation] = useState("");
  const [pinSetupRequired, setPinSetupRequired] = useState(false);
  const [isAdminPin, setIsAdminPin] = useState(false);
  const [verificationCode, setVerificationCode] = useState("");
  const [phoneConfirmation, setPhoneConfirmation] = useState<ConfirmationResult | null>(null);
  const [pageError, setPageError] = useState("");
  const [message, setMessage] = useState("");
  const [groupInstruments, setGroupInstruments] = useState<Record<MarketGroup, Instrument[]>>({
    equity: [],
    stocks: [],
    commodity: [],
  });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState(() => {
    try { return sessionStorage.getItem("chayas.selectedInstrument") ?? ""; } catch { return ""; }
  });
  const [timeframe, setTimeframe] = useState<Timeframe>("5m");
  const [search, setSearch] = useState(() => {
    try { return sessionStorage.getItem("chayas.stockSearch") ?? ""; } catch { return ""; }
  });
  const [quote, setQuote] = useState<Quote | null>(null);
  const [indexQuotes, setIndexQuotes] = useState<Record<string, Quote>>({});
  const [modelSnapshot, setModelSnapshot] = useState<LiveTickModelSnapshot | null>(null);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>("disconnected");
  const [showChain, setShowChain] = useState(false);
  const [showBacktest, setShowBacktest] = useState(false);
  const [showOptionBacktest, setShowOptionBacktest] = useState(false);
  const [showConnect, setShowConnect] = useState(false);
  const [sunlightMode, setSunlightMode] = useState(false);
  const [chainExpiry, setChainExpiry] = useState("");
  const [chainExpiries, setChainExpiries] = useState<string[]>([]);
  const [chainRows, setChainRows] = useState<OptionStrike[]>([]);
  const [chainUpdatedAt, setChainUpdatedAt] = useState<number | null>(null);
  const [chainLoading, setChainLoading] = useState(false);
  const [chainError, setChainError] = useState("");
  const [riskLimit, setRiskLimit] = useState("");
  const [dailyLimit, setDailyLimit] = useState("");
  const [automation, setAutomation] = useState(false);
  const [positions, setPositions] = useState<Position[]>([]);
  const [positionQuotes, setPositionQuotes] = useState<Record<string, Quote>>({});
  const [realizedLoss, setRealizedLoss] = useState(0);
  const [tradeHistory, setTradeHistory] = useState<ClosedPaperTrade[]>([]);
  const [paperTradeDate, setPaperTradeDate] = useState(indiaDateKey());
  const [screenerCandidates, setScreenerCandidates] = useState<ScreenerCandidate[]>([]);
  const [screenerLoading, setScreenerLoading] = useState(false);
  const [screenerError, setScreenerError] = useState("");
  const [screenerScanned, setScreenerScanned] = useState(0);
  const [marketDataUpdatedAt, setMarketDataUpdatedAt] = useState<number | null>(null);

  const paperStateLoadedUidRef = useRef("");
  const paperSaveTimerRef = useRef<number | null>(null);
  const paperSavePromiseRef = useRef<Promise<void>>(Promise.resolve());
  const paperStateSnapshotRef = useRef({ tradeDate: paperTradeDate, positions, realizedLoss, history: tradeHistory });
  paperStateSnapshotRef.current = { tradeDate: paperTradeDate, positions, realizedLoss, history: tradeHistory };
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<number | null>(null);
  const quoteRef = useRef<Quote | null>(null);
  const positionQuotesRef = useRef<Record<string, Quote>>({});
  const indexQuoteRef = useRef<Record<string, Quote>>({});
  const candlesRef = useRef<Candle[]>(candles);
  const modelSetRef = useRef(new Map<string, LiveTickModels>());
  const agentCoordinatorsRef = useRef(new Map<string, MarketAgentCoordinator>());
  const modelLoadPromisesRef = useRef(new Map<string, Promise<LiveTickModels>>());
  const modelSavedLabelsRef = useRef(new Map<string, number>());
  const modelSaveTimersRef = useRef(new Map<string, number>());
  const modelSavePromisesRef = useRef(new Map<string, Promise<void>>());
  const modelSaveAttemptAtRef = useRef(new Map<string, number>());
  const modelStorageStatusRef = useRef(new Map<string, "loading" | "ready" | "unavailable">());
  const agentAnalysesRef = useRef(new Map<string, AgentAnalysis>());
  const accountUidRef = useRef("");
  const registrationFlowRef = useRef(false);
  const pendingPrimaryAuthRef = useRef(false);
  const pinAuthUidRef = useRef("");
  const pinAuthIdTokenRef = useRef("");
  const recaptchaVerifierRef = useRef<RecaptchaVerifier | null>(null);
  const [agentAnalysis, setAgentAnalysis] = useState<AgentAnalysis | null>(null);
  const [multiTimeframeCandles, setMultiTimeframeCandles] = useState<Partial<Record<Timeframe, Candle[]>>>({});
  const timeframeRef = useRef(timeframe);
  const previousAutoTickRef = useRef<{ instrumentKey: string; price: number } | null>(null);
  indexQuoteRef.current = indexQuotes;
  quoteRef.current = quote;
  positionQuotesRef.current = positionQuotes;
  candlesRef.current = candles;
  const currentGroup: MarketGroup = page === "stocks" ? "stocks" : page === "commodity" ? "commodity" : "equity";
  const activeInstrument = useMemo(
    () => groupInstruments[currentGroup].find((item) => item.instrumentKey === selectedKey) ?? null,
    [currentGroup, groupInstruments, selectedKey],
  );
  const activeInstrumentKeyRef = useRef(activeInstrument?.instrumentKey ?? "");
  activeInstrumentKeyRef.current = activeInstrument?.instrumentKey ?? "";
  const [modelStorageStatus, setModelStorageStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const activeInstruments = groupInstruments[currentGroup];
  const filteredInstruments = currentGroup === "stocks" && search.trim().length < 2
    ? []
    : activeInstruments;
  const quoteChange = quote?.netChange ?? (
    quote?.previousClose !== null && quote?.previousClose !== undefined
      ? quote.lastPrice - quote.previousClose
      : null
  );
  const changePercent = quote?.previousClose && quoteChange !== null
    ? quoteChange / quote.previousClose * 100
    : null;
  const recentForPlan = candles.slice(-20);
  const price = quote?.lastPrice ?? null;
  const riskPlan = price !== null ? getRiskPlan(price, candles, "LONG") : null;
  const support = recentForPlan.length > 0 ? Math.min(...recentForPlan.map((candle) => candle.low)) : null;
  const resistanceBars = candles.slice(-21, -1);
  const resistance = resistanceBars.length > 0 ? Math.max(...resistanceBars.map((candle) => candle.high)) : null;
  const riskConfigured = Number(riskLimit) > 0 && Number(dailyLimit) > 0;
  const quantity = riskConfigured && riskPlan && activeInstrument
    ? Math.floor(Math.floor(Number(riskLimit) / riskPlan.riskPerUnit) / activeInstrument.lotSize) * activeInstrument.lotSize
    : 0;
  const plannedRisk = riskPlan ? riskPlan.riskPerUnit * quantity : 0;
  const openRisk = positions.reduce((total, position) => total + position.risk, 0);
  const dailyGatePass = riskConfigured && realizedLoss + openRisk + plannedRisk <= Number(dailyLimit);
  const quoteFresh = quote !== null && Date.now() - quote.receivedAt < 60_000;
  const multiTimeframe = evaluateMultiTimeframeConfirmation(multiTimeframeCandles);
  const smartMoney = useMemo(() => analyzeSmartMoney(candles), [candles]);
  const tradeGate = evaluateTradeGate(agentAnalysis, modelSnapshot, Date.now(), multiTimeframe);
  const gates = [
    { label: "5m / 15m / 1h alignment", pass: multiTimeframe.allowed, note: multiTimeframe.allowed ? `All timeframes confirm ${multiTimeframe.bias}` : [...multiTimeframe.reasons, ...multiTimeframe.findings.map((item) => `${item.timeframe}: ${item.detail}`)].join(" ") },
    { label: "AI multi-confirmation", pass: tradeGate.allowed && tradeGate.bias === "bullish", note: tradeGate.allowed ? `Confirmed ${tradeGate.bias} view across required agents, models and timeframes` : tradeGate.reasons.join(" ") },
    { label: "Upstox market feed", pass: feedStatus === "connected" && quoteFresh, note: feedStatus === "connected" && quoteFresh ? `Live tick received ${formatTime(quote?.lastTradeTime ?? quote?.receivedAt ?? null)} IST` : "Waiting for a recent authorized Upstox quote" },
    { label: "Historical candles", pass: candles.length >= 3, note: `${candles.length} provider candles for ${timeframe}` },
    { label: "Risk limits configured", pass: riskConfigured, note: riskConfigured ? `₹${Number(riskLimit).toLocaleString("en-IN")} max risk / trade` : "Set a per-trade risk and daily loss cap" },
    { label: "Position size valid", pass: quantity > 0, note: quantity > 0 ? `${quantity} units at structural stop` : "Needs a valid quote, stop distance and risk limit" },
    { label: "Daily loss budget", pass: dailyGatePass, note: dailyGatePass ? `₹${Math.max(0, Number(dailyLimit) - realizedLoss - openRisk).toLocaleString("en-IN")} risk budget remains` : "Risk limits are missing or this trade exceeds the cap" },
  ];

  const loadTickModel = useCallback((instrumentKey: string) => {
    const existing = modelSetRef.current.get(instrumentKey);
    if (existing) return Promise.resolve(existing);
    const pending = modelLoadPromisesRef.current.get(instrumentKey);
    if (pending) return pending;
    modelStorageStatusRef.current.set(instrumentKey, "loading");
    const loading = api<{ state: unknown }>(`/api/model-state?instrumentKey=${encodeURIComponent(instrumentKey)}`)
      .then(({ state }) => {
        const model = new LiveTickModels(instrumentKey);
        if (state !== null) model.restoreState(state);
        modelSetRef.current.set(instrumentKey, model);
        modelSavedLabelsRef.current.set(instrumentKey, model.snapshot().labeledSamples);
        modelStorageStatusRef.current.set(instrumentKey, "ready");
        if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("ready");
        return model;
      })
      .catch((error: unknown) => {
        const model = new LiveTickModels(instrumentKey);
        modelSetRef.current.set(instrumentKey, model);
        modelSavedLabelsRef.current.set(instrumentKey, 0);
        modelStorageStatusRef.current.set(instrumentKey, "unavailable");
        if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("unavailable");
        setPageError(`Could not load this instrument's saved model state. Starting a fresh session; persistence is unavailable. ${error instanceof Error ? error.message : ""}`.trim());
        return model;
      });
    modelLoadPromisesRef.current.set(instrumentKey, loading);
    return loading;
  }, []);

  const saveTickModel = useCallback(async (instrumentKey: string, model: LiveTickModels) => {
    const pending = modelSavePromisesRef.current.get(instrumentKey);
    if (pending) await pending;
    const state = model.exportState();
    const write = api("/api/model-state?instrumentKey=" + encodeURIComponent(instrumentKey), {
      method: "PUT",
      body: JSON.stringify({ instrumentKey, state }),
    }).then(() => {
      modelSavedLabelsRef.current.set(instrumentKey, state.labeledSamples);
      modelStorageStatusRef.current.set(instrumentKey, "ready");
      modelSaveAttemptAtRef.current.delete(instrumentKey);
      if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("ready");
    });
    modelSavePromisesRef.current.set(instrumentKey, write);
    try {
      await write;
    } finally {
      if (modelSavePromisesRef.current.get(instrumentKey) === write) {
        modelSavePromisesRef.current.delete(instrumentKey);
      }
    }
  }, []);

  const scheduleModelSave = useCallback((instrumentKey: string, model: LiveTickModels) => {
    const snapshot = model.snapshot();
    const savedLabels = modelSavedLabelsRef.current.get(instrumentKey) ?? 0;
    const lastAttempt = modelSaveAttemptAtRef.current.get(instrumentKey) ?? 0;
    if (snapshot.labeledSamples - savedLabels < 25
      || modelSaveTimersRef.current.has(instrumentKey)
      || modelSavePromisesRef.current.has(instrumentKey)
      || Date.now() - lastAttempt < 60_000) return;
    const timer = window.setTimeout(() => {
      modelSaveTimersRef.current.delete(instrumentKey);
      modelSaveAttemptAtRef.current.set(instrumentKey, Date.now());
      void saveTickModel(instrumentKey, model).catch((error: unknown) => {
          modelStorageStatusRef.current.set(instrumentKey, "unavailable");
          if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("unavailable");
          setPageError(`Could not save trained model data to Firestore. ${error instanceof Error ? error.message : "Check database configuration."}`);
        });
    }, 3_000);
    modelSaveTimersRef.current.set(instrumentKey, timer);
  }, [saveTickModel]);

  const flushModelCheckpoints = useCallback(async () => {
    for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
    modelSaveTimersRef.current.clear();
    await Promise.all([...modelSetRef.current.entries()].map(async ([instrumentKey, model]) => {
      try {
        await saveTickModel(instrumentKey, model);
      } catch (error) {
        setPageError(`Could not persist ${instrumentKey} model state before account change. ${error instanceof Error ? error.message : ""}`.trim());
      }
    }));
  }, [saveTickModel]);

  const runStockScreener = useCallback(async () => {
    setScreenerLoading(true);
    setScreenerError("");
    try {
      const result = await api<{ candidates: ScreenerCandidate[]; scanned: number; generatedAt?: number }>("/api/stock-screener");
      setScreenerCandidates(result.candidates);
      setScreenerScanned(result.scanned);
      setMarketDataUpdatedAt(result.generatedAt ?? Date.now());
      const uid = status?.user?.uid;
      if (uid) {
        try {
          const cacheKey = `chayas.market-overview:v2:${uid}`;
          const previous = JSON.parse(localStorage.getItem(cacheKey) ?? "{}");
          localStorage.setItem(cacheKey, JSON.stringify({
            ...previous,
            instruments: groupInstruments,
            screenerCandidates: result.candidates,
            screenerScanned: result.scanned,
            screenerLoaded: true,
            updatedAt: result.generatedAt ?? Date.now(),
          }));
        } catch { /* Browser storage may be unavailable or full. */ }
      }
    } catch (error) {
      setScreenerError(error instanceof Error ? error.message : "Could not run the NSE stock screener.");
    } finally {
      setScreenerLoading(false);
    }
  }, [groupInstruments, status?.user?.uid]);

  const flushPaperState = useCallback(async () => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid || paperStateLoadedUidRef.current !== uid) return;
    if (paperSaveTimerRef.current !== null) {
      window.clearTimeout(paperSaveTimerRef.current);
      paperSaveTimerRef.current = null;
    }
    const snapshot = paperStateSnapshotRef.current;
    const write = paperSavePromiseRef.current.catch(() => undefined).then(async () => {
      await api("/api/paper-state", {
        method: "PUT",
        body: JSON.stringify({ state: snapshot }),
      });
    });
    paperSavePromiseRef.current = write;
    await write;
  }, [status?.authenticated, status?.user?.uid]);

  const clearAccountState = useCallback(() => {
    socketRef.current?.close();
    socketRef.current = null;
    for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
    modelSaveTimersRef.current.clear();
    modelSavePromisesRef.current.clear();
    modelSaveAttemptAtRef.current.clear();
    modelSetRef.current.clear();
    modelLoadPromisesRef.current.clear();
    modelSavedLabelsRef.current.clear();
    modelStorageStatusRef.current.clear();
    agentCoordinatorsRef.current.clear();
    agentAnalysesRef.current.clear();
    quoteRef.current = null;
    indexQuoteRef.current = {};
    setQuote(null);
    setIndexQuotes({});
    setCandles([]);
    setPositions([]);
    setPositionQuotes({});
    setRealizedLoss(0);
    setTradeHistory([]);
    setPaperTradeDate(indiaDateKey());
    paperStateLoadedUidRef.current = "";
    setAutomation(false);
    setModelSnapshot(null);
    setAgentAnalysis(null);
    setModelStorageStatus("loading");
    setFeedStatus("disconnected");
    setStatus({ appReady: true, authenticated: false });
    previousAutoTickRef.current = null;
  }, []);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const current = await api<AppStatus>("/api/status");
      setStatus(current);
      setPageError("");
      return current;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Could not load server status.");
      return null;
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const query = new URLSearchParams(window.location.search);
    if (query.has("connected")) setMessage("Upstox connected. Loading account and market data.");
    if (query.has("connection_error")) setMessage("Upstox authorization was cancelled or failed. Try connecting again.");
    if (query.has("connected") || query.has("connection_error")) {
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [refreshStatus]);

  useEffect(() => {
    let disposed = false;
    void initializeFirebaseAuth()
      .then((auth) => {
        if (!disposed) setFirebaseAuth(auth);
      })
      .catch((error: unknown) => {
        if (!disposed) setPageError(error instanceof Error ? error.message : "Could not load authentication configuration.");
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (!firebaseAuth) return;
    const unsubscribe = onIdTokenChanged(firebaseAuth, async (user) => {
      if (registrationFlowRef.current && user) return;
      setAuthBusy(true);
      setLoginError("");
      try {
        if (!user) {
          pendingPrimaryAuthRef.current = false;
          if (!pinAuthUidRef.current) pinAuthIdTokenRef.current = "";
          if (accountUidRef.current) {
            await flushPaperState().catch((error: unknown) => {
              setPageError(error instanceof Error ? error.message : "Could not save paper trades before account change.");
            });
            await flushModelCheckpoints();
            accountUidRef.current = "";
            clearAccountState();
          }
          await api("/api/logout", { method: "POST" });
          await refreshStatus();
        } else if (pendingPrimaryAuthRef.current) {
          pendingPrimaryAuthRef.current = false;
          pinAuthUidRef.current = user.uid;
          const idToken = await user.getIdToken();
          pinAuthIdTokenRef.current = idToken;
          const result = await api<{ pinConfigured: boolean; isAdmin?: boolean }>("/api/auth/pin/status", {
            method: "POST",
            body: JSON.stringify({ idToken }),
          });
          setAuthMode("signin");
          setAuthStage("pin");
          setIsAdminPin(result.isAdmin === true);
          setPinSetupRequired(!result.pinConfigured);
          setPinValue("");
          setPinConfirmation("");
          setStatus({ appReady: true, authenticated: false });
        } else if (pinAuthUidRef.current === user.uid) {
          pinAuthIdTokenRef.current = await user.getIdToken();
          return;
        } else {
          const current = await refreshStatus();
          if (current?.authenticated && current.user?.uid === user.uid) {
            accountUidRef.current = user.uid;
          } else {
            pendingPrimaryAuthRef.current = false;
            pinAuthUidRef.current = "";
            pinAuthIdTokenRef.current = "";
            if (accountUidRef.current) {
              await flushPaperState().catch((error: unknown) => {
                setPageError(error instanceof Error ? error.message : "Could not save paper trades before account change.");
              });
              await flushModelCheckpoints();
              accountUidRef.current = "";
              clearAccountState();
            }
            await signOut(firebaseAuth);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not synchronize the account session.";
        if (!registrationFlowRef.current && firebaseAuth.currentUser) {
          pendingPrimaryAuthRef.current = false;
          pinAuthUidRef.current = "";
          pinAuthIdTokenRef.current = "";
          accountUidRef.current = "";
          clearAccountState();
          await signOut(firebaseAuth).catch(() => undefined);
          await api("/api/logout", { method: "POST" }).catch(() => undefined);
          setAuthStage("token");
        }
        setLoginError("");
        setAuthNotice(message);
      } finally {
        setAuthBusy(false);
      }
    });
    return unsubscribe;
  }, [clearAccountState, firebaseAuth, flushModelCheckpoints, flushPaperState, refreshStatus]);

  useEffect(() => {
    const expiresAt = status?.authenticated ? status.user?.expiresAt : undefined;
    if (!expiresAt) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        await flushPaperState().catch((error: unknown) => {
          setPageError(error instanceof Error ? error.message : "Could not save paper trades before session expiry.");
        });
        await api("/api/logout", { method: "POST" }).catch(() => undefined);
        pendingPrimaryAuthRef.current = false;
        pinAuthUidRef.current = "";
        pinAuthIdTokenRef.current = "";
        accountUidRef.current = "";
        clearAccountState();
        if (firebaseAuth) await signOut(firebaseAuth);
        setLoginError("");
        setAuthStage("token");
        setAuthNotice("Your session expired. Sign in with Google or a 4-digit token, then enter your PIN.");
        setStatus({ appReady: true, authenticated: false });
      })();
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [clearAccountState, firebaseAuth, flushPaperState, status?.authenticated, status?.user?.expiresAt]);

  useEffect(() => {
    timeframeRef.current = timeframe;
  }, [timeframe]);

  useEffect(() => {
    setModelSnapshot(activeInstrument
      ? modelSetRef.current.get(activeInstrument.instrumentKey)?.snapshot() ?? null
      : null);
    setAgentAnalysis(activeInstrument
      ? agentAnalysesRef.current.get(activeInstrument.instrumentKey) ?? null
      : null);
    setModelStorageStatus(activeInstrument
      ? modelStorageStatusRef.current.get(activeInstrument.instrumentKey) ?? "loading"
      : "loading");
  }, [activeInstrument?.instrumentKey]);

  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid) {
      paperStateLoadedUidRef.current = "";
      return;
    }
    let cancelled = false;
    paperStateLoadedUidRef.current = "";
    void api<{ state: { tradeDate: string; positions: Position[]; realizedLoss: number; history: ClosedPaperTrade[] } | null }>("/api/paper-state")
      .then(({ state }) => {
        if (cancelled) return;
        const today = indiaDateKey();
        const restoredPositions = state?.tradeDate === today ? state.positions : [];
        setPositions(restoredPositions);
        setPositionQuotes({});
        setRealizedLoss(state?.tradeDate === today ? state.realizedLoss : 0);
        setTradeHistory(state?.history ?? []);
        setPaperTradeDate(today);
        paperStateLoadedUidRef.current = uid;
      })
      .catch((error: unknown) => {
        if (!cancelled) setPageError(error instanceof Error ? error.message : "Could not load saved paper trades.");
      });
    return () => { cancelled = true; };
  }, [status?.authenticated, status?.user?.uid]);



  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid || paperStateLoadedUidRef.current !== uid) return;
    if (paperSaveTimerRef.current !== null) window.clearTimeout(paperSaveTimerRef.current);
    paperSaveTimerRef.current = window.setTimeout(() => {
      paperSaveTimerRef.current = null;
      void flushPaperState().catch((error: unknown) => {
        setPageError(error instanceof Error ? error.message : "Could not save paper trades.");
      });
    }, 250);
    return () => {
      if (paperSaveTimerRef.current !== null) {
        window.clearTimeout(paperSaveTimerRef.current);
        paperSaveTimerRef.current = null;
      }
    };
  }, [positions, realizedLoss, tradeHistory, paperTradeDate, status?.authenticated, status?.user?.uid, flushPaperState]);

  useEffect(() => {
    const flushOnHide = () => {
      const uid = status?.authenticated ? status.user?.uid : "";
      if (!uid || paperStateLoadedUidRef.current !== uid) return;
      if (paperSaveTimerRef.current !== null) {
        window.clearTimeout(paperSaveTimerRef.current);
        paperSaveTimerRef.current = null;
      }
      const payload = JSON.stringify({ state: paperStateSnapshotRef.current });
      void fetch("/api/paper-state", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: payload,
        credentials: "same-origin",
        keepalive: true,
      });
    };
    window.addEventListener("pagehide", flushOnHide);
    return () => window.removeEventListener("pagehide", flushOnHide);
  }, [status?.authenticated, status?.user?.uid]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const today = indiaDateKey();
      if (today === paperTradeDate) return;
      setRealizedLoss(0);
      setPaperTradeDate(today);
      setMessage("New trading day: daily loss counter reset. Open paper positions are carried forward and remain subject to fresh-quote stop monitoring.");
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [paperTradeDate, positions]);

  useEffect(() => {
    if (!status?.authenticated || !status.user?.uid) return;
    const uid = status.user.uid;
    const cacheKey = `chayas.market-overview:v2:${uid}`;
    let cancelled = false;
    let hasCachedOverview = false;
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey) ?? "null");
      if (cached && cached.instruments && typeof cached.instruments === "object") {
        const instruments = cached.instruments as Partial<Record<MarketGroup, Instrument[]>>;
        setGroupInstruments((current) => ({
          equity: Array.isArray(instruments.equity) ? instruments.equity : current.equity,
          stocks: Array.isArray(instruments.stocks) ? instruments.stocks : current.stocks,
          commodity: Array.isArray(instruments.commodity) ? instruments.commodity : current.commodity,
        }));
        if (Array.isArray(cached.screenerCandidates)) setScreenerCandidates(cached.screenerCandidates);
        if (Number.isFinite(cached.screenerScanned)) setScreenerScanned(cached.screenerScanned);
        if (Number.isFinite(cached.updatedAt)) setMarketDataUpdatedAt(cached.updatedAt);
        if (cached.quotes && typeof cached.quotes === "object") setIndexQuotes(cached.quotes);
        hasCachedOverview = !status.upstoxConnected || cached.screenerLoaded === true;
      }
    } catch { /* Ignore a malformed or unavailable browser cache. */ }

    if (hasCachedOverview) return;
    const controller = new AbortController();
    setCatalogLoading(true);
    setScreenerLoading(Boolean(status.upstoxConnected));
    const loadOverview = async () => {
      const jobs = [
        api<{ instruments: Instrument[] }>(`/api/instruments?group=equity`, { signal: controller.signal }),
        api<{ instruments: Instrument[] }>(`/api/instruments?group=commodity`, { signal: controller.signal }),
        status.upstoxConnected
          ? api<{ candidates: ScreenerCandidate[]; scanned: number; generatedAt?: number }>("/api/stock-screener", { signal: controller.signal })
          : Promise.resolve(null),
      ] as const;
      const [equityResult, commodityResult, screenerResult] = await Promise.allSettled(jobs);
      if (cancelled) return;
      const nextInstruments = { ...groupInstruments };
      if (equityResult.status === "fulfilled") nextInstruments.equity = equityResult.value.instruments;
      else setPageError(equityResult.reason instanceof Error ? equityResult.reason.message : "Could not load equity indices.");
      if (commodityResult.status === "fulfilled") nextInstruments.commodity = commodityResult.value.instruments;
      else setPageError(commodityResult.reason instanceof Error ? commodityResult.reason.message : "Could not load MCX commodities.");
      setGroupInstruments(nextInstruments);
      let candidates = screenerCandidates;
      let scanned = screenerScanned;
      let updatedAt = marketDataUpdatedAt ?? Date.now();
      if (screenerResult.status === "fulfilled" && screenerResult.value) {
        candidates = screenerResult.value.candidates;
        scanned = screenerResult.value.scanned;
        updatedAt = screenerResult.value.generatedAt ?? Date.now();
        setScreenerCandidates(candidates);
        setScreenerScanned(scanned);
        setScreenerError("");
      } else if (screenerResult.status === "rejected") {
        setScreenerError(screenerResult.reason instanceof Error ? screenerResult.reason.message : "Could not load the NSE OI ranking.");
      }
      setMarketDataUpdatedAt(updatedAt);
      if (!cancelled) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({
            instruments: nextInstruments, screenerCandidates: candidates,
            screenerScanned: scanned, screenerLoaded: Boolean(status.upstoxConnected && screenerResult.status === "fulfilled"),
            updatedAt,
          }));
        } catch { /* Browser storage may be unavailable or full. */ }
        setCatalogLoading(false);
        setScreenerLoading(false);
      }
    };
    void loadOverview().catch((error: unknown) => {
      if (!cancelled) {
        setPageError(error instanceof Error ? error.message : "Could not load market overview.");
        setCatalogLoading(false);
        setScreenerLoading(false);
      }
    });
    return () => { cancelled = true; controller.abort(); };
  }, [status?.authenticated, status?.user?.uid, status?.upstoxConnected]);

  useEffect(() => {
    try {
      sessionStorage.setItem("chayas.activePage", page);
      sessionStorage.setItem("chayas.selectedInstrument", selectedKey);
      sessionStorage.setItem("chayas.stockSearch", search);
    } catch { /* Optional navigation preferences. */ }
  }, [page, search, selectedKey]);

  useEffect(() => {
    if (!status?.authenticated || search.trim().length < 2) {
      if (search.trim().length < 2) setGroupInstruments((current) => current.stocks.length ? { ...current, stocks: [] } : current);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setCatalogLoading(true);
      const params = new URLSearchParams({ group: "stocks", q: search.trim() });
      void api<{ instruments: Instrument[] }>(`/api/instruments?${params}`, { signal: controller.signal })
        .then(({ instruments }) => setGroupInstruments((current) => ({ ...current, stocks: instruments })))
        .catch((error: unknown) => {
          if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : "Could not search NSE stocks.");
        })
        .finally(() => { if (!controller.signal.aborted) setCatalogLoading(false); });
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, status?.authenticated]);

  useEffect(() => {
    const instruments = groupInstruments[currentGroup];
    if (instruments.length > 0 && !instruments.some((item) => item.instrumentKey === selectedKey)) {
      setSelectedKey(instruments[0].instrumentKey);
    }
  }, [currentGroup, groupInstruments, selectedKey]);

  useEffect(() => {
    setQuote(null);
    quoteRef.current = null;
    setCandles([]);
    if (!status?.upstoxConnected || !activeInstrument) return;
    const controller = new AbortController();
    const loadQuote = () => api<{ quotes: Record<string, Quote> }>(
      `/api/quotes?keys=${encodeURIComponent(activeInstrument.instrumentKey)}`,
      { signal: controller.signal },
    ).then((result) => {
      const next = result.quotes[activeInstrument.instrumentKey];
      if (next) {
        setQuote(next);
        quoteRef.current = next;
      } else {
        setPageError("Upstox returned no quote for the selected instrument.");
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : "Could not load quote.");
    });
    void loadQuote();
    const timer = window.setInterval(loadQuote, 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeInstrument, status?.upstoxConnected]);

  useEffect(() => {
    const instruments = [...Object.values(groupInstruments).flat(), ...screenerCandidates];
    const keys = [...new Set(instruments.map((item) => item.instrumentKey).filter(Boolean))];
    if (!status?.upstoxConnected || keys.length === 0) return;
    const controller = new AbortController();
    const loadMarketQuotes = async () => {
      try {
        const batches = Array.from({ length: Math.ceil(keys.length / 100) }, (_, index) => keys.slice(index * 100, (index + 1) * 100));
        const results = await Promise.all(batches.map((batch) => api<{ quotes: Record<string, Quote> }>(
          `/api/quotes?keys=${encodeURIComponent(batch.join(","))}`, { signal: controller.signal },
        )));
        if (!controller.signal.aborted) setIndexQuotes(Object.assign({}, ...results.map((result) => result.quotes)));
      } catch (error) {
        if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : "Could not load market overview quotes.");
      }
    };
    void loadMarketQuotes();
    const timer = window.setInterval(loadMarketQuotes, 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [groupInstruments, screenerCandidates, status?.upstoxConnected]);

  useEffect(() => {
    if (!status?.upstoxConnected || !activeInstrument) {
      setHistoryLoading(false);
      setCandles([]);
      return;
    }
    const controller = new AbortController();
    setHistoryLoading(true);
    const params = new URLSearchParams({
      instrumentKey: activeInstrument.instrumentKey,
      timeframe,
    });
    void api<{ candles: Candle[] }>(`/api/candles?${params}`, { signal: controller.signal })
      .then(({ candles: loaded }) => {
        setCandles(loaded);
        setPageError("");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setCandles([]);
          setPageError(error instanceof Error ? error.message : "Could not load historical candles.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setHistoryLoading(false);
      });
    return () => controller.abort();
  }, [activeInstrument, timeframe, status?.upstoxConnected]);

  useEffect(() => {
    if (!status?.upstoxConnected || !activeInstrument) {
      setMultiTimeframeCandles({});
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      try {
        const timeframes: Timeframe[] = ["5m", "15m", "1h"];
        const results = await Promise.all(timeframes.map(async (requestedTimeframe) => {
          const params = new URLSearchParams({
            instrumentKey: activeInstrument.instrumentKey,
            timeframe: requestedTimeframe,
          });
          const result = await api<{ candles: Candle[] }>(`/api/candles?${params}`, { signal: controller.signal });
          return [requestedTimeframe, result.candles] as const;
        }));
        if (!controller.signal.aborted) {
          setMultiTimeframeCandles(Object.fromEntries(results) as Partial<Record<Timeframe, Candle[]>>);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setMultiTimeframeCandles({});
          setPageError(error instanceof Error ? `Multi-timeframe history unavailable: ${error.message}` : "Multi-timeframe history unavailable.");
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [activeInstrument, status?.upstoxConnected]);

  useEffect(() => {
    if (!status?.upstoxConnected || !activeInstrument) {
      setFeedStatus("disconnected");
      return;
    }
    let disposed = false;
    let retryDelay = 1000;
    const connect = () => {
      if (disposed) return;
      setFeedStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      socketRef.current = socket;
      socket.onopen = async () => {
        retryDelay = 1000;
        const keys = [...new Set([...groupInstruments.equity.map((item) => item.instrumentKey), activeInstrument.instrumentKey, ...positions.map((position) => position.instrumentKey)])];
        try {
          await Promise.all(keys.map((key) => loadTickModel(key)));
          if (disposed || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ type: "subscribe", keys }));
        } catch (error) {
          setFeedStatus("error");
          setPageError(error instanceof Error ? error.message : "Could not initialize persisted model state.");
          socket.close();
        }
      };
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as StreamMessage;
          if (message.type === "status") {
            setFeedStatus(message.status ?? "connecting");
            return;
          }
          if (message.type === "error") {
            setFeedStatus("error");
            setPageError(message.error ?? "Upstox market feed error.");
            return;
          }
          if (message.type !== "feed") return;
          const currentTs = feedNumber(message.currentTs);
          for (const [instrumentKey, data] of Object.entries(message.feeds ?? {})) {
            const marketFeed = data?.fullFeed?.marketFF;
            const full = marketFeed ?? data?.fullFeed?.indexFF;
            const ltpc = data?.ltpc ?? full?.ltpc;
            const lastPrice = feedNumber(ltpc?.ltp);
            if (lastPrice === null) continue;
            const tradeTs = feedNumber(ltpc?.ltt);
            const tickTime = currentTs !== null
              ? (currentTs > 1e14 ? currentTs / 1e6 : currentTs)
              : tradeTs !== null ? (tradeTs > 1e14 ? tradeTs / 1e6 : tradeTs) : Date.now();
            const tickModel = modelSetRef.current.get(instrumentKey) ?? new LiveTickModels(instrumentKey);
            modelSetRef.current.set(instrumentKey, tickModel);
            const model = tickModel.observe(lastPrice, tickTime);
            scheduleModelSave(instrumentKey, tickModel);
            if (instrumentKey === activeInstrument.instrumentKey) setModelSnapshot(model);
            const previous = instrumentKey === activeInstrument.instrumentKey
              ? quoteRef.current
              : positionQuotesRef.current[instrumentKey] ?? indexQuoteRef.current[instrumentKey];
            const previousClose = feedNumber(ltpc?.cp) ?? previous?.previousClose ?? null;
            const dayOhlc = full?.marketOHLC?.ohlc?.find((item) => item.interval?.toLowerCase() === "1d");
            const nextQuote: Quote = {
              instrumentKey,
              lastPrice,
              previousClose,
              netChange: previousClose === null ? null : lastPrice - previousClose,
              volume: feedNumber(marketFeed?.vtt) ?? feedNumber(dayOhlc?.vol) ?? previous?.volume ?? null,
              openInterest: feedNumber(marketFeed?.oi) ?? previous?.openInterest ?? null,
              previousOpenInterest: previous?.previousOpenInterest ?? null,
              high: feedNumber(dayOhlc?.high) ?? previous?.high ?? null,
              low: feedNumber(dayOhlc?.low) ?? previous?.low ?? null,
              lastTradeTime: tradeTs !== null ? (tradeTs > 1e14 ? tradeTs / 1e6 : tradeTs) : tickTime,
              receivedAt: Date.now(),
            };
            let coordinator = agentCoordinatorsRef.current.get(instrumentKey);
            if (!coordinator) {
              coordinator = new MarketAgentCoordinator();
              agentCoordinatorsRef.current.set(instrumentKey, coordinator);
            }
            const contextCandles = instrumentKey === activeInstrument.instrumentKey ? candlesRef.current : [];
            void coordinator.analyze({
              instrumentKey,
              price: lastPrice,
              time: tickTime,
              candles: [...contextCandles],
              quote: nextQuote,
              model,
            }, (analysis) => {
              agentAnalysesRef.current.set(instrumentKey, analysis);
              if (instrumentKey === activeInstrument.instrumentKey) setAgentAnalysis(analysis);
            });
            if (instrumentKey === activeInstrument.instrumentKey) {
              quoteRef.current = nextQuote;
              setQuote(nextQuote);
              const tickBucket = frameBucket(tickTime, timeframeRef.current);
              setCandles((current) => {
                if (current.length === 0) return current;
                const last = current[current.length - 1];
                const lastBucket = frameBucket(last.time, timeframeRef.current);
                if (tickBucket < lastBucket) return current;
                const updated: Candle = tickBucket === lastBucket
                  ? { ...last, high: Math.max(last.high, lastPrice), low: Math.min(last.low, lastPrice), close: lastPrice, oi: nextQuote.openInterest ?? last.oi }
                  : { time: tickBucket, open: lastPrice, high: lastPrice, low: lastPrice, close: lastPrice, volume: 0, oi: nextQuote.openInterest ?? 0 };
                return tickBucket === lastBucket ? [...current.slice(0, -1), updated] : [...current, updated];
              });
            }
            if (groupInstruments.equity.some((item) => item.instrumentKey === instrumentKey)) {
              setIndexQuotes((current) => ({ ...current, [instrumentKey]: nextQuote }));
            }
            if (positions.some((position) => position.instrumentKey === instrumentKey)) {
              setPositionQuotes((current) => ({ ...current, [instrumentKey]: nextQuote }));
            }
          }
        } catch {
          setFeedStatus("error");
          setPageError("Received an invalid market-feed message.");
        }
      };
      socket.onerror = () => setFeedStatus("error");
      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        if (!disposed) {
          setFeedStatus("disconnected");
          reconnectRef.current = window.setTimeout(connect, retryDelay);
          retryDelay = Math.min(30_000, retryDelay * 2);
        }
      };
    };
    connect();
    return () => {
      disposed = true;
      if (reconnectRef.current !== null) window.clearTimeout(reconnectRef.current);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [activeInstrument, groupInstruments.equity, loadTickModel, positions, scheduleModelSave, status?.upstoxConnected]);

  useEffect(() => {
    if (!showChain || !activeInstrument || !status?.upstoxConnected) return;
    const controller = new AbortController();
    setChainLoading(true);
    setChainUpdatedAt(null);
    setChainError("");
    const params = new URLSearchParams({ instrumentKey: activeInstrument.instrumentKey });
    if (chainExpiry) params.set("expiry", chainExpiry);
    const loadChain = () => api<{ strikes: OptionStrike[]; expiry: string; expiries: string[] }>(`/api/option-chain?${params}`, { signal: controller.signal })
      .then(({ strikes, expiry, expiries }) => {
        setChainRows(strikes);
        setChainUpdatedAt(Date.now());
        setChainExpiries(expiries);
        if (expiry !== chainExpiry) setChainExpiry(expiry);
        setChainError("");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setChainRows([]);
          setChainUpdatedAt(null);
          setChainError(error instanceof Error ? error.message : "Could not load the option chain.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setChainLoading(false);
      });
    void loadChain();
    const timer = window.setInterval(loadChain, 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeInstrument, chainExpiry, showChain, status?.upstoxConnected]);

  useEffect(() => {
    setChainExpiry("");
    setChainExpiries([]);
    setChainRows([]);
    setChainUpdatedAt(null);
  }, [activeInstrument?.instrumentKey]);

  useEffect(() => {
    if (!quote || !activeInstrument || quote.instrumentKey !== activeInstrument.instrumentKey) return;
    const previousTick = previousAutoTickRef.current;
    previousAutoTickRef.current = { instrumentKey: quote.instrumentKey, price: quote.lastPrice };
    if (!automation || !riskConfigured || !dailyGatePass || !riskPlan || quantity < 1
      || !tradeGate.allowed || tradeGate.bias !== "bullish"
      || resistance === null || !previousTick || previousTick.instrumentKey !== quote.instrumentKey
      || previousTick.price >= resistance || quote.lastPrice <= resistance
      || feedStatus !== "connected" || !quoteFresh) return;
    if (positions.some((position) => position.instrumentKey === activeInstrument.instrumentKey)) return;
    setPositions((current) => [...current, {
      instrumentKey: activeInstrument.instrumentKey,
      symbol: activeInstrument.symbol,
      side: "LONG",
      entry: quote.lastPrice,
      stop: riskPlan.stop,
      target: riskPlan.target,
      quantity,
      risk: plannedRisk,
      automatic: true,
      openedAt: Date.now(),
    }]);
    setMessage("Auto paper position opened on a live-price breakout after risk checks. No broker order was sent.");
  }, [activeInstrument, automation, dailyGatePass, feedStatus, plannedRisk, quantity, quote, quoteFresh, resistance, riskConfigured, riskPlan, tradeGate.allowed, tradeGate.bias]);

  useEffect(() => {
    const now = Date.now();
    const exits = positions.flatMap((position) => {
      const positionQuote = [quote?.instrumentKey === position.instrumentKey ? quote : null, positionQuotes[position.instrumentKey]]
        .filter((item): item is Quote => Boolean(item && now - item.receivedAt >= 0 && now - item.receivedAt < 60_000))
        .sort((left, right) => right.receivedAt - left.receivedAt)[0];
      if (!positionQuote) return [];
      if (positionQuote.lastPrice > position.stop && positionQuote.lastPrice < position.target) return [];
      return [{ position, exit: positionQuote.lastPrice, reason: positionQuote.lastPrice <= position.stop ? "stop" as const : "target" as const }];
    });
    if (exits.length === 0) return;
    const exitKeys = new Set(exits.map(({ position }) => position.instrumentKey));
    setPositions((current) => current.filter((position) => !exitKeys.has(position.instrumentKey)));
    setTradeHistory((current) => [...current, ...exits.map(({ position, exit, reason }) => ({
      ...position,
      exit,
      pnl: (exit - position.entry) * position.quantity,
      closedAt: now,
      reason,
    }))].slice(-5000));
    setRealizedLoss((current) => current + exits.reduce((total, { position, exit }) => {
      const pnl = (exit - position.entry) * position.quantity;
      return total + Math.max(0, -pnl);
    }, 0));
    setPositionQuotes((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !exitKeys.has(key))));
    setMessage("Paper position exited using its latest fresh Upstox quote. Real fills may differ.");
  }, [positions, positionQuotes, quote]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 5000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function choosePage(next: Page) {
    setPage(next);
  }

  function switchToSignIn() {
    setAuthMode("signin");
    setAuthStage("token");
    setPhoneConfirmation(null);
    setEmailVerificationPending(false);
    registrationFlowRef.current = false;
    pendingPrimaryAuthRef.current = false;
    pinAuthUidRef.current = "";
    pinAuthIdTokenRef.current = "";
    setLoginError("");
    if (firebaseAuth?.currentUser) void signOut(firebaseAuth);
  }

  async function signInWithGoogle() {
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    setAuthBusy(true);
    pendingPrimaryAuthRef.current = true;
    pinAuthUidRef.current = "";
    pinAuthIdTokenRef.current = "";
    setLoginError("");
    setAuthNotice("");
    try {
      await signInWithPopup(firebaseAuth, new GoogleAuthProvider());
    } catch (error) {
      pendingPrimaryAuthRef.current = false;
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function requestPhoneCode(event: React.FormEvent) {
    event.preventDefault();
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    if (!registrationName.trim()) {
      setLoginError("Enter your name before requesting a registration code.");
      return;
    }
    const parsedPhone = parseEnteredPhone(phoneNumber);
    if (!parsedPhone) {
      setLoginError("Enter a valid phone number. Use + and a country code for numbers outside India.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    try {
      const phone = parsedPhone.number;
      setPhoneNumber(phone);
      registrationFlowRef.current = true;
      const verifier = recaptchaVerifierRef.current
        ?? new RecaptchaVerifier(firebaseAuth, "phone-recaptcha", { size: "invisible" });
      recaptchaVerifierRef.current = verifier;
      const confirmation = await signInWithPhoneNumber(firebaseAuth, phone, verifier);
      setPhoneConfirmation(confirmation);
      setVerificationCode("");
      setEmailVerificationPending(false);
    } catch (error) {
      setLoginError(authErrorMessage(error));
      registrationFlowRef.current = false;
      recaptchaVerifierRef.current?.clear();
      recaptchaVerifierRef.current = null;
    } finally {
      setAuthBusy(false);
    }
  }

  async function confirmPhoneCode(event: React.FormEvent) {
    event.preventDefault();
    if (!phoneConfirmation || !firebaseAuth) return;
    setAuthBusy(true);
    setLoginError("");
    let phoneVerified = false;
    try {
      const credential = await phoneConfirmation.confirm(verificationCode.trim());
      phoneVerified = true;
      setPhoneConfirmation(null);
      setVerificationCode("");
      const name = registrationName.trim();
      await updateProfile(credential.user, { displayName: name });
      const idToken = await credential.user.getIdToken(true);
      const result = await api<{ emailVerificationRequired: boolean }>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          idToken,
          name,
          email: registrationEmail.trim(),
          phoneNumber: parseEnteredPhone(phoneNumber)?.number,
        }),
      });
      if (result.emailVerificationRequired) {
        setEmailVerificationPending(true);
        setAuthNotice("SMS verified. Enter the email code to complete registration.");
      } else {
        registrationFlowRef.current = false;
        await signOut(firebaseAuth);
        setAuthMode("signin");
        setAuthNotice("Registration submitted. You can sign in after an administrator approves your account.");
      }
    } catch (error) {
      if (phoneVerified && registrationEmail.trim()) setEmailVerificationPending(true);
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function continueRegistrationWithoutEmail() {
    const auth = firebaseAuth;
    const user = auth?.currentUser;
    if (!auth || !user) {
      setLoginError("Your registration session expired. Start registration again.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    try {
      await api("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          idToken: await user.getIdToken(true),
          name: registrationName.trim(),
          email: "",
          phoneNumber: parseEnteredPhone(phoneNumber)?.number,
        }),
      });
      registrationFlowRef.current = false;
      setEmailVerificationPending(false);
      await signOut(auth);
      setAuthMode("signin");
      setAuthNotice("Registration submitted without an email. Sign in after administrator approval.");
    } catch (error) {
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function resendRegistrationEmailCode() {
    const auth = firebaseAuth;
    const user = auth?.currentUser;
    if (!auth || !user || !registrationEmail.trim()) {
      setLoginError("A verified phone registration and email address are required.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    try {
      await api("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          idToken: await user.getIdToken(true),
          name: registrationName.trim(),
          email: registrationEmail.trim(),
          phoneNumber: parseEnteredPhone(phoneNumber)?.number,
        }),
      });
      setAuthNotice("A new email verification code was sent.");
    } catch (error) {
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function verifyRegistrationEmail(event: React.FormEvent) {
    event.preventDefault();
    const auth = firebaseAuth;
    const user = auth?.currentUser;
    if (!auth || !user) {
      setLoginError("Your registration session expired. Start registration again.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    try {
      await api("/api/auth/register/email-verify", {
        method: "POST",
        body: JSON.stringify({
          idToken: await user.getIdToken(true),
          code: emailVerificationCode.trim(),
        }),
      });
      registrationFlowRef.current = false;
      setEmailVerificationPending(false);
      setEmailVerificationCode("");
      await signOut(auth);
      setAuthMode("signin");
      setAuthNotice("Registration verified and submitted. Sign-in is available after administrator approval.");
    } catch (error) {
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function requestLoginCode(event?: React.FormEvent) {
    event?.preventDefault();
    const phone = parseEnteredPhone(loginPhoneNumber);
    if (!phone) {
      setLoginError("Enter a valid phone number. Use + and a country code for numbers outside India.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    setAuthNotice("");
    try {
      const result = await api<{ message: string }>("/api/auth/token/request", {
        method: "POST",
        body: JSON.stringify({ phoneNumber: phone.number }),
      });
      setLoginPhoneNumber(phone.number);
      setAuthStage("token");
      setLoginCode("");
      setAuthNotice(result.message);
    } catch (error) {
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function signInWithCode(event: React.FormEvent) {
    event.preventDefault();
    if (!firebaseAuth) return;
    const phone = parseEnteredPhone(loginPhoneNumber);
    if (!phone) {
      setAuthStage("request-token");
      setLoginError("Request a token first to verify your mobile number.");
      return;
    }
    if (!/^\d{4}$/.test(loginCode.trim())) {
      setLoginError("Enter the 4-digit OTP or token.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    setAuthNotice("");
    try {
      const result = await api<{ customToken: string }>("/api/auth/token/verify", {
        method: "POST",
        body: JSON.stringify({ phoneNumber: phone.number, code: loginCode.trim() }),
      });
      pendingPrimaryAuthRef.current = true;
      pinAuthUidRef.current = "";
      pinAuthIdTokenRef.current = "";
      await signInWithCustomToken(firebaseAuth, result.customToken);
      setLoginCode("");
    } catch (error) {
      pendingPrimaryAuthRef.current = false;
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function completePinAuthentication(event: React.FormEvent) {
    event.preventDefault();
    const user = firebaseAuth?.currentUser;
    const uid = pinAuthUidRef.current || user?.uid;
    if (!uid || (!user && !pinAuthIdTokenRef.current)) {
      setAuthStage("token");
      setLoginError("Your sign-in expired. Start again with Google or a 4-digit token.");
      return;
    }
    if (!/^\d{6}$/.test(pinValue) || (pinSetupRequired && pinValue !== pinConfirmation)) {
      setLoginError(pinSetupRequired
        ? "Enter the same 6-digit PIN in both fields."
        : "Enter your 6-digit PIN.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    setAuthNotice("");
    try {
      const idToken = pinAuthIdTokenRef.current || (user ? await user.getIdToken() : "");
      if (!idToken) {
        setAuthStage("token");
        setLoginError("Your sign-in expired. Start again with Google or a 4-digit token.");
        return;
      }
      await api("/api/auth/session", {
        method: "POST",
        body: JSON.stringify({
          idToken,
          pin: pinValue,
          setupPin: pinSetupRequired,
        }),
      });
      pinAuthUidRef.current = "";
      pinAuthIdTokenRef.current = "";
      accountUidRef.current = uid;
      setPinValue("");
      setPinConfirmation("");
      setPinSetupRequired(false);
      setAuthStage("token");
      await refreshStatus();
    } catch (error) {
      setLoginError(authErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  function restartPrimarySignIn() {
    pendingPrimaryAuthRef.current = false;
    pinAuthUidRef.current = "";
    pinAuthIdTokenRef.current = "";
    setPinValue("");
    setPinConfirmation("");
    setAuthStage("token");
    setLoginError("");
    if (firebaseAuth?.currentUser) void signOut(firebaseAuth);
  }

  async function logout() {
    try {
      await flushPaperState();
      await Promise.all([...modelSetRef.current.entries()].map(async ([instrumentKey, model]) => {
        try {
          await saveTickModel(instrumentKey, model);
        } catch (error) {
          setPageError(`Could not persist ${instrumentKey} model state before sign out. ${error instanceof Error ? error.message : ""}`.trim());
        }
      }));
      for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
      modelSaveTimersRef.current.clear();
      accountUidRef.current = "";
      pendingPrimaryAuthRef.current = false;
      pinAuthUidRef.current = "";
      pinAuthIdTokenRef.current = "";
      await api("/api/logout", { method: "POST" });
      if (firebaseAuth) await signOut(firebaseAuth);
      clearAccountState();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Could not sign out.");
    }
  }

  function openPaperPosition() {
    if (!riskConfigured || quantity < 1 || !dailyGatePass || !riskPlan || !price || !activeInstrument
      || !quoteFresh || feedStatus !== "connected") {
      setMessage("Paper order blocked. Confirm live data, candles and all risk limits first.");
      return;
    }
    if (positions.some((position) => position.instrumentKey === activeInstrument.instrumentKey)) {
      setMessage("A paper position for this instrument is already open.");
      return;
    }
    setPositions((current) => [...current, {
      instrumentKey: activeInstrument.instrumentKey,
      symbol: activeInstrument.symbol,
      side: "LONG",
      entry: price,
      stop: riskPlan.stop,
      target: riskPlan.target,
      quantity,
      risk: plannedRisk,
      automatic: false,
      openedAt: Date.now(),
    }]);
    setMessage("Paper position opened from the current Upstox quote. No broker order was sent.");
  }

  function closePosition(position: Position) {
    const now = Date.now();
    const closeQuote = [quote?.instrumentKey === position.instrumentKey ? quote : null, positionQuotes[position.instrumentKey]]
      .filter((item): item is Quote => Boolean(item && now - item.receivedAt >= 0 && now - item.receivedAt < 60_000))
      .sort((left, right) => right.receivedAt - left.receivedAt)[0];
    if (!closeQuote) {
      setMessage("Manual close blocked: waiting for a fresh quote for this exact position. The position remains open.");
      return;
    }
    const closingPrice = closeQuote.lastPrice;
    const pnl = (closingPrice - position.entry) * position.quantity;
    setRealizedLoss((current) => current + Math.max(0, -pnl));
    setTradeHistory((current) => [...current, { ...position, exit: closingPrice, pnl, closedAt: Date.now(), reason: "manual" as const }].slice(-5000));
    setPositions((current) => current.filter((item) => item.instrumentKey !== position.instrumentKey));
    setPositionQuotes((current) => { const next = { ...current }; delete next[position.instrumentKey]; return next; });
    setMessage(`Paper ${position.symbol} position closed at ${fmtPrice(closingPrice)} using a fresh quote.`);
  }

  if (statusLoading && status === null) {
    return <GatePage title="Connecting to Chayas" detail="Checking private workspace configuration…" />;
  }
  if (!status?.appReady) {
    return <GatePage title="Workspace setup required" detail={status?.error ?? pageError ?? "Configure the server environment before continuing."} />;
  }
  if (!status.authenticated) {
    const pinStage = authStage === "pin";
    const tokenRequestStage = authStage === "request-token";
    return (
      <div className="auth-page">
        <section className="auth-card">
          <div className="brand auth-brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div>
          {!pinStage && !tokenRequestStage && <div className="auth-mode" role="tablist" aria-label="Account action">
            <button type="button" role="tab" aria-selected={authMode === "signin"} className={authMode === "signin" ? "active" : ""} onClick={switchToSignIn}>Sign in</button>
            <button type="button" role="tab" aria-selected={authMode === "signup"} className={authMode === "signup" ? "active" : ""} onClick={() => { setAuthMode("signup"); setAuthStage("token"); setLoginError(""); }}>Register</button>
          </div>}
          <h1>{pinStage
            ? isAdminPin ? "Admin access code" : pinSetupRequired ? "Set your PIN" : "Verify your PIN"
            : tokenRequestStage ? "Request a login token"
              : emailVerificationPending ? "Verify your email"
                : phoneConfirmation ? "Verify your phone"
                  : authMode === "signup" ? "Create your account" : "Enter OTP/Token"}</h1>
          <p>{emailVerificationPending
            ? `Enter the 6-digit code sent to ${registrationEmail}. Registration remains pending until an administrator approves it.`
            : phoneConfirmation
              ? `Enter the SMS verification code sent to ${phoneNumber}.`
              : pinStage
                ? isAdminPin
                  ? "Your administrator sign-in is verified. Enter your 6-digit Admin access code to continue."
                  : pinSetupRequired
                    ? "Your Google or token sign-in is verified. Set a 6-digit PIN to finish signing in."
                    : "Your Google or token sign-in is verified. Enter your 6-digit PIN to continue."
                : tokenRequestStage
                  ? "Enter your mobile number and we will send a 4-digit login token."
                  : authMode === "signup"
                    ? "Verify your mobile number to request access. Email is optional; when supplied, it must also be verified."
                    : "Enter your 4-digit SMS token or today's token. Google sign-in is also available."}</p>
          {!firebaseAuth && <div className="auth-error" role="alert">{pageError || "Firebase authentication configuration is missing or still loading. Configure the Firebase environment values and refresh."}</div>}
          {loginError && <div className="auth-error" role="alert">{loginError}</div>}
          {authNotice && <div className="auth-success" role="status">{authNotice}</div>}
          {pinStage ? (
            <>
              <form onSubmit={(event) => void completePinAuthentication(event)}>
                <label>{isAdminPin ? "Admin access code" : pinSetupRequired ? "Create 6-digit PIN" : "6-digit PIN"}
                  <input type="password" inputMode="numeric" autoComplete={pinSetupRequired ? "new-password" : "current-password"} value={pinValue} onChange={(event) => setPinValue(event.target.value.replace(/\D/g, "").slice(0, 6))} required minLength={6} maxLength={6} />
                </label>
                {pinSetupRequired && <label>Confirm PIN
                  <input type="password" inputMode="numeric" autoComplete="new-password" value={pinConfirmation} onChange={(event) => setPinConfirmation(event.target.value.replace(/\D/g, "").slice(0, 6))} required minLength={6} maxLength={6} />
                </label>}
                <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Verifying…" : pinSetupRequired ? "Set PIN and continue" : "Verify PIN and continue"}</button>
              </form>
              <button className="auth-link" type="button" onClick={restartPrimarySignIn} disabled={authBusy}>Use a different sign-in method</button>
            </>
          ) : emailVerificationPending ? (
            <form onSubmit={(event) => void verifyRegistrationEmail(event)}>
              <label>Email verification code<input inputMode="numeric" autoComplete="one-time-code" value={emailVerificationCode} onChange={(event) => setEmailVerificationCode(event.target.value.replace(/\D/g, "").slice(0, 6))} required minLength={6} maxLength={6} /></label>
              <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Verifying…" : "Verify email and register"}</button>
              <button className="auth-link" type="button" onClick={() => void resendRegistrationEmailCode()} disabled={authBusy}>Resend email code</button>
              <button className="auth-link" type="button" onClick={() => void continueRegistrationWithoutEmail()} disabled={authBusy}>Continue with phone only</button>
            </form>
          ) : phoneConfirmation ? (
            <form onSubmit={(event) => void confirmPhoneCode(event)}>
              <label>SMS verification code<input inputMode="numeric" autoComplete="one-time-code" value={verificationCode} onChange={(event) => setVerificationCode(event.target.value.replace(/\D/g, "").slice(0, 8))} required minLength={4} maxLength={8} /></label>
              <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Verifying…" : "Verify and register"}</button>
              <button className="auth-link" type="button" onClick={() => { setPhoneConfirmation(null); setVerificationCode(""); registrationFlowRef.current = false; }}>Use a different number</button>
            </form>
          ) : authMode === "signup" ? (
            <form onSubmit={(event) => void requestPhoneCode(event)}>
              <label>Full name<input autoComplete="name" value={registrationName} onChange={(event) => setRegistrationName(event.target.value)} required maxLength={80} /></label>
              <label>Email (optional)<input type="email" autoComplete="email" placeholder="name@example.com" value={registrationEmail} onChange={(event) => setRegistrationEmail(event.target.value)} maxLength={254} /></label>
              <small className="phone-region">A verified email can also be used for Google sign-in.</small>
              <label>Mobile number<input type="tel" autoComplete="tel" inputMode="tel" placeholder="+919876543210" value={phoneNumber} onChange={(event) => setPhoneNumber(sanitizePhoneInput(event.target.value))} required /></label>
              <small className="phone-region">{detectedPhoneRegion(phoneNumber)}</small>
              <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Sending code…" : "Send SMS verification code"}</button>
              <small className="auth-footnote">Enter digits for Indian numbers, or include +country code for other regions. New accounts require admin approval after OTP verification.</small>
            </form>
          ) : tokenRequestStage ? (
            <form onSubmit={(event) => void requestLoginCode(event)}>
              <label>Mobile number<input type="tel" autoComplete="tel" inputMode="tel" placeholder="+919876543210" value={loginPhoneNumber} onChange={(event) => setLoginPhoneNumber(sanitizePhoneInput(event.target.value))} required /></label>
              <small className="phone-region">{detectedPhoneRegion(loginPhoneNumber)}</small>
              <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Sending…" : "Send"}</button>
              <button className="auth-link" type="button" onClick={() => { setAuthStage("token"); setLoginError(""); }}>Back to sign in</button>
            </form>
          ) : (
            <>
              <form className="google-signin-form" onSubmit={(event) => { event.preventDefault(); void signInWithGoogle(); }}>
                <button className="google-button" type="submit" disabled={authBusy || !firebaseAuth}><span aria-hidden="true">G</span>{authBusy ? "Connecting…" : "Continue with Google"}</button>
              </form>
              <div className="auth-divider"><span>or enter a mobile token</span></div>
              <form onSubmit={(event) => void signInWithCode(event)}>
                <label>Enter 4-digit OTP/Token<input inputMode="numeric" autoComplete="one-time-code" value={loginCode} onChange={(event) => setLoginCode(event.target.value.replace(/\D/g, "").slice(0, 4))} required minLength={4} maxLength={4} /></label>
                <div className="auth-actions">
                  <button className="secondary-button full-button" type="button" onClick={() => { setAuthStage("request-token"); setLoginError(""); setAuthNotice(""); }} disabled={authBusy || !firebaseAuth}>Request Token</button>
                  <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth}>{authBusy ? "Verifying…" : "Login"}</button>
                </div>
              </form>
              <small className="auth-footnote">A 6-digit PIN is required after Google or token sign-in. Requested tokens expire in 10 minutes; daily tokens expire at midnight IST.</small>
            </>
          )}
          <div id="phone-recaptcha" />
          {authMode === "signup" && !phoneConfirmation && !emailVerificationPending && <small className="auth-footnote">Phone authentication uses Firebase SMS verification and reCAPTCHA. SMS quotas and charges may apply.</small>}
        </section>
      </div>
    );
  }

  const currentPageTitle = page === "home" ? "Overview" : page === "equity" ? "Equity Indices" : page === "stocks" ? "Stocks" : "Commodities";
  const liveBadge = status.upstoxConnected && feedStatus === "connected" ? "LIVE · UPSTOX" : status.upstoxConnected ? "UPSTOX · CONNECTING" : "NOT CONNECTED";
  const canOpenOptions = true;
  const canBacktestOptions = currentGroup !== "commodity";

  return (
    <div className={`app-shell ${sunlightMode ? "sunlight-mode" : ""}`}>

      <aside className="sidebar">
        <div className="brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div>
        <div className="side-label">WORKSPACE</div>
        <nav className="main-nav" aria-label="Main navigation">
          <NavButton active={page === "home"} icon="⌂" label="Home" onClick={() => choosePage("home")} />
          <NavButton active={page === "equity"} icon="◫" label="Equity" onClick={() => choosePage("equity")} />
          <NavButton active={page === "stocks"} icon="▤" label="Stocks" onClick={() => choosePage("stocks")} />
          <NavButton active={page === "commodity"} icon="◇" label="Commodity" onClick={() => choosePage("commodity")} />
        </nav>
        <div className="sidebar-spacer" />
        <div className="account-mini">
          <div className="avatar">{(status.profile?.user_name ?? status.user?.displayName ?? status.user?.email ?? "A").slice(0, 1).toUpperCase()}</div><div><b>{status.profile?.user_name ?? status.user?.displayName ?? status.user?.email ?? "Account"}</b><small>{status.upstoxConnected ? "Upstox connected" : "Upstox disconnected"}</small></div><span className={`status-dot ${status.upstoxConnected ? "online" : ""}`} />
        </div>
        <button className="sidebar-logout" onClick={() => void logout()}>Sign out</button>
        <div className="sidebar-foot">Live provider data · Paper only</div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="breadcrumb"><span>Workspace</span><b>/</b><strong>{currentPageTitle}</strong></div>
          <div className="top-actions">
            <button className="sunlight-toggle" type="button" aria-pressed={sunlightMode} onClick={() => setSunlightMode((current) => !current)}>{sunlightMode ? "Standard view" : "Sunlight view"}</button>
            <span className={`feed-pill ${feedStatus === "connected" ? "feed-live" : ""}`}><i /> {liveBadge}</span>
            <span className="market-time">{new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date())} IST</span>
            <button className="connect-button" onClick={() => setShowConnect(true)}>{status.upstoxConnected ? "Account details" : "Connect Upstox"} <span>↗</span></button>
          </div>
        </header>

        <div className="notice"><span>ⓘ</span><div><b>Real provider data only.</b> Missing quotes, candles, option chain or constituents remain unavailable; this app does not fill gaps with sample data. Paper trading only.</div><button onClick={() => setShowConnect(true)}>Connection</button></div>
        {pageError && <div className="page-error" role="alert">{pageError}<button onClick={() => setPageError("")} aria-label="Dismiss error">×</button></div>}

        {page === "home" ? (
          <HomePage
            status={status}
            positions={positions}
            instruments={groupInstruments.equity}
            quotes={indexQuotes}
            onConnect={() => setShowConnect(true)}
            onNavigate={choosePage}
            onRefreshStatus={() => void refreshStatus()}
          />
        ) : (
          <div className="content">
            <div className="page-heading">
              <div><div className="eyebrow">{page === "equity" ? "UPSTOX · INDEX DATA" : page === "stocks" ? "UPSTOX · NSE F&amp;O · TOTAL OI RANKING" : "UPSTOX · MCX FUTURES + OPTIONS"}</div><h1>{currentPageTitle}</h1><p>Live quotes and historical candles from your authorized Upstox account.</p></div>
              <div className="heading-actions">
                <button className="secondary-button" disabled={!canOpenOptions || !status.upstoxConnected || !activeInstrument} aria-label="Open real-time option chain" onClick={() => setShowChain(true)}>▦ <span>Option chain</span></button>
                <button className="secondary-button" onClick={() => setShowBacktest((current) => !current)}>◷ <span>Backtest</span></button>
                <button className="secondary-button" disabled={!canBacktestOptions || !status.upstoxConnected || !activeInstrument} onClick={() => setShowOptionBacktest((current) => !current)}>⌁ <span>CE/PE test</span></button>
                <button className="secondary-button" onClick={() => void refreshStatus()}>↻ <span>Refresh</span></button>
              </div>
            </div>

            {showBacktest && <BacktestingPanel instrumentKey={activeInstrument?.instrumentKey ?? ""} symbol={activeInstrument?.symbol ?? "No instrument selected"} connected={Boolean(status.upstoxConnected)} defaultTimeframe={timeframe} onClose={() => setShowBacktest(false)} />}
            {showOptionBacktest && <OptionBacktestingPanel instrumentKey={activeInstrument?.instrumentKey ?? ""} symbol={activeInstrument?.symbol ?? "No instrument selected"} connected={Boolean(status.upstoxConnected && canBacktestOptions)} defaultTimeframe={timeframe} onClose={() => setShowOptionBacktest(false)} />}

            {page === "stocks" && <section className="panel bottom-panel">
              <div className="panel-head">
                <div><h3>NSE F&amp;O stock scan</h3><span className="panel-subtitle">Ranks eligible NSE F&amp;O stocks using 70% combined nearest-expiry CE + PE OI strength and 30% absolute daily price movement.</span></div>
                <button className="secondary-button" disabled={!status.upstoxConnected || screenerLoading} onClick={() => void runStockScreener()}>{screenerLoading ? "Scanning…" : "Run market scan"}</button>
              </div>
              <p className="microcopy">Composite score: 70% OI strength + 30% absolute daily % move. Rising and falling stocks both count as movers; the signed daily change is shown separately. OI/PCR are positioning context, not directional proof.</p>
              {screenerError && <div className="auth-error" role="alert">{screenerError}</div>}
              {screenerCandidates.length > 0 && <>
                <div className="panel-subtitle">Scanned {screenerScanned} eligible NSE F&amp;O stocks · nearest expiry · ranked by 70% OI / 30% daily move{marketDataUpdatedAt ? ` · ${formatTime(marketDataUpdatedAt)} IST` : ""}</div>
                <div className="position-list">{screenerCandidates.map((item) => <button className="position-row" key={item.instrumentKey} onClick={() => { setSelectedKey(item.instrumentKey); setSearch(item.symbol); }} type="button">
                  <b>{item.symbol}</b><span>{item.name}</span>
                  <span className={item.changePercent !== null && item.changePercent >= 0 ? "positive" : "negative"}>{item.changePercent === null ? "—" : `${item.changePercent >= 0 ? "+" : ""}${item.changePercent.toFixed(2)}%`}</span>
                  <span>Vol {item.volume === null ? "—" : fmtCompact(item.volume)}</span>
                  <span>PCR {item.pcr === null ? "—" : item.pcr.toFixed(2)}</span>
                  <span>Call OI {item.callOi === null ? "—" : fmtCompact(item.callOi)}</span><span>Total OI {fmtCompact(item.totalOi)}</span>
                  <span>Put OI {item.putOi === null ? "—" : fmtCompact(item.putOi)}</span><span>Rank score {Number(item.combinedScore ?? 0).toFixed(1)} · OI {item.oiStrengthScore ?? 0} / Move {item.dailyMoveScore ?? "n/a"}</span>
                  <span>Max CE/PE {item.maxCallOiStrike ?? "—"} / {item.maxPutOiStrike ?? "—"}</span>
                </button>)}</div>
              </>}
              {!screenerLoading && screenerCandidates.length === 0 && !screenerError && <div className="empty-positions">No option-chain OI data is available for eligible NSE F&amp;O stocks right now.</div>}
            </section>}

            <section className="instrument-strip" aria-label="Instruments">
              {page === "stocks" && <label className="instrument-search"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search Indian stocks" aria-label="Search Indian stocks" /></label>}
              {filteredInstruments.map((item) => <InstrumentCard key={item.instrumentKey} item={item} active={selectedKey === item.instrumentKey} onClick={() => setSelectedKey(item.instrumentKey)} quote={quote?.instrumentKey === item.instrumentKey ? quote : indexQuotes[item.instrumentKey] ?? null} />)}
              {catalogLoading && <span className="empty-search">Loading Upstox instruments…</span>}
              {!catalogLoading && filteredInstruments.length === 0 && <span className="empty-search">{page === "stocks" && search.trim().length < 2 ? "Enter at least 2 letters to search the current instrument master." : "No matching instruments returned by Upstox."}</span>}
            </section>

            <section className="instrument-summary">
              <div className="instrument-title">
                <div className="symbol-badge">{activeInstrument?.symbol.slice(0, 2) ?? "—"}</div>
                <div><h2>{activeInstrument?.name ?? "Select an instrument"}</h2><span>{activeInstrument?.symbol ?? "—"} <i className="bullet" /> {activeInstrument?.exchange ?? "—"}</span></div>
              </div>
              <div className="quote">
                <strong>{quote ? `₹${fmtPrice(quote.lastPrice)}` : "—"}</strong>
                <span className={quoteChange === null ? "muted" : quoteChange >= 0 ? "positive" : "negative"}>
                  {quoteChange === null ? "Quote unavailable" : `${quoteChange >= 0 ? "▲" : "▼"} ₹${fmtPrice(Math.abs(quoteChange))} (${changePercent?.toFixed(2) ?? "—"}%)`}
                </span>
              </div>
              <div className="quote-stats">
                <Stat label="DAY HIGH" value={quote?.high === null || quote?.high === undefined ? "—" : `₹${fmtPrice(quote.high)}`} />
                <Stat label="DAY LOW" value={quote?.low === null || quote?.low === undefined ? "—" : `₹${fmtPrice(quote.low)}`} />
                <Stat label="OPEN INTEREST Δ" value={quote?.openInterest !== null && quote?.openInterest !== undefined && quote.previousOpenInterest !== null ? fmtCompact(quote.openInterest - quote.previousOpenInterest) : "—"} />
                <Stat label="VOLUME" value={quote?.volume === null || quote?.volume === undefined ? "—" : fmtCompact(quote.volume)} />
              </div>
            </section>

            <div className="dashboard-grid">
              <section className="panel chart-panel">
                <div className="panel-head"><div><h3>Price action</h3><span className="panel-subtitle">Upstox candles · tick-updated when streaming is active <i className={`pulse-dot ${feedStatus === "connected" ? "pulse-live" : ""}`} /> {feedStatus}</span></div><div className="timeframes">{timeframes.map((frame) => <button key={frame} className={timeframe === frame ? "active" : ""} onClick={() => setTimeframe(frame)}>{frame}</button>)}</div></div>
                {historyLoading ? <div className="chart-empty">Loading historical candles from Upstox…</div> : candles.length > 0 ? <PriceChart candles={candles} timeframe={timeframe} smartMoney={smartMoney} /> : <div className="chart-empty">{status.upstoxConnected ? "No historical candles are available for this instrument and timeframe." : "Connect Upstox to load real historical candles."}</div>}
                <div className="chart-legend"><span><i className="legend-green" /> Bullish</span><span><i className="legend-red" /> Bearish</span><span><i className="legend-line support" /> Observed low</span><span><i className="legend-line smc-zone" /> Smart-money zones / events</span><span className="chart-period">{timeframe} · {candles.length} provider candles</span></div>
              </section>
              <section className="panel signal-panel">
                <div className="panel-head"><div><h3>Setup monitor</h3><span className="panel-subtitle">Market measurements only · no guaranteed predictions</span></div><span className="tag-neutral">ANALYSIS</span></div>
                <div className="signal-empty"><div className="signal-icon">⌁</div><b>{candles.length >= 3 && quote ? "Price and risk levels available" : "Waiting for validated data"}</b><span>Levels are calculated from Upstox candles. They are not a recommendation or a prediction of target achievement.</span></div>
                <div className="signal-metrics">
                  <Metric label="OBSERVED SUPPORT" value={support === null ? "—" : `₹${fmtPrice(support)}`} />
                  <Metric label="RECENT RESISTANCE" value={resistance === null ? "—" : `₹${fmtPrice(resistance)}`} />
                  <Metric label="RISK / REWARD PLAN" value={riskPlan ? "1 : 3" : "—"} />
                  <Metric label="OPTIONS GREEKS" value="Option chain only" muted />
                </div>
                <MarketAgentsPanel analysis={agentAnalysis} />
                <LiveModelSummary snapshot={modelSnapshot} persistenceStatus={modelStorageStatus} />
                <div className="analysis-tags"><span>Provider OHLC</span><span>OI when supplied</span><span>Real-time ticks</span></div>
                <p className="microcopy">Analysis workers run independently on each live update and share the same observed market context with the coordinator. Model checkpoints and a bounded sample of labeled tick features are stored in Firestore for this account; these models remain experimental and never place orders.</p>
              </section>
            </div>

            <GeminiAssistant
              context={{
                instrument: activeInstrument ? { name: activeInstrument.name, symbol: activeInstrument.symbol, exchange: activeInstrument.exchange } : null,
                feedStatus,
                timeframe,
                quote: quote ? {
                  lastPrice: quote.lastPrice,
                  previousClose: quote.previousClose,
                  netChange: quote.netChange,
                  volume: quote.volume,
                  high: quote.high,
                  low: quote.low,
                  receivedAt: quote.receivedAt,
                } : null,
                candles: candles.slice(-12).map((candle) => ({
                  time: candle.time,
                  open: candle.open,
                  high: candle.high,
                  low: candle.low,
                  close: candle.close,
                  volume: candle.volume,
                })),
                support,
                resistance,
                agents: agentAnalysis,
                model: modelSnapshot,
              }}
            />

            <div className="lower-grid">
              <section className="panel risk-panel">
                <div className="panel-head"><div><h3>Paper trading</h3><span className="panel-subtitle">Simulated positions use current Upstox quotes only</span></div><span className="paper-pill"><i /> PAPER ONLY</span></div>
                <div className="risk-fields">
                  <label>Max risk / trade <div className="input-wrap"><span>₹</span><input inputMode="numeric" placeholder="Set limit" value={riskLimit} onChange={(event) => setRiskLimit(event.target.value.replace(/[^\d.]/g, ""))} /></div></label>
                  <label>Max daily loss <div className="input-wrap"><span>₹</span><input inputMode="numeric" placeholder="Set limit" value={dailyLimit} onChange={(event) => setDailyLimit(event.target.value.replace(/[^\d.]/g, ""))} /></div></label>
                </div>
                <div className="plan-row"><span>Entry <b>{riskPlan ? `₹${fmtPrice(riskPlan.entry)}` : "—"}</b></span><span>Stop <b className="negative">{riskPlan ? `₹${fmtPrice(riskPlan.stop)}` : "—"}</b></span><span>Target <b className="positive">{riskPlan ? `₹${fmtPrice(riskPlan.target)}` : "—"}</b></span></div>
                <div className="gate-row"><span className={`gate-icon ${quantity > 0 && dailyGatePass ? "pass" : ""}`}>{quantity > 0 && dailyGatePass ? "✓" : "!"}</span><span>Position sizing · daily budget</span><b>{quantity > 0 && dailyGatePass ? `${quantity} units` : "Blocked — check gates"}</b></div>
                <div className="paper-actions"><button className="primary-button" disabled={positions.some((position) => position.instrumentKey === selectedKey)} onClick={openPaperPosition}>Open paper position <span>→</span></button><label className="toggle-control"><input aria-label="Enable auto paper breakout strategy" type="checkbox" checked={automation} onChange={(event) => setAutomation(event.target.checked)} /><span className="toggle" /><span>Auto paper breakout</span></label></div>
                <p className="microcopy">Auto paper opens only when live price is above the prior-candle high and risk gates pass. It is a basic simulation, not a validated strategy; broker orders are disabled.</p>
              </section>
              <section className="panel gates-panel">
                <div className="panel-head"><div><h3>Pre-trade gates</h3><span className="panel-subtitle">Fail-closed checks for paper entries</span></div><span className="blocked-count">{gates.filter((gate) => gate.pass).length} / {gates.length} ready</span></div>
                <div className="gate-list">{gates.map((gate) => <div className="gate-item" key={gate.label}><span className={`gate-check ${gate.pass ? "pass" : ""}`}>{gate.pass ? "✓" : "×"}</span><span><b>{gate.label}</b><small>{gate.note}</small></span><em className={gate.pass ? "pass-text" : ""}>{gate.pass ? "PASS" : "BLOCK"}</em></div>)}</div>
                <button className="text-button" onClick={() => setShowConnect(true)}>Live order placement is not available <span>↗</span></button>
              </section>
            </div>

            <section className="panel bottom-panel">
              <div className="panel-head"><div><h3>Index constituents &amp; heatmap</h3><span className="panel-subtitle">Not supplied by the selected Upstox quote API; no fabricated constituent data is shown.</span></div><span className="tag-neutral">UNAVAILABLE</span></div>
            </section>

            <section className="panel positions-panel">
              <div className="panel-head"><div><h3>Open paper positions</h3><span className="panel-subtitle">Local browser session · simulated only · not sent to Upstox</span></div><span className="position-count">{positions.length} OPEN</span></div>
              {positions.length === 0 ? <div className="empty-positions">No open positions. A fresh quote, historical candles and passing risk limits are required.</div> : <div className="position-list">{positions.map((position) => <div className="position-row" key={position.instrumentKey}><b>{position.symbol}</b><span className="tag-neutral">LONG · {position.automatic ? "AUTO" : "MANUAL"}</span><span>{position.quantity} units</span><span>Entry ₹{fmtPrice(position.entry)}</span><span>Stop ₹{fmtPrice(position.stop)}</span><span>Target ₹{fmtPrice(position.target)}</span><span>{formatTime(position.openedAt)} IST</span><button onClick={() => closePosition(position)}>Close</button></div>)}</div>}
            </section>
            <section className="panel bottom-panel">
              <div className="panel-head"><div><h3>Paper trade history</h3><span className="panel-subtitle">Saved reports · newest first · retained across daily resets</span></div><span className="tag-neutral">{tradeHistory.length} CLOSED</span></div>
              {tradeHistory.length === 0 ? <div className="empty-positions">Closed paper trades will appear here for historical analysis.</div> : <div className="position-list">{[...tradeHistory].reverse().slice(0, 100).map((trade) => <div className="position-row" key={trade.instrumentKey + "-" + trade.closedAt}><b>{trade.symbol}</b><span className="tag-neutral">{trade.reason.toUpperCase()}</span><span>{trade.quantity} units</span><span>Entry ₹{fmtPrice(trade.entry)}</span><span>Exit ₹{fmtPrice(trade.exit)}</span><span className={trade.pnl >= 0 ? "positive" : "negative"}>P&amp;L ₹{fmtPrice(trade.pnl)}</span><span>{formatTime(trade.closedAt)} IST</span></div>)}</div>}
            </section>
          </div>
        )}
        <footer className="footer"><span>Chayas · Upstox market data</span><span>Paper simulation only · Not investment advice</span></footer>
      </main>
      {showChain && activeInstrument && <OptionChainModal instrument={activeInstrument} analysis={agentAnalysis} tradeGateAllowed={tradeGate.allowed && multiTimeframe.allowed} tradeGateBias={tradeGate.bias} underlyingQuoteReceivedAt={quote?.receivedAt ?? null} chainUpdatedAt={chainUpdatedAt} price={price} rows={chainRows} expiries={chainExpiries} loading={chainLoading} error={chainError} expiry={chainExpiry} onExpiryChange={setChainExpiry} onClose={() => setShowChain(false)} />}
      {showConnect && <ConnectModal status={status} onClose={() => setShowConnect(false)} onConnect={() => { window.location.href = "/api/auth/upstox"; }} />}
      {message && <div className="toast" role="status">{message}</div>}
    </div>
  );
}

function GatePage({ title, detail }: { title: string; detail: string }) {
  return <div className="auth-page"><section className="auth-card"><div className="brand auth-brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div><h1>{title}</h1><p>{detail}</p></section></div>;
}

function NavButton({ active, icon, label, onClick }: { active: boolean; icon: string; label: string; onClick: () => void }) {
  return <button className={`nav-button ${active ? "active" : ""}`} onClick={onClick}><span>{icon}</span>{label}{active && <i />}</button>;
}

function InstrumentCard({ item, active, onClick, quote }: { item: Instrument; active: boolean; onClick: () => void; quote: Quote | null }) {
  return <button className={`instrument-card ${active ? "active" : ""}`} onClick={onClick}><span><b>{item.symbol}</b><small>{item.name}</small></span><strong className={quote?.netChange === null || quote?.netChange === undefined ? "muted" : quote.netChange >= 0 ? "positive" : "negative"}>{quote ? `${quote.netChange !== null && quote.netChange >= 0 ? "+" : ""}${quote.netChange === null ? "—" : quote.netChange.toFixed(2)}` : "—"}</strong></button>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><span>{label}</span><b>{value}</b></div>;
}

function Metric({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return <div className="metric"><span>{label}</span><b className={muted ? "muted" : ""}>{value}</b></div>;
}

function MarketAgentsPanel({ analysis }: { analysis: AgentAnalysis | null }) {
  const consensus = analysis?.consensus;
  return <section className="agent-panel" aria-label="Live market analysis agents">
    <div className="agent-panel-heading">
      <b>Live analysis agents</b>
      <span>{analysis ? `${analysis.agents.length}/8 agents · ${formatTime(analysis.updatedAt)} IST` : "Waiting for a live tick"}</span>
    </div>
    <div className="agent-consensus">
      <span className={`agent-bias ${consensus?.bias ?? "neutral"}`}>{consensus?.status === "warming" ? "WARMING" : (consensus?.bias ?? "neutral").toUpperCase()}</span>
      <div><b>Coordinator</b><small>{consensus?.detail ?? "Independent agents will publish findings after the next live update."}</small></div>
    </div>
    <div className="agent-findings">
      {(analysis?.agents ?? []).map((agent) => (
        <div className="agent-finding" key={agent.id}>
          <span className={`agent-status ${agent.status}`} />
          <div><b>{agent.name}</b><small><span className="agent-task">{agent.task}.</span> {agent.detail}</small></div>
          <span className={`agent-bias ${agent.bias}`}>{agent.status === "unavailable" ? "N/A" : agent.bias.toUpperCase()}</span>
        </div>
      ))}
      {!analysis?.agents.length && <small className="agent-waiting">Agent tasks: candle trend · price structure · volume · technical indicators · order blocks · liquidity sweeps · displacement · IFVG · IRL FVG · MSS · BOS · provider OI · model comparison · data quality.</small>}
    </div>
    <small className="model-disclaimer">Agents report measurements and disagreement. Consensus is not a trade signal or a guarantee.</small>
  </section>;
}

function LiveModelSummary({
  snapshot,
  persistenceStatus,
}: {
  snapshot: LiveTickModelSnapshot | null;
  persistenceStatus: "loading" | "ready" | "unavailable";
}) {
  const ready = (probability: number | null | undefined) => probability === null || probability === undefined
    ? "Warming up"
    : `${(probability * 100).toFixed(1)}%`;
  const accuracy = (value: number | null | undefined) => value === null || value === undefined
    ? "—"
    : `${(value * 100).toFixed(1)}%`;
  const labeled = snapshot?.labeledSamples ?? 0;
  const storageText = persistenceStatus === "ready"
    ? "Firestore checkpoint ready"
    : persistenceStatus === "unavailable"
      ? "Firestore unavailable · session-only training"
      : "Loading saved checkpoint";
  return <section className="live-models" aria-label="Experimental models trained from live ticks">
    <div className="live-models-heading"><b>Live-tick models</b><span>{labeled}/100 labels · {snapshot?.horizonSeconds ?? 5}s horizon</span></div>
    <div className="live-model-grid">
      <div className="live-model-card"><span>Neural network · 4→8→1</span><b>{ready(snapshot?.neuralUpProbability)}</b><small>Up probability · rolling hit rate {accuracy(snapshot?.neuralRollingAccuracy)}</small></div>
      <div className="live-model-card"><span>Logistic baseline</span><b>{ready(snapshot?.logisticUpProbability)}</b><small>Up probability · rolling hit rate {accuracy(snapshot?.logisticRollingAccuracy)}</small></div>
    </div>
    <small className="model-disclaimer">{storageText} · {snapshot?.observedTicks ?? 0} live ticks observed. Online fit, not a holdout backtest.</small>
  </section>;
}

function OptionLegCell({ leg, format }: { leg: OptionLeg | null; format: (value: number | null, compact?: boolean) => string }) {
  if (!leg) return <span>—</span>;
  return <span className="chain-option-value">
    {leg.ltp === null ? "—" : `₹${format(leg.ltp)}`}
    <small>Δ {format(leg.delta)} · Γ {format(leg.gamma)} · Θ {format(leg.theta)} · ν {format(leg.vega)}</small>
    <small>Bid {format(leg.bid)} / Ask {format(leg.ask)} · IV {format(leg.iv)}</small>
  </span>;
}

function PriceChart({ candles, timeframe, smartMoney }: { candles: Candle[]; timeframe: Timeframe; smartMoney: SmartMoneySnapshot }) {
  const width = 840;
  const height = 265;
  const top = 14;
  const bottom = 216;
  const min = Math.min(...candles.map((candle) => candle.low));
  const max = Math.max(...candles.map((candle) => candle.high));
  const range = max - min || 1;
  const y = (value: number) => bottom - ((value - min) / range) * (bottom - top);
  const candleWidth = Math.max(2, Math.min(7, 780 / candles.length - 2));
  const gap = (width - 30) / candles.length;
  const maxVolume = Math.max(1, ...candles.map((candle) => candle.volume));
  return <div className="chart-wrap"><svg className="price-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Upstox ${timeframe} candlestick chart`}>
    {[0, 1, 2, 3].map((line) => <g key={line}><line x1="0" x2={width} y1={top + line * 62} y2={top + line * 62} stroke="#202a36" strokeDasharray="3 5" /><text x={width - 2} y={top + line * 62 - 5} textAnchor="end">{fmtPrice(max - range * line / 3)}</text></g>)}
    {candles.map((candle, index) => {
      const x = 12 + index * gap;
      const bullish = candle.close >= candle.open;
      const color = bullish ? "#087443" : "#b42318";
      const candleY = Math.min(y(candle.open), y(candle.close));
      const candleHeight = Math.max(2, Math.abs(y(candle.open) - y(candle.close)));
      const volumeHeight = (candle.volume / maxVolume) * 27;
      return <g key={`${candle.time}-${index}`}><line x1={x + candleWidth / 2} x2={x + candleWidth / 2} y1={y(candle.high)} y2={y(candle.low)} stroke={color} strokeWidth="1.25" /><rect x={x} y={candleY} width={candleWidth} height={candleHeight} fill={color} rx="1" /><rect x={x} y={233 - volumeHeight} width={candleWidth} height={volumeHeight} fill={color} opacity=".35" /></g>;
    })}
    {smartMoney.evidence.filter((item) => item.zone && item.candleTime !== undefined).map((item) => {
      const index = candles.findIndex((candle) => candle.time === item.candleTime);
      if (index < 0 || !item.zone) return null;
      const x = 12 + index * gap;
      const color = item.direction === "bullish" ? "#087443" : item.direction === "bearish" ? "#b42318" : "#475569";
      const topY = y(item.zone.high);
      const bottomY = y(item.zone.low);
      return <g key={`${item.id}-${item.candleTime}`}><rect x={x} y={topY} width={Math.max(2, width - x - 12)} height={Math.max(2, bottomY - topY)} fill={color} fillOpacity=".12" stroke={color} strokeDasharray="4 3" strokeWidth="1" /><title>{item.label}: {item.detail}</title></g>;
    })}
    {smartMoney.evidence.filter((item) => item.candleTime !== undefined && !item.zone && item.state === "confirmed").map((item) => {
      const index = candles.findIndex((candle) => candle.time === item.candleTime);
      if (index < 0) return null;
      const candle = candles[index];
      const x = 12 + index * gap + candleWidth / 2;
      const markerY = item.direction === "bullish" ? y(candle.low) + 8 : y(candle.high) - 8;
      const color = item.direction === "bullish" ? "#087443" : "#b42318";
      return <g key={`${item.id}-${item.candleTime}`}><circle cx={x} cy={markerY} r="4" fill={color} stroke="#fff" strokeWidth="1" /><title>{item.label}: {item.detail}</title></g>;
    })}
    <text x="0" y="259">{candles.length > 1 ? formatTime(candles[0].time) : "—"}</text><text x={width} y="259" textAnchor="end">{candles.length > 0 ? formatTime(candles[candles.length - 1].time) : "—"} IST</text>
  </svg></div>;
}

function PinSetupPanel({ configured, isAdmin, onSaved }: { configured: boolean; isAdmin: boolean; onSaved: () => void }) {
  const [pin, setPin] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function savePin(event: React.FormEvent) {
    event.preventDefault();
    if (!/^\d{6}$/.test(pin) || pin !== confirmation) {
      setError("Enter the same 6-digit PIN in both fields.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api("/api/auth/pin", { method: "POST", body: JSON.stringify({ pin }) });
      setSaved(true);
      setPin("");
      setConfirmation("");
      onSaved();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save your PIN.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel security-panel">
    <div className="panel-head"><div><h3>{isAdmin ? "Admin access code" : "Sign-in PIN"}</h3><span className="panel-subtitle">A 6-digit {isAdmin ? "Admin access code" : "PIN"} is required after every Google or 4-digit token sign-in.</span></div><span className={configured ? "paper-pill" : "tag-neutral"}>{configured ? "SET" : "NOT SET"}</span></div>
    <form className="pin-form" onSubmit={(event) => void savePin(event)}>
      <label>{isAdmin ? "New Admin access code" : "New PIN"}<input type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 6))} minLength={6} maxLength={6} required /></label>
      <label>{isAdmin ? "Confirm Admin access code" : "Confirm PIN"}<input type="password" inputMode="numeric" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value.replace(/\D/g, "").slice(0, 6))} minLength={6} maxLength={6} required /></label>
      <button className="secondary-button" type="submit" disabled={busy}>{busy ? "Saving…" : configured ? isAdmin ? "Change Admin code" : "Change PIN" : isAdmin ? "Set Admin code" : "Set PIN"}</button>
    </form>
    {error && <div className="auth-error" role="alert">{error}</div>}
    {saved && <small className="auth-footnote">PIN saved. It will be required after each Google or 4-digit token sign-in until you change it.</small>}
  </section>;
}

type PendingRegistration = {
  uid: string;
  name: string;
  email: string | null;
  emailVerified: boolean;
  phoneNumber: string | null;
  phoneVerified: boolean;
  createdAtMs: number;
};

function AdminAccessPanel() {
  const [registrations, setRegistrations] = useState<PendingRegistration[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyUid, setBusyUid] = useState("");
  const [error, setError] = useState("");

  const loadRegistrations = useCallback(async () => {
    try {
      const result = await api<{ registrations: PendingRegistration[] }>("/api/admin/registrations");
      setRegistrations(result.registrations);
      setError("");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load access requests.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRegistrations();
    const timer = window.setInterval(() => void loadRegistrations(), 60_000);
    return () => window.clearInterval(timer);
  }, [loadRegistrations]);

  async function decide(uid: string, decision: "approve" | "deny") {
    setBusyUid(uid);
    setError("");
    try {
      await api("/api/admin/registrations", {
        method: "POST",
        body: JSON.stringify({ uid, decision }),
      });
      await loadRegistrations();
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : "Could not update this request.");
    } finally {
      setBusyUid("");
    }
  }

  return <section className="panel admin-panel">
    <div className="panel-head"><div><h3>Access requests</h3><span className="panel-subtitle">Approve only users you have provisioned.</span></div><span className={registrations.length ? "admin-alert" : "tag-neutral"}>{registrations.length} PENDING</span></div>
    {error && <div className="auth-error" role="alert">{error}</div>}
    {loading ? <div className="empty-positions">Loading registrations…</div>
      : registrations.length === 0 ? <div className="empty-positions">No pending account requests.</div>
        : <div className="admin-registrations">{registrations.map((registration) => <div className="admin-registration" key={registration.uid}>
          <div><b>{registration.name}</b><small>{registration.email ?? "No email provided"}{registration.email ? registration.emailVerified ? " · email verified" : " · email unverified" : ""}</small><small>{registration.phoneNumber ?? "No mobile"} · SMS {registration.phoneVerified ? "verified" : "unverified"}</small></div>
          <small>{registration.createdAtMs ? new Date(registration.createdAtMs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST" : "Just now"}</small>
          <div className="admin-actions"><button className="secondary-button" type="button" disabled={busyUid === registration.uid || Boolean(registration.email && !registration.emailVerified)} onClick={() => void decide(registration.uid, "approve")}>{busyUid === registration.uid ? "Saving…" : "Approve"}</button><button className="admin-deny" type="button" disabled={busyUid === registration.uid} onClick={() => void decide(registration.uid, "deny")}>Deny</button></div>
        </div>)}</div>}
  </section>;
}

function HomePage({
  status,
  positions,
  instruments,
  quotes,
  onConnect,
  onNavigate,
  onRefreshStatus,
}: {
  status: AppStatus;
  positions: Position[];
  instruments: Instrument[];
  quotes: Record<string, Quote>;
  onConnect: () => void;
  onNavigate: (page: Page) => void;
  onRefreshStatus: () => void;
}) {
  const profile = status.profile;
  return <div className="content home-content">
    <div className="page-heading"><div><div className="eyebrow">YOUR TRADING WORKSPACE</div><h1>{profile?.user_name ? `Welcome, ${profile.user_name}` : status.user?.displayName ? `Welcome, ${status.user.displayName}` : "Account overview"}</h1><p>{status.user?.email ?? "Your sign-in is managed securely by Firebase."} Account information is read from Upstox after broker authorization.</p></div><button className="primary-button" onClick={onConnect}>{status.upstoxConnected ? "View connection" : "Connect Upstox"} <span>→</span></button></div>
    <section className="home-cards">
      <div className="panel account-panel"><div className="panel-head"><div><h3>Trading account</h3><span className="panel-subtitle">Broker profile returned by Upstox</span></div><span className={status.upstoxConnected ? "paper-pill" : "tag-neutral"}>{status.upstoxConnected ? "CONNECTED" : "NOT CONNECTED"}</span></div>
        {status.upstoxConnected && profile ? <div className="profile-details"><div><span>NAME</span><b>{profile.user_name ?? "—"}</b></div><div><span>USER ID</span><b>{profile.user_id ?? "—"}</b></div><div><span>EMAIL</span><b>{profile.email ?? "—"}</b></div><div><span>BROKER</span><b>{profile.broker ?? "Upstox"}</b></div><div><span>EXCHANGES</span><b>{profile.exchanges?.join(", ") || "—"}</b></div><div><span>PRODUCTS</span><b>{profile.products?.join(", ") || "—"}</b></div></div> : <div className="account-info"><div className="broker-logo">U</div><div><b>Upstox connection</b><small>Authorize through Upstox OAuth. Credentials are kept on the server and never exposed to this browser.</small></div></div>}
        <button className="secondary-button" onClick={onConnect}>{status.upstoxConnected ? "Connection details" : "Configure connection"}</button>
      </div>
      <div className="panel account-panel"><div className="panel-head"><div><h3>Paper account</h3><span className="panel-subtitle">Local browser simulation · no broker orders</span></div><span className="paper-pill"><i /> PAPER</span></div><div className="balance-block"><span>AVAILABLE BALANCE</span><b>Not provided</b><small>Upstox profile API does not provide buying power or account balance.</small></div><div className="home-stat-row"><span>Open positions <b>{positions.length}</b></span><span>Today’s realized loss <b className="muted">Not tracked persistently</b></span></div></div>
    </section>
    <PinSetupPanel configured={status.user?.pinConfigured === true} isAdmin={status.user?.role === "admin"} onSaved={onRefreshStatus} />
    {status.user?.role === "admin" && <AdminAccessPanel />}
    <section className="panel home-market"><div className="panel-head"><div><h3>Market watch</h3><span className="panel-subtitle">Index instrument master · quote shown only when fetched</span></div><button className="text-button" onClick={() => onNavigate("equity")}>Open market workspace →</button></div><div className="home-market-grid">{instruments.map((item) => {const quote = quotes[item.instrumentKey]; return <div className="home-market-card" key={item.instrumentKey}><span>{item.symbol}</span><b>{quote ? `₹${fmtPrice(quote.lastPrice)}` : "—"}</b><small>{quote ? formatTime(quote.lastTradeTime ?? quote.receivedAt) + " IST" : "No quote loaded"}</small></div>;})}</div>{instruments.length === 0 && <div className="empty-positions">Connect Upstox to load the official index instrument master.</div>}</section>
    <section className="panel onboarding-panel"><div className="onboarding-icon">ⓘ</div><div><h3>Execution is disabled</h3><p>This build supports official Upstox market data and paper-only position simulation. It does not submit live orders, make win-rate claims, or provide guaranteed targets. Verify exchange and broker requirements before using any automated trading system.</p></div></section>
  </div>;
}

function OptionChainModal({
  instrument,
  analysis,
  tradeGateAllowed,
  tradeGateBias,
  underlyingQuoteReceivedAt,
  chainUpdatedAt,
  price,
  rows,
  expiries,
  loading,
  error,
  expiry,
  onExpiryChange,
  onClose,
}: {
  instrument: Instrument;
  analysis: AgentAnalysis | null;
  tradeGateAllowed: boolean;
  tradeGateBias: MarketBias;
  underlyingQuoteReceivedAt: number | null;
  chainUpdatedAt: number | null;
  price: number | null;
  rows: OptionStrike[];
  expiries: string[];
  loading: boolean;
  error: string;
  expiry: string;
  onExpiryChange: (expiry: string) => void;
  onClose: () => void;
}) {
  const visibleRows = price === null ? rows : rows.filter((row) => Math.abs(row.strike - price) <= 500);
  const optionReadiness = evaluateOptionReadiness({
    tradeGateAllowed: tradeGateAllowed && Boolean(analysis?.consensus.status === "ready"),
    analysisUpdatedAt: analysis?.updatedAt ?? null,
    underlyingQuoteReceivedAt,
    chainUpdatedAt,
    exchange: instrument.exchange,
    loading,
    hasError: Boolean(error),
  });
  const optionGateAllowed = optionReadiness.allowed;
  const optionAnalysis = analyzeOptionChain(visibleRows, optionGateAllowed ? tradeGateBias : "neutral");
  const value = (number: number | null, compact = false) => number === null ? "—" : compact ? fmtCompact(number) : fmtPrice(number);
  const atTheMoneyStrike = visibleRows.length > 0 && price !== null
    ? visibleRows.reduce((nearest, item) => Math.abs(item.strike - price) < Math.abs(nearest.strike - price) ? item : nearest).strike
    : null;
  const totalCallOi = visibleRows.reduce((total, row) => total + (row.call?.oi ?? 0), 0);
  const totalPutOi = visibleRows.reduce((total, row) => total + (row.put?.oi ?? 0), 0);
  const putCallRatio = totalCallOi > 0 ? totalPutOi / totalCallOi : null;
  const strongestCallOi = visibleRows.filter((row) => row.call?.oi !== null && row.call?.oi !== undefined)
    .reduce<OptionStrike | null>((best, row) => !best || (row.call?.oi ?? 0) > (best.call?.oi ?? 0) ? row : best, null);
  const strongestPutOi = visibleRows.filter((row) => row.put?.oi !== null && row.put?.oi !== undefined)
    .reduce<OptionStrike | null>((best, row) => !best || (row.put?.oi ?? 0) > (best.put?.oi ?? 0) ? row : best, null);
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal option-modal" role="dialog" aria-modal="true" aria-labelledby="chain-title">
    <div className="modal-head"><div><h2 id="chain-title">{instrument.exchange === "MCX" ? "Upstox MCX option quotes" : "Upstox option chain"} · {instrument.symbol}</h2><p>{instrument.exchange === "MCX" ? "Listed MCX option contracts with individual market quotes; Greeks are not supplied by this feed." : "Provider strikes within ±₹500 of the latest underlying quote."}</p></div><button className="icon-button" onClick={onClose} aria-label="Close option chain">×</button></div>
    <div className="chain-controls"><label>Expiry<select value={expiry} onChange={(event) => onExpiryChange(event.target.value)}>{expiries.map((date) => <option value={date} key={date}>{date}</option>)}</select></label><span>Underlying <b>{price === null ? "—" : `₹${fmtPrice(price)}`}</b></span></div>
    {error && <div className="page-error">{error}</div>}
    {!loading && !error && visibleRows.length > 0 && <div className="quote-stats">
      <Stat label="TOTAL CALL OI" value={fmtCompact(totalCallOi)} />
      <Stat label="TOTAL PUT OI" value={fmtCompact(totalPutOi)} />
      <Stat label="PUT / CALL OI" value={putCallRatio === null ? "—" : putCallRatio.toFixed(2)} />
      <Stat label="HIGHEST CALL OI" value={strongestCallOi ? fmtPrice(strongestCallOi.strike) : "—"} />
      <Stat label="HIGHEST PUT OI" value={strongestPutOi ? fmtPrice(strongestPutOi.strike) : "—"} />
    </div>}
    <section className="option-intelligence" aria-label="CE and PE research shortlist">
      <div className="option-intelligence-head"><div><b>AI derivatives research</b><small>Uses current option-chain quotes and the latest market-agent consensus.</small></div><span className={optionAnalysis.status === "ready" ? "option-ready" : "option-blocked"}>{optionAnalysis.status === "ready" ? "RESEARCH FILTERS PASSED" : "NO SETUP"}</span></div>
      {!optionGateAllowed && <p className="option-block-note">{optionReadiness.reasons.join(" ")}</p>}
      {optionGateAllowed && optionAnalysis.status === "blocked" && <p className="option-block-note">{optionAnalysis.blockedReasons.join(" ")}</p>}
      {optionGateAllowed && optionAnalysis.status === "ready" && (optionAnalysis.call || optionAnalysis.put) && <div className="option-candidate-grid">
        {[optionAnalysis.call, optionAnalysis.put].filter((item) => item !== null).map((item) => <div className="option-candidate" key={item!.instrumentKey}>
          <b>{item!.side} · {fmtPrice(item!.strike)} · {item!.expiry}</b>
          <span>Ask ₹{fmtPrice(item!.ask)} · Δ {item!.delta.toFixed(2)} · IV {item!.iv.toFixed(1)}%</span>
          <span>OI {fmtCompact(item!.openInterest)} · Volume {fmtCompact(item!.volume)} · Spread {item!.spreadPercent.toFixed(2)}%</span>
          <small>Screen score {item!.score.toFixed(1)}/100 · heuristic ranking, not a probability</small>
        </div>)}
      </div>}
      <small className="option-intelligence-note">Research shortlist only. Filters use configurable liquidity, spread, delta, IV and expiry thresholds; they do not predict profit or place orders.</small>
    </section>
    {loading ? <div className="chart-empty">Loading option-chain data from Upstox…</div> : <div className="chain-table"><div className="chain-row chain-labels"><span>CALL OI</span><span>CALL LTP / GREEKS</span><span>STRIKE</span><span>PUT LTP / GREEKS</span><span>PUT OI</span></div>{visibleRows.map((row) => <div className={`chain-row ${row.strike === atTheMoneyStrike ? "atm" : ""}`} key={`${row.expiry}-${row.strike}`}><span>{value(row.call?.oi ?? null, true)}</span><OptionLegCell leg={row.call} format={value} /><b>{fmtPrice(row.strike)}</b><OptionLegCell leg={row.put} format={value} /><span>{value(row.put?.oi ?? null, true)}</span></div>)}</div>}
    {!loading && !error && visibleRows.length === 0 && <div className="chart-empty">No provider strikes are available in this range. The selected underlying may not support this option-chain endpoint.</div>}
    <div className="modal-foot">Open-interest concentration can help identify observed positioning: the highest call-OI strike is a call-side concentration level and the highest put-OI strike is a put-side concentration level. OI alone does not establish direction or a trade recommendation. NSE/BSE chains use the provider option-chain endpoint. MCX rows are assembled from listed option contracts and individual quotes; Greeks are unavailable there. Data availability depends on the selected contract and Upstox permissions.</div>
  </section></div>;
}

function ConnectModal({ status, onClose, onConnect }: { status: AppStatus; onClose: () => void; onConnect: () => void }) {
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal connect-modal" role="dialog" aria-modal="true" aria-labelledby="connect-title"><div className="modal-head"><div><div className="broker-logo">U</div><h2 id="connect-title">{status.upstoxConnected ? "Upstox connected" : "Connect Upstox"}</h2><p>{status.upstoxConnected ? `Authorized account: ${status.profile?.user_name ?? status.profile?.user_id ?? "Upstox user"}` : "Authorize securely using the registered Upstox OAuth application."}</p></div><button className="icon-button" onClick={onClose} aria-label="Close connection dialog">×</button></div><div className="connect-steps"><div><i>1</i><span><b>Server-side OAuth</b><small>Client secret and access token remain server-side; the browser receives only encrypted, HttpOnly session cookies.</small></span></div><div><i>2</i><span><b>Real Upstox data</b><small>Instrument master, quotes, historical candles, option-chain responses and V3 streaming feed.</small></span></div><div><i>3</i><span><b>Paper trading only</b><small>This version does not submit or automate live broker orders.</small></span></div></div><div className="connection-warning">No sample fallback is used. Data may be unavailable outside exchange hours or when Upstox API permissions/quotas prevent a response.</div>{status.upstoxConnected ? <button className="primary-button full-button" onClick={onClose}>Close</button> : <button className="primary-button full-button" onClick={onConnect}>Continue to Upstox <span>→</span></button>}</section></div>;
}

export default App;
