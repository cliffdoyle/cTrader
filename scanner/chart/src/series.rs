//! Chart styles, price-scale modes, extra line series and the panes under the main chart.

use crate::chart::Bar;
use crate::theme::Rgba;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    Candles,
    Hollow,
    Bars,
    Line,
    Area,
    Baseline,
    HeikinAshi,
}

impl Style {
    pub fn from_u32(v: u32) -> Style {
        match v {
            1 => Style::Hollow,
            2 => Style::Bars,
            3 => Style::Line,
            4 => Style::Area,
            5 => Style::Baseline,
            6 => Style::HeikinAshi,
            _ => Style::Candles,
        }
    }
    /// Line-type styles scale and read on the close only.
    pub fn close_only(self) -> bool {
        matches!(self, Style::Line | Style::Area | Style::Baseline)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScaleMode {
    Normal,
    Log,
    /// Percent change from the close of the first visible bar.
    Percent,
}

impl ScaleMode {
    pub fn from_u32(v: u32) -> ScaleMode {
        match v {
            1 => ScaleMode::Log,
            2 => ScaleMode::Percent,
            _ => ScaleMode::Normal,
        }
    }
}

/// A line drawn through per-bar values (an EMA, an RSI); `values[i]` belongs to bar `i`, NaN = no value.
#[derive(Clone, Debug)]
pub struct Series {
    pub values: Vec<f64>,
    pub color: Rgba,
    pub width: f32,
}

#[derive(Clone, Debug)]
pub enum PaneKind {
    /// The bars' volume as a histogram coloured by candle direction.
    Volume,
    /// Line series on their own scale (oscillators); `levels` are dotted guide lines (e.g. 30 / 70).
    Lines { lines: Vec<Series>, levels: Vec<f64> },
}

/// A pane under the main chart, sharing its time axis; `height` in CSS px.
#[derive(Clone, Debug)]
pub struct Pane {
    pub kind: PaneKind,
    pub height: f32,
    pub lo: f64,
    pub hi: f64,
}

impl Pane {
    pub fn new(kind: PaneKind, height: f32) -> Pane {
        Pane { kind, height, lo: 0.0, hi: 1.0 }
    }
}

/// Heikin Ashi candles: close = OHLC average, open = midpoint of the previous HA candle's body.
pub fn heikin_ashi(bars: &[Bar]) -> Vec<Bar> {
    let mut out: Vec<Bar> = Vec::with_capacity(bars.len());
    for (i, b) in bars.iter().enumerate() {
        let c = (b.o + b.h + b.l + b.c) / 4.0;
        let o = if i == 0 { (b.o + b.c) / 2.0 } else { (out[i - 1].o + out[i - 1].c) / 2.0 };
        out.push(Bar { t: b.t, o, h: b.h.max(o).max(c), l: b.l.min(o).min(c), c, v: b.v });
    }
    out
}

/// 1234 → "1.23K", 2_500_000 → "2.5M".
pub fn fmt_compact(v: f64) -> String {
    let a = v.abs();
    let (x, s) = if a >= 1e9 { (v / 1e9, "B") } else if a >= 1e6 { (v / 1e6, "M") } else if a >= 1e3 { (v / 1e3, "K") } else { (v, "") };
    let digits = if x.abs() >= 100.0 || s.is_empty() && x.fract() == 0.0 { 0 } else if x.abs() >= 10.0 { 1 } else { 2 };
    format!("{:.*}{s}", digits, x)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heikin_ashi_averages_and_chains_the_body() {
        let bars = [Bar { t: 0, o: 10.0, h: 14.0, l: 9.0, c: 13.0, v: 1.0 }, Bar { t: 60, o: 13.0, h: 15.0, l: 12.0, c: 12.0, v: 1.0 }];
        let ha = heikin_ashi(&bars);
        assert_eq!((ha[0].o, ha[0].c), (11.5, 11.5));
        assert_eq!((ha[1].o, ha[1].c), (11.5, 13.0)); // open = previous HA body midpoint, close = (13+15+12+12)/4
        assert_eq!((ha[1].h, ha[1].l), (15.0, 11.5));
        assert_eq!(fmt_compact(1234.0), "1.23K");
        assert_eq!(fmt_compact(2_500_000.0), "2.50M");
        assert_eq!(fmt_compact(950.0), "950");
    }
}
