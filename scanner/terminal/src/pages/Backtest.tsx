import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, FlaskConical, Loader2, Play, Trash2, X, Zap } from "lucide-react";
import { CandlestickSeries, ColorType, LineStyle, createChart, createSeriesMarkers, type UTCTimestamp } from "lightweight-charts";
import { api } from "../api";
import type { Bar, BtJob, BtMeta, BtResult, BtStats, BtStrategy, BtTrade, SymbolInfo } from "../types";
import { PALETTE, useTheme } from "../lib/theme";
import { TF_SEC, dispTime, fmtPrice } from "../lib/time";
import { Page } from "./Soon";

const PRESETS: Record<string, string[]> = {
  "Fib portfolio (8)": ["USDJPY", "GBPJPY", "EURUSD", "GBPUSD", "NZDUSD", "CADCHF", "EURCHF", "EURCAD"],
  Majors: ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF"],
  "US indices": ["NAS100", "US30", "US500"],
  Gold: ["XAUUSD"],
  "NAS100 + Gold": ["NAS100", "XAUUSD"],
};
const pct = (v: number | null | undefined, d = 1) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(d)}%`);
const num = (v: number | null | undefined, d = 2) => (v == null ? "—" : v.toFixed(d));
const day = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "—");
const utc = (t: number) => new Date(t * 1000).toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " UTC";
const tone = (v: number) => (v > 0 ? "up" : v < 0 ? "down" : "");

function StatTable({ rows, live }: { rows: [string, string, string?][]; live?: boolean }) {
  return (
    <table className="stat-table">
      <thead><tr><th /><th>Backtest</th>{live && <th className="live">Live</th>}</tr></thead>
      <tbody>{rows.map(([k, v, cls]) => <tr key={k}><td>{k}</td><td className={cls}>{v}</td>{live && <td className="muted">—</td>}</tr>)}</tbody>
    </table>
  );
}
const statRows = (s: BtStats): [string, string, string?][] => [
  ["Net profit", pct(s.net_pct), tone(s.net_pct)],
  ["Profit factor", num(s.profit_factor)],
  ["Win rate", `${s.win_rate.toFixed(1)}%`],
  ["Max drawdown", `${s.max_dd_pct.toFixed(1)}%`, "down"],
  ["Trades", s.trades.toLocaleString()],
];

/* ---------- list + new backtest ---------- */
function NewBacktest({ meta, symbols, onStarted }: { meta: BtMeta; symbols: SymbolInfo[]; onStarted: (id: string) => void }) {
  const defaultsOf = (s: BtStrategy) => Object.fromEntries(Object.entries(s.params).map(([k, p]) => [k, p.default])) as Record<string, number | boolean | string>;
  const [form, setForm] = useState({
    name: "", strategy: "fib75", symbols: PRESETS["Fib portfolio (8)"], tf: "h1", start: "2020-01-01",
    end: new Date().toISOString().slice(0, 10), split: "2024-01-01", risk_pct: 1, mc_runs: 10000,
    params: defaultsOf(meta.strategies.fib75),
  });
  const strat = meta.strategies[form.strategy] || meta.strategies.fib75;
  const pickStrategy = (k: string) => {
    const s = meta.strategies[k];
    setForm({ ...form, strategy: k, params: defaultsOf(s), ...(s.defaults || {}) });
  };
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toggle = (s: string) => setForm({ ...form, symbols: form.symbols.includes(s) ? form.symbols.filter((x) => x !== s) : [...form.symbols, s] });
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ id: string }>("/backtests", form);
      onStarted(r.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const groups = useMemo(() => {
    const g: Record<string, SymbolInfo[]> = {};
    symbols.forEach((s) => (g[s.group] ||= []).push(s));
    return Object.entries(g);
  }, [symbols]);
  return (
    <section className="card new-bt">
      <header className="card-head"><span>Run a backtest</span>{!meta.engine && <span className="badge sell">engine missing</span>}<span className="badge gold"><Zap size={10} /> Rust engine</span></header>
      <div className="bt-form">
        <div className="col">
          <label className="field"><span>Strategy</span>
            <select value={form.strategy} onChange={(e) => pickStrategy(e.target.value)}>
              {Object.entries(meta.strategies).map(([k, s]) => <option key={k} value={k}>{s.name}</option>)}
            </select>
          </label>
          <p className="hint">{strat.about}</p>
          <label className="field"><span>Name (optional)</span><input value={form.name} placeholder="e.g. Fib 75 · H1 portfolio" onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <div className="field"><span>Timeframe</span>
            {strat.tfs ? (
              <div className="tf-pill inline fixed"><button className="on" disabled>{strat.tf_label}</button></div>
            ) : (
              <div className="tf-pill inline">{meta.timeframes.map((t) => <button key={t} className={form.tf === t ? "on" : ""} onClick={() => setForm({ ...form, tf: t })}>{t}</button>)}</div>
            )}
          </div>
          <div className="field-row">
            <label className="field"><span>From</span><input type="date" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></label>
            <label className="field"><span>To</span><input type="date" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} /></label>
          </div>
          <div className="field-row">
            <label className="field"><span>Out-of-sample from</span><input type="date" value={form.split} onChange={(e) => setForm({ ...form, split: e.target.value })} /></label>
            <label className="field"><span>Risk per trade %</span><input inputMode="decimal" value={form.risk_pct} onChange={(e) => setForm({ ...form, risk_pct: +e.target.value.replace(/[^0-9.]/g, "") || 0 })} /></label>
          </div>
        </div>
        <div className="col">
          <div className="field"><span>Markets · {form.symbols.length}</span>
            <div className="chips">
              {Object.entries(PRESETS).map(([k, v]) => <button key={k} className="chip-btn preset" onClick={() => setForm({ ...form, symbols: v })}>{k}</button>)}
              <button className="chip-btn preset" onClick={() => setForm({ ...form, symbols: symbols.map((s) => s.symbol) })}>All 46</button>
            </div>
            <div className="sym-groups">
              {groups.map(([g, list]) => (
                <div key={g}><em>{g}</em>
                  <div className="chips">{list.map((s) => <button key={s.symbol} className={`chip-btn ${form.symbols.includes(s.symbol) ? "on" : ""}`} onClick={() => toggle(s.symbol)}>{s.symbol}</button>)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="col">
          <div className="field"><span>Strategy settings</span></div>
          <div className="params">
            {Object.entries(strat.params).map(([k, p]) => (
              <label key={k} className={`param ${p.type === "bool" ? "bool" : ""}`}>
                <span>{p.label}</span>
                {p.type === "bool" ? (
                  <input type="checkbox" checked={!!form.params[k]} onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: e.target.checked } })} />
                ) : p.type === "choice" ? (
                  <select value={String(form.params[k])} onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: e.target.value } })}>
                    {p.choices!.map((c, i) => <option key={c} value={c}>{p.labels?.[i] ?? c}</option>)}
                  </select>
                ) : (
                  <input type="number" step={p.step ?? 1} min={p.min} max={p.max} value={Number(form.params[k])}
                    onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: parseFloat(e.target.value) } })} />
                )}
              </label>
            ))}
          </div>
          {err && <div className="warn small">{err}</div>}
          <button className="primary-btn wide" disabled={busy || !form.symbols.length || !meta.engine} onClick={run}>
            {busy ? <Loader2 size={15} className="spin" /> : <Play size={15} />} Run backtest
          </button>
          <p className="footnote">First run on a market downloads its history from cTrader (cached afterwards); the engine itself runs in milliseconds.</p>
        </div>
      </div>
    </section>
  );
}

function JobCard({ j, meta, onOpen, onDelete }: { j: BtJob; meta: BtMeta | null; onOpen: () => void; onDelete: () => void }) {
  const s = j.settings;
  return (
    <section className="card bt-card" onClick={onOpen}>
      <div className="bt-meta">{(meta?.strategies[s.strategy]?.name || s.strategy).split(" (")[0]} · {meta?.strategies[s.strategy]?.tf_label || s.tf} · {s.symbols.length} market{s.symbols.length > 1 ? "s" : ""} · {day(s.start)} → {day(s.end)}</div>
      <div className="bt-title"><h3>{j.name}</h3>
        <button className="icon-btn" title="Delete" onClick={(e) => { e.stopPropagation(); if (window.confirm("Delete this backtest?")) onDelete(); }}><Trash2 size={14} /></button>
      </div>
      {j.status === "done" && j.summary ? (
        <>
          <StatTable rows={statRows(j.summary)} live />
          <p className="footnote">{s.risk_pct}% risk per trade, not compounded · {j.message}</p>
        </>
      ) : j.status === "error" ? (
        <div className="warn small">{j.message}</div>
      ) : (
        <div className="progress"><i style={{ width: `${Math.round(j.progress * 100)}%` }} /><span>{j.message}</span></div>
      )}
    </section>
  );
}

/* ---------- SVG charts ---------- */
function Equity({ r }: { r: BtResult }) {
  const W = 1000, H = 260, P = 34;
  const pts = r.equity;
  if (pts.length < 2) return <div className="empty small">Not enough trades for a curve.</div>;
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const lo = Math.min(0, ...pts.map((p) => p[1])), hi = Math.max(0, ...pts.map((p) => p[1]));
  const x = (t: number) => P + ((t - t0) / (t1 - t0 || 1)) * (W - 2 * P), y = (v: number) => H - P - ((v - lo) / (hi - lo || 1)) * (H - 2 * P);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="svg-chart">
      {ticks.map((v) => <g key={v}><line x1={P} x2={W - P} y1={y(v)} y2={y(v)} className="grid" /><text x={4} y={y(v) + 4} className="axis">{pct(v, 0)}</text></g>)}
      <line x1={P} x2={W - P} y1={y(0)} y2={y(0)} className="zero" />
      {r.split_at && r.split_at > t0 && r.split_at < t1 && (
        <g><line x1={x(r.split_at)} x2={x(r.split_at)} y1={P / 2} y2={H - P} className="split" />
          <text x={x(r.split_at) - 6} y={P / 2 + 10} className="axis" textAnchor="end">in sample</text>
          <text x={x(r.split_at) + 6} y={P / 2 + 10} className="axis">out of sample</text></g>
      )}
      <path d={`${d}L${x(t1)},${y(lo)}L${x(t0)},${y(lo)}Z`} className="area" />
      <path d={d} className="line" />
      <text x={P} y={H - 8} className="axis">{day(t0)}</text>
      <text x={W - P} y={H - 8} className="axis" textAnchor="end">{day(t1)}</text>
    </svg>
  );
}

function Fan({ r }: { r: BtResult }) {
  const mc = r.monte_carlo!;
  const W = 1000, H = 260, P = 34;
  const f = mc.fan, n = f[f.length - 1].k;
  const lo = Math.min(0, ...f.map((p) => Math.min(p.p5, p.actual))), hi = Math.max(...f.map((p) => Math.max(p.p95, p.actual)));
  const x = (k: number) => P + (k / n) * (W - 2 * P), y = (v: number) => H - P - ((v - lo) / (hi - lo || 1)) * (H - 2 * P);
  const band = (a: "p5" | "p25", b: "p95" | "p75") => `M${x(0)},${y(0)}` + f.map((p) => `L${x(p.k)},${y(p[b])}`).join("") +
    [...f].reverse().map((p) => `L${x(p.k)},${y(p[a])}`).join("") + `L${x(0)},${y(0)}Z`;
  const line = (k: "p50" | "actual") => `M${x(0)},${y(0)}` + f.map((p) => `L${x(p.k)},${y(p[k])}`).join("");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="svg-chart">
      {[lo, (lo + hi) / 2, hi].map((v) => <g key={v}><line x1={P} x2={W - P} y1={y(v)} y2={y(v)} className="grid" /><text x={4} y={y(v) + 4} className="axis">{pct(v, 0)}</text></g>)}
      <path d={band("p5", "p95")} className="band1" />
      <path d={band("p25", "p75")} className="band2" />
      <path d={line("p50")} className="median" />
      <path d={line("actual")} className="actual" />
      {[0.25, 0.5, 0.75, 1].map((q) => <text key={q} x={x(n * q)} y={H - 8} className="axis" textAnchor="middle">{Math.round(n * q)} trades</text>)}
    </svg>
  );
}

function DDHist({ r }: { r: BtResult }) {
  const mc = r.monte_carlo!;
  const W = 1000, H = 220, P = 30;
  const bins = mc.dd_hist, max = Math.max(...bins.map((b) => b[1])), w = bins.length > 1 ? bins[1][0] - bins[0][0] : 1;
  const top = bins[bins.length - 1][0] + w;
  const x = (v: number) => P + (v / top) * (W - 2 * P), bw = (W - 2 * P) / bins.length;
  const mark = (v: number, cls: string, label: string) => (
    <g><line x1={x(v)} x2={x(v)} y1={10} y2={H - P} className={cls} /><text x={x(v) + 4} y={20} className={`axis ${cls}`}>{label}</text></g>
  );
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="svg-chart">
      {bins.map(([v, c]) => <rect key={v} x={x(v) + 1} width={bw - 2} y={H - P - (c / max) * (H - 2 * P - 10)} height={(c / max) * (H - 2 * P - 10)} className="hbar" />)}
      {mark(mc.dd_actual_pct, "m-actual", `actual ${mc.dd_actual_pct.toFixed(1)}%`)}
      {mark(mc.dd_pct[2], "m-median", `median ${mc.dd_pct[2].toFixed(1)}%`)}
      {mark(mc.dd_pct[4], "m-p95", `95th ${mc.dd_pct[4].toFixed(1)}%`)}
      {[0.25, 0.5, 0.75].map((q) => <text key={q} x={x(top * q)} y={H - 8} className="axis" textAnchor="middle">{(top * q).toFixed(0)}%</text>)}
    </svg>
  );
}

function Calendar({ r }: { r: BtResult }) {
  const by = new Map(r.monthly.map((m) => [m.m, m]));
  const years = [...new Set(r.monthly.map((m) => m.m.slice(0, 4)))];
  const maxAbs = Math.max(1, ...r.monthly.map((m) => Math.abs(m.pct)));
  const splitM = r.split_at ? new Date(r.split_at * 1000).toISOString().slice(0, 7) : null;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return (
    <div className="cal">
      <div className="cal-row head"><span />{MONTHS.map((m) => <span key={m}>{m}</span>)}<span>Year</span></div>
      {years.map((y) => {
        const tot = r.monthly.filter((m) => m.m.startsWith(y)).reduce((s, m) => s + m.pct, 0);
        return (
          <div className="cal-row" key={y}><b>{y}</b>
            {MONTHS.map((_, i) => {
              const k = `${y}-${String(i + 1).padStart(2, "0")}`, m = by.get(k);
              const a = m ? Math.min(1, Math.abs(m.pct) / maxAbs) : 0;
              return <span key={k} className={`cal-cell ${m ? (m.pct >= 0 ? "pos" : "neg") : "empty"} ${splitM && k >= splitM ? "oos" : ""}`}
                style={m ? { ["--a" as string]: 0.15 + a * 0.6 } : undefined} title={m ? `${k}: ${pct(m.pct)} · ${m.n} trades` : ""}>{m ? pct(m.pct) : ""}</span>;
            })}
            <span className={`cal-year ${tone(tot)}`}>{pct(tot)}</span>
          </div>
        );
      })}
      <p className="footnote">Positive month · Negative month{splitM ? " · outlined = out of sample" : ""}</p>
    </div>
  );
}

/* ---------- trades ---------- */
function useBars(sym: string, tf: string, t: BtTrade, n = 90) {
  const [bars, setBars] = useState<Bar[] | null>(null);
  const sec = TF_SEC[tf as keyof typeof TF_SEC] || 3600;
  // long trades on small timeframes: widen the window so the entry stays in view
  const want = Math.min(Math.max(n, Math.ceil((t.t_exit - t.t_entry) / sec) + 50), 600);
  useEffect(() => {
    let off = false;
    api.get<{ bars: Bar[] }>(`/bars/${sym}/${tf}?n=${want}&before=${t.t_exit + 22 * sec}`).then((r) => !off && setBars(r.bars)).catch(() => !off && setBars([]));
    return () => {
      off = true;
    };
  }, [sym, tf, t.t_exit, want, sec]);
  return bars;
}

function MiniTrade({ t, tf, onOpen }: { t: BtTrade; tf: string; onOpen: () => void }) {
  const bars = useBars(t.symbol, tf, t);
  const W = 320, H = 150, P = 8, R = 44;
  let body = <div className="empty small">Loading…</div>;
  if (bars && bars.length > 5) {
    const lo = Math.min(t.stop, t.target, ...bars.map((b) => b.low)), hi = Math.max(t.stop, t.target, ...bars.map((b) => b.high));
    const x = (i: number) => P + (i / (bars.length - 1)) * (W - P - R), y = (v: number) => P + ((hi - v) / (hi - lo || 1)) * (H - 2 * P);
    const idx = (ts: number) => { let k = bars.findIndex((b) => b.time >= ts); if (k < 0) k = bars.length - 1; return k; };
    const ie = idx(t.t_entry), ix = idx(t.t_exit);
    const lab = (v: number, s: string, c: string) => <text x={W - R + 4} y={y(v) + 3} className={`tl ${c}`}>{s}</text>;
    body = (
      <svg viewBox={`0 0 ${W} ${H}`} className="mini">
        <rect x={x(ie)} y={P} width={Math.max(2, x(ix) - x(ie))} height={H - 2 * P} className="shade" />
        {bars.map((b, i) => <line key={i} x1={x(i)} x2={x(i)} y1={y(b.high)} y2={y(b.low)} className={b.close >= b.open ? "cu" : "cd"} />)}
        <line x1={x(ie)} x2={W - R} y1={y(t.target)} y2={y(t.target)} className="tp" />
        <line x1={x(ie)} x2={W - R} y1={y(t.stop)} y2={y(t.stop)} className="sl" />
        <line x1={x(ie)} x2={W - R} y1={y(t.entry)} y2={y(t.entry)} className="en" />
        <circle cx={x(ie)} cy={y(t.entry)} r="2.6" className="dot" />
        <circle cx={x(ix)} cy={y(t.exit)} r="2.6" className={t.r > 0 ? "dot-w" : "dot-l"} />
        {lab(t.target, "TP", "tp")}{lab(t.stop, "SL", "sl")}{lab(t.entry, "Entry", "en")}
      </svg>
    );
  } else if (bars) body = <div className="empty small">No candles</div>;
  return (
    <button className="trade-card" onClick={onOpen}>
      <div className="trade-chart">{body}</div>
      <div className="trade-foot"><span><b>{t.symbol} {t.dir === "long" ? "Long" : "Short"}</b> · {utc(t.t_entry)}</span><b className={tone(t.r)}>{t.r >= 0 ? "+" : ""}{t.r.toFixed(2)}R</b></div>
    </button>
  );
}

function TradeModal({ trades, i, tf, digits, onNav, onClose }: { trades: BtTrade[]; i: number; tf: string; digits: (s: string) => number; onNav: (i: number) => void; onClose: () => void }) {
  const t = trades[i];
  const bars = useBars(t.symbol, tf, t, 140);
  const el = useRef<HTMLDivElement>(null);
  const [theme] = useTheme();
  useEffect(() => {
    if (!el.current || !bars?.length) return;
    const p = PALETTE[theme];
    const chart = createChart(el.current, {
      autoSize: true, layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: p.text, fontFamily: "Inter Variable, Inter, sans-serif", fontSize: 11 },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true },
    });
    const s = chart.addSeries(CandlestickSeries, { upColor: p.up, downColor: p.down, borderUpColor: p.upBorder, borderDownColor: p.downBorder, wickUpColor: p.wickUp, wickDownColor: p.wickDown, priceLineVisible: false, lastValueVisible: false });
    s.setData(bars.map((b) => ({ time: dispTime(b.time) as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })));
    s.applyOptions({ priceFormat: { type: "price", precision: digits(t.symbol), minMove: 1 / 10 ** digits(t.symbol) } });
    s.createPriceLine({ price: t.target, color: "#1f9d55", lineStyle: LineStyle.Dashed, title: "TP", lineWidth: 1 });
    s.createPriceLine({ price: t.stop, color: "#d14343", lineStyle: LineStyle.Dashed, title: "SL", lineWidth: 1 });
    s.createPriceLine({ price: t.entry, color: p.labelText, lineStyle: LineStyle.Solid, title: "Entry", lineWidth: 1 });
    const near = (ts: number) => bars.reduce((a, b) => (Math.abs(b.time - ts) < Math.abs(a.time - ts) ? b : a)).time;
    createSeriesMarkers(s, [
      { time: dispTime(near(t.t_entry)) as UTCTimestamp, position: t.dir === "long" ? "belowBar" : "aboveBar", shape: t.dir === "long" ? "arrowUp" : "arrowDown", color: p.labelText, text: "Entry" },
      { time: dispTime(near(t.t_exit)) as UTCTimestamp, position: "aboveBar", shape: "circle", color: t.r > 0 ? "#1f9d55" : "#d14343", text: t.outcome },
    ]);
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [bars, t, theme, digits]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft" && i > 0) onNav(i - 1);
      if (e.key === "ArrowRight" && i < trades.length - 1) onNav(i + 1);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [i, trades.length, onNav, onClose]);
  const dg = digits(t.symbol);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header><b>{t.symbol} {t.dir === "long" ? "Long" : "Short"} · {utc(t.t_entry)}</b><button className="icon-btn" onClick={onClose}><X size={15} /></button></header>
        <div className="modal-chart" ref={el}>{!bars && <div className="empty small">Loading…</div>}</div>
        <div className="modal-grid">
          <div><span>Result</span><b className={tone(t.r)}>{t.r >= 0 ? "+" : ""}{t.r.toFixed(2)}R · {t.outcome}</b></div>
          <div><span>Entry</span><b>{fmtPrice(t.entry, dg)}</b></div>
          <div><span>Stop</span><b>{fmtPrice(t.stop, dg)}</b></div>
          <div><span>Target</span><b>{fmtPrice(t.target, dg)}</b></div>
          <div><span>Closed at</span><b>{fmtPrice(t.exit, dg)}</b></div>
          <div><span>Closed</span><b>{utc(t.t_exit)}</b></div>
        </div>
        <footer>
          <button className="ghost-btn" disabled={i <= 0} onClick={() => onNav(i - 1)}><ChevronLeft size={14} /> Newer</button>
          <span className="muted small">{i + 1} of {trades.length}</span>
          <button className="ghost-btn" disabled={i >= trades.length - 1} onClick={() => onNav(i + 1)}>Older <ChevronRight size={14} /></button>
        </footer>
      </div>
    </div>
  );
}

/* ---------- report ---------- */
function Report({ id, symbols, meta }: { id: string; symbols: SymbolInfo[]; meta: BtMeta | null }) {
  const [job, setJob] = useState<BtJob | null>(null);
  const [filter, setFilter] = useState<"all" | "win" | "loss">("all");
  const [shown, setShown] = useState(9);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    let off = false, timer = 0;
    const load = () => api.get<BtJob>(`/backtests/${id}`).then((j) => {
      if (off) return;
      setJob(j);
      if (j.status !== "done" && j.status !== "error") timer = window.setTimeout(load, 1000);
    }).catch(() => {});
    load();
    return () => {
      off = true;
      window.clearTimeout(timer);
    };
  }, [id]);
  const r = job?.result || null;
  const trades = useMemo(() => {
    const all = [...(r?.trades || [])].reverse();
    return filter === "all" ? all : all.filter((t) => (filter === "win" ? t.r > 0 : t.r <= 0));
  }, [r, filter]);
  const digits = (s: string) => symbols.find((x) => x.symbol === s)?.digits ?? 5;
  if (!job) return <Page crumb="Backtest" title="Backtest"><div className="empty">Loading…</div></Page>;
  const s = job.settings;
  const title = (
    <span className="crumb-back"><a href="#/backtest"><ArrowLeft size={13} /> Backtests</a></span>
  );
  if (!r) {
    return (
      <Page crumb="Backtest" title={job.name} aside={title}>
        <section className="card">
          {job.status === "error" ? <div className="warn">{job.message}</div> : (
            <><div className="progress big"><i style={{ width: `${Math.round(job.progress * 100)}%` }} /><span>{job.message}</span></div>
              <p className="footnote">History downloads once per market and timeframe; the Rust engine then runs in well under a second.</p></>
          )}
        </section>
      </Page>
    );
  }
  const sm = r.summary, mc = r.monte_carlo;
  const kpis: [string, string, string?][] = [
    ["Net profit", pct(sm.net_pct), tone(sm.net_pct)], ["Profit factor", num(sm.profit_factor)], ["Win rate", `${sm.win_rate.toFixed(1)}%`],
    ["Max drawdown", `${sm.max_dd_pct.toFixed(1)}%`], ["Trades", sm.trades.toLocaleString()], ["Avg trade", `${sm.avg_r >= 0 ? "+" : ""}${sm.avg_r.toFixed(2)}R`, tone(sm.avg_r)],
    ["Avg hold", `${sm.avg_hold_h.toFixed(0)} h`], ["Recovery factor", num(sm.recovery_factor)],
  ];
  return (
    <Page crumb="Backtest" title={job.name} aside={title}
      intro={<>{(meta?.strategies[s.strategy]?.name || s.strategy)} on {s.symbols.length} market{s.symbols.length > 1 ? "s" : ""} ({s.symbols.join(", ")}), {meta?.strategies[s.strategy]?.tf_label || `${r.tf.toUpperCase()} candles`}, {day(s.start)} → {day(s.end)}. {s.risk_pct}% risk per trade, not compounded; costs included.</>}>
      <div className="kpis">{kpis.map(([k, v, c]) => <div key={k} className="kpi"><span>{k}</span><b className={c}>{v}</b></div>)}</div>
      <p className="engine-note"><Zap size={12} /> {r.engine} · {r.bars.toLocaleString()} candles · engine {r.elapsed_ms.toFixed(0)} ms (incl. {mc?.runs.toLocaleString() || 0} Monte Carlo runs) · data load {r.load_s}s</p>

      <section className="card report"><header className="card-head"><span>01 · Equity curve</span></header><Equity r={r} /></section>
      <section className="card report"><header className="card-head"><span>02 · Monthly P&amp;L</span></header><Calendar r={r} /></section>
      <div className="cards two">
        <section className="card report"><header className="card-head"><span>03 · Portfolio composition</span></header>
          <table className="table compact"><thead><tr><th>Pair</th><th>Trades</th><th>Win</th><th>Profit factor</th><th>Net</th></tr></thead>
            <tbody>{Object.entries(r.by_symbol).sort((a, b) => b[1].net_pct - a[1].net_pct).map(([k, v]) => (
              <tr key={k}><td><b>{k}</b></td><td>{v.trades}</td><td>{v.trades ? `${v.win_rate.toFixed(0)}%` : "—"}</td><td>{num(v.profit_factor)}</td><td className={tone(v.net_pct)}>{pct(v.net_pct)}</td></tr>))}</tbody></table>
        </section>
        <section className="card report"><header className="card-head"><span>04 · In sample vs out of sample</span></header>
          {r.in_sample && r.out_sample ? (
            <table className="table compact"><thead><tr><th>Segment</th><th>Trades</th><th>Win</th><th>PF</th><th>Max DD</th><th>Net</th></tr></thead>
              <tbody>{([["In sample", r.in_sample], ["Out of sample", r.out_sample], ["All", sm]] as [string, BtStats][]).map(([k, v]) => (
                <tr key={k}><td><b>{k}</b></td><td>{v.trades}</td><td>{v.trades ? `${v.win_rate.toFixed(0)}%` : "—"}</td><td>{num(v.profit_factor)}</td><td>{v.max_dd_pct.toFixed(1)}%</td><td className={tone(v.net_pct)}>{pct(v.net_pct)}</td></tr>))}</tbody></table>
          ) : <div className="empty small">No out-of-sample split set.</div>}
          <p className="footnote">Split at {day(r.split_at)}. A strategy is only worth trading if the out-of-sample years hold up without retuning.</p>
        </section>
      </div>
      {mc && (
        <>
          <section className="card report"><header className="card-head"><span>05 · Monte Carlo: {mc.runs.toLocaleString()} alternative histories</span></header>
            <div className="legend-row"><i className="lg band1" />5th–95th percentile<i className="lg band2" />25th–75th<i className="lg median" />Median simulation<i className="lg actual" />Actual backtest</div>
            <Fan r={r} />
            <p className="footnote">Each history draws the same trades at random (with replacement). The band shows how differently the same edge could have played out.</p>
          </section>
          <section className="card report"><header className="card-head"><span>Worst drawdown across simulations</span></header>
            <DDHist r={r} />
            <div className="cards two flat">
              <StatTable rows={[["Median max drawdown", `${mc.dd_pct[2].toFixed(1)}%`], ["95th percentile", `${mc.dd_pct[4].toFixed(1)}%`], ["99th percentile", `${mc.dd_pct[5].toFixed(1)}%`],
                ["P(drawdown > 20%)", `${mc.p_dd_over_20.toFixed(1)}%`], ["P(drawdown > 30%)", `${mc.p_dd_over_30.toFixed(1)}%`]]} />
              <StatTable rows={[["Simulations ending at a loss", `${mc.loss_runs.toLocaleString()} of ${mc.runs.toLocaleString()}`], ["5th percentile net", pct(mc.net_pct[0])],
                ["Median net", pct(mc.net_pct[2])], ["95th percentile net", pct(mc.net_pct[4])]]} />
            </div>
          </section>
        </>
      )}
      <section className="card report"><header className="card-head"><span>06 · Trades</span>
        <div className="seg">{(["all", "win", "loss"] as const).map((f) => <button key={f} className={filter === f ? "on" : ""} onClick={() => { setFilter(f); setShown(9); }}>{f === "all" ? "All" : f === "win" ? "Winners" : "Losers"}</button>)}</div>
        <span className="muted small">{trades.length} trades, newest first</span></header>
        <div className="trade-grid">{trades.slice(0, shown).map((t, i) => <MiniTrade key={`${t.symbol}${t.t_entry}`} t={t} tf={r.tf} onOpen={() => setOpen(i)} />)}</div>
        {shown < trades.length && <button className="ghost-btn center-btn" onClick={() => setShown(shown + 9)}>Show more</button>}
      </section>
      <section className="card report"><header className="card-head"><span>Settings used</span></header>
        <div className="chips">{Object.entries(r.params).map(([k, v]) => <span key={k} className="chip-btn static">{meta?.strategies[s.strategy]?.params[k]?.label || k}: <b>{String(v)}</b></span>)}</div>
        <p className="footnote">Disclosure: hypothetical, simulated results have inherent limitations — they are not actual trading, may under- or over-compensate for market factors such as liquidity and slippage, and are designed with the benefit of hindsight. Fills are simulated on {r.tf.toUpperCase()} candles; a candle touching both stop and target is counted as a stop.</p>
      </section>
      {open !== null && trades[open] && <TradeModal trades={trades} i={open} tf={r.tf} digits={digits} onNav={setOpen} onClose={() => setOpen(null)} />}
    </Page>
  );
}

export function BacktestPage({ id, symbols }: { id: string | null; symbols: SymbolInfo[] }) {
  const [meta, setMeta] = useState<BtMeta | null>(null);
  const [jobs, setJobs] = useState<BtJob[]>([]);
  useEffect(() => {
    api.get<BtMeta>("/backtests/meta").then(setMeta).catch(() => {});
  }, []);
  useEffect(() => {
    if (id) return;
    let off = false, timer = 0;
    const load = () => api.get<{ backtests: BtJob[] }>("/backtests").then((r) => {
      if (off) return;
      setJobs(r.backtests);
      if (r.backtests.some((j) => j.status !== "done" && j.status !== "error")) timer = window.setTimeout(load, 1500);
    }).catch(() => {});
    load();
    return () => {
      off = true;
      window.clearTimeout(timer);
    };
  }, [id]);
  if (id) return <Report id={id} symbols={symbols} meta={meta} />;
  return (
    <Page crumb="Backtest" title="Backtest" intro="Run any strategy over years of cTrader history with the Rust engine — full trade lists, monthly P&L, Monte Carlo and an out-of-sample check.">
      {meta && symbols.length > 0 && <NewBacktest meta={meta} symbols={symbols} onStarted={(bid) => (window.location.hash = `#/backtest/${bid}`)} />}
      <div className="bt-grid">
        {jobs.map((j) => <JobCard key={j.id} j={j} meta={meta} onOpen={() => (window.location.hash = `#/backtest/${j.id}`)}
          onDelete={() => api.del(`/backtests/${j.id}`).then(() => setJobs(jobs.filter((x) => x.id !== j.id)))} />)}
      </div>
      {!jobs.length && <section className="card plan-card"><header className="card-head"><span><FlaskConical size={12} /> No backtests yet</span></header>
        <p className="muted">Pick markets and a timeframe above and press Run. Results appear here as strategy cards.</p></section>}
    </Page>
  );
}
