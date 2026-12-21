//! The chart: bars, viewport (bar spacing + right offset), auto price scale, New York trading-day time axis, candles,
//! grid, axes, last-price label and legend — rendered into an RGBA pixmap at device resolution.
//! Coordinates in the API are CSS pixels; drawing happens in device pixels (CSS × dpr) for crisp output.

use tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Stroke, StrokeDash, Transform};

use crate::scale::{fmt_price, nice_ticks, step_digits};
use crate::series::{fmt_compact, heikin_ashi, Pane, PaneKind, ScaleMode, Series, Style};
use crate::text::{Fonts, Weight};
use crate::theme::{Rgba, Theme, DARK, LIGHT};
use crate::time::{civil_from_days, ny_local, trading_clock, DAY, MONTHS, WEEKDAYS};

#[path = "drawings.rs"]
pub mod drawings;
#[path = "ict.rs"]
pub mod ict;
#[path = "sessions.rs"]
pub mod sessions;
use drawings::DrawState;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bar {
    pub t: i64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    pub v: f64,
}

/// Annotations drawn over the candles (backtest screenshots). Times are unix seconds, prices in the chart's units;
/// `fit` = include in the auto price scale.
#[derive(Clone, Debug)]
pub enum Overlay {
    /// Vertical band over the whole plot height (a session window), drawn behind the candles.
    Band { t0: i64, t1: i64, fill: Rgba, label: Option<String> },
    /// Box between two times and prices (an FVG, a zone, the inversion candle, a position's risk/reward).
    Rect { t0: i64, t1: i64, p0: f64, p1: f64, fill: Rgba, stroke: Option<Rgba>, label: Option<String>, fit: bool },
    /// Horizontal level, optionally limited in time; `label` at its right end, `tag` = price tag on the axis.
    HLine { p: f64, t0: Option<i64>, t1: Option<i64>, color: Rgba, dash: bool, width: f32, label: Option<String>, tag: bool, fit: bool },
    /// Straight segment (a leg).
    Line { t0: i64, p0: f64, t1: i64, p1: f64, color: Rgba, width: f32, dash: bool },
    /// Arrow + text at a price: `below` = under the price pointing up.
    Marker { t: i64, p: f64, text: String, color: Rgba, below: bool },
    /// Text centred on a time, just above (or below) a price — BOS / CHoCH tags.
    Text { t: i64, p: f64, text: String, color: Rgba, above: bool },
    /// Text starting at a time, sitting on (above) or hanging under (below) a price — session box labels.
    Label { t: i64, p: f64, text: String, color: Rgba, above: bool, bold: bool },
}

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    Back,
    Front,
    Tags,
}

pub const AXIS_W: f32 = 72.0;
pub const AXIS_H: f32 = 28.0;
const FONT: f32 = 11.5;
const MIN_SPACING: f32 = 0.5;
/// Up to ~5 candles across a typical chart (TradingView lets you magnify that far).
const MAX_SPACING: f32 = 250.0;
/// Share of the height the panes under the chart may take together.
const PANES_MAX: f32 = 0.5;

pub struct Chart {
    pub w: f32,
    pub h: f32,
    pub dpr: f32,
    pub bars: Vec<Bar>,
    pub tf_secs: i64,
    pub symbol: String,
    pub digits: usize,
    /// CSS px between bar centres.
    pub spacing: f32,
    /// Empty bars between the last bar and the price axis (negative = last bar scrolled off to the right).
    pub right_offset: f32,
    pub theme: Theme,
    pub overlays: Vec<Overlay>,
    /// Draw the last-price line and tag (off for historical screenshots).
    pub show_last: bool,
    /// Candles opening at/after this time are drawn faded (screenshots: what happened after the entry).
    pub fade_after: Option<i64>,
    /// Extra text in the legend after symbol · timeframe.
    pub title: String,
    pub style: Style,
    pub mode: ScaleMode,
    pub inverted: bool,
    /// Price range follows the visible bars; off after the user stretches or drags the price scale.
    pub auto_scale: bool,
    /// Dotted 17:00 New York day breaks on intraday charts.
    pub session_breaks: bool,
    /// Legend drawn into the frame (screenshots, exports); the browser chart shows an HTML legend instead.
    pub legend: bool,
    /// Bar the legend describes (crosshair); None = the last bar.
    pub hover: Option<usize>,
    /// Line series on the main chart (moving averages), scaled with the price.
    pub lines: Vec<Series>,
    /// Panes under the main chart (volume, oscillators).
    pub panes: Vec<Pane>,
    /// User drawings (trend lines, shapes, Fibs, positions…) with the selection and hover state.
    pub drawings: DrawState,
    /// ICT overlays (FVG / IFVG, structure, liquidity, sessions) computed from the bars — see `ict.rs`.
    ict: ict::Ict,
    /// Session boxes (port of the TradingView indicator's Sessions group) — see `sessions.rs`.
    sessions: sessions::Sessions,
    /// Higher-timeframe bars for the ICT overlays (timeframe seconds → bars).
    htf: Vec<(i64, Vec<Bar>)>,
    ict_ov: Vec<Overlay>,
    ict_dirty: bool,
    pm: Pixmap,
    fonts: Fonts,
    lo: f64,
    hi: f64,
    pct_base: f64,
    shown: Vec<Bar>,
    info: String,
    /// Display time zone as (from unix time, UTC offset s) steps, oldest first; empty = New York. The trading day
    /// (daily candles, day breaks, sessions) stays 17:00 → 17:00 New York whatever zone the clock shows.
    pub tz: Vec<(i64, i64)>,
    /// Unix time now (the forming candle's countdown under the last-price tag); None = no countdown.
    pub now: Option<i64>,
    /// User candle colours (up, up wick, down, down wick) laid over the light / dark theme.
    colors: Option<[Rgba; 4]>,
}

/// Axis-aligned rectangle written straight into the premultiplied RGBA buffer (candles, grid and labels are all
/// axis-aligned; tiny-skia's general fill pipeline costs ~10 µs per call, this is a few memory writes).
fn rect(pm: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, c: Rgba) {
    let (pw, ph) = (pm.width() as i32, pm.height() as i32);
    let x0 = (x.round() as i32).clamp(0, pw);
    let y0 = (y.round() as i32).clamp(0, ph);
    let x1 = ((x + w).round() as i32).clamp(0, pw);
    let y1 = ((y + h).round() as i32).clamp(0, ph);
    if x0 >= x1 || y0 >= y1 {
        return;
    }
    let data = pm.data_mut();
    let a = c.a as u32;
    if a == 255 {
        let px = [c.r, c.g, c.b, 255];
        for yy in y0..y1 {
            let row = &mut data[((yy * pw + x0) * 4) as usize..((yy * pw + x1) * 4) as usize];
            for p in row.chunks_exact_mut(4) {
                p.copy_from_slice(&px);
            }
        }
    } else {
        let (sr, sg, sb) = (c.r as u32 * a, c.g as u32 * a, c.b as u32 * a);
        let ia = 255 - a;
        for yy in y0..y1 {
            let row = &mut data[((yy * pw + x0) * 4) as usize..((yy * pw + x1) * 4) as usize];
            for p in row.chunks_exact_mut(4) {
                p[0] = ((sr + p[0] as u32 * ia) / 255) as u8;
                p[1] = ((sg + p[1] as u32 * ia) / 255) as u8;
                p[2] = ((sb + p[2] as u32 * ia) / 255) as u8;
                p[3] = (a + p[3] as u32 * ia / 255) as u8;
            }
        }
    }
}

impl Chart {
    pub fn new(w: f32, h: f32, dpr: f32) -> Self {
        let dpr = dpr.max(0.5);
        let pm = Pixmap::new(((w * dpr).round() as u32).max(1), ((h * dpr).round() as u32).max(1)).expect("pixmap");
        Chart {
            w, h, dpr, bars: Vec::new(), tf_secs: 300, symbol: String::new(), digits: 2, spacing: 8.0, right_offset: 5.0,
            theme: LIGHT, overlays: Vec::new(), show_last: true, fade_after: None, title: String::new(), style: Style::Candles,
            mode: ScaleMode::Normal, inverted: false, auto_scale: true, session_breaks: true, legend: true, hover: None,
            lines: Vec::new(), panes: Vec::new(), drawings: DrawState::default(), ict: ict::Ict::default(), sessions: sessions::Sessions::default(), htf: Vec::new(),
            ict_ov: Vec::new(), ict_dirty: false, pm, fonts: Fonts::new(), lo: 0.0, hi: 1.0, pct_base: 1.0, shown: Vec::new(),
            info: String::new(), tz: Vec::new(), now: None, colors: None,
        }
    }

    /// Wall-clock seconds of `t` in the display time zone.
    pub fn clock(&self, t: i64) -> i64 {
        if self.tz.is_empty() {
            return ny_local(t);
        }
        let k = self.tz.partition_point(|&(from, _)| from <= t);
        t + self.tz[k.saturating_sub(1)].1
    }

    pub fn resize(&mut self, w: f32, h: f32, dpr: f32) {
        self.w = w;
        self.h = h;
        self.dpr = dpr.max(0.5);
        self.pm = Pixmap::new(((w * self.dpr).round() as u32).max(1), ((h * self.dpr).round() as u32).max(1)).expect("pixmap");
    }

    pub fn set_dark(&mut self, dark: bool) {
        self.theme = if dark { DARK } else { LIGHT };
        self.apply_colors();
    }

    /// Candle colours chosen by the user (up body, up wick, down body, down wick); None = the theme's.
    pub fn set_colors(&mut self, colors: Option<[Rgba; 4]>) {
        self.colors = colors;
        let dark = self.theme.bg == DARK.bg;
        self.theme = if dark { DARK } else { LIGHT };
        self.apply_colors();
    }

    fn apply_colors(&mut self) {
        if let Some([u, uw, d, dw]) = self.colors {
            (self.theme.up, self.theme.up_wick, self.theme.down, self.theme.down_wick) = (u, uw, d, dw);
        }
    }

    pub fn set_bars(&mut self, bars: Vec<Bar>, tf_secs: i64) {
        self.bars = bars;
        self.tf_secs = tf_secs.max(1);
        self.ict_dirty = true;
    }

    /// ICT overlays to show (all off by default).
    pub fn set_ict(&mut self, ict: ict::Ict) {
        self.ict = ict;
        self.ict_dirty = true;
    }

    /// Session boxes (off by default).
    pub fn set_sessions(&mut self, s: sessions::Sessions) {
        self.sessions = s;
        self.ict_dirty = true;
    }

    /// Higher-timeframe bars used by the ICT overlays (1H / 4H / D FVGs, previous day / week, opens).
    pub fn set_htf(&mut self, tf_secs: i64, bars: Vec<Bar>) {
        self.htf.retain(|(tf, _)| *tf != tf_secs);
        if !bars.is_empty() {
            self.htf.push((tf_secs, bars));
        }
        self.ict_dirty = true;
    }

    pub fn clear_htf(&mut self) {
        self.htf.clear();
        self.ict_dirty = true;
    }

    pub fn px_width(&self) -> u32 {
        self.pm.width()
    }
    pub fn px_height(&self) -> u32 {
        self.pm.height()
    }
    pub fn pixels(&self) -> &[u8] {
        self.pm.data()
    }

    fn plot_w(&self) -> f32 {
        (self.w - AXIS_W).max(10.0)
    }
    /// Height of everything above the time axis: the main chart plus the panes.
    fn total_h(&self) -> f32 {
        (self.h - AXIS_H).max(10.0)
    }
    /// Height of the main (price) chart.
    fn plot_h(&self) -> f32 {
        (self.total_h() - self.panes.iter().map(|p| p.height).sum::<f32>()).max(10.0)
    }
    /// Top (CSS y) of pane `k`.
    fn pane_top(&self, k: usize) -> f32 {
        self.plot_h() + self.panes[..k].iter().map(|p| p.height).sum::<f32>()
    }
    /// Panes never take more than half the height: shrink them proportionally when the chart gets small.
    fn fit_panes(&mut self) {
        let (sum, max) = (self.panes.iter().map(|p| p.height).sum::<f32>(), self.total_h() * PANES_MAX);
        if sum > max && sum > 0.0 {
            for p in &mut self.panes {
                p.height *= max / sum;
            }
        }
    }
    pub fn set_pane_height(&mut self, k: usize, h: f32) {
        if k < self.panes.len() {
            let others: f32 = self.panes.iter().enumerate().filter(|(j, _)| *j != k).map(|(_, p)| p.height).sum();
            self.panes[k].height = h.clamp(24.0, (self.total_h() * PANES_MAX - others).max(24.0));
        }
    }

    /// Bar `i` as drawn (Heikin Ashi when that style is on).
    fn bar_at(&self, i: usize) -> Bar {
        if self.style == Style::HeikinAshi && self.shown.len() == self.bars.len() { self.shown[i] } else { self.bars[i] }
    }

    /// CSS x of bar `i`'s centre.
    pub fn x_of(&self, i: f64) -> f32 {
        let n = self.bars.len() as f64;
        self.plot_w() - ((n - 1.0 - i) as f32 + self.right_offset) * self.spacing - self.spacing / 2.0
    }
    /// Fractional bar index under CSS x.
    pub fn index_at(&self, x: f32) -> f64 {
        let n = self.bars.len() as f64;
        n - 1.0 - ((self.plot_w() - self.spacing / 2.0 - x) / self.spacing - self.right_offset) as f64
    }
    fn visible(&self) -> Option<(usize, usize)> {
        if self.bars.is_empty() {
            return None;
        }
        let n = self.bars.len() as i64;
        let a = (self.index_at(0.0).floor() as i64 - 1).clamp(0, n - 1);
        let b = (self.index_at(self.plot_w()).ceil() as i64 + 1).clamp(0, n - 1);
        (a <= b).then_some((a as usize, b as usize))
    }
    /// Price → scale space (log or percent of the first visible close).
    fn tr(&self, p: f64) -> f64 {
        match self.mode {
            ScaleMode::Normal => p,
            ScaleMode::Log => p.max(1e-12).ln(),
            ScaleMode::Percent => (p / self.pct_base - 1.0) * 100.0,
        }
    }
    fn untr(&self, s: f64) -> f64 {
        match self.mode {
            ScaleMode::Normal => s,
            ScaleMode::Log => s.exp(),
            ScaleMode::Percent => self.pct_base * (1.0 + s / 100.0),
        }
    }
    /// CSS y of a scale-space value.
    fn y_s(&self, s: f64) -> f32 {
        let ph = self.plot_h() as f64;
        let f = (s - self.lo) / (self.hi - self.lo);
        (if self.inverted { f * ph } else { ph - f * ph }) as f32
    }
    pub fn y_of(&self, p: f64) -> f32 {
        self.y_s(self.tr(p))
    }
    pub fn price_at(&self, y: f32) -> f64 {
        let ph = self.plot_h() as f64;
        let f = if self.inverted { y as f64 / ph } else { (ph - y as f64) / ph };
        self.untr(self.lo + f * (self.hi - self.lo))
    }
    /// Price-axis text for a price: the price, or its percent change in percent mode.
    fn axis_text(&self, p: f64, digits: usize) -> String {
        if self.mode == ScaleMode::Percent {
            let s = self.tr(p);
            format!("{}{:.2}%", if s > 0.0 { "+" } else { "" }, s)
        } else {
            fmt_price(p, digits)
        }
    }

    /// Percent mode measures from the close of the first visible bar.
    fn sync_pct_base(&mut self) {
        if !self.bars.is_empty() {
            let first = (self.index_at(0.0).ceil().max(0.0) as usize).min(self.bars.len() - 1);
            self.pct_base = self.bar_at(first).c.max(1e-12);
        }
    }

    /// Change the scale mode; a manual price range keeps showing the same prices.
    pub fn set_scale(&mut self, mode: ScaleMode, inverted: bool) {
        let (pa, pb) = (self.untr(self.lo), self.untr(self.hi));
        self.mode = mode;
        self.inverted = inverted;
        if !self.auto_scale && pa.is_finite() && pb.is_finite() {
            self.sync_pct_base();
            (self.lo, self.hi) = (self.tr(pa), self.tr(pb));
        }
    }

    fn autoscale(&mut self) {
        let Some((a, b)) = self.visible() else { return };
        self.sync_pct_base();
        if !self.auto_scale {
            return;
        }
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        let mut add = |s: f64| {
            if s.is_finite() {
                lo = lo.min(s);
                hi = hi.max(s);
            }
        };
        let close_only = self.style.close_only();
        for i in a..=b {
            let bar = self.bar_at(i);
            if close_only {
                add(self.tr(bar.c));
            } else {
                add(self.tr(bar.l));
                add(self.tr(bar.h));
            }
            for s in &self.lines {
                if let Some(&v) = s.values.get(i) {
                    add(self.tr(v));
                }
            }
        }
        // overlays count only where they overlap the visible bars (old swing markers must not widen the scale)
        let (va, vb) = (self.bars[a].t, self.bars[b].t + self.tf_secs);
        let seen = |t0: i64, t1: i64| t0.min(t1) <= vb && t0.max(t1) >= va;
        for o in &self.overlays {
            let ps: &[f64] = match o {
                Overlay::Rect { p0, p1, fit: true, t0, t1, .. } if seen(*t0, *t1) => &[*p0, *p1],
                Overlay::HLine { p, fit: true, t0, t1, .. } if seen(t0.unwrap_or(i64::MIN), t1.unwrap_or(i64::MAX)) => std::slice::from_ref(p),
                Overlay::Line { p0, p1, t0, t1, .. } if seen(*t0, *t1) => &[*p0, *p1],
                Overlay::Marker { p, t, .. } if seen(*t, *t) => std::slice::from_ref(p),
                _ => &[],
            };
            for &p in ps {
                add(self.tr(p));
            }
        }
        if !(hi > lo) {
            hi = lo + if lo.is_finite() { lo.abs() * 1e-3 + 1e-9 } else { 1.0 };
            if !lo.is_finite() {
                lo = 0.0;
            }
        }
        let pad = (hi - lo) * 0.1;
        self.lo = lo - pad;
        self.hi = hi + pad;
    }

    /// Value range of each pane over the visible bars.
    fn autoscale_panes(&mut self, a: usize, b: usize) {
        let mut panes = std::mem::take(&mut self.panes);
        for p in &mut panes {
            let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
            match &p.kind {
                PaneKind::Volume => {
                    lo = 0.0;
                    let max = self.bars[a..=b].iter().map(|x| x.v).fold(0.0, f64::max);
                    hi = if max > 0.0 { max * 1.12 } else { 0.0 }; // no volume: (0, 1) below, no label
                }
                PaneKind::Lines { lines, levels } => {
                    for s in lines {
                        for &v in s.values.get(a..=b.min(s.values.len().saturating_sub(1))).unwrap_or(&[]) {
                            if v.is_finite() {
                                lo = lo.min(v);
                                hi = hi.max(v);
                            }
                        }
                    }
                    for &v in levels {
                        lo = lo.min(v);
                        hi = hi.max(v);
                    }
                    let pad = (hi - lo) * 0.08;
                    lo -= pad;
                    hi += pad;
                }
            }
            if !(hi > lo) {
                (lo, hi) = (0.0, 1.0);
            }
            (p.lo, p.hi) = (lo, hi);
        }
        self.panes = panes;
    }

    /// Stretch the price scale (dragging the price axis; positive dy = down = more range).
    pub fn stretch_price(&mut self, dy: f32) {
        self.auto_scale = false;
        let f = (dy as f64 * 0.006).exp();
        let (mid, half) = ((self.lo + self.hi) / 2.0, (self.hi - self.lo) / 2.0 * f);
        (self.lo, self.hi) = (mid - half, mid + half);
    }

    /// Move the price range with a vertical drag (only once the scale is manual, like TradingView).
    pub fn pan_price(&mut self, dy: f32) {
        if self.auto_scale {
            return;
        }
        let d = dy as f64 / self.plot_h() as f64 * (self.hi - self.lo) * if self.inverted { -1.0 } else { 1.0 };
        self.lo += d;
        self.hi += d;
    }

    /// Free drag up / down (cTrader): leaves auto-scale (from the range it last showed) and moves the price range.
    pub fn drag_price(&mut self, dy: f32) {
        self.auto_scale = false;
        self.pan_price(dy);
    }

    pub fn reset_scale(&mut self) {
        self.auto_scale = true;
    }

    /// Default zoom with the newest bar near the right edge.
    pub fn reset_view(&mut self) {
        self.spacing = 8.0;
        self.right_offset = 5.0;
        self.auto_scale = true;
        self.clamp_offset();
    }

    /// Centre the bar containing `t` (go to date).
    pub fn scroll_to_time(&mut self, t: i64) {
        if self.bars.is_empty() {
            return;
        }
        let i = self.bars.partition_point(|b| b.t <= t).saturating_sub(1);
        let n = self.bars.len() as f32;
        self.right_offset = (self.plot_w() / 2.0 - self.spacing / 2.0) / self.spacing - (n - 1.0 - i as f32);
        self.clamp_offset();
    }

    /// A live tick: updates the forming bar, or appends a new one (the view keeps its distance from the newest bar).
    pub fn update_last(&mut self, bar: Bar) {
        match self.bars.last_mut() {
            Some(last) if last.t == bar.t => *last = bar,
            Some(last) if last.t > bar.t => return,
            _ => self.bars.push(bar),
        }
        self.ict_dirty = true;
    }

    fn clamp_offset(&mut self) {
        let n = self.bars.len() as f32;
        let max = self.plot_w() / self.spacing - 2.0; // keep at least ~2 bars on screen
        self.right_offset = self.right_offset.clamp(-(n - 2.0).max(0.0), max.max(0.0));
    }

    /// Drag by `dx` CSS px (positive = drag right = older bars come into view).
    pub fn pan(&mut self, dx: f32) {
        self.right_offset -= dx / self.spacing;
        self.clamp_offset();
    }

    /// Zoom by `factor` (> 1 = zoom in) keeping the bar under CSS x fixed.
    pub fn zoom(&mut self, factor: f32, x: f32) {
        let i = self.index_at(x);
        self.spacing = (self.spacing * factor).clamp(MIN_SPACING, MAX_SPACING);
        let n = self.bars.len() as f64;
        self.right_offset = ((self.plot_w() - self.spacing / 2.0 - x) / self.spacing) - (n - 1.0 - i) as f32;
        self.clamp_offset();
    }

    /// Zoom into the CSS box (x0, y0)–(x1, y1) of the main chart (TradingView's zoom-in tool): its time span fills the
    /// width and its price span the height (manual scale from then on). Returns false for a box too small to use.
    pub fn zoom_box(&mut self, x0: f32, y0: f32, x1: f32, y1: f32) -> bool {
        let (xa, xb, ya, yb) = (x0.min(x1), x0.max(x1), y0.min(y1).max(0.0), y0.max(y1).min(self.plot_h()));
        if self.bars.is_empty() || xb - xa < 6.0 || yb - ya < 6.0 {
            return false;
        }
        // prices at the box's top and bottom, read before the time zoom moves the percent base
        let ph = self.plot_h() as f64;
        let p_at = |y: f32| {
            let f = if self.inverted { y as f64 / ph } else { (ph - y as f64) / ph };
            self.untr(self.lo + f * (self.hi - self.lo))
        };
        let (pa, pb) = (p_at(ya), p_at(yb));
        let (la, lb) = (self.index_at(xa), self.index_at(xb));
        let pw = self.plot_w();
        self.spacing = (pw / (lb - la).max(1e-3) as f32).clamp(MIN_SPACING, MAX_SPACING);
        let mid = (la + lb) / 2.0;
        let n = self.bars.len() as f64;
        self.right_offset = (pw / 2.0 - self.spacing / 2.0) / self.spacing - (n - 1.0 - mid) as f32;
        self.clamp_offset();
        self.auto_scale = false;
        self.sync_pct_base();
        let (sa, sb) = (self.tr(pa), self.tr(pb));
        (self.lo, self.hi) = (sa.min(sb), sa.max(sb));
        true
    }

    /// The view (bar spacing, right offset, price range as prices, auto-scale) — kept by the terminal so "zoom out"
    /// can step back, even across a Log / % switch.
    pub fn view_state(&self) -> [f64; 5] {
        let (pa, pb) = (self.untr(self.lo), self.untr(self.hi));
        [self.spacing as f64, self.right_offset as f64, pa, pb, if self.auto_scale { 1.0 } else { 0.0 }]
    }

    pub fn set_view_state(&mut self, v: [f64; 5]) {
        self.spacing = (v[0] as f32).clamp(MIN_SPACING, MAX_SPACING);
        self.right_offset = v[1] as f32;
        self.clamp_offset();
        self.auto_scale = v[4] != 0.0;
        if v[2].is_finite() && v[3].is_finite() {
            self.sync_pct_base();
            let (sa, sb) = (self.tr(v[2]), self.tr(v[3]));
            (self.lo, self.hi) = (sa.min(sb), sa.max(sb));
        }
    }

    /// Show bars with open time in [from, to] across the plot, with `margin` empty bars on the right.
    pub fn fit_time(&mut self, from: i64, to: i64, margin: f32) {
        if self.bars.is_empty() {
            return;
        }
        let a = self.bars.partition_point(|b| b.t < from);
        let b = self.bars.partition_point(|b| b.t <= to).saturating_sub(1).max(a);
        let count = (b - a + 1) as f32 + margin;
        self.spacing = (self.plot_w() / count).clamp(MIN_SPACING, MAX_SPACING);
        self.right_offset = (self.bars.len() - 1 - b) as f32 * -1.0 + margin;
        self.clamp_offset();
    }

    /// Time-axis label rank of bar `i` vs the bar before it: 8 year · 7 month · 6 trading day · 5 12h · 4 4h · 3 1h
    /// · 2 30m · 1 15m · 0 5m · −1 none.
    fn rank(&self, i: usize) -> i32 {
        let b = self.bars[i].t;
        if i == 0 {
            return 6;
        }
        let a = self.bars[i - 1].t;
        let (da, db) = (trading_clock(a).div_euclid(DAY), trading_clock(b).div_euclid(DAY));
        if da != db {
            let ((ya, ma, _), (yb, mb, _)) = (civil_from_days(da), civil_from_days(db));
            return if ya != yb { 8 } else if ma != mb { 7 } else { 6 };
        }
        if self.tf_secs >= DAY {
            return -1;
        }
        let m = self.clock(b).rem_euclid(DAY) / 60;
        let ma = self.clock(a).rem_euclid(DAY) / 60;
        let crossed = |k: i64| m / k != ma / k || (m - ma) >= k;
        if crossed(720) { 5 } else if crossed(240) { 4 } else if crossed(60) { 3 } else if crossed(30) { 2 } else if crossed(15) { 1 } else if crossed(5) { 0 } else { -1 }
    }

    fn time_label(&self, i: usize, rank: i32) -> String {
        let t = self.bars[i].t;
        let (y, m, d) = civil_from_days(trading_clock(t).div_euclid(DAY));
        match rank {
            8 => y.to_string(),
            7 => MONTHS[(m - 1) as usize].to_string(),
            6 => d.to_string(),
            _ => {
                let mins = self.clock(t).rem_euclid(DAY) / 60;
                format!("{:02}:{:02}", mins / 60, mins % 60)
            }
        }
    }

    /// Time left in the forming candle ("42:07", "01:26:12", "3d 05h"), None when the last candle is closed.
    pub fn countdown(&self) -> Option<String> {
        let (now, last) = (self.now?, self.bars.last()?);
        let left = last.t + self.tf_secs - now;
        (left > 0 && now >= last.t).then(|| fmt_countdown(left))
    }

    /// Full date/time label for the crosshair (display time zone; trading date for daily candles).
    pub fn crosshair_time(&self, t: i64) -> String {
        let local = self.clock(t);
        let (y, m, d) = civil_from_days(local.div_euclid(DAY));
        let wd = WEEKDAYS[local.div_euclid(DAY).rem_euclid(7) as usize];
        if self.tf_secs >= DAY {
            let (y, m, d) = civil_from_days(trading_clock(t).div_euclid(DAY));
            return format!("{wd} {d} {} '{:02}", MONTHS[(m - 1) as usize], y % 100);
        }
        let mins = local.rem_euclid(DAY) / 60;
        format!("{wd} {d} {} '{:02}  {:02}:{:02}", MONTHS[(m - 1) as usize], y % 100, mins / 60, mins % 60)
    }

    /// Renders the whole chart; returns RGBA pixels (device size).
    /// Order: grids → main series and overlays → panes → axis strips (cover any bleed) → axis tags → legend.
    pub fn render(&mut self) -> &[u8] {
        let th = self.theme;
        self.pm.fill(th.bg.color());
        if self.bars.is_empty() {
            return self.pm.data();
        }
        self.fit_panes();
        self.shown = if self.style == Style::HeikinAshi { heikin_ashi(&self.bars) } else { Vec::new() };
        if self.ict_dirty {
            self.ict_dirty = false;
            let mut ov = sessions::build(self);
            ov.extend(ict::build(self));
            self.ict_ov = ov;
        }
        self.autoscale();
        let (d, pw, ph, th_all) = (self.dpr, self.plot_w(), self.plot_h(), self.total_h());
        let px = |v: f32| (v * d).round();
        let font = FONT * d;
        let (a, b) = self.visible().unwrap();
        self.autoscale_panes(a, b);
        let asc = self.fonts.ascent(font, Weight::Regular);
        let hair = d.round().max(1.0);

        // price ticks of the main chart (CSS y, label)
        let n_ticks = ((ph / 46.0) as usize).max(2);
        let mut ticks: Vec<(f32, String)> = Vec::new();
        match self.mode {
            ScaleMode::Percent => {
                let (vals, step) = nice_ticks(self.lo, self.hi, n_ticks);
                let dg = step_digits(step, 0).min(4);
                for s in vals {
                    ticks.push((self.y_s(s), format!("{}{:.*}%", if s > 0.0 { "+" } else { "" }, dg, s)));
                }
            }
            _ => {
                let (p0, p1) = (self.untr(self.lo), self.untr(self.hi));
                let (vals, step) = nice_ticks(p0.min(p1), p0.max(p1), n_ticks);
                let dg = step_digits(step, 0);
                let mut last_y = f32::NAN;
                for p in vals {
                    let y = self.y_of(p);
                    if (y - last_y).abs() < 18.0 {
                        continue; // log scale bunches ticks at one end
                    }
                    last_y = y;
                    ticks.push((y, fmt_price(p, dg)));
                }
            }
        }
        for (y, _) in &ticks {
            if (0.0..=ph).contains(y) {
                rect(&mut self.pm, 0.0, px(*y), px(pw), hair, th.grid);
            }
        }

        // time grid + labels (labels placed by rank, highest first, no overlaps): a rank level is used while it has at
        // most ~3× the labels that fit, the overlap check then thins it out evenly enough (TradingView shows day
        // numbers on 4H even when not every day fits)
        let max_labels = ((pw / 84.0) as usize).max(2);
        let ranks: Vec<(usize, i32)> = (a..=b).map(|i| (i, self.rank(i))).collect();
        let mut min_rank = 8;
        for r in (-1..=8).rev() {
            if ranks.iter().filter(|x| x.1 >= r).count() > max_labels * 3 {
                break;
            }
            min_rank = r;
        }
        let mut cands: Vec<(usize, i32)> = ranks.iter().copied().filter(|x| x.1 >= min_rank).collect();
        cands.sort_by_key(|x| -x.1);
        let mut placed: Vec<(f32, f32, usize, i32, String)> = Vec::new();
        for (i, r) in cands {
            let s = self.time_label(i, r);
            let wgt = if r >= 6 { Weight::SemiBold } else { Weight::Regular };
            let tw = self.fonts.width(&s, font, wgt) / d;
            let x = self.x_of(i as f64);
            let half = (tw / 2.0 + 8.0).max(32.0);
            let (l, rr) = (x - half, x + half);
            if x - tw / 2.0 - 4.0 < 0.0 || x + tw / 2.0 + 4.0 > pw || placed.iter().any(|p| !(rr <= p.0 || l >= p.1)) {
                continue;
            }
            placed.push((l, rr, i, r, s));
        }
        for (_, _, i, _, _) in &placed {
            let x = px(self.x_of(*i as f64));
            rect(&mut self.pm, x, 0.0, hair, px(th_all), th.grid);
        }

        // session breaks (17:00 New York) on intraday charts: dotted verticals through every pane
        if self.session_breaks && self.tf_secs < DAY {
            for &(i, r) in &ranks {
                if r >= 6 && i > 0 {
                    let x = px(self.x_of(i as f64 - 0.5));
                    let mut y = 0.0;
                    while y < px(th_all) {
                        rect(&mut self.pm, x, y, hair, (2.0 * d).round(), th.session);
                        y += (6.0 * d).round();
                    }
                }
            }
        }

        self.draw_overlays(Pass::Back);
        self.draw_series(a, b);
        for k in 0..self.lines.len() {
            let (values, color, width) = (std::mem::take(&mut self.lines[k].values), self.lines[k].color, self.lines[k].width);
            let pts: Vec<(f32, f32)> = (a..=b.min(values.len().saturating_sub(1)))
                .filter(|&i| values[i].is_finite())
                .map(|i| (self.x_of(i as f64) * d, self.y_of(values[i]) * d))
                .collect();
            self.polyline(&pts, color, width);
            self.lines[k].values = values;
        }
        self.draw_overlays(Pass::Front);

        // "what was known at the entry": dashed vertical line where the faded candles begin
        if let Some(f) = self.fade_after {
            let x = (self.x_at_time(f) * d).round();
            if x > 0.0 && x < px(pw) {
                let mut y = 0.0;
                while y < px(ph) {
                    rect(&mut self.pm, x, y, hair, (4.0 * d).round(), th.text_dim);
                    y += (8.0 * d).round();
                }
                self.fonts.draw(&mut self.pm, "after entry →", x + 5.0 * d, 56.0 * d, 10.5 * d, Weight::SemiBold, th.text_dim);
            }
        }
        self.draw_drawings();

        // panes under the main chart (their background also hides main-chart bleed with a manual scale)
        let pane_labels = self.draw_panes(a, b);

        // axis strips: time axis at the bottom, price axis on the right
        rect(&mut self.pm, 0.0, px(th_all), px(self.w), px(self.h) - px(th_all), th.bg);
        rect(&mut self.pm, px(pw), 0.0, px(self.w) - px(pw), px(th_all), th.bg);
        for (_, _, i, r, s) in &placed {
            let x = px(self.x_of(*i as f64));
            let wgt = if *r >= 6 { Weight::SemiBold } else { Weight::Regular };
            let tw = self.fonts.width(s, font, wgt);
            let col = if *r >= 6 { th.text } else { th.text_dim };
            self.fonts.draw(&mut self.pm, s, x - tw / 2.0, px(th_all + 18.0), font, wgt, col);
        }
        let last = *self.bars.last().unwrap();
        let last_y = self.y_of(last.c);
        let countdown = self.countdown();
        let below = if countdown.is_some() { 30.0 } else { 16.0 };
        for (y, s) in &ticks {
            if !(6.0..=ph - 6.0).contains(y) || (self.show_last && *y > last_y - 16.0 && *y < last_y + below) {
                continue;
            }
            self.fonts.draw(&mut self.pm, s, px(pw + 9.0), px(*y) + asc * 0.36, font, Weight::Regular, th.text_dim);
        }
        for (y, s) in pane_labels {
            self.fonts.draw(&mut self.pm, &s, px(pw + 9.0), px(y) + asc * 0.36, font * 0.92, Weight::Regular, th.text_dim);
        }
        rect(&mut self.pm, px(pw), 0.0, hair, px(self.h), th.axis_line);
        rect(&mut self.pm, 0.0, px(th_all), px(self.w), hair, th.axis_line);
        self.draw_overlays(Pass::Tags);
        self.draw_drawing_tags();

        // last price: dashed line + label on the axis (the real close, also for Heikin Ashi)
        let prev = if self.bars.len() > 1 { self.bars[self.bars.len() - 2].c } else { last.o };
        let col = if last.c >= prev { th.up } else { th.down };
        if self.show_last {
            let y = px(self.y_of(last.c));
            if y >= 0.0 && y <= px(ph) {
                let mut x = 0.0;
                while x < px(pw) {
                    rect(&mut self.pm, x, y, (3.0 * d).round(), hair, Rgba { a: 170, ..col });
                    x += (6.0 * d).round();
                }
                let s = self.axis_text(last.c, self.digits);
                let lh = (20.0 * d).round();
                let extra = if countdown.is_some() { (14.0 * d).round() } else { 0.0 };
                rect(&mut self.pm, px(pw) + d, y - lh / 2.0, px(AXIS_W), lh + extra, col);
                self.fonts.draw(&mut self.pm, &s, px(pw + 9.0), y + asc * 0.36, font, Weight::SemiBold, th.label_text);
                if let Some(cd) = countdown {
                    self.fonts.draw(&mut self.pm, &cd, px(pw + 9.0), y + extra + asc * 0.32, font * 0.9, Weight::Regular, th.label_text);
                }
            }
        }

        // legend: symbol · timeframe, then the title (screenshots) or the hovered / last bar's OHLC
        if self.legend {
            let lb = self.hover.filter(|&i| i < self.bars.len()).map_or(self.bar_at(self.bars.len() - 1), |i| self.bar_at(i));
            let lcol = if lb.c >= lb.o { th.up } else { th.down };
            let tf = tf_name(self.tf_secs);
            let head = format!("{}  ·  {}", self.symbol, tf);
            let mut x = px(10.0);
            let base = px(20.0);
            let legend_w = self.fonts.width(&head, font * 1.05, Weight::SemiBold) + px(28.0)
                + if self.title.is_empty() { px(300.0) } else { self.fonts.width(&self.title, font, Weight::Regular) };
            rect(&mut self.pm, 0.0, 0.0, legend_w, px(30.0), Rgba { a: 225, ..th.bg });
            x = self.fonts.draw(&mut self.pm, &head, x, base, font * 1.05, Weight::SemiBold, th.text) + px(14.0);
            if !self.title.is_empty() {
                let title = self.title.clone();
                self.fonts.draw(&mut self.pm, &title, x, base, font, Weight::Regular, th.text_dim);
            } else {
                for (k, v) in [("O", lb.o), ("H", lb.h), ("L", lb.l), ("C", lb.c)] {
                    x = self.fonts.draw(&mut self.pm, k, x, base, font, Weight::Regular, th.text_dim) + px(3.0);
                    x = self.fonts.draw(&mut self.pm, &fmt_price(v, self.digits), x, base, font, Weight::SemiBold, lcol) + px(10.0);
                }
            }
        }
        self.pm.data()
    }

    /// The main price series in the chosen style.
    fn draw_series(&mut self, a: usize, b: usize) {
        let th = self.theme;
        let d = self.dpr;
        let px = |v: f32| (v * d).round();
        let sp = self.spacing * d;
        let mut bw = (self.spacing * 0.74 * d).round().max(1.0);
        if bw >= 3.0 && (bw as i32) % 2 == 0 {
            bw -= 1.0;
        }
        let ww = d.round().max(1.0).min(bw);
        let fade = |c: Rgba| {
            let m = |a: u8, b: u8| (a as f32 * 0.3 + b as f32 * 0.7).round() as u8;
            Rgba { r: m(c.r, th.bg.r), g: m(c.g, th.bg.g), b: m(c.b, th.bg.b), a: 255 }
        };
        if self.style.close_only() {
            let pts: Vec<(f32, f32)> = (a..=b).map(|i| (self.x_of(i as f64) * d, self.y_of(self.bars[i].c) * d)).collect();
            let ph = self.plot_h() * d;
            match self.style {
                Style::Area => {
                    self.fill_under(&pts, ph, Rgba { a: 46, ..th.up }, None);
                    self.polyline(&pts, th.up, 2.0);
                }
                Style::Baseline => {
                    let base_y = ph / 2.0; // the middle of the price scale, like TradingView's default
                    // colours follow the price: on an inverted scale the upper half holds the lower prices
                    let (top_c, bot_c) = if self.inverted { (th.down, th.up) } else { (th.up, th.down) };
                    self.fill_under(&pts, base_y, Rgba { a: 46, ..top_c }, Some((0.0, base_y)));
                    self.fill_under(&pts, base_y, Rgba { a: 40, ..bot_c }, Some((base_y, ph)));
                    self.polyline_clipped(&pts, top_c, 2.0, (0.0, base_y));
                    self.polyline_clipped(&pts, bot_c, 2.0, (base_y, ph));
                    let mut x = 0.0;
                    while x < px(self.plot_w()) {
                        rect(&mut self.pm, x, base_y.round(), (3.0 * d).round(), d.round().max(1.0), th.text_dim);
                        x += (7.0 * d).round();
                    }
                }
                _ => self.polyline(&pts, th.up, 2.0),
            }
            return;
        }
        for i in a..=b {
            let bar = self.bar_at(i);
            let xc = self.x_of(i as f64) * d;
            let up = bar.c >= bar.o;
            let (mut body, mut wick) = if up { (th.up, th.up_wick) } else { (th.down, th.down_wick) };
            if self.fade_after.is_some_and(|f| bar.t >= f) {
                (body, wick) = (fade(body), fade(wick));
            }
            let left = (xc - bw / 2.0).round();
            let wl = left + ((bw - ww) / 2.0).floor();
            let (yh, yl) = (px(self.y_of(bar.h)), px(self.y_of(bar.l)));
            let (yo, yc) = (px(self.y_of(bar.o)), px(self.y_of(bar.c)));
            let (top, bot) = (yo.min(yc), yo.max(yc));
            let (yh, yl) = (yh.min(yl), yh.max(yl)); // inverted scale: the high is drawn below the low
            if self.style == Style::Bars {
                let tick = (bw / 2.0).round().max(1.0);
                let col = body;
                rect(&mut self.pm, wl, yh, ww, (yl - yh).max(1.0), col);
                rect(&mut self.pm, wl - tick + ww, yo, tick, ww, col);
                rect(&mut self.pm, wl, yc, tick, ww, col);
                continue;
            }
            rect(&mut self.pm, wl, yh, ww, (yl - yh).max(1.0), wick);
            if sp >= 3.0 {
                let h = (bot - top).max(1.0);
                if self.style == Style::Hollow && up && bw >= 3.0 {
                    rect(&mut self.pm, left, top, bw, h, th.bg);
                    rect(&mut self.pm, left, top, bw, ww, body);
                    rect(&mut self.pm, left, top + h - ww, bw, ww, body);
                    rect(&mut self.pm, left, top, ww, h, body);
                    rect(&mut self.pm, left + bw - ww, top, ww, h, body);
                } else {
                    rect(&mut self.pm, left, top, bw, h, body);
                }
            }
        }
    }

    /// Panes under the main chart; returns their price-axis labels (CSS y, text).
    fn draw_panes(&mut self, a: usize, b: usize) -> Vec<(f32, String)> {
        let th = self.theme;
        let (d, pw) = (self.dpr, self.plot_w());
        let px = |v: f32| (v * d).round();
        let hair = d.round().max(1.0);
        let mut labels = Vec::new();
        let mut top = self.plot_h();
        let panes = std::mem::take(&mut self.panes);
        for p in &panes {
            let h = p.height;
            rect(&mut self.pm, 0.0, px(top), px(pw), px(top + h) - px(top), th.bg);
            for &(i, r) in &(a..=b).map(|i| (i, self.rank(i))).collect::<Vec<_>>() {
                if self.session_breaks && self.tf_secs < DAY && r >= 6 && i > 0 {
                    let x = px(self.x_of(i as f64 - 0.5));
                    let mut y = px(top);
                    while y < px(top + h) {
                        rect(&mut self.pm, x, y, hair, (2.0 * d).round(), th.session);
                        y += (6.0 * d).round();
                    }
                }
            }
            rect(&mut self.pm, 0.0, px(top), px(self.w), hair, th.axis_line);
            let inner = (h - 8.0).max(4.0);
            let y_of = |v: f64| top + 6.0 + (inner - ((v - p.lo) / (p.hi - p.lo)) as f32 * inner);
            match &p.kind {
                PaneKind::Volume => {
                    let mut bw = (self.spacing * 0.74 * d).round().max(1.0);
                    if bw >= 3.0 && (bw as i32) % 2 == 0 {
                        bw -= 1.0;
                    }
                    let base = px(top + h);
                    for i in a..=b {
                        let bar = self.bars[i];
                        let col = if bar.c >= bar.o { Rgba { a: 110, ..th.up } } else { Rgba { a: 90, ..th.down } };
                        let y = px(y_of(bar.v));
                        let left = (self.x_of(i as f64) * d - bw / 2.0).round();
                        rect(&mut self.pm, left, y, bw, (base - y).max(1.0), col);
                    }
                    if self.bars[a..=b].iter().any(|x| x.v > 0.0) {
                        labels.push((top + 12.0, fmt_compact(p.hi / 1.12)));
                    }
                }
                PaneKind::Lines { lines, levels } => {
                    for &lv in levels {
                        let y = px(y_of(lv));
                        let mut x = 0.0;
                        while x < px(pw) {
                            rect(&mut self.pm, x, y, (3.0 * d).round(), hair, th.text_dim);
                            x += (7.0 * d).round();
                        }
                        labels.push((y_of(lv), format!("{lv:.0}")));
                    }
                    for s in lines {
                        let pts: Vec<(f32, f32)> = (a..=b.min(s.values.len().saturating_sub(1)))
                            .filter(|&i| s.values[i].is_finite())
                            .map(|i| (self.x_of(i as f64) * d, y_of(s.values[i]) * d))
                            .collect();
                        self.polyline(&pts, s.color, s.width);
                    }
                    if levels.is_empty() {
                        let (vals, step) = nice_ticks(p.lo, p.hi, ((h / 40.0) as usize).max(1));
                        let dg = step_digits(step, 0).min(4);
                        for v in vals {
                            labels.push((y_of(v), format!("{v:.dg$}")));
                        }
                    }
                }
            }
            top += h;
        }
        self.panes = panes;
        labels.retain(|(y, _)| *y > 0.0);
        labels
    }

    fn line_paint(color: Rgba) -> Paint<'static> {
        let mut paint = Paint::default();
        paint.set_color(color.color());
        paint.anti_alias = true;
        paint
    }

    /// Anti-aliased polyline through device-pixel points.
    fn polyline(&mut self, pts: &[(f32, f32)], color: Rgba, width: f32) {
        if pts.len() < 2 {
            return;
        }
        let mut pb = PathBuilder::new();
        pb.move_to(pts[0].0, pts[0].1);
        for p in &pts[1..] {
            pb.line_to(p.0, p.1);
        }
        if let Some(path) = pb.finish() {
            let st = Stroke { width: width * self.dpr, line_join: tiny_skia::LineJoin::Round, ..Stroke::default() };
            self.pm.stroke_path(&path, &Self::line_paint(color), &st, Transform::identity(), None);
        }
    }

    /// Device-pixel mask keeping rows y0..y1.
    fn band_mask(&self, y0: f32, y1: f32) -> Option<tiny_skia::Mask> {
        let mut m = tiny_skia::Mask::new(self.pm.width(), self.pm.height())?;
        let r = tiny_skia::Rect::from_ltrb(0.0, y0.max(0.0), self.pm.width() as f32, y1.max(y0 + 1.0))?;
        m.fill_path(&PathBuilder::from_rect(r), FillRule::Winding, false, Transform::identity());
        Some(m)
    }

    fn polyline_clipped(&mut self, pts: &[(f32, f32)], color: Rgba, width: f32, band: (f32, f32)) {
        if pts.len() < 2 {
            return;
        }
        let Some(mask) = self.band_mask(band.0, band.1) else { return };
        let mut pb = PathBuilder::new();
        pb.move_to(pts[0].0, pts[0].1);
        for p in &pts[1..] {
            pb.line_to(p.0, p.1);
        }
        if let Some(path) = pb.finish() {
            let st = Stroke { width: width * self.dpr, line_join: tiny_skia::LineJoin::Round, ..Stroke::default() };
            self.pm.stroke_path(&path, &Self::line_paint(color), &st, Transform::identity(), Some(&mask));
        }
    }

    /// Fills between the line and the horizontal `base` (device px), optionally only inside a row band.
    fn fill_under(&mut self, pts: &[(f32, f32)], base: f32, color: Rgba, band: Option<(f32, f32)>) {
        if pts.len() < 2 {
            return;
        }
        let mut pb = PathBuilder::new();
        pb.move_to(pts[0].0, base);
        for p in pts {
            pb.line_to(p.0, p.1);
        }
        pb.line_to(pts[pts.len() - 1].0, base);
        pb.close();
        let Some(path) = pb.finish() else { return };
        let mask = band.and_then(|(y0, y1)| self.band_mask(y0, y1));
        let mut paint = Self::line_paint(color);
        paint.anti_alias = false;
        self.pm.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), mask.as_ref());
    }

    /// CSS x of time `t`: proportionally inside its bar, extrapolated with the timeframe beyond the data.
    pub fn x_at_time(&self, t: i64) -> f32 {
        let n = self.bars.len();
        if n == 0 {
            return 0.0;
        }
        let tf = self.tf_secs as f64;
        let i = self.bars.partition_point(|b| b.t <= t);
        let f = if i == 0 {
            (t - self.bars[0].t) as f64 / tf
        } else {
            let b = self.bars[i - 1];
            let frac = (t - b.t) as f64 / tf;
            (i - 1) as f64 + if i == n { frac } else { frac.min(1.0) }
        };
        self.x_of(f - 0.5)
    }

    /// Text on a filled box; `right` = the box ends at x, otherwise it starts there (device px, y = box centre).
    fn tag(&mut self, s: &str, x: f32, y: f32, bg: Rgba, right: bool) {
        let d = self.dpr;
        let size = 10.5 * d;
        let tw = self.fonts.width(s, size, Weight::SemiBold);
        let (w, h) = (tw + 12.0 * d, (17.0 * d).round());
        let x0 = if right { x - w } else { x };
        rect(&mut self.pm, x0, y - h / 2.0, w, h, bg);
        let lum = 0.299 * bg.r as f32 + 0.587 * bg.g as f32 + 0.114 * bg.b as f32;
        let fg = if lum > 165.0 && bg.a > 200 { Rgba { r: 0x16, g: 0x16, b: 0x14, a: 255 } } else { Rgba { r: 255, g: 255, b: 255, a: 255 } };
        let asc = self.fonts.ascent(size, Weight::SemiBold);
        self.fonts.draw(&mut self.pm, s, x0 + 6.0 * d, y + asc * 0.36, size, Weight::SemiBold, fg);
    }

    fn stroke_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, color: Rgba, width: f32, dash: bool) {
        let d = self.dpr;
        let mut pb = PathBuilder::new();
        pb.move_to(x0, y0);
        pb.line_to(x1, y1);
        let Some(path) = pb.finish() else { return };
        let mut paint = Paint::default();
        paint.set_color(color.color());
        paint.anti_alias = true;
        let mut st = Stroke { width: width * d, ..Stroke::default() };
        if dash {
            st.dash = StrokeDash::new(vec![6.0 * d, 4.0 * d], 0.0);
        }
        self.pm.stroke_path(&path, &paint, &st, Transform::identity(), None);
    }

    /// Back pass (bands, box fills) under the candles; front pass (box outlines, lines, levels, markers) over them;
    /// tags pass (price tags of levels) on the price axis after its strip is drawn.
    fn draw_overlays(&mut self, pass: Pass) {
        let front = pass == Pass::Front;
        let ovs = std::mem::take(&mut self.overlays);
        let ict = std::mem::take(&mut self.ict_ov);
        let th = self.theme;
        let (d, pw, ph) = (self.dpr, self.plot_w(), self.plot_h());
        let cx = |x: f32| x.clamp(0.0, pw);
        let small = 10.5 * d;
        for o in ict.iter().chain(ovs.iter()) {
            match o {
                Overlay::Band { t0, t1, fill, label } if pass == Pass::Back => {
                    let (x0, x1) = (cx(self.x_at_time(*t0)), cx(self.x_at_time(*t1)));
                    if x1 > x0 {
                        rect(&mut self.pm, x0 * d, 0.0, (x1 - x0) * d, ph * d, *fill);
                        if let Some(s) = label {
                            self.fonts.draw(&mut self.pm, s, (x0 + 6.0) * d, 40.0 * d, small, Weight::SemiBold, th.text_dim);
                        }
                    }
                }
                Overlay::Rect { t0, t1, p0, p1, fill, stroke, label, .. } if pass != Pass::Tags => {
                    let (x0, x1) = (cx(self.x_at_time(*t0)), cx(self.x_at_time(*t1)));
                    let (ya, yb) = (self.y_of(p0.max(*p1)).clamp(0.0, ph), self.y_of(p0.min(*p1)).clamp(0.0, ph));
                    if x1 <= x0 || yb <= ya {
                        continue;
                    }
                    let (x0, x1, ya, yb) = ((x0 * d).round(), (x1 * d).round(), (ya * d).round(), (yb * d).round());
                    if !front {
                        rect(&mut self.pm, x0, ya, x1 - x0, (yb - ya).max(1.0), *fill);
                    } else {
                        if let Some(c) = stroke {
                            let lw = d.round().max(1.0);
                            rect(&mut self.pm, x0, ya, x1 - x0, lw, *c);
                            rect(&mut self.pm, x0, yb - lw, x1 - x0, lw, *c);
                            rect(&mut self.pm, x0, ya, lw, yb - ya, *c);
                            rect(&mut self.pm, x1 - lw, ya, lw, yb - ya, *c);
                        }
                        if let Some(s) = label {
                            let col = stroke.unwrap_or(th.text_dim);
                            let asc = self.fonts.ascent(small, Weight::SemiBold);
                            self.fonts.draw(&mut self.pm, s, x0 + 5.0 * d, ya + asc + 4.0 * d, small, Weight::SemiBold, Rgba { a: 255, ..col });
                        }
                    }
                }
                Overlay::HLine { p, t0, t1, color, dash, width, label, tag, .. } if pass != Pass::Back => {
                    let y = self.y_of(*p);
                    if !(0.0..=ph).contains(&y) {
                        continue;
                    }
                    let x0 = t0.map_or(0.0, |t| cx(self.x_at_time(t)));
                    let x1 = t1.map_or(pw, |t| cx(self.x_at_time(t)));
                    if x1 <= x0 {
                        continue;
                    }
                    let yy = (y * d).round() + 0.5;
                    if front {
                        self.stroke_line(x0 * d, yy, x1 * d, yy, *color, *width, *dash);
                        if let Some(s) = label {
                            self.tag(s, x1 * d - 2.0 * d, yy, *color, true);
                        }
                    } else if *tag {
                        let s = self.axis_text(*p, self.digits);
                        self.tag(&s, (pw + 1.0) * d, yy, *color, false);
                    }
                }
                Overlay::Line { t0, p0, t1, p1, color, width, dash } if front => {
                    let (xa, xb) = (self.x_at_time(*t0), self.x_at_time(*t1));
                    let (ya, yb) = (self.y_of(*p0), self.y_of(*p1));
                    self.stroke_line(cx(xa) * d, ya * d, cx(xb) * d, yb * d, *color, *width, *dash);
                }
                Overlay::Marker { t, p, text, color, below } if front => {
                    let below = &(*below != self.inverted); // "under the price" is above it on an inverted scale
                    let (x, y) = (self.x_at_time(*t) * d, self.y_of(*p) * d);
                    if x < 0.0 || x > pw * d {
                        continue;
                    }
                    let (s, g) = (5.0 * d, 3.0 * d);
                    let mut pb = PathBuilder::new();
                    if *below {
                        pb.move_to(x, y + g);
                        pb.line_to(x - s, y + g + s * 1.6);
                        pb.line_to(x + s, y + g + s * 1.6);
                    } else {
                        pb.move_to(x, y - g);
                        pb.line_to(x - s, y - g - s * 1.6);
                        pb.line_to(x + s, y - g - s * 1.6);
                    }
                    pb.close();
                    if let Some(path) = pb.finish() {
                        let mut paint = Paint::default();
                        paint.set_color(color.color());
                        paint.anti_alias = true;
                        self.pm.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
                    }
                    let tw = self.fonts.width(text, small, Weight::SemiBold);
                    let ty = if *below { y + g + s * 1.6 + 14.0 * d } else { y - g - s * 1.6 - 5.0 * d };
                    self.fonts.draw(&mut self.pm, text, x - tw / 2.0, ty, small, Weight::SemiBold, *color);
                }
                Overlay::Text { t, p, text, color, above } if front => {
                    let above = *above != self.inverted;
                    let (x, y) = (self.x_at_time(*t) * d, self.y_of(*p) * d);
                    if x < 0.0 || x > pw * d || y < 0.0 || y > ph * d {
                        continue;
                    }
                    let size = 10.0 * d;
                    let tw = self.fonts.width(text, size, Weight::SemiBold);
                    let ty = if above { y - 4.0 * d } else { y + self.fonts.ascent(size, Weight::SemiBold) + 3.0 * d };
                    self.fonts.draw(&mut self.pm, text, x - tw / 2.0, ty, size, Weight::SemiBold, *color);
                }
                Overlay::Label { t, p, text, color, above, bold } if front => {
                    let above = *above != self.inverted;
                    let (x, y) = (self.x_at_time(*t) * d, self.y_of(*p) * d);
                    if x > pw * d || y < -20.0 * d || y > (ph + 20.0) * d {
                        continue;
                    }
                    let (size, wgt) = (11.0 * d, if *bold { Weight::SemiBold } else { Weight::Regular });
                    let ty = if above { y - 3.0 * d } else { y + self.fonts.ascent(size, wgt) + 3.0 * d };
                    self.fonts.draw(&mut self.pm, text, x, ty, size, wgt, *color);
                }
                _ => {}
            }
        }
        self.overlays = ovs;
        self.ict_ov = ict;
    }

    /// Crosshair readout for CSS (x, y) as JSON: the snapped x (and y with the magnet), the pane under the pointer and
    /// its value label, the time label, the bar (as drawn) with the previous close, line values and pane values, and the
    /// layout (main chart height, pane tops) for the overlay canvas.
    pub fn info(&mut self, x: f32, y: f32, magnet: bool) -> &str {
        use std::fmt::Write;
        self.info.clear();
        if self.bars.is_empty() {
            self.info.push_str("{}");
            return &self.info;
        }
        let n = self.bars.len();
        let i = self.index_at(x).round().clamp(0.0, (n - 1) as f64) as usize;
        let b = self.bar_at(i);
        let prev_c = if i > 0 { self.bar_at(i - 1).c } else { b.o };
        let ph = self.plot_h();
        let pane = (0..self.panes.len()).rev().find(|&k| y >= self.pane_top(k)).map_or(-1, |k| k as i64);
        let mut yy = y;
        let label = if pane < 0 {
            if magnet {
                let cands: Vec<f64> = if self.style.close_only() { vec![b.c] } else { vec![b.o, b.h, b.l, b.c] };
                yy = cands.iter().map(|&p| self.y_of(p)).min_by(|a, c| (a - y).abs().total_cmp(&(c - y).abs())).unwrap_or(y);
            }
            let (_, step) = nice_ticks(self.lo, self.hi, ((ph / 46.0) as usize).max(2));
            let pd = if self.mode == ScaleMode::Normal { step_digits(step, 0).max(self.digits) } else { self.digits };
            self.axis_text(self.price_at(yy), pd)
        } else {
            let p = &self.panes[pane as usize];
            let top = self.pane_top(pane as usize);
            let inner = (p.height - 8.0).max(4.0);
            let v = p.lo + ((inner - (y - top - 6.0)) / inner) as f64 * (p.hi - p.lo);
            match p.kind {
                PaneKind::Volume => fmt_compact(v.max(0.0)),
                PaneKind::Lines { .. } => format!("{v:.2}"),
            }
        };
        let num = |v: f64| if v.is_finite() { format!("{v}") } else { "null".into() };
        let lines: Vec<String> = self.lines.iter().map(|s| num(s.values.get(i).copied().unwrap_or(f64::NAN))).collect();
        let panes: Vec<String> = self
            .panes
            .iter()
            .map(|p| match &p.kind {
                PaneKind::Volume => format!("[{}]", num(self.bars[i].v)),
                PaneKind::Lines { lines, .. } => {
                    format!("[{}]", lines.iter().map(|s| num(s.values.get(i).copied().unwrap_or(f64::NAN))).collect::<Vec<_>>().join(","))
                }
            })
            .collect();
        let tops: Vec<String> = (0..self.panes.len()).map(|k| format!("{:.1}", self.pane_top(k))).collect();
        let _ = write!(
            self.info,
            "{{\"i\":{i},\"t\":{},\"x\":{:.2},\"y\":{:.2},\"pane\":{pane},\"plot_w\":{:.1},\"plot_h\":{:.1},\"total_h\":{:.1},\
             \"pane_tops\":[{}],\"price\":\"{}\",\"time\":\"{}\",\"bar\":[{},{},{},{},{}],\"prev_c\":{},\"lines\":[{}],\"panes\":[{}],\
             \"o\":\"{}\",\"h\":\"{}\",\"l\":\"{}\",\"c\":\"{}\",\"up\":{}}}",
            b.t, self.x_of(i as f64), yy, self.plot_w(), ph, self.total_h(), tops.join(","), label, self.crosshair_time(b.t),
            num(b.o), num(b.h), num(b.l), num(b.c), num(self.bars[i].v), num(prev_c), lines.join(","), panes.join(","),
            fmt_price(b.o, self.digits), fmt_price(b.h, self.digits), fmt_price(b.l, self.digits), fmt_price(b.c, self.digits), b.c >= b.o
        );
        &self.info
    }

    pub fn last_info(&self) -> &str {
        &self.info
    }
}

pub fn tf_name(secs: i64) -> String {
    match secs {
        s if s % 604800 == 0 => format!("{}W", s / 604800),
        s if s % 86400 == 0 => format!("{}D", s / 86400),
        s if s % 3600 == 0 => format!("{}h", s / 3600),
        s => format!("{}m", s / 60),
    }
}

fn fmt_countdown(s: i64) -> String {
    let (d, h, m, sec) = (s / DAY, s % DAY / 3600, s % 3600 / 60, s % 60);
    if d > 0 {
        format!("{d}d {h:02}h")
    } else if h > 0 {
        format!("{h:02}:{m:02}:{sec:02}")
    } else {
        format!("{m:02}:{sec:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn walk(n: usize, tf: i64) -> Vec<Bar> {
        let mut p = 21000.0;
        let mut seed = 7u64;
        let t0 = 1797292800; // 15 Dec 2026 00:00 UTC
        (0..n)
            .map(|i| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                let r = ((seed >> 33) as f64 / (1u64 << 31) as f64) - 0.5;
                let o = p;
                p += r * 12.0;
                Bar { t: t0 + i as i64 * tf, o, h: o.max(p) + 3.0, l: o.min(p) - 3.0, c: p, v: 1.0 }
            })
            .collect()
    }

    #[test]
    fn pan_zoom_keep_the_anchor_bar_and_stay_in_range() {
        let mut c = Chart::new(1200.0, 600.0, 1.0);
        c.set_bars(walk(1000, 300), 300);
        let before = c.index_at(400.0);
        c.zoom(1.5, 400.0);
        assert!((c.index_at(400.0) - before).abs() < 1e-3);
        // dragging right brings older bars under the same x (like TradingView)
        let at = c.index_at(400.0);
        c.pan(120.0);
        assert!(c.index_at(400.0) < at);
        c.pan(1e9);
        assert!(c.visible().is_some());
        c.pan(-1e9);
        assert!(c.visible().is_some());
    }

    #[test]
    fn time_axis_ranks_mark_the_17h_new_york_day_break() {
        let mut c = Chart::new(1200.0, 600.0, 1.0);
        c.set_bars(walk(400, 300), 300);
        // 15 Dec 2026 22:00 UTC = 17:00 EST → a new trading day (rank 5)
        let i = c.bars.iter().position(|b| b.t == 1797292800 + 22 * 3600).unwrap();
        assert_eq!(c.rank(i), 6);
        assert_eq!(c.time_label(i, 6), "16");
        assert_eq!(c.rank(i + 12), 3); // 18:00 NY: a new hour
        assert_eq!(c.rank(i + 6), 2); // 17:30 NY: a half hour
        assert_eq!(c.time_label(i + 12, 3), "18:00");
    }

    #[test]
    fn zoom_box_fills_the_chart_with_the_box_and_the_view_can_be_restored() {
        let mut c = Chart::new(1200.0, 600.0, 1.0);
        c.set_bars(walk(1000, 300), 300);
        c.render();
        let before = c.view_state();
        let (x0, x1, y0, y1) = (400.0, 600.0, 200.0, 300.0);
        let (la, lb, pa, pb) = (c.index_at(x0), c.index_at(x1), c.price_at(y0), c.price_at(y1));
        assert!(c.zoom_box(x0, y0, x1, y1));
        assert!(!c.auto_scale);
        // the box's bars now span the plot width and its prices the plot height
        assert!((c.index_at(0.0) - la).abs() < 1.0 && (c.index_at(c.plot_w()) - lb).abs() < 1.0);
        assert!((c.price_at(0.0) - pa).abs() < 1e-6 && (c.price_at(c.plot_h()) - pb).abs() < 1e-6);
        assert!(!c.zoom_box(10.0, 10.0, 12.0, 300.0)); // a click, not a box
        c.set_view_state(before);
        let after = c.view_state();
        assert!(before.iter().zip(after).all(|(a, b)| (a - b).abs() < 1e-6));
    }

    #[test]
    fn zoom_box_keeps_its_prices_in_percent_mode_and_across_a_scale_switch() {
        let mut c = Chart::new(1200.0, 600.0, 1.0);
        c.set_bars(walk(1000, 300), 300);
        c.set_scale(ScaleMode::Percent, false);
        c.render();
        let (pa, pb) = (c.price_at(200.0), c.price_at(300.0));
        assert!(c.zoom_box(700.0, 200.0, 900.0, 300.0));
        c.render(); // re-bases percent on the new first bar
        assert!((c.price_at(0.0) - pa).abs() < 1e-6 && (c.price_at(c.plot_h()) - pb).abs() < 1e-6);
        let zoomed = c.view_state();
        c.set_scale(ScaleMode::Log, false);
        c.render();
        assert!((c.price_at(0.0) - pa).abs() < 1e-6 && (c.price_at(c.plot_h()) - pb).abs() < 1e-6);
        c.set_scale(ScaleMode::Normal, false);
        c.set_view_state(zoomed);
        c.render();
        assert!((c.price_at(0.0) - pa).abs() < 1e-6 && (c.price_at(c.plot_h()) - pb).abs() < 1e-6);
    }

    #[test]
    fn user_candle_colours_survive_a_theme_switch_and_can_be_cleared() {
        let mut c = Chart::new(400.0, 300.0, 1.0);
        let (g, r) = (crate::theme::rgb(0x26, 0xa6, 0x9a), crate::theme::rgb(0xef, 0x53, 0x50));
        c.set_colors(Some([g, g, r, r]));
        c.set_dark(true);
        assert_eq!((c.theme.up, c.theme.down_wick, c.theme.bg), (g, r, DARK.bg));
        c.set_colors(None);
        assert_eq!((c.theme.up, c.theme.down), (DARK.up, DARK.down));
    }

    #[test]
    fn display_time_zone_moves_the_clock_but_not_the_trading_day() {
        let mut c = Chart::new(1200.0, 600.0, 1.0);
        c.set_bars(walk(400, 300), 300);
        let i = c.bars.iter().position(|b| b.t == 1797292800 + 22 * 3600).unwrap(); // 17:00 NY
        c.tz = vec![(0, 3 * 3600)]; // Nairobi, UTC+3
        assert_eq!(c.rank(i), 6); // still the 17:00 New York day break
        assert_eq!(c.time_label(i + 12, 3), "02:00"); // 23:00 UTC
        assert_eq!(c.crosshair_time(c.bars[i].t), "Wed 16 Dec '26  01:00");
        // a zone with a step: the offset in force at the bar's time applies
        c.tz = vec![(0, 0), (1797292800 + 23 * 3600, 3600)];
        assert_eq!(c.time_label(i, 3), "22:00");
        assert_eq!(c.time_label(i + 12, 3), "00:00");
    }

    #[test]
    fn countdown_shows_the_time_left_in_the_forming_candle() {
        let mut c = Chart::new(800.0, 400.0, 1.0);
        c.set_bars(walk(50, 14400), 14400);
        let last = c.bars.last().unwrap().t;
        assert_eq!(c.countdown(), None);
        c.now = Some(last + 14400 - 5172);
        assert_eq!(c.countdown().as_deref(), Some("01:26:12"));
        c.now = Some(last + 14400 - 42);
        assert_eq!(c.countdown().as_deref(), Some("00:42"));
        c.now = Some(last + 14400 + 1); // closed (weekend, market shut)
        assert_eq!(c.countdown(), None);
        assert_eq!(fmt_countdown(3 * 86400 + 5 * 3600 + 7), "3d 05h");
        c.now = Some(last + 600);
        c.render();
    }

    #[test]
    fn every_style_and_scale_mode_renders_and_maps_prices_both_ways() {
        let mut c = Chart::new(1000.0, 600.0, 1.0);
        c.set_bars(walk(800, 300), 300);
        for style in 0..7 {
            c.style = Style::from_u32(style);
            for (mode, inverted) in [(0, false), (1, false), (2, false), (0, true)] {
                c.mode = ScaleMode::from_u32(mode);
                c.inverted = inverted;
                c.render();
                let p = c.bars[790].c;
                assert!((c.price_at(c.y_of(p)) - p).abs() < 1e-3, "style {style} mode {mode} inverted {inverted}"); // f32 pixels
            }
        }
        // inverted: a higher price sits lower on the screen
        c.style = Style::Candles;
        c.mode = ScaleMode::Normal;
        c.inverted = true;
        c.render();
        assert!(c.y_of(21100.0) > c.y_of(21000.0));
    }

    #[test]
    fn panes_take_height_and_the_crosshair_knows_where_it_is() {
        let mut c = Chart::new(1000.0, 600.0, 1.0);
        c.set_bars(walk(500, 300), 300);
        c.panes.push(Pane::new(PaneKind::Volume, 100.0));
        c.render();
        assert_eq!((c.total_h(), c.plot_h(), c.pane_top(0)), (572.0, 472.0, 472.0));
        // the volume bars are drawn inside the pane (not hidden under the time axis)
        let w = c.px_width() as usize;
        let painted = (480..570).any(|y| (0..900).any(|x| {
            let k = (y * w + x) * 4;
            c.pixels()[k..k + 3] != [0xfb, 0xfb, 0xf9] && c.pixels()[k..k + 3] != [c.theme.grid.r, c.theme.grid.g, c.theme.grid.b]
        }));
        assert!(painted);
        let x = c.x_of(450.0);
        let info: String = c.info(x, 520.0, false).to_string();
        assert!(info.contains("\"pane\":0") && info.contains("\"i\":450"), "{info}");
        // magnet: the crosshair y snaps to the nearest of the bar's open/high/low/close
        let b = c.bars[450];
        let y_hi = c.y_of(b.h);
        let info: String = c.info(x, y_hi + 1.5, true).to_string();
        assert!(info.contains(&format!("\"y\":{:.2}", y_hi)) && info.contains("\"pane\":-1"), "{info}");
        // panes never squeeze the price chart below half the height, even on a small chart
        c.set_pane_height(0, 10_000.0);
        assert!(c.plot_h() >= c.total_h() * 0.5 - 0.01);
        c.resize(400.0, 160.0, 1.0);
        c.render();
        assert!(c.plot_h() >= c.total_h() * 0.5 - 0.01);
    }

    #[test]
    fn live_ticks_go_to_date_and_manual_scale() {
        let mut c = Chart::new(1000.0, 600.0, 1.0);
        let bars = walk(300, 300);
        let last = *bars.last().unwrap();
        c.set_bars(bars, 300);
        c.update_last(Bar { c: last.c + 5.0, h: last.h + 5.0, ..last });
        assert_eq!((c.bars.len(), c.bars[299].c), (300, last.c + 5.0));
        c.update_last(Bar { t: last.t + 300, ..last });
        c.update_last(Bar { t: last.t - 300, ..last }); // older than the forming bar: ignored
        assert_eq!(c.bars.len(), 301);
        c.scroll_to_time(c.bars[100].t + 10);
        assert!((c.index_at(c.plot_w() / 2.0) - 100.0).abs() < 0.6);
        c.render();
        let (lo, hi) = (c.lo, c.hi);
        c.stretch_price(50.0);
        assert!(!c.auto_scale && c.hi - c.lo > hi - lo);
        let before = c.price_at(100.0);
        c.pan_price(40.0);
        assert!(c.price_at(100.0) > before); // dragging down shows higher prices at the same height
        c.render(); // a manual scale survives a frame
        assert!(!c.auto_scale);
        c.reset_scale();
        c.render();
        assert!((c.hi - hi).abs() < 1e-6);
        // an overlay far outside the visible bars does not widen the scale
        c.overlays.push(Overlay::Marker { t: c.bars[0].t, p: 1.0, text: String::new(), color: c.theme.up, below: true });
        c.render();
        assert!((c.hi - hi).abs() < 1e-6 && c.lo > 1.0);
    }

    #[test]
    fn renders_5000_bars_at_retina_resolution_quickly() {
        let mut c = Chart::new(1600.0, 900.0, 2.0);
        c.set_bars(walk(5000, 300), 300);
        c.symbol = "NAS100".into();
        c.digits = 1;
        c.render();
        let t = std::time::Instant::now();
        for k in 0..10 {
            c.pan(if k % 2 == 0 { 37.0 } else { -37.0 });
            c.render();
        }
        let ms = t.elapsed().as_secs_f64() * 100.0;
        println!("render 3200x1800: {ms:.2} ms/frame");
        assert_eq!(c.pixels().len(), 3200 * 1800 * 4);
    }
}
