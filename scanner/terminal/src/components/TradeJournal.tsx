import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, CandlestickChart, Info, Loader2, RefreshCw, Sparkles, X } from "lucide-react";
import { api } from "../api";
import { useTheme } from "../lib/theme";
import { fmtPrice } from "../lib/time";
import { leaveTradeFocus, openTradeOnChart, type TradeFocus } from "../lib/tradeFocus";
import type { JournalTrade, TradeAdvice } from "../types";

const nyTime = (unix: number) => new Date(unix * 1000).toLocaleString("en-GB", { timeZone: "America/New_York", weekday: "short", day: "2-digit",
  month: "short", hour: "2-digit", minute: "2-digit" });
const digitsOf = (p: number | null | undefined) => {
  if (p == null) return 2;
  const s = String(p), k = s.indexOf(".");
  return k < 0 ? 0 : Math.min(5, s.length - k - 1);
};
/** "2 h 05 min" / "42 min" / "3 d 4 h". */
export function duration(secs: number) {
  const m = Math.max(0, Math.floor(secs / 60));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${String(m % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
const tone = (v: number | null | undefined) => (v == null ? "" : v >= 0 ? "up" : "down");
const signed = (v: number | null | undefined, d = 2) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(d)}`);
const ACTION: Record<TradeAdvice["action"], string> = {
  hold: "Hold", protect: "Protect (move the stop)", reduce: "Reduce", exit: "Exit", review: "Review",
};

/** Executed trades (open first, then closed); a row opens the detail. */
export function TradesCard() {
  const [rows, setRows] = useState<JournalTrade[] | null>(null);
  const [ai, setAi] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(() => api.get<{ trades: JournalTrade[]; ai: boolean }>("/trade/trades").then((r) => {
    setRows(r.trades);
    setAi(r.ai);
    setErr(null);
  }).catch((e) => setErr((e as Error).message)), []);
  useEffect(() => {
    load();
    const t = window.setInterval(() => document.visibilityState === "visible" && load(), 5000);
    return () => window.clearInterval(t);
  }, [load]);
  const now = Date.now() / 1000;
  const sorted = (rows || []).slice().sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || b.opened - a.opened);
  const sel = sorted.find((t) => t.id === open) || null;
  return (
    <section className="card table-card">
      <header className="card-head pad"><span>Trades · {rows?.length ?? 0}</span><span className="grow" />
        <button className="icon-btn" title="Refresh" onClick={load}><RefreshCw size={13} /></button></header>
      {err && <div className="warn small pad">{err}</div>}
      {rows && !rows.length && <div className="empty small pad">No executed trades yet.</div>}
      {!!sorted.length && (
        <table className="table compact trades-table">
          <thead><tr><th>Market</th><th>Side</th><th>Opened (NY)</th><th>Time in trade</th><th>Result</th><th /></tr></thead>
          <tbody>
            {sorted.map((t) => (
              <tr key={t.id} className="clickable" title="Open on the chart" onClick={() => openTradeOnChart(t)}>
                <td><b>{t.symbol}</b>{t.ev?.grade && <span className="badge soft grade">{t.ev.grade}</span>}</td>
                <td><span className={`badge ${t.side}`}>{t.dir}</span></td>
                <td className="small">{nyTime(t.opened)}</td>
                <td className="small">{t.status === "open" ? <b>{duration(now - t.opened)}</b> : t.closed ? duration(t.closed - t.opened) : "—"}</td>
                <td className={tone(t.r ?? t.pnl)}>
                  {t.status === "open" && <span className="badge live-dot">open</span>}{" "}
                  <b>{signed(t.r)}R</b> <span className="small">{t.pnl != null ? signed(t.pnl) : ""}</span>
                </td>
                <td className="actions"><button className="icon-btn" title="Details, chart image and AI" onClick={(e) => { e.stopPropagation(); setOpen(t.id); }}>
                  <Info size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {sel && <TradeDetail t={sel} ai={ai} onClose={() => setOpen(null)} />}
    </section>
  );
}

function TradeDetail({ t, ai, onClose }: { t: JournalTrade; ai: boolean; onClose: () => void }) {
  const [theme] = useTheme();
  const [now, setNow] = useState(Date.now() / 1000);
  const [stamp, setStamp] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [adv, setAdv] = useState<TradeAdvice | null>(null);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = t.status === "open";
  useEffect(() => {
    if (!live) return;
    const a = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    const b = window.setInterval(() => setStamp(Date.now()), 30_000); // a fresh chart every 30 s while it runs
    return () => {
      window.clearInterval(a);
      window.clearInterval(b);
    };
  }, [live]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const url = `/api/v2/trade/trades/${t.id}/shot?size=full&dark=${theme === "dark" ? 1 : 0}${live ? `&t=${stamp}` : ""}`;
  useEffect(() => setLoaded(false), [t.id, theme]);
  const dg = Math.max(digitsOf(t.entry), digitsOf(t.sl), digitsOf(t.tp));
  const risk = t.entry != null && t.plan.sl != null ? Math.abs(t.entry - t.plan.sl) : null;
  const rr = risk && t.tp != null && t.entry != null ? Math.abs(t.tp - t.entry) / risk : null;
  const ask = async () => {
    setBusy(true);
    setErr(null);
    try {
      setAdv(await api.post<TradeAdvice>(`/trade/trades/${t.id}/advice`, { question: q }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const ev = t.ev;
  // rendered at the document root: the cards' fade-in animation would otherwise make this overlay scroll with the page
  return createPortal(
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide trade-modal" onClick={(e) => e.stopPropagation()}>
        <header>
          <b><button className="ghost-btn small back-btn" onClick={onClose}><ArrowLeft size={13} /> Trades</button>
            {t.symbol} {t.dir === "long" ? "Long" : "Short"} · {t.lots ?? "—"} lots · {nyTime(t.opened)} NY
            {live ? <span className="badge live-dot">open</span> : <span className="badge soft">{t.outcome || t.status}</span>}</b>
          <span className="modal-actions"><button className="ghost-btn small" onClick={() => openTradeOnChart(t)}><CandlestickChart size={13} /> Open on chart</button>
            <a className="ghost-btn small" href={url} target="_blank" rel="noreferrer">Open full size</a>
            <button className="icon-btn" onClick={onClose}><X size={15} /></button></span>
        </header>
        <div className="modal-grid">
          <div><span>{live ? "Now" : "Result"}</span><b className={tone(t.r ?? t.pnl)}>{signed(t.r)}R · {t.pnl != null ? signed(t.pnl) : "—"} {t.plan.currency || ""}</b></div>
          <div><span>Time in trade</span><b>{duration((live ? now : t.closed ?? now) - t.opened)}</b></div>
          <div><span>Entry</span><b>{fmtPrice(t.entry, dg)}{t.signal && <em className="muted"> (signal {fmtPrice(t.signal.entry, dg)})</em>}</b></div>
          <div><span>{live ? "Price" : "Exit"}</span><b>{fmtPrice(live ? t.price : t.exit, dg)}</b></div>
          <div><span>Stop loss</span><b className="down">{fmtPrice(t.sl ?? t.plan.sl, dg)}{risk != null && <em className="muted"> ({fmtPrice(risk, dg)})</em>}</b></div>
          <div><span>Take profit</span><b className="up">{fmtPrice(t.tp ?? t.plan.tp, dg)}{rr != null && <em className="muted"> ({rr.toFixed(1)}R)</em>}</b></div>
          <div><span>Risk</span><b>{t.plan.risk != null ? `${t.plan.risk} ${t.plan.currency || ""}` : "—"}{t.plan.risk_pct != null && <em className="muted"> ({t.plan.risk_pct}%)</em>}</b></div>
          <div><span>{live ? "Source" : "Closed"}</span><b>{live ? (t.source === "signal" ? "IFVG signal" : "order ticket") : t.closed ? nyTime(t.closed) : "—"}</b></div>
          {ev && <>
            <div><span>Setup grade</span><b>{ev.grade || "—"}</b></div>
            <div><span>HTF zone</span><b>{ev.zone ? `${ev.zone.tf.toUpperCase()} FVG ${fmtPrice(ev.zone.lo, dg)}–${fmtPrice(ev.zone.hi, dg)}` : "—"}</b></div>
            <div><span>Liquidity swept</span><b>{ev.sweep ? `${ev.sweep.kind} ${ev.sweep.side} ${fmtPrice(ev.sweep.level, dg)}` : "—"}</b></div>
            <div><span>Session</span><b>{ev.window === "ny" ? "NY morning" : "Asian"}</b></div>
          </>}
        </div>
        <div className="modal-shot">
          {!loaded && <div className="empty small">Rendering chart…</div>}
          <img src={url} alt="" onLoad={() => setLoaded(true)} onError={() => setLoaded(true)} style={loaded ? undefined : { opacity: 0 }} />
        </div>
        <div className="advice">
          <div className="advice-bar">
            <Sparkles size={14} className="gold" />
            <input placeholder={live ? "Ask about this trade (optional) — e.g. move my stop to break-even?" : "Ask about this trade (optional)"}
              value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ai && !busy && ask()} />
            <button className="text-pill on" disabled={!ai || busy} onClick={ask} title={ai ? "" : "No AI provider configured on the server"}>
              {busy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />} {live ? "AI advice" : "AI review"}
            </button>
          </div>
          {!ai && <div className="small muted">AI is not configured on this server yet (set ICTSCAN_AI_PROVIDER / ICTSCAN_AI_KEY).</div>}
          {err && <div className="warn small">{err}</div>}
          {adv && (
            <div className={`advice-box ${adv.action}`}>
              <div><span className="badge">{ACTION[adv.action]}</span>{adv.stop != null && <span className="small"> · suggested stop <b>{fmtPrice(adv.stop, dg)}</b></span>}
                <span className="small muted"> · {nyTime(adv.at)} NY</span></div>
              <p>{adv.summary}</p>
              {!!adv.points.length && <ul>{adv.points.map((p, k) => <li key={k}>{p}</li>)}</ul>}
              {adv.answer && <p className="small"><b>Answer:</b> {adv.answer}</p>}
              <p className="small muted">Education, not financial advice — nothing is changed on the account.</p>
            </div>
          )}
        </div>
        <footer className="trade-modal-foot">
          <button className="ghost-btn" onClick={onClose}><ArrowLeft size={14} /> Back to trades</button>
          <button className="ghost-btn" onClick={() => openTradeOnChart(t)}><CandlestickChart size={14} /> Open on chart</button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

/** On the chart, for a trade opened from the Trades list: live P/L, R and time in trade, details, and the way back. */
export function TradeFocusBar({ focus, ai }: { focus: TradeFocus; ai: boolean }) {
  const [t, setT] = useState<JournalTrade | null>(null);
  const [now, setNow] = useState(Date.now() / 1000);
  const [details, setDetails] = useState(false);
  useEffect(() => {
    let off = false;
    const load = () => api.get<JournalTrade>(`/trade/trades/${focus.id}`).then((r) => !off && setT(r)).catch(() => {});
    load();
    const a = window.setInterval(() => document.visibilityState === "visible" && load(), 2000);
    const b = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => {
      off = true;
      window.clearInterval(a);
      window.clearInterval(b);
    };
  }, [focus.id]);
  const live = !t || t.status === "open";
  const end = live ? now : t?.closed ?? now;
  return (
    <div className={`trade-focus ${tone(t?.pnl)}`}>
      <button className="ghost-btn" onClick={() => leaveTradeFocus()} title="Back to where you were"><ArrowLeft size={14} /> Back to trades</button>
      <b>{focus.symbol} {focus.dir}</b>
      {live ? <span className="badge live-dot">open</span> : <span className="badge soft">{t?.outcome || t?.status}</span>}
      <span className="mono small">E {focus.entry} · SL {focus.sl ?? "—"} · TP {focus.tp ?? "—"}</span>
      <span className="grow" />
      <span className="small muted">{duration(end - focus.opened)}</span>
      <b className={`focus-pnl ${tone(t?.pnl)}`}>{t?.pnl != null ? signed(t.pnl) : "…"} {t?.plan.currency || ""}</b>
      <span className={`small ${tone(t?.r)}`}>{signed(t?.r)}R</span>
      <button className="icon-btn" title="Details, chart image and AI" onClick={() => setDetails(true)} disabled={!t}><Info size={14} /></button>
      <button className="icon-btn" title="Close the trade view (stay on the chart)" onClick={() => { leaveTradeFocus(false); window.dispatchEvent(new Event("nova-focus")); }}><X size={14} /></button>
      {details && t && <TradeDetail t={t} ai={ai} onClose={() => setDetails(false)} />}
    </div>
  );
}
