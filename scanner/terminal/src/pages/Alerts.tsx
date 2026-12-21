import { useEffect, useMemo, useState } from "react";
import { Bell, BellRing, Crosshair, Radar, Trash2, Volume2, VolumeX } from "lucide-react";
import { api } from "../api";
import type { AlertFeed, PriceAlert, Quote, SymbolInfo } from "../types";
import { fmtPrice } from "../lib/time";
import { Page } from "./Soon";
import { PushCard } from "../components/PushCard";

const COND = { above: "Rises to", below: "Falls to", cross: "Crosses" } as const;
const ago = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
};

export function AlertsPage({ symbols, quotes, feed, markSeen, reload, admin }: {
  symbols: SymbolInfo[]; quotes: Record<string, Quote>; feed: AlertFeed | null; markSeen: () => void; reload: () => void; admin?: boolean;
}) {
  const [alerts, setAlerts] = useState<PriceAlert[]>([]);
  const [meta, setMeta] = useState({ email: false, login_is_email: false, live: true });
  const [form, setForm] = useState({ symbol: localStorage.getItem("nova.sym") || "NAS100", cond: "cross" as keyof typeof COND, price: "", note: "", email: false });
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<"setups" | "price">("setups");
  const [sound, setSound] = useState(localStorage.getItem("nova.sound") !== "off");
  const load = () => api.get<{ alerts: PriceAlert[]; email: boolean; login_is_email: boolean; live: boolean }>("/alerts").then((r) => {
    setAlerts(r.alerts);
    setMeta(r);
  }).catch(() => {});
  useEffect(() => {
    load();
    markSeen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const sym = symbols.find((s) => s.symbol === form.symbol);
  const bid = quotes[form.symbol]?.bid;
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api.post("/alerts", { ...form, price: parseFloat(form.price) });
      setForm({ ...form, price: "", note: "" });
      load();
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };
  const del = async (id: number) => {
    await api.del(`/alerts/${id}`).catch(() => {});
    load();
  };
  const toggleSound = () => {
    localStorage.setItem("nova.sound", sound ? "off" : "on");
    setSound(!sound);
  };
  const items = useMemo(() => {
    if (tab === "price") {
      return (feed?.price || []).map((e) => ({ key: `p${e.id}`, kind: "price", symbol: e.symbol, title: e.title, body: e.body, t: e.t }));
    }
    // live: only the A+ setups valid right now — an invalidated one drops out on the next refresh
    return (feed?.setups || []).map((x) => ({ key: `${x.kind}-${x.symbol}-${x.side}`, kind: x.kind, symbol: x.symbol, title: x.title, body: x.body, t: x.t }));
  }, [feed, tab]);
  const active = alerts.filter((a) => a.active), done = alerts.filter((a) => !a.active).slice(0, 20);
  const openChart = (s: string) => {
    localStorage.setItem("nova.sym", s);
    window.location.hash = "#/charts";
  };

  return (
    <Page crumb="Alerts" title="Alerts" intro="The live A+ IFVG setups and your price alerts — in the terminal and, once turned on, on your phone."
      aside={<button className="ghost-btn" onClick={toggleSound}>{sound ? <Volume2 size={13} /> : <VolumeX size={13} />} Sound {sound ? "on" : "off"}</button>}>
      <div className="alerts-grid">
        <div className="col">
          <PushCard admin={!!admin} />
          <form className="card" onSubmit={add}>
            <header className="card-head"><span>New price alert</span></header>
            <div className="field-row">
              <label className="field"><span>Market</span>
                <select value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value, price: "" })}>
                  {symbols.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol} — {s.spec.description || s.group}</option>)}
                </select>
              </label>
            </div>
            <div className="seg wide">
              {(Object.keys(COND) as (keyof typeof COND)[]).map((c) => (
                <button type="button" key={c} className={form.cond === c ? "on" : ""} onClick={() => setForm({ ...form, cond: c })}>{COND[c]}</button>
              ))}
            </div>
            <div className="field-row">
              <label className="field"><span>Price</span>
                <div className="input-group">
                  <input inputMode="decimal" value={form.price} placeholder={bid ? fmtPrice(bid, sym?.digits ?? 5).replace(/,/g, "") : ""}
                    onChange={(e) => setForm({ ...form, price: e.target.value.replace(/[^0-9.]/g, "") })} />
                  {bid && <button type="button" className="ghost-btn" onClick={() => setForm({ ...form, price: String(bid) })}><Crosshair size={13} /> Now</button>}
                </div>
              </label>
            </div>
            <label className="field"><span>Note (optional)</span><input value={form.note} maxLength={200} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
            <label className={`check-line ${meta.email && meta.login_is_email ? "" : "off"}`}>
              <input type="checkbox" checked={form.email} disabled={!(meta.email && meta.login_is_email)} onChange={(e) => setForm({ ...form, email: e.target.checked })} />
              <span>Also email me{!meta.email ? " (email not set up on the server yet)" : !meta.login_is_email ? " (your login is not an email address)" : ""}</span>
            </label>
            {err && <div className="warn small">{err}</div>}
            {!meta.live && <div className="warn small">Live prices are not streaming here, so alerts cannot fire on this server.</div>}
            <button className="primary-btn" disabled={!form.price}><BellRing size={15} /> Create alert</button>
          </form>

          <section className="card">
            <header className="card-head"><span>Active · {active.length}</span></header>
            {!active.length && <div className="empty small">No active alerts. Tip: select a horizontal line on the chart and press the bell.</div>}
            {active.map((a) => {
              const s = symbols.find((x) => x.symbol === a.symbol), q = quotes[a.symbol]?.bid;
              const dist = q != null && s ? (s.unit === "pips" ? `${((a.price - q) / s.pip).toFixed(1)} pips` : `${(a.price - q).toFixed(s.digits > 2 ? 2 : s.digits)}`) : "—";
              return (
                <div key={a.id} className="alert-row">
                  <Bell size={14} className="gold" />
                  <button className="link" onClick={() => openChart(a.symbol)}><b>{a.symbol}</b></button>
                  <span className="muted">{COND[a.cond]}</span>
                  <b className="mono">{fmtPrice(a.price, s?.digits ?? 5)}</b>
                  <span className="muted small">{dist} away</span>
                  <span className="grow small muted ellipsis">{a.note}</span>
                  <button className="icon-btn" title="Delete" onClick={() => del(a.id)}><Trash2 size={14} /></button>
                </div>
              );
            })}
            {!!done.length && <div className="list-label">Triggered</div>}
            {done.map((a) => (
              <div key={a.id} className="alert-row done">
                <Bell size={14} />
                <b>{a.symbol}</b><span className="muted">{COND[a.cond]}</span><b className="mono">{a.price}</b>
                <span className="grow small muted">{a.triggered_at ? ago(a.triggered_at) : ""}</span>
                <button className="icon-btn" title="Delete" onClick={() => del(a.id)}><Trash2 size={14} /></button>
              </div>
            ))}
          </section>
        </div>

        <section className="card feed-card">
          <header className="card-head">
            <span>{tab === "price" ? "Price alerts fired" : `A+ setups · ${items.length}`}</span>
            <div className="seg">
              {(["setups", "price"] as const).map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t === "setups" ? "A+ setups" : "Price"}</button>)}
            </div>
            <button className="icon-btn" title="Refresh" onClick={reload}><Radar size={13} /></button>
          </header>
          {tab === "setups" && <p className="small muted feed-note">Live: an A+ setup shows here while it is valid — waiting for its IFVG, then while its trade runs — and disappears once the zone breaks, the window ends or the trade closes.</p>}
          <div className="feed">
            {items.map((it) => (
              <button key={it.key} className={`feed-item ${it.kind === "price" ? "price" : "scanner"} ${it.kind}`} onClick={() => openChart(it.symbol)}>
                <span className="toast-ic">{it.kind === "price" ? <Bell size={14} /> : <Radar size={14} />}</span>
                <span className="feed-txt"><b>{it.title}</b><em>{it.body}</em></span>
                <span className="small muted">{tab === "price" ? ago(it.t) : `since ${ago(it.t)}`}</span>
              </button>
            ))}
            {!items.length && <div className="empty small">{tab === "price" ? "No price alert has fired yet." : "No valid A+ setup right now. One appears here the moment it forms."}</div>}
          </div>
        </section>
      </div>
    </Page>
  );
}
