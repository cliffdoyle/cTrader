import { useEffect, useMemo, useState } from "react";
import { Settings2 } from "lucide-react";
import type { Quote, SymbolInfo } from "../../types";
import { positionSize } from "../../lib/sizing";
import { fmtPrice } from "../../lib/time";
import type { Drawing } from "../chart/drawings";

const money = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }));
const load = () => {
  try {
    return { balance: 10000, mode: "pct" as "pct" | "usd", risk: 1, ...JSON.parse(localStorage.getItem("nova.sizer") || "{}") };
  } catch {
    return { balance: 10000, mode: "pct" as const, risk: 1 };
  }
};

export function SizeCard({ sym, quotes, position }: { sym: SymbolInfo; quotes: Record<string, Quote>; position: Drawing | null }) {
  const [cfg, setCfg] = useState(load);
  const [open, setOpen] = useState(false);
  const [entry, setEntry] = useState("");
  const [stop, setStop] = useState("");
  const [target, setTarget] = useState("");
  const [dir, setDir] = useState<"buy" | "sell" | null>(null);
  useEffect(() => localStorage.setItem("nova.sizer", JSON.stringify(cfg)), [cfg]);
  useEffect(() => {
    setEntry("");
    setStop("");
    setTarget("");
    setDir(null);
  }, [sym.symbol]);
  useEffect(() => {
    if (position && (position.kind === "long" || position.kind === "short")) {
      setEntry(String(position.pts[0].p));
      setStop(String(position.pts[1].p));
      setTarget(String(position.pts[2].p));
      setDir(position.kind === "long" ? "buy" : "sell");
    }
  }, [position]);
  const riskUsd = cfg.mode === "pct" ? (cfg.balance * cfg.risk) / 100 : cfg.risk;
  const res = useMemo(
    () => positionSize(sym, quotes, riskUsd, parseFloat(entry), parseFloat(stop), target ? parseFloat(target) : null),
    [sym, quotes, riskUsd, entry, stop, target],
  );
  const num = (v: string) => v.replace(/[^0-9.]/g, "");
  const bid = quotes[sym.symbol]?.bid;
  return (
    <section className="card size-card">
      <header className="card-head">
        <span>Position size</span>
        <span className="grow" />
        {dir && <span className={`badge ${dir}`}>{dir}</span>}
        <button className={`icon-btn ${open ? "on" : ""}`} title="Settings" onClick={() => setOpen((v) => !v)}><Settings2 size={13} /></button>
      </header>
      <div className="lots"><b>{res.ok ? res.lots.toFixed(2) : "—"}</b><span>lots</span></div>
      <div className="tiles">
        <div className="tile"><span>Stop</span><b>{res.ok ? `${res.stopUnits.toFixed(1)} ${sym.unit}` : "—"}</b></div>
        <div className="tile"><span>Risk</span><b>{money(res.ok ? res.actualRiskUsd : riskUsd)}</b></div>
        {res.rr && <div className="tile"><span>R:R</span><b>1 : {res.rr.toFixed(2)}</b></div>}
        {res.rewardUsd != null && <div className="tile"><span>Reward</span><b>{money(res.rewardUsd)}</b></div>}
      </div>
      {!res.ok && !open && <p className="hint">Draw a long/short position on the chart, or set entry and stop in ⚙.</p>}
      {res.ok && res.reason && <div className="warn small">{res.reason}</div>}
      {open && (
        <div className="size-form">
          <div className="field-row">
            <label className="field"><span>Balance (USD)</span>
              <input inputMode="decimal" value={cfg.balance} onChange={(e) => setCfg({ ...cfg, balance: +num(e.target.value) || 0 })} /></label>
            <label className="field"><span>Risk</span>
              <div className="input-group">
                <input inputMode="decimal" value={cfg.risk} onChange={(e) => setCfg({ ...cfg, risk: +num(e.target.value) || 0 })} />
                <div className="seg">
                  <button className={cfg.mode === "pct" ? "on" : ""} onClick={() => setCfg({ ...cfg, mode: "pct" })}>%</button>
                  <button className={cfg.mode === "usd" ? "on" : ""} onClick={() => setCfg({ ...cfg, mode: "usd" })}>$</button>
                </div>
              </div>
            </label>
          </div>
          <div className="field-row">
            <label className="field"><span>Entry</span>
              <input inputMode="decimal" value={entry} placeholder={bid ? fmtPrice(bid, sym.digits).replace(/,/g, "") : ""} onChange={(e) => setEntry(num(e.target.value))} /></label>
            <label className="field"><span>Stop</span><input inputMode="decimal" value={stop} onChange={(e) => setStop(num(e.target.value))} /></label>
            <label className="field"><span>Target</span><input inputMode="decimal" value={target} onChange={(e) => setTarget(num(e.target.value))} /></label>
          </div>
          <p className="footnote">1 lot = {sym.spec.lot_units.toLocaleString()} {sym.spec.base || ""} · {sym.spec.quote} ·{" "}
            {sym.spec_source === "broker" ? "broker contract size" : "estimated contract size"}</p>
        </div>
      )}
    </section>
  );
}
