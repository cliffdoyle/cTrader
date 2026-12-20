import type { Bar } from "../types";

export function ema(bars: Bar[], period: number): { time: number; value: number }[] {
  const out: { time: number; value: number }[] = [];
  if (bars.length < period) return out;
  const k = 2 / (period + 1);
  let v = bars.slice(0, period).reduce((s, b) => s + b.close, 0) / period;
  out.push({ time: bars[period - 1].time, value: v });
  for (let i = period; i < bars.length; i++) {
    v = bars[i].close * k + v * (1 - k);
    out.push({ time: bars[i].time, value: v });
  }
  return out;
}
