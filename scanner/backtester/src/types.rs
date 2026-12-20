use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// One candle: open time `t` and end time `e` (unix seconds).
#[derive(Clone, Copy, Debug)]
pub struct Bar {
    pub t: i64,
    pub e: i64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    pub v: f64,
}

pub fn tf_seconds(tf: &str) -> i64 {
    match tf {
        "m1" => 60,
        "m5" => 300,
        "m15" => 900,
        "m30" => 1800,
        "h1" => 3600,
        "h4" => 14400,
        "d1" => 86400,
        "w1" => 604800,
        _ => 3600,
    }
}

#[derive(Deserialize)]
pub struct Market {
    pub symbol: String,
    #[serde(default)]
    pub spread: f64,
    #[serde(default)]
    pub cost: f64,
    /// Single-timeframe strategies: [t, o, h, l, c, v] rows, oldest first, of timeframe `tf`.
    #[serde(default)]
    pub bars: Vec<[f64; 6]>,
    #[serde(default)]
    pub tf: Option<String>,
    /// Multi-timeframe strategies: timeframe name → rows.
    #[serde(default)]
    pub tfs: BTreeMap<String, Vec<[f64; 6]>>,
}

pub fn to_bars(rows: &[[f64; 6]], tf: &str) -> Vec<Bar> {
    let s = tf_seconds(tf);
    rows.iter().map(|r| Bar { t: r[0] as i64, e: r[0] as i64 + s, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }).collect()
}

impl Market {
    pub fn candles(&self) -> Vec<Bar> {
        to_bars(&self.bars, self.tf.as_deref().unwrap_or("h1"))
    }
    pub fn series(&self, tf: &str) -> Vec<Bar> {
        self.tfs.get(tf).map(|r| to_bars(r, tf)).unwrap_or_default()
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Trade {
    pub symbol: String,
    pub dir: String,
    pub t_setup: i64,
    pub t_entry: i64,
    pub t_exit: i64,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub exit: f64,
    pub r: f64,
    pub outcome: String,
    pub range_low: f64,
    pub range_high: f64,
    pub fvg: Option<[f64; 2]>,
    /// strategy-specific evidence for charts and analysis (ifvg)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ev: Option<serde_json::Value>,
    #[serde(skip)]
    pub i_entry: usize,
    #[serde(skip)]
    pub i_exit: usize,
}
