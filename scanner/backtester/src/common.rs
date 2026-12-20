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

/// Swings, close-based structure and New York time come from the shared `nova-ict` crate (the Nova chart draws
/// the same swings, BOS/CHoCH, FVGs and sessions).
pub use nova_ict::{ny_offset, structure_state, swings, Swing};

impl nova_ict::Candle for Bar {
    fn t(&self) -> i64 {
        self.t
    }
    fn o(&self) -> f64 {
        self.o
    }
    fn h(&self) -> f64 {
        self.h
    }
    fn l(&self) -> f64 {
        self.l
    }
    fn c(&self) -> f64 {
        self.c
    }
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
