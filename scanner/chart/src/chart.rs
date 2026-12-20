//! The chart: bars, viewport (bar spacing + right offset), auto price scale, New York trading-day time axis, candles,
//! grid, axes, last-price label and legend — rendered into an RGBA pixmap at device resolution.
//! Coordinates in the API are CSS pixels; drawing happens in device pixels (CSS × dpr) for crisp output.

use tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Stroke, StrokeDash, Transform};

use crate::scale::{fmt_price, nice_ticks, step_digits};
use crate::text::{Fonts, Weight};
use crate::theme::{Rgba, Theme, DARK, LIGHT};
use crate::time::{civil_from_days, ny_local, trading_clock, DAY, MONTHS, WEEKDAYS};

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
}

pub const AXIS_W: f32 = 72.0;
pub const AXIS_H: f32 = 28.0;
const FONT: f32 = 11.5;
const MIN_SPACING: f32 = 0.5;
const MAX_SPACING: f32 = 80.0;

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
    pm: Pixmap,
    fonts: Fonts,
    lo: f64,
    hi: f64,
    info: String,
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
            theme: LIGHT, overlays: Vec::new(), show_last: true, fade_after: None, title: String::new(), pm, fonts: Fonts::new(), lo: 0.0,
            hi: 1.0, info: String::new(),
        }
    }

    pub fn resize(&mut self, w: f32, h: f32, dpr: f32) {
        self.w = w;
        self.h = h;
        self.dpr = dpr.max(0.5);
        self.pm = Pixmap::new(((w * self.dpr).round() as u32).max(1), ((h * self.dpr).round() as u32).max(1)).expect("pixmap");
    }

    pub fn set_dark(&mut self, dark: bool) {
        self.theme = if dark { DARK } else { LIGHT };
    }

    pub fn set_bars(&mut self, bars: Vec<Bar>, tf_secs: i64) {
        self.bars = bars;
        self.tf_secs = tf_secs.max(1);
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
    fn plot_h(&self) -> f32 {
        (self.h - AXIS_H).max(10.0)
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
    pub fn y_of(&self, p: f64) -> f32 {
        let ph = self.plot_h() as f64;
        (ph - (p - self.lo) / (self.hi - self.lo) * ph) as f32
    }
    pub fn price_at(&self, y: f32) -> f64 {
        let ph = self.plot_h() as f64;
        self.lo + (ph - y as f64) / ph * (self.hi - self.lo)
    }

    fn autoscale(&mut self) {
        let Some((a, b)) = self.visible() else { return };
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for bar in &self.bars[a..=b] {
            lo = lo.min(bar.l);
            hi = hi.max(bar.h);
        }
        for o in &self.overlays {
            let ps: &[f64] = match o {
                Overlay::Rect { p0, p1, fit: true, .. } => &[*p0, *p1],
                Overlay::HLine { p, fit: true, .. } => std::slice::from_ref(p),
                Overlay::Line { p0, p1, .. } => &[*p0, *p1],
                Overlay::Marker { p, .. } => std::slice::from_ref(p),
                _ => &[],
            };
            for &p in ps {
                if p.is_finite() {
                    lo = lo.min(p);
                    hi = hi.max(p);
                }
            }
        }
        if !(hi > lo) {
            hi = lo + 1.0;
        }
        let pad = (hi - lo) * 0.1;
        self.lo = lo - pad;
        self.hi = hi + pad;
    }

    fn clamp_offset(&mut self) {
        let n = self.bars.len() as f32;
        let max = self.plot_w() / self.spacing - 2.0; // keep at least ~2 bars on screen
        self.right_offset = self.right_offset.clamp(-(n - 2.0).max(0.0), max.max(0.0));
    }

    /// Drag by `dx` CSS px (positive = drag right = older bars come into view).
    pub fn pan(&mut self, dx: f32) {
        self.right_offset += dx / self.spacing;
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
        let m = ny_local(b).rem_euclid(DAY) / 60;
        let ma = ny_local(a).rem_euclid(DAY) / 60;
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
                let mins = ny_local(t).rem_euclid(DAY) / 60;
                format!("{:02}:{:02}", mins / 60, mins % 60)
            }
        }
    }

    /// Full date/time label for the crosshair (New York time, trading date).
    pub fn crosshair_time(&self, t: i64) -> String {
        let local = ny_local(t);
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
    pub fn render(&mut self) -> &[u8] {
        let th = self.theme;
        self.pm.fill(th.bg.color());
        if self.bars.is_empty() {
            return self.pm.data();
        }
        self.autoscale();
        let (d, pw, ph) = (self.dpr, self.plot_w(), self.plot_h());
        let px = |v: f32| (v * d).round();
        let font = FONT * d;
        let (a, b) = self.visible().unwrap();

        // price grid + labels
        let (ticks, step) = nice_ticks(self.lo, self.hi, ((ph / 46.0) as usize).max(2));
        let digits = step_digits(step, 0);
        let asc = self.fonts.ascent(font, Weight::Regular);
        let last_y = self.y_of(self.bars.last().unwrap().c);
        for &p in &ticks {
            let y = px(self.y_of(p));
            rect(&mut self.pm, 0.0, y, px(pw), d.round().max(1.0), th.grid);
            if self.show_last && (self.y_of(p) - last_y).abs() < 16.0 {
                continue; // under the last-price label
            }
            let s = fmt_price(p, digits);
            self.fonts.draw(&mut self.pm, &s, px(pw + 9.0), y + asc * 0.36, font, Weight::Regular, th.text_dim);
        }

        // time grid + labels (labels placed by rank, highest first, no overlaps)
        let max_labels = ((pw / 84.0) as usize).max(2);
        let ranks: Vec<(usize, i32)> = (a..=b).map(|i| (i, self.rank(i))).collect();
        let mut min_rank = 8;
        for r in (-1..=8).rev() {
            if ranks.iter().filter(|x| x.1 >= r).count() > max_labels {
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
            let (l, rr) = (x - tw / 2.0 - 8.0, x + tw / 2.0 + 8.0);
            if l < 0.0 || rr > pw || placed.iter().any(|p| !(rr <= p.0 || l >= p.1)) {
                continue;
            }
            placed.push((l, rr, i, r, s));
        }
        for (_, _, i, r, s) in &placed {
            let x = px(self.x_of(*i as f64));
            rect(&mut self.pm, x, 0.0, d.round().max(1.0), px(ph), th.grid);
            let wgt = if *r >= 6 { Weight::SemiBold } else { Weight::Regular };
            let tw = self.fonts.width(s, font, wgt);
            let col = if *r >= 6 { th.text } else { th.text_dim };
            self.fonts.draw(&mut self.pm, s, x - tw / 2.0, px(ph + 18.0), font, wgt, col);
        }

        // session breaks (17:00 New York) on intraday charts: dotted verticals
        if self.tf_secs < DAY {
            for &(i, r) in &ranks {
                if r >= 6 && i > 0 {
                    let x = px(self.x_of(i as f64 - 0.5));
                    let mut y = 0.0;
                    while y < px(ph) {
                        rect(&mut self.pm, x, y, d.round().max(1.0), (2.0 * d).round(), th.session);
                        y += (6.0 * d).round();
                    }
                }
            }
        }

        self.draw_overlays(false);

        // candles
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
        for i in a..=b {
            let bar = self.bars[i];
            let xc = self.x_of(i as f64) * d;
            let up = bar.c >= bar.o;
            let (mut body, mut wick) = if up { (th.up, th.up_wick) } else { (th.down, th.down_wick) };
            if self.fade_after.is_some_and(|f| bar.t >= f) {
                (body, wick) = (fade(body), fade(wick));
            }
            let left = (xc - bw / 2.0).round();
            let wl = left + ((bw - ww) / 2.0).floor();
            let (yh, yl) = (px(self.y_of(bar.h)), px(self.y_of(bar.l)));
            rect(&mut self.pm, wl, yh, ww, (yl - yh).max(1.0), wick);
            if sp >= 3.0 {
                let (yo, yc) = (px(self.y_of(bar.o)), px(self.y_of(bar.c)));
                let (top, bot) = (yo.min(yc), yo.max(yc));
                rect(&mut self.pm, left, top, bw, (bot - top).max(1.0), body);
            }
        }

        self.draw_overlays(true);

        // "what was known at the entry": dashed vertical line where the faded candles begin
        if let Some(f) = self.fade_after {
            let x = (self.x_at_time(f) * d).round();
            if x > 0.0 && x < px(pw) {
                let mut y = 0.0;
                while y < px(ph) {
                    rect(&mut self.pm, x, y, d.round().max(1.0), (4.0 * d).round(), th.text_dim);
                    y += (8.0 * d).round();
                }
                self.fonts.draw(&mut self.pm, "after entry →", x + 5.0 * d, 56.0 * d, 10.5 * d, Weight::SemiBold, th.text_dim);
            }
        }

        // axis separators
        rect(&mut self.pm, px(pw), 0.0, d.round().max(1.0), px(self.h), th.axis_line);
        rect(&mut self.pm, 0.0, px(ph), px(self.w), d.round().max(1.0), th.axis_line);

        // last price: dashed line + label on the axis
        let last = *self.bars.last().unwrap();
        let prev = if self.bars.len() > 1 { self.bars[self.bars.len() - 2].c } else { last.o };
        let col = if last.c >= prev { th.up } else { th.down };
        if self.show_last {
            let y = px(self.y_of(last.c));
            let mut x = 0.0;
            while x < px(pw) {
                rect(&mut self.pm, x, y, (3.0 * d).round(), d.round().max(1.0), Rgba { a: 170, ..col });
                x += (6.0 * d).round();
            }
            let s = fmt_price(last.c, self.digits);
            let lh = (20.0 * d).round();
            rect(&mut self.pm, px(pw) + d, y - lh / 2.0, px(AXIS_W), lh, col);
            self.fonts.draw(&mut self.pm, &s, px(pw + 9.0), y + asc * 0.36, font, Weight::SemiBold, th.label_text);
        }

        // legend: symbol · timeframe, then the title (screenshots) or the last bar's OHLC (live)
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
            for (k, v) in [("O", last.o), ("H", last.h), ("L", last.l), ("C", last.c)] {
                x = self.fonts.draw(&mut self.pm, k, x, base, font, Weight::Regular, th.text_dim) + px(3.0);
                x = self.fonts.draw(&mut self.pm, &fmt_price(v, self.digits), x, base, font, Weight::SemiBold, col) + px(10.0);
            }
        }
        self.pm.data()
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

    /// Back pass (bands, box fills) under the candles; front pass (box outlines, lines, levels, markers) over them.
    fn draw_overlays(&mut self, front: bool) {
        let ovs = std::mem::take(&mut self.overlays);
        let th = self.theme;
        let (d, pw, ph) = (self.dpr, self.plot_w(), self.plot_h());
        let cx = |x: f32| x.clamp(0.0, pw);
        let small = 10.5 * d;
        for o in &ovs {
            match o {
                Overlay::Band { t0, t1, fill, label } if !front => {
                    let (x0, x1) = (cx(self.x_at_time(*t0)), cx(self.x_at_time(*t1)));
                    if x1 > x0 {
                        rect(&mut self.pm, x0 * d, 0.0, (x1 - x0) * d, ph * d, *fill);
                        if let Some(s) = label {
                            self.fonts.draw(&mut self.pm, s, (x0 + 6.0) * d, 40.0 * d, small, Weight::SemiBold, th.text_dim);
                        }
                    }
                }
                Overlay::Rect { t0, t1, p0, p1, fill, stroke, label, .. } => {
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
                Overlay::HLine { p, t0, t1, color, dash, width, label, tag, .. } if front => {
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
                    self.stroke_line(x0 * d, yy, x1 * d, yy, *color, *width, *dash);
                    if let Some(s) = label {
                        self.tag(s, x1 * d - 2.0 * d, yy, *color, true);
                    }
                    if *tag {
                        let s = fmt_price(*p, self.digits);
                        self.tag(&s, (pw + 1.0) * d, yy, *color, false);
                    }
                }
                Overlay::Line { t0, p0, t1, p1, color, width, dash } if front => {
                    let (xa, xb) = (self.x_at_time(*t0), self.x_at_time(*t1));
                    let (ya, yb) = (self.y_of(*p0), self.y_of(*p1));
                    self.stroke_line(cx(xa) * d, ya * d, cx(xb) * d, yb * d, *color, *width, *dash);
                }
                Overlay::Marker { t, p, text, color, below } if front => {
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
                _ => {}
            }
        }
        self.overlays = ovs;
    }

    /// Crosshair readout for CSS (x, y): JSON with the snapped x, the price label, time label and the bar's OHLC.
    pub fn info(&mut self, x: f32, y: f32) -> &str {
        self.info.clear();
        if self.bars.is_empty() {
            self.info.push_str("{}");
            return &self.info;
        }
        let i = self.index_at(x).round().clamp(0.0, (self.bars.len() - 1) as f64) as usize;
        let b = self.bars[i];
        let price = self.price_at(y);
        let (_, step) = nice_ticks(self.lo, self.hi, ((self.plot_h() / 46.0) as usize).max(2));
        let pd = step_digits(step, 0).max(self.digits);
        self.info = format!(
            "{{\"i\":{i},\"x\":{:.2},\"plot_w\":{:.1},\"plot_h\":{:.1},\"price\":\"{}\",\"time\":\"{}\",\"o\":\"{}\",\"h\":\"{}\",\"l\":\"{}\",\"c\":\"{}\",\"up\":{}}}",
            self.x_of(i as f64), self.plot_w(), self.plot_h(), fmt_price(price, pd), self.crosshair_time(b.t),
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
