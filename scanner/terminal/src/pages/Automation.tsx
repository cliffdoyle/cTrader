import { useCallback, useEffect, useState } from "react";
import { Check, Link2, Loader2, OctagonX, Power, RefreshCw, ShieldCheck, Signal, X } from "lucide-react";
import { api } from "../api";
import type { TradeSettings, TradeState, User } from "../types";
import { TradesCard } from "../components/TradeJournal";
import { Page } from "./Soon";

const nyTime = (unix: number) => new Date(unix * 1000).toLocaleString("en-GB", { timeZone: "America/New_York", day: "2-digit", month: "short",
  hour: "2-digit", minute: "2-digit" });
const ago = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : nyTime(Date.parse(iso) / 1000);
};
const money = (v: number | null | undefined, ccy = "") => (v == null ? "—" : `${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${ccy}`.trim());
const LIMITS: [keyof TradeSettings, string, string][] = [
  ["max_risk_pct", "Max risk per trade (%)", "Orders risking more at the stop are refused (server-side)."],
  ["default_risk_pct", "Default risk (%)", "Used by the order ticket and approved signals."],
  ["daily_loss_pct", "Daily loss limit (%)", "Equity vs 17:00 New York; reached = no new orders until the next day."],
  ["max_positions", "Max open positions + orders", ""],
];

export function Automation({ user }: { user: User }) {
  const [st, setSt] = useState<TradeState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<{ login: string; live: boolean; broker?: string }[] | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const load = useCallback(() => api.get<TradeState>("/trade/state").then((r) => {
    setSt(r);
    setErr(null);
  }).catch((e) => setErr((e as Error).message)), []);
  useEffect(() => {
    if (user.role !== "admin") return;
    load();
    const t = window.setInterval(() => document.visibilityState === "visible" && load(), 3000);
    return () => window.clearInterval(t);
  }, [load, user.role]);
  useEffect(() => {
    if (st && !Object.keys(form).length) setForm(Object.fromEntries(LIMITS.map(([k]) => [k, String(st.settings[k])])));
  }, [st, form]);

  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      if (done) setMsg(done);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const save = (changes: Partial<TradeSettings>, done?: string) => act("settings", () => api.post("/trade/settings", changes), done);
  const connect = () => act("connect", async () => {
    const r = await api.post<{ url: string }>("/trade/connect", {});
    window.location.href = r.url;
  });
  const listAccounts = () => act("accounts", async () => setAccounts((await api.get<{ accounts: typeof accounts }>("/trade/accounts")).accounts));

  if (user.role !== "admin") {
    return <Page crumb="Automation" title="Automation" intro="Order placement is limited to the admin for now." />;
  }
  const s = st?.settings, acc = st?.account, day = st?.day;
  const pending = (st?.signals || []).filter((x) => x.status === "pending");
  return (
    <Page crumb="Automation" title="Automation"
      intro="Trade from the chart's long/short tool and approve strategy signals on one connected cTrader account. Every order passes the risk guards below and is logged."
      aside={acc ? <span className={`badge ${acc.live ? "sell" : "buy"}`}>{acc.live ? "Live" : "Demo"} · #{acc.login}</span> : undefined}>
      {err && <div className="warn small page-msg">{err}</div>}
      {msg && <div className="ok-msg small page-msg" onClick={() => setMsg(null)}>{msg}</div>}
      {st && !st.app_ready && <div className="warn small page-msg">The cTrader Open API app is not configured on this server.</div>}
      <div className="alerts-grid auto-grid">
        <div className="col">
          <section className="card">
            <header className="card-head"><span>Trading account</span><span className="grow" />
              {st?.connected && <button className="icon-btn" title="Reconnect / grant again" onClick={connect}><Link2 size={13} /></button>}</header>
            {!st && <div className="empty small"><Loader2 size={14} className="spin" /> Loading…</div>}
            {st && !st.connected && (
              <>
                <p className="small muted">Grant this app <b>trading</b> permission on your cTrader ID. It is separate from the read-only connection that feeds the charts, and you choose which account it may trade.</p>
                <button className="primary-btn" disabled={busy === "connect" || !st.app_ready} onClick={connect}><Link2 size={15} /> Connect cTrader account</button>
              </>
            )}
            {st?.connected && (
              <>
                {acc ? (
                  <div className="modal-grid tight">
                    <div><span>Balance</span><b>{money(acc.balance, acc.currency)}</b></div>
                    <div><span>Equity</span><b>{money(acc.equity, acc.currency)}</b></div>
                    <div><span>Broker</span><b>{acc.broker || "—"}</b></div>
                    <div><span>Leverage</span><b>1:{acc.leverage}</b></div>
                  </div>
                ) : <p className="small muted">Choose the account trading may use (a demo account first).</p>}
                <div className="field-row">
                  {accounts ? (
                    <label className="field"><span>Account</span>
                      <select value={s?.account || ""} onChange={(e) => save({ account: e.target.value }, "Account saved — trading stays off until you switch it on")}>
                        <option value="">— choose —</option>
                        {accounts.map((a) => (
                          <option key={a.login} value={a.login} disabled={a.live && !st.allow_live}>
                            #{a.login} · {a.live ? "LIVE" : "demo"} {a.broker ? `· ${a.broker}` : ""}{a.live && !st.allow_live ? " (blocked)" : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : <button className="ghost-btn" disabled={busy === "accounts"} onClick={listAccounts}>{busy === "accounts" ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {s?.account ? "Change account" : "Choose account"}</button>}
                </div>
              </>
            )}
          </section>

          {st?.connected && s?.account && (
            <section className="card">
              <header className="card-head"><span>Trading</span><span className="grow" />
                <span className={`badge ${s.enabled ? "buy" : "soft"}`}>{s.enabled ? "On" : "Off"}</span></header>
              <div className="trade-controls">
                <button className={`ghost-btn ${s.enabled ? "" : "go"}`} disabled={busy === "settings"}
                  onClick={() => save({ enabled: !s.enabled }, s.enabled ? "Trading switched off" : "Trading switched on")}>
                  <Power size={13} /> {s.enabled ? "Switch off" : "Switch on"}
                </button>
                <button className="ghost-btn danger" disabled={busy === "kill"} onClick={() => {
                  if (window.confirm("Kill switch: switch trading off, cancel every pending order and close every position now?")) {
                    act("kill", () => api.post("/trade/kill", {}), "Kill switch done");
                  }
                }}><OctagonX size={13} /> Kill switch</button>
              </div>
              {day && (
                <div className="day-bar">
                  <div className="row"><span>Today (since 17:00 New York)</span><b className={day.pnl >= 0 ? "up" : "down"}>{money(day.pnl, acc?.currency)} · {day.pct.toFixed(2)}%</b></div>
                  <div className="meter"><i style={{ width: `${Math.min(100, Math.max(0, (-day.pct / day.limit_pct) * 100))}%` }} /></div>
                  <div className="row small muted"><span>Daily loss limit −{day.limit_pct}%</span><span>{day.halted ? "HALTED until 17:00 New York" : "ok"}</span></div>
                </div>
              )}
            </section>
          )}

          {s && st?.connected && (
            <section className="card">
              <header className="card-head"><span>Risk limits</span><ShieldCheck size={14} className="gold" /></header>
              {LIMITS.map(([k, label, hint]) => (
                <label key={k} className="field"><span>{label}</span>
                  <input inputMode="decimal" value={form[k] ?? ""} onChange={(e) => setForm({ ...form, [k]: e.target.value.replace(/[^0-9.]/g, "") })} />
                  {hint && <em className="hint">{hint}</em>}
                </label>
              ))}
              <button className="ghost-btn" disabled={busy === "settings"} onClick={() => save(Object.fromEntries(LIMITS.map(([k]) => [k, parseFloat(form[k])])) as Partial<TradeSettings>, "Risk limits saved")}>
                <Check size={13} /> Save limits
              </button>
            </section>
          )}
        </div>

        <div className="col">
          <section className="card table-card">
            <header className="card-head pad"><span>Positions · {st?.positions?.length ?? 0}</span></header>
            {!st?.positions?.length ? <div className="empty small pad">No open positions.</div> : (
              <table className="table compact">
                <thead><tr><th>Market</th><th>Side</th><th>Lots</th><th>Entry</th><th>SL</th><th>TP</th><th>P/L</th><th /></tr></thead>
                <tbody>
                  {st.positions.map((p) => (
                    <tr key={p.id}>
                      <td><b>{p.symbol}</b><div className="small muted">{nyTime(p.opened)}</div></td>
                      <td><span className={`badge ${p.side}`}>{p.side}</span></td>
                      <td>{p.lots}</td><td className="mono">{p.entry}</td><td className="mono">{p.sl ?? "—"}</td><td className="mono">{p.tp ?? "—"}</td>
                      <td className={p.pnl >= 0 ? "up" : "down"}><b>{money(p.pnl)}</b></td>
                      <td className="actions">
                        <button className="ghost-btn" onClick={() => {
                          const sl = window.prompt("New stop loss", String(p.sl ?? ""));
                          if (sl) act(`a${p.id}`, () => api.post(`/trade/positions/${p.id}/amend`, { sl: parseFloat(sl), tp: p.tp }), "Stop moved");
                        }}>SL</button>
                        <button className="ghost-btn danger" disabled={busy === `c${p.id}`} onClick={() => {
                          if (window.confirm(`Close ${p.side} ${p.lots} lots ${p.symbol} at the market?`)) act(`c${p.id}`, () => api.post(`/trade/positions/${p.id}/close`, {}), "Close sent");
                        }}>Close</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!!st?.orders?.length && (
              <>
                <div className="list-label pad">Pending orders</div>
                <table className="table compact">
                  <tbody>
                    {st.orders.map((o) => (
                      <tr key={o.id}>
                        <td><b>{o.symbol}</b></td><td><span className={`badge ${o.side}`}>{o.side} {o.type}</span></td><td>{o.lots} @ <b className="mono">{o.price}</b></td>
                        <td className="mono small">SL {o.sl ?? "—"} · TP {o.tp ?? "—"}</td>
                        <td className="actions"><button className="ghost-btn danger" onClick={() => act(`o${o.id}`, () => api.post(`/trade/orders/${o.id}/cancel`, {}), "Order cancelled")}>Cancel</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>

          <TradesCard />

          <section className="card">
            <header className="card-head"><span>Signals · IFVG playbook (4H, Asian + NY)</span><span className="grow" />
              {s && (
                <div className="seg">
                  <button className={s.signals === "auto" ? "on" : ""} onClick={() => {
                    if (window.confirm("Auto: every new IFVG entry on any market is sent at the market straight away (default risk, all guards apply). Switch on?")) save({ signals: "auto" }, "Auto mode on");
                  }}>Auto</button>
                  <button className={s.signals === "approve" ? "on" : ""} onClick={() => save({ signals: "approve" })}>Ask me</button>
                  <button className={s.signals === "off" ? "on" : ""} onClick={() => save({ signals: "off" })}>Off</button>
                </div>
              )}
            </header>
            <p className="small muted">The Rust engine watches all {st?.engine?.markets ?? 46} markets on the broker's live 1m candles. Rule (since 26 Dec): daily bias → the <b>first touch of an untouched 4H FVG</b> (≤ 20 days old) since 17:00 NY and the zone holds → in the Asian (20:00–00:00) or NY (08:30–12:00) window a marked high/low is swept → a 1–5m candle closes through the leg's newest FVG, at most 2× the 1H ATR beyond the zone; stop beyond the leg (≥ 1× the 5m ATR), target the nearest 1H swing ≥ 1.5R; 2 trades a day, stop after 2 losses or a win. An entry is {s?.signals === "auto" ? <b>placed at once</b> : s?.signals === "approve" ? <>shown here for 10 minutes — <b>Approve</b> places it</> : "only alerted"} at your default risk. Backtest 2020→2026: NAS100 +0.32 R/trade (201 trades, 2026 −0.52 R); XAUUSD, US30, US500 negative (−0.20 R); forex untested.</p>
            {st?.engine && <p className="small muted"><Signal size={12} /> Engine {st.engine.status}{st.engine.status === "loading" ? ` ${st.engine.loaded}/${st.engine.markets}` : ""} · last scan {st.engine.last_scan ? nyTime(st.engine.last_scan) : "—"} NY{st.engine.scan_ms != null ? ` (${st.engine.scan_ms} ms)` : ""}{st.engine.error ? ` · ${st.engine.error}` : ""}</p>}
            {!pending.length && <div className="empty small">No signal waiting.</div>}
            {pending.map((x) => {
              const left = Math.max(0, Math.round((x.expires_at * 1000 - Date.now()) / 60000));
              const rr = Math.abs(x.target - x.entry) / Math.abs(x.entry - x.stop);
              return (
                <div key={x.id} className="signal-row">
                  <span className={`badge ${x.dir === "long" ? "buy" : "sell"}`}>{x.dir}</span>
                  <b>{x.symbol}</b>
                  <span className="mono small">E {x.entry} · SL {x.stop} · TP {x.target} · {rr.toFixed(1)}R</span>
                  <span className="grow small muted">{left} min left</span>
                  <button className="ghost-btn go" disabled={busy === x.id} onClick={() => act(x.id, () => api.post(`/trade/signals/${encodeURIComponent(x.id)}/approve`, {}), "Signal sent to the market")}>
                    {busy === x.id ? <Loader2 size={13} className="spin" /> : <Check size={13} />} Approve
                  </button>
                  <button className="icon-btn" title="Reject" onClick={() => act(`r${x.id}`, () => api.post(`/trade/signals/${encodeURIComponent(x.id)}/reject`, {}))}><X size={14} /></button>
                </div>
              );
            })}
            {(st?.signals || []).filter((x) => x.status !== "pending").slice(0, 6).map((x) => (
              <div key={x.id} className="signal-row done">
                <span className="badge soft">{x.dir}</span><span className="small">{x.symbol} {nyTime(x.t_entry)}</span>
                <span className="grow small muted ellipsis">{x.status} {x.message && `· ${x.message}`}</span>
              </div>
            ))}
          </section>

          <section className="card">
            <header className="card-head"><span>Activity</span></header>
            <div className="trade-log">
              {(st?.log || []).map((l) => (
                <div key={l.id} className={`log-row ${l.status}`}>
                  <span className="small muted">{ago(l.t)}</span>
                  <span className="badge soft">{l.kind}</span>
                  {l.symbol && <b>{l.symbol}</b>}
                  {l.side && <span className={`badge ${l.side}`}>{l.side}</span>}
                  <span className="grow small ellipsis" title={l.message}>{l.status} · {l.message}</span>
                </div>
              ))}
              {!st?.log?.length && <div className="empty small">Nothing yet.</div>}
            </div>
          </section>
        </div>
      </div>
    </Page>
  );
}
