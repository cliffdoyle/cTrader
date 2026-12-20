//! ICT overlays (phase 3): fair value gaps (chart timeframe and 1H / 4H / D) with their fill state and inversions
//! (IFVG), swing points, BOS / CHoCH, liquidity (previous day / week high-low, Asia / London / New York session
//! high-low, equal highs / lows — until swept), killzones and the day / midnight / week opens.
//! Detection comes from the shared `nova-ict` crate, the same code the backtest engine trades on; this module only
//! turns it into overlays. Rebuilt when the bars, the higher-timeframe bars or the settings change.

use nova_ict::{equal_levels, fvgs, ny_days, sessions, structure, swept, swings, trading_day, trading_days, trading_week, trading_weeks, Fvg, FvgLife, Period, DAY};

use super::{Bar, Chart, Overlay};
use crate::theme::{rgb, Rgba};

/// What to show (all off by default).
#[derive(Clone, Debug, PartialEq)]
pub struct Ict {
    /// FVGs of the chart's own timeframe.
    pub fvg: bool,
    /// Higher timeframes (seconds) whose FVGs are drawn on the chart (needs their bars, `Chart::set_htf`).
    pub fvg_htf: Vec<i64>,
    /// Inverted gaps (a close through the far side) as IFVGs of the other side.
    pub ifvg: bool,
    /// Also show filled gaps (faded, up to the candle that filled them).
    pub filled: bool,
    /// Most recent gaps per side and timeframe.
    pub fvg_max: usize,
    /// Minimum gap size × that timeframe's ATR(14).
    pub fvg_min_atr: f64,
    pub swings: bool,
    pub swing_n: usize,
    /// BOS / CHoCH.
    pub structure: bool,
    /// Previous day high / low.
    pub pd: bool,
    /// Previous week high / low.
    pub pw: bool,
    /// Asia / London / New York session highs and lows.
    pub sessions: bool,
    /// Equal highs / lows.
    pub eq: bool,
    pub killzones: bool,
    /// Day (17:00), midnight (00:00) and week opens.
    pub opens: bool,
}

impl Default for Ict {
    fn default() -> Self {
        Ict {
            fvg: false, fvg_htf: Vec::new(), ifvg: false, filled: false, fvg_max: 5, fvg_min_atr: 0.1, swings: false, swing_n: 3,
            structure: false, pd: false, pw: false, sessions: false, eq: false, killzones: false, opens: false,
        }
    }
}

const BULL: Rgba = rgb(0x08, 0x99, 0x81);
const BEAR: Rgba = rgb(0xf2, 0x36, 0x45);
const LIQ: Rgba = rgb(0x78, 0x7b, 0x86);
const OPEN: Rgba = rgb(0x29, 0x62, 0xff);
/// Sessions in New York minutes: Asia 20:00–00:00, London 02:00–05:00, New York AM 08:30–12:00 (the IFVG playbook's
/// windows), New York PM 13:30–16:00 (killzones only).
const SESSIONS: [(&str, &str, i64, i64, Rgba); 4] = [
    ("Asia", "Asia", 20 * 60, 0, rgb(0x8c, 0x6b, 0xc2)),
    ("London", "Lon", 2 * 60, 5 * 60, rgb(0x4a, 0x7f, 0xb0)),
    ("New York AM", "NY", 8 * 60 + 30, 12 * 60, rgb(0xd9, 0x91, 0x3a)),
    ("New York PM", "NY PM", 13 * 60 + 30, 16 * 60, rgb(0xc9, 0xa2, 0x3f)),
];

fn a(c: Rgba, alpha: u8) -> Rgba {
    Rgba { a: alpha, ..c }
}

pub fn tf_label(secs: i64) -> String {
    match secs {
        s if s >= 7 * DAY => "W".into(),
        s if s >= DAY => "D".into(),
        s if s >= 3600 => format!("{}H", s / 3600),
        s => format!("{}m", s / 60),
    }
}

/// A level from `t0` on, cut at the candle that sweeps it (dashed and faded), otherwise running to the price axis
/// with its label and price tag.
fn level(out: &mut Vec<Overlay>, bars: &[Bar], tf: i64, t0: i64, p: f64, high: bool, label: &str, color: Rgba) {
    let from = bars.partition_point(|b| b.t < t0);
    match swept(bars, from, p, high) {
        Some(k) => out.push(Overlay::HLine {
            p, t0: Some(t0), t1: Some(bars[k].t + tf), color: a(color, 110), dash: true, width: 1.0, label: None, tag: false, fit: false,
        }),
        None => out.push(Overlay::HLine {
            p, t0: Some(t0), t1: None, color, dash: true, width: 1.0, label: Some(label.into()), tag: true, fit: false,
        }),
    }
}

/// FVG boxes of `src` (timeframe `src_tf`) on the chart: the newest unfilled gaps per side, optionally filled ones,
/// and the inverted ones as IFVGs. Higher-timeframe gaps are followed on their own candles until the chart's data
/// starts, then candle by candle on the chart (so touches and inversions land on the exact chart candle).
fn fvg_boxes(out: &mut Vec<Overlay>, c: &Chart, src: &[Bar], src_tf: i64, s: &Ict) {
    let bars = &c.bars;
    let (tf, n) = (c.tf_secs, bars.len());
    if src.len() < 3 || n == 0 {
        return;
    }
    let atr = nova_ict::atr(src, 14);
    let gaps = fvgs(src, &|k| s.fvg_min_atr * atr[k]);
    let own = src_tf == tf;
    let first_t = bars[0].t;
    let right = bars[n - 1].t + tf * 6;
    let lives: Vec<(Fvg, FvgLife)> = gaps
        .into_iter()
        .map(|g| {
            let mut life = FvgLife::default();
            if own {
                life.track(&g, &src[g.i + 1..]);
            } else {
                let formed = src[g.i].t + src_tf;
                let end = src.partition_point(|b| b.t + src_tf <= first_t).max(g.i + 1);
                life.track(&g, &src[g.i + 1..end]);
                life.track(&g, &bars[bars.partition_point(|b| b.t < formed.max(first_t))..]);
            }
            (g, life)
        })
        .collect();
    let label = (!own).then(|| tf_label(src_tf));
    let name = |kind: &str| label.as_ref().map(|l| format!("{l} {kind}"));
    for bull in [true, false] {
        let col = if bull { BULL } else { BEAR };
        let side: Vec<&(Fvg, FvgLife)> = lives.iter().filter(|(g, _)| g.bull == bull).collect();
        // open gaps: newest first, up to fvg_max
        for (g, life) in side.iter().filter(|(_, l)| l.inverted.is_none()).rev().take(s.fvg_max) {
            let fill = if life.touched.is_some() { a(col, 30) } else { a(col, 52) };
            out.push(Overlay::Rect {
                t0: src[g.i - 2].t, t1: right, p0: g.bottom, p1: g.top, fill, stroke: label.as_ref().map(|_| a(col, 150)),
                label: name("FVG"), fit: false,
            });
        }
        if s.filled {
            for (g, life) in side.iter().filter(|(_, l)| l.inverted.is_some()).rev().take(s.fvg_max) {
                out.push(Overlay::Rect {
                    t0: src[g.i - 2].t, t1: life.inverted.unwrap() + tf, p0: g.bottom, p1: g.top, fill: a(col, 22), stroke: None,
                    label: None, fit: false,
                });
            }
        }
        if s.ifvg {
            // a filled bullish gap is now resistance (bearish IFVG) and vice versa
            let icol = if bull { BEAR } else { BULL };
            for (g, life) in side.iter().filter(|(_, l)| l.inverted.is_some()).rev().take((s.fvg_max / 2).max(2)) {
                let t1 = life.invalid.map_or(right, |t| t + tf);
                out.push(Overlay::Rect {
                    t0: life.inverted.unwrap(), t1, p0: g.bottom, p1: g.top, fill: a(icol, 26), stroke: Some(a(icol, 170)),
                    label: Some(name("IFVG").unwrap_or_else(|| "IFVG".into())), fit: false,
                });
            }
        }
    }
}

/// The period before the current one: from the higher-timeframe bars when present (complete), else from the chart.
fn previous(c: &Chart, htf_tf: i64, group: fn(&[Bar]) -> Vec<Period>, key: fn(i64) -> i64) -> Option<(i64, f64, f64)> {
    let last = c.bars.last()?.t;
    if let Some((_, hb)) = c.htf.iter().find(|(tf, _)| *tf == htf_tf) {
        let cur = key(last);
        if let Some(b) = hb.iter().rev().find(|b| key(b.t) < cur) {
            return Some((b.t, b.h, b.l));
        }
    }
    let ps = group(&c.bars);
    (ps.len() >= 2).then(|| {
        let p = ps[ps.len() - 2];
        (c.bars[p.i0].t, p.high, p.low)
    })
}

pub fn build(c: &Chart) -> Vec<Overlay> {
    let s = &c.ict;
    let bars = &c.bars;
    let (tf, n) = (c.tf_secs, bars.len());
    let mut out = Vec::new();
    if n < 5 {
        return out;
    }
    let intraday = tf < DAY;
    let last_t = bars[n - 1].t;

    // killzones behind everything (intraday up to 1h, last 5 trading days)
    if s.killzones && tf <= 3600 {
        let since = c.bars.partition_point(|b| trading_day(b.t) < trading_day(last_t) - 4);
        for (name, _, start, end, col) in SESSIONS {
            for p in sessions(&bars[since..], start, end) {
                out.push(Overlay::Band { t0: p.t0, t1: p.t1, fill: a(col, 18), label: Some(name.into()) });
            }
        }
    }

    if s.fvg {
        fvg_boxes(&mut out, c, bars, tf, s);
    }
    for &htf in &s.fvg_htf {
        if htf > tf {
            if let Some((_, hb)) = c.htf.iter().find(|(t, _)| *t == htf) {
                fvg_boxes(&mut out, c, hb, htf, s);
            }
        }
    }

    // liquidity
    if s.pd && tf < 7 * DAY {
        if let Some((t0, hi, lo)) = previous(c, DAY, trading_days, trading_day) {
            level(&mut out, bars, tf, t0, hi, true, "PDH", LIQ);
            level(&mut out, bars, tf, t0, lo, false, "PDL", LIQ);
        }
    }
    if s.pw {
        if let Some((t0, hi, lo)) = previous(c, 7 * DAY, trading_weeks, trading_week) {
            level(&mut out, bars, tf, t0, hi, true, "PWH", LIQ);
            level(&mut out, bars, tf, t0, lo, false, "PWL", LIQ);
        }
    }
    if s.sessions && tf < 4 * 3600 {
        for (_, short, start, end, col) in &SESSIONS[..3] {
            // the most recent finished occurrence
            if let Some(p) = sessions(bars, *start, *end).into_iter().rev().find(|p| p.t1 <= last_t + tf) {
                level(&mut out, bars, tf, p.t0, p.high, true, &format!("{short} H"), *col);
                level(&mut out, bars, tf, p.t0, p.low, false, &format!("{short} L"), *col);
            }
        }
    }
    if s.eq {
        let (hs, ls) = swings(bars, 2);
        let atr = nova_ict::atr(bars, 14);
        let since = n.saturating_sub((48 * 3600 / tf).clamp(60, 400) as usize);
        for (list, high) in [(&hs, true), (&ls, false)] {
            let mut lv: Vec<_> = equal_levels(bars, list, high, since, &|k| 0.1 * atr[k])
                .into_iter()
                .filter(|e| swept(bars, e.b + 1, e.price, high).is_none())
                .collect();
            lv.sort_by(|x, y| y.b.cmp(&x.b));
            lv.dedup_by(|x, y| (x.price - y.price).abs() < 1e-9);
            for e in lv.into_iter().take(3) {
                out.push(Overlay::HLine {
                    p: e.price, t0: Some(bars[e.a].t), t1: None, color: a(if high { BEAR } else { BULL }, 200), dash: true, width: 1.0,
                    label: Some(if high { "EQH" } else { "EQL" }.into()), tag: false, fit: false,
                });
            }
        }
    }

    // opens of the current day / New York day / week
    if s.opens && intraday {
        let days = trading_days(bars);
        if let Some(d) = days.last().filter(|d| d.i0 > 0 || bars[0].t == d.t0) {
            out.push(Overlay::HLine { p: d.open, t0: Some(bars[d.i0].t), t1: None, color: OPEN, dash: true, width: 1.0, label: Some("Day open".into()), tag: false, fit: false });
        }
        if let Some(m) = ny_days(bars).last().filter(|m| m.i0 > 0 && trading_day(bars[m.i0].t) == trading_day(last_t)) {
            out.push(Overlay::HLine { p: m.open, t0: Some(bars[m.i0].t), t1: None, color: a(OPEN, 190), dash: true, width: 1.0, label: Some("00:00 open".into()), tag: false, fit: false });
        }
        let week = c.htf.iter().find(|(t, _)| *t == 7 * DAY).and_then(|(_, w)| w.last().copied()).filter(|w| trading_week(w.t) == trading_week(last_t));
        let week = week.map(|w| (w.t, w.o)).or_else(|| trading_weeks(bars).last().filter(|w| w.i0 > 0).map(|w| (bars[w.i0].t, w.open)));
        if let Some((t, p)) = week {
            out.push(Overlay::HLine { p, t0: Some(t), t1: None, color: a(OPEN, 230), dash: false, width: 1.0, label: Some("Week open".into()), tag: false, fit: false });
        }
    }

    // swing points and structure
    if s.swings || s.structure {
        let (hs, ls) = swings(bars, s.swing_n.max(1));
        if s.swings {
            let col = c.theme.text_dim;
            for (list, below) in [(&hs, false), (&ls, true)] {
                for w in list.iter() {
                    out.push(Overlay::Marker { t: bars[w.i].t + tf / 2, p: w.price, text: String::new(), color: a(col, 200), below });
                }
            }
        }
        if s.structure {
            let (_, ev) = structure(bars, &hs, &ls);
            for e in ev.iter().rev().take(10) {
                let col = if e.up { BULL } else { BEAR };
                let (t0, t1) = (bars[e.from].t + tf / 2, bars[e.j].t + tf / 2);
                out.push(Overlay::Line { t0, p0: e.level, t1, p1: e.level, color: col, width: 1.0, dash: true });
                out.push(Overlay::Text { t: (t0 + t1) / 2, p: e.level, text: if e.choch { "CHoCH" } else { "BOS" }.into(), color: col, above: e.up });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chart::tests::walk;

    fn chart(n: usize, tf: i64) -> Chart {
        let mut c = Chart::new(1200.0, 700.0, 1.0);
        c.set_bars(gappy(n, tf), tf);
        c
    }

    /// A random walk with small, varied wicks, so three-candle gaps and strict fractals form.
    fn gappy(n: usize, tf: i64) -> Vec<Bar> {
        walk(n, tf)
            .into_iter()
            .enumerate()
            .map(|(i, b)| {
                let w = 0.2 + ((i * 7919) % 13) as f64 * 0.07;
                Bar { h: b.o.max(b.c) + w, l: b.o.min(b.c) - (0.9 - w * 0.5), ..b }
            })
            .collect()
    }

    fn count(ov: &[Overlay], f: impl Fn(&Overlay) -> bool) -> usize {
        ov.iter().filter(|o| f(o)).count()
    }

    #[test]
    fn nothing_by_default_and_each_switch_adds_its_overlays() {
        let mut c = chart(2000, 300);
        assert!(build(&c).is_empty());
        let all = Ict { fvg: true, ifvg: true, swings: true, structure: true, pd: true, pw: true, sessions: true, eq: true, killzones: true, opens: true, ..Ict::default() };
        c.set_ict(all.clone());
        let ov = build(&c);
        assert!(count(&ov, |o| matches!(o, Overlay::Rect { label: None, .. })) > 0, "chart-timeframe FVGs");
        assert!(count(&ov, |o| matches!(o, Overlay::Rect { label: Some(l), .. } if l == "IFVG")) > 0, "IFVGs");
        assert!(count(&ov, |o| matches!(o, Overlay::Band { .. })) >= 4, "killzones");
        assert!(count(&ov, |o| matches!(o, Overlay::Text { .. })) > 0, "BOS / CHoCH");
        assert!(count(&ov, |o| matches!(o, Overlay::Marker { .. })) > 10, "swings");
        // previous day high / low exist (as a live level or cut where it was swept)
        assert!(count(&ov, |o| matches!(o, Overlay::HLine { label: Some(l), .. } if l == "PDH")) + count(&ov, |o| matches!(o, Overlay::HLine { label: None, .. })) > 0);
        // gaps never widen the auto scale and the whole set renders
        assert!(ov.iter().all(|o| !matches!(o, Overlay::Rect { fit: true, .. } | Overlay::HLine { fit: true, .. })));
        c.render();
        // at most fvg_max open gaps per side on the chart timeframe
        let open = count(&ov, |o| matches!(o, Overlay::Rect { label: None, t1, .. } if *t1 > c.bars.last().unwrap().t));
        assert!(open <= 2 * all.fvg_max);
    }

    #[test]
    fn higher_timeframe_gaps_are_labelled_and_followed_on_the_chart_candles() {
        let mut c = chart(1500, 300);
        // 1h bars covering the same span (aggregated), plus 200 hours of earlier history
        let h1: Vec<Bar> = gappy(1700, 300)
            .chunks(12)
            .map(|ch| Bar { t: ch[0].t, o: ch[0].o, h: ch.iter().map(|b| b.h).fold(f64::MIN, f64::max), l: ch.iter().map(|b| b.l).fold(f64::MAX, f64::min), c: ch[ch.len() - 1].c, v: 0.0 })
            .collect();
        c.set_htf(3600, h1);
        c.set_ict(Ict { fvg_htf: vec![3600], ifvg: true, ..Ict::default() });
        let ov = build(&c);
        assert!(count(&ov, |o| matches!(o, Overlay::Rect { label: Some(l), .. } if l == "1H FVG" || l == "1H IFVG")) > 0);
        // a higher timeframe at or below the chart's is ignored
        c.set_ict(Ict { fvg_htf: vec![300], ..Ict::default() });
        assert!(build(&c).is_empty());
    }

    #[test]
    fn levels_stop_at_the_sweep() {
        let c = chart(400, 300);
        let mut out = Vec::new();
        let hi = c.bars[100..].iter().map(|b| b.h).fold(f64::MIN, f64::max);
        level(&mut out, &c.bars, 300, c.bars[100].t, hi - 1.0, true, "X", LIQ);
        level(&mut out, &c.bars, 300, c.bars[100].t, hi + 1.0, true, "Y", LIQ);
        assert!(matches!(&out[0], Overlay::HLine { t1: Some(_), label: None, .. }));
        assert!(matches!(&out[1], Overlay::HLine { t1: None, label: Some(l), tag: true, .. } if l == "Y"));
    }
}
