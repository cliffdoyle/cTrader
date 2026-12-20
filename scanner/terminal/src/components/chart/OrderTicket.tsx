import { useEffect, useMemo, useState } from "react";
import { Loader2, Send, ShieldAlert, X } from "lucide-react";
import { api } from "../../api";
import type { SymbolInfo, TradePreview } from "../../types";
import { fmtPrice } from "../../lib/time";
import type { Drawing } from "./drawings";

/** Order ticket for a long/short position drawn on the chart: the server sizes it from the risk %, checks every guard
 * (preview) and only the Confirm button sends the order. */
export function OrderTicket({ d, sym, onClose, onDone }: { d: Drawing; sym: SymbolInfo; onClose: () => void; onDone: (msg: string) => void }) {
  const side = d.kind === "long" ? "buy" : "sell";
  const [type, setType] = useState<"market" | "pending">("pending");
  const [entry, setEntry] = useState(String(d.pts[0].p));
  const [sl, setSl] = useState(String(d.pts[1].p));
  const [tp, setTp] = useState(String(d.pts[2]?.p ?? ""));
  const [risk, setRisk] = useState("");
  const [pv, setPv] = useState<TradePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clientId = useMemo(() => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, []);
  const req = { symbol: sym.symbol, side, type, entry: parseFloat(entry), sl: parseFloat(sl), tp: tp ? parseFloat(tp) : null,
    risk_pct: risk ? parseFloat(risk) : undefined };

  useEffect(() => {
    let off = false;
    const t = window.setTimeout(() => {
      api.post<TradePreview>("/trade/preview", req).then((r) => {
        if (off) return;
        setPv(r);
        setErr(null);
        if (!risk && r.risk_req != null) setRisk(String(r.risk_req));
      }).catch((e) => !off && (setPv(null), setErr((e as Error).message)));
    }, 250);
    return () => {
      off = true;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, entry, sl, tp, risk]);

  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ status: string; lots: number; type: string }>("/trade/order", { ...req, client_id: clientId });
      onDone(`${side === "buy" ? "Buy" : "Sell"} ${r.lots} lots ${sym.symbol} · ${r.type} ${r.status}`);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const num = (v: string) => v.replace(/[^0-9.]/g, "");
  const money = (v: number | null | undefined) => (v == null ? "—" : `${v.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${pv?.currency ?? ""}`);

  return (
    <div className="modal-bg" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ticket">
        <header>
          <span className="ticket-title"><span className={`badge ${side}`}>{side}</span> <b>{sym.symbol}</b>
            {pv && <span className="badge soft">#{pv.account}</span>}</span>
          <button className="icon-btn" onClick={onClose}><X size={15} /></button>
        </header>
        <div className="ticket-body">
          <div className="seg wide">
            <button className={type === "market" ? "on" : ""} onClick={() => setType("market")}>Market now</button>
            <button className={type === "pending" ? "on" : ""} onClick={() => setType("pending")}>At entry (limit / stop)</button>
          </div>
          <div className="field-row">
            {type === "pending" && <label className="field"><span>Entry</span><input inputMode="decimal" value={entry} onChange={(e) => setEntry(num(e.target.value))} /></label>}
            <label className="field"><span>Stop loss</span><input inputMode="decimal" value={sl} onChange={(e) => setSl(num(e.target.value))} /></label>
            <label className="field"><span>Take profit</span><input inputMode="decimal" value={tp} onChange={(e) => setTp(num(e.target.value))} /></label>
            <label className="field"><span>Risk %</span><input inputMode="decimal" value={risk} onChange={(e) => setRisk(num(e.target.value))} /></label>
          </div>
          <div className="modal-grid">
            <div><span>Size</span><b>{pv ? `${pv.lots} lots` : "—"}</b></div>
            <div><span>Risk</span><b>{pv ? `${money(pv.risk)} (${pv.risk_pct}%)` : "—"}</b></div>
            <div><span>Reward</span><b>{pv?.reward != null ? `${money(pv.reward)} · ${pv.rr}R` : "—"}</b></div>
            <div><span>Order</span><b>{pv ? `${pv.type}${pv.type !== "market" ? ` @ ${fmtPrice(pv.entry, sym.digits)}` : ""}` : "—"}</b></div>
          </div>
          {pv && <p className="small muted">Bid {fmtPrice(pv.bid, sym.digits)} · Ask {fmtPrice(pv.ask, sym.digits)}{type === "market" && " — the stop and target keep their prices; size is measured from the ask/bid."}</p>}
          {pv?.reasons.map((r) => <div key={r} className="warn small"><ShieldAlert size={13} /> {r}</div>)}
          {err && <div className="warn small">{err}</div>}
        </div>
        <footer>
          <span className="small muted">Every order is logged on the Automation page.</span>
          <button className={`primary-btn ${side}`} disabled={!pv?.ok || busy} onClick={send}>
            {busy ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
            {side === "buy" ? "Buy" : "Sell"} {pv ? `${pv.lots} lots` : ""} {pv?.type === "market" ? "at market" : pv ? pv.type : ""}
          </button>
        </footer>
      </div>
    </div>
  );
}
