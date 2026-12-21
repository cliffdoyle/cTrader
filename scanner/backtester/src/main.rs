//! nova-bt — the platform's backtest engine. Reads one JSON request on stdin, writes one JSON result on stdout.
//!
//! Request: {"strategy": "fib75" | "pbtheory" | "m4h", "params": {...},
//!           "markets": [{"symbol", "spread", "cost", "bars": [[t,o,h,l,c,v],...], "tf": "h1"}          (fib75)
//!                     | {"symbol", "spread", "cost", "tfs": {"h4": [...], "h1": [...], "m5": [...]}}  (pbtheory)
//!                     | {"symbol", "spread", "cost", "tfs": {"d1": [...], "h4": [...], "m30": [...]}} (m4h)],
//!           "risk_pct": 1.0, "split_at": <unix s, optional>, "mc_runs": 10000, "seed": 7,
//!           "sweep": [{params}, ...] (optional: summary per parameter set, no Monte Carlo)}
//! Prices in the market's quote units; `cost` = round-trip cost in price; `spread` = stop buffer in price.
//! "markets" must come last: each market is run as soon as it is read and its candles are freed before the next, so
//! memory holds one market at a time (the results are combined at the end — markets never interact).

mod common;
mod fib75;
mod ifvg;
mod m4h;
mod pbtheory;
mod serve;
mod stats;
mod types;

use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::time::{Duration, Instant};
use types::{Bar, Market, Trade};

/// Everything in the request except the markets. The platform writes the markets last; each market is run as soon as
/// it has been read and its candles are dropped before the next one, so memory holds one market at a time.
struct Head {
    strategy: String,
    params: Value,
    risk_pct: f64,
    split_at: Option<i64>,
    mc_runs: usize,
    seed: u64,
    /// optional: summary per parameter set, no Monte Carlo
    sweep: Option<Vec<Value>>,
    /// news release times (unix s) for strategies with a news filter (ifvg)
    events: Vec<i64>,
}

impl Default for Head {
    fn default() -> Self {
        Head { strategy: "fib75".into(), params: Value::Null, risk_pct: 1.0, split_at: None, mc_runs: 10_000, seed: 7, sweep: None,
               events: Vec::new() }
    }
}

/// The parsed parameters of one strategy.
enum Strat {
    Fib75(fib75::Params),
    Pb(pbtheory::Params),
    M4h(m4h::Params),
    Ifvg(ifvg::Params),
}

/// Parameters with every default filled in, plus their echo for the result.
fn strat(strategy: &str, params: &Value) -> Result<(Strat, Value), String> {
    Ok(match strategy {
        "fib75" => {
            let p: fib75::Params = parse(params)?;
            let e = serde_json::to_value(&p).unwrap();
            (Strat::Fib75(p), e)
        }
        "pbtheory" => {
            let p: pbtheory::Params = parse(params)?;
            let e = serde_json::to_value(&p).unwrap();
            (Strat::Pb(p), e)
        }
        "m4h" => {
            let p: m4h::Params = parse(params)?;
            let e = serde_json::to_value(&p).unwrap();
            (Strat::M4h(p), e)
        }
        "ifvg" => {
            let p: ifvg::Params = parse(params)?;
            let e = serde_json::to_value(&p).unwrap();
            (Strat::Ifvg(p), e)
        }
        other => return Err(format!("unknown strategy {other}")),
    })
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

/// One market's trades for one parameter set (markets never interact: the results are combined afterwards).
fn run_market(s: &Strat, m: &Prepared, events: &[i64]) -> Vec<Trade> {
    let g = |k: &str| m.series.get(k).map(|v| v.as_slice()).unwrap_or(&[]);
    match s {
        Strat::Fib75(p) => fib75::run(g("bars"), p, m.spread, m.cost, &m.symbol),
        Strat::Pb(p) => pbtheory::run(g("h4"), g("h1"), g("m5"), p, m.spread, m.cost, &m.symbol),
        Strat::M4h(p) => m4h::run(g("d1"), g("h4"), g("m30"), p, m.spread, m.cost, &m.symbol),
        Strat::Ifvg(p) => ifvg::run(g("d1"), g("h4"), g("h1"), g("m5"), g("m1"), p, m.spread, m.cost, &m.symbol, events),
    }
}

/// Trades of every market so far: the main parameter set and each sweep set.
struct Runs {
    main: Strat,
    echo: Value,
    sweep: Vec<(Strat, Value)>,
    trades: Vec<Trade>,
    sweep_trades: Vec<Vec<Trade>>,
    symbols: Vec<String>,
    bars: usize,
    busy: Duration,
}

fn prepare(m: Market) -> Prepared {
    let mut series: BTreeMap<String, Vec<Bar>> = m.tfs.keys().map(|k| (k.clone(), m.series(k))).collect();
    if !m.bars.is_empty() {
        series.insert("bars".into(), m.candles());
    }
    Prepared { symbol: m.symbol, spread: m.spread, cost: m.cost, series }
}

struct MarketsSeed<'a> {
    head: &'a Head,
}

impl<'de, 'a> DeserializeSeed<'de> for MarketsSeed<'a> {
    type Value = Runs;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Runs, D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de, 'a> Visitor<'de> for MarketsSeed<'a> {
    type Value = Runs;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a list of markets")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Runs, A::Error> {
        let h = self.head;
        let (main, echo) = strat(&h.strategy, &h.params).map_err(de::Error::custom)?;
        let sweep = h.sweep.iter().flatten().map(|p| strat(&h.strategy, p)).collect::<Result<Vec<_>, _>>().map_err(de::Error::custom)?;
        let n = sweep.len();
        let mut runs = Runs { main, echo, sweep, trades: Vec::new(), sweep_trades: vec![Vec::new(); n], symbols: Vec::new(), bars: 0,
                              busy: Duration::ZERO };
        while let Some(m) = seq.next_element::<Market>()? {
            let t0 = Instant::now();
            let m = prepare(m); // its raw rows are dropped here, its candles at the end of this loop
            runs.bars += m.series.values().map(|v| v.len()).sum::<usize>();
            for (i, (s, _)) in runs.sweep.iter().enumerate() {
                runs.sweep_trades[i].extend(run_market(s, &m, &h.events));
            }
            runs.trades.extend(run_market(&runs.main, &m, &h.events));
            runs.symbols.push(m.symbol.clone());
            runs.busy += t0.elapsed();
        }
        Ok(runs)
    }
}

struct RequestVisitor;

impl<'de> Visitor<'de> for RequestVisitor {
    type Value = (Head, Runs);
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a backtest request object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(Head, Runs), A::Error> {
        let mut h = Head::default();
        let mut runs = None;
        while let Some(key) = map.next_key::<String>()? {
            if runs.is_some() && key != "markets" {
                return Err(de::Error::custom(format!("\"{key}\" must come before \"markets\"")));
            }
            match key.as_str() {
                "strategy" => h.strategy = map.next_value()?,
                "params" => h.params = map.next_value()?,
                "risk_pct" => h.risk_pct = map.next_value()?,
                "split_at" => h.split_at = map.next_value()?,
                "mc_runs" => h.mc_runs = map.next_value()?,
                "seed" => h.seed = map.next_value()?,
                "sweep" => h.sweep = map.next_value()?,
                "events" => h.events = map.next_value()?,
                "markets" => runs = Some(map.next_value_seed(MarketsSeed { head: &h })?),
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        let runs = runs.ok_or_else(|| de::Error::missing_field("markets"))?;
        Ok((h, runs))
    }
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
    // Parsed straight from stdin while the platform is still streaming candles; `busy` counts only the engine's own
    // work (building candles, running each market) plus the statistics, not the wait for input.
    let mut de = serde_json::Deserializer::from_reader(std::io::BufReader::with_capacity(1 << 20, std::io::stdin().lock()));
    let (h, mut runs) = (&mut de)
        .deserialize_map(RequestVisitor)
        .and_then(|v| de.end().map(|_| v))
        .unwrap_or_else(|e| fail(&format!("bad request: {e}")));
    let t0 = Instant::now();
    let nbars = runs.bars;
    let sweep = h.sweep.is_some().then(|| {
        runs.sweep
            .iter()
            .zip(runs.sweep_trades.iter_mut())
            .map(|((_, echo), t)| {
                t.sort_by_key(|t| (t.t_exit, t.t_entry));
                SweepRow { params: echo.clone(), stats: stats::stats(t, h.risk_pct) }
            })
            .collect::<Vec<_>>()
    });
    let mut trades = std::mem::take(&mut runs.trades);
    trades.sort_by_key(|t| (t.t_exit, t.t_entry));
    let mut by_symbol = BTreeMap::new();
    for sym in &runs.symbols {
        let ts: Vec<Trade> = trades.iter().filter(|t| &t.symbol == sym).cloned().collect();
        by_symbol.insert(sym.clone(), stats::stats(&ts, h.risk_pct));
    }
    let (ins, outs) = match h.split_at {
        Some(s) => {
            let a: Vec<Trade> = trades.iter().filter(|t| t.t_entry < s).cloned().collect();
            let b: Vec<Trade> = trades.iter().filter(|t| t.t_entry >= s).cloned().collect();
            (Some(stats::stats(&a, h.risk_pct)), Some(stats::stats(&b, h.risk_pct)))
        }
        None => (None, None),
    };
    let mut resp = Response {
        engine: concat!("nova-bt ", env!("CARGO_PKG_VERSION")),
        strategy: h.strategy.clone(),
        params: runs.echo.clone(),
        risk_pct: h.risk_pct,
        elapsed_ms: 0.0,
        bars: nbars,
        summary: stats::stats(&trades, h.risk_pct),
        by_symbol,
        in_sample: ins,
        out_sample: outs,
        split_at: h.split_at,
        monthly: stats::monthly(&trades, h.risk_pct),
        equity: stats::equity(&trades, h.risk_pct, 1500),
        monte_carlo: stats::monte_carlo(&trades, h.risk_pct, h.mc_runs, h.seed),
        trades,
        sweep,
    };
    resp.elapsed_ms = (runs.busy + t0.elapsed()).as_secs_f64() * 1000.0;
    let out = serde_json::to_string(&resp).expect("serialise");
    let mut so = std::io::stdout().lock();
    let _ = so.write_all(out.as_bytes());
    let _ = so.flush();
}
