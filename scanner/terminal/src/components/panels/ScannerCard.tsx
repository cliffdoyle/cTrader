import { Flag } from "lucide-react";
import type { ScanRow } from "../../types";

const STAGE: Record<ScanRow["stage"], string> = { entry: "Entry", ready: "A+ ready", sweep: "Swept", tap: "FVG tap", bias: "Bias", none: "—" };

function Row({ r, current, flagged, onPick }: { r: ScanRow; current: string; flagged: boolean; onPick: (s: string) => void }) {
  const dir = r.side === "long" ? "buy" : r.side === "short" ? "sell" : null;
  return (
    <button className={`scan-row ${r.symbol === current ? "current" : ""}`} onClick={() => onPick(r.symbol)}>
      {flagged ? <Flag size={12} className="gold-fill" /> : <span className="flag-gap" />}
      <b>{r.symbol}</b>
      {dir ? <span className={`badge ${dir}`}>{dir}</span> : <span />}
      <span className="grow" />
      <span className={`stage-chip ${r.stage}`}>{STAGE[r.stage]}</span>
    </button>
  );
}

/** The IFVG playbook across every market (live Rust engine): furthest stage first. */
export function ScannerCard({ rows, flags, current, onPick, live, engine }: {
  rows: ScanRow[]; flags: string[]; current: string; onPick: (s: string) => void; live: number;
  engine?: { status: string; loaded: number; markets: number } | null;
}) {
  const flagged = flags.map((f) => rows.find((r) => r.symbol === f)).filter(Boolean) as ScanRow[];
  const inPlay = rows.filter((r) => !flags.includes(r.symbol) && (r.stage === "entry" || r.stage === "ready"));
  const watching = rows.filter((r) => !flags.includes(r.symbol) && (r.stage === "sweep" || r.stage === "tap" || r.stage === "bias")).slice(0, 12);
  return (
    <section className="card scanner-card">
      <header className="card-head">
        <span>IFVG scanner</span>
        {engine && engine.status !== "live" && <span className="badge soft">{engine.status === "loading" ? `loading ${engine.loaded}/${engine.markets}` : engine.status}</span>}
      </header>
      <div className="inset list">
        {!!flagged.length && <div className="list-label">Flagged · {flagged.length}</div>}
        {flagged.map((r) => <Row key={r.symbol} r={r} current={current} flagged onPick={onPick} />)}
        <div className="list-label">In play · {inPlay.length}</div>
        {inPlay.map((r) => <Row key={r.symbol} r={r} current={current} flagged={false} onPick={onPick} />)}
        {!inPlay.length && <div className="empty small">No A+ setup waiting for its IFVG right now.</div>}
        <div className="list-label">Watching · {watching.length}</div>
        {watching.map((r) => <Row key={r.symbol} r={r} current={current} flagged={false} onPick={onPick} />)}
        {!watching.length && <div className="empty small">No market has a daily bias for the next window.</div>}
      </div>
      <footer className="card-foot">
        <span>{rows.length} markets · bias → 4H FVG first touch → A+ ready → entry</span>
        <span className={`live-dot-txt ${live ? "on" : ""}`}><i />{live ? "live" : "closed"}</span>
      </footer>
    </section>
  );
}
