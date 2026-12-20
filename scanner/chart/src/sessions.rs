//! Session boxes — Rust port of the "Sessions" group of the TradingView indicator
//! `addons/tradingview/ICT Scanner Levels.pine` (same windows, records, colours, labels and rules):
//! - four windows in New York time (Asia 20:00–00:00, London 02:00–05:00, NY AM 07:30–11:30, NY PM 13:30–16:00 by
//!   default, editable); a start from 17:00 on belongs to the next trading day, weekend days roll to Monday;
//! - "Days with labels": boxes with "ASIA  H …" above and "L …" below (rows alternate so neighbours do not collide);
//!   the latest day also gets open / close ticks (not on H1), "O … → C …" and dotted high / low lines from the
//!   session end to the candle that swept them ("· swept 07:50") or to the last candle;
//! - "History": older sessions as plain boxes (no labels) back to that far (at most 470, as in Pine), plus light
//!   shading of every session in the period;
//! - only on charts up to 1H (the indicator's "fit to timeframe").
//! Built from the chart's own candles, like the Pine version.

use nova_ict::{ny_local, ny_minute, ny_to_utc, DAY, H};

use super::{Bar, Chart, Overlay};
use crate::scale::fmt_price;
use crate::theme::{rgb, Rgba};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Window {
    pub on: bool,
    /// New York minutes after midnight.
    pub start: i64,
    pub end: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sessions {
    pub on: bool,
    /// Asia, London, New York AM, New York PM.
    pub wins: [Window; 4],
    /// Trading days of boxes with labels (1–60).
    pub days: usize,
    /// History of plain boxes in calendar days (0 = off; 31, 92, 183, 366 in the indicator).
    pub hist_days: i64,
    /// Shade the session times across the history period.
    pub shade: bool,
}

impl Default for Sessions {
    fn default() -> Self {
        let w = |start: i64, end: i64| Window { on: true, start, end };
        Sessions { on: false, wins: [w(20 * 60, 0), w(2 * 60, 5 * 60), w(7 * 60 + 30, 11 * 60 + 30), w(13 * 60 + 30, 16 * 60)], days: 1, hist_days: 0, shade: true }
    }
}

pub const NAMES: [&str; 4] = ["ASIA", "LONDON", "NY AM", "NY PM"];
const COLORS: [Rgba; 4] = [rgb(0x4f, 0x8d, 0xff), rgb(0xff, 0x8a, 0x3d), rgb(0x2e, 0xc2, 0x7e), rgb(0xff, 0x5f, 0xa2)];
const MAX_BOXES: usize = 470;

/// Pine colour transparency (0 opaque … 100 invisible) as alpha.
fn tr(c: Rgba, transp: u32) -> Rgba {
    Rgba { a: ((100 - transp.min(100)) * 255 / 100) as u8, ..c }
}

/// New York calendar day number of the trading date of a candle opening at `t` (Pine `tradingDay`): from 17:00 New
/// York it is the next day; Saturday and Sunday count as Monday.
pub fn trading_date(t: i64) -> i64 {
    let d = (ny_local(t) + 7 * H).div_euclid(DAY);
    match (d + 4).rem_euclid(7) {
        6 => d + 2, // Saturday
        0 => d + 1, // Sunday
        _ => d,
    }
}

/// Start and end (UTC) of window `w` on trading date `td` (Pine `sessBounds`).
pub fn bounds(win: &Window, td: i64) -> (i64, i64) {
    let at = |m: i64| ny_to_utc(td * DAY + if m >= 17 * 60 { -DAY } else { 0 } + m * 60);
    let (a, b) = (at(win.start), at(win.end));
    (a, if b <= a { b + DAY } else { b })
}

/// One session on one trading day (Pine `Rec`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rec {
    pub w: usize,
    pub td: i64,
    pub t0: i64,
    pub t1: i64,
    pub hi: f64,
    pub lo: f64,
    pub o: f64,
    pub c: f64,
}

/// Session records from the candles (a candle belongs to a window when it overlaps it).
pub fn records(bars: &[Bar], tf: i64, s: &Sessions) -> Vec<Rec> {
    let mut recs: Vec<Rec> = Vec::new();
    let mut last: [Option<usize>; 4] = [None; 4];
    for b in bars {
        let td = trading_date(b.t);
        for (w, win) in s.wins.iter().enumerate() {
            let (wa, wb) = bounds(win, td);
            if !(b.t < wb && b.t + tf > wa) {
                continue;
            }
            match last[w] {
                Some(k) if recs[k].td == td => {
                    let r = &mut recs[k];
                    r.hi = r.hi.max(b.h);
                    r.lo = r.lo.min(b.l);
                    r.c = b.c;
                }
                _ => {
                    recs.push(Rec { w, td, t0: wa, t1: wb, hi: b.h, lo: b.l, o: b.o, c: b.c });
                    last[w] = Some(recs.len() - 1);
                }
            }
        }
    }
    recs
}

/// First candle opening at or after the session end that trades above its high / below its low.
fn swept(bars: &[Bar], r: &Rec) -> (Option<i64>, Option<i64>) {
    let from = bars.partition_point(|b| b.t < r.t1);
    let (mut h, mut l) = (None, None);
    for b in &bars[from..] {
        if h.is_none() && b.h > r.hi {
            h = Some(b.t);
        }
        if l.is_none() && b.l < r.lo {
            l = Some(b.t);
        }
        if h.is_some() && l.is_some() {
            break;
        }
    }
    (h, l)
}

fn hm(t: i64) -> String {
    let m = ny_minute(t);
    format!("{:02}:{:02}", m / 60, m % 60)
}

pub fn build(c: &Chart) -> Vec<Overlay> {
    let s = &c.sessions;
    let bars = &c.bars;
    let (tf, n) = (c.tf_secs, bars.len());
    let mut out = Vec::new();
    if !s.on || tf > 3600 || n < 2 || !s.wins.iter().any(|w| w.on) {
        return out;
    }
    let compact = tf > 1800; // H1: no open / close ticks
    let now = bars[n - 1].t + tf;
    let atr = nova_ict::atr(bars, 14)[n - 1];
    let (pad, row_gap) = (atr * 0.03, atr * 0.3);
    let fmt = |p: f64| fmt_price(p, c.digits);
    let recs = records(bars, tf, s);
    let hist_start = now - s.hist_days * DAY;

    // light shading of every session in the history period (behind the boxes)
    if s.shade && s.hist_days > 0 {
        for r in recs.iter().filter(|r| s.wins[r.w].on && r.t1 > hist_start) {
            out.push(Overlay::Band { t0: r.t0, t1: r.t1, fill: tr(COLORS[r.w], 94), label: None });
        }
    }

    // boxes, newest first: `days` trading days with labels, then plain history boxes
    let (mut d_idx, mut last_td, mut n_box) = (-1i64, None, 0usize);
    for r in recs.iter().rev() {
        if !s.wins[r.w].on || r.t0 >= now {
            continue;
        }
        if last_td != Some(r.td) {
            d_idx += 1;
            last_td = Some(r.td);
        }
        let detail = (d_idx as usize) < s.days.max(1);
        if !detail && (s.hist_days == 0 || r.t0 < hist_start || n_box >= MAX_BOXES) {
            break;
        }
        n_box += 1;
        let base = COLORS[r.w];
        if !detail {
            out.push(Overlay::Rect { t0: r.t0, t1: r.t1, p0: r.lo, p1: r.hi, fill: tr(base, 93), stroke: Some(tr(base, 65)), label: None, fit: false });
            continue;
        }
        let latest = d_idx == 0;
        let forming = now < r.t1;
        let border = tr(base, if latest { 40 } else { 60 });
        let fill = tr(base, if latest { 88 } else { 91 });
        if forming {
            // dashed border while the session is still running
            out.push(Overlay::Rect { t0: r.t0, t1: r.t1, p0: r.lo, p1: r.hi, fill, stroke: None, label: None, fit: false });
            for (t0, p0, t1, p1) in [(r.t0, r.hi, r.t1, r.hi), (r.t0, r.lo, r.t1, r.lo), (r.t0, r.lo, r.t0, r.hi), (r.t1, r.lo, r.t1, r.hi)] {
                out.push(Overlay::Line { t0, p0, t1, p1, color: border, width: 1.0, dash: true });
            }
        } else {
            out.push(Overlay::Rect { t0: r.t0, t1: r.t1, p0: r.lo, p1: r.hi, fill, stroke: Some(border), label: None, fit: false });
        }
        let (mut nh, mut nl, mut oc) = (String::new(), String::new(), String::new());
        if latest {
            if !compact {
                let tick = (r.t1 - r.t0) * 16 / 100;
                out.push(Overlay::Line { t0: r.t0, p0: r.o, t1: r.t0 + tick, p1: r.o, color: base, width: 3.0, dash: false });
                if !forming {
                    out.push(Overlay::Line { t0: r.t1 - tick, p0: r.c, t1: r.t1, p1: r.c, color: base, width: 3.0, dash: false });
                }
                oc = format!("O {}{}", fmt(r.o), if forming { String::new() } else { format!(" → C {}", fmt(r.c)) });
            }
            if !forming {
                let (tk_h, tk_l) = swept(bars, r);
                if let Some(t) = tk_h {
                    nh = format!("  · swept {}", hm(t));
                }
                if let Some(t) = tk_l {
                    nl = format!("  · swept {}", hm(t));
                }
                let lc = tr(base, 30);
                out.push(Overlay::Line { t0: r.t1, p0: r.hi, t1: tk_h.unwrap_or(now), p1: r.hi, color: lc, width: 1.0, dash: true });
                out.push(Overlay::Line { t0: r.t1, p0: r.lo, t1: tk_l.unwrap_or(now), p1: r.lo, color: lc, width: 1.0, dash: true });
            }
        }
        let row_off = (r.w % 2) as f64 * row_gap;
        let tc = if latest { base } else { tr(base, 30) };
        out.push(Overlay::Label { t: r.t0, p: r.hi + pad + row_off, text: format!("{}  H {}{nh}", NAMES[r.w], fmt(r.hi)), color: tc, above: true, bold: true });
        let tail = if oc.is_empty() { String::new() } else { format!("   ·   {oc}") };
        out.push(Overlay::Label { t: r.t0, p: r.lo - pad - row_off, text: format!("L {}{nl}{tail}", fmt(r.lo)), color: tc, above: false, bold: false });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // Mon 14 Dec 2026 17:00 New York (EST) = 22:00 UTC: start of Tuesday 15 Dec's trading day
    const T0: i64 = 1797285600;

    fn bars(n: usize, tf: i64) -> Vec<Bar> {
        (0..n)
            .map(|k| {
                let p = 100.0 + (k as f64 * 0.37).sin() * 5.0 + k as f64 * 0.01;
                Bar { t: T0 + k as i64 * tf, o: p, h: p + 0.6, l: p - 0.6, c: p + 0.1, v: 0.0 }
            })
            .collect()
    }

    fn on() -> Sessions {
        Sessions { on: true, ..Sessions::default() }
    }

    #[test]
    fn windows_follow_the_trading_day_and_new_york_time() {
        let td = trading_date(T0);
        assert_eq!(trading_date(T0 - 60), td - 1);
        let s = Sessions::default();
        // Asia 20:00 NY the evening before (01:00 UTC on the 15th) → 00:00 NY (05:00 UTC)
        assert_eq!(bounds(&s.wins[0], td), (T0 + 3 * H, T0 + 7 * H));
        // NY AM 07:30–11:30 NY on the trading date
        assert_eq!(bounds(&s.wins[2], td), (T0 + 14 * H + 1800, T0 + 18 * H + 1800));
        // Saturday and Sunday roll to Monday: Friday 17:00 NY (Fri 18 Dec 22:00 UTC) starts Monday 21 Dec's day
        let fri17 = T0 + 4 * DAY;
        assert_eq!(trading_date(fri17), td + 6);
        assert_eq!(trading_date(fri17 + DAY + 60), td + 6);
    }

    #[test]
    fn records_take_high_low_open_close_of_each_session() {
        let b = bars(24 * 12, 300); // one trading day of 5m candles
        let recs = records(&b, 300, &on());
        assert_eq!(recs.iter().map(|r| r.w).collect::<Vec<_>>(), vec![0, 1, 2, 3]);
        let asia = recs[0];
        let inside: Vec<&Bar> = b.iter().filter(|x| x.t >= asia.t0 && x.t < asia.t1).collect();
        assert_eq!(inside.len(), 48);
        assert_eq!(asia.o, inside[0].o);
        assert_eq!(asia.c, inside[47].c);
        assert_eq!(asia.hi, inside.iter().map(|x| x.h).fold(f64::MIN, f64::max));
    }

    #[test]
    fn latest_day_gets_labels_ticks_and_sweep_lines_older_days_plain_history() {
        let b = bars(3 * 24 * 12, 300); // three trading days
        let mut c = Chart::new(1200.0, 700.0, 1.0);
        c.set_bars(b, 300);
        c.set_sessions(on());
        let ov = build(&c);
        let labels: Vec<&String> = ov.iter().filter_map(|o| if let Overlay::Label { text, .. } = o { Some(text) } else { None }).collect();
        assert_eq!(labels.len(), 8); // 4 sessions × (high + low) of the latest day only
        assert!(labels.iter().any(|t| t.starts_with("ASIA  H")) && labels.iter().any(|t| t.contains("O ") && t.contains("→ C")));
        assert!(ov.iter().any(|o| matches!(o, Overlay::Line { width, .. } if *width == 3.0)), "open / close ticks");
        // history: older days as plain boxes plus shading
        c.set_sessions(Sessions { hist_days: 31, ..on() });
        let ov = build(&c);
        let boxes = ov.iter().filter(|o| matches!(o, Overlay::Rect { .. })).count();
        assert_eq!(boxes, 3 * 4); // every session of the 3 days
        assert!(ov.iter().any(|o| matches!(o, Overlay::Band { .. })));
        // H1 charts: no ticks; above H1 nothing
        c.set_bars(bars(72, 3600), 3600);
        assert!(!build(&c).iter().any(|o| matches!(o, Overlay::Line { width, .. } if *width == 3.0)));
        c.set_bars(bars(72, 14400), 14400);
        assert!(build(&c).is_empty());
    }
}
