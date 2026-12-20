//! ICT building blocks shared by the Nova chart (overlays) and the Nova backtest engine (strategies), so what the
//! chart shows is what the engine trades on. Pure functions over any candle type implementing [`Candle`].
//!
//! - New York time (US DST rules since 2007); the trading day runs 17:00 → 17:00 New York.
//! - Swings: strict fractals with `n` candles each side, confirmed `n` candles later (ictscan/engine/core.py).
//! - Structure: close-based state machine with BOS / CHoCH events (same rules as `core.structure`).
//! - Fair value gaps with first touch, fill (a close through the far side = inversion) and IFVG invalidation.
//! - Equal highs / lows, session ranges, trading-day / week periods, sweeps of a level.

pub const H: i64 = 3600;
pub const DAY: i64 = 86400;

/// What the detectors need from a candle (open time and OHLC).
pub trait Candle {
    fn t(&self) -> i64;
    fn o(&self) -> f64;
    fn h(&self) -> f64;
    fn l(&self) -> f64;
    fn c(&self) -> f64;
}

// ---- New York time ----

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn year_of(t: i64) -> i64 {
    let z = t.div_euclid(DAY) + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    yoe + era * 400 + if mp >= 10 { 1 } else { 0 }
}

fn nth_sunday(y: i64, m: i64, nth: i64) -> i64 {
    let d0 = days_from_civil(y, m, 1);
    let wd = (d0 + 4).rem_euclid(7); // 0 = Sunday
    d0 + (7 - wd) % 7 + 7 * (nth - 1)
}

/// New York offset from UTC in seconds (−4 h in summer, −5 h in winter).
pub fn ny_offset(t: i64) -> i64 {
    let y = year_of(t);
    let start = nth_sunday(y, 3, 2) * DAY + 7 * H;
    let end = nth_sunday(y, 11, 1) * DAY + 6 * H;
    if t >= start && t < end { -4 * H } else { -5 * H }
}

/// New York wall-clock seconds.
pub fn ny_local(t: i64) -> i64 {
    t + ny_offset(t)
}

/// New York wall-clock seconds → UTC.
pub fn ny_to_utc(local: i64) -> i64 {
    let u = local - ny_offset(local + 5 * H);
    local - ny_offset(u)
}

/// Trading day number (17:00 New York → 17:00; the session opening Sunday 17:00 is Monday's).
pub fn trading_day(t: i64) -> i64 {
    (ny_local(t) + 7 * H).div_euclid(DAY)
}

/// Trading week number (weeks start with Monday's trading day, i.e. Sunday 17:00 New York).
pub fn trading_week(t: i64) -> i64 {
    (trading_day(t) + 3).div_euclid(7) // 1970-01-01 was a Thursday
}

/// Minutes since New York midnight.
pub fn ny_minute(t: i64) -> i64 {
    ny_local(t).rem_euclid(DAY) / 60
}

// ---- swings and structure ----

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Swing {
    pub i: usize,
    pub price: f64,
    /// Index of the candle that confirms it (i + n).
    pub conf: usize,
}

/// Strict fractal highs/lows with `n` candles each side; confirmed at i + n (core.find_swings).
pub fn swings<C: Candle>(bars: &[C], n: usize) -> (Vec<Swing>, Vec<Swing>) {
    let (mut hs, mut ls) = (Vec::new(), Vec::new());
    if bars.len() < 2 * n + 1 {
        return (hs, ls);
    }
    for i in n..bars.len() - n {
        let b = &bars[i];
        let (mut hi, mut lo) = (true, true);
        for (k, x) in bars.iter().enumerate().take(i + n + 1).skip(i - n) {
            if k == i {
                continue;
            }
            if !(b.h() > x.h()) {
                hi = false;
            }
            if !(b.l() < x.l()) {
                lo = false;
            }
        }
        if hi {
            hs.push(Swing { i, price: b.h(), conf: i + n });
        }
        if lo {
            ls.push(Swing { i, price: b.l(), conf: i + n });
        }
    }
    (hs, ls)
}

/// A structure break: candle `j` closed beyond `level` (the swing at `from`, or the protected extreme).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Break {
    pub j: usize,
    pub from: usize,
    pub level: f64,
    pub up: bool,
    /// Change of character (the trend flipped) rather than a break of structure in the trend's direction.
    pub choch: bool,
}

/// Close-based structure (core.structure): state after each candle (1 bullish, −1 bearish, 0 undefined) and the
/// breaks that changed or extended it.
pub fn structure<C: Candle>(bars: &[C], highs: &[Swing], lows: &[Swing]) -> (Vec<i8>, Vec<Break>) {
    let n = bars.len();
    let mut st = vec![0i8; n];
    let mut events = Vec::new();
    let mut state: i8 = 0;
    let mut prot: Option<(f64, usize)> = None;
    let (mut hp, mut lp) = (0usize, 0usize);
    let (mut last_h, mut last_l): (Option<Swing>, Option<Swing>) = (None, None);
    let (mut broken_h, mut broken_l) = (vec![false; n], vec![false; n]);
    for j in 0..n {
        while hp < highs.len() && highs[hp].conf < j {
            last_h = Some(highs[hp]);
            hp += 1;
        }
        while lp < lows.len() && lows[lp].conf < j {
            last_l = Some(lows[lp]);
            lp += 1;
        }
        let c = bars[j].c();
        let up_swing = last_h.is_some_and(|h| !broken_h[h.i] && c > h.price);
        let dn_swing = last_l.is_some_and(|l| !broken_l[l.i] && c < l.price);
        let up_prot = state == -1 && prot.is_some_and(|p| c > p.0);
        let dn_prot = state == 1 && prot.is_some_and(|p| c < p.0);
        let go_up = ((state == 1 || state == 0) && up_swing) || up_prot;
        let go_dn = !go_up && (((state == -1 || state == 0) && dn_swing) || dn_prot);
        if go_up {
            let (r, level) = if up_swing {
                let h = last_h.unwrap();
                broken_h[h.i] = true;
                (h.i, h.price)
            } else {
                (prot.unwrap().1, prot.unwrap().0)
            };
            events.push(Break { j, from: r, level, up: true, choch: state == -1 });
            let mut o = r;
            for k in r..=j {
                if bars[k].l() < bars[o].l() {
                    o = k;
                }
            }
            state = 1;
            prot = Some((bars[o].l(), o));
        } else if go_dn {
            let (r, level) = if dn_swing {
                let l = last_l.unwrap();
                broken_l[l.i] = true;
                (l.i, l.price)
            } else {
                (prot.unwrap().1, prot.unwrap().0)
            };
            events.push(Break { j, from: r, level, up: false, choch: state == 1 });
            let mut o = r;
            for k in r..=j {
                if bars[k].h() > bars[o].h() {
                    o = k;
                }
            }
            state = -1;
            prot = Some((bars[o].h(), o));
        }
        st[j] = state;
    }
    (st, events)
}

/// Structure state after each candle (1 bullish, −1 bearish, 0 undefined).
pub fn structure_state<C: Candle>(bars: &[C], highs: &[Swing], lows: &[Swing]) -> Vec<i8> {
    structure(bars, highs, lows).0
}

/// Wilder ATR (simple average for the first `len` true ranges); out[0] = out[1].
pub fn atr<C: Candle>(bars: &[C], len: usize) -> Vec<f64> {
    let n = bars.len();
    if n < 2 {
        return bars.iter().map(|b| (b.h() - b.l()).max(1e-12)).collect();
    }
    let mut out = vec![0.0; n];
    let (mut sum, mut a): (f64, Option<f64>) = (0.0, None);
    for i in 1..n {
        let (b, pc) = (&bars[i], bars[i - 1].c());
        let tr = (b.h() - b.l()).max((b.h() - pc).abs()).max((b.l() - pc).abs());
        a = Some(match a {
            None if i < len => {
                sum += tr;
                out[i] = sum / i as f64;
                continue;
            }
            None => (sum + tr) / len as f64,
            Some(v) => (v * (len as f64 - 1.0) + tr) / len as f64,
        });
        out[i] = a.unwrap();
    }
    out[0] = out[1];
    out
}

// ---- fair value gaps ----

/// A three-candle gap: bullish when candle 1's high is below candle 3's low (zone c1.h → c3.l), bearish when
/// candle 1's low is above candle 3's high. Indices are into the bars the gap was found on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fvg {
    /// Index of the third candle (the gap exists once it closes).
    pub i: usize,
    pub bull: bool,
    pub top: f64,
    pub bottom: f64,
}

/// Every gap at least `min_size` (price units, per candle — e.g. 0.1 × ATR) wide, oldest first.
pub fn fvgs<C: Candle>(bars: &[C], min_size: &dyn Fn(usize) -> f64) -> Vec<Fvg> {
    let mut out = Vec::new();
    for k in 2..bars.len() {
        let (c1, c3) = (&bars[k - 2], &bars[k]);
        if c1.h() < c3.l() && c3.l() - c1.h() >= min_size(k) {
            out.push(Fvg { i: k, bull: true, top: c3.l(), bottom: c1.h() });
        } else if c1.l() > c3.h() && c1.l() - c3.h() >= min_size(k) {
            out.push(Fvg { i: k, bull: false, top: c1.l(), bottom: c3.h() });
        }
    }
    out
}

/// What happened to a gap afterwards (times of the first candle doing it).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FvgLife {
    /// First candle trading into the zone.
    pub touched: Option<i64>,
    /// First candle closing through the far side — the gap is filled and inverts (an IFVG of the other side).
    pub inverted: Option<i64>,
    /// After the inversion, the first candle closing back through the other side — the IFVG no longer holds.
    pub invalid: Option<i64>,
}

impl FvgLife {
    /// Follows a gap through later candles (call repeatedly with consecutive slices; stops once invalid).
    pub fn track<C: Candle>(&mut self, g: &Fvg, bars: &[C]) {
        for b in bars {
            if self.invalid.is_some() {
                return;
            }
            if self.touched.is_none() && (if g.bull { b.l() <= g.top } else { b.h() >= g.bottom }) {
                self.touched = Some(b.t());
            }
            match self.inverted {
                None if (g.bull && b.c() < g.bottom) || (!g.bull && b.c() > g.top) => {
                    self.touched.get_or_insert(b.t());
                    self.inverted = Some(b.t());
                }
                Some(_) if (g.bull && b.c() > g.top) || (!g.bull && b.c() < g.bottom) => self.invalid = Some(b.t()),
                _ => {}
            }
        }
    }
}

// ---- liquidity ----

/// First candle from `from` on that trades beyond `level` (above for a high, below for a low).
pub fn swept<C: Candle>(bars: &[C], from: usize, level: f64, high: bool) -> Option<usize> {
    (from..bars.len()).find(|&k| if high { bars[k].h() > level } else { bars[k].l() < level })
}

/// Equal highs / lows: two confirmed swings within `tol(b)` of each other, nothing between them beyond the pair.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqLevel {
    pub high: bool,
    pub a: usize,
    pub b: usize,
    pub price: f64,
}

/// Pairs among the swings confirmed at or after `since` (most recent pair per swing `b`), as in the IFVG engine.
pub fn equal_levels<C: Candle>(bars: &[C], list: &[Swing], high: bool, since: usize, tol: &dyn Fn(usize) -> f64) -> Vec<EqLevel> {
    let recent: Vec<&Swing> = list.iter().filter(|s| s.i >= since).collect();
    let mut out = Vec::new();
    for (x, a) in recent.iter().enumerate() {
        for b in &recent[x + 1..] {
            if (a.price - b.price).abs() > tol(b.conf.min(bars.len() - 1)) {
                continue;
            }
            let lvl = if high { a.price.max(b.price) } else { a.price.min(b.price) };
            let poked = (a.i + 1..b.i).any(|k| if high { bars[k].h() > lvl } else { bars[k].l() < lvl });
            if !poked {
                out.push(EqLevel { high, a: a.i, b: b.i, price: lvl });
            }
        }
    }
    out
}

/// A span of candles: a trading day / week or one occurrence of a session.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Period {
    /// Start time of the period (not of its first candle).
    pub t0: i64,
    /// End time of the period.
    pub t1: i64,
    pub i0: usize,
    pub i1: usize,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
}

fn group<C: Candle>(bars: &[C], key: impl Fn(i64) -> i64, bounds: impl Fn(i64) -> (i64, i64)) -> Vec<Period> {
    let mut out: Vec<Period> = Vec::new();
    let mut cur = i64::MIN;
    for (i, b) in bars.iter().enumerate() {
        let k = key(b.t());
        if k != cur || out.is_empty() {
            cur = k;
            let (t0, t1) = bounds(k);
            out.push(Period { t0, t1, i0: i, i1: i, open: b.o(), high: b.h(), low: b.l(), close: b.c() });
        } else {
            let p = out.last_mut().unwrap();
            p.i1 = i;
            p.high = p.high.max(b.h());
            p.low = p.low.min(b.l());
            p.close = b.c();
        }
    }
    out
}

/// Trading days (17:00 → 17:00 New York).
pub fn trading_days<C: Candle>(bars: &[C]) -> Vec<Period> {
    group(bars, trading_day, |d| (ny_to_utc(d * DAY - 7 * H), ny_to_utc((d + 1) * DAY - 7 * H)))
}

/// Trading weeks (Sunday 17:00 → Friday 17:00 New York).
pub fn trading_weeks<C: Candle>(bars: &[C]) -> Vec<Period> {
    group(bars, trading_week, |w| {
        let d = w * 7 - 3; // Monday's trading day
        (ny_to_utc(d * DAY - 7 * H), ny_to_utc((d + 5) * DAY - 7 * H))
    })
}

/// New York calendar days (midnight → midnight): their open is ICT's "midnight open".
pub fn ny_days<C: Candle>(bars: &[C]) -> Vec<Period> {
    group(bars, |t| ny_local(t).div_euclid(DAY), |d| (ny_to_utc(d * DAY), ny_to_utc((d + 1) * DAY)))
}

/// Every occurrence of a New York session [start, end) in minutes after midnight (may wrap past midnight, e.g.
/// Asia 20:00 → 00:00 = 1200 → 1440). Only candles opening inside the session count.
pub fn sessions<C: Candle>(bars: &[C], start: i64, end: i64) -> Vec<Period> {
    let len = (end - start).rem_euclid(1440).max(1);
    let inside = |t: i64| (ny_minute(t) - start).rem_euclid(1440) < len;
    let key = |t: i64| (ny_local(t) - start * 60).div_euclid(DAY);
    let mut out = Vec::new();
    let mut i = 0;
    while i < bars.len() {
        if !inside(bars[i].t()) {
            i += 1;
            continue;
        }
        let k = key(bars[i].t());
        let mut j = i;
        while j + 1 < bars.len() && inside(bars[j + 1].t()) && key(bars[j + 1].t()) == k {
            j += 1;
        }
        let s = &bars[i..=j];
        let t0 = ny_to_utc(k * DAY + start * 60);
        out.push(Period {
            t0, t1: t0 + len * 60, i0: i, i1: j, open: s[0].o(), close: s[s.len() - 1].c(),
            high: s.iter().map(|b| b.h()).fold(f64::NEG_INFINITY, f64::max),
            low: s.iter().map(|b| b.l()).fold(f64::INFINITY, f64::min),
        });
        i = j + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Copy)]
    struct B(i64, f64, f64, f64, f64);
    impl Candle for B {
        fn t(&self) -> i64 { self.0 }
        fn o(&self) -> f64 { self.1 }
        fn h(&self) -> f64 { self.2 }
        fn l(&self) -> f64 { self.3 }
        fn c(&self) -> f64 { self.4 }
    }
    const T0: i64 = 1797285600; // Mon 14 Dec 2026 17:00 NY = start of Tue 15th's trading day

    fn bars(rows: &[(f64, f64, f64, f64)], step: i64) -> Vec<B> {
        rows.iter().enumerate().map(|(k, r)| B(T0 + k as i64 * step, r.0, r.1, r.2, r.3)).collect()
    }

    #[test]
    fn new_york_time_and_trading_days() {
        assert_eq!(ny_offset(1797206400), -5 * H);
        assert_eq!(ny_offset(1783987200), -4 * H);
        assert_eq!(ny_to_utc(ny_local(T0)), T0);
        assert_eq!(trading_day(T0) - trading_day(T0 - 60), 1);
        assert_eq!(ny_minute(T0), 17 * 60);
        // Sunday 13 Dec 2026 17:00 NY starts a new trading week; Friday 17:00 is still the old one
        let sun = T0 - DAY;
        assert_eq!(trading_week(sun), trading_week(T0));
        assert_eq!(trading_week(sun - 60), trading_week(T0) - 1);
    }

    #[test]
    fn gaps_are_touched_inverted_and_invalidated() {
        // bullish gap 101 → 103 at index 2, touched at 4, closed below 101 at 5 (inversion), back above 103 at 7
        let b = bars(&[(100.0, 101.0, 99.0, 100.5), (100.5, 104.0, 100.0, 103.5), (103.5, 106.0, 103.0, 105.0),
            (105.0, 106.0, 104.0, 105.5), (105.5, 105.6, 102.5, 103.0), (103.0, 103.2, 99.5, 100.0),
            (100.0, 102.0, 99.0, 101.5), (101.5, 104.0, 101.0, 103.8)], 300);
        let gaps = fvgs(&b, &|_| 0.0);
        assert_eq!(gaps[0], Fvg { i: 2, bull: true, top: 103.0, bottom: 101.0 });
        let mut life = FvgLife::default();
        life.track(&gaps[0], &b[3..6]);
        life.track(&gaps[0], &b[6..]);
        assert_eq!((life.touched, life.inverted, life.invalid), (Some(b[4].0), Some(b[5].0), Some(b[7].0)));
        // a minimum size filters it out
        assert!(fvgs(&b, &|_| 2.5).iter().all(|g| g.i != 2));
    }

    #[test]
    fn swings_structure_breaks_and_equal_highs() {
        // up, pullback, higher high breaking the swing high → BOS up; then a close below the protected low → CHoCH
        let closes = [10.0, 11.0, 12.0, 13.0, 12.0, 11.0, 10.5, 11.5, 12.5, 13.5, 14.5, 13.0, 12.0, 9.0, 8.5];
        let rows: Vec<(f64, f64, f64, f64)> = closes.iter().map(|&c| (c, c + 0.4, c - 0.4, c)).collect();
        let b = bars(&rows, 300);
        let (hs, ls) = swings(&b, 2);
        assert_eq!(hs.iter().map(|s| s.i).collect::<Vec<_>>(), vec![3, 10]);
        assert_eq!(ls.iter().map(|s| s.i).collect::<Vec<_>>(), vec![6]);
        let (st, ev) = structure(&b, &hs, &ls);
        assert_eq!(ev[0], Break { j: 9, from: 3, level: 13.4, up: true, choch: false });
        assert!(ev.iter().any(|e| !e.up && e.choch));
        assert_eq!(*st.last().unwrap(), -1);
        // equal highs: two swing highs within tolerance, nothing above them in between
        let rows = [(1.0, 5.0, 0.5, 1.0), (1.0, 6.0, 0.5, 2.0), (2.0, 10.0, 1.0, 3.0), (3.0, 6.0, 1.0, 2.0), (2.0, 5.0, 1.0, 2.0),
            (2.0, 6.0, 1.0, 2.0), (2.0, 10.05, 1.0, 3.0), (3.0, 6.0, 1.0, 2.0), (2.0, 5.0, 1.0, 2.0)];
        let b = bars(&rows, 300);
        let (hs, _) = swings(&b, 2);
        let eq = equal_levels(&b, &hs, true, 0, &|_| 0.1);
        assert_eq!(eq, vec![EqLevel { high: true, a: 2, b: 6, price: 10.05 }]);
        assert_eq!(swept(&b, 7, 10.05, true), None);
    }

    #[test]
    fn days_weeks_and_sessions_group_candles() {
        // 30 hours of 1h candles from Mon 17:00 NY: two trading days; Asia (20:00–00:00) twice, London once
        let rows: Vec<(f64, f64, f64, f64)> = (0..30).map(|k| (k as f64, k as f64 + 1.0, k as f64 - 1.0, k as f64 + 0.5)).collect();
        let b = bars(&rows, H);
        let days = trading_days(&b);
        assert_eq!(days.len(), 2);
        assert_eq!((days[0].i0, days[0].i1, days[0].t0, days[0].high), (0, 23, T0, 24.0));
        assert_eq!(trading_weeks(&b).len(), 1);
        let asia = sessions(&b, 20 * 60, 0);
        assert_eq!((asia.len(), asia[0].i0, asia[0].i1, asia[0].t1 - asia[0].t0), (2, 3, 6, 4 * H));
        let london = sessions(&b, 2 * 60, 5 * 60);
        assert_eq!((london[0].i0, london[0].i1, london[0].low), (9, 11, 8.0));
        let mid = ny_days(&b);
        assert_eq!(mid[1].i0, 7); // 00:00 New York
    }
}
