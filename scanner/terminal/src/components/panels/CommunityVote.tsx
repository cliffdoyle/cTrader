import { useEffect, useState } from "react";
import { api } from "../../api";

type Tally = { take: number; skip: number; mine: "take" | "skip" | null };

/** Members vote take/skip on today's setup for this market (one vote each per New York day). */
export function CommunityVote({ symbol }: { symbol: string }) {
  const [t, setT] = useState<Tally | null>(null);
  useEffect(() => {
    setT(null);
    api.get<Tally>(`/votes/${symbol}`).then(setT).catch(() => {});
  }, [symbol]);
  const vote = (v: "take" | "skip") => api.post<Tally>(`/votes/${symbol}`, { vote: t?.mine === v ? null : v }).then(setT).catch(() => {});
  const total = (t?.take || 0) + (t?.skip || 0);
  const pct = total ? Math.round(((t?.take || 0) / total) * 100) : 0;
  return (
    <div className="vote-pill">
      <span className="vote-label">Community vote</span>
      <span className="vote-bar"><i style={{ width: `${pct}%` }} /></span>
      <span className="vote-pct">{total ? `${pct}% take · ${total}` : "no votes"}</span>
      <button className={t?.mine === "take" ? "on" : ""} onClick={() => vote("take")}>Take</button>
      <button className={t?.mine === "skip" ? "on" : ""} onClick={() => vote("skip")}>Skip</button>
    </div>
  );
}
