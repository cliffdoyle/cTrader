//! Fib 75 strategy (Currency Pros "Fibonacci algorithm", reconstructed from the video — see
//! .github/skills/ctrader-mcp/references/strategy-fib75.md).
//!
//! Bullish (bearish is run on mirrored prices):
//! 1. A swing high (fractal, `swing_n` candles each side) is broken by a candle BODY closing above it (break of structure).
//! 2. The impulse leg runs from the lowest low since that swing high to the highest high reached afterwards; the leg is
//!    complete when that high is confirmed as a swing high. That leg is the range.
//! 3. Range size between `min_range_atr` and `max_range_atr` × ATR.
//! 4. Optional: a bullish FVG (c1.high < c3.low) inside the leg that reaches the entry level (± `fvg_tolerance` × range).
//! 5. Buy limit at the `entry_level` retracement (0.75 → entry = high − 0.75 × range), stop below the range low (+ spread),
//!    target = range high (≈ 3R at 0.75). Cancelled if price reaches the target first or after `expiry_bars`.
//! 6. Optional break-even once price has moved `be_at_r` × risk in favour.
//! Fills are simulated on the same candles, conservatively: a candle that touches both stop and target counts as a stop.

use crate::types::{Bar, Trade};
use serde::Deserialize;

#[derive(Deserialize, Clone, Debug, serde::Serialize)]
#[serde(default)]
pub struct Params {
    pub swing_n: usize,
    pub entry_level: f64,
    pub require_fvg: bool,
    pub fvg_tolerance: f64,
    pub min_range_atr: f64,
    pub max_range_atr: f64,
    pub atr_len: usize,
    pub expiry_bars: usize,
    pub be_at_r: f64,
    pub direction: String,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            swing_n: 3,
            entry_level: 0.75,
            require_fvg: true,
            fvg_tolerance: 0.05,
            min_range_atr: 1.5,
            max_range_atr: 15.0,
            atr_len: 14,
            expiry_bars: 60,
            be_at_r: 0.0,
            direction: "both".into(),
        }
    }
}

pub fn atr(bars: &[Bar], len: usize) -> Vec<f64> {
    let mut out = vec![0.0; bars.len()];
    let mut v = 0.0;
    for i in 0..bars.len() {
        let b = &bars[i];
        let tr = if i == 0 {
            b.h - b.l
        } else {
            let pc = bars[i - 1].c;
            (b.h - b.l).max((b.h - pc).abs()).max((b.l - pc).abs())
        };
        v = if i < len { (v * i as f64 + tr) / (i as f64 + 1.0) } else { (v * (len as f64 - 1.0) + tr) / len as f64 };
        out[i] = v;
    }
    out
}

fn mirror(bars: &[Bar]) -> Vec<Bar> {
    bars.iter().map(|b| Bar { t: b.t, e: b.e, o: -b.o, h: -b.l, l: -b.h, c: -b.c, v: b.v }).collect()
}

struct Order {
    c: usize,
    entry: f64,
    stop: f64,
    target: f64,
    range_low: f64,
    range_high: f64,
    fvg: Option<[f64; 2]>,
}

struct Pos {
    o: Order,
    i_entry: usize,
    fill: f64,
    stop: f64,
}

/// Bullish logic on (possibly mirrored) bars. Returns trades in the same price space.
fn run_long(bars: &[Bar], p: &Params, spread: f64, cost: f64, symbol: &str, short: bool) -> Vec<Trade> {
    let n = p.swing_n.max(1);
    let a = atr(bars, p.atr_len.max(1));
    let mut out = Vec::new();
    let mut last_sh: Option<(usize, f64)> = None;
    let mut broken = false;
    let mut leg: Option<usize> = None; // index of the leg's low
    let mut pending: Option<Order> = None;
    let mut pos: Option<Pos> = None;
    let sign = if short { -1.0 } else { 1.0 };
    let px = |v: f64| v * sign; // back to real prices

    let close_trade = |pos: &Pos, i: usize, exit: f64, out: &mut Vec<Trade>| {
        let risk = pos.o.entry - pos.o.stop; // planned risk (> 0); a gap fill below the entry is a better price
        let r = (exit - pos.fill) / risk - cost / risk;
        let outcome = if (exit - pos.fill).abs() < 1e-12 { "breakeven" } else if exit > pos.fill { "target" } else { "stop" };
        out.push(Trade {
            symbol: symbol.to_string(),
            dir: if short { "short".into() } else { "long".into() },
            t_setup: bars[pos.o.c].t,
            t_entry: bars[pos.i_entry].t,
            t_exit: bars[i].t,
            entry: px(pos.fill),
            stop: px(pos.o.stop),
            target: px(pos.o.target),
            exit: px(exit),
            r,
            outcome: outcome.into(),
            range_low: px(if short { pos.o.range_high } else { pos.o.range_low }),
            range_high: px(if short { pos.o.range_low } else { pos.o.range_high }),
            fvg: pos.o.fvg.map(|z| if short { [px(z[1]), px(z[0])] } else { z }),
            i_entry: pos.i_entry,
            i_exit: i,
            ev: None,
        });
    };

    for i in 0..bars.len() {
        let b = bars[i];
        // 1. open position
        if let Some(ps) = pos.as_mut() {
            if i > ps.i_entry {
                if b.l <= ps.stop {
                    let exit = if b.o < ps.stop { b.o } else { ps.stop };
                    close_trade(ps, i, exit, &mut out);
                    pos = None;
                } else if b.h >= ps.o.target {
                    let exit = if b.o > ps.o.target { b.o } else { ps.o.target };
                    close_trade(ps, i, exit, &mut out);
                    pos = None;
                } else if p.be_at_r > 0.0 && b.h >= ps.fill + p.be_at_r * (ps.o.entry - ps.o.stop) {
                    ps.stop = ps.stop.max(ps.fill);
                }
            }
        }
        // 2. pending limit order
        if pos.is_none() {
            if let Some(o) = pending.take() {
                if i > o.c {
                    if b.l <= o.entry {
                        let fill = if b.o < o.entry { b.o.max(o.stop) } else { o.entry };
                        let ps = Pos { stop: o.stop, fill, i_entry: i, o };
                        if b.l <= ps.stop {
                            close_trade(&ps, i, ps.stop.min(fill), &mut out);
                        } else {
                            pos = Some(ps);
                        }
                    } else if b.h >= o.target || i - o.c > p.expiry_bars {
                        // missed / expired
                    } else {
                        pending = Some(o);
                    }
                } else {
                    pending = Some(o);
                }
            }
        }
        // 3. swing high confirmed at j = i - n → completes a leg
        if i >= 2 * n {
            let j = i - n;
            let hj = bars[j].h;
            let left = bars[j - n..j].iter().all(|x| x.h < hj);
            let right = bars[j + 1..=i].iter().all(|x| x.h <= hj);
            if left && right {
                if let Some(lo) = leg {
                    let top = (lo..=i).map(|k| bars[k].h).fold(f64::MIN, f64::max);
                    if j > lo && hj >= top {
                        if let Some(o) = setup(bars, &a, p, spread, lo, j, i) {
                            if pos.is_none() {
                                pending = Some(o);
                            }
                        }
                        leg = None;
                    }
                }
                last_sh = Some((j, hj));
                broken = false;
            }
        }
        // 4. break of structure: body close above the last swing high
        if let Some((sh_i, sh_p)) = last_sh {
            if !broken && b.c > sh_p {
                broken = true;
                let from = match leg { Some(lo) => lo.min(sh_i + 1), None => sh_i + 1 };
                let mut lo = from;
                for k in from..=i {
                    if bars[k].l < bars[lo].l {
                        lo = k;
                    }
                }
                leg = Some(lo);
            }
        }
        if let Some(lo) = leg {
            if b.l < bars[lo].l {
                leg = None; // the leg's origin was taken out: no valid range
            }
        }
    }
    out
}

fn setup(bars: &[Bar], a: &[f64], p: &Params, spread: f64, lo: usize, top: usize, c: usize) -> Option<Order> {
    let low = bars[lo].l;
    let high = bars[top].h;
    let range = high - low;
    if range <= 0.0 || range < p.min_range_atr * a[c] || range > p.max_range_atr * a[c] {
        return None;
    }
    let entry = high - p.entry_level * range;
    if bars[c].c <= entry || bars[top + 1..=c].iter().any(|x| x.l <= entry) {
        return None; // price already retraced while the swing was being confirmed
    }
    let tol = p.fvg_tolerance * range;
    let mut best: Option<([f64; 2], f64)> = None;
    if top >= lo + 2 {
        for k in lo..=top - 2 {
            let (z0, z1) = (bars[k].h, bars[k + 2].l);
            if z1 > z0 && z1 >= entry - tol && z0 <= entry + tol {
                let d = if entry < z0 { z0 - entry } else if entry > z1 { entry - z1 } else { 0.0 };
                if best.map_or(true, |b| d < b.1) {
                    best = Some(([z0, z1], d));
                }
            }
        }
    }
    if p.require_fvg && best.is_none() {
        return None;
    }
    Some(Order { c, entry, stop: low - spread, target: high, range_low: low, range_high: high, fvg: best.map(|b| b.0) })
}

/// All trades for one market: longs and shorts, one position at a time (the earlier entry wins).
pub fn run(bars: &[Bar], p: &Params, spread: f64, cost: f64, symbol: &str) -> Vec<Trade> {
    let mut all = Vec::new();
    if p.direction != "short" {
        all.extend(run_long(bars, p, spread, cost, symbol, false));
    }
    if p.direction != "long" {
        all.extend(run_long(&mirror(bars), p, spread, cost, symbol, true));
    }
    all.sort_by_key(|t| (t.i_entry, t.i_exit));
    let mut kept: Vec<Trade> = Vec::new();
    let mut busy_until: Option<usize> = None;
    for t in all {
        if busy_until.map_or(true, |e| t.i_entry > e) {
            busy_until = Some(t.i_exit);
            kept.push(t);
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(rows: &[(f64, f64, f64, f64)]) -> Vec<Bar> {
        rows.iter().enumerate().map(|(i, r)| Bar { t: i as i64 * 3600, e: i as i64 * 3600 + 3600, o: r.0, h: r.1, l: r.2, c: r.3, v: 1.0 }).collect()
    }

    fn params() -> Params {
        Params { swing_n: 1, require_fvg: false, min_range_atr: 0.0, max_range_atr: 1e9, atr_len: 1, direction: "long".into(), ..Params::default() }
    }

    #[test]
    fn long_fills_at_75_and_hits_target_for_3r() {
        // swing high 12 (bar 1) → body close above it (bar 4) → leg 8 … 16 confirmed at bar 6 → buy limit 10, stop 8
        let b = bars(&[
            (10.0, 11.0, 9.0, 10.0), (10.0, 12.0, 10.0, 11.0), (11.0, 11.5, 9.5, 10.0), (10.0, 10.5, 8.0, 9.0),
            (9.0, 13.0, 9.0, 12.8), (12.8, 16.0, 12.5, 15.5), (15.5, 15.8, 14.0, 14.5), (14.5, 14.6, 11.0, 11.5),
            (11.5, 11.6, 9.8, 10.2), (10.2, 16.5, 10.0, 16.2),
        ]);
        let t = run(&b, &params(), 0.0, 0.0, "TEST");
        assert_eq!(t.len(), 1);
        assert_eq!((t[0].entry, t[0].stop, t[0].target, t[0].exit), (10.0, 8.0, 16.0, 16.0));
        assert!((t[0].r - 3.0).abs() < 1e-9);
        assert_eq!(t[0].outcome, "target");
    }

    #[test]
    fn wick_through_stop_on_fill_candle_is_a_loss_and_costs_count() {
        let b = bars(&[
            (10.0, 11.0, 9.0, 10.0), (10.0, 12.0, 10.0, 11.0), (11.0, 11.5, 9.5, 10.0), (10.0, 10.5, 8.0, 9.0),
            (9.0, 13.0, 9.0, 12.8), (12.8, 16.0, 12.5, 15.5), (15.5, 15.8, 14.0, 14.5), (14.5, 14.6, 7.5, 7.8),
        ]);
        let t = run(&b, &params(), 0.0, 0.2, "TEST");
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].outcome, "stop");
        assert!((t[0].r - (-1.0 - 0.1)).abs() < 1e-9);
    }

    #[test]
    fn short_is_the_mirror_of_long() {
        let up = [
            (10.0, 11.0, 9.0, 10.0), (10.0, 12.0, 10.0, 11.0), (11.0, 11.5, 9.5, 10.0), (10.0, 10.5, 8.0, 9.0),
            (9.0, 13.0, 9.0, 12.8), (12.8, 16.0, 12.5, 15.5), (15.5, 15.8, 14.0, 14.5), (14.5, 14.6, 11.0, 11.5),
            (11.5, 11.6, 9.8, 10.2), (10.2, 16.5, 10.0, 16.2),
        ];
        let down: Vec<(f64, f64, f64, f64)> = up.iter().map(|r| (100.0 - r.0, 100.0 - r.2, 100.0 - r.1, 100.0 - r.3)).collect();
        let p = Params { direction: "short".into(), ..params() };
        let t = run(&bars(&down), &p, 0.0, 0.0, "TEST");
        assert_eq!(t.len(), 1);
        assert_eq!((t[0].dir.as_str(), t[0].entry, t[0].stop, t[0].target), ("short", 90.0, 92.0, 84.0));
        assert!((t[0].r - 3.0).abs() < 1e-9);
    }
}
