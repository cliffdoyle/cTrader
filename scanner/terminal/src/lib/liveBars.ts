import type { Bar, Quote, TF } from "../types";
import { bucket } from "./time";

/** The chart's newest candle after a quote: the bid, widened by the server's tick-exact forming 1-minute bar when
 * that minute lies inside the candle (so wicks between two updates are not lost). Null when the quote is older than
 * the newest candle. */
export function liveBar(last: Bar | undefined, q: Quote, tf: TF): Bar | null {
  if (!last || q.bid == null || !q.t) return null;
  const b0 = bucket(Date.parse(q.t) / 1000, tf);
  if (b0 < last.time) return null;
  const m = q.m1 && bucket(q.m1.time, tf) === b0 ? q.m1 : null;
  const hi = Math.max(q.bid, m ? m.high : -Infinity), lo = Math.min(q.bid, m ? m.low : Infinity);
  if (b0 === last.time) return { ...last, high: Math.max(last.high, hi), low: Math.min(last.low, lo), close: q.bid };
  return { time: b0, open: m && m.time === b0 ? m.open : q.bid, high: hi, low: lo, close: q.bid, volume: 0 };
}

/** Merges the broker's newest candles into `bars` (in place). Candles that closed before the server's last refresh
 * (`synced`, unix s) are final and replace ours; the others keep our newer ticks and only take the broker's open and
 * wider high / low. Returns the first changed index (−1 = nothing changed). */
export function reconcile(bars: Bar[], fresh: Bar[], synced: number | null, tfSec: number): number {
  let first = -1;
  const mark = (k: number) => (first = first < 0 ? k : Math.min(first, k));
  for (const f of fresh) {
    const last = bars[bars.length - 1];
    if (!last || f.time > last.time) {
      bars.push(f);
      mark(bars.length - 1);
      continue;
    }
    let k = bars.length - 1;
    while (k > 0 && bars[k].time > f.time) k--;
    const b = bars[k];
    if (b.time !== f.time) continue;
    const nb = synced != null && f.time + tfSec <= synced
      ? f
      : { ...b, open: f.open, high: Math.max(b.high, f.high), low: Math.min(b.low, f.low), volume: Math.max(b.volume, f.volume) };
    if (nb.open !== b.open || nb.high !== b.high || nb.low !== b.low || nb.close !== b.close || nb.volume !== b.volume) {
      bars[k] = nb;
      mark(k);
    }
  }
  return first;
}
