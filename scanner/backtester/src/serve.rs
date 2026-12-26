//! `nova-bt --serve`: the live IFVG engine behind the platform's alerts and automation. It keeps every market's
//! candles in memory and answers JSON lines on stdin with one JSON line on stdout:
//!
//! `{"op":"config","params":{…ifvg params…},"events":[t,…],"markets":{"NAS100":{"spread":…,"cost":…},…}}`
//! `{"op":"bars","symbol":"NAS100","tf":"m5","rows":[[t,o,h,l,c,v],…]}`   history / refresh (merged by open time)
//! `{"op":"m1","symbol":"NAS100","bar":[t,o,h,l,c,v]}`                    a closed live minute; also folded into 5m/1H
//! `{"op":"scan","symbols":["NAS100",…],"now":t,"since":t}`               per market: `status` (window, levels, bias /
//!     tap / sweep per side) + `trades` (the playbook's trades from `since`, a running one has outcome "open")
//!
//! Only closed candles (end ≤ now) are read, exactly as the backtest reads history.

use crate::ifvg;
use crate::types::{tf_seconds, Bar};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::time::Instant;

/// Candles kept per timeframe (enough for every look-back the playbook uses).
// m5: 30 days (≈ 8,640 candles of a 24 h market) so a 4H FVG up to 20 days old (zone_age_days) still has its whole
// touch history
const KEEP: [(&str, usize); 5] = [("d1", 400), ("h4", 600), ("h1", 1200), ("m5", 9000), ("m1", 6000)];

#[derive(Default)]
struct Market {
    spread: f64,
    cost: f64,
    series: HashMap<String, Vec<Bar>>,
}

fn keep(tf: &str) -> usize {
    KEEP.iter().find(|k| k.0 == tf).map_or(5000, |k| k.1)
}

/// Inserts `b` and drops any stored candle of the series overlapping it (a broker candle after a DST change, or a
/// re-read one), keeping the series sorted by open time.
fn replace(v: &mut Vec<Bar>, b: Bar) {
    v.retain(|x| x.t == b.t || x.e <= b.t || x.t >= b.e);
    upsert(v, b);
}

/// Inserts or replaces the candle opening at `b.t` (series stay sorted by open time).
fn upsert(v: &mut Vec<Bar>, b: Bar) {
    match v.last() {
        None => v.push(b),
        Some(l) if l.t < b.t => v.push(b),
        _ => {
            let i = v.partition_point(|x| x.t < b.t);
            if i < v.len() && v[i].t == b.t {
                v[i] = b;
            } else {
                v.insert(i, b);
            }
        }
    }
}

fn trim(v: &mut Vec<Bar>, n: usize) {
    if v.len() > n + n / 10 {
        v.drain(..v.len() - n);
    }
}

fn row(r: &Value, secs: i64) -> Option<Bar> {
    let a = r.as_array()?;
    let f = |i: usize| a.get(i).and_then(|x| x.as_f64());
    let t = f(0)? as i64;
    Some(Bar { t, e: t + secs, o: f(1)?, h: f(2)?, l: f(3)?, c: f(4)?, v: f(5).unwrap_or(0.0) })
}

/// Rebuilds the 5m, 1H, 4H and daily candles holding minute `t` from the 1m series. 5m/1H are UTC-aligned; daily and
/// 4H follow the broker's server time (Pepperstone: the day opens 17:00 New York, 4H at 17/21/01/05/09/13 NY), computed
/// in New York time so a DST change never shifts them. Only when the 1m history covers the bucket's start, so a partial
/// bucket never replaces a full candle.
fn fold(m: &mut Market, t: i64) {
    for (tf, secs) in [("m5", 300), ("h1", 3600), ("h4", 14400), ("d1", 86400)] {
        let s = match tf {
            "m5" | "h1" => t.div_euclid(secs) * secs,
            _ => {
                let ds = ifvg::day_start(t);
                ds + (t - ds).div_euclid(secs.min(86400)) * secs
            }
        };
        let e = if tf == "m5" || tf == "h1" { s + secs } else { (s + secs).min(ifvg::day_start(s + 86400 + 7200)) };
        let Some(m1) = m.series.get("m1") else { return };
        if m1.first().map_or(true, |b| b.t > s) {
            continue;
        }
        let (a, b) = (m1.partition_point(|x| x.t < s), m1.partition_point(|x| x.t < e));
        if a == b {
            continue;
        }
        let w = &m1[a..b];
        let agg = Bar {
            t: s,
            e,
            o: w[0].o,
            h: w.iter().fold(f64::NEG_INFINITY, |x, b| x.max(b.h)),
            l: w.iter().fold(f64::INFINITY, |x, b| x.min(b.l)),
            c: w[w.len() - 1].c,
            v: w.iter().map(|b| b.v).sum(),
        };
        let v = m.series.entry(tf.into()).or_default();
        upsert(v, agg);
        trim(v, keep(tf));
    }
}

struct Engine {
    params: ifvg::Params,
    events: Vec<i64>,
    markets: HashMap<String, Market>,
}

impl Engine {
    fn handle(&mut self, req: &Value) -> Value {
        match req["op"].as_str().unwrap_or("") {
            "config" => {
                let mut p: ifvg::Params = match serde_json::from_value(req["params"].clone()) {
                    Ok(p) => p,
                    Err(e) => return json!({"op": "error", "error": format!("bad params: {e}")}),
                };
                p.live = true;
                self.params = p;
                self.events = req["events"].as_array().map(|a| a.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default();
                if let Some(ms) = req["markets"].as_object() {
                    for (sym, cfg) in ms {
                        let m = self.markets.entry(sym.clone()).or_default();
                        m.spread = cfg["spread"].as_f64().unwrap_or(0.0);
                        m.cost = cfg["cost"].as_f64().unwrap_or(0.0);
                    }
                }
                json!({"op": "ok", "markets": self.markets.len()})
            }
            "bars" => {
                let (Some(sym), Some(tf)) = (req["symbol"].as_str(), req["tf"].as_str()) else {
                    return json!({"op": "error", "error": "bars needs symbol and tf"});
                };
                let secs = tf_seconds(tf);
                let m = self.markets.entry(sym.into()).or_default();
                let v = m.series.entry(tf.into()).or_default();
                for r in req["rows"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
                    if let Some(b) = row(r, secs) {
                        if tf == "h4" || tf == "d1" {
                            replace(v, b); // server-time candles: drop folded ones a DST change left one hour off
                        } else {
                            upsert(v, b);
                        }
                    }
                }
                trim(v, keep(tf));
                json!({"op": "ok", "symbol": sym, "tf": tf, "n": v.len()})
            }
            "m1" => {
                let Some(sym) = req["symbol"].as_str() else { return json!({"op": "error", "error": "m1 needs symbol"}) };
                let Some(b) = row(&req["bar"], 60) else { return json!({"op": "error", "error": "bad bar"}) };
                let m = self.markets.entry(sym.into()).or_default();
                let v = m.series.entry("m1".into()).or_default();
                upsert(v, b);
                trim(v, keep("m1"));
                fold(m, b.t);
                json!({"op": "ok", "symbol": sym, "t": b.t})
            }
            "scan" => {
                let t0 = Instant::now();
                let now = req["now"].as_i64().unwrap_or(0);
                let since = req["since"].as_i64().unwrap_or(now - 2 * 86400);
                let syms: Vec<String> = match req["symbols"].as_array() {
                    Some(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
                    None => self.markets.keys().cloned().collect(),
                };
                let mut out = serde_json::Map::new();
                for sym in syms {
                    let Some(m) = self.markets.get(&sym) else { continue };
                    let closed = |tf: &str| -> &[Bar] {
                        m.series.get(tf).map(|v| &v[..v.partition_point(|b| b.e <= now)]).unwrap_or(&[])
                    };
                    let (d1, h4, h1, m5, m1) = (closed("d1"), closed("h4"), closed("h1"), closed("m5"), closed("m1"));
                    let trades: Vec<_> = ifvg::run(d1, h4, h1, m5, m1, &self.params, m.spread, m.cost, &sym, &self.events)
                        .into_iter()
                        .filter(|t| t.t_entry >= since || t.outcome == "open")
                        .collect();
                    let status = ifvg::status(d1, h4, h1, m5, m1, &self.params, now);
                    out.insert(sym, json!({"status": status, "trades": trades,
                                           "bars": {"m1": m1.last().map(|b| b.t), "m5": m5.last().map(|b| b.t), "n_m5": m5.len()}}));
                }
                json!({"op": "scan", "now": now, "ms": t0.elapsed().as_secs_f64() * 1000.0, "markets": out})
            }
            other => json!({"op": "error", "error": format!("unknown op {other:?}")}),
        }
    }
}

pub fn run() {
    let mut eng = Engine { params: ifvg::Params { live: true, ..Default::default() }, events: Vec::new(), markets: HashMap::new() };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(&line) {
            Ok(req) => eng.handle(&req),
            Err(e) => json!({"op": "error", "error": format!("bad json: {e}")}),
        };
        if writeln!(out, "{resp}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn eng() -> Engine {
        Engine { params: ifvg::Params::default(), events: Vec::new(), markets: HashMap::new() }
    }

    #[test]
    fn minutes_fold_into_5m_and_1h_and_rows_merge_by_open_time() {
        let mut e = eng();
        e.handle(&json!({"op": "bars", "symbol": "X", "tf": "m1", "rows": [[3600, 1, 2, 0.5, 1.5, 1], [3660, 1.5, 3, 1, 2, 1]]}));
        e.handle(&json!({"op": "m1", "symbol": "X", "bar": [3720, 2, 2.5, 0.2, 2.2, 1]}));
        e.handle(&json!({"op": "m1", "symbol": "X", "bar": [3660, 1.5, 3.5, 1, 2, 1]})); // a revised minute replaces the old one
        let m = &e.markets["X"];
        assert_eq!(m.series["m1"].len(), 3);
        let m5 = m.series["m5"][0];
        assert_eq!((m5.t, m5.o, m5.h, m5.l, m5.c, m5.v), (3600, 1.0, 3.5, 0.2, 2.2, 3.0));
        assert_eq!(m.series["h1"][0].h, 3.5);
        // 4H follows the broker's day (17:00 New York): in winter the buckets open 22:00, 02:00 … UTC
        let mut e = eng();
        e.handle(&json!({"op": "bars", "symbol": "Z", "tf": "m1", "rows": [[93600, 5, 6, 4, 5, 1]]}));  // 2 Jan 1970 02:00 UTC
        e.handle(&json!({"op": "m1", "symbol": "Z", "bar": [93660, 5, 9, 3, 7, 1]}));
        let h4 = e.markets["Z"].series["h4"][0];
        assert_eq!((h4.t, h4.e, h4.h, h4.l, h4.c), (93600, 108000, 9.0, 3.0, 7.0));
        // in summer the daily candle opens 21:00 UTC (17:00 EDT); a broker candle replaces any folded one it overlaps
        let ds = ifvg::day_start(1_782_950_400); // 2026-07-02 00:00 UTC
        assert_eq!(ds.rem_euclid(86400), 21 * 3600);
        let mut e = eng();
        e.handle(&json!({"op": "bars", "symbol": "S", "tf": "m1", "rows": [[ds, 1, 2, 0.5, 1, 1]]}));
        e.handle(&json!({"op": "m1", "symbol": "S", "bar": [ds + 60, 1, 3, 1, 2, 1]}));
        assert_eq!(e.markets["S"].series["d1"][0].t, ds);
        e.handle(&json!({"op": "bars", "symbol": "S", "tf": "d1", "rows": [[ds - 3600, 1, 4, 0.1, 2, 9]]})); // one hour off
        let d1 = &e.markets["S"].series["d1"];
        assert_eq!((d1.len(), d1[0].t), (1, ds - 3600));
        // a minute in a bucket the 1m history does not start before is not folded (the broker's candle stays)
        let mut e = eng();
        e.handle(&json!({"op": "m1", "symbol": "Y", "bar": [3720, 1, 1, 1, 1, 1]}));
        assert!(!e.markets["Y"].series.contains_key("h1"));
    }

    #[test]
    fn scan_reads_closed_candles_only_and_reports_errors() {
        let mut e = eng();
        assert_eq!(e.handle(&json!({"op": "nope"}))["op"], "error");
        e.handle(&json!({"op": "bars", "symbol": "X", "tf": "m5", "rows": [[0, 1, 1, 1, 1, 1], [300, 1, 1, 1, 1, 1]]}));
        let r = e.handle(&json!({"op": "scan", "symbols": ["X", "missing"], "now": 300}));
        assert_eq!(r["markets"]["X"]["bars"]["m5"], 0); // the candle opening at 300 has not closed at 300
        assert!(r["markets"].get("missing").is_none());
    }
}
