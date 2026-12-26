//! NAS100 Inverse FVG Playbook — Bias → Level → Sweep → Trigger → Target (the user's playbook, 2026-12-20; README
//! "IFVG playbook"). Long logic once; shorts run on mirrored prices. Each side produces candidate trades; one sequential
//! pass then applies the account rules (one position at a time, max trades / stop after a win or N losses per day).
//!
//! Long, per trading window (Asian 20:00–00:00 or NY 08:30–12:00, New York time):
//! 1. Bias: yesterday's daily close above the close before it, body ≥ `bias_body` × range.
//! 2. Level: price tapped (first touch) a bullish 1H/4H/D1 FVG since the trading day (or the window) started.
//! 3. Sweep: inside the window price trades beyond a marked level still intact at the window start (Asian / previous-day /
//!    prior NY-session high or low, equal highs or lows on 15m).
//! 4. Trigger: from the sweep on, the down leg's newest bearish FVG; the first candle closing above its top = entry.
//! 5. Stop beyond the inversion candle (or the leg's low), target the nearest untaken 1H swing high ≥ `min_rr`
//!    (on the candle body by default). Exits on 5m; stop and target in one candle = stop.

use crate::common::{aggregate, atr_py, bisect_left_t, bisect_right_e, index_at, mirror, ny_offset, structure_state, swings, RangeMin, Swing};
use crate::types::{Bar, Trade};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Params {
    pub windows: String,     // "both" | "asian" | "ny"
    pub bias: String,        // "daily" | "none"
    pub bias_body: f64,      // indecision: yesterday's body below this share of its range → no trade
    pub levels: String,      // "all" (1H+4H+D1 FVGs) | "h4d1" | "d1" | "none"
    pub zone_age_days: f64,  // an FVG first touched later than this after it formed does not count
    pub tap_since: String,   // "day" (tap since 17:00 NY) | "window"
    pub tap_max_h: f64,      // the tap must be at most this many hours before the entry (0 = off)
    pub zone_max_atr: f64,   // entry at most this many 1H ATRs beyond the tapped zone, on the side it was approached from (0 = off)
    pub min_vol_ratio: f64,  // daily ATR(14) at the bias candle ≥ this × its 100-day median (0 = off)
    pub zone_min_atr: f64,   // the HTF FVG must be at least this × that timeframe's ATR(14) wide (0 = off)
    pub zone_hold: bool,     // no 5m close beyond the zone's far side between the tap and the entry
    pub sweep_asian: bool,
    pub sweep_pd: bool,
    pub sweep_ny: bool,
    pub sweep_eq: bool,
    pub sweep_side: String,  // "any" (playbook) | "opposite" (longs only after a low is swept)
    pub eq_tol_atr: f64,     // equal highs/lows: within this × 15m ATR
    pub eq_lookback_h: i64,
    pub trigger_tf: String,  // "m5" | "m15" | "auto" (highest of 5m/4m/3m/2m/1m with an FVG in the leg; needs 1m)
    pub leg_hours: f64,      // how far back from the leg's low its start is searched
    pub stop: String,        // "inversion" | "leg"
    pub min_stop_atr: f64,   // stop at least this × 5m ATR from entry (0 = off)
    pub target: String,      // "liquidity" | "fixed"
    pub min_rr: f64,
    pub tp_on: String,       // "body" | "wick"
    pub liq_lookback_h: usize,
    pub max_trades_day: usize,
    pub max_losses_day: usize,
    pub stop_after_win: bool,
    pub news: bool,
    pub news_block_min: i64,
    pub asian_cost_mult: f64,
    pub max_hold: usize,     // 5m candles before an open trade is left out (still open at the data's end)
    pub swing_n: usize,
    pub live: bool,          // live signals: a trade still running at the data's end is kept (outcome "open", r 0)
    /// "playbook" (as written: any first tap since the day / window began, then a sweep, then the trigger) |
    /// "reaction" (the user's reading, 2026-12-21: the manipulation leg itself makes the FIRST touch of an unmitigated
    /// HTF FVG and the 1–5m inversion is the bounce off it; a liquidity sweep by that leg grades the setup A+).
    pub entry_rule: String,
    pub require_sweep: bool, // reaction: trade only after a sweep (playbook mode always waits for one)
    pub min_grade: String,   // reaction: "A" (any) | "A+" (only setups whose leg swept liquidity)
    pub h1_trend: bool,      // 1H FVGs count only while the 4H structure (last break) agrees with the bias side
}
impl Default for Params {
    fn default() -> Self {
        Params {
            windows: "both".into(), bias: "daily".into(), bias_body: 0.3, levels: "all".into(), zone_age_days: 20.0,
            tap_since: "day".into(), tap_max_h: 0.0, zone_max_atr: 0.0, min_vol_ratio: 0.0, zone_min_atr: 0.0, zone_hold: false, sweep_asian: true, sweep_pd: true, sweep_ny: true, sweep_eq: true,
            sweep_side: "any".into(), eq_tol_atr: 0.1, eq_lookback_h: 48, trigger_tf: "m5".into(), leg_hours: 3.0,
            stop: "inversion".into(), min_stop_atr: 0.0, target: "liquidity".into(), min_rr: 1.5, tp_on: "body".into(),
            liq_lookback_h: 240, max_trades_day: 2, max_losses_day: 2, stop_after_win: true, news: true, news_block_min: 30,
            asian_cost_mult: 2.0, max_hold: 2016, swing_n: 2, live: false, entry_rule: "playbook".into(), require_sweep: false,
            min_grade: "A".into(), h1_trend: false,
        }
    }
}

const H: i64 = 3600;
const DAY: i64 = 86400;

/// New York wall-clock seconds → UTC.
fn ny_to_utc(local: i64) -> i64 {
    let u = local - ny_offset(local + 5 * H);
    local - ny_offset(u)
}
/// Start (UTC) of the trading day (17:00 New York → 17:00) containing t.
pub(crate) fn day_start(t: i64) -> i64 {
    let local = t + ny_offset(t);
    ny_to_utc((local - 17 * H).div_euclid(DAY) * DAY + 17 * H)
}

#[derive(Clone, Copy)]
struct Tap {
    t: i64,
    lo: f64,
    hi: f64,
    tf: &'static str,
    formed: i64,
    size_atr: f64, // the gap's height ÷ its timeframe's ATR(14) at the third candle ("how obvious")
}

/// First touch of every bullish FVG on `htf` (within `max_age` seconds of forming), oldest first.
fn taps(htf: &[Bar], tf: &'static str, m5: &[Bar], m5_lo: &RangeMin, max_age: i64, min_atr: f64, out: &mut Vec<Tap>) {
    let atr = atr_py(htf, 14);
    for k in 2..htf.len() {
        let (c1, c3) = (htf[k - 2], htf[k]);
        if c1.h >= c3.l || (min_atr > 0.0 && c3.l - c1.h < min_atr * atr[k]) {
            continue;
        }
        let formed = c3.e;
        let (i, n) = (bisect_left_t(m5, formed), bisect_left_t(m5, formed + max_age));
        if let Some(j) = m5_lo.first_at_or_below(i, n, c3.l) {
            let size_atr = if atr[k] > 0.0 { (c3.l - c1.h) / atr[k] } else { f64::NAN };
            out.push(Tap { t: m5[j].t, lo: c1.h, hi: c3.l, tf, formed, size_atr });
        }
    }
}

struct Gap {
    top: f64,
    bottom: f64,
    c3: usize,
    st: usize, // the leg's start (its highest candle)
}

/// Newest bearish FVG of the leg ending at `li` (leg start = highest high in the `leg_n` candles before the low).
fn leg_gap(tb: &[Bar], li: usize, leg_n: usize) -> Option<Gap> {
    let s0 = li.saturating_sub(leg_n);
    let mut st = s0;
    for x in s0..=li {
        if tb[x].h > tb[st].h {
            st = x;
        }
    }
    (st..li.saturating_sub(1)).rev().find(|&a| tb[a].l > tb[a + 2].h).map(|a| Gap { top: tb[a].l, bottom: tb[a + 2].h, c3: a + 2, st })
}

struct Cand {
    t_entry: i64,
    t_exit: i64,
    i_entry: usize,
    i_exit: usize,
    entry: f64,
    stop: f64,
    tp: f64,
    r: f64,
    long: bool,
    open: bool, // live mode: no exit yet
    // evidence (this side's orientation; converted to real prices in `run`)
    trig: Trig,
    tap: Tap,
    window: &'static str,
    ws: i64,
    we: i64,
    bias_t: i64,
    liq_t: Option<i64>,
    grade: &'static str, // reaction rule: "A+" (the leg swept liquidity) | "A"; "" in playbook mode
    bias: (Bar, f64),    // yesterday's daily candle and the close before it (this side's orientation)
    raw_stop: f64,       // the stop beyond the leg before the minimum-distance floor
    dist: f64,           // entry beyond the zone's near side in 1H ATRs (NaN: no zone or no ATR)
}

struct Side<'a> {
    d1: &'a [Bar],
    m1: &'a [Bar], // real (unmirrored) 1m candles around the windows; only for the "auto" trigger
    h1: &'a [Bar],
    m5: &'a [Bar],
    m15: &'a [Bar],
    tb: &'a [Bar],
    tb_secs: i64,
    m5_lo: RangeMin,
    m5_hi: RangeMin, // −high
    m5_close: RangeMin,
    m15_hi: RangeMin,
    m15_lo: RangeMin,
    m15_atr: Vec<f64>,
    m15_sw: (Vec<Swing>, Vec<Swing>),
    m5_atr: Vec<f64>,
    h1_highs: Vec<Swing>,
    h1_rmax: RangeMin,
    h1_atr: Vec<f64>,
    d1_vol: Vec<f64>, // daily ATR ÷ its 100-day median, per daily candle
    taps: Vec<Tap>,
}

impl Side<'_> {
    fn max_high(&self, a: usize, b: usize) -> f64 {
        if a >= b { f64::NEG_INFINITY } else { -self.m5_hi.q(a as isize, b as isize - 1) }
    }
    fn min_low(&self, a: usize, b: usize) -> f64 {
        if a >= b { f64::INFINITY } else { self.m5_lo.q(a as isize, b as isize - 1) }
    }
    /// (high, low, end index) of the m5 candles in [a, b), if any.
    fn range(&self, a: i64, b: i64) -> Option<(f64, f64, usize)> {
        let (ia, ib) = (bisect_left_t(self.m5, a), bisect_left_t(self.m5, b));
        (ia < ib).then(|| (self.max_high(ia, ib), self.min_low(ia, ib), ib))
    }

    /// Lowest still-intact marked high and highest still-intact marked low at the window start `ws`, with their kinds.
    fn levels(&self, p: &Params, local_day: i64, ny: bool, ws: i64, ws_i: usize, k_d1: usize) -> Levels {
        let mut lv = Levels { hmin: f64::INFINITY, hkind: "", lmax: f64::NEG_INFINITY, lkind: "", allow_high: p.sweep_side != "opposite" };
        let mut add = |hi: f64, lo: f64, from: usize, kind: &'static str| {
            if self.max_high(from, ws_i) < hi && hi < lv.hmin {
                lv.hmin = hi;
                lv.hkind = kind;
            }
            if self.min_low(from, ws_i) > lo && lo > lv.lmax {
                lv.lmax = lo;
                lv.lkind = kind;
            }
        };
        if p.sweep_pd {
            let d = self.d1[k_d1];
            add(d.h, d.l, bisect_left_t(self.m5, d.e), "previous day");
        }
        if p.sweep_asian && ny {
            if let Some((h, l, end)) = self.range(ny_to_utc(local_day - DAY + 20 * H), ny_to_utc(local_day)) {
                add(h, l, end, "Asian session");
            }
        }
        if p.sweep_ny {
            for back in (if ny { 1 } else { 0 })..7 {
                let d = local_day - back * DAY;
                let (a, b) = (ny_to_utc(d + 8 * H + 30 * 60), ny_to_utc(d + 12 * H));
                if b > ws {
                    continue;
                }
                if let Some((h, l, end)) = self.range(a, b) {
                    add(h, l, end, "prior NY session");
                    break;
                }
            }
        }
        if p.sweep_eq {
            let i15 = bisect_left_t(self.m15, ws);
            let since = ws - p.eq_lookback_h * H;
            for (list, high) in [(&self.m15_sw.0, true), (&self.m15_sw.1, false)] {
                let recent: Vec<&Swing> = list.iter().filter(|s| s.conf < i15 && self.m15[s.i].t >= since).collect();
                for (x, a) in recent.iter().enumerate() {
                    for b in &recent[x + 1..] {
                        let tol = p.eq_tol_atr * self.m15_atr[b.conf];
                        if (a.price - b.price).abs() > tol {
                            continue;
                        }
                        // nothing between the two may poke beyond them, and the pair must still be intact at ws
                        let from = bisect_left_t(self.m5, self.m15[b.i].e);
                        if high {
                            let lvl = a.price.max(b.price);
                            if b.i > a.i + 1 && -self.m15_hi.q(a.i as isize + 1, b.i as isize - 1) > lvl {
                                continue;
                            }
                            if self.max_high(from, ws_i) < lvl && lvl < lv.hmin {
                                lv.hmin = lvl;
                                lv.hkind = "equal";
                            }
                        } else {
                            let lvl = a.price.min(b.price);
                            if b.i > a.i + 1 && self.m15_lo.q(a.i as isize + 1, b.i as isize - 1) < lvl {
                                continue;
                            }
                            if self.min_low(from, ws_i) > lvl && lvl > lv.lmax {
                                lv.lmax = lvl;
                                lv.lkind = "equal";
                            }
                        }
                    }
                }
            }
        }
        lv
    }

    /// Liquidity the manipulation leg took (reaction rule): a marked low intact at the window start (Asian / previous day /
    /// prior NY / equal lows), else the highest 15m swing low confirmed before the leg began, at most `lookback` s old,
    /// still intact then, and traded through by the leg ("recently engineered" liquidity).
    fn leg_sweep(&self, lv: &Option<Levels>, tr: &Trig, lookback: i64) -> Option<Swept> {
        self.leg_sweep_at(lv, tr.leg_low, tr.leg_t0, tr.leg_t1, lookback)
    }

    fn leg_sweep_at(&self, lv: &Option<Levels>, leg_low: f64, leg_t0: i64, leg_t1: i64, lookback: i64) -> Option<Swept> {
        if let Some(l) = lv {
            if l.lmax.is_finite() && leg_low < l.lmax {
                return Some(Swept { level: l.lmax, kind: l.lkind, high: false, t: leg_t1 });
            }
        }
        let i0 = bisect_left_t(self.m5, leg_t0);
        let mut best: Option<f64> = None;
        for sw in &self.m15_sw.1 {
            let (c, b) = (self.m15[sw.conf], self.m15[sw.i]);
            if c.e > leg_t0 || b.t < leg_t0 - lookback || sw.price <= leg_low || best.is_some_and(|x| sw.price <= x) {
                continue;
            }
            if self.min_low(bisect_left_t(self.m5, b.e), i0) > sw.price {
                best = Some(sw.price);
            }
        }
        best.map(|level| Swept { level, kind: "15m swing", high: false, t: leg_t1 })
    }

    /// Reaction rule, first touch by the leg: the highest-timeframe zone whose first touch happened during the leg
    /// [leg_t0, leg_t1 + tf) and which the leg's low reached.
    fn leg_tap(&self, leg_low: f64, leg_t0: i64, leg_t1: i64, tf: i64) -> Option<Tap> {
        let rank = |tf: &str| match tf { "d1" => 3, "h4" => 2, _ => 1 };
        let i = self.taps.partition_point(|x| x.t < leg_t0 - 300);
        self.taps[i..].iter().take_while(|x| x.t < leg_t1 + tf).filter(|x| leg_low <= x.hi).max_by_key(|x| (rank(x.tf), x.t)).copied()
    }

    /// Nearest untaken 1H swing high above `entry` that is at least `min_rr` × risk away (price on the body or wick),
    /// with the swing candle's open time.
    fn liquidity(&self, p: &Params, entry: f64, risk: f64, t: i64) -> Option<(f64, i64)> {
        let last = bisect_right_e(self.h1, t) as isize - 1;
        if last < 0 {
            return None;
        }
        // the part of the current hour already traded (between the last closed 1H candle and t)
        let live_hi = self.max_high(bisect_left_t(self.m5, self.h1[last as usize].e), bisect_left_t(self.m5, t));
        let mut best: Option<(f64, i64)> = None;
        for sw in &self.h1_highs {
            if sw.conf as isize > last || (sw.i + p.liq_lookback_h) < last as usize || sw.price <= entry {
                continue;
            }
            if -self.h1_rmax.q(sw.i as isize + 1, last) > sw.price || live_hi > sw.price {
                continue;
            }
            let c = self.h1[sw.i];
            let tp = if p.tp_on == "wick" { sw.price } else { c.o.max(c.c) };
            if tp - entry < p.min_rr * risk - 1e-12 {
                continue;
            }
            if best.map_or(true, |b| tp < b.0) {
                best = Some((tp, c.t));
            }
        }
        best
    }
}

/// A trigger found by a scan: the inversion close at `t`, before the news / level / target checks, with the evidence
/// needed to draw it (all in this side's orientation).
#[derive(Clone)]
struct Trig {
    t: i64,
    t_open: i64,
    tf: i64, // the trigger candle's (and the watched gap's) timeframe in seconds
    close: f64,
    bar_low: f64,
    leg_low: f64,
    leg_t1: i64, // when the leg made that low
    leg_t0: i64, // the leg's start (its highest candle)
    leg_p0: f64,
    gap: (f64, f64),
    gap_t0: i64, // the gap's first candle opens …
    gap_t1: i64, // … and its third candle closes
    sweep: Swept,
}

/// Marked levels intact at a window's start: the lowest high and the highest low, with what they are.
#[derive(Clone, Copy)]
struct Levels {
    hmin: f64,
    hkind: &'static str,
    lmax: f64,
    lkind: &'static str,
    allow_high: bool,
}

/// The level a sweep took: kind ("previous day", "Asian session", "prior NY session", "equal"; "" = no sweep rule).
#[derive(Clone, Copy)]
struct Swept {
    level: f64,
    kind: &'static str,
    high: bool,
    t: i64,
}

fn swept_by(b: &Bar, lv: &Option<Levels>) -> Option<Swept> {
    match lv {
        None => Some(Swept { level: f64::NAN, kind: "", high: false, t: b.e }),
        Some(l) if l.allow_high && b.h > l.hmin => Some(Swept { level: l.hmin, kind: l.hkind, high: true, t: b.e }),
        Some(l) if b.l < l.lmax => Some(Swept { level: l.lmax, kind: l.lkind, high: false, t: b.e }),
        _ => None,
    }
}

/// Single-timeframe trigger (5m or 15m): from the sweep on (`gate`; else from the window start), the leg's newest
/// bearish FVG; a close above it fires.
#[allow(clippy::too_many_arguments)]
fn scan_tf(tb: &[Bar], tb_secs: i64, jb0: usize, we: i64, lv: &Option<Levels>, leg_n: usize, gate: bool, out: &mut Vec<Trig>) {
    let mut swept: Option<Swept> = None;
    let (mut low, mut li, mut gap): (f64, usize, Option<Gap>) = (f64::INFINITY, 0, None);
    let mut j = jb0;
    while j < tb.len() && tb[j].e <= we {
        let b = tb[j];
        if swept.is_none() {
            swept = if gate { swept_by(&b, lv) } else { Some(Swept { level: f64::NAN, kind: "", high: false, t: b.e }) };
            if swept.is_none() {
                j += 1;
                continue;
            }
        }
        if b.l <= low {
            low = b.l;
            li = j;
            gap = leg_gap(tb, j, leg_n);
        }
        if matches!(&gap, Some(g) if j > g.c3 && b.c > g.top) {
            let g = gap.take().unwrap();
            out.push(Trig {
                t: b.e, t_open: b.t, tf: tb_secs, close: b.c, bar_low: b.l, leg_low: low, leg_t1: tb[li].t,
                leg_t0: tb[g.st].t, leg_p0: tb[g.st].h, gap: (g.bottom, g.top), gap_t0: tb[g.c3 - 2].t, gap_t1: tb[g.c3].e,
                sweep: swept.unwrap(),
            });
            low = f64::INFINITY; // the next trigger needs a fresh leg
        }
        j += 1;
    }
}

/// "Highest FVG" trigger: during the leg into the level, the highest of 5m/4m/3m/2m/1m that has a bearish FVG in the leg
/// is watched; a close of THAT timeframe above its newest gap fires. Only closed candles are used (no look-ahead).
/// `m1` = the window's 1m candles plus look-back, already in this side's orientation; `m5w` = its 5m candles.
fn scan_multi(m1: &[Bar], m5w: &[Bar], ws: i64, we: i64, lv: &Option<Levels>, leg_secs: i64, gate: bool, out: &mut Vec<Trig>) {
    if m1.len() < 3 {
        return;
    }
    const SECS: [i64; 5] = [300, 240, 180, 120, 60];
    let (a4, a3, a2) = (aggregate(m1, 240), aggregate(m1, 180), aggregate(m1, 120));
    let series: [&[Bar]; 5] = [m5w, &a4, &a3, &a2, m1];
    let mut closed = [0usize; 5];
    let mut swept: Option<Swept> = None;
    let (mut low, mut t_low) = (f64::INFINITY, 0i64);
    // (timeframe, gap top, gap bottom, gap's 3rd candle, leg start in m1)
    let mut watched: Option<(usize, f64, f64, usize, usize)> = None;
    for j in bisect_left_t(m1, ws)..m1.len() {
        let b = m1[j];
        if b.e > we {
            break;
        }
        let t = b.e;
        let mut closed_now = [false; 5];
        for k in 0..5 {
            while closed[k] < series[k].len() && series[k][closed[k]].e <= t {
                closed[k] += 1;
                closed_now[k] = true;
            }
        }
        if swept.is_none() {
            swept = if gate { swept_by(&b, lv) } else { Some(Swept { level: f64::NAN, kind: "", high: false, t: b.e }) };
            if swept.is_none() {
                continue;
            }
        }
        let mut recompute = closed_now.iter().any(|&x| x);
        if b.l <= low {
            low = b.l;
            t_low = b.t;
            recompute = true;
        }
        if recompute && low.is_finite() {
            let (ia, il) = (bisect_left_t(m1, t_low - leg_secs), bisect_left_t(m1, t_low));
            let mut st = ia;
            for x in ia..=il.min(m1.len() - 1) {
                if m1[x].h > m1[st].h {
                    st = x;
                }
            }
            let st_t = m1[st].t;
            watched = None;
            for (k, s) in series.iter().enumerate() {
                let n = closed[k];
                if n < 3 {
                    continue;
                }
                let ia = s.partition_point(|x| x.e <= st_t); // the candle holding the leg's start
                let ic = s.partition_point(|x| x.t <= t_low).saturating_sub(1).min(n - 1); // ... and its low
                if ic < ia + 2 {
                    continue;
                }
                if let Some(a) = (ia..=ic - 2).rev().find(|&a| s[a].l > s[a + 2].h) {
                    watched = Some((k, s[a].l, s[a + 2].h, a + 2, st));
                    break;
                }
            }
        }
        if let Some((k, top, bottom, c3, st)) = watched {
            let idx = closed[k].wrapping_sub(1);
            if closed_now[k] && idx > c3 && series[k][idx].c > top {
                let (cb, s) = (series[k][idx], series[k]);
                out.push(Trig {
                    t, t_open: cb.t, tf: SECS[k], close: cb.c, bar_low: cb.l, leg_low: low, leg_t1: t_low, leg_t0: m1[st].t,
                    leg_p0: m1[st].h, gap: (bottom, top), gap_t0: s[c3 - 2].t, gap_t1: s[c3].e, sweep: swept.unwrap(),
                });
                low = f64::INFINITY;
                watched = None;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn side_candidates(s: &Side, p: &Params, long: bool, spread: f64, cost: f64, events: &[i64], out: &mut Vec<Cand>) {
    let (m5, tb) = (s.m5, s.tb);
    let multi = p.trigger_tf == "auto";
    if multi && s.m1.is_empty() {
        return;
    }
    let reaction = p.entry_rule == "reaction";
    let gate = !reaction || p.require_sweep;
    let leg_n = ((p.leg_hours * H as f64) / s.tb_secs as f64).round().max(2.0) as usize;
    let leg_secs = (p.leg_hours * H as f64) as i64;
    let first_local = (m5[0].t + ny_offset(m5[0].t)).div_euclid(DAY);
    // "all": day d's window opens at (d−1) 17:00, so after 17:00 the running trading day is the next calendar day
    let last_local = (m5[m5.len() - 1].t + ny_offset(m5[m5.len() - 1].t)).div_euclid(DAY) + i64::from(p.windows == "all");
    let end_t = m5[m5.len() - 1].e;
    let mut trigs: Vec<Trig> = Vec::new();
    for d in first_local..=last_local {
        let local_day = d * DAY;
        // "all" = the whole trading day (17:00 → 17:00 New York) as one window; session levels are only those that
        // exist at its start (the day's own Asian range is not a marked level then)
        let kinds: &[&str] = match p.windows.as_str() {
            "all" => &["day"],
            "asian" => &["asian"],
            "ny" => &["ny"],
            _ => &["asian", "ny"],
        };
        for &kind in kinds {
            let ny = kind == "ny";
            let (ws, we) = match kind {
                "ny" => (ny_to_utc(local_day + 8 * H + 30 * 60), ny_to_utc(local_day + 12 * H)),
                "day" => (ny_to_utc(local_day - 7 * H), ny_to_utc(local_day + 17 * H)),
                _ => (ny_to_utc(local_day + 20 * H), ny_to_utc(local_day + DAY)),
            };
            let (ws_i, jb0) = (bisect_left_t(m5, ws), bisect_left_t(tb, ws));
            // live: a window with closed 1m candles counts before its first 5m candle closes (1m triggers fire at once)
            let m1_in = |m1: &[Bar]| { let i = bisect_left_t(m1, ws); i < m1.len() && m1[i].e <= we };
            if (jb0 >= tb.len() || tb[jb0].e > we) && !(p.live && multi && m1_in(s.m1)) {
                continue;
            }
            let ds = day_start(ws);
            // 1. bias from the last closed daily candle
            let k = index_at(s.d1, ws);
            if k < 1 {
                continue;
            }
            let k = k as usize;
            if p.bias != "none" {
                let (c, pc) = (s.d1[k], s.d1[k - 1]);
                if !(c.c > pc.c && (c.c - c.o).abs() >= p.bias_body * (c.h - c.l)) {
                    continue;
                }
            }
            if p.min_vol_ratio > 0.0 && s.d1_vol[k] < p.min_vol_ratio {
                continue;
            }
            // 3. marked levels intact at the window start, then 4. the trigger scan
            let lv = (p.sweep_asian || p.sweep_pd || p.sweep_ny || p.sweep_eq).then(|| s.levels(p, local_day, ny, ws, ws_i, k));
            trigs.clear();
            let m1w: Vec<Bar> = if multi {
                let w = &s.m1[bisect_left_t(s.m1, ws - leg_secs)..bisect_left_t(s.m1, we)];
                if long { w.to_vec() } else { mirror(w) }
            } else {
                Vec::new()
            };
            if multi {
                let m5w = &m5[bisect_left_t(m5, ws - leg_secs)..bisect_left_t(m5, we)];
                scan_multi(&m1w, m5w, ws, we, &lv, leg_secs, gate, &mut trigs);
            } else {
                scan_tf(tb, s.tb_secs, jb0, we, &lv, leg_n, gate, &mut trigs);
            }
            let since = if p.tap_since == "window" { ws } else { ds };
            let mult_at = |t: i64| match kind {
                "ny" => 1.0,
                // whole day: Asian-hours spreads from the 17:00 roll-over to 02:00 New York
                "day" => if !(2..17).contains(&((t + ny_offset(t)).rem_euclid(DAY) / H)) { p.asian_cost_mult } else { 1.0 },
                _ => p.asian_cost_mult,
            };
            for tr in &trigs {
                let t = tr.t;
                // news, 2. level tap, stop, target
                if p.news && events.iter().any(|&ev| t >= ev && t < ev + p.news_block_min * 60) {
                    continue;
                }
                let tap = if p.levels == "none" {
                    Some(Tap { t: since, lo: f64::NAN, hi: f64::NAN, tf: "", formed: 0, size_atr: f64::NAN })
                } else if reaction {
                    s.leg_tap(tr.leg_low, tr.leg_t0, tr.leg_t1, tr.tf)
                } else {
                    let from = if p.tap_max_h > 0.0 { since.max(t - (p.tap_max_h * H as f64) as i64) } else { since };
                    let i = s.taps.partition_point(|x| x.t < from);
                    s.taps[i..].iter().take_while(|x| x.t < t).last().copied()
                };
                let Some(tap) = tap else { continue };
                if p.zone_hold && !tap.lo.is_nan() {
                    let (a, b) = (bisect_left_t(m5, tap.t), bisect_right_e(m5, t));
                    if s.m5_close.first_at_or_below(a, b, tap.lo - 1e-9).is_some() {
                        continue; // a 5m candle closed through the zone before the entry: it failed
                    }
                }
                // grade (reaction): A+ when the leg swept liquidity (a marked level or a recent 15m swing low)
                let mut tr = tr.clone();
                let mut grade = "";
                if reaction {
                    let sw = if !tr.sweep.kind.is_empty() && tr.sweep.t >= tr.leg_t0 { Some(tr.sweep) } else { s.leg_sweep(&lv, &tr, p.eq_lookback_h * H) };
                    grade = if sw.is_some() { "A+" } else { "A" };
                    if grade != "A+" && p.min_grade == "A+" {
                        continue;
                    }
                    tr.sweep = sw.unwrap_or(Swept { level: f64::NAN, kind: "", high: false, t: tap.t });
                }
                let entry = tr.close;
                let mut dist = f64::NAN;
                if !tap.hi.is_nan() {
                    let k1 = bisect_right_e(s.h1, t);
                    let atr = if k1 > 0 { s.h1_atr[k1 - 1] } else { 0.0 };
                    if atr > 0.0 {
                        dist = (entry - tap.hi) / atr;
                    }
                }
                if p.zone_max_atr > 0.0 && dist > p.zone_max_atr {
                    continue; // price came back far above the zone it supposedly reacted from
                }
                let i5 = bisect_left_t(m5, t); // first 5m candle starting at/after the entry
                // live: an entry on the newest closed candle has no 5m candle after it yet
                if i5 == 0 || i5 > m5.len() || (i5 == m5.len() && !p.live) {
                    continue;
                }
                let raw_stop = if p.stop == "leg" { tr.leg_low } else { tr.bar_low } - spread;
                let stop = raw_stop.min(entry - p.min_stop_atr * s.m5_atr[i5 - 1]);
                let risk = entry - stop;
                if risk <= 0.0 {
                    continue;
                }
                let (tp, liq_t) = if p.target == "fixed" {
                    (entry + p.min_rr * risk, None)
                } else {
                    match s.liquidity(p, entry, risk, t) {
                        Some((x, ts)) => (x, Some(ts)),
                        None => continue,
                    }
                };
                let c = cost * mult_at(t);
                // an entry inside a 5m candle (1m–4m trigger): the rest of that candle is checked on 1m first
                let next5 = if i5 < m5.len() { m5[i5].t } else { i64::MAX };
                let early = m1w.iter().filter(|b| b.t >= t && b.t < next5).find(|b| b.l <= stop || b.h >= tp);
                let (k_exit, t_exit, r, open) = if let Some(b) = early {
                    if b.l <= stop { (i5 - 1, b.e, -1.0 - c / risk, false) } else { (i5 - 1, b.e, (tp - entry - c) / risk, false) }
                } else {
                    let n = m5.len().min(i5 + p.max_hold).min(bisect_right_e(m5, end_t));
                    let ks = s.m5_lo.first_at_or_below(i5, n, stop);
                    let kt = s.m5_hi.first_at_or_below(i5, n, -tp);
                    match (ks, kt) {
                        (Some(a), bb) if bb.map_or(true, |bb| a <= bb) => (a, m5[a].e, -1.0 - c / risk, false),
                        (_, Some(bb)) => (bb, m5[bb].e, (tp - entry - c) / risk, false),
                        // live: still running at the end of the data (a signal to act on)
                        _ if p.live && n >= m5.len() => (m5.len() - 1, i64::MAX, 0.0, true),
                        _ => continue, // still open at the end of the data
                    }
                };
                out.push(Cand {
                    t_entry: t, t_exit, i_entry: i5 - 1, i_exit: k_exit, entry, stop, tp, r, long, open, trig: tr.clone(), tap,
                    window: kind, ws, we, bias_t: s.d1[k].t, liq_t, grade, bias: (s.d1[k], s.d1[k - 1].c), raw_stop, dist,
                });
            }
        }
    }
}

/// The evidence of one trade in real prices: what the chart screenshots draw and the strategy lab analyses.
fn evidence(c: &Cand, p: &Params) -> serde_json::Value {
    let sg = if c.long { 1.0 } else { -1.0 };
    // a (low, high) pair on this side's prices → real (low, high)
    let span = |lo: f64, hi: f64| if c.long { (lo, hi) } else { (-hi, -lo) };
    let tr = &c.trig;
    let (glo, ghi) = span(tr.gap.0, tr.gap.1);
    let zone = (!c.tap.lo.is_nan()).then(|| {
        let (lo, hi) = span(c.tap.lo, c.tap.hi);
        serde_json::json!({"tf": c.tap.tf, "lo": lo, "hi": hi, "formed": c.tap.formed, "tap_t": c.tap.t})
    });
    let sweep = (!tr.sweep.kind.is_empty()).then(|| {
        let high = tr.sweep.high == c.long; // a mirrored "high" is a real low
        serde_json::json!({"kind": tr.sweep.kind, "side": if high { "high" } else { "low" }, "level": tr.sweep.level * sg, "t": tr.sweep.t})
    });
    let mut ev = serde_json::json!({
        "window": c.window, "ws": c.ws, "we": c.we, "bias_t": c.bias_t, "zone": zone, "sweep": sweep,
        "leg": {"t0": tr.leg_t0, "p0": tr.leg_p0 * sg, "t1": tr.leg_t1, "p1": tr.leg_low * sg},
        "gap": {"tf_secs": tr.tf, "lo": glo, "hi": ghi, "t0": tr.gap_t0, "t1": tr.gap_t1},
        "inv": {"tf_secs": tr.tf, "t0": tr.t_open, "t1": tr.t},
        "liq_t": c.liq_t, "stop": p.stop, "target": p.target,
    });
    // the rule and the numbers each of its checks was made with (real prices): screenshots' checklist, AI, setup card
    ev["rule"] = p.entry_rule.clone().into();
    if !c.grade.is_empty() {
        ev["grade"] = c.grade.into();
    }
    let (b, pc) = c.bias;
    ev["bias"] = serde_json::json!({"o": b.o * sg, "c": b.c * sg, "h": if c.long { b.h } else { -b.l }, "l": if c.long { b.l } else { -b.h },
                                    "prev_c": pc * sg, "body": (b.c - b.o).abs() / (b.h - b.l).max(1e-12)});
    ev["stop_rule"] = serde_json::json!({"leg": c.raw_stop * sg, "floored": (c.stop - c.raw_stop).abs() > 1e-9, "min_atr": p.min_stop_atr,
                                         "rr": (c.tp - c.entry) / (c.entry - c.stop).max(1e-12), "min_rr": p.min_rr});
    ev["h1_trend"] = p.h1_trend.into();
    ev["zone_hold"] = p.zone_hold.into();
    if c.dist.is_finite() {
        ev["dist"] = serde_json::json!({"atr": c.dist, "max": p.zone_max_atr});
    }
    if c.tap.size_atr.is_finite() && ev["zone"].is_object() {
        ev["zone"]["size_atr"] = c.tap.size_atr.into();
        ev["zone_min_atr"] = p.zone_min_atr.into();
    }
    ev
}

/// Daily ATR(14) divided by the median of its last `n` values (1.0 = a normal day for that market).
fn vol_ratio(d1: &[Bar], n: usize) -> Vec<f64> {
    let atr = atr_py(d1, 14);
    (0..atr.len())
        .map(|i| {
            let mut w: Vec<f64> = atr[i.saturating_sub(n)..=i].to_vec();
            w.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let m = w[w.len() / 2];
            if m > 0.0 { atr[i] / m } else { 1.0 }
        })
        .collect()
}

/// Builds one side's view of the market (longs on real prices, shorts on mirrored ones) and hands it to `f`.
#[allow(clippy::too_many_arguments)]
fn with_side<R>(d1: &[Bar], h4: &[Bar], h1: &[Bar], m5: &[Bar], m1: &[Bar], p: &Params, long: bool, f: impl FnOnce(&Side) -> R) -> R {
    let (d1s, h4s, h1s, m5s) = if long { (d1.to_vec(), h4.to_vec(), h1.to_vec(), m5.to_vec()) } else { (mirror(d1), mirror(h4), mirror(h1), mirror(m5)) };
    let m15s = aggregate(&m5s, 900);
    let m5_lo = RangeMin::new(m5s.iter().map(|b| b.l).collect());
    let max_age = (p.zone_age_days * DAY as f64) as i64;
    let mut tp_list = Vec::new();
    let tfs: Vec<(&'static str, &[Bar])> = match p.levels.as_str() {
        "all" => vec![("h1", &h1s), ("h4", &h4s), ("d1", &d1s)],
        // any combination of "h1" / "h4" / "d1", e.g. "h4d1", "h1h4", "h4"
        l => [("h1", &h1s[..]), ("h4", &h4s[..]), ("d1", &d1s[..])].into_iter().filter(|(n, _)| l.contains(n)).collect(),
    };
    for (name, htf) in &tfs {
        let from = tp_list.len();
        taps(htf, name, &m5s, &m5_lo, max_age, p.zone_min_atr, &mut tp_list);
        if *name == "h1" && p.h1_trend {
            // 1H gaps only "with the trend": the 4H structure after its last closed candle before the tap is bullish
            // (this side's orientation; swings are confirmed before they count, so no look-ahead)
            let (hs, ls) = swings(&h4s, p.swing_n);
            let st = structure_state(&h4s, &hs, &ls);
            let mut new = tp_list.split_off(from);
            new.retain(|x| {
                let i = index_at(&h4s, x.t);
                i >= 0 && st[i as usize] == 1
            });
            tp_list.extend(new);
        }
    }
    tp_list.sort_by_key(|x| x.t);
    let tb_secs = if p.trigger_tf == "m15" { 900 } else { 300 };
    let side = Side {
        d1: &d1s,
        m1,
        h1: &h1s,
        m5: &m5s,
        m15: &m15s,
        tb: if tb_secs == 900 { &m15s } else { &m5s },
        tb_secs,
        m5_hi: RangeMin::new(m5s.iter().map(|b| -b.h).collect()),
        m5_close: RangeMin::new(if p.zone_hold { m5s.iter().map(|b| b.c).collect() } else { Vec::new() }),
        m5_lo,
        m15_hi: RangeMin::new(m15s.iter().map(|b| -b.h).collect()),
        m15_lo: RangeMin::new(m15s.iter().map(|b| b.l).collect()),
        m15_atr: atr_py(&m15s, 14),
        m15_sw: swings(&m15s, 2),
        m5_atr: atr_py(&m5s, 14),
        h1_highs: swings(&h1s, p.swing_n).0,
        h1_rmax: RangeMin::new(h1s.iter().map(|b| -b.h).collect()),
        h1_atr: atr_py(&h1s, 14),
        d1_vol: vol_ratio(&d1s, 100),
        taps: tp_list,
    };
    f(&side)
}

/// All playbook trades for one market. `events` = news release times (unix, UTC).
#[allow(clippy::too_many_arguments)]
pub fn run(d1: &[Bar], h4: &[Bar], h1: &[Bar], m5: &[Bar], m1: &[Bar], p: &Params, spread: f64, cost: f64, symbol: &str, events: &[i64]) -> Vec<Trade> {
    if m5.len() < 100 || h1.len() < 10 || d1.len() < 3 {
        return Vec::new();
    }
    let mut cands = Vec::new();
    for long in [true, false] {
        with_side(d1, h4, h1, m5, m1, p, long, |side| side_candidates(side, p, long, spread, cost, events, &mut cands));
    }
    // account rules, in time order
    cands.sort_by_key(|c| (c.t_entry, c.t_exit));
    let mut out = Vec::new();
    let (mut busy_until, mut day, mut n_day, mut wins, mut losses) = (i64::MIN, i64::MIN, 0usize, 0usize, 0usize);
    for c in cands {
        if c.t_entry < busy_until {
            continue;
        }
        let ds = day_start(c.t_entry);
        if ds != day {
            (day, n_day, wins, losses) = (ds, 0, 0, 0);
        }
        if n_day >= p.max_trades_day || losses >= p.max_losses_day || (p.stop_after_win && wins > 0) {
            continue;
        }
        n_day += 1;
        if !c.open {
            if c.r > 0.0 { wins += 1 } else { losses += 1 }
        }
        busy_until = c.t_exit;
        let sg = if c.long { 1.0 } else { -1.0 };
        let ev = evidence(&c, p);
        let (gap, zone) = (&ev["gap"], &ev["zone"]);
        let num = |v: &serde_json::Value| v.as_f64().unwrap_or(f64::NAN);
        out.push(Trade {
            symbol: symbol.to_string(),
            dir: if c.long { "long".into() } else { "short".into() },
            t_setup: c.trig.sweep.t,
            t_entry: c.t_entry,
            t_exit: if c.open { 0 } else { c.t_exit },
            entry: c.entry * sg,
            stop: c.stop * sg,
            target: c.tp * sg,
            exit: if c.open { c.entry * sg } else if c.r > 0.0 { c.tp * sg } else { c.stop * sg },
            r: c.r,
            outcome: if c.open { "open".into() } else if c.r > 0.0 { "target".into() } else { "stop".into() },
            range_low: if zone.is_null() { (c.entry * sg).min(c.stop * sg) } else { num(&zone["lo"]) },
            range_high: if zone.is_null() { (c.entry * sg).max(c.stop * sg) } else { num(&zone["hi"]) },
            fvg: Some([num(&gap["lo"]), num(&gap["hi"])]),
            i_entry: c.i_entry,
            i_exit: c.i_exit,
            ev: Some(ev),
        });
    }
    out
}

/// Where the playbook stands at `now` (closed candles only): the current trading window (or the next one), the marked
/// levels intact at its start, and per side whether yesterday's daily candle gives the bias, the latest HTF FVG tap
/// since the trading day began and the window's first sweep — the same rules `run` trades on.
pub fn status(d1: &[Bar], h4: &[Bar], h1: &[Bar], m5: &[Bar], m1: &[Bar], p: &Params, now: i64) -> serde_json::Value {
    use serde_json::json;
    if m5.len() < 100 || h1.len() < 10 || d1.len() < 3 {
        return serde_json::Value::Null;
    }
    let local = (now + ny_offset(now)).div_euclid(DAY);
    let mut wins = Vec::new();
    for d in [local - 1, local, local + 1] {
        let ld = d * DAY;
        if p.windows == "all" {
            wins.push(("day", false, ld, ny_to_utc(ld - 7 * H), ny_to_utc(ld + 17 * H)));
            continue;
        }
        if p.windows != "asian" {
            wins.push(("ny", true, ld, ny_to_utc(ld + 8 * H + 30 * 60), ny_to_utc(ld + 12 * H)));
        }
        if p.windows != "ny" {
            wins.push(("asian", false, ld, ny_to_utc(ld + 20 * H), ny_to_utc(ld + DAY)));
        }
    }
    wins.sort_by_key(|w| w.3);
    let Some((name, ny, local_day, ws, we)) = wins.iter().find(|w| w.3 <= now && now < w.4).or_else(|| wins.iter().find(|w| w.3 > now)).copied()
    else {
        return serde_json::Value::Null;
    };
    let active = ws <= now;
    let upto = now.min(we);
    let since = if p.tap_since == "window" { ws } else { day_start(ws) };
    let mut out = json!({"window": {"name": name, "ws": ws, "we": we, "active": active}, "levels": null});
    for long in [true, false] {
        let sg = if long { 1.0 } else { -1.0 };
        let (side, levels) = with_side(d1, h4, h1, m5, m1, p, long, |s| {
            let k = index_at(s.d1, ws);
            if k < 1 {
                return (serde_json::Value::Null, serde_json::Value::Null);
            }
            let k = k as usize;
            let (c, pc) = (s.d1[k], s.d1[k - 1]);
            let bias = p.bias == "none" || (c.c > pc.c && (c.c - c.o).abs() >= p.bias_body * (c.h - c.l));
            let raw_tap = if p.levels == "none" { None } else { s.taps.iter().filter(|x| x.t >= since && x.t < upto).last().copied() };
            let tap = raw_tap.map(|x| {
                let (lo, hi) = if long { (x.lo, x.hi) } else { (-x.hi, -x.lo) };
                json!({"tf": x.tf, "lo": lo, "hi": hi, "t": x.t, "formed": x.formed})
            });
            let ws_i = bisect_left_t(s.m5, ws);
            let lv = (p.sweep_asian || p.sweep_pd || p.sweep_ny || p.sweep_eq).then(|| s.levels(p, local_day, ny, ws, ws_i, k));
            let mut sweep = serde_json::Value::Null;
            if active {
                // the candles the trigger scan reads: the window's 1m for the "auto" trigger, else the trigger timeframe
                let m1w: Vec<Bar>;
                let src: &[Bar] = if p.trigger_tf == "auto" && !s.m1.is_empty() {
                    let w = &s.m1[bisect_left_t(s.m1, ws)..bisect_left_t(s.m1, we)];
                    m1w = if long { w.to_vec() } else { mirror(w) };
                    &m1w
                } else {
                    &s.tb[bisect_left_t(s.tb, ws)..]
                };
                if let Some(sw) = src.iter().take_while(|b| b.e <= upto).find_map(|b| swept_by(b, &lv)) {
                    let high = sw.high == long; // a mirrored "high" is a real low
                    sweep = json!({"kind": sw.kind, "side": if high { "high" } else { "low" }, "level": sw.level * sg, "t": sw.t});
                }
            }
            // reaction rule: the setup is ready — the leg made the first touch of a zone that still holds (and swept
            // liquidity for A+) — and only the 1–5m inversion is missing
            let mut ready = serde_json::Value::Null;
            let mut setup = serde_json::Value::Null;
            if active && bias && p.entry_rule == "reaction" {
                let leg_secs = (p.leg_hours * H as f64) as i64;
                let lead: Vec<Bar>;
                let (cands, tf): (&[Bar], i64) = if p.trigger_tf == "auto" && !s.m1.is_empty() {
                    let w = &s.m1[bisect_left_t(s.m1, ws - leg_secs)..bisect_left_t(s.m1, we)];
                    lead = if long { w.to_vec() } else { mirror(w) };
                    (&lead, 60)
                } else {
                    (&s.tb[bisect_left_t(s.tb, ws - leg_secs)..], s.tb_secs)
                };
                let closed = &cands[..cands.partition_point(|b| b.e <= upto)];
                let lowest = closed.iter().filter(|b| b.t >= ws).fold(None::<&Bar>, |m, b| if m.is_some_and(|m| m.l <= b.l) { m } else { Some(b) });
                if let Some(lo) = lowest {
                    let start = closed.iter().filter(|b| b.t >= lo.t - leg_secs && b.t <= lo.t)
                        .fold(None::<&Bar>, |m, b| if m.is_some_and(|m| m.h >= b.h) { m } else { Some(b) });
                    let (leg_t0, leg_p0) = start.map_or((lo.t, lo.h), |b| (b.t, b.h));
                    if let Some(z) = s.leg_tap(lo.l, leg_t0, lo.t, tf) {
                        let broke = p.zone_hold && {
                            let (a, b) = (bisect_left_t(s.m5, z.t), bisect_right_e(s.m5, upto));
                            s.m5_close.first_at_or_below(a, b, z.lo - 1e-9).is_some()
                        };
                        let sw = s.leg_sweep_at(&lv, lo.l, leg_t0, lo.t, p.eq_lookback_h * H);
                        let (zlo, zhi) = if long { (z.lo, z.hi) } else { (-z.hi, -z.lo) };
                        // every rule's state for the setup card; "ready" only once all of them hold
                        setup = json!({
                            "grade": if sw.is_some() { "A+" } else { "A" },
                            "zone": {"tf": z.tf, "lo": zlo, "hi": zhi, "formed": z.formed, "tap_t": z.t,
                                     "size_atr": z.size_atr.is_finite().then_some(z.size_atr)},
                            "leg": {"t0": leg_t0, "p0": leg_p0 * sg, "t1": lo.t, "p1": lo.l * sg},
                            "sweep": sw.map(|x| json!({"kind": x.kind, "side": if long { "low" } else { "high" }, "level": x.level * sg})),
                            "held": !broke,
                        });
                        if !broke && (sw.is_some() || p.min_grade != "A+") {
                            ready = setup.clone();
                        }
                    }
                }
            }
            // playbook rule: ready = the bias, the newest first touch of an HTF FVG since the trading day began (the one
            // `run` trades off), the zone still holding and a marked level swept in the window — only the inversion is missing
            if active && bias && p.entry_rule != "reaction" {
                if let Some(x) = raw_tap {
                    let broke = p.zone_hold && {
                        let (a, b) = (bisect_left_t(s.m5, x.t), bisect_right_e(s.m5, upto));
                        s.m5_close.first_at_or_below(a, b, x.lo - 1e-9).is_some()
                    };
                    let (zlo, zhi) = if long { (x.lo, x.hi) } else { (-x.hi, -x.lo) };
                    setup = json!({
                        "grade": "A+",
                        "zone": {"tf": x.tf, "lo": zlo, "hi": zhi, "formed": x.formed, "tap_t": x.t,
                                 "size_atr": x.size_atr.is_finite().then_some(x.size_atr)},
                        "leg": null,
                        "sweep": if sweep.is_null() { serde_json::Value::Null } else { sweep.clone() },
                        "held": !broke,
                    });
                    if !broke && !sweep.is_null() {
                        ready = setup.clone();
                    }
                }
            }
            let levels = match (&lv, long) {
                (Some(l), true) => json!({
                    "high": l.hmin.is_finite().then(|| json!({"price": l.hmin, "kind": l.hkind})),
                    "low": l.lmax.is_finite().then(|| json!({"price": l.lmax, "kind": l.lkind})),
                }),
                _ => serde_json::Value::Null,
            };
            (json!({"bias": bias, "bias_t": c.t, "tap": tap, "sweep": sweep, "ready": ready, "setup": setup}), levels)
        });
        out[if long { "long" } else { "short" }] = side;
        if long {
            out["levels"] = levels;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(t: i64, secs: i64, o: f64, h: f64, l: f64, c: f64) -> Bar {
        Bar { t, e: t + secs, o, h, l, c, v: 1.0 }
    }

    #[test]
    fn trading_day_and_windows_follow_new_york_time() {
        // Tue 15 Dec 2026 (EST, UTC−5): 08:30 NY = 13:30 UTC; the trading day began Mon 14 Dec 17:00 NY = 22:00 UTC
        let local = 20802 * DAY; // 2026-12-15 00:00 (days since 1970)
        assert_eq!(ny_to_utc(local + 8 * H + 1800), 1797341400);
        assert_eq!(day_start(1797341400), 1797285600);
        // July (EDT, UTC−4): 20:00 NY = 00:00 UTC next day
        assert_eq!(ny_to_utc(20648 * DAY + 20 * H), 20649 * DAY);
    }

    #[test]
    fn leg_gap_is_the_newest_bearish_fvg_of_the_leg() {
        let b = |i: i64, h: f64, l: f64| bar(i * 300, 300, (h + l) / 2.0, h, l, (h + l) / 2.0);
        // high at 0, two bearish gaps (1→3 and 3→5), low at 6
        let tb = vec![b(0, 110.0, 108.0), b(1, 109.0, 106.0), b(2, 107.0, 104.0), b(3, 105.0, 103.0), b(4, 102.0, 100.0),
                      b(5, 101.0, 99.0), b(6, 100.0, 97.0)];
        let g = leg_gap(&tb, 6, 10).unwrap();
        assert_eq!((g.top, g.bottom, g.c3), (103.0, 101.0, 5)); // gaps 0→2 … 3→5; the newest is bars 3–5
    }

    #[test]
    fn highest_timeframe_with_a_gap_is_watched_and_fires_on_its_own_close() {
        // a 1m leg down whose 2-minute candles leave a bearish FVG [104, 108] (5m/4m/3m have none yet), then a rally
        let p = [(110.0, 110.0, 109.0, 109.5), (109.5, 109.5, 108.0, 108.0), (108.0, 108.0, 105.0, 105.5), (105.5, 106.0, 104.0, 104.5),
                 (104.5, 104.0, 102.0, 102.5), (102.5, 103.0, 101.0, 101.5), (101.5, 104.0, 101.5, 103.0), (103.0, 109.0, 103.0, 108.5)];
        let m1: Vec<Bar> = p.iter().enumerate().map(|(i, &(o, h, l, c))| bar(i as i64 * 60, 60, o, h, l, c)).collect();
        let m5 = aggregate(&m1, 300);
        let mut out = Vec::new();
        scan_multi(&m1, &m5, 0, 3600, &None, 3600, true, &mut out);
        assert_eq!(out.len(), 1);
        let t = &out[0];
        // the 1m chart had a gap whose top (108) the 7th minute's close (108.5) cleared — but the 2m gap is higher-timeframe,
        // so the entry waits for the 2m candle (6–8 min) to close
        assert_eq!((t.t, t.close, t.gap, t.leg_low, t.bar_low), (480, 108.5, (104.0, 108.0), 101.0, 101.5));
    }

    #[test]
    fn tiny_htf_gaps_are_not_zones_when_a_minimum_size_is_set() {
        // 4H candles: a 1.8-point gap (bars 15→17) after a quiet run whose ATR is ~10, then a 5m dip touches it
        let mut h4: Vec<Bar> = (0..16).map(|i| bar(i * 14400, 14400, 100.0, 105.0, 95.0, 100.0)).collect();
        h4.push(bar(16 * 14400, 14400, 100.0, 108.0, 99.0, 107.0));
        h4.push(bar(17 * 14400, 14400, 107.0, 112.0, 106.8, 111.0)); // gap 105.0 → 106.8
        let t5 = 18 * 14400;
        let m5 = vec![bar(t5, 300, 111.0, 111.0, 106.0, 107.0)];
        let lo = RangeMin::new(m5.iter().map(|b| b.l).collect());
        let (mut all, mut big) = (Vec::new(), Vec::new());
        taps(&h4, "h4", &m5, &lo, 20 * DAY, 0.0, &mut all);
        taps(&h4, "h4", &m5, &lo, 20 * DAY, 0.25, &mut big);
        assert_eq!(all.iter().map(|x| (x.lo, x.hi)).collect::<Vec<_>>(), vec![(105.0, 106.8)]);
        assert!(big.is_empty()); // 1.8 < 0.25 × ATR(≈10)
    }
}
