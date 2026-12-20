//! Performance statistics, monthly P&L, equity curve and Monte Carlo (reshuffle + bootstrap), with fixed-fractional,
//! non-compounded risk (every trade risks `risk_pct` % of the starting balance — the way the reference reports it).

use crate::types::Trade;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize, Default, Clone)]
pub struct Stats {
    pub trades: usize,
    pub wins: usize,
    pub losses: usize,
    pub breakevens: usize,
    pub win_rate: f64,
    pub total_r: f64,
    pub avg_r: f64,
    pub profit_factor: Option<f64>,
    pub max_dd_r: f64,
    pub net_pct: f64,
    pub max_dd_pct: f64,
    pub recovery_factor: Option<f64>,
    pub avg_hold_h: f64,
    pub best_month_pct: Option<f64>,
    pub worst_month_pct: Option<f64>,
    pub positive_months: usize,
    pub months: usize,
    pub from: Option<i64>,
    pub to: Option<i64>,
}

#[derive(Serialize)]
pub struct Month {
    pub m: String,
    pub pct: f64,
    pub r: f64,
    pub n: usize,
}

/// Unix seconds → "YYYY-MM" (UTC), Howard Hinnant's civil-from-days.
pub fn month_key(t: i64) -> String {
    let z = t.div_euclid(86400) + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}", if m <= 2 { y + 1 } else { y }, m)
}

pub fn monthly(trades: &[Trade], risk_pct: f64) -> Vec<Month> {
    let mut map: BTreeMap<String, (f64, usize)> = BTreeMap::new();
    for t in trades {
        let e = map.entry(month_key(t.t_exit)).or_insert((0.0, 0));
        e.0 += t.r;
        e.1 += 1;
    }
    map.into_iter().map(|(m, (r, n))| Month { m, pct: r * risk_pct, r, n }).collect()
}

fn max_dd(rs: impl Iterator<Item = f64>) -> f64 {
    let (mut cum, mut peak, mut dd) = (0.0f64, 0.0f64, 0.0f64);
    for r in rs {
        cum += r;
        peak = peak.max(cum);
        dd = dd.max(peak - cum);
    }
    dd
}

pub fn stats(trades: &[Trade], risk_pct: f64) -> Stats {
    if trades.is_empty() {
        return Stats::default();
    }
    let n = trades.len();
    let wins = trades.iter().filter(|t| t.r > 0.05).count();
    let losses = trades.iter().filter(|t| t.r < -0.05).count();
    let total: f64 = trades.iter().map(|t| t.r).sum();
    let gp: f64 = trades.iter().filter(|t| t.r > 0.0).map(|t| t.r).sum();
    let gl: f64 = -trades.iter().filter(|t| t.r < 0.0).map(|t| t.r).sum::<f64>();
    let dd = max_dd(trades.iter().map(|t| t.r));
    let months = monthly(trades, risk_pct);
    let net = total * risk_pct;
    Stats {
        trades: n,
        wins,
        losses,
        breakevens: n - wins - losses,
        win_rate: wins as f64 / n as f64 * 100.0,
        total_r: total,
        avg_r: total / n as f64,
        profit_factor: if gl > 0.0 { Some(gp / gl) } else { None },
        max_dd_r: dd,
        net_pct: net,
        max_dd_pct: dd * risk_pct,
        recovery_factor: if dd > 0.0 { Some(total / dd) } else { None },
        avg_hold_h: trades.iter().map(|t| (t.t_exit - t.t_entry) as f64 / 3600.0).sum::<f64>() / n as f64,
        best_month_pct: months.iter().map(|m| m.pct).fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.max(v)))),
        worst_month_pct: months.iter().map(|m| m.pct).fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.min(v)))),
        positive_months: months.iter().filter(|m| m.pct > 0.0).count(),
        months: months.len(),
        from: trades.iter().map(|t| t.t_entry).min(),
        to: trades.iter().map(|t| t.t_exit).max(),
    }
}

/// Cumulative % after each trade (by exit time), thinned to at most `max_points`.
pub fn equity(trades: &[Trade], risk_pct: f64, max_points: usize) -> Vec<(i64, f64)> {
    let mut pts = Vec::with_capacity(trades.len());
    let mut cum = 0.0;
    for t in trades {
        cum += t.r * risk_pct;
        pts.push((t.t_exit, cum));
    }
    if pts.len() <= max_points {
        return pts;
    }
    let step = pts.len() as f64 / max_points as f64;
    let mut out: Vec<(i64, f64)> = (0..max_points).map(|k| pts[(k as f64 * step) as usize]).collect();
    out.push(*pts.last().unwrap());
    out
}

/// xorshift64* — small, fast, deterministic for a given seed.
pub struct Rng(u64);
impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.max(1))
    }
    #[inline]
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545F4914F6CDD1D)
    }
    #[inline]
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

fn pct(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let k = ((sorted.len() - 1) as f64 * q).round() as usize;
    sorted[k]
}

#[derive(Serialize)]
pub struct MonteCarlo {
    pub runs: usize,
    pub dd_actual_pct: f64,
    pub dd_pct: [f64; 6], // p5 p25 p50 p75 p95 p99 of the worst drawdown (reshuffled order)
    pub p_dd_over_20: f64,
    pub p_dd_over_30: f64,
    pub dd_hist: Vec<(f64, usize)>, // (bin start %, count)
    pub net_pct: [f64; 5], // bootstrap final net p5 p25 p50 p75 p95
    pub loss_runs: usize,
    pub fan: Vec<FanPoint>,
}

#[derive(Serialize)]
pub struct FanPoint {
    pub k: usize,
    pub actual: f64,
    pub p5: f64,
    pub p25: f64,
    pub p50: f64,
    pub p75: f64,
    pub p95: f64,
}

pub fn monte_carlo(trades: &[Trade], risk_pct: f64, runs: usize, seed: u64) -> Option<MonteCarlo> {
    let n = trades.len();
    if n < 10 || runs == 0 {
        return None;
    }
    let rs: Vec<f64> = trades.iter().map(|t| t.r * risk_pct).collect();
    let mut rng = Rng::new(seed);
    // 1) reshuffle: same trades, different order → worst drawdown distribution
    let mut buf = rs.clone();
    let mut dds = Vec::with_capacity(runs);
    for _ in 0..runs {
        for i in (1..n).rev() {
            let j = rng.below(i + 1);
            buf.swap(i, j);
        }
        dds.push(max_dd(buf.iter().copied()));
    }
    dds.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let top = dds.last().copied().unwrap_or(0.0);
    let lo = dds.first().copied().unwrap_or(0.0);
    let bins = 40usize;
    // bins span the simulated range (not 0 → max): a losing system's drawdowns all sit far from zero
    let width = ((top - lo) / bins as f64).max(1e-9);
    let mut hist = vec![0usize; bins];
    for d in &dds {
        hist[(((d - lo) / width) as usize).min(bins - 1)] += 1;
    }
    // 2) bootstrap: draw trades with replacement → spread of outcomes along the way (fan) and at the end
    let checkpoints = 60.min(n);
    let marks: Vec<usize> = (1..=checkpoints).map(|c| c * n / checkpoints).collect();
    let mut at: Vec<Vec<f64>> = vec![Vec::with_capacity(runs); marks.len()];
    let mut finals = Vec::with_capacity(runs);
    for _ in 0..runs {
        let mut cum = 0.0;
        let mut m = 0;
        for k in 1..=n {
            cum += rs[rng.below(n)];
            if m < marks.len() && k == marks[m] {
                at[m].push(cum);
                m += 1;
            }
        }
        finals.push(cum);
    }
    let mut actual = 0.0;
    let mut cum_actual = Vec::with_capacity(n);
    for r in &rs {
        actual += r;
        cum_actual.push(actual);
    }
    let fan = marks
        .iter()
        .zip(at.iter_mut())
        .map(|(&k, v)| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            FanPoint { k, actual: cum_actual[k - 1], p5: pct(v, 0.05), p25: pct(v, 0.25), p50: pct(v, 0.5), p75: pct(v, 0.75), p95: pct(v, 0.95) }
        })
        .collect();
    finals.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Some(MonteCarlo {
        runs,
        dd_actual_pct: max_dd(rs.iter().copied()),
        dd_pct: [pct(&dds, 0.05), pct(&dds, 0.25), pct(&dds, 0.5), pct(&dds, 0.75), pct(&dds, 0.95), pct(&dds, 0.99)],
        p_dd_over_20: dds.iter().filter(|d| **d > 20.0).count() as f64 / runs as f64 * 100.0,
        p_dd_over_30: dds.iter().filter(|d| **d > 30.0).count() as f64 / runs as f64 * 100.0,
        dd_hist: hist.iter().enumerate().map(|(i, c)| (lo + i as f64 * width, *c)).collect(),
        net_pct: [pct(&finals, 0.05), pct(&finals, 0.25), pct(&finals, 0.5), pct(&finals, 0.75), pct(&finals, 0.95)],
        loss_runs: finals.iter().filter(|f| **f < 0.0).count(),
        fan,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tr(r: f64, t: i64) -> Trade {
        Trade { symbol: "X".into(), dir: "long".into(), t_setup: t, t_entry: t, t_exit: t + 3600, entry: 0.0, stop: 0.0, target: 0.0,
                exit: 0.0, r, outcome: String::new(), range_low: 0.0, range_high: 0.0, fvg: None, i_entry: 0, i_exit: 0, ev: None }
    }

    #[test]
    fn months_are_utc_calendar_months() {
        assert_eq!(month_key(0), "1970-01");
        assert_eq!(month_key(1767225600), "2026-01");
        assert_eq!(month_key(1767225599), "2025-12");
    }

    #[test]
    fn stats_and_drawdown() {
        let ts: Vec<Trade> = [3.0, -1.0, -1.0, -1.0, 3.0, 0.0].iter().enumerate().map(|(i, r)| tr(*r, i as i64 * 86400)).collect();
        let s = stats(&ts, 1.0);
        assert_eq!((s.trades, s.wins, s.losses, s.breakevens), (6, 2, 3, 1));
        assert!((s.total_r - 3.0).abs() < 1e-9 && (s.max_dd_r - 3.0).abs() < 1e-9);
        assert!((s.profit_factor.unwrap() - 2.0).abs() < 1e-9);
        let mc = monte_carlo(&(0..40).map(|i| tr(if i % 4 == 0 { 3.0 } else { -1.0 }, i * 3600)).collect::<Vec<_>>(), 1.0, 2000, 3).unwrap();
        assert!(mc.dd_pct[0] <= mc.dd_pct[2] && mc.dd_pct[2] <= mc.dd_pct[4]);
        assert_eq!(mc.dd_hist.iter().map(|b| b.1).sum::<usize>(), 2000);
    }
}
