import { Check, RefreshCw, Star, X } from "lucide-react";
import type { Analysis, CheckItem } from "../../types";
import { ScoreRing } from "./ScoreRing";

export const dirOf = (bias: string | null | undefined) => (bias === "bullish" ? "buy" : bias === "bearish" ? "sell" : null);

export function SetupCard({ data, loading, active, onPick, onRefresh }: {
  data: Analysis | null; loading: boolean; active: string | null; onPick: (c: CheckItem) => void; onRefresh: () => void;
}) {
  const scored = data?.checklist.filter((c) => c.status !== "info") || [];
  const bonus = data?.checklist.filter((c) => c.status === "info") || [];
  const pts = scored.length ? Math.round(100 / scored.length) : 0;
  const dir = dirOf(data?.bias);
  return (
    <section className="card setup-card">
      <header className="card-head">
        <span>IFVG playbook</span>
        <button className="icon-btn" title="Refresh" onClick={onRefresh} disabled={loading}><RefreshCw size={13} className={loading ? "spin" : ""} /></button>
      </header>
      <div className="score-row">
        <ScoreRing score={data?.score ?? null} />
        <div>
          <div className="eyebrow-s">Steps done</div>
          <div className="score-line"><b>{data?.score ?? "—"}</b><span>/100</span>{(data?.score ?? 0) >= 75 && <Star size={13} className="gold-fill" />}</div>
          <div className="badges">
            {dir && <span className={`badge ${dir}`}>{dir}</span>}
            {data?.bias && <span className="badge soft">Daily {data.bias}</span>}
            {!data?.bias && <span className="badge soft">No daily bias</span>}
            {data?.stage && <span className="badge live-dot">{data.stage}</span>}
          </div>
        </div>
      </div>
      <div className="inset checks">
        {scored.map((c) => (
          <button key={c.id} className={`check-row ${c.status} ${active === c.id ? "active" : ""}`} onClick={() => onPick(c)}
            title={c.highlight ? "Show on chart" : c.detail}>
            <span className="ck">{c.status === "pass" ? <Check size={11} /> : <X size={11} />}</span>
            <span className="ck-txt"><b>{c.label}</b><em>{c.detail}</em></span>
            <span className={`pts ${c.status}`}>{c.status === "pass" ? `+${pts}` : "0"}</span>
          </button>
        ))}
        {bonus.map((c) => (
          <button key={c.id} className={`check-row bonus ${active === c.id ? "active" : ""}`} onClick={() => onPick(c)} title={c.detail}>
            <span className="ck star"><Star size={11} /></span>
            <span className="ck-txt"><b>{c.label}</b><em>{c.detail}</em></span>
            <span className="badge soft">Next</span>
          </button>
        ))}
        {data && !data.checklist.length && <div className="empty small">{data.note}</div>}
        {!data && <div className="empty small">Loading…</div>}
      </div>
    </section>
  );
}
