import { ArrowUpRight, Flag, Star } from "lucide-react";
import type { ScanRow } from "../../types";
import { dirOf } from "./SetupCard";

function Row({ r, current, flagged, onPick }: { r: ScanRow; current: string; flagged: boolean; onPick: (s: string) => void }) {
  const dir = dirOf(r.bias);
  const tone = r.score === null ? "" : r.score >= 75 ? "good" : r.score >= 50 ? "mid" : "low";
  return (
    <button className={`scan-row ${r.symbol === current ? "current" : ""}`} onClick={() => onPick(r.symbol)}>
      {flagged ? <Flag size={12} className="gold-fill" /> : <span className="flag-gap" />}
      <b>{r.symbol}</b>
      {dir ? <span className={`badge ${dir}`}>{dir}</span> : <span />}
      <span className="grow" />
      {r.setups > 0 ? <Star size={12} className="gold-fill" /> : <span className="dash">—</span>}
      <span className={`score-badge ${tone}`}>{r.score ?? "—"}</span>
    </button>
  );
}

export function ScannerCard({ rows, flags, current, onPick, live }: {
  rows: ScanRow[]; flags: string[]; current: string; onPick: (s: string) => void; live: number;
}) {
  const flagged = flags.map((f) => rows.find((r) => r.symbol === f)).filter(Boolean) as ScanRow[];
  const scanned = rows
    .filter((r) => !flags.includes(r.symbol) && ((r.score ?? 0) >= 60 || r.setups > 0))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.setups - a.setups)
    .slice(0, 10);
  return (
    <section className="card scanner-card">
      <header className="card-head">
        <span>Scanner</span>
        <a className="open-link" href="/" title="Open the full scanner">Open <ArrowUpRight size={12} /></a>
      </header>
      <div className="inset list">
        <div className="list-label">Flagged · {flagged.length}</div>
        {flagged.map((r) => <Row key={r.symbol} r={r} current={current} flagged onPick={onPick} />)}
        {!flagged.length && <div className="empty small">Flag a market with the flag next to its name.</div>}
        <div className="list-label">Scanned · {scanned.length}</div>
        {scanned.map((r) => <Row key={r.symbol} r={r} current={current} flagged={false} onPick={onPick} />)}
        {!scanned.length && <div className="empty small">No market scores 60+ right now.</div>}
      </div>
      <footer className="card-foot">
        <span>{rows.length} markets scanned</span>
        <span className={`live-dot-txt ${live ? "on" : ""}`}><i />{live ? "live" : "closed"}</span>
      </footer>
    </section>
  );
}
