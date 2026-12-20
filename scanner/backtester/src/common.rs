//! Building blocks shared by the strategies — exact ports of ictscan/engine/core.py and m4h.py helpers so Rust and
//! Python give the same trades: swings, close-based structure, ATR, sparse-table range minimum, New York time.

use crate::types::Bar;

pub fn mirror(b: &[Bar]) -> Vec<Bar> {
    b.iter().map(|x| Bar { t: x.t, e: x.e, o: -x.o, h: -x.l, l: -x.h, c: -x.c, v: x.v }).collect()
}

/// core.atr_series: simple average until `len` true ranges, then Wilder; out[0] = out[1].
pub fn atr_py(bars: &[Bar], len: usize) -> Vec<f64> {
    let n = bars.len();
    if n < 2 {
        return bars.iter().map(|b| (b.h - b.l).max(1e-12)).collect();
    }
    let mut out = vec![0.0; n];
    let (mut sum, mut cnt, mut a): (f64, usize, Option<f64>) = (0.0, 0, None);
    for i in 1..n {
        let (b, pc) = (&bars[i], bars[i - 1].c);
        let tr = (b.h - b.l).max((b.h - pc).abs()).max((b.l - pc).abs());
        match a {
            None => {
                sum += tr;
                cnt += 1;
                if cnt < len {
                    out[i] = sum / cnt as f64;
                    continue;
                }
                let v = sum / len as f64;
                a = Some(v);
                out[i] = v;
            }
            Some(v) => {
                let nv = (v * (len as f64 - 1.0) + tr) / len as f64;
                a = Some(nv);
                out[i] = nv;
            }
        }
    }
    out[0] = out[1];
    out
}

#[derive(Clone, Copy, Debug)]
pub struct Swing {
    pub i: usize,
    pub price: f64,
    pub conf: usize,
}

/// core.find_swings: strict fractal highs/lows with `n` candles each side; confirmed at i + n.
pub fn swings(bars: &[Bar], n: usize) -> (Vec<Swing>, Vec<Swing>) {
    let (mut hs, mut ls) = (Vec::new(), Vec::new());
    if bars.len() < 2 * n + 1 {
        return (hs, ls);
    }
    for i in n..bars.len() - n {
        let b = bars[i];
        let (mut hi, mut lo) = (true, true);
        for k in i - n..=i + n {
            if k == i {
                continue;
            }
            if !(b.h > bars[k].h) {
                hi = false;
            }
            if !(b.l < bars[k].l) {
                lo = false;
            }
        }
        if hi {
            hs.push(Swing { i, price: b.h, conf: i + n });
        }
        if lo {
            ls.push(Swing { i, price: b.l, conf: i + n });
        }
    }
    (hs, ls)
}

/// core.structure state after each candle: 1 bullish, -1 bearish, 0 undefined.
pub fn structure_state(bars: &[Bar], highs: &[Swing], lows: &[Swing]) -> Vec<i8> {
    let n = bars.len();
    let mut st = vec![0i8; n];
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
        let c = bars[j].c;
        let up_swing = last_h.map_or(false, |h| !broken_h[h.i] && c > h.price);
        let dn_swing = last_l.map_or(false, |l| !broken_l[l.i] && c < l.price);
        let up_prot = state == -1 && prot.map_or(false, |p| c > p.0);
        let dn_prot = state == 1 && prot.map_or(false, |p| c < p.0);
        let go_up = ((state == 1 || state == 0) && up_swing) || up_prot;
        let go_dn = !go_up && (((state == -1 || state == 0) && dn_swing) || dn_prot);
        if go_up {
            let r = if up_swing {
                let h = last_h.unwrap();
                broken_h[h.i] = true;
                h.i
            } else {
                prot.unwrap().1
            };
            let mut o = r;
            for k in r..=j {
                if bars[k].l < bars[o].l {
                    o = k;
                }
            }
            state = 1;
            prot = Some((bars[o].l, o));
        } else if go_dn {
            let r = if dn_swing {
                let l = last_l.unwrap();
                broken_l[l.i] = true;
                l.i
            } else {
                prot.unwrap().1
            };
            let mut o = r;
            for k in r..=j {
                if bars[k].h > bars[o].h {
                    o = k;
                }
            }
            state = -1;
            prot = Some((bars[o].h, o));
        }
        st[j] = state;
    }
    st
}

/// Segment tree: minimum of values[i..=j] (+inf when j < i) and "first index at or below a level" in O(log n),
/// using 2n memory (a sparse table needs n·log n — too much for years of 5m candles).
pub struct RangeMin {
    n: usize,
    size: usize,
    t: Vec<f64>,
}
impl RangeMin {
    pub fn new(v: Vec<f64>) -> Self {
        let n = v.len();
        let size = n.next_power_of_two().max(1);
        let mut t = vec![f64::INFINITY; 2 * size];
        t[size..size + n].copy_from_slice(&v);
        for k in (1..size).rev() {
            t[k] = t[2 * k].min(t[2 * k + 1]);
        }
        RangeMin { n, size, t }
    }
    pub fn q(&self, i: isize, j: isize) -> f64 {
        if j < i || i < 0 || self.n == 0 {
            return f64::INFINITY;
        }
        let (mut l, mut r) = (i as usize + self.size, (j as usize).min(self.n - 1) + self.size + 1);
        let mut m = f64::INFINITY;
        while l < r {
            if l & 1 == 1 {
                m = m.min(self.t[l]);
                l += 1;
            }
            if r & 1 == 1 {
                r -= 1;
                m = m.min(self.t[r]);
            }
            l >>= 1;
            r >>= 1;
        }
        m
    }
    /// First index in [i, n) whose value is ≤ level, or None.
    pub fn first_at_or_below(&self, i: usize, n: usize, level: f64) -> Option<usize> {
        let n = n.min(self.n);
        if i >= n {
            return None;
        }
        self.first(1, 0, self.size, i, n, level)
    }
    fn first(&self, node: usize, nl: usize, nr: usize, i: usize, n: usize, level: f64) -> Option<usize> {
        if nr <= i || nl >= n || self.t[node] > level {
            return None;
        }
        if nr - nl == 1 {
            return Some(nl);
        }
        let mid = (nl + nr) / 2;
        self.first(2 * node, nl, mid, i, n, level).or_else(|| self.first(2 * node + 1, mid, nr, i, n, level))
    }
}

/// core.index_at: index of the last candle that ended at or before t, or -1.
pub fn index_at(bars: &[Bar], t: i64) -> isize {
    bars.partition_point(|b| b.e <= t) as isize - 1
}
pub fn bisect_left_t(bars: &[Bar], t: i64) -> usize {
    bars.partition_point(|b| b.t < t)
}
pub fn bisect_right_e(bars: &[Bar], t: i64) -> usize {
    bars.partition_point(|b| b.e <= t)
}

/// UTC-aligned aggregation (m4h.aggregate: H1 from M30).
pub fn aggregate(bars: &[Bar], secs: i64) -> Vec<Bar> {
    let mut out: Vec<Bar> = Vec::new();
    for b in bars {
        let s = b.t.div_euclid(secs) * secs;
        match out.last_mut() {
            Some(x) if x.t == s => {
                x.h = x.h.max(b.h);
                x.l = x.l.min(b.l);
                x.c = b.c;
                x.v += b.v;
            }
            _ => out.push(Bar { t: s, e: s + secs, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }),
        }
    }
    out
}

// ---- New York time (US DST since 2007: 2nd Sunday of March 02:00 → 1st Sunday of November 02:00) ----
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
    let z = t.div_euclid(86400) + 719468;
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
pub fn ny_offset(t: i64) -> i64 {
    let y = year_of(t);
    let start = nth_sunday(y, 3, 2) * 86400 + 7 * 3600;
    let end = nth_sunday(y, 11, 1) * 86400 + 6 * 3600;
    if t >= start && t < end { -4 * 3600 } else { -5 * 3600 }
}
/// m4h.session_of: London 02:30–07:30, NY AM 07:30–11:30, Lunch 11:30–13:00, PM 13:00–16:45, Asia 18:00–02:30 (NY).
pub fn session_of(t: i64) -> &'static str {
    let m = (t + ny_offset(t)).rem_euclid(86400) / 60;
    match m {
        150..=449 => "London",
        450..=689 => "NY AM",
        690..=779 => "Lunch",
        780..=1004 => "PM",
        x if x >= 1080 || x < 150 => "Asia",
        _ => "Close",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_york_offsets_and_sessions() {
        assert_eq!(ny_offset(1797206400), -5 * 3600); // 2026-12-14
        assert_eq!(ny_offset(1783987200), -4 * 3600); // 2026-07-14
        assert_eq!(ny_offset(1772953199), -5 * 3600); // 2026-03-08 06:59:59 UTC (01:59:59 EST)
        assert_eq!(ny_offset(1772953200), -4 * 3600); // 2026-03-08 07:00 UTC → EDT
        // 2026-12-14 15:00 UTC = 10:00 NY → NY AM
        assert_eq!(session_of(1797260400), "NY AM");
    }
    #[test]
    fn range_min_matches_brute_force() {
        let v: Vec<f64> = (0..37u64).map(|k| ((k * 7919) % 101) as f64).collect();
        let r = RangeMin::new(v.clone());
        for i in 0..v.len() {
            for j in i..v.len() {
                assert_eq!(r.q(i as isize, j as isize), v[i..=j].iter().cloned().fold(f64::INFINITY, f64::min));
                for lv in [5.0, 30.0, 60.0] {
                    assert_eq!(r.first_at_or_below(i, j + 1, lv), (i..=j).find(|&k| v[k] <= lv));
                }
            }
        }
        assert_eq!(r.q(3, 2), f64::INFINITY);
    }
}
