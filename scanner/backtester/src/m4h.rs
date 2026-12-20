//! 4H manipulation candle (Tom Camp) — port of ictscan/engine/m4h.py. Rules: strategy-m4h.md in the skill references.
//! Sell logic once; buys run on mirrored prices. One entry × one target per run (chosen in the params).

use crate::common::{aggregate, bisect_left_t, index_at, mirror, session_of, structure_state, swings, RangeMin, Swing};
use crate::types::{Bar, Trade};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Params {
    pub entry: String,   // E1 4H close · E2 50% · E3 FVG inside · E4 duplicate (30m) · E5 OTE
    pub target: String,  // "2R" | "liquidity" | "candle_end"
    pub filter: String,  // "none" | "bias+momentum" | "bias+momentum+London/NY AM" | "London/NY AM"
    pub fib50: f64,
    pub ote: f64,
    pub expiry_h4: usize,
    pub rr_min: f64,
    pub swing_n: usize,
    pub liq_lookback_h4: isize,
    pub max_hold_bars: usize,
}
impl Default for Params {
    fn default() -> Self {
        Params {
            entry: "E1".into(), target: "2R".into(), filter: "none".into(), fib50: 0.5, ote: 0.705, expiry_h4: 3, rr_min: 2.0,
            swing_n: 2, liq_lookback_h4: 360, max_hold_bars: 1440,
        }
    }
}

struct Frame {
    d1: Vec<Bar>,
    h4: Vec<Bar>,
    h1: Vec<Bar>,
    m30: Vec<Bar>,
    d1_state: Vec<i8>,
    h4_state: Vec<i8>,
    h4_lows: Vec<Swing>,
    d1_lows: Vec<Swing>,
    h4_min: RangeMin,
}

fn frame(d1: Vec<Bar>, h4: Vec<Bar>, m30: Vec<Bar>, n: usize) -> Frame {
    let h1 = aggregate(&m30, 3600);
    let (dh, dl) = swings(&d1, n);
    let (hh, hl) = swings(&h4, n);
    let d1_state = structure_state(&d1, &dh, &dl);
    let h4_state = structure_state(&h4, &hh, &hl);
    let h4_min = RangeMin::new(h4.iter().map(|b| b.l).collect());
    Frame { d1, h4, h1, m30, d1_state, h4_state, h4_lows: hl, d1_lows: dl, h4_min }
}

/// Bearish imbalances (c1 low above c3 high) fully inside [t0, t1) and not filled by t1.
fn gaps_inside(bars: &[Bar], t0: i64, t1: i64) -> Vec<(f64, f64)> {
    let (i0, i1) = (bisect_left_t(bars, t0), bisect_left_t(bars, t1));
    let mut out = Vec::new();
    for k in i0 + 2..i1 {
        let (c1, c3) = (bars[k - 2], bars[k]);
        if c1.l <= c3.h || c3.e > t1 {
            continue;
        }
        let (lo, hi) = (c3.h, c1.l);
        if (k + 1..i1).any(|m| bars[m].h >= hi) {
            continue;
        }
        out.push((lo, hi));
    }
    out
}

fn nearest_liquidity(f: &Frame, entry: f64, t_dec: i64, p: &Params) -> Option<f64> {
    let i_dec = index_at(&f.h4, t_dec);
    let lo_k = i_dec - p.liq_lookback_h4;
    let mut best: Option<f64> = None;
    for s in &f.h4_lows {
        if (s.i as isize) < lo_k || s.conf as isize > i_dec || f.h4[s.conf].e > t_dec || s.price >= entry {
            continue;
        }
        if f.h4_min.q(s.i as isize + 1, i_dec) > s.price && best.map_or(true, |b| s.price > b) {
            best = Some(s.price);
        }
    }
    for s in &f.d1_lows {
        if s.conf >= f.d1.len() || f.d1[s.conf].e > t_dec || s.price >= entry {
            continue;
        }
        let k = f.h4.partition_point(|b| b.t < f.d1[s.i].e) as isize;
        if f.h4_min.q(k, i_dec) > s.price && best.map_or(true, |b| s.price > b) {
            best = Some(s.price);
        }
    }
    best
}

/// (fill_t, exit_t, R) for a closed sell trade, None when missed/expired/still open.
fn simulate(f: &Frame, limit: bool, entry: f64, stop: f64, target: f64, t0: i64, cost: f64, p: &Params) -> Option<(i64, i64, f64)> {
    let risk = stop - entry;
    let m30 = &f.m30;
    let mut i = bisect_left_t(m30, t0);
    let mut fill_t = t0;
    if limit {
        let mut left = p.expiry_h4 * 8;
        let mut filled = false;
        while i < m30.len() && left > 0 {
            let b = m30[i];
            i += 1;
            left -= 1;
            if b.l <= target {
                return None; // target first: missed
            }
            if b.h > entry {
                fill_t = b.t;
                if b.h >= stop {
                    return Some((fill_t, b.e, -1.0 - cost / risk));
                }
                filled = true;
                break;
            }
        }
        if !filled {
            return None;
        }
    }
    for b in m30.iter().skip(i).take(p.max_hold_bars) {
        if b.h >= stop {
            return Some((fill_t, b.e, -1.0 - cost / risk));
        }
        if b.l <= target {
            return Some((fill_t, b.e, (entry - target - cost) / risk));
        }
    }
    None
}

fn duplicate(f: &Frame, c: &Bar, t0: i64, p: &Params) -> Option<Bar> {
    let i = bisect_left_t(&f.m30, t0);
    for k in i..(i + p.expiry_h4 * 8).min(f.m30.len()) {
        if k == 0 {
            continue;
        }
        let (d, prev) = (f.m30[k], f.m30[k - 1]);
        if d.h > c.h {
            return None;
        }
        if d.h > prev.h && d.c < prev.o.min(prev.c) && d.h >= c.l {
            return Some(d);
        }
    }
    None
}

/// (limit?, entry, stop, t0) for the chosen entry type on sell candle C.
fn plan(f: &Frame, c: &Bar, spread: f64, p: &Params) -> Option<(bool, f64, f64, i64)> {
    let rng = c.h - c.l;
    let stop = c.h + spread;
    match p.entry.as_str() {
        "E1" => Some((false, c.c, stop, c.e)),
        "E2" => Some((true, c.l + p.fib50 * rng, stop, c.e)),
        "E5" => Some((true, c.l + p.ote * rng, stop, c.e)),
        "E3" => {
            let mid = c.l + p.fib50 * rng;
            let mut best: Option<(f64, f64)> = None;
            for src in [&f.m30, &f.h1] {
                for (lo, hi) in gaps_inside(src, c.t, c.e) {
                    if lo > c.c && best.map_or(true, |b| ((lo + hi) / 2.0 - mid).abs() < ((b.0 + b.1) / 2.0 - mid).abs()) {
                        best = Some((lo, hi));
                    }
                }
            }
            best.map(|b| (true, b.0, stop, c.e))
        }
        "E4" => duplicate(f, c, c.e, p).map(|d| (false, d.c, d.h + spread, d.e)),
        _ => None,
    }
}

pub fn run(d1: &[Bar], h4: &[Bar], m30: &[Bar], p: &Params, spread: f64, cost: f64, symbol: &str) -> Vec<Trade> {
    let mut out = Vec::new();
    if m30.len() < 20 || h4.len() < 20 || d1.len() < 10 {
        return out;
    }
    let start = m30[0].t;
    for sell in [true, false] {
        let f = if sell { frame(d1.to_vec(), h4.to_vec(), m30.to_vec(), p.swing_n) } else { frame(mirror(d1), mirror(h4), mirror(m30), p.swing_n) };
        for i in 1..f.h4.len() {
            let (c, pv) = (f.h4[i], f.h4[i - 1]);
            if c.t < start || !(c.h > pv.h && c.c < pv.o.min(pv.c)) {
                continue;
            }
            if p.filter != "none" {
                let jd = index_at(&f.d1, c.e);
                let bias = jd >= 0 && f.d1_state[jd as usize] == -1;
                let momentum = f.h4_state[i] == -1;
                let j = bisect_left_t(&f.m30, c.t);
                let mut ext_t = c.t;
                let mut hi = f64::MIN;
                for b in f.m30.iter().skip(j).take(8) {
                    if b.e <= c.e && b.h > hi {
                        hi = b.h;
                        ext_t = b.t;
                    }
                }
                let sess = session_of(ext_t);
                let london_ny = sess == "London" || sess == "NY AM";
                let ok = match p.filter.as_str() {
                    "bias+momentum" => bias && momentum,
                    "bias+momentum+London/NY AM" => bias && momentum && london_ny,
                    "London/NY AM" => london_ny,
                    _ => true,
                };
                if !ok {
                    continue;
                }
            }
            let Some((limit, entry, stop, t0)) = plan(&f, &c, spread, p) else { continue };
            let risk = stop - entry;
            if risk <= 0.0 {
                continue;
            }
            let tp = match p.target.as_str() {
                "liquidity" => match nearest_liquidity(&f, entry, t0, p) {
                    Some(l) if ((entry - l) / risk * 100.0).round() / 100.0 >= p.rr_min => l,
                    _ => continue,
                },
                "candle_end" => {
                    if !limit {
                        continue;
                    }
                    c.l
                }
                _ => entry - p.rr_min * risk,
            };
            if let Some((fill_t, exit_t, r)) = simulate(&f, limit, entry, stop, tp, t0, cost, p) {
                let sg = if sell { 1.0 } else { -1.0 };
                let exit = if r > 0.0 { tp } else { stop };
                out.push(Trade {
                    symbol: symbol.to_string(),
                    dir: if sell { "short".into() } else { "long".into() },
                    t_setup: c.e,
                    t_entry: fill_t,
                    t_exit: exit_t,
                    entry: entry * sg,
                    stop: stop * sg,
                    target: tp * sg,
                    exit: exit * sg,
                    r,
                    outcome: if r > 0.0 { "target".into() } else { "stop".into() },
                    range_low: if sell { c.l } else { -c.h },
                    range_high: if sell { c.h } else { -c.l },
                    fvg: None,
                    i_entry: 0,
                    i_exit: 0,
                    ev: None,
                });
            }
        }
    }
    out.sort_by_key(|t| (t.t_entry, t.t_exit));
    out
}
