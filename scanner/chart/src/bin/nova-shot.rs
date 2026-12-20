//! nova-shot: chart PNGs on the server, drawn by the same renderer as the browser chart.
//!
//!   nova-shot < request.json > chart.png
//!
//! Single chart: {"width": 1400, "height": 760, "dpr": 2, "dark": false, "symbol": "NAS100", "digits": 1, "tf_secs": 300,
//!                "bars": [[t, o, h, l, c, v], ...], "view": {"from": t0, "to": t1, "margin": 6}, "title": "…",
//!                "show_last": true, "fade_after": t?, "overlays": [...]}   (fade_after: candles from t on are faded)
//! Several panels side by side under a header: {"width", "height", "dpr", "dark", "header": "…", "header_right": "…",
//!                "header_color": "#1f9d55", "panels": [{ chart fields + "weight": 1.0 }, ...]}
//! Overlays: {"kind": "band", t0, t1, fill, label?} · {"kind": "rect", t0, t1, p0, p1, fill, stroke?, label?, fit?}
//!           · {"kind": "hline", p, t0?, t1?, color, dash?, width?, label?, tag?, fit?}
//!           · {"kind": "line", t0, p0, t1, p1, color, width?, dash?} · {"kind": "marker", t, p, text, color, below?}
//!           colours "#rrggbb" or "#rrggbbaa".
//! `nova-shot --bench` renders a synthetic 5,000-bar chart 50 times and prints the timing.

use nova_chart::chart::Overlay;
use nova_chart::text::{Fonts, Weight};
use nova_chart::theme::{Rgba, DARK, LIGHT};
use nova_chart::{Bar, Chart};
use serde::Deserialize;
use std::io::{Read, Write};

#[derive(Deserialize)]
struct View {
    from: i64,
    to: i64,
    #[serde(default = "six")]
    margin: f32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Ov {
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

#[derive(Deserialize)]
struct Panel {
    #[serde(default)]
    symbol: String,
    #[serde(default = "two")]
    digits: usize,
    tf_secs: i64,
    bars: Vec<[f64; 6]>,
    #[serde(default)]
    view: Option<View>,
    #[serde(default)]
    title: String,
    #[serde(default = "yes")]
    show_last: bool,
    #[serde(default)]
    fade_after: Option<i64>,
    #[serde(default)]
    overlays: Vec<Ov>,
    #[serde(default = "onef")]
    weight: f32,
}

#[derive(Deserialize)]
struct Req {
    width: f32,
    height: f32,
    #[serde(default = "onef")]
    dpr: f32,
    #[serde(default)]
    dark: bool,
    #[serde(default)]
    header: Option<String>,
    #[serde(default)]
    header_right: Option<String>,
    #[serde(default)]
    header_color: Option<String>,
    #[serde(default)]
    panels: Vec<Panel>,
    #[serde(flatten)]
    single: Option<Panel>,
}

fn six() -> f32 {
    6.0
}
fn one() -> f32 {
    1.0
}
fn onef() -> f32 {
    1.0
}
fn onehalf() -> f32 {
    1.5
}
fn two() -> usize {
    2
}
fn yes() -> bool {
    true
}

fn color(s: &str) -> Rgba {
    let h = s.trim_start_matches('#');
    let byte = |i: usize| u8::from_str_radix(h.get(i..i + 2).unwrap_or("ff"), 16).unwrap_or(255);
    Rgba { r: byte(0), g: byte(2), b: byte(4), a: if h.len() >= 8 { byte(6) } else { 255 } }
}

fn overlay(o: Ov) -> Overlay {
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

/// One panel rendered at (w, h) CSS px.
fn render_panel(p: Panel, w: f32, h: f32, dpr: f32, dark: bool) -> Chart {
    let mut c = Chart::new(w, h, dpr);
    c.set_dark(dark);
    c.symbol = p.symbol;
    c.digits = p.digits;
    c.title = p.title;
    c.show_last = p.show_last;
    c.fade_after = p.fade_after;
    c.set_bars(p.bars.iter().map(|r| Bar { t: r[0] as i64, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }).collect(), p.tf_secs);
    c.overlays = p.overlays.into_iter().map(overlay).collect();
    if let Some(v) = p.view {
        c.fit_time(v.from, v.to, v.margin);
    }
    c.render();
    c
}

fn bench() {
    let mut c = Chart::new(1600.0, 900.0, 2.0);
    let mut p = 21000.0f64;
    let bars = (0..5000)
        .map(|i| {
            let o = p;
            p += ((i * 7919) % 23) as f64 - 11.0;
            Bar { t: 1797292800 + i * 300, o, h: o.max(p) + 4.0, l: o.min(p) - 4.0, c: p, v: 1.0 }
        })
        .collect();
    c.set_bars(bars, 300);
    c.symbol = "NAS100".into();
    c.digits = 1;
    c.render();
    let t = std::time::Instant::now();
    for k in 0..50 {
        c.pan(if k % 2 == 0 { 23.0 } else { -23.0 });
        c.render();
    }
    let render_ms = t.elapsed().as_secs_f64() * 1000.0 / 50.0;
    let t = std::time::Instant::now();
    let png = encode(c.pixels(), c.px_width(), c.px_height());
    eprintln!("3200x1800: render {render_ms:.2} ms/frame, png encode {:.1} ms ({} KB)", t.elapsed().as_secs_f64() * 1000.0, png.len() / 1024);
}

fn main() {
    if std::env::args().any(|a| a == "--bench") {
        return bench();
    }
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).expect("stdin");
    let mut req: Req = serde_json::from_str(&input).unwrap_or_else(|e| {
        eprintln!("bad request: {e}");
        std::process::exit(2);
    });
    let (dpr, dark) = (req.dpr.max(0.5), req.dark);
    let png = if req.panels.is_empty() {
        let p = req.single.take().unwrap_or_else(|| {
            eprintln!("bad request: no bars / panels");
            std::process::exit(2);
        });
        let c = render_panel(p, req.width, req.height, dpr, dark);
        encode(c.pixels(), c.px_width(), c.px_height())
    } else {
        compose(req, dpr, dark)
    };
    std::io::stdout().write_all(&png).expect("stdout");
}

/// Header strip + panels side by side, separated by a hairline.
fn compose(req: Req, dpr: f32, dark: bool) -> Vec<u8> {
    let th = if dark { DARK } else { LIGHT };
    // the theme's hairline colour is translucent: blend it over the background once
    let a = th.axis_line.a as u32;
    let mix = |l: u8, b: u8| ((l as u32 * a + b as u32 * (255 - a)) / 255) as u8;
    let hair = [mix(th.axis_line.r, th.bg.r), mix(th.axis_line.g, th.bg.g), mix(th.axis_line.b, th.bg.b), 255];
    let head_h = if req.header.is_some() { 40.0 } else { 0.0 };
    let (w, h) = (((req.width * dpr).round()) as usize, ((req.height * dpr).round()) as usize);
    let mut out = vec![0u8; w * h * 4];
    for px in out.chunks_exact_mut(4) {
        px.copy_from_slice(&[th.bg.r, th.bg.g, th.bg.b, 255]);
    }
    let total: f32 = req.panels.iter().map(|p| p.weight.max(0.1)).sum();
    let n = req.panels.len();
    let mut x_css = 0.0f32;
    for (k, p) in req.panels.into_iter().enumerate() {
        let pw = if k + 1 == n { req.width - x_css } else { (req.width * p.weight.max(0.1) / total).floor() };
        let c = render_panel(p, pw - if k + 1 < n { 1.0 } else { 0.0 }, req.height - head_h, dpr, dark);
        let (cw, ch) = (c.px_width() as usize, c.px_height() as usize);
        let (ox, oy) = ((x_css * dpr).round() as usize, (head_h * dpr).round() as usize);
        for row in 0..ch.min(h.saturating_sub(oy)) {
            let n_px = cw.min(w.saturating_sub(ox));
            let src = &c.pixels()[row * cw * 4..(row * cw + n_px) * 4];
            out[((oy + row) * w + ox) * 4..((oy + row) * w + ox + n_px) * 4].copy_from_slice(src);
        }
        if k + 1 < n {
            let sx = (((x_css + pw) * dpr).round() as usize).saturating_sub(dpr.round().max(1.0) as usize);
            for row in 0..h {
                for x in sx..(sx + dpr.round().max(1.0) as usize).min(w) {
                    out[(row * w + x) * 4..(row * w + x) * 4 + 4].copy_from_slice(&hair);
                }
            }
        }
        x_css += pw;
    }
    if let Some(text) = req.header {
        let mut pm = tiny_skia::Pixmap::from_vec(out, tiny_skia::IntSize::from_wh(w as u32, h as u32).unwrap()).unwrap();
        let mut fonts = Fonts::new();
        let size = 14.0 * dpr;
        let base = 26.0 * dpr;
        fonts.draw(&mut pm, &text, 14.0 * dpr, base, size, Weight::SemiBold, th.text);
        if let Some(r) = req.header_right {
            let col = req.header_color.as_deref().map(color).unwrap_or(th.text);
            let tw = fonts.width(&r, size, Weight::SemiBold);
            fonts.draw(&mut pm, &r, w as f32 - tw - 16.0 * dpr, base, size, Weight::SemiBold, col);
        }
        let line = (head_h * dpr).round() as u32 - 1;
        let data = pm.data_mut();
        for x in 0..w {
            let i = (line as usize * w + x) * 4;
            data[i..i + 4].copy_from_slice(&hair);
        }
        out = pm.take();
    }
    encode(&out, w as u32, h as u32)
}

/// PNG with fast compression (frames are fully opaque, so the premultiplied pixels are plain RGBA).
fn encode(pixels: &[u8], w: u32, h: u32) -> Vec<u8> {
    let mut out = Vec::new();
    let mut e = png::Encoder::new(&mut out, w, h);
    e.set_color(png::ColorType::Rgba);
    e.set_depth(png::BitDepth::Eight);
    e.set_compression(png::Compression::Fast);
    e.set_filter(png::FilterType::Up);
    e.write_header().expect("png header").write_image_data(pixels).expect("png data");
    out
}
