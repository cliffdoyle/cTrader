import { useEffect, useRef, useState } from "react";
import { ArrowUp, Loader2, Play, Sparkles, X } from "lucide-react";
import { api } from "../../api";
import type { AIReview as Review, AIStatus, Analysis, CheckItem, TF } from "../../types";
import type { Drawing } from "../chart/drawings";

type Msg = { role: "user" | "assistant"; content: string; review?: Review; at: number };

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m === 1 ? "1 min ago" : `${m} min ago`;
};

/** Floating AI review over the chart: answer + "What I looked at" (click or replay to see each item on the chart). */
export function AIReviewPanel({ status, symbol, tfLabel, tf, analysis, drawings, active, onPick, onClose }: {
  status: AIStatus | null; symbol: string; tfLabel: string; tf: TF; analysis: Analysis | null; drawings: Drawing[];
  active: string | null; onPick: (c: CheckItem | null) => void; onClose: () => void;
}) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [, tick] = useState(0);
  const replay = useRef<number | null>(null);
  const items = analysis?.checklist || [];
  useEffect(() => {
    setMsgs([]);
    setErr(null);
  }, [symbol]);
  useEffect(() => {
    const t = window.setInterval(() => tick((v) => v + 1), 30000);
    return () => {
      window.clearInterval(t);
      if (replay.current) window.clearTimeout(replay.current);
    };
  }, []);

  const ask = async (question = "") => {
    if (!status?.configured) return;
    setBusy(true);
    setErr(null);
    const history = msgs.map((m) => ({ role: m.role, content: m.review ? JSON.stringify(m.review) : m.content }));
    if (question) setMsgs((m) => [...m, { role: "user", content: question, at: Date.now() }]);
    try {
      const r = await api.post<{ review: Review }>("/ai/review", {
        symbol, tf, question, history, drawings: drawings.map((d) => ({ id: d.id, kind: d.kind, pts: d.pts, text: d.text })),
      });
      setMsgs((m) => [...m, { role: "assistant", content: r.review.answer || r.review.summary, review: r.review, at: Date.now() }]);
      setQ("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const runReplay = () => {
    if (replay.current) window.clearTimeout(replay.current);
    const step = (i: number) => {
      if (i >= items.length) {
        onPick(null);
        return;
      }
      onPick(items[i]);
      replay.current = window.setTimeout(() => step(i + 1), 1800);
    };
    step(0);
  };
  const last = [...msgs].reverse().find((m) => m.review);
  const comment = (id: string) => last?.review?.items.find((i) => i.ref === id)?.comment;

  return (
    <div className="ai-pop">
      <header>
        <Sparkles size={15} className="gold" />
        <b>AI review</b>
        <span className="chip">{symbol} {tfLabel}</span>
        <span className="grow" />
        <button className="icon-btn" onClick={onClose} title="Close"><X size={15} /></button>
      </header>
      <div className="ai-body">
        {!status?.configured && (
          <p className="ai-text muted">
            The AI isn't connected yet. Below is what it will look at — the engine's checklist for this chart. Click an item (or Replay) to see it
            on the chart. Once an AI provider key is added on the server, you'll get a written read and can ask follow-ups here.
          </p>
        )}
        {status?.configured && !msgs.length && !busy && (
          <button className="ink-btn" onClick={() => ask()}><Sparkles size={14} /> Review this setup</button>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={`ai-msg ${m.role}`}>
            {m.review && <span className={`verdict ${m.review.verdict}`}>{m.review.verdict}</span>}
            <p className="ai-text">{m.role === "assistant" ? m.review?.summary || m.content : m.content}</p>
            {m.review?.answer && m.review.answer !== m.review.summary && <p className="ai-text">{m.review.answer}</p>}
            <span className="ago">{ago(m.at)}</span>
          </div>
        ))}
        {busy && <div className="ai-msg assistant muted"><Loader2 size={14} className="spin" /> Reviewing…</div>}
        {err && <div className="warn small">{err}</div>}
        <div className="looked">
          <div className="looked-head"><span>What I looked at</span><button onClick={runReplay}><Play size={12} /> Replay</button></div>
          {items.map((c, i) => (
            <button key={c.id} className={`looked-item ${active === c.id ? "on" : ""}`} onClick={() => onPick(active === c.id ? null : c)}>
              <span className="num">{i + 1}</span>
              <span className="li-txt"><b>{c.label.replace("Scanner setup: ", "")}</b><em>{comment(c.id) || c.detail}</em></span>
            </button>
          ))}
          {!items.length && <div className="empty small">No checklist for this market yet.</div>}
        </div>
      </div>
      <form className="ai-ask" onSubmit={(e) => { e.preventDefault(); if (q.trim()) ask(q.trim()); }}>
        <input placeholder={status?.configured ? "Ask a follow-up…" : "AI not connected yet"} value={q} onChange={(e) => setQ(e.target.value)}
          disabled={busy || !status?.configured} />
        <button disabled={busy || !q.trim() || !status?.configured}><ArrowUp size={15} /></button>
      </form>
      <p className="ai-foot">Analysis, not a trade instruction. The decision is yours.</p>
    </div>
  );
}
