//! User drawings (phase 2): lines, rays, levels, shapes, Fibonacci tools, positions, ranges, text and callouts —
//! the JSON the terminal saves per user and symbol (`/api/v2/drawings/{sym}`, parsed in `spec.rs`).
//! Points are (unix time, price). A time maps to a bar position like the classic chart did: a bar's open time is its
//! centre, times between two bars are interpolated (weekends too), beyond the data they are extrapolated with the
//! timeframe — so drawings saved on the classic chart land on the same candles here.
//! This module renders, hit-tests and places the handles; the browser owns the interaction (`novaDrawings.ts`).

use tiny_skia::{FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Stroke, StrokeDash, Transform};

use super::{rect, Chart, AXIS_H, AXIS_W};
use crate::scale::fmt_price;
use crate::text::Weight;
use crate::theme::{rgb, Rgba};

/// Retracement levels of the classic chart: OTE band 0.618–0.79 with 0.75 highlighted.
pub const FIB_LEVELS: [f64; 8] = [0.0, 0.25, 0.5, 0.618, 0.705, 0.75, 0.79, 1.0];
/// Trend-based extension levels (× the A→B leg, measured from C).
pub const FIB_EXT_LEVELS: [f64; 7] = [0.0, 0.618, 1.0, 1.272, 1.618, 2.0, 2.618];
const GREEN: Rgba = rgb(47, 158, 110);
const RED: Rgba = rgb(208, 88, 77);
const BLUE: Rgba = rgb(74, 127, 176);
const HANDLE_R: f32 = 5.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Trend,
    Ray,
    Extended,
    Arrow,
    Hline,
    Hray,
    Vline,
    Rect,
    Ellipse,
    Channel,
    Fib,
    Fibext,
    Long,
    Short,
    Text,
    Callout,
    Path,
    Brush,
    Prange,
    Drange,
    Measure,
    /// Unknown or malformed (kept so indices match the browser's list; never drawn).
    Other,
}

impl Kind {
    pub fn parse(s: &str) -> Kind {
        use Kind::*;
        match s {
            "trend" => Trend,
            "ray" => Ray,
            "extended" => Extended,
            "arrow" => Arrow,
            "hline" => Hline,
            "hray" => Hray,
            "vline" => Vline,
            "rect" => Rect,
            "ellipse" => Ellipse,
            "channel" => Channel,
            "fib" => Fib,
            "fibext" => Fibext,
            "long" => Long,
            "short" => Short,
            "text" => Text,
            "callout" => Callout,
            "path" => Path,
            "brush" => Brush,
            "prange" => Prange,
            "drange" => Drange,
            "measure" => Measure,
            _ => Other,
        }
    }

    /// Points a drawing needs before it can be drawn (a position saved with two clicks gets its target added).
    pub fn min_pts(self) -> usize {
        use Kind::*;
        match self {
            Hline | Hray | Vline | Text => 1,
            Channel | Fibext => 3,
            Other => usize::MAX,
            _ => 2,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Pt {
    pub t: f64,
    pub p: f64,
}

#[derive(Clone, Debug)]
pub struct Drawing {
    pub id: String,
    pub kind: Kind,
    pub pts: Vec<Pt>,
    pub color: Rgba,
    pub text: String,
    /// Line width in CSS px.
    pub width: f32,
    /// 0 solid · 1 dashed · 2 dotted
    pub dash: u8,
    /// Fill opacity 0–1; None = the kind's default.
    pub fill: Option<f32>,
    /// Extend the line: 1 left · 2 right · 3 both; None = the kind's default (ray → right, extended → both).
    pub ext: Option<u8>,
    /// Font size in CSS px (0 = default).
    pub size: f32,
    /// Fibonacci levels (empty = default).
    pub levels: Vec<f64>,
    /// TradingView-style Fib settings; None = the classic look (one colour, OTE band, volume profile).
    pub fib: Option<FibStyle>,
    pub hidden: bool,
    pub locked: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FibLevel {
    pub v: f64,
    pub on: bool,
    pub color: Rgba,
}

/// Where level labels sit: `Inside` = just inside the left end above the line (classic look); the others follow
/// TradingView (left of the line start, centred, right of the line end).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LabelH {
    Inside,
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LabelV {
    Top,
    Middle,
    Bottom,
}

/// Settings of the Fib retracement / extension (TradingView's Style tab).
#[derive(Clone, Debug, PartialEq)]
pub struct FibStyle {
    pub levels: Vec<FibLevel>,
    /// Every level in the drawing's colour.
    pub one: bool,
    pub trend: bool,
    pub trend_color: Option<Rgba>,
    pub trend_width: f32,
    pub trend_dash: u8,
    /// Level lines.
    pub width: f32,
    pub dash: u8,
    pub reverse: bool,
    /// Fill between consecutive levels in the upper level's colour.
    pub bg: bool,
    pub bg_alpha: f32,
    pub label_h: LabelH,
    pub label_v: LabelV,
    pub prices: bool,
    pub values: bool,
    /// Level values as percents (61.8%).
    pub percent: bool,
    pub size: f32,
    /// Volume profile inside the retracement (Nova).
    pub profile: bool,
    /// OTE band 0.618–0.79 (Nova), drawn when the background is off.
    pub ote: bool,
}

impl Drawing {
    pub fn new(kind: Kind, pts: Vec<Pt>, color: Rgba) -> Self {
        Drawing {
            id: String::new(), kind, pts, color, text: String::new(), width: 1.5, dash: 0, fill: None, ext: None, size: 0.0,
            levels: Vec::new(), fib: None, hidden: false, locked: false,
        }
    }

    /// The Fib settings in force: the saved ones, or the classic look of drawings saved before them.
    pub fn fib_style(&self) -> FibStyle {
        if let Some(s) = &self.fib {
            return s.clone();
        }
        let fib = self.kind == Kind::Fib;
        FibStyle {
            levels: self.levels().into_iter().map(|v| FibLevel { v, on: true, color: self.color }).collect(),
            one: true, trend: true, trend_color: Some(alpha(self.color, 0.5)), trend_width: 1.0, trend_dash: 1,
            width: (self.width - 0.5).max(1.0), dash: self.dash, reverse: false, bg: false, bg_alpha: 0.15,
            label_h: LabelH::Inside, label_v: LabelV::Top, prices: true, values: true, percent: false, size: 10.5,
            profile: fib, ote: fib,
        }
    }

    fn ext_flags(&self) -> (bool, bool) {
        let e = self.ext.unwrap_or(match self.kind {
            Kind::Ray => 2,
            Kind::Extended => 3,
            _ => 0,
        });
        (e & 1 != 0, e & 2 != 0)
    }

    fn fill_alpha(&self) -> f32 {
        let dflt = match self.kind {
            Kind::Rect | Kind::Ellipse | Kind::Prange | Kind::Drange | Kind::Measure => 0.14,
            Kind::Channel => 0.10,
            Kind::Callout => 0.92,
            _ => 0.0,
        };
        self.fill.unwrap_or(dflt).clamp(0.0, 1.0)
    }

    fn font(&self) -> f32 {
        if self.size > 0.0 { self.size.clamp(8.0, 48.0) } else if self.kind == Kind::Callout { 12.5 } else { 13.0 }
    }

    fn lines(&self) -> Vec<&str> {
        let t = if self.text.trim().is_empty() { "Text" } else { self.text.as_str() };
        t.lines().collect()
    }

    fn levels(&self) -> Vec<f64> {
        if !self.levels.is_empty() {
            self.levels.clone()
        } else if self.kind == Kind::Fibext {
            FIB_EXT_LEVELS.to_vec()
        } else {
            FIB_LEVELS.to_vec()
        }
    }
}

/// What the browser sends: the drawings in z-order (last on top), the selected ids, the hovered id and the
/// symbol's pip size and distance unit (position and range labels).
#[derive(Clone, Debug, Default)]
pub struct DrawState {
    pub items: Vec<Drawing>,
    pub sel: Vec<String>,
    pub hover: Option<String>,
    pub pip: f64,
    pub unit: String,
}

fn alpha(c: Rgba, a: f32) -> Rgba {
    Rgba { a: (a.clamp(0.0, 1.0) * 255.0).round() as u8, ..c }
}

/// Readable text colour on `bg`.
fn contrast(bg: Rgba) -> Rgba {
    let lum = 0.299 * bg.r as f32 + 0.587 * bg.g as f32 + 0.114 * bg.b as f32;
    if lum > 165.0 { rgb(0x16, 0x16, 0x14) } else { rgb(255, 255, 255) }
}

fn seg_dist(x: f32, y: f32, a: (f32, f32), b: (f32, f32)) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len = dx * dx + dy * dy;
    let t = if len > 0.0 { (((x - a.0) * dx + (y - a.1) * dy) / len).clamp(0.0, 1.0) } else { 0.0 };
    (x - (a.0 + t * dx)).hypot(y - (a.1 + t * dy))
}

/// The line through a → b clipped to the box [0, w] × [0, h] (Liang–Barsky); `left` / `right` extend it past a / b.
pub fn clip_line(a: (f32, f32), b: (f32, f32), left: bool, right: bool, w: f32, h: f32) -> Option<((f32, f32), (f32, f32))> {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    if dx.abs() < 1e-6 && dy.abs() < 1e-6 {
        return Some((a, b));
    }
    let (mut s0, mut s1) = (if left { f32::NEG_INFINITY } else { 0.0 }, if right { f32::INFINITY } else { 1.0 });
    for (p, q) in [(-dx, a.0), (dx, w - a.0), (-dy, a.1), (dy, h - a.1)] {
        if p.abs() < 1e-9 {
            if q < 0.0 {
                return None;
            }
            continue;
        }
        let r = q / p;
        if p < 0.0 {
            if r > s1 {
                return None;
            }
            s0 = s0.max(r);
        } else {
            if r < s0 {
                return None;
            }
            s1 = s1.min(r);
        }
    }
    (s0 <= s1).then(|| ((a.0 + s0 * dx, a.1 + s0 * dy), (a.0 + s1 * dx, a.1 + s1 * dy)))
}

/// "2d 4h", "3h 15m", "45m".
fn fmt_dur(secs: f64) -> String {
    let m = (secs.abs() / 60.0).round() as i64;
    let (d, h, mm) = (m / 1440, (m % 1440) / 60, m % 60);
    match (d, h, mm) {
        (0, 0, mm) => format!("{mm}m"),
        (0, h, 0) => format!("{h}h"),
        (0, h, mm) => format!("{h}h {mm}m"),
        (d, 0, _) => format!("{d}d"),
        (d, h, _) => format!("{d}d {h}h"),
    }
}

fn path_of(pts: &[(f32, f32)], d: f32, close: bool) -> Option<Path> {
    let mut pb = PathBuilder::new();
    pb.move_to(pts.first()?.0 * d, pts[0].1 * d);
    for p in &pts[1..] {
        pb.line_to(p.0 * d, p.1 * d);
    }
    if close {
        pb.close();
    }
    pb.finish()
}

impl Chart {
    // ---- coordinates ----

    /// Fractional bar index of time `t` (see the module docs).
    pub fn logical_of_time(&self, t: f64) -> f64 {
        let b = &self.bars;
        let n = b.len();
        if n == 0 {
            return 0.0;
        }
        let tf = self.tf_secs as f64;
        let (t0, tn) = (b[0].t as f64, b[n - 1].t as f64);
        if t <= t0 {
            return (t - t0) / tf;
        }
        if t >= tn {
            return (n - 1) as f64 + (t - tn) / tf;
        }
        let i = b.partition_point(|x| (x.t as f64) <= t) - 1;
        i as f64 + (t - b[i].t as f64) / (b[i + 1].t - b[i].t).max(1) as f64
    }

    /// Time at a fractional bar index (inverse of `logical_of_time`).
    pub fn time_of_logical(&self, l: f64) -> f64 {
        let b = &self.bars;
        let n = b.len();
        if n == 0 {
            return 0.0;
        }
        let tf = self.tf_secs as f64;
        if l <= 0.0 {
            return b[0].t as f64 + l * tf;
        }
        if l >= (n - 1) as f64 {
            return b[n - 1].t as f64 + (l - (n - 1) as f64) * tf;
        }
        let i = l.floor() as usize;
        b[i].t as f64 + (l - i as f64) * (b[i + 1].t - b[i].t) as f64
    }

    /// CSS x of a drawing time.
    pub fn x_of_time(&self, t: f64) -> f32 {
        self.x_of(self.logical_of_time(t))
    }

    /// The open / high / low / close of bar `round(l)` nearest to CSS y (magnet); NaN outside the bars.
    pub fn magnet_price(&self, l: f64, y: f32) -> f64 {
        let n = self.bars.len();
        let i = l.round();
        if n == 0 || i < 0.0 || i > (n - 1) as f64 {
            return f64::NAN;
        }
        let b = self.bar_at(i as usize);
        let cands: &[f64] = if self.style.close_only() { &[b.c] } else { &[b.o, b.h, b.l, b.c] };
        cands.iter().copied().min_by(|a, c| (self.y_of(*a) - y).abs().total_cmp(&(self.y_of(*c) - y).abs())).unwrap_or(f64::NAN)
    }

    fn xy(&self, p: Pt) -> (f32, f32) {
        (self.x_of_time(p.t), self.y_of(p.p))
    }

    fn is_sel(&self, d: &Drawing) -> bool {
        !d.id.is_empty() && self.drawings.sel.iter().any(|s| *s == d.id)
    }

    /// Entry, stop, target; a position saved with two clicks gets a 2R target and a box at least 20 bars wide.
    pub fn position_pts(&self, d: &Drawing) -> [Pt; 3] {
        if d.pts.len() >= 3 {
            return [d.pts[0], d.pts[1], d.pts[2]];
        }
        let e = d.pts[0];
        let mut r = (d.pts[1].p - e.p).abs();
        if r == 0.0 {
            r = e.p.abs() * 0.002;
        }
        let sign = if d.kind == Kind::Long { 1.0 } else { -1.0 };
        let right = self.time_of_logical(self.logical_of_time(d.pts[1].t).max(self.logical_of_time(e.t) + 20.0));
        [e, Pt { t: right, p: e.p - sign * r }, Pt { t: right, p: e.p + sign * 2.0 * r }]
    }

    /// Price distance from the channel's base line (pts 0 → 1) to its parallel through pts[2].
    pub fn channel_offset(&self, d: &Drawing) -> f64 {
        let (a, b, c) = (d.pts[0], d.pts[1], d.pts[2]);
        let (la, lb, lc) = (self.logical_of_time(a.t), self.logical_of_time(b.t), self.logical_of_time(c.t));
        let base = if (lb - la).abs() < 1e-9 { a.p } else { a.p + (b.p - a.p) * (lc - la) / (lb - la) };
        c.p - base
    }

    /// Handle positions (CSS px). Index meaning (the browser's drag code relies on it): most kinds = their points;
    /// hline / vline = one handle in the middle of the plot; rect / ellipse = the two points then the other two
    /// corners (t0, p1), (t1, p0); channel = base ends then the parallel's ends; long / short = entry, stop, target
    /// (at the entry time), then the right edge at the entry price; brush = none.
    pub fn handles(&self, d: &Drawing) -> Vec<(f32, f32)> {
        if d.pts.len() < d.kind.min_pts() {
            return Vec::new();
        }
        let pts: Vec<(f32, f32)> = d.pts.iter().map(|&p| self.xy(p)).collect();
        match d.kind {
            Kind::Hline => vec![(self.plot_w() / 2.0, pts[0].1)],
            Kind::Vline => vec![(pts[0].0, self.plot_h() / 2.0)],
            Kind::Hray | Kind::Text => vec![pts[0]],
            Kind::Rect | Kind::Ellipse => vec![pts[0], pts[1], (pts[0].0, pts[1].1), (pts[1].0, pts[0].1)],
            Kind::Channel => {
                let off = self.channel_offset(d);
                let (a, b) = (d.pts[0], d.pts[1]);
                vec![pts[0], pts[1], (pts[0].0, self.y_of(a.p + off)), (pts[1].0, self.y_of(b.p + off))]
            }
            Kind::Long | Kind::Short => {
                let [e, s, t] = self.position_pts(d);
                let x0 = self.x_of_time(e.t);
                let ye = self.y_of(e.p);
                vec![(x0, ye), (x0, self.y_of(s.p)), (x0, self.y_of(t.p)), (self.x_of_time(s.t), ye)]
            }
            Kind::Brush | Kind::Other => Vec::new(),
            Kind::Fibext | Kind::Path => pts,
            _ => pts[..2].to_vec(),
        }
    }

    /// Prices tagged on the axis while a drawing is selected.
    fn tag_prices(&self, d: &Drawing) -> Vec<f64> {
        match d.kind {
            Kind::Vline | Kind::Brush | Kind::Text | Kind::Other => Vec::new(),
            Kind::Long | Kind::Short => self.position_pts(d).iter().map(|p| p.p).collect(),
            Kind::Channel => {
                let off = self.channel_offset(d);
                vec![d.pts[0].p, d.pts[1].p, d.pts[0].p + off, d.pts[1].p + off]
            }
            Kind::Fibext | Kind::Path => d.pts.iter().map(|p| p.p).collect(),
            _ => d.pts.iter().take(2).map(|p| p.p).collect(),
        }
    }

    /// Text box (CSS x, y, w, h) with the first line's left-middle at (x, y).
    fn text_box(&self, d: &Drawing, x: f32, y: f32) -> (f32, f32, f32, f32) {
        let size = d.font();
        let lh = size * 1.35;
        let lines = d.lines();
        let w = lines.iter().map(|l| self.fonts.width(l, size, Weight::Regular)).fold(0.0, f32::max);
        let pad = if d.kind == Kind::Callout { 8.0 } else if d.fill_alpha() > 0.0 { 6.0 } else { 2.0 };
        (x - pad, y - lh / 2.0 - pad, w + 2.0 * pad, lh * lines.len() as f32 + 2.0 * pad)
    }

    // ---- hit testing ----

    /// Drawing under CSS (x, y): (index in `drawings.items`, handle) — handles of selected drawings first, then
    /// bodies from the top of the z-order down; handle −1 = the body.
    pub fn hit_drawing(&self, x: f32, y: f32, tol: f32) -> Option<(usize, i32)> {
        if self.bars.is_empty() {
            return None;
        }
        let items = &self.drawings.items;
        let reach = (HANDLE_R + 3.0).max(tol + 2.0);
        for (k, d) in items.iter().enumerate().rev() {
            if d.hidden || !self.is_sel(d) {
                continue;
            }
            if let Some(h) = self.handles(d).iter().position(|&(hx, hy)| (hx - x).hypot(hy - y) <= reach) {
                return Some((k, h as i32));
            }
        }
        items
            .iter()
            .enumerate()
            .rev()
            .find(|(_, d)| !d.hidden && d.pts.len() >= d.kind.min_pts() && self.on_body(d, x, y, tol))
            .map(|(k, _)| (k, -1))
    }

    fn on_body(&self, d: &Drawing, x: f32, y: f32, tol: f32) -> bool {
        let (pw, ph) = (self.plot_w(), self.plot_h());
        let pts: Vec<(f32, f32)> = d.pts.iter().map(|&p| self.xy(p)).collect();
        let tol = tol + d.width / 2.0;
        let in_box = |x0: f32, y0: f32, x1: f32, y1: f32| {
            x >= x0.min(x1) - tol && x <= x0.max(x1) + tol && y >= y0.min(y1) - tol && y <= y0.max(y1) + tol
        };
        let near_line = |a, b, l, r| clip_line(a, b, l, r, pw, ph).is_some_and(|(p, q)| seg_dist(x, y, p, q) <= tol);
        match d.kind {
            Kind::Trend | Kind::Ray | Kind::Extended | Kind::Arrow => {
                let (l, r) = d.ext_flags();
                near_line(pts[0], pts[1], l, r)
            }
            Kind::Hline => (y - pts[0].1).abs() <= tol,
            Kind::Hray => (y - pts[0].1).abs() <= tol && x >= pts[0].0 - tol,
            Kind::Vline => (x - pts[0].0).abs() <= tol,
            Kind::Rect | Kind::Prange | Kind::Drange | Kind::Measure => in_box(pts[0].0, pts[0].1, pts[1].0, pts[1].1),
            Kind::Ellipse => {
                let (cx, cy) = ((pts[0].0 + pts[1].0) / 2.0, (pts[0].1 + pts[1].1) / 2.0);
                let (rx, ry) = (((pts[1].0 - pts[0].0) / 2.0).abs().max(1.0), ((pts[1].1 - pts[0].1) / 2.0).abs().max(1.0));
                ((x - cx) / rx).hypot((y - cy) / ry) <= 1.0 + tol / rx.min(ry)
            }
            Kind::Channel => {
                let hs = self.handles(d);
                let (l, r) = d.ext_flags();
                if near_line(hs[0], hs[1], l, r) || near_line(hs[2], hs[3], l, r) {
                    return true;
                }
                let dx = hs[1].0 - hs[0].0;
                if dx.abs() < 1e-3 {
                    return false;
                }
                let s = (x - hs[0].0) / dx;
                let inside_t = (l || s >= 0.0) && (r || s <= 1.0);
                let (y1, y2) = (hs[0].1 + s * (hs[1].1 - hs[0].1), hs[2].1 + s * (hs[3].1 - hs[2].1));
                inside_t && y >= y1.min(y2) - tol && y <= y1.max(y2) + tol
            }
            Kind::Fib | Kind::Fibext => {
                let (xl, xr, ys) = self.fib_geom(d, &pts);
                let (yt, yb) = (ys.iter().copied().fold(f32::INFINITY, f32::min), ys.iter().copied().fold(f32::NEG_INFINITY, f32::max));
                (x >= xl - tol && x <= xr + tol && y >= yt - tol && y <= yb + tol)
                    || pts.windows(2).any(|w| seg_dist(x, y, w[0], w[1]) <= tol)
            }
            Kind::Long | Kind::Short => {
                let [e, s, t] = self.position_pts(d);
                in_box(self.x_of_time(e.t), self.y_of(s.p), self.x_of_time(s.t), self.y_of(t.p))
            }
            Kind::Text => {
                let (bx, by, bw, bh) = self.text_box(d, pts[0].0, pts[0].1);
                in_box(bx, by, bx + bw, by + bh)
            }
            Kind::Callout => {
                let (bx, by, bw, bh) = self.text_box(d, pts[1].0, pts[1].1);
                in_box(bx, by, bx + bw, by + bh) || seg_dist(x, y, pts[0], (bx + bw / 2.0, by + bh / 2.0)) <= tol
            }
            Kind::Path | Kind::Brush => pts.windows(2).any(|w| seg_dist(x, y, w[0], w[1]) <= tol),
            Kind::Other => false,
        }
    }

    /// Fib tools: (value, price, colour) of every enabled level.
    fn fib_lines(&self, d: &Drawing, st: &FibStyle) -> Vec<(f64, f64, Rgba)> {
        let (a, b) = if st.reverse { (d.pts[1], d.pts[0]) } else { (d.pts[0], d.pts[1]) };
        st.levels
            .iter()
            .filter(|l| l.on && l.v.is_finite())
            .map(|l| {
                let p = if d.kind == Kind::Fibext {
                    let leg = d.pts[1].p - d.pts[0].p;
                    d.pts[2].p + if st.reverse { -leg } else { leg } * l.v
                } else {
                    b.p + (a.p - b.p) * l.v
                };
                (l.v, p, if st.one { d.color } else { l.color })
            })
            .collect()
    }

    /// Fib tools: the drawing's own x span (retracement: its two points; extension: from C, one leg wide).
    fn fib_span(&self, d: &Drawing, pts: &[(f32, f32)]) -> (f32, f32) {
        if d.kind == Kind::Fibext {
            (pts[2].0, pts[2].0 + (pts[1].0 - pts[0].0).abs().max(40.0))
        } else {
            (pts[0].0.min(pts[1].0), pts[0].0.max(pts[1].0))
        }
    }

    /// Fib tools: left / right x of the level lines (with "extend lines") and the levels' CSS y.
    fn fib_geom(&self, d: &Drawing, pts: &[(f32, f32)]) -> (f32, f32, Vec<f32>) {
        let st = d.fib_style();
        let (x0, x1) = self.fib_span(d, pts);
        let (l, r) = d.ext_flags();
        let ys = self.fib_lines(d, &st).iter().map(|x| self.y_of(x.1)).collect();
        (if l { 0.0 } else { x0 }, if r { self.plot_w() } else { x1 }, ys)
    }

    // ---- primitives (CSS px in, device px out) ----

    fn stroke_path_dev(&mut self, path: &Path, color: Rgba, width: f32, dash: u8, round: bool) {
        let d = self.dpr;
        let mut paint = Paint::default();
        paint.set_color(color.color());
        paint.anti_alias = true;
        let mut st = Stroke {
            width: width * d,
            line_join: LineJoin::Round,
            line_cap: if round { LineCap::Round } else { LineCap::Butt },
            ..Stroke::default()
        };
        st.dash = match dash {
            1 => StrokeDash::new(vec![6.0 * d, 4.0 * d], 0.0),
            2 => StrokeDash::new(vec![width.max(1.0) * d, 2.5 * width.max(1.0) * d], 0.0),
            _ => None,
        };
        self.pm.stroke_path(path, &paint, &st, Transform::identity(), None);
    }

    fn stroke_css(&mut self, pts: &[(f32, f32)], color: Rgba, width: f32, dash: u8, close: bool, round: bool) {
        if pts.len() < 2 {
            return;
        }
        if let Some(path) = path_of(pts, self.dpr, close) {
            self.stroke_path_dev(&path, color, width, dash, round);
        }
    }

    fn fill_path_dev(&mut self, path: &Path, color: Rgba) {
        let mut paint = Paint::default();
        paint.set_color(color.color());
        paint.anti_alias = true;
        self.pm.fill_path(path, &paint, FillRule::Winding, Transform::identity(), None);
    }

    fn fill_css(&mut self, pts: &[(f32, f32)], color: Rgba) {
        if let Some(path) = path_of(pts, self.dpr, true) {
            self.fill_path_dev(&path, color);
        }
    }

    /// Axis-aligned box fill between two CSS corners.
    fn box_fill(&mut self, a: (f32, f32), b: (f32, f32), color: Rgba) {
        let d = self.dpr;
        let (x0, x1, y0, y1) = (a.0.min(b.0), a.0.max(b.0), a.1.min(b.1), a.1.max(b.1));
        rect(&mut self.pm, x0 * d, y0 * d, (x1 - x0) * d, ((y1 - y0) * d).max(1.0), color);
    }

    fn round_rect_dev(&mut self, x: f32, y: f32, w: f32, h: f32, r: f32, color: Rgba) {
        let r = r.min(w / 2.0).min(h / 2.0);
        let mut pb = PathBuilder::new();
        pb.move_to(x + r, y);
        pb.line_to(x + w - r, y);
        pb.quad_to(x + w, y, x + w, y + r);
        pb.line_to(x + w, y + h - r);
        pb.quad_to(x + w, y + h, x + w - r, y + h);
        pb.line_to(x + r, y + h);
        pb.quad_to(x, y + h, x, y + h - r);
        pb.line_to(x, y + r);
        pb.quad_to(x, y, x + r, y);
        pb.close();
        if let Some(path) = pb.finish() {
            self.fill_path_dev(&path, color);
        }
    }

    /// Label on a rounded box: `align` −1 = the box ends at x, 0 = centred on x, 1 = starts at x; y = box centre (CSS).
    fn pill(&mut self, s: &str, x: f32, y: f32, bg: Rgba, fg: Rgba, align: i8) {
        let d = self.dpr;
        let size = 11.0 * d;
        let tw = self.fonts.width(s, size, Weight::SemiBold);
        let (w, h) = (tw + 12.0 * d, (20.0 * d).round());
        let x0 = match align {
            -1 => x * d - w,
            0 => x * d - w / 2.0,
            _ => x * d,
        };
        // keep labels inside the plot (a position at the right edge would hide its labels under the price axis)
        let x0 = x0.min(self.plot_w() * d - w - 2.0 * d).max(2.0 * d);
        self.round_rect_dev(x0, y * d - h / 2.0, w, h, 4.0 * d, bg);
        let asc = self.fonts.ascent(size, Weight::SemiBold);
        self.fonts.draw(&mut self.pm, s, x0 + 6.0 * d, y * d + asc * 0.36, size, Weight::SemiBold, fg);
    }

    fn arrow_head(&mut self, from: (f32, f32), to: (f32, f32), color: Rgba, w: f32) {
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let len = dx.hypot(dy);
        if len < 1.0 {
            return;
        }
        let (ux, uy) = (dx / len, dy / len);
        let (l, hw) = ((8.0 + 2.0 * w).min(len), 4.0 + w);
        let base = (to.0 - ux * l, to.1 - uy * l);
        self.fill_css(&[to, (base.0 - uy * hw, base.1 + ux * hw), (base.0 + uy * hw, base.1 - ux * hw)], color);
    }

    /// Distance label for positions: pips for FX, otherwise the price distance + unit.
    fn dist(&self, v: f64) -> String {
        let u = &self.drawings.unit;
        let s = if u == "pips" && self.drawings.pip > 0.0 { format!("{:.1}", v / self.drawings.pip) } else { format!("{:.*}", self.digits.min(2), v) };
        if u.is_empty() { s } else { format!("{s} {u}") }
    }

    // ---- rendering ----

    /// All visible drawings in z-order, then the selected drawings' handles on top.
    pub(super) fn draw_drawings(&mut self) {
        if self.drawings.items.is_empty() || self.bars.is_empty() {
            return;
        }
        let items = std::mem::take(&mut self.drawings.items);
        for d in &items {
            if d.hidden {
                continue;
            }
            if d.pts.len() < d.kind.min_pts() {
                // channel / Fib extension being placed: preview the A → B leg until the third point exists
                if matches!(d.kind, Kind::Channel | Kind::Fibext) && d.pts.len() == 2 {
                    let (a, b) = (self.xy(d.pts[0]), self.xy(d.pts[1]));
                    self.stroke_css(&[a, b], d.color, d.width.max(0.5), d.dash, false, false);
                }
                continue;
            }
            let hov = !d.id.is_empty() && self.drawings.hover.as_deref() == Some(d.id.as_str());
            let sel = self.is_sel(d);
            self.draw_one(d, sel, hov);
        }
        for d in &items {
            if !d.hidden && self.is_sel(d) {
                self.draw_handles(d);
            }
        }
        self.drawings.items = items;
    }

    fn draw_one(&mut self, d: &Drawing, sel: bool, hov: bool) {
        let (pw, ph) = (self.plot_w(), self.plot_h());
        let w = d.width.max(0.5) + if sel || hov { 0.5 } else { 0.0 };
        let col = d.color;
        let pts: Vec<(f32, f32)> = d.pts.iter().map(|&p| self.xy(p)).collect();
        // finite shapes entirely off the plot are skipped (their coordinates can be far out after scrolling)
        let finite = !matches!(d.kind, Kind::Trend | Kind::Ray | Kind::Extended | Kind::Hline | Kind::Hray | Kind::Vline | Kind::Channel
            | Kind::Long | Kind::Short | Kind::Fibext | Kind::Text | Kind::Callout);
        if finite {
            let (x0, x1) = pts.iter().fold((f32::INFINITY, f32::NEG_INFINITY), |a, p| (a.0.min(p.0), a.1.max(p.0)));
            let (y0, y1) = pts.iter().fold((f32::INFINITY, f32::NEG_INFINITY), |a, p| (a.0.min(p.1), a.1.max(p.1)));
            if x1 < -40.0 || x0 > pw + 40.0 || y1 < -40.0 || y0 > ph + 40.0 {
                return;
            }
        }
        match d.kind {
            Kind::Trend | Kind::Ray | Kind::Extended | Kind::Arrow => {
                let (l, r) = d.ext_flags();
                let head = d.kind == Kind::Arrow;
                let (a, mut b) = (pts[0], pts[1]);
                if head {
                    // stop the shaft inside the head so the line does not poke through its tip
                    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
                    let len = dx.hypot(dy);
                    if len > 1.0 {
                        let back = ((8.0 + 2.0 * w) * 0.6).min(len);
                        b = (b.0 - dx / len * back, b.1 - dy / len * back);
                    }
                }
                if let Some((p, q)) = clip_line(a, b, l, r, pw, ph) {
                    self.stroke_css(&[p, q], col, w, d.dash, false, false);
                }
                if head {
                    self.arrow_head(pts[0], pts[1], col, w);
                }
            }
            Kind::Hline => {
                if (0.0..=ph).contains(&pts[0].1) {
                    self.stroke_css(&[(0.0, pts[0].1), (pw, pts[0].1)], col, w, d.dash, false, false);
                }
            }
            Kind::Hray => {
                if (0.0..=ph).contains(&pts[0].1) && pts[0].0 < pw {
                    self.stroke_css(&[(pts[0].0.max(0.0), pts[0].1), (pw, pts[0].1)], col, w, d.dash, false, false);
                }
            }
            Kind::Vline => {
                if (0.0..=pw).contains(&pts[0].0) {
                    self.stroke_css(&[(pts[0].0, 0.0), (pts[0].0, ph)], col, w, d.dash, false, false);
                }
            }
            Kind::Rect => {
                let (a, b) = (pts[0], pts[1]);
                let fa = d.fill_alpha();
                if fa > 0.0 {
                    self.box_fill(a, b, alpha(col, fa));
                }
                self.stroke_css(&[a, (b.0, a.1), b, (a.0, b.1)], col, w, d.dash, true, false);
            }
            Kind::Ellipse => {
                let dd = self.dpr;
                let (x0, y0) = (pts[0].0.min(pts[1].0) * dd, pts[0].1.min(pts[1].1) * dd);
                let (ew, eh) = (((pts[1].0 - pts[0].0).abs() * dd).max(1.0), ((pts[1].1 - pts[0].1).abs() * dd).max(1.0));
                if let Some(path) = tiny_skia::Rect::from_xywh(x0, y0, ew, eh).and_then(PathBuilder::from_oval) {
                    let fa = d.fill_alpha();
                    if fa > 0.0 {
                        self.fill_path_dev(&path, alpha(col, fa));
                    }
                    self.stroke_path_dev(&path, col, w, d.dash, false);
                }
            }
            Kind::Channel => {
                let hs = self.handles(d);
                let (l, r) = d.ext_flags();
                let fa = d.fill_alpha();
                if fa > 0.0 {
                    // fill between the two lines over the drawn span (the clipped base line's x range)
                    if let (Some((p, q)), Some((p2, q2))) = (clip_line(hs[0], hs[1], l, r, pw, ph * 4.0), clip_line(hs[2], hs[3], l, r, pw, ph * 4.0)) {
                        self.fill_css(&[p, q, q2, p2], alpha(col, fa));
                    }
                }
                for (a, b) in [(hs[0], hs[1]), (hs[2], hs[3])] {
                    if let Some((p, q)) = clip_line(a, b, l, r, pw, ph) {
                        self.stroke_css(&[p, q], col, w, d.dash, false, false);
                    }
                }
                let mid = |a: (f32, f32), b: (f32, f32)| ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
                if let Some((p, q)) = clip_line(mid(hs[0], hs[2]), mid(hs[1], hs[3]), l, r, pw, ph) {
                    self.stroke_css(&[p, q], alpha(col, 0.6), 1.0, 1, false, false);
                }
            }
            Kind::Fib | Kind::Fibext => self.draw_fib(d, &pts, w),
            Kind::Long | Kind::Short => self.draw_position(d),
            Kind::Text => self.draw_text(d, pts[0], sel),
            Kind::Callout => self.draw_callout(d, pts[0], pts[1], w),
            Kind::Path => self.stroke_css(&pts, col, w, d.dash, false, false),
            Kind::Brush => self.stroke_css(&pts, col, w.max(1.0), 0, false, true),
            Kind::Prange | Kind::Drange | Kind::Measure => self.draw_range(d, &pts),
            Kind::Other => {}
        }
    }

    fn draw_handles(&mut self, d: &Drawing) {
        let th = self.theme;
        let ring = if matches!(d.kind, Kind::Long | Kind::Short) { th.text } else { d.color };
        let dd = self.dpr;
        for (x, y) in self.handles(d) {
            if let Some(path) = PathBuilder::from_circle(x * dd, y * dd, HANDLE_R * dd) {
                self.fill_path_dev(&path, th.bg);
                self.stroke_path_dev(&path, ring, if d.locked { 1.0 } else { 1.6 }, if d.locked { 2 } else { 0 }, false);
            }
        }
    }

    /// Volume by price inside the Fib's time range, drawn from its right edge; the busiest row (POC) in gold.
    fn draw_profile(&mut self, d: &Drawing, xl: f32, xr: f32) {
        let (a, b) = (d.pts[0], d.pts[1]);
        let (lo, hi) = (a.p.min(b.p), a.p.max(b.p));
        if !(hi > lo) || xr - xl < 30.0 {
            return;
        }
        let n = self.bars.len() as i64;
        let i0 = (self.logical_of_time(a.t.min(b.t)).ceil() as i64).max(0);
        let i1 = (self.logical_of_time(a.t.max(b.t)).floor() as i64).min(n - 1);
        if i1 <= i0 {
            return;
        }
        const N: usize = 40;
        let step = (hi - lo) / N as f64;
        let mut bins = [0.0f64; N];
        for k in &self.bars[i0 as usize..=i1 as usize] {
            let (l, h) = (lo.max(k.l), hi.min(k.h));
            if h < l {
                continue;
            }
            let b0 = (((l - lo) / step).floor() as usize).min(N - 1);
            let b1 = (((h - lo) / step).floor() as usize).min(N - 1);
            let share = if k.v > 0.0 { k.v } else { 1.0 } / (b1 - b0 + 1) as f64; // no tick volume → time at price
            for v in &mut bins[b0..=b1] {
                *v += share;
            }
        }
        let max = bins.iter().copied().fold(0.0, f64::max);
        if max <= 0.0 {
            return;
        }
        let poc = bins.iter().position(|&v| v == max).unwrap_or(0);
        let max_w = 160.0f32.min((xr - xl) * 0.42);
        let th = self.theme;
        let (prof, gold) = (alpha(th.text_dim, 0.22), alpha(th.up, 0.85));
        for (j, &v) in bins.iter().enumerate() {
            let (y1, y2) = (self.y_of(lo + j as f64 * step), self.y_of(lo + (j + 1) as f64 * step));
            let w = (v / max) as f32 * max_w;
            let (top, h) = (y1.min(y2) + 0.6, ((y1 - y2).abs() - 1.2).max(1.0));
            self.box_fill((xr - w, top), (xr, top + h), if j == poc { gold } else { prof });
        }
        let y = self.y_of(lo + (poc as f64 + 0.5) * step);
        self.pill("POC", xr - max_w - 6.0, y, th.up, contrast(th.up), -1);
    }

    fn draw_fib(&mut self, d: &Drawing, pts: &[(f32, f32)], w: f32) {
        let st = d.fib_style();
        let classic = d.fib.is_none();
        let bump = (w - d.width.max(0.5)).max(0.0); // hover / selection
        let (x0, x1) = self.fib_span(d, pts);
        let (xl, xr, _) = self.fib_geom(d, pts);
        let lines = self.fib_lines(d, &st);
        if d.kind == Kind::Fib && st.profile {
            self.draw_profile(d, x0, x1);
        }
        if st.bg {
            let mut s = lines.clone();
            s.sort_by(|a, b| a.0.total_cmp(&b.0));
            for p in s.windows(2) {
                let (y1, y2) = (self.y_of(p[0].1), self.y_of(p[1].1));
                self.box_fill((xl, y1), (xr, y2), alpha(p[1].2, st.bg_alpha));
            }
        } else if d.kind == Kind::Fib && st.ote {
            // OTE band (0.618–0.79) — where the 0.705 / 0.75 entries sit
            let at = |v: f64| lines.iter().find(|x| (x.0 - v).abs() < 1e-9).map(|x| x.1);
            if let (Some(a), Some(b)) = (at(0.618), at(0.79)) {
                let (y1, y2) = (self.y_of(a), self.y_of(b));
                self.box_fill((xl, y1), (xr, y2), alpha(d.color, 0.12));
            }
        }
        // the leg(s) the levels are measured on
        if st.trend {
            self.stroke_css(pts, st.trend_color.unwrap_or(d.color), st.trend_width, st.trend_dash, false, false);
        }
        let dd = self.dpr;
        let size = st.size.clamp(8.0, 28.0) * dd;
        let asc = self.fonts.ascent(size, Weight::Regular) / dd;
        for (v, p, c) in &lines {
            let y = self.y_of(*p);
            // classic look: 0.75 drawn heavier, the in-between levels a little lighter
            let key = classic && d.kind == Kind::Fib && (v - 0.75).abs() < 1e-9;
            let strong = !classic || key || v.abs() < 1e-9 || (v - 1.0).abs() < 1e-9;
            let c = if strong { *c } else { alpha(*c, 0.7) };
            self.stroke_css(&[(xl, y), (xr, y)], c, st.width + bump + if key { 0.7 } else { 0.0 }, st.dash, false, false);
            let lv = if st.percent { format!("{}%", (v * 1000.0).round() / 10.0) } else { format!("{v}") };
            let pr = fmt_price(*p, self.digits);
            let s = match (st.values, st.prices) {
                (true, true) => format!("{lv} ({pr})"),
                (true, false) => lv,
                (false, true) => pr,
                (false, false) => continue,
            };
            let tw = self.fonts.width(&s, size, Weight::Regular) / dd;
            let tx = match st.label_h {
                LabelH::Inside => xl + 3.0,
                LabelH::Left => xl - 4.0 - tw,
                LabelH::Center => (xl + xr - tw) / 2.0,
                LabelH::Right => xr + 4.0,
            };
            let ty = match st.label_v {
                LabelV::Top => y - 3.0,
                LabelV::Middle => y + asc * 0.36,
                LabelV::Bottom => y + asc + 2.0,
            };
            self.fonts.draw(&mut self.pm, &s, tx * dd, ty * dd, size, Weight::Regular, c);
        }
    }

    fn draw_position(&mut self, d: &Drawing) {
        let th = self.theme;
        let [e, s, t] = self.position_pts(d);
        let (x0, x1) = (self.x_of_time(e.t), self.x_of_time(s.t));
        let (ye, ys, yt) = (self.y_of(e.p), self.y_of(s.p), self.y_of(t.p));
        let (xl, xr) = (x0.min(x1), x0.max(x1));
        self.box_fill((xl, ye), (xr, yt), alpha(GREEN, 0.18));
        self.box_fill((xl, ye), (xr, ys), alpha(RED, 0.18));
        self.stroke_css(&[(xl, ye), (xr, ye)], th.text, 1.0, 0, false, false);
        let (risk, reward) = ((e.p - s.p).abs(), (t.p - e.p).abs());
        let rr = if risk > 0.0 { format!("{:.2}R", reward / risk) } else { "—".into() };
        let cx = (xl + xr) / 2.0;
        let t_top = yt < ye;
        let dg = self.digits;
        let tgt = format!("Target {} · {} · {rr}", fmt_price(t.p, dg), self.dist(reward));
        let stp = format!("Stop {} · {}", fmt_price(s.p, dg), self.dist(risk));
        self.pill(&tgt, cx, if t_top { yt.min(ye) - 13.0 } else { yt.max(ye) + 13.0 }, alpha(GREEN, 0.95), rgb(255, 255, 255), 0);
        self.pill(&stp, cx, if t_top { ys.max(ye) + 13.0 } else { ys.min(ye) - 13.0 }, alpha(RED, 0.95), rgb(255, 255, 255), 0);
        let side = if d.kind == Kind::Long { "Long" } else { "Short" };
        self.pill(&format!("{side} {}", fmt_price(e.p, dg)), xl + 4.0, ye, th.text, th.bg, 1);
    }

    fn draw_text_lines(&mut self, d: &Drawing, x: f32, y: f32, color: Rgba) {
        let dd = self.dpr;
        let size = d.font() * dd;
        let lh = d.font() * 1.35;
        let asc = self.fonts.ascent(size, Weight::Regular);
        let lines: Vec<String> = d.lines().into_iter().map(str::to_string).collect();
        for (k, line) in lines.iter().enumerate() {
            self.fonts.draw(&mut self.pm, line, x * dd, (y + k as f32 * lh) * dd + asc * 0.36, size, Weight::Regular, color);
        }
    }

    fn draw_text(&mut self, d: &Drawing, at: (f32, f32), sel: bool) {
        let (bx, by, bw, bh) = self.text_box(d, at.0, at.1);
        let fa = d.fill_alpha();
        let dd = self.dpr;
        let fg = if fa > 0.0 {
            self.round_rect_dev(bx * dd, by * dd, bw * dd, bh * dd, 4.0 * dd, alpha(d.color, fa));
            if fa >= 0.5 { contrast(d.color) } else { d.color }
        } else {
            d.color
        };
        self.draw_text_lines(d, at.0, at.1, fg);
        if sel {
            self.stroke_css(&[(bx, by), (bx + bw, by), (bx + bw, by + bh), (bx, by + bh)], alpha(d.color, 0.7), 1.0, 1, true, false);
        }
    }

    fn draw_callout(&mut self, d: &Drawing, anchor: (f32, f32), at: (f32, f32), w: f32) {
        let (bx, by, bw, bh) = self.text_box(d, at.0, at.1);
        let dd = self.dpr;
        self.stroke_css(&[anchor, (bx + bw / 2.0, by + bh / 2.0)], d.color, w, d.dash, false, false);
        if let Some(path) = PathBuilder::from_circle(anchor.0 * dd, anchor.1 * dd, 3.0 * dd) {
            self.fill_path_dev(&path, d.color);
        }
        let bg = alpha(d.color, d.fill_alpha().max(0.2));
        self.round_rect_dev(bx * dd, by * dd, bw * dd, bh * dd, 5.0 * dd, bg);
        let fg = if bg.a >= 128 { contrast(d.color) } else { d.color };
        self.draw_text_lines(d, at.0, at.1, fg);
    }

    /// Price range, date range and measure (both): a box, arrows along the measured direction and a label.
    fn draw_range(&mut self, d: &Drawing, pts: &[(f32, f32)]) {
        let (pa, pb) = (d.pts[0], d.pts[1]);
        let (a, b) = (pts[0], pts[1]);
        let up = pb.p >= pa.p;
        let col = if d.kind == Kind::Measure { if up { BLUE } else { RED } } else { d.color };
        let fa = d.fill_alpha();
        if fa > 0.0 {
            self.box_fill(a, b, alpha(col, fa));
        }
        let (xl, xr, yt, yb) = (a.0.min(b.0), a.0.max(b.0), a.1.min(b.1), a.1.max(b.1));
        let (cx, cy) = ((xl + xr) / 2.0, (yt + yb) / 2.0);
        let diff = pb.p - pa.p;
        let sign = if diff >= 0.0 { "+" } else { "−" };
        let pct = if pa.p != 0.0 { diff / pa.p * 100.0 } else { 0.0 };
        let mut price_s = format!("{sign}{} ({sign}{:.2}%)", fmt_price(diff.abs(), self.digits), pct.abs());
        if self.drawings.unit == "pips" && self.drawings.pip > 0.0 {
            price_s += &format!(" · {:.1} pips", diff.abs() / self.drawings.pip);
        }
        let bars = (self.logical_of_time(pb.t) - self.logical_of_time(pa.t)).round() as i64;
        let time_s = format!("{bars} bars · {}", fmt_dur(pb.t - pa.t));
        let vertical = d.kind != Kind::Drange;
        let horizontal = d.kind != Kind::Prange;
        if vertical {
            self.stroke_css(&[(xl, a.1), (xr, a.1)], col, 1.0, 0, false, false);
            self.stroke_css(&[(xl, b.1), (xr, b.1)], col, 1.0, 0, false, false);
            self.stroke_css(&[(cx, a.1), (cx, b.1)], col, 1.2, 0, false, false);
            self.arrow_head((cx, a.1), (cx, b.1), col, 0.5);
        }
        if horizontal {
            self.stroke_css(&[(a.0, yt), (a.0, yb)], col, 1.0, 0, false, false);
            self.stroke_css(&[(b.0, yt), (b.0, yb)], col, 1.0, 0, false, false);
            self.stroke_css(&[(a.0, cy), (b.0, cy)], col, 1.2, 0, false, false);
            self.arrow_head((a.0, cy), (b.0, cy), col, 0.5);
        }
        let label = match d.kind {
            Kind::Prange => price_s,
            Kind::Drange => time_s,
            _ => format!("{price_s} · {time_s}"),
        };
        let ly = if d.kind == Kind::Drange || !up { yb + 14.0 } else { yt - 14.0 };
        let bg = alpha(col, 0.95);
        self.pill(&label, cx, ly, bg, contrast(col), 0);
    }

    /// Price tags of horizontal lines (always) and of the selected drawings, plus a band on both axes showing the
    /// selected drawings' price and time span. Drawn after the axis strips.
    pub(super) fn draw_drawing_tags(&mut self) {
        if self.drawings.items.is_empty() || self.bars.is_empty() {
            return;
        }
        let items = std::mem::take(&mut self.drawings.items);
        let (d, pw, ph, total) = (self.dpr, self.plot_w(), self.plot_h(), self.total_h());
        for dr in &items {
            if dr.hidden || dr.pts.len() < dr.kind.min_pts() {
                continue;
            }
            let sel = self.is_sel(dr);
            if sel {
                let hs = self.handles(dr);
                let ys: Vec<f32> = if dr.kind == Kind::Vline { Vec::new() } else { hs.iter().map(|h| h.1).collect() };
                let xs: Vec<f32> = if dr.kind == Kind::Hline { Vec::new() } else { hs.iter().map(|h| h.0).collect() };
                let span = |v: &[f32]| v.iter().fold((f32::INFINITY, f32::NEG_INFINITY), |a, &x| (a.0.min(x), a.1.max(x)));
                if ys.len() > 1 {
                    let (y0, y1) = span(&ys);
                    let (y0, y1) = (y0.clamp(0.0, ph), y1.clamp(0.0, ph));
                    if y1 > y0 {
                        rect(&mut self.pm, (pw + 1.0) * d, y0 * d, AXIS_W * d, (y1 - y0) * d, alpha(dr.color, 0.16));
                    }
                }
                if !xs.is_empty() {
                    let (x0, x1) = span(&xs);
                    let (x0, x1) = (x0.clamp(0.0, pw), x1.clamp(0.0, pw));
                    if x1 > x0 {
                        rect(&mut self.pm, x0 * d, (total + 1.0) * d, (x1 - x0) * d, (AXIS_H - 1.0) * d, alpha(dr.color, 0.16));
                    } else if (0.0..=pw).contains(&x0) {
                        rect(&mut self.pm, x0 * d - d, (total + 1.0) * d, 2.0 * d, (AXIS_H - 1.0) * d, dr.color);
                    }
                }
            }
            let prices = if sel { self.tag_prices(dr) } else if matches!(dr.kind, Kind::Hline | Kind::Hray) { vec![dr.pts[0].p] } else { Vec::new() };
            for p in prices {
                let y = self.y_of(p);
                if (0.0..=ph).contains(&y) {
                    let s = self.axis_text(p, self.digits);
                    self.tag(&s, (pw + 1.0) * d, (y * d).round() + 0.5, dr.color, false);
                }
            }
        }
        self.drawings.items = items;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chart::tests::walk;
    use crate::theme::rgb;

    fn chart() -> Chart {
        let mut c = Chart::new(1000.0, 600.0, 1.0);
        c.set_bars(walk(400, 300), 300);
        c.render();
        c
    }

    fn dr(kind: Kind, pts: &[(f64, f64)]) -> Drawing {
        let mut d = Drawing::new(kind, pts.iter().map(|&(t, p)| Pt { t, p }).collect(), rgb(0x4a, 0x7f, 0xb0));
        d.id = format!("{kind:?}");
        d
    }

    #[test]
    fn times_map_to_bar_centres_and_back() {
        let c = chart();
        let t = |i: usize| c.bars[i].t as f64;
        assert_eq!(c.logical_of_time(t(120)), 120.0);
        assert!((c.logical_of_time(t(120) + 150.0) - 120.5).abs() < 1e-9);
        assert_eq!(c.logical_of_time(t(399) + 600.0), 401.0); // beyond the data: extrapolated
        assert_eq!(c.logical_of_time(t(0) - 900.0), -3.0);
        for l in [-3.0, 0.0, 57.25, 398.5, 410.0] {
            assert!((c.logical_of_time(c.time_of_logical(l)) - l).abs() < 1e-9, "{l}");
        }
        assert!((c.x_of_time(t(200)) - c.x_of(200.0)).abs() < 1e-3);
    }

    #[test]
    fn clip_line_extends_rays_to_the_plot_edge() {
        let ((_, _), (x1, y1)) = clip_line((100.0, 300.0), (200.0, 200.0), false, true, 800.0, 500.0).unwrap();
        assert!((y1 - 0.0).abs() < 1e-3 && (x1 - 400.0).abs() < 1e-3);
        let ((x0, y0), _) = clip_line((100.0, 300.0), (200.0, 200.0), true, false, 800.0, 500.0).unwrap();
        assert!((x0, y0) == (0.0, 400.0));
        assert!(clip_line((-50.0, -50.0), (-10.0, -20.0), false, false, 800.0, 500.0).is_none());
        // a plain segment inside the box is unchanged
        assert_eq!(clip_line((10.0, 10.0), (20.0, 30.0), false, false, 800.0, 500.0), Some(((10.0, 10.0), (20.0, 30.0))));
    }

    #[test]
    fn hit_test_finds_bodies_and_handles_of_the_selected_drawing() {
        let mut c = chart();
        let (t1, t2) = (c.bars[300].t as f64, c.bars[340].t as f64);
        let (p1, p2) = (c.bars[300].c, c.bars[340].c);
        let level = c.price_at(20.0); // above every candle (the auto scale pads 10 %)
        c.drawings.items = vec![dr(Kind::Trend, &[(t1, p1), (t2, p2)]), dr(Kind::Hline, &[(t1, level)])];
        let (a, b) = (c.xy(Pt { t: t1, p: p1 }), c.xy(Pt { t: t2, p: p2 }));
        let mid = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        assert_eq!(c.hit_drawing(mid.0, mid.1 + 2.0, 6.0), Some((0, -1)));
        let yh = c.y_of(level);
        assert_eq!(c.hit_drawing(30.0, yh + 3.0, 6.0), Some((1, -1)));
        assert_eq!(c.hit_drawing(mid.0, mid.1 + 25.0, 6.0), None);
        // handles only once selected
        assert_eq!(c.hit_drawing(a.0, a.1, 6.0), Some((0, -1)));
        c.drawings.sel = vec!["Trend".into()];
        assert_eq!(c.hit_drawing(b.0 + 2.0, b.1, 6.0), Some((0, 1)));
        // hidden drawings are neither drawn nor hit
        c.drawings.items[1].hidden = true;
        assert_eq!(c.hit_drawing(30.0, yh, 6.0), None);
    }

    #[test]
    fn positions_get_a_target_and_rect_handles_are_corners() {
        let c = chart();
        let (t, p) = (c.bars[200].t as f64, c.bars[200].c);
        let long = dr(Kind::Long, &[(t, p), (t, p - 10.0)]);
        let [e, s, tg] = c.position_pts(&long);
        assert_eq!((e.p, s.p, tg.p), (p, p - 10.0, p + 20.0));
        assert!((c.logical_of_time(s.t) - 220.0).abs() < 1e-9);
        let r = dr(Kind::Rect, &[(t, p), (c.bars[210].t as f64, p + 30.0)]);
        let hs = c.handles(&r);
        assert_eq!(hs.len(), 4);
        assert_eq!((hs[2].0, hs[2].1), (hs[0].0, hs[1].1));
        // channel: the parallel's handles sit at the base line's ends, shifted by the offset
        let ch = dr(Kind::Channel, &[(t, p), (c.bars[220].t as f64, p + 20.0), (c.bars[210].t as f64, p + 25.0)]);
        assert!((c.channel_offset(&ch) - 15.0).abs() < 1e-9);
        let hs = c.handles(&ch);
        assert!((hs[2].1 - c.y_of(p + 15.0)).abs() < 1e-3 && (hs[3].1 - c.y_of(p + 35.0)).abs() < 1e-3);
    }

    #[test]
    fn every_kind_renders_and_changes_pixels() {
        let mut c = chart();
        let t = |i: usize| c.bars[i].t as f64;
        let p = c.bars[330].c;
        let kinds = [
            (Kind::Trend, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Ray, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Extended, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Arrow, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Hline, vec![(t(300), p)]),
            (Kind::Hray, vec![(t(300), p)]),
            (Kind::Vline, vec![(t(320), p)]),
            (Kind::Rect, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Ellipse, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Channel, vec![(t(300), p), (t(340), p + 20.0), (t(300), p + 10.0)]),
            (Kind::Fib, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Fibext, vec![(t(300), p), (t(320), p + 20.0), (t(330), p + 5.0)]),
            (Kind::Long, vec![(t(300), p), (t(340), p - 10.0), (t(340), p + 20.0)]),
            (Kind::Short, vec![(t(300), p), (t(340), p + 10.0), (t(340), p - 20.0)]),
            (Kind::Text, vec![(t(320), p)]),
            (Kind::Callout, vec![(t(310), p), (t(330), p + 15.0)]),
            (Kind::Path, vec![(t(300), p), (t(310), p + 15.0), (t(330), p - 5.0)]),
            (Kind::Brush, vec![(t(300), p), (t(302), p + 3.0), (t(305), p + 1.0)]),
            (Kind::Prange, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Drange, vec![(t(300), p), (t(340), p + 20.0)]),
            (Kind::Measure, vec![(t(300), p), (t(340), p - 20.0)]),
        ];
        c.drawings.unit = "pips".into();
        c.drawings.pip = 0.1;
        let base = c.render().to_vec();
        for (k, pts) in kinds {
            let mut d = dr(k, &pts);
            d.text = "Note".into();
            c.drawings.items = vec![d];
            c.drawings.sel = vec![format!("{k:?}")];
            let px = c.render().to_vec();
            assert!(px.iter().zip(&base).filter(|(a, b)| a != b).count() > 50, "{k:?} drew nothing");
            let hits = c.handles(&c.drawings.items[0]);
            assert_eq!(hits.is_empty(), k == Kind::Brush, "{k:?} handles");
        }
        // unknown kinds and short point lists are skipped without panicking
        c.drawings.items = vec![dr(Kind::Other, &[]), dr(Kind::Channel, &[(c.bars[1].t as f64, p)])];
        assert_eq!(c.render(), &base[..]);
        // a channel being placed (two points) shows its first leg
        c.drawings.items = vec![dr(Kind::Channel, &[(c.bars[300].t as f64, p), (c.bars[340].t as f64, p + 20.0)])];
        assert_ne!(c.render(), &base[..]);
    }

    #[test]
    fn fib_settings_pick_levels_colours_direction_and_extension() {
        let mut c = chart();
        let (t1, t2) = (c.bars[300].t as f64, c.bars[340].t as f64);
        let mut d = dr(Kind::Fib, &[(t1, 100.0), (t2, 200.0)]);
        // classic look: default levels in the drawing's colour, 0 at the second point
        let st = d.fib_style();
        assert_eq!((st.levels.len(), st.one, st.label_h, st.profile), (FIB_LEVELS.len(), true, LabelH::Inside, true));
        let red = rgb(0xf2, 0x36, 0x45);
        let mut tv = FibStyle { levels: vec![
            FibLevel { v: 0.0, on: true, color: red },
            FibLevel { v: 0.5, on: false, color: red },
            FibLevel { v: 0.618, on: true, color: rgb(0x08, 0x99, 0x81) },
        ], one: false, label_h: LabelH::Right, ..st };
        d.fib = Some(tv.clone());
        let lines = c.fib_lines(&d, &tv);
        assert_eq!(lines.iter().map(|l| l.0).collect::<Vec<_>>(), vec![0.0, 0.618]); // the disabled 0.5 is skipped
        assert!((lines[0].1 - 200.0).abs() < 1e-9 && (lines[1].1 - 138.2).abs() < 1e-9);
        assert_eq!(lines[0].2, red); // per-level colour once "use one colour" is off
        tv.reverse = true;
        assert_eq!(c.fib_lines(&d, &tv)[0].1, 100.0);
        // extend right: the level lines (and the hit area) reach the price axis
        let pts: Vec<(f32, f32)> = d.pts.iter().map(|&p| c.xy(p)).collect();
        d.ext = Some(2);
        let (_, xr, ys) = c.fib_geom(&d, &pts);
        assert_eq!((xr, ys.len()), (c.plot_w(), 2));
        assert!(c.on_body(&d, c.plot_w() - 5.0, ys[0], 6.0));
        // background + per-level colours render differently from the classic look
        c.drawings.items = vec![dr(Kind::Fib, &[(t1, c.bars[300].l), (t2, c.bars[340].h)])];
        let classic = c.render().to_vec();
        c.drawings.items[0].fib = Some(FibStyle { bg: true, one: false, ..c.drawings.items[0].fib_style() });
        assert_ne!(c.render(), &classic[..]);
    }

    #[test]
    fn labels_use_glyphs_the_embedded_font_has() {
        let c = chart();
        for ch in ['·', '—', '−', '→'] {
            assert!(c.fonts.has(ch), "{ch}");
        }
        assert_eq!(fmt_dur(90.0 * 60.0), "1h 30m");
        assert_eq!(fmt_dur(2.0 * 86400.0 + 4.0 * 3600.0), "2d 4h");
        assert_eq!(fmt_dur(45.0 * 60.0), "45m");
    }
}
