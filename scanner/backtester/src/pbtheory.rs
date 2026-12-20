//! PB Theory — port of ictscan/engine/pbtheory.py (higher-timeframe FVG retest → 5m inversion → continuation).
//! Bullish logic once; bearish zones run on mirrored prices. See the Python module for the rules in prose.

use crate::common::{atr_py, bisect_left_t, bisect_right_e, index_at, mirror, structure_state, swings, RangeMin, Swing};
use crate::types::{Bar, Trade};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Params {
    pub zone_tfs: String,   // "h4" | "h1" | "both"
    pub target: String,     // "1R" | "2R" | "liquidity"
    pub with_trend: bool,   // zone direction = 4H structure when it formed
    pub min_disp: f64,      // trigger candle body ≥ this × ATR(5m)
    pub min_gap_atr: f64,
    pub zone_life: usize,   // candles of the zone's timeframe
    pub window_h4: i64,     // hours after the first tap (4H zones)
    pub window_h1: i64,     // hours after the first tap (1H zones)
    pub leg_bars: usize,
    pub liq_min_rr: f64,
    pub max_hold: usize,    // 5m candles
    pub swing_n: usize,
    pub invert: String,     // "all" | "last"
    pub stop: String,       // "leg" = beyond the pull-back leg's extreme (engine/pbtheory.py) | "inversion" = beyond the 5m entry candle
}
impl Default for Params {
    fn default() -> Self {
        Params {
            zone_tfs: "h4".into(), target: "1R".into(), with_trend: true, min_disp: 0.0, min_gap_atr: 0.1, zone_life: 120,
            window_h4: 48, window_h1: 24, leg_bars: 36, liq_min_rr: 1.0, max_hold: 2016, swing_n: 2, invert: "all".into(), stop: "leg".into(),
        }
    }
}

struct Zone {
    k: usize,
    lo: f64,
    hi: f64,
    inv: Option<usize>,
}

fn zones(htf: &[Bar], p: &Params) -> Vec<Zone> {
    let atr = atr_py(htf, 14);
    let mut out = Vec::new();
    for k in 2..htf.len() {
        let (c1, c2, c3) = (htf[k - 2], htf[k - 1], htf[k]);
        if c1.h < c3.l && c2.c > c2.o && c3.l - c1.h >= p.min_gap_atr * atr[k] {
            let end = htf.len().min(k + 1 + p.zone_life);
            let inv = (k + 1..end).find(|&j| htf[j].c < c1.h);
            out.push(Zone { k, lo: c1.h, hi: c3.l, inv });
        }
    }
    out
}

struct Side<'a> {
    m5: &'a [Bar],
    h1: &'a [Bar],
    m5_lo: RangeMin,
    m5_hi: RangeMin, // −high
    h1_highs: Vec<Swing>,
    h1_rmax: RangeMin, // −high
    m5_atr: Vec<f64>,
}

fn liquidity(s: &Side, entry: f64, t: i64) -> Option<f64> {
    let last = bisect_right_e(s.h1, t) as isize - 1;
    let mut best: Option<f64> = None;
    for sw in &s.h1_highs {
        if sw.conf as isize > last || sw.price <= entry {
            continue;
        }
        if -s.h1_rmax.q(sw.i as isize + 1, last) > sw.price {
            continue;
        }
        if best.map_or(true, |b| sw.price < b) {
            best = Some(sw.price);
        }
    }
    best
}

fn leg_gaps(m5: &[Bar], s: usize, li: usize, last_mode: bool) -> Option<f64> {
    let (mut top, mut last): (Option<f64>, Option<f64>) = (None, None);
    if li >= 1 {
        for a in s..li.saturating_sub(1) {
            if m5[a].l > m5[a + 2].h {
                top = Some(top.map_or(m5[a].l, |t: f64| t.max(m5[a].l)));
                last = Some(m5[a].l);
            }
        }
    }
    if last_mode { last } else { top }
}

#[allow(clippy::too_many_arguments)]
fn play(z: &Zone, htf: &[Bar], window_h: i64, s: &Side, p: &Params, spread: f64, cost: f64, end_t: i64) -> Option<(usize, f64, f64, f64, usize, f64)> {
    let m5 = s.m5;
    let formed = htf[z.k].e;
    let life_end = htf[(htf.len() - 1).min(z.k + p.zone_life)].e;
    let inv_t = z.inv.map(|j| htf[j].e);
    let stop_t = [Some(life_end), inv_t, Some(end_t)].iter().flatten().copied().min().unwrap();
    let i = bisect_left_t(m5, formed);
    let n_stop = bisect_right_e(m5, stop_t);
    let ti = s.m5_lo.first_at_or_below(i, n_stop, z.hi)?;
    let win_end = stop_t.min(m5[ti].t + window_h * 3600);
    let (mut low, mut top) = (m5[ti].l, None::<f64>);
    let mut j = ti;
    let last_mode = p.invert == "last";
    while j < m5.len() && m5[j].e <= win_end {
        let b = m5[j];
        if b.l <= low {
            let li = j;
            low = b.l;
            let s0 = ti.saturating_sub(p.leg_bars);
            let mut st = s0;
            for x in s0..=li {
                if m5[x].h > m5[st].h {
                    st = x;
                }
            }
            top = leg_gaps(m5, st, li, last_mode);
        }
        if let Some(tp) = top {
            if b.c > tp {
                break;
            }
        }
        j += 1;
    }
    if j >= m5.len() || m5[j].e > win_end {
        return None;
    }
    let e = m5[j];
    let (entry, stop) = (e.c, if p.stop == "inversion" { e.l } else { low } - spread);
    let risk = entry - stop;
    if risk <= 0.0 {
        return None;
    }
    let a5 = s.m5_atr[j];
    let disp = if a5 > 0.0 { (e.c - e.o).abs() / a5 } else { 0.0 };
    if disp < p.min_disp {
        return None;
    }
    let tp = match p.target.as_str() {
        "2R" => entry + 2.0 * risk,
        "liquidity" => {
            let liq = liquidity(s, entry, e.e)?;
            if (liq - entry) / risk < p.liq_min_rr {
                return None;
            }
            liq
        }
        _ => entry + risk,
    };
    let n = m5.len().min(j + 1 + p.max_hold).min(bisect_right_e(m5, end_t));
    let ks = s.m5_lo.first_at_or_below(j + 1, n, stop);
    let kt = s.m5_hi.first_at_or_below(j + 1, n, -tp);
    match (ks, kt) {
        (Some(a), b) if b.map_or(true, |b| a <= b) => Some((j, entry, stop, tp, a, -1.0 - cost / risk)),
        (_, Some(b)) => Some((j, entry, stop, tp, b, (tp - entry - cost) / risk)),
        _ => None, // still open at the end of the data
    }
}

/// All PB trades for one market. `h4_state_real` = 4H structure on real prices (for the trend filter).
pub fn run(h4: &[Bar], h1: &[Bar], m5: &[Bar], p: &Params, spread: f64, cost: f64, symbol: &str) -> Vec<Trade> {
    let mut out = Vec::new();
    if m5.len() < 10 || h1.len() < 10 || h4.len() < 10 {
        return out;
    }
    let (hh, hl) = swings(h4, 2);
    let h4_state = structure_state(h4, &hh, &hl);
    let end_t = m5[m5.len() - 1].e;
    let m5_start = m5[0].t;
    for bull in [true, false] {
        let (h4s, h1s, m5s) = if bull { (h4.to_vec(), h1.to_vec(), m5.to_vec()) } else { (mirror(h4), mirror(h1), mirror(m5)) };
        let side = Side {
            m5: &m5s,
            h1: &h1s,
            m5_lo: RangeMin::new(m5s.iter().map(|b| b.l).collect()),
            m5_hi: RangeMin::new(m5s.iter().map(|b| -b.h).collect()),
            h1_highs: swings(&h1s, p.swing_n).0,
            h1_rmax: RangeMin::new(h1s.iter().map(|b| -b.h).collect()),
            m5_atr: atr_py(&m5s, 14),
        };
        let want = |tf: &str| p.zone_tfs == "both" || p.zone_tfs == tf;
        for (tf, htf, win) in [("h4", &h4s, p.window_h4), ("h1", &h1s, p.window_h1)] {
            if !want(tf) {
                continue;
            }
            for z in zones(htf, p) {
                let formed = htf[z.k].e;
                if formed < m5_start || formed > end_t {
                    continue;
                }
                if p.with_trend {
                    let k = index_at(h4, formed);
                    let st = if k >= 0 { h4_state[k as usize] } else { 0 };
                    if st != if bull { 1 } else { -1 } {
                        continue;
                    }
                }
                if let Some((j, entry, stop, tp, k, r)) = play(&z, htf, win, &side, p, spread, cost, end_t) {
                    let sg = if bull { 1.0 } else { -1.0 };
                    let exit = if r > 0.0 { tp } else { stop };
                    out.push(Trade {
                        symbol: symbol.to_string(),
                        dir: if bull { "long".into() } else { "short".into() },
                        t_setup: formed,
                        t_entry: m5s[j].e,
                        t_exit: m5s[k].e,
                        entry: entry * sg,
                        stop: stop * sg,
                        target: tp * sg,
                        exit: exit * sg,
                        r,
                        outcome: if r > 0.0 { "target".into() } else { "stop".into() },
                        range_low: if bull { z.lo } else { -z.hi },
                        range_high: if bull { z.hi } else { -z.lo },
                        fvg: Some(if bull { [z.lo, z.hi] } else { [-z.hi, -z.lo] }),
                        i_entry: j,
                        i_exit: k,
                        ev: None,
                    });
                }
            }
        }
    }
    out.sort_by_key(|t| (t.t_entry, t.t_exit));
    out
}
