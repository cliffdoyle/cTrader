//! JSON forms of overlays, line series and panes — shared by `nova-shot` (server screenshots) and the browser
//! (`nc_set_layers`). Colours are "#rrggbb" or "#rrggbbaa".

use serde::Deserialize;

use crate::chart::drawings::{DrawState, Drawing, FibLevel, FibStyle, Kind, LabelH, LabelV, Pt};
use crate::chart::ict::Ict;
use crate::chart::sessions::Sessions;
use crate::chart::{Chart, Overlay};
use crate::series::{Pane, PaneKind, Series};
use crate::theme::{rgb, Rgba};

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

/// A saved drawing as the terminal stores it (`components/chart/drawings.ts` → `Drawing`).
#[derive(Deserialize)]
pub struct DrawJson {
    #[serde(default)]
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub pts: Vec<PtJson>,
    pub color: Option<String>,
    pub text: Option<String>,
    pub width: Option<f32>,
    pub dash: Option<u8>,
    pub fill: Option<f32>,
    pub ext: Option<u8>,
    pub size: Option<f32>,
    pub levels: Option<Vec<f64>>,
    pub fib: Option<FibJson>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub locked: bool,
}

/// TradingView-style Fib settings (`FibStyle` in `components/chart/drawings.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FibJson {
    #[serde(default)]
    pub levels: Vec<FibLevelJson>,
    #[serde(default = "yes")]
    pub one: bool,
    pub trend: Option<FibTrendJson>,
    pub width: Option<f32>,
    pub dash: Option<u8>,
    #[serde(default)]
    pub reverse: bool,
    #[serde(default)]
    pub bg: bool,
    pub bg_alpha: Option<f32>,
    pub label_h: Option<String>,
    pub label_v: Option<String>,
    #[serde(default = "yes")]
    pub prices: bool,
    #[serde(default = "yes")]
    pub values: bool,
    #[serde(default)]
    pub percent: bool,
    pub size: Option<f32>,
    #[serde(default = "yes")]
    pub profile: bool,
    #[serde(default = "yes")]
    pub ote: bool,
}

#[derive(Deserialize)]
pub struct FibLevelJson {
    pub v: f64,
    #[serde(default = "yes")]
    pub on: bool,
    pub color: Option<String>,
}

#[derive(Deserialize)]
pub struct FibTrendJson {
    #[serde(default = "yes")]
    pub on: bool,
    pub color: Option<String>,
    pub width: Option<f32>,
    pub dash: Option<u8>,
}

fn fib_style(j: FibJson, base: Rgba) -> FibStyle {
    let trend = j.trend.unwrap_or(FibTrendJson { on: true, color: None, width: None, dash: None });
    FibStyle {
        levels: j
            .levels
            .into_iter()
            .filter(|l| l.v.is_finite())
            .map(|l| FibLevel { v: l.v, on: l.on, color: l.color.as_deref().map(color).unwrap_or(base) })
            .collect(),
        one: j.one,
        trend: trend.on,
        trend_color: trend.color.as_deref().map(color),
        trend_width: trend.width.unwrap_or(1.0).clamp(0.5, 8.0),
        trend_dash: trend.dash.unwrap_or(1).min(2),
        width: j.width.unwrap_or(1.0).clamp(0.5, 8.0),
        dash: j.dash.unwrap_or(0).min(2),
        reverse: j.reverse,
        bg: j.bg,
        bg_alpha: j.bg_alpha.unwrap_or(0.15).clamp(0.0, 1.0),
        label_h: match j.label_h.as_deref() {
            Some("left") => LabelH::Left,
            Some("center") => LabelH::Center,
            Some("right") => LabelH::Right,
            _ => LabelH::Inside,
        },
        label_v: match j.label_v.as_deref() {
            Some("middle") => LabelV::Middle,
            Some("bottom") => LabelV::Bottom,
            _ => LabelV::Top,
        },
        prices: j.prices,
        values: j.values,
        percent: j.percent,
        size: j.size.unwrap_or(10.5),
        profile: j.profile,
        ote: j.ote,
    }
}

#[derive(Deserialize)]
pub struct PtJson {
    pub t: f64,
    pub p: f64,
}

/// What `nc_set_drawings` receives: drawings in z-order, selected ids, hovered id, pip size and distance unit.
#[derive(Deserialize, Default)]
pub struct DrawStateJson {
    #[serde(default)]
    pub items: Vec<serde_json::Value>,
    #[serde(default)]
    pub sel: Vec<String>,
    #[serde(default)]
    pub hover: Option<String>,
    #[serde(default)]
    pub pip: f64,
    #[serde(default)]
    pub unit: String,
}

/// One drawing; a malformed entry becomes a hidden placeholder so indices still match the browser's list.
pub fn drawing(v: serde_json::Value) -> Drawing {
    match serde_json::from_value::<DrawJson>(v) {
        Ok(j) => {
            let c = j.color.as_deref().map(color).unwrap_or(rgb(0xb0, 0x8d, 0x57));
            Drawing {
                id: j.id,
                kind: Kind::parse(&j.kind),
                pts: j.pts.into_iter().filter(|p| p.t.is_finite() && p.p.is_finite()).map(|p| Pt { t: p.t, p: p.p }).collect(),
                color: c,
                text: j.text.unwrap_or_default(),
                width: j.width.unwrap_or(1.5).clamp(0.5, 8.0),
                dash: j.dash.unwrap_or(0).min(2),
                fill: j.fill,
                ext: j.ext,
                size: j.size.unwrap_or(0.0),
                levels: j.levels.unwrap_or_default().into_iter().filter(|v| v.is_finite()).collect(),
                fib: j.fib.map(|f| fib_style(f, c)),
                hidden: j.hidden,
                locked: j.locked,
            }
        }
        Err(_) => Drawing { hidden: true, ..Drawing::new(Kind::Other, Vec::new(), rgb(0, 0, 0)) },
    }
}

pub fn drawings_state(s: DrawStateJson) -> DrawState {
    DrawState { items: s.items.into_iter().map(drawing).collect(), sel: s.sel, hover: s.hover, pip: s.pip, unit: s.unit }
}

pub fn set_drawings_json(chart: &mut Chart, json: &str) -> Result<(), String> {
    let s: DrawStateJson = serde_json::from_str(json).map_err(|e| e.to_string())?;
    chart.drawings = drawings_state(s);
    Ok(())
}

/// ICT overlay switches (`chart::ict::Ict`); missing fields keep their defaults.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IctJson {
    #[serde(default)]
    pub fvg: bool,
    #[serde(default)]
    pub fvg_htf: Vec<i64>,
    #[serde(default)]
    pub ifvg: bool,
    #[serde(default)]
    pub filled: bool,
    pub fvg_max: Option<usize>,
    pub fvg_min_atr: Option<f64>,
    #[serde(default)]
    pub swings: bool,
    pub swing_n: Option<usize>,
    #[serde(default)]
    pub structure: bool,
    #[serde(default)]
    pub pd: bool,
    #[serde(default)]
    pub pw: bool,
    #[serde(default)]
    pub eq: bool,
    #[serde(default)]
    pub opens: bool,
}

pub fn ict(j: IctJson) -> Ict {
    let d = Ict::default();
    Ict {
        fvg: j.fvg, fvg_htf: j.fvg_htf, ifvg: j.ifvg, filled: j.filled, fvg_max: j.fvg_max.unwrap_or(d.fvg_max).clamp(1, 50),
        fvg_min_atr: j.fvg_min_atr.unwrap_or(d.fvg_min_atr).max(0.0), swings: j.swings, swing_n: j.swing_n.unwrap_or(d.swing_n).clamp(1, 10),
        structure: j.structure, pd: j.pd, pw: j.pw, eq: j.eq, opens: j.opens,
    }
}

pub fn set_ict_json(chart: &mut Chart, json: &str) -> Result<(), String> {
    let j: IctJson = serde_json::from_str(json).map_err(|e| e.to_string())?;
    chart.set_ict(ict(j));
    Ok(())
}

/// One session window: on/off and New York "HH:MM" start / end.
#[derive(Deserialize)]
pub struct WindowJson {
    #[serde(default = "yes")]
    pub on: bool,
    pub start: String,
    pub end: String,
}

/// Session boxes (`chart::sessions::Sessions`): windows in the order Asia, London, NY AM, NY PM.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsJson {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub wins: Vec<WindowJson>,
    pub days: Option<usize>,
    #[serde(default)]
    pub hist_days: i64,
    #[serde(default = "yes")]
    pub shade: bool,
}

/// "HH:MM" (or "HHMM") → minutes after midnight.
fn minutes(s: &str) -> Option<i64> {
    let d: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    (d.len() == 4).then(|| d[..2].parse::<i64>().ok().zip(d[2..].parse::<i64>().ok())).flatten().filter(|(h, m)| *h < 24 && *m < 60).map(|(h, m)| h * 60 + m)
}

pub fn sessions(j: SessionsJson) -> Sessions {
    let mut s = Sessions { on: j.on, days: j.days.unwrap_or(1).clamp(1, 60), hist_days: j.hist_days.clamp(0, 400), shade: j.shade, ..Sessions::default() };
    for (w, x) in s.wins.iter_mut().zip(j.wins) {
        w.on = x.on;
        if let (Some(a), Some(b)) = (minutes(&x.start), minutes(&x.end)) {
            (w.start, w.end) = (a, b);
        }
    }
    s
}

pub fn set_sessions_json(chart: &mut Chart, json: &str) -> Result<(), String> {
    let j: SessionsJson = serde_json::from_str(json).map_err(|e| e.to_string())?;
    chart.set_sessions(sessions(j));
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

    #[test]
    fn drawings_json_keeps_indices_and_reads_classic_drawings() {
        let mut c = Chart::new(800.0, 500.0, 1.0);
        // a classic drawing (no style fields), a styled one, a malformed one and an unknown kind
        let json = r##"{"items":[{"id":"a","kind":"trend","pts":[{"t":1797292800,"p":21000},{"t":1797296400,"p":21050}],"color":"#4a7fb0"},
            {"id":"b","kind":"rect","pts":[{"t":1,"p":2},{"t":3,"p":4}],"color":"#d0584d80","width":3,"dash":1,"fill":0.3,"locked":true},
            {"id":"c","kind":"fib","pts":"oops"},{"id":"d","kind":"pitchfork","pts":[]}],
            "sel":["b"],"hover":"a","pip":0.0001,"unit":"pips"}"##;
        set_drawings_json(&mut c, json).unwrap();
        let d = &c.drawings;
        assert_eq!(d.items.len(), 4);
        assert_eq!((d.items[0].kind, d.items[0].width, d.items[0].dash, d.items[0].pts.len()), (Kind::Trend, 1.5, 0, 2));
        assert_eq!((d.items[1].color.a, d.items[1].width, d.items[1].fill, d.items[1].locked), (0x80, 3.0, Some(0.3), true));
        assert!(d.items[2].hidden && d.items[2].kind == Kind::Other);
        assert_eq!(d.items[3].kind, Kind::Other);
        assert_eq!((d.sel.clone(), d.hover.as_deref(), d.unit.as_str()), (vec!["b".to_string()], Some("a"), "pips"));
        assert!(set_drawings_json(&mut c, "[").is_err());
        // TradingView-style Fib settings
        let json = r##"{"items":[{"id":"f","kind":"fib","pts":[{"t":1,"p":2},{"t":3,"p":4}],"color":"#b08d57",
            "fib":{"levels":[{"v":0,"on":true,"color":"#787b86"},{"v":0.618,"on":false}],"one":false,"trend":{"on":false},
            "reverse":true,"bg":true,"bgAlpha":0.2,"labelH":"right","labelV":"middle","percent":true,"profile":false}}]}"##;
        set_drawings_json(&mut c, json).unwrap();
        let f = c.drawings.items[0].fib.clone().unwrap();
        assert_eq!((f.levels.len(), f.levels[1].on, f.levels[1].color, f.one, f.trend), (2, false, color("#b08d57"), false, false));
        assert_eq!((f.reverse, f.bg, f.bg_alpha, f.label_h, f.label_v, f.percent, f.prices, f.profile), (true, true, 0.2, LabelH::Right, LabelV::Middle, true, true, false));
    }

    #[test]
    fn sessions_json_reads_times_and_keeps_defaults_for_bad_ones() {
        let j: SessionsJson = serde_json::from_str(r#"{"on":true,"wins":[{"on":true,"start":"20:00","end":"02:00"},
            {"on":false,"start":"0200","end":"0500"},{"start":"7:3","end":"11:30"}],"days":5,"histDays":92}"#).unwrap();
        let s = sessions(j);
        assert!(s.on && s.shade && s.days == 5 && s.hist_days == 92);
        assert_eq!((s.wins[0].start, s.wins[0].end, s.wins[1].on), (1200, 120, false));
        assert_eq!((s.wins[2].start, s.wins[2].end), (450, 690)); // "7:3" is not a time: the NY AM default stays
        assert!(s.wins[3].on); // not sent: default
    }
}
