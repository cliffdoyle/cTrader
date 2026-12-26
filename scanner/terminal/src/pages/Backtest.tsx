import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, ChevronDown, ChevronLeft, ChevronRight, FlaskConical, Info, Loader2, Play, Trash2, X, Zap } from "lucide-react";
import { api } from "../api";
import type { BtJob, BtMeta, BtResult, BtStats, BtStrategy, BtTrade, LabResult, LabStats, SymbolInfo } from "../types";
import { useTheme } from "../lib/theme";
import { fmtPrice } from "../lib/time";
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

/* ---------- explanations ---------- */
const GENERAL = {
  strategy: "The set of rules the engine applies to every candle. Each strategy is explained in the guide below the form.",
  name: "Optional label for the result card. Left empty, the name is built from the strategy and its main settings.",
  tf: "The candles the strategy reads AND checks fills on. Smaller timeframes = more setups and more precise fills, but more data.",
  tfFixed: "Multi-timeframe strategies always read the same timeframes, so there is nothing to choose.",
  period: "The period tested. The same rules and settings run on every candle from From to To — nothing is learnt or changed along the way. More years = more trades = a more trustworthy answer.",
  split: "Does NOT change any trade. It only sorts the finished trades into two groups: before this date (in sample — the years you tune settings on) and from it on (out of sample — the check). A real edge stays positive in both.",
  risk: "How much of the starting balance each trade risks (= 1R). Results are added up, not compounded, so this only scales the % figures — it never changes which trades happen.",
  markets: "Every chosen market is tested with the same settings and the results are combined. Each market's spread and commission are included.",
};

function Help({ text, side = "left" }: { text: string; side?: "left" | "right" }) {
  return (
    <span className={`help ${side}`} tabIndex={0} role="button" aria-label={text} onClick={(e) => e.preventDefault()}>
      <Info size={12} />
      <span className="help-pop" role="tooltip">{text}</span>
    </span>
  );
}

function Guide({ ref, strat, open, onToggle }: { ref: React.Ref<HTMLElement>; strat: BtStrategy; open: boolean; onToggle: () => void }) {
  return (
    <section ref={ref} id="bt-guide" className="card guide">
      <header className="card-head">
        <span><BookOpen size={12} /> Guide · {strat.name.split(" (")[0]}</span>
        <button className="ghost-btn small" onClick={onToggle}>{open ? "Hide" : "Show"} guide <ChevronDown size={13} className={open ? "flip" : ""} /></button>
      </header>
      {open && (
        <div className="guide-grid">
          <div>
            <h4>How it works</h4>
            <p className="guide-about">{strat.about}</p>
            {strat.guide && <ol className="guide-steps">{strat.guide.map((g, i) => <li key={i}>{g}</li>)}</ol>}
            {strat.tested && <p className="guide-tested"><b>Tested so far:</b> {strat.tested}</p>}
            <h4>Reading the result</h4>
            <ul className="guide-notes">
              <li><b>R</b> = the amount risked on a trade. +2R = won twice the risk; −1R = a full stop-out. Costs are already taken off.</li>
              <li><b>Profit factor</b> = money won ÷ money lost. Below 1 loses; 1.3+ is the bar a strategy should clear.</li>
              <li><b>Avg trade</b> is the key number: aim for +0.15R or more, on 200+ trades, in sample AND out of sample.</li>
              <li><b>Max drawdown</b> = the deepest fall from a peak. Prop firms usually stop you at about 10%.</li>
              <li><b>Monte Carlo</b> reshuffles the same trades 10,000 times to show how bad the drawdown could have been with a different order of wins and losses.</li>
            </ul>
          </div>
          <div>
            <h4>Settings explained</h4>
            <dl className="guide-settings">
              {Object.entries(strat.params).map(([k, p]) => (
                <div key={k}><dt>{p.label} <em>default {p.type === "choice" ? p.labels?.[p.choices!.indexOf(String(p.default))] ?? String(p.default) : p.type === "bool" ? (p.default ? "on" : "off") : String(p.default)}</em></dt><dd>{p.help}</dd></div>
              ))}
              <div><dt>From / To</dt><dd>{GENERAL.period}</dd></div>
              <div><dt>Out-of-sample from</dt><dd>{GENERAL.split}</dd></div>
              <div><dt>Risk per trade %</dt><dd>{GENERAL.risk}</dd></div>
            </dl>
          </div>
        </div>
      )}
    </section>
  );
}

/* ---------- list + new backtest ---------- */
function NewBacktest({ meta, symbols, onStarted }: { meta: BtMeta; symbols: SymbolInfo[]; onStarted: (id: string) => void }) {
  const defaultsOf = (s: BtStrategy) => Object.fromEntries(Object.entries(s.params).map(([k, p]) => [k, p.default])) as Record<string, number | boolean | string>;
  // a strategy the live engine trades opens on the live rule; its plain defaults stay one click away
  const startParams = (k: string) => ({ ...defaultsOf(meta.strategies[k]), ...(meta.presets?.[k]?.live || {}) });
  const [form, setForm] = useState({
    name: "", strategy: "fib75", symbols: PRESETS["Fib portfolio (8)"], tf: "h1", start: "2020-01-01",
    end: new Date().toISOString().slice(0, 10), split: "2024-01-01", risk_pct: 1, mc_runs: 10000,
    params: defaultsOf(meta.strategies.fib75),
  });
  const strat = meta.strategies[form.strategy] || meta.strategies.fib75;
  const [guide, setGuide] = useState(() => localStorage.getItem("nova.btGuide") !== "0");
  const guideRef = useRef<HTMLElement>(null);
  const showGuide = (v: boolean) => {
    setGuide(v);
    localStorage.setItem("nova.btGuide", v ? "1" : "0");
  };
  const pickStrategy = (k: string) => {
    const s = meta.strategies[k];
    setForm({ ...form, strategy: k, params: startParams(k), ...(s.defaults || {}) });
  };
  const live = meta.presets?.[form.strategy]?.live;
  const isLive = !!live && Object.entries(live).every(([k, v]) => form.params[k] === v);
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
    <>
    <section className="card new-bt">
      <header className="card-head"><span>Run a backtest</span>{!meta.engine && <span className="badge sell">engine missing</span>}<span className="badge gold"><Zap size={10} /> Rust engine</span></header>
      <div className="bt-form">
        <div className="col">
          <label className="field"><span>Strategy <Help text={GENERAL.strategy} /></span>
            <select value={form.strategy} onChange={(e) => pickStrategy(e.target.value)}>
              {Object.entries(meta.strategies).map(([k, s]) => <option key={k} value={k}>{s.name}</option>)}
            </select>
          </label>
          <p className="hint">{strat.about} <a href="#bt-guide" className="link" onClick={(e) => { e.preventDefault(); showGuide(true); setTimeout(() => guideRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }}>How it works ↓</a></p>
          <label className="field"><span>Name (optional) <Help text={GENERAL.name} /></span><input value={form.name} placeholder="e.g. Fib 75 · H1 portfolio" onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <div className="field"><span>Timeframe <Help text={strat.tfs ? `Fixed for this strategy: ${strat.tf_label}. ${GENERAL.tfFixed}` : GENERAL.tf} /></span>
            {strat.tfs ? (
              <div className="tf-pill inline fixed"><button className="on" disabled>{strat.tf_label}</button></div>
            ) : (
              <div className="tf-pill inline">{meta.timeframes.map((t) => <button key={t} className={form.tf === t ? "on" : ""} onClick={() => setForm({ ...form, tf: t })}>{t}</button>)}</div>
            )}
          </div>
          <div className="field-row">
            <label className="field"><span>From <Help text={GENERAL.period} /></span><input type="date" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></label>
            <label className="field"><span>To <Help text={GENERAL.period} /></span><input type="date" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} /></label>
          </div>
          <div className="field-row">
            <label className="field"><span>Out-of-sample from <Help text={GENERAL.split} /></span><input type="date" value={form.split} onChange={(e) => setForm({ ...form, split: e.target.value })} /></label>
            <label className="field"><span>Risk per trade % <Help text={GENERAL.risk} side="right" /></span><input inputMode="decimal" value={form.risk_pct} onChange={(e) => setForm({ ...form, risk_pct: +e.target.value.replace(/[^0-9.]/g, "") || 0 })} /></label>
          </div>
        </div>
        <div className="col">
          <div className="field"><span>Markets · {form.symbols.length} <Help text={GENERAL.markets} /></span>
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
          <div className="field"><span>Strategy settings <Help text="Hover or tap the ⓘ next to each setting, or read the guide below the form." side="right" /></span>
            {live && (
              <div className="chips">
                <button className={`chip-btn ${isLive ? "on" : "preset"}`} onClick={() => setForm({ ...form, params: startParams(form.strategy) })}>
                  {isLive ? "✓ Live rule (what the engine trades)" : "Reset to the live rule"}
                </button>
                <button className="chip-btn" onClick={() => setForm({ ...form, params: defaultsOf(strat) })}>Original playbook</button>
              </div>
            )}
          </div>
          <div className="params">
            {Object.entries(strat.params).map(([k, p]) => (
              <label key={k} className={`param ${p.type === "bool" ? "bool" : ""}`}>
                <span>{p.label}{p.help && <Help text={p.help} side="right" />}</span>
                {p.type === "bool" ? (
                  <input type="checkbox" checked={!!form.params[k]} onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: e.target.checked } })} />
                ) : p.type === "choice" ? (
                  <select value={String(form.params[k])} onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: e.target.value } })}>
                    {p.choices!.map((c, i) => <option key={c} value={c}>{p.labels?.[i] ?? c}</option>)}
                  </select>
                ) : (
                  <input type="number" step={p.step ?? 1} min={p.min} max={p.max} value={form.params[k] === "" ? "" : Number(form.params[k])}
                    onChange={(e) => setForm({ ...form, params: { ...form.params, [k]: e.target.value === "" ? "" : parseFloat(e.target.value) } })}
                    onBlur={(e) => e.target.value === "" && setForm({ ...form, params: { ...form.params, [k]: p.default } })} />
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
    <Guide ref={guideRef} strat={strat} open={guide} onToggle={() => showGuide(!guide)} />
    </>
  );
}

function JobCard({ j, meta, onOpen, onDelete, picking, picked, onPick }: {
  j: BtJob; meta: BtMeta | null; onOpen: () => void; onDelete: () => void; picking: boolean; picked: boolean; onPick: () => void;
}) {
  const s = j.settings;
  return (
    <section className={`card bt-card ${picking ? "picking" : ""} ${picked ? "picked" : ""}`} onClick={picking ? onPick : onOpen}>
      <div className="bt-meta">{(meta?.strategies[s.strategy]?.name || s.strategy).split(" (")[0]} · {meta?.strategies[s.strategy]?.tf_label || s.tf} · {s.symbols.length} market{s.symbols.length > 1 ? "s" : ""} · {day(s.start)} → {day(s.end)}</div>
      <div className="bt-title"><h3>{j.name}</h3>
        {picking ? <input type="checkbox" className="bt-check" checked={picked} readOnly aria-label="Select" />
          : <button className="icon-btn" title="Delete" onClick={(e) => { e.stopPropagation(); if (window.confirm("Delete this backtest?")) onDelete(); }}><Trash2 size={14} /></button>}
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

/* ---------- SVG charts (drawn at their real pixel width, so text never scales) ---------- */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Round axis values (1 / 2 / 2.5 / 5 × 10ⁿ) covering [lo, hi]. */
function niceTicks(lo: number, hi: number, n = 5) {
  const raw = (hi - lo || Math.abs(hi) || 1) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= Math.ceil(hi / step) * step + step / 2; v += step) out.push(+v.toFixed(10));
  return out;
}
const axPct = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Month-aligned time ticks (yearly when the range is long). */
function timeTicks(t0: number, t1: number, max = 8) {
  const d0 = new Date(t0 * 1000), months = (t1 - t0) / (30.44 * 86400);
  const step = [1, 2, 3, 6, 12, 24, 36].find((s) => months / s <= max) ?? 60;
  const out: { t: number; label: string }[] = [];
  let y = d0.getUTCFullYear(), m = Math.ceil((d0.getUTCMonth() + (d0.getUTCDate() > 1 ? 1 : 0)) / step) * step;
  for (;;) {
    y += Math.floor(m / 12);
    m %= 12;
    const t = Date.UTC(y, m, 1) / 1000;
    if (t > t1) break;
    if (t >= t0) out.push({ t, label: step >= 12 ? String(y) : `${MON[m]} ’${String(y).slice(2)}` });
    m += step;
  }
  return out;
}

function Equity({ r }: { r: BtResult }) {
  const [ref, W] = useWidth();
  const [hi, setHi] = useState<number | null>(null);
  const gid = useMemo(() => `eq${Math.random().toString(36).slice(2, 8)}`, []);
  const pts = r.equity;
  const H = 340, L = 62, R = 18, T = 30, B = 28, DDH = 72, GAP = 22;
  const data = useMemo(() => {
    let peak = 0;
    return pts.map(([t, v]) => {
      peak = Math.max(peak, v);
      return { t, v, dd: v - peak };
    });
  }, [pts]);
  if (pts.length < 2) return <div className="empty small">Not enough trades for a curve.</div>;
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const yt = niceTicks(Math.min(0, ...data.map((p) => p.v)), Math.max(0, ...data.map((p) => p.v)), 5);
  const lo = yt[0], top = yt[yt.length - 1];
  const ddt = niceTicks(Math.min(...data.map((p) => p.dd), -0.1), 0, 2);
  const ddLo = ddt[0];
  const mainB = H - B - DDH - GAP;
  const x = (t: number) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R);
  const y = (v: number) => T + ((top - v) / (top - lo || 1)) * (mainB - T);
  const yd = (v: number) => mainB + GAP + (v / (ddLo || -1)) * DDH;
  const line = data.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  const under = data.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${yd(p.dd).toFixed(1)}`).join("");
  const xt = timeTicks(t0, t1);
  const split = r.split_at && r.split_at > t0 && r.split_at < t1 ? x(r.split_at) : null;
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    if (px < L || px > W - R) return setHi(null);
    const t = t0 + ((px - L) / (W - L - R)) * (t1 - t0);
    let a = 0, b = data.length - 1;
    while (b - a > 1) {
      const m = (a + b) >> 1;
      if (data[m].t < t) a = m; else b = m;
    }
    setHi(Math.abs(data[a].t - t) < Math.abs(data[b].t - t) ? a : b);
  };
  const h = hi !== null ? data[hi] : null;
  return (
    <div ref={ref} className="chart-box" style={{ height: H }}>
      {W > 0 && (
        <svg width={W} height={H} className="svg-chart" onMouseMove={move} onMouseLeave={() => setHi(null)}>
          <defs>
            <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--gold)" stopOpacity="0.28" />
              <stop offset="100%" stopColor="var(--gold)" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {yt.map((v) => <g key={v}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v === 0 ? "zero" : "grid"} />
            <text x={L - 10} y={y(v) + 4} className="axis" textAnchor="end">{axPct(v)}</text></g>)}
          <path d={`${line}L${x(t1)},${y(0)}L${x(t0)},${y(0)}Z`} fill={`url(#${gid})`} />
          <path d={line} className="line" />
          <text x={L} y={mainB + GAP - 6} className="axis cap">Drawdown</text>
          {ddt.map((v) => <g key={`d${v}`}><line x1={L} x2={W - R} y1={yd(v)} y2={yd(v)} className="grid" />
            <text x={L - 10} y={yd(v) + 4} className="axis" textAnchor="end">{axPct(v)}</text></g>)}
          <path d={`${under}L${x(t1)},${yd(0)}L${x(t0)},${yd(0)}Z`} className="dd-area" />
          <path d={under} className="dd-line" />
          {xt.map((k) => <g key={k.t}><line x1={x(k.t)} x2={x(k.t)} y1={H - B} y2={H - B + 4} className="zero" />
            <text x={x(k.t)} y={H - 8} className="axis" textAnchor="middle">{k.label}</text></g>)}
          {split !== null && (
            <g>
              <line x1={split} x2={split} y1={T - 10} y2={H - B} className="split" />
              <text x={split - 8} y={T - 14} className="axis cap" textAnchor="end">← In sample</text>
              <text x={split + 8} y={T - 14} className="axis cap info">Out of sample →</text>
            </g>
          )}
          {h && (
            <g className="hover">
              <line x1={x(h.t)} x2={x(h.t)} y1={T} y2={H - B} />
              <circle cx={x(h.t)} cy={y(h.v)} r={4} className="dot-eq" />
              <circle cx={x(h.t)} cy={yd(h.dd)} r={3} className="dot-dd" />
            </g>
          )}
        </svg>
      )}
      {h && (
        <div className="chart-tip" style={{ left: Math.min(x(h.t) + 12, W - 170), top: T }}>
          <em>{day(h.t)}</em>
          <span>Equity <b className={tone(h.v)}>{axPct(+h.v.toFixed(1))}</b></span>
          <span>Drawdown <b className={h.dd < 0 ? "down" : ""}>{axPct(+h.dd.toFixed(1))}</b></span>
        </div>
      )}
    </div>
  );
}

function Fan({ r }: { r: BtResult }) {
  const [ref, W] = useWidth();
  const [hi, setHi] = useState<number | null>(null);
  const mc = r.monte_carlo!;
  const H = 300, L = 62, R = 18, T = 14, B = 28;
  const f = mc.fan, n = f[f.length - 1].k;
  const yt = niceTicks(Math.min(0, ...f.map((p) => Math.min(p.p5, p.actual))), Math.max(0, ...f.map((p) => Math.max(p.p95, p.actual))), 6);
  const lo = yt[0], top = yt[yt.length - 1];
  const x = (k: number) => L + (k / n) * (W - L - R), y = (v: number) => T + ((top - v) / (top - lo || 1)) * (H - T - B);
  const band = (a: "p5" | "p25", b: "p95" | "p75") => `M${x(0)},${y(0)}` + f.map((p) => `L${x(p.k)},${y(p[b])}`).join("") +
    [...f].reverse().map((p) => `L${x(p.k)},${y(p[a])}`).join("") + `L${x(0)},${y(0)}Z`;
  const line = (k: "p50" | "actual") => `M${x(0)},${y(0)}` + f.map((p) => `L${x(p.k)},${y(p[k])}`).join("");
  const xt = niceTicks(0, n, 5).filter((v) => v > 0 && v <= n);
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    if (px < L || px > W - R) return setHi(null);
    const k = ((px - L) / (W - L - R)) * n;
    setHi(f.reduce((best, p, i) => (Math.abs(p.k - k) < Math.abs(f[best].k - k) ? i : best), 0));
  };
  const h = hi !== null ? f[hi] : null;
  return (
    <div ref={ref} className="chart-box" style={{ height: H }}>
      {W > 0 && (
        <svg width={W} height={H} className="svg-chart" onMouseMove={move} onMouseLeave={() => setHi(null)}>
          {yt.map((v) => <g key={v}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v === 0 ? "zero" : "grid"} />
            <text x={L - 10} y={y(v) + 4} className="axis" textAnchor="end">{axPct(v)}</text></g>)}
          <path d={band("p5", "p95")} className="band1" />
          <path d={band("p25", "p75")} className="band2" />
          <path d={line("p50")} className="median" />
          <path d={line("actual")} className="actual" />
          {xt.map((v) => <text key={v} x={x(v)} y={H - 8} className="axis" textAnchor={x(v) > W - R - 30 ? "end" : "middle"}>{v.toLocaleString("en-US")} trades</text>)}
          {h && <g className="hover"><line x1={x(h.k)} x2={x(h.k)} y1={T} y2={H - B} /><circle cx={x(h.k)} cy={y(h.actual)} r={4} className="dot-act" /></g>}
        </svg>
      )}
      {h && (
        <div className="chart-tip" style={{ left: Math.min(x(h.k) + 12, W - 190), top: T + 6 }}>
          <em>After {h.k.toLocaleString("en-US")} trades</em>
          <span>Actual <b>{axPct(+h.actual.toFixed(1))}</b></span>
          <span>Median <b>{axPct(+h.p50.toFixed(1))}</b></span>
          <span>5th–95th <b>{axPct(+h.p5.toFixed(0))} … {axPct(+h.p95.toFixed(0))}</b></span>
        </div>
      )}
    </div>
  );
}

function DDHist({ r }: { r: BtResult }) {
  const [ref, W] = useWidth();
  const mc = r.monte_carlo!;
  const H = 230, L = 20, R = 20, T = 12, B = 28;
  const bins = mc.dd_hist, max = Math.max(...bins.map((b) => b[1])), w = bins.length > 1 ? bins[1][0] - bins[0][0] : 1;
  const marks = [
    { v: mc.dd_actual_pct, cls: "m-actual", label: "Actual backtest" },
    { v: mc.dd_pct[2], cls: "m-median", label: "Median simulation" },
    { v: mc.dd_pct[4], cls: "m-p95", label: "95th percentile" },
  ];
  // axis spans the filled bins (and the markers), not 0 → max: a losing system's drawdowns all sit far from zero
  const nz = bins.filter((b) => b[1] > 0);
  const a = Math.min(nz[0][0], ...marks.map((m) => m.v)), b = Math.max(nz[nz.length - 1][0] + w, ...marks.map((m) => m.v));
  const pad = (b - a) * 0.06 || 1, lo = Math.max(0, a - pad), top = b + pad;
  const x = (v: number) => L + ((v - lo) / (top - lo || 1)) * (W - L - R);
  const bh = (c: number) => (c / max) * (H - T - B);
  const xt = niceTicks(lo, top, 6).filter((v) => v >= lo && v <= top);
  return (
    <>
      <div className="legend-row marks">{marks.map((m) => <span key={m.cls}><i className={`lg ${m.cls}`} />{m.label} <b>{m.v.toLocaleString("en-US", { maximumFractionDigits: 1 })}%</b></span>)}</div>
      <div ref={ref} className="chart-box" style={{ height: H }}>
        {W > 0 && (
          <svg width={W} height={H} className="svg-chart">
            <line x1={L} x2={W - R} y1={H - B} y2={H - B} className="zero" />
            {bins.map(([v, c]) => c > 0 && (
              <rect key={v} x={x(v) + 1} width={Math.max(1, x(v + w) - x(v) - 2)} y={H - B - bh(c)} height={bh(c)} rx={2} className="hbar">
                <title>{`${v.toFixed(1)}–${(v + w).toFixed(1)}%: ${c.toLocaleString()} simulations`}</title>
              </rect>
            ))}
            {marks.map((m) => <line key={m.cls} x1={x(m.v)} x2={x(m.v)} y1={T} y2={H - B} className={`mark ${m.cls}`} />)}
            {xt.map((v) => <text key={v} x={x(v)} y={H - 8} className="axis" textAnchor="middle">{v.toLocaleString("en-US")}%</text>)}
          </svg>
        )}
      </div>
    </>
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

/* ---------- trades: annotated screenshots drawn on the server by the Rust chart ---------- */
const TFN: Record<number, string> = { 60: "1m", 120: "2m", 180: "3m", 240: "4m", 300: "5m", 900: "15m" };
const shotUrl = (id: string, idx: number, size: "thumb" | "full", dark: boolean) =>
  `/api/v2/backtests/${id}/shot?i=${idx}&size=${size}&dark=${dark ? 1 : 0}`;

function ShotCard({ id, t, onOpen }: { id: string; t: BtTrade; onOpen: () => void }) {
  const [theme] = useTheme();
  const [state, setState] = useState<"loading" | "ok" | "err">("loading");
  const ev = t.ev;
  return (
    <button className="trade-card shot" onClick={onOpen}>
      <div className="trade-shot">
        {state === "loading" && <div className="empty small">Rendering…</div>}
        {state === "err" && <div className="empty small">No chart</div>}
        <img loading="lazy" alt="" src={shotUrl(id, t.idx ?? 0, "thumb", theme === "dark")} style={state === "ok" ? undefined : { opacity: 0 }}
          onLoad={() => setState("ok")} onError={() => setState("err")} />
      </div>
      <div className="trade-foot">
        <span><b>{t.symbol} {t.dir === "long" ? "Long" : "Short"}</b> · {utc(t.t_entry)}
          {ev && <em> · {ev.window === "ny" ? "NY AM" : "Asian"} · {TFN[ev.inv.tf_secs] || ""} · {ev.sweep ? ev.sweep.kind : "no sweep"}</em>}</span>
        <b className={tone(t.r)}>{t.r >= 0 ? "+" : ""}{t.r.toFixed(2)}R</b>
      </div>
    </button>
  );
}

function TradeModal({ id, trades, i, digits, onNav, onClose }: { id: string; trades: BtTrade[]; i: number; digits: (s: string) => number; onNav: (i: number) => void; onClose: () => void }) {
  const t = trades[i];
  const [theme] = useTheme();
  const [loaded, setLoaded] = useState(false);
  const url = shotUrl(id, t.idx ?? 0, "full", theme === "dark");
  useEffect(() => setLoaded(false), [url]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft" && i > 0) onNav(i - 1);
      if (e.key === "ArrowRight" && i < trades.length - 1) onNav(i + 1);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [i, trades.length, onNav, onClose]);
  const dg = digits(t.symbol), ev = t.ev, risk = Math.abs(t.entry - t.stop);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <header><b>{t.symbol} {t.dir === "long" ? "Long" : "Short"} · {utc(t.t_entry)}</b>
          <span className="modal-actions"><a className="ghost-btn small" href={url} target="_blank" rel="noreferrer">Open full size</a>
            <button className="icon-btn" onClick={onClose}><X size={15} /></button></span></header>
        <div className="modal-shot">
          {!loaded && <div className="empty small">Rendering chart…</div>}
          <img src={url} alt="" onLoad={() => setLoaded(true)} style={loaded ? undefined : { opacity: 0 }} />
        </div>
        <div className="modal-grid">
          <div><span>Result</span><b className={tone(t.r)}>{t.r >= 0 ? "+" : ""}{t.r.toFixed(2)}R · {t.outcome}</b></div>
          <div><span>Entry</span><b>{fmtPrice(t.entry, dg)}</b></div>
          <div><span>Stop</span><b>{fmtPrice(t.stop, dg)} <em className="muted">({fmtPrice(risk, dg)})</em></b></div>
          <div><span>Target</span><b>{fmtPrice(t.target, dg)}</b></div>
          <div><span>Closed</span><b>{utc(t.t_exit)}</b></div>
          {ev && <>
            <div><span>Session</span><b>{ev.window === "ny" ? "NY morning" : "Asian"}</b></div>
            <div><span>Trigger</span><b>{TFN[ev.inv.tf_secs] || ev.inv.tf_secs + "s"} inversion</b></div>
            <div><span>Swept</span><b>{ev.sweep ? `${ev.sweep.kind} ${ev.sweep.side}` : "—"}</b></div>
            <div><span>HTF level</span><b>{ev.zone ? `${ev.zone.tf.toUpperCase()} FVG` : "—"}</b></div>
          </>}
        </div>
        <footer>
          <button className="ghost-btn" disabled={i <= 0} onClick={() => onNav(i - 1)}><ChevronLeft size={14} /> Newer</button>
          <span className="muted small">{i + 1} of {trades.length} · ← → keys</span>
          <button className="ghost-btn" disabled={i >= trades.length - 1} onClick={() => onNav(i + 1)}>Older <ChevronRight size={14} /></button>
        </footer>
      </div>
    </div>
  );
}
/* ---------- strategy lab ---------- */
function LabBar({ v, max, cls }: { v: number | null; max: number; cls: string }) {
  if (v == null) return <div className="lab-bar-track"><i /></div>;
  const w = Math.min(50, (Math.abs(v) / max) * 50);
  return (
    <div className="lab-bar-track">
      <i className={`lab-bar-fill ${cls} ${v < 0 ? "neg" : ""}`} style={v < 0 ? { right: "50%", width: `${w}%` } : { left: "50%", width: `${w}%` }} />
      <span className={`lab-bar-val ${v < 0 ? "left" : ""}`}>{v >= 0 ? "+" : ""}{v.toFixed(2)}R</span>
    </div>
  );
}

function StrategyLab({ id, pick, onPick }: { id: string; pick: string | null; onPick: (p: { label: string; idx: number[] } | null) => void }) {
  const [res, setRes] = useState<LabResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api.get<LabResult>(`/backtests/${id}/lab`).then(setRes).catch((e) => setErr((e as Error).message));
  }, [id]);
  if (err) return <div className="warn small">{err}</div>;
  if (!res) return <div className="empty small">Measuring every trade…</div>;
  const b = res.baseline;
  const st = (s: LabStats) => (s.n ? `${s.avg! >= 0 ? "+" : ""}${s.avg!.toFixed(3)}R · ${s.n}` : "—");
  const feats = all ? res.features : res.features.slice(0, 8);
  const max = Math.max(0.5, ...res.features.flatMap((f) => f.buckets.flatMap((x) => [Math.abs(x.tune.avg ?? 0), Math.abs(x.validate.avg ?? 0)])).map((v) => Math.min(v, 1.5)));
  return (
    <>
      <div className="lab-periods">
        <div><span>Tune · {res.periods.tune}</span><b className={tone(b.tune.avg ?? 0)}>{st(b.tune)}</b><em>rules are searched here</em></div>
        <div><span>Validate · {res.periods.validate}</span><b className={tone(b.validate.avg ?? 0)}>{st(b.validate)}</b><em>rules are only checked here</em></div>
        <div><span>Lock · {res.periods.lock}</span><b>{b.lock.n} trades</b><em>untouched until the final test</em></div>
      </div>
      <h4 className="lab-h">Candidate rules <small>— best rule per measurement, ranked on the tune years; ✓ = also better in the validate years</small></h4>
      <table className="table compact lab-rules">
        <thead><tr><th /><th>Rule (keep only trades where…)</th><th>Kept</th><th>Tune</th><th>Validate</th><th>t</th></tr></thead>
        <tbody>{res.rules.map((r) => (
          <tr key={r.rule} className={r.holds ? "holds" : ""}>
            <td>{r.holds ? "✓" : ""}</td><td>{r.rule}</td><td>{r.kept}%</td>
            <td className={tone(r.tune.avg ?? 0)}>{st(r.tune)}</td><td className={tone(r.validate.avg ?? 0)}>{st(r.validate)}</td><td>{r.t.toFixed(2)}</td>
          </tr>))}</tbody>
      </table>
      <p className="footnote">{res.note}</p>
      <h4 className="lab-h">Measurements <small>— trades split into groups; <i className="lg-tune" /> tune <i className="lg-val" /> validate avg R. Click a group to see its trades below.</small></h4>
      <div className="lab-feats">
        {feats.map((f) => (
          <div key={f.name} className="lab-feat">
            <header>{f.name}</header>
            {f.buckets.map((x) => {
              const key = `${f.name}: ${x.label}`;
              return (
                <button key={x.label} className={`lab-row ${pick === key ? "on" : ""}`} onClick={() => onPick(pick === key ? null : { label: key, idx: x.idx })}>
                  <span className="lab-lbl">{x.label}<em>{x.tune.n} · {x.validate.n}</em></span>
                  <LabBar v={x.tune.avg} max={max} cls="tune" />
                  <LabBar v={x.validate.avg} max={max} cls="val" />
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {res.features.length > 8 && <button className="ghost-btn center-btn" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${res.features.length} measurements`}</button>}
    </>
  );
}

/* ---------- report ---------- */
function Report({ id, symbols, meta }: { id: string; symbols: SymbolInfo[]; meta: BtMeta | null }) {
  const [job, setJob] = useState<BtJob | null>(null);
  const [filter, setFilter] = useState<"all" | "win" | "loss">("all");
  const [fs, setFs] = useState({ win: "all", tf: "all", sweep: "all" });
  const [pick, setPick] = useState<{ label: string; idx: Set<number> } | null>(null);
  const tradesRef = useRef<HTMLElement>(null);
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
    const all = (r?.trades || []).map((t, idx) => ({ ...t, idx })).reverse();
    return all.filter((t) => (filter === "all" || (filter === "win" ? t.r > 0 : t.r <= 0))
      && (fs.win === "all" || t.ev?.window === fs.win)
      && (fs.tf === "all" || String(t.ev?.inv.tf_secs) === fs.tf)
      && (fs.sweep === "all" || (t.ev?.sweep ? `${t.ev.sweep.kind} ${t.ev.sweep.side}` : "none") === fs.sweep)
      && (!pick || pick.idx.has(t.idx)));
  }, [r, filter, fs, pick]);
  const evOpts = useMemo(() => {
    const ev = (r?.trades || []).map((t) => t.ev).filter(Boolean) as NonNullable<BtTrade["ev"]>[];
    return {
      tf: [...new Set(ev.map((e) => e.inv.tf_secs))].sort((a, b) => a - b),
      sweep: [...new Set(ev.map((e) => (e.sweep ? `${e.sweep.kind} ${e.sweep.side}` : "none")))].sort(),
    };
  }, [r]);
  const digits = (s: string) => symbols.find((x) => x.symbol === s)?.digits ?? 5;
  if (!job) return <Page crumb="Backtest" title="Backtest"><div className="empty">Loading…</div></Page>;
  const s = job.settings;
  const title = (
    <span className="crumb-back"><a href="#/backtest"><ArrowLeft size={13} /> Backtests</a>
      <button className="ghost-btn danger small" title="Delete this backtest" onClick={() => {
        if (window.confirm(`Delete "${job.name}"?${job.status === "done" || job.status === "error" ? "" : " It is still running — it will be stopped."}`))
          api.del(`/backtests/${job.id}`).then(() => { window.location.hash = "#/backtest"; }).catch((e) => window.alert((e as Error).message));
      }}><Trash2 size={13} /> Delete</button>
    </span>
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
          <section className="card report"><header className="card-head"><span>06 · Worst drawdown across simulations</span></header>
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
      {evOpts.tf.length > 0 && (
        <section className="card report"><header className="card-head"><span>07 · Strategy lab — what separates winners from losers</span></header>
          <StrategyLab id={id} pick={pick?.label ?? null} onPick={(p) => {
            setPick(p ? { label: p.label, idx: new Set(p.idx) } : null);
            setShown(12);
            if (p) setTimeout(() => tradesRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
          }} />
        </section>
      )}
      <section ref={tradesRef} className="card report"><header className="card-head"><span>08 · Trades</span>
        {pick && <button className="chip-btn on" onClick={() => setPick(null)}>{pick.label} ✕</button>}
        <div className="seg">{(["all", "win", "loss"] as const).map((f) => <button key={f} className={filter === f ? "on" : ""} onClick={() => { setFilter(f); setShown(12); }}>{f === "all" ? "All" : f === "win" ? "Winners" : "Losers"}</button>)}</div>
        {evOpts.tf.length > 0 && <div className="shot-filters">
          <select value={fs.win} onChange={(e) => { setFs({ ...fs, win: e.target.value }); setShown(12); }}>
            <option value="all">All sessions</option><option value="ny">NY morning</option><option value="asian">Asian</option></select>
          <select value={fs.tf} onChange={(e) => { setFs({ ...fs, tf: e.target.value }); setShown(12); }}>
            <option value="all">All triggers</option>{evOpts.tf.map((x) => <option key={x} value={String(x)}>{TFN[x] || x} inversion</option>)}</select>
          <select value={fs.sweep} onChange={(e) => { setFs({ ...fs, sweep: e.target.value }); setShown(12); }}>
            <option value="all">All sweeps</option>{evOpts.sweep.map((x) => <option key={x} value={x}>{x}</option>)}</select>
        </div>}
        <span className="muted small">{trades.length} trades · {trades.length ? `${(trades.filter((t) => t.r > 0).length / trades.length * 100).toFixed(0)}% wins · ${(trades.reduce((a, t) => a + t.r, 0) / trades.length).toFixed(3)}R avg` : "—"} · newest first</span></header>
        <div className="trade-grid shots">{trades.slice(0, shown).map((t, i) => <ShotCard key={`${t.symbol}${t.t_entry}`} id={id} t={t} onOpen={() => setOpen(i)} />)}</div>
        {shown < trades.length && <button className="ghost-btn center-btn" onClick={() => setShown(shown + 12)}>Show more</button>}
      </section>
      <section className="card report"><header className="card-head"><span>09 · Settings used</span></header>
        <div className="chips">{Object.entries(r.params).map(([k, v]) => <span key={k} className="chip-btn static">{meta?.strategies[s.strategy]?.params[k]?.label || k}: <b>{String(v)}</b></span>)}</div>
        <p className="footnote">Disclosure: hypothetical, simulated results have inherent limitations — they are not actual trading, may under- or over-compensate for market factors such as liquidity and slippage, and are designed with the benefit of hindsight. Fills are simulated on {r.tf.toUpperCase()} candles; a candle touching both stop and target is counted as a stop.</p>
      </section>
      {open !== null && trades[open] && <TradeModal id={id} trades={trades} i={open} digits={digits} onNav={setOpen} onClose={() => setOpen(null)} />}
    </Page>
  );
}

export function BacktestPage({ id, symbols }: { id: string | null; symbols: SymbolInfo[] }) {
  const [meta, setMeta] = useState<BtMeta | null>(null);
  const [jobs, setJobs] = useState<BtJob[]>([]);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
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
  useEffect(() => {
    setPicking(false);
    setPicked(new Set());
  }, [id]);
  if (id) return <Report id={id} symbols={symbols} meta={meta} />;
  const running = (ids: Iterable<string>) => [...ids].filter((x) => jobs.find((j) => j.id === x && j.status !== "done" && j.status !== "error")).length;
  const removeMany = async (all: boolean) => {
    const ids = all ? jobs.map((j) => j.id) : [...picked];
    if (!ids.length) return;
    const run = running(ids);
    const what = all ? `ALL ${ids.length} backtests` : `${ids.length} backtest${ids.length > 1 ? "s" : ""}`;
    if (!window.confirm(`Delete ${what}? This can't be undone.${run ? ` ${run} still running will be stopped.` : ""}`)) return;
    setBusy(true);
    try {
      await api.post("/backtests/delete", all ? { all: true } : { ids });
      const gone = new Set(ids);
      setJobs((js) => (all ? [] : js.filter((j) => !gone.has(j.id))));
      setPicked(new Set());
      setPicking(false);
    } catch (e) {
      window.alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (x: string) => setPicked((p) => {
    const n = new Set(p);
    if (n.has(x)) n.delete(x);
    else n.add(x);
    return n;
  });
  return (
    <Page crumb="Backtest" title="Backtest" intro="Run any strategy over years of cTrader history with the Rust engine — full trade lists, monthly P&L, Monte Carlo and an out-of-sample check.">
      {meta && symbols.length > 0 && <NewBacktest meta={meta} symbols={symbols} onStarted={(bid) => (window.location.hash = `#/backtest/${bid}`)} />}
      {jobs.length > 0 && (
        <div className="bt-toolbar">
          <span className="muted small">{jobs.length} backtest{jobs.length > 1 ? "s" : ""}{picking ? ` · ${picked.size} selected` : ""}</span>
          <span className="grow" />
          {picking ? (
            <>
              <button className="ghost-btn" onClick={() => setPicked(picked.size === jobs.length ? new Set() : new Set(jobs.map((j) => j.id)))}>
                {picked.size === jobs.length ? "Select none" : "Select all"}
              </button>
              <button className="ghost-btn danger" disabled={!picked.size || busy} onClick={() => removeMany(false)}>
                {busy ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />} Delete selected{picked.size ? ` (${picked.size})` : ""}
              </button>
              <button className="ghost-btn" onClick={() => { setPicking(false); setPicked(new Set()); }}><X size={13} /> Cancel</button>
            </>
          ) : (
            <>
              <button className="ghost-btn" onClick={() => setPicking(true)}>Select…</button>
              <button className="ghost-btn danger" disabled={busy} onClick={() => removeMany(true)}><Trash2 size={13} /> Delete all</button>
            </>
          )}
        </div>
      )}
      <div className="bt-grid">
        {jobs.map((j) => <JobCard key={j.id} j={j} meta={meta} onOpen={() => (window.location.hash = `#/backtest/${j.id}`)}
          picking={picking} picked={picked.has(j.id)} onPick={() => toggle(j.id)}
          onDelete={() => api.del(`/backtests/${j.id}`).then(() => setJobs((js) => js.filter((x) => x.id !== j.id)))} />)}
      </div>
      {!jobs.length && <section className="card plan-card"><header className="card-head"><span><FlaskConical size={12} /> No backtests yet</span></header>
        <p className="muted">Pick markets and a timeframe above and press Run. Results appear here as strategy cards.</p></section>}
    </Page>
  );
}
