import type { TF } from "../types";

export const TF_SEC: Record<TF, number> = {
  m1: 60, m5: 300, m15: 900, m30: 1800, h1: 3600, h4: 14400, d1: 86400, w1: 604800,
};
export const TF_LABEL: Record<TF, string> = {
  m1: "1m", m5: "5m", m15: "15m", m30: "30m", h1: "1H", h4: "4H", d1: "D", w1: "W",
};

const nyParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** New York UTC offset in seconds at unix time `t` (negative: -14400 EDT / -18000 EST). */
export function nyOffset(t: number): number {
  const p = Object.fromEntries(nyParts.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(t) * 1000) / 1000);
}

/** New York wall clock "YYYY-MM-DDTHH:MM" (a datetime-local value) → unix seconds. */
export function nyLocalToUnix(s: string): number | null {
  const ms = Date.parse(`${s}:00Z`);
  if (Number.isNaN(ms)) return null;
  const local = ms / 1000;
  let t = local - nyOffset(local);
  t = local - nyOffset(t);
  return t;
}

/** Unix seconds → New York wall clock "YYYY-MM-DDTHH:MM". */
export const unixToNyLocal = (t: number) => new Date((t + nyOffset(t)) * 1000).toISOString().slice(0, 16);

// DST switches happen on whole UTC hours, so the offset can be cached per hour.
const offCache = new Map<number, number>();
function nyOff(t: number): number {
  const k = Math.floor(t / 3600);
  let v = offCache.get(k);
  if (v === undefined) {
    v = nyOffset(k * 3600);
    offCache.set(k, v);
  }
  return v;
}

/** Trading day = 17:00 → 17:00 New York (TradingView's session for Pepperstone/OANDA FX, metals, CFD indices). */
export const SESSION_SHIFT = 7 * 3600;

/** Time the chart is given: New York clock + 7 h, so the chart's "midnight" is the 17:00 NY session start and
 *  daily/weekly candles carry their trading date (the candle opening Sunday 17:00 is Monday), as on TradingView. */
export const dispTime = (t: number) => t + nyOff(t) + SESSION_SHIFT;

const utcDay = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric" });
const utcMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short" });
const utcYear = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", year: "numeric" });
const utcTime = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const utcDate = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short", year: "2-digit" });

/** Axis label for a display time (TickMarkType 0 year, 1 month, 2 day, 3/4 time): dates are trading dates, times NY clock. */
export function axisLabel(shifted: number, kind: number): string {
  if (kind === 0) return utcYear.format(new Date(shifted * 1000));
  if (kind === 1) return utcMonth.format(new Date(shifted * 1000));
  if (kind === 2) return utcDay.format(new Date(shifted * 1000));
  return utcTime.format(new Date((shifted - SESSION_SHIFT) * 1000));
}

/** Crosshair label: trading date for D/W candles, NY date + time for intraday. */
export function crossLabel(shifted: number, daily: boolean): string {
  if (daily) return utcDate.format(new Date(shifted * 1000));
  return `${utcDate.format(new Date((shifted - SESSION_SHIFT) * 1000))} ${utcTime.format(new Date((shifted - SESSION_SHIFT) * 1000))}`;
}

/** "UTC-5" / "UTC-4" for New York right now. */
export const nyZoneTag = () => `UTC${nyOffset(Date.now() / 1000) / 3600}`;

/** Chart time zones (TradingView-style list); "exchange" = New York, the broker's trading-day clock. */
export const ZONES: [string, string][] = [
  ["exchange", "Exchange (New York)"], ["UTC", "UTC"],
  ["America/Los_Angeles", "Los Angeles"], ["America/Chicago", "Chicago"], ["America/New_York", "New York"],
  ["America/Toronto", "Toronto"], ["America/Sao_Paulo", "São Paulo"], ["Europe/London", "London"], ["Europe/Berlin", "Berlin"],
  ["Europe/Zurich", "Zurich"], ["Africa/Lagos", "Lagos"], ["Africa/Johannesburg", "Johannesburg"], ["Europe/Athens", "Athens"],
  ["Africa/Nairobi", "Nairobi"], ["Europe/Moscow", "Moscow"], ["Asia/Dubai", "Dubai"], ["Asia/Kolkata", "Kolkata"],
  ["Asia/Singapore", "Singapore"], ["Asia/Hong_Kong", "Hong Kong"], ["Asia/Tokyo", "Tokyo"], ["Australia/Sydney", "Sydney"],
  ["Pacific/Auckland", "Auckland"],
];

const zoneParts = new Map<string, Intl.DateTimeFormat>();
/** UTC offset in seconds of IANA `zone` at unix time `t`. */
export function zoneOffset(zone: string, t: number): number {
  let f = zoneParts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    zoneParts.set(zone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(Math.floor(t) * 1000)).map((x) => [x.type, x.value]));
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t) * 1000) / 1000);
}

/** "UTC+3" / "UTC-4:30" for a zone right now ("exchange" = New York). */
export function zoneTag(zone: string): string {
  const o = zoneOffset(zone === "exchange" ? "America/New_York" : zone, Date.now() / 1000);
  const h = Math.trunc(Math.abs(o) / 3600), m = Math.round((Math.abs(o) % 3600) / 60);
  return o === 0 ? "UTC" : `UTC${o < 0 ? "-" : "+"}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

const stepsCache = new Map<string, [number, number][]>();
/** The zone's UTC offset as (from unix time, offset s) steps from 2000 to two years ahead, for the Rust chart's clock
 *  (it has no time-zone database): offsets are sampled weekly and each change is narrowed to the second. */
export function zoneSteps(zone: string): [number, number][] {
  const hit = stepsCache.get(zone);
  if (hit) return hit;
  const WEEK = 7 * 86400, end = Date.now() / 1000 + 2 * 365 * 86400;
  let t = Date.UTC(2000, 0, 1) / 1000, off = zoneOffset(zone, t);
  const out: [number, number][] = [[-1e12, off]];
  for (; t < end; t += WEEK) {
    const next = zoneOffset(zone, t + WEEK);
    if (next === off) continue;
    let lo = t, hi = t + WEEK;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (zoneOffset(zone, mid) === off) lo = mid;
      else hi = mid;
    }
    out.push([hi, next]);
    off = next;
  }
  stepsCache.set(zone, out);
  return out;
}

/** Open time of the candle containing `t`, aligned like the broker (server time = New York + 7 h). */
export function bucket(t: number, tf: TF): number {
  const off = nyOffset(t) + 7 * 3600;
  let st = t + off;
  if (tf === "w1") {
    const day = Math.floor(st / 86400);
    st = (day - ((day + 3) % 7)) * 86400;
  } else {
    st = Math.floor(st / TF_SEC[tf]) * TF_SEC[tf];
  }
  return st - off;
}

const fmtTime = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fmtDay = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", day: "2-digit", month: "short" });
const fmtMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", month: "short", year: "2-digit" });
const fmtYear = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", year: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York", weekday: "short", day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const fmtClock = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export const nyTime = (t: number) => fmtTime.format(new Date(t * 1000));
export const nyFull = (t: number) => fmtFull.format(new Date(t * 1000));
export const nyClock = (d = new Date()) => fmtClock.format(d);

/** Axis labels in New York time (lightweight-charts TickMarkType: 0 year, 1 month, 2 day, 3 time, 4 time+seconds). */
export function tickLabel(t: number, kind: number): string {
  const d = new Date(t * 1000);
  if (kind === 0) return fmtYear.format(d);
  if (kind === 1) return fmtMonth.format(d);
  if (kind === 2) return fmtDay.format(d);
  return fmtTime.format(d);
}

export function fmtPrice(v: number | null | undefined, digits: number): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  return v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
