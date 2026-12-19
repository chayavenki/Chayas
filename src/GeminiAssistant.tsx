import { useState, type FormEvent } from "react";

type GeminiAssistantProps = {
  context: Record<string, unknown>;
};

type ChatMessage = {
  role: "user" | "assistant";
  text: string;
};

export function GeminiAssistant({ context }: GeminiAssistantProps) {
  const [question, setQuestion] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function sendQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = question.trim();
    if (!message || busy) return;
    setQuestion("");
    setError("");
    setMessages((current) => [...current, { role: "user", text: message }]);
    setBusy(true);
    try {
      const response = await fetch("/api/ai/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, context }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error ?? `Gemini request failed (${response.status}).`);
      setMessages((current) => [...current, { role: "assistant", text: result.answer }]);
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Gemini request failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel gemini-panel" aria-label="Gemini market assistant">
      <div className="panel-head">
        <div>
          <h3>Gemini market assistant</h3>
          <span className="panel-subtitle">Ask questions about the current Upstox dashboard data</span>
        </div>
        <span className="gemini-label">GOOGLE GEMINI</span>
      </div>
      <div className="gemini-messages" aria-live="polite">
        {messages.length === 0 && (
          <div className="gemini-empty">
            <b>Explore the market context</b>
            <span>Ask Gemini to explain recent price action, observed support and resistance, volume, or the analysis agents' findings.</span>
            <small>Example: “Summarize the latest price action and what data would invalidate this view.”</small>
          </div>
        )}
        {messages.map((item, index) => (
          <div className={`gemini-message ${item.role}`} key={index}>
            <b>{item.role === "user" ? "YOU" : "GEMINI"}</b>
            <p>{item.text}</p>
          </div>
        ))}
        {busy && <div className="gemini-thinking">Gemini is reviewing the supplied dashboard context…</div>}
      </div>
      {error && <div className="gemini-error" role="alert">{error}</div>}
      <form className="gemini-form" onSubmit={(event) => void sendQuestion(event)}>
        <textarea
          aria-label="Ask Gemini about the market"
          rows={2}
          maxLength={2000}
          placeholder="Ask about the current instrument or market data…"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          disabled={busy}
        />
        <button className="primary-button" type="submit" disabled={busy || !question.trim()}>
          {busy ? "Thinking…" : "Ask Gemini →"}
        </button>
      </form>
      <p className="microcopy">AI-generated explanations can be wrong. Uses only the dashboard context supplied with your question; no broker orders are placed. Not investment advice.</p>
    </section>
  );
}
