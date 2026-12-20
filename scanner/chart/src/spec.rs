//! JSON forms of overlays, line series and panes — shared by `nova-shot` (server screenshots) and the browser
//! (`nc_set_layers`). Colours are "#rrggbb" or "#rrggbbaa".

use serde::Deserialize;

use crate::chart::{Chart, Overlay};
use crate::series::{Pane, PaneKind, Series};
use crate::theme::Rgba;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Ov {
    Band { t0: i64, t1: i64, fill: String, #[serde(default)] label: Option<String> },
    Rect {
        t0: i64, t1: i64, p0: f64, p1: f64, fill: String, #[serde(default)] stroke: Option<String>,
        #[serde(default)] label: Option<String>, #[serde(default = "yes")] fit: bool,
    },
    Hline {
        p: f64, #[serde(default)] t0: Option<i64>, #[serde(default)] t1: Option<i64>, color: String, #[serde(default)] dash: bool,
        #[serde(default = "one")] width: f32, #[serde(default)] label: Option<String>, #[serde(default)] tag: bool,
        #[serde(default = "yes")] fit: bool,
    },
    Line { t0: i64, p0: f64, t1: i64, p1: f64, color: String, #[serde(default = "onehalf")] width: f32, #[serde(default)] dash: bool },
    Marker { t: i64, p: f64, text: String, color: String, #[serde(default)] below: bool },
}

/// Per-bar values (null = none) drawn as a line.
#[derive(Deserialize)]
pub struct LineSpec {
    pub values: Vec<Option<f64>>,
    pub color: String,
    #[serde(default = "onehalf")]
    pub width: f32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PaneSpec {
    Volume { #[serde(default = "pane_h")] height: f32 },
    Lines { #[serde(default = "pane_h")] height: f32, #[serde(default)] lines: Vec<LineSpec>, #[serde(default)] levels: Vec<f64> },
}

/// Everything drawn on top of the bars, replaced as a whole.
#[derive(Deserialize, Default)]
pub struct Layers {
    #[serde(default)]
    pub overlays: Vec<Ov>,
    #[serde(default)]
    pub lines: Vec<LineSpec>,
    #[serde(default)]
    pub panes: Vec<PaneSpec>,
}

fn yes() -> bool {
    true
}
fn one() -> f32 {
    1.0
}
fn onehalf() -> f32 {
    1.5
}
fn pane_h() -> f32 {
    96.0
}

pub fn color(s: &str) -> Rgba {
    let h = s.trim_start_matches('#');
    let byte = |i: usize| u8::from_str_radix(h.get(i..i + 2).unwrap_or("ff"), 16).unwrap_or(255);
    Rgba { r: byte(0), g: byte(2), b: byte(4), a: if h.len() >= 8 { byte(6) } else { 255 } }
}

pub fn overlay(o: Ov) -> Overlay {
    match o {
        Ov::Band { t0, t1, fill, label } => Overlay::Band { t0, t1, fill: color(&fill), label },
        Ov::Rect { t0, t1, p0, p1, fill, stroke, label, fit } => {
            Overlay::Rect { t0, t1, p0, p1, fill: color(&fill), stroke: stroke.as_deref().map(color), label, fit }
        }
        Ov::Hline { p, t0, t1, color: c, dash, width, label, tag, fit } => {
            Overlay::HLine { p, t0, t1, color: color(&c), dash, width, label, tag, fit }
        }
        Ov::Line { t0, p0, t1, p1, color: c, width, dash } => Overlay::Line { t0, p0, t1, p1, color: color(&c), width, dash },
        Ov::Marker { t, p, text, color: c, below } => Overlay::Marker { t, p, text, color: color(&c), below },
    }
}

pub fn series(l: LineSpec) -> Series {
    Series { values: l.values.into_iter().map(|v| v.unwrap_or(f64::NAN)).collect(), color: color(&l.color), width: l.width }
}

pub fn pane(p: PaneSpec) -> Pane {
    match p {
        PaneSpec::Volume { height } => Pane::new(PaneKind::Volume, height),
        PaneSpec::Lines { height, lines, levels } => {
            Pane::new(PaneKind::Lines { lines: lines.into_iter().map(series).collect(), levels }, height)
        }
    }
}

/// Replaces the chart's overlays, main-chart lines and panes.
pub fn apply(chart: &mut Chart, layers: Layers) {
    chart.overlays = layers.overlays.into_iter().map(overlay).collect();
    chart.lines = layers.lines.into_iter().map(series).collect();
    chart.panes = layers.panes.into_iter().map(pane).collect();
}

pub fn apply_json(chart: &mut Chart, json: &str) -> Result<(), String> {
    let layers: Layers = serde_json::from_str(json).map_err(|e| e.to_string())?;
    apply(chart, layers);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layers_json_sets_overlays_lines_and_panes() {
        let mut c = Chart::new(800.0, 500.0, 1.0);
        let json = r##"{"overlays":[{"kind":"hline","p":101.5,"color":"#c9a23f","tag":true}],
            "lines":[{"values":[null,100.0,101.0],"color":"#4a7fb0"}],
            "panes":[{"kind":"volume","height":80},{"kind":"lines","lines":[{"values":[50,60,70],"color":"#8c6bc2"}],"levels":[30,70]}]}"##;
        apply_json(&mut c, json).unwrap();
        assert_eq!((c.overlays.len(), c.lines.len(), c.panes.len()), (1, 1, 2));
        assert!(c.lines[0].values[0].is_nan());
        assert_eq!((c.panes[0].height, c.panes[1].height), (80.0, 96.0));
        assert!(apply_json(&mut c, "{bad").is_err());
    }
}
