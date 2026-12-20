import { useEffect, useState } from "react";

/** Trade-score ring (0–100) with a count-up number: green ≥ 75, gold ≥ 50, red below. */
export function ScoreRing({ score, size = 48, stroke = 4 }: { score: number | null; size?: number; stroke?: number }) {
  const [shown, setShown] = useState(0);
  const target = score ?? 0;
  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - start) / 900);
      setShown(Math.round(target * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  const r = size / 2 - stroke, c = 2 * Math.PI * r;
  const tone = score === null ? "var(--line2)" : score >= 75 ? "var(--up)" : score >= 50 ? "var(--gold)" : "var(--down)";
  return (
    <div className="score-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} stroke="var(--sunk2)" strokeWidth={stroke} fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} stroke={tone} strokeWidth={stroke} fill="none" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - shown / 100)} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      <b style={{ fontSize: size * 0.3 }}>{score === null ? "—" : shown}</b>
    </div>
  );
}
