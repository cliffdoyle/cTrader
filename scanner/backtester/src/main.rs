//! nova-bt — the platform's backtest engine. Reads one JSON request on stdin, writes one JSON result on stdout.
//!
//! Request: {"strategy": "fib75" | "pbtheory" | "m4h", "params": {...},
//!           "markets": [{"symbol", "spread", "cost", "bars": [[t,o,h,l,c,v],...], "tf": "h1"}          (fib75)
//!                     | {"symbol", "spread", "cost", "tfs": {"h4": [...], "h1": [...], "m5": [...]}}  (pbtheory)
//!                     | {"symbol", "spread", "cost", "tfs": {"d1": [...], "h4": [...], "m30": [...]}} (m4h)],
//!           "risk_pct": 1.0, "split_at": <unix s, optional>, "mc_runs": 10000, "seed": 7,
//!           "sweep": [{params}, ...] (optional: summary per parameter set, no Monte Carlo)}
//! Prices in the market's quote units; `cost` = round-trip cost in price; `spread` = stop buffer in price.

mod common;
mod fib75;
mod ifvg;
mod m4h;
mod pbtheory;
mod serve;
mod stats;
mod types;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Write;
use std::time::Instant;
use types::{Bar, Market, Trade};

#[derive(Deserialize)]
struct Request {
    #[serde(default = "default_strategy")]
    strategy: String,
    #[serde(default)]
    params: Value,
    markets: Vec<Market>,
    #[serde(default = "default_risk")]
    risk_pct: f64,
    #[serde(default)]
    split_at: Option<i64>,
    #[serde(default = "default_runs")]
    mc_runs: usize,
    #[serde(default = "default_seed")]
    seed: u64,
    #[serde(default)]
    sweep: Option<Vec<Value>>,
    /// news release times (unix s) for strategies with a news filter (ifvg)
    #[serde(default)]
    events: Vec<i64>,
}
fn default_strategy() -> String {
    "fib75".into()
}
fn default_risk() -> f64 {
    1.0
}
fn default_runs() -> usize {
    10_000
}
fn default_seed() -> u64 {
    7
}

/// One market with its candles per timeframe, built once and reused for every parameter set.
struct Prepared {
    symbol: String,
    spread: f64,
    cost: f64,
    series: BTreeMap<String, Vec<Bar>>,
}

fn parse<T: for<'de> Deserialize<'de> + Default>(v: &Value) -> Result<T, String> {
    if v.is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(v.clone()).map_err(|e| format!("bad params: {e}"))
}

/// Trades for one parameter set, plus the parameters with every default filled in (echoed in the result).
fn run_all(strategy: &str, params: &Value, markets: &[Prepared], events: &[i64]) -> Result<(Vec<Trade>, Value), String> {
    let mut trades: Vec<Trade> = Vec::new();
    let echo;
    match strategy {
        "fib75" => {
            let p: fib75::Params = parse(params)?;
            for m in markets {
                trades.extend(fib75::run(&m.series["bars"], &p, m.spread, m.cost, &m.symbol));
            }
            echo = serde_json::to_value(&p).unwrap();
        }
        "pbtheory" => {
            let p: pbtheory::Params = parse(params)?;
            for m in markets {
                let g = |k: &str| m.series.get(k).map(|v| v.as_slice()).unwrap_or(&[]);
                trades.extend(pbtheory::run(g("h4"), g("h1"), g("m5"), &p, m.spread, m.cost, &m.symbol));
            }
            echo = serde_json::to_value(&p).unwrap();
        }
        "m4h" => {
            let p: m4h::Params = parse(params)?;
            for m in markets {
                let g = |k: &str| m.series.get(k).map(|v| v.as_slice()).unwrap_or(&[]);
                trades.extend(m4h::run(g("d1"), g("h4"), g("m30"), &p, m.spread, m.cost, &m.symbol));
            }
            echo = serde_json::to_value(&p).unwrap();
        }
        "ifvg" => {
            let p: ifvg::Params = parse(params)?;
            for m in markets {
                let g = |k: &str| m.series.get(k).map(|v| v.as_slice()).unwrap_or(&[]);
                trades.extend(ifvg::run(g("d1"), g("h4"), g("h1"), g("m5"), g("m1"), &p, m.spread, m.cost, &m.symbol, events));
            }
            echo = serde_json::to_value(&p).unwrap();
        }
        other => return Err(format!("unknown strategy {other}")),
    }
    trades.sort_by_key(|t| (t.t_exit, t.t_entry));
    Ok((trades, echo))
}

#[derive(Serialize)]
struct SweepRow {
    params: Value,
    stats: stats::Stats,
}

#[derive(Serialize)]
struct Response {
    engine: &'static str,
    strategy: String,
    params: Value,
    risk_pct: f64,
    elapsed_ms: f64,
    bars: usize,
    summary: stats::Stats,
    by_symbol: BTreeMap<String, stats::Stats>,
    in_sample: Option<stats::Stats>,
    out_sample: Option<stats::Stats>,
    split_at: Option<i64>,
    monthly: Vec<stats::Month>,
    equity: Vec<(i64, f64)>,
    monte_carlo: Option<stats::MonteCarlo>,
    trades: Vec<Trade>,
    sweep: Option<Vec<SweepRow>>,
}

fn fail(msg: &str) -> ! {
    eprintln!("{msg}");
    std::process::exit(2);
}

fn main() {
    if std::env::args().any(|a| a == "--serve") {
        return serve::run();
    }
    // Parsed straight from stdin (no copy of the multi-MB request text); timed from the end of the input because the
    // platform streams candles while it is still loading them.
    let mut req: Request = serde_json::from_reader(std::io::BufReader::with_capacity(1 << 20, std::io::stdin().lock()))
        .unwrap_or_else(|e| fail(&format!("bad request: {e}")));
    let t0 = Instant::now();
    // one market at a time: its raw rows are dropped as soon as its candles are built
    let markets: Vec<Prepared> = std::mem::take(&mut req.markets)
        .into_iter()
        .map(|m| {
            let mut series: BTreeMap<String, Vec<Bar>> = m.tfs.keys().map(|k| (k.clone(), m.series(k))).collect();
            if !m.bars.is_empty() {
                series.insert("bars".into(), m.candles());
            }
            Prepared { symbol: m.symbol, spread: m.spread, cost: m.cost, series }
        })
        .collect();
    let nbars: usize = markets.iter().map(|m| m.series.values().map(|v| v.len()).sum::<usize>()).sum();

    let sweep = req.sweep.as_ref().map(|sets| {
        sets.iter()
            .map(|p| match run_all(&req.strategy, p, &markets, &req.events) {
                Ok((t, echo)) => SweepRow { params: echo, stats: stats::stats(&t, req.risk_pct) },
                Err(e) => fail(&e),
            })
            .collect::<Vec<_>>()
    });
    let (trades, echo) = run_all(&req.strategy, &req.params, &markets, &req.events).unwrap_or_else(|e| fail(&e));
    let mut by_symbol = BTreeMap::new();
    for m in &markets {
        let ts: Vec<Trade> = trades.iter().filter(|t| t.symbol == m.symbol).cloned().collect();
        by_symbol.insert(m.symbol.clone(), stats::stats(&ts, req.risk_pct));
    }
    let (ins, outs) = match req.split_at {
        Some(s) => {
            let a: Vec<Trade> = trades.iter().filter(|t| t.t_entry < s).cloned().collect();
            let b: Vec<Trade> = trades.iter().filter(|t| t.t_entry >= s).cloned().collect();
            (Some(stats::stats(&a, req.risk_pct)), Some(stats::stats(&b, req.risk_pct)))
        }
        None => (None, None),
    };
    let mut resp = Response {
        engine: concat!("nova-bt ", env!("CARGO_PKG_VERSION")),
        strategy: req.strategy.clone(),
        params: echo,
        risk_pct: req.risk_pct,
        elapsed_ms: 0.0,
        bars: nbars,
        summary: stats::stats(&trades, req.risk_pct),
        by_symbol,
        in_sample: ins,
        out_sample: outs,
        split_at: req.split_at,
        monthly: stats::monthly(&trades, req.risk_pct),
        equity: stats::equity(&trades, req.risk_pct, 1500),
        monte_carlo: stats::monte_carlo(&trades, req.risk_pct, req.mc_runs, req.seed),
        trades,
        sweep,
    };
    resp.elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let out = serde_json::to_string(&resp).expect("serialise");
    let mut so = std::io::stdout().lock();
    let _ = so.write_all(out.as_bytes());
    let _ = so.flush();
}
