//! Plain C-ABI exports for the browser (no wasm-bindgen): the TypeScript wrapper `terminal/src/chart/nova/novaChart.ts`
//! passes bars through a buffer from `nc_alloc`, calls `nc_render` and copies the RGBA pixels into a canvas.
#![allow(clippy::missing_safety_doc)]

use std::sync::atomic::{AtomicI32, Ordering};

use crate::chart::{Bar, Chart};
use crate::series::{ScaleMode, Style};
use crate::spec;

#[no_mangle]
pub extern "C" fn nc_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn nc_dealloc(p: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(p, 0, len));
}

#[no_mangle]
pub extern "C" fn nc_new(w: f32, h: f32, dpr: f32) -> *mut Chart {
    Box::into_raw(Box::new(Chart::new(w, h, dpr)))
}

#[no_mangle]
pub unsafe extern "C" fn nc_drop(c: *mut Chart) {
    drop(Box::from_raw(c));
}

#[no_mangle]
pub unsafe extern "C" fn nc_resize(c: *mut Chart, w: f32, h: f32, dpr: f32) {
    (*c).resize(w, h, dpr);
}

/// `ptr` → `n` bars of 6 f64 each (t, o, h, l, c, v).
#[no_mangle]
pub unsafe extern "C" fn nc_set_bars(c: *mut Chart, ptr: *const f64, n: usize, tf_secs: f64) {
    let raw = std::slice::from_raw_parts(ptr, n * 6);
    let bars = raw.chunks_exact(6).map(|r| Bar { t: r[0] as i64, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }).collect();
    (*c).set_bars(bars, tf_secs as i64);
}

#[no_mangle]
pub unsafe extern "C" fn nc_set_symbol(c: *mut Chart, ptr: *const u8, len: usize, digits: u32) {
    let s = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    (*c).symbol = s.to_string();
    (*c).digits = digits as usize;
}

#[no_mangle]
pub unsafe extern "C" fn nc_set_dark(c: *mut Chart, dark: u32) {
    (*c).set_dark(dark != 0);
}

/// Candle colours as 0xRRGGBBAA: up body, up wick, down body, down wick; all 0 = the theme's own.
#[no_mangle]
pub unsafe extern "C" fn nc_set_colors(c: *mut Chart, up: u32, up_wick: u32, down: u32, down_wick: u32) {
    let rgba = |v: u32| crate::theme::rgba((v >> 24) as u8, (v >> 16) as u8, (v >> 8) as u8, v as u8);
    let all = [up, up_wick, down, down_wick];
    (*c).set_colors((all != [0; 4]).then(|| all.map(rgba)));
}

#[no_mangle]
pub unsafe extern "C" fn nc_pan(c: *mut Chart, dx: f32) {
    (*c).pan(dx);
}

#[no_mangle]
pub unsafe extern "C" fn nc_zoom(c: *mut Chart, factor: f32, x: f32) {
    (*c).zoom(factor, x);
}

#[no_mangle]
pub unsafe extern "C" fn nc_render(c: *mut Chart) -> *const u8 {
    (*c).render().as_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn nc_px_width(c: *mut Chart) -> u32 {
    (*c).px_width()
}

#[no_mangle]
pub unsafe extern "C" fn nc_px_height(c: *mut Chart) -> u32 {
    (*c).px_height()
}

/// Crosshair readout as UTF-8 JSON; returns its length, the bytes are at `nc_info_ptr`. `magnet` snaps y to the bar's OHLC.
#[no_mangle]
pub unsafe extern "C" fn nc_info(c: *mut Chart, x: f32, y: f32, magnet: u32) -> usize {
    (*c).info(x, y, magnet != 0).len()
}

#[no_mangle]
pub unsafe extern "C" fn nc_info_ptr(c: *mut Chart) -> *const u8 {
    (*c).last_info().as_ptr()
}

/// 0 candles · 1 hollow · 2 bars · 3 line · 4 area · 5 baseline · 6 Heikin Ashi
#[no_mangle]
pub unsafe extern "C" fn nc_set_style(c: *mut Chart, style: u32) {
    (*c).style = Style::from_u32(style);
}

/// mode 0 normal · 1 log · 2 percent
#[no_mangle]
pub unsafe extern "C" fn nc_set_scale(c: *mut Chart, mode: u32, inverted: u32) {
    (*c).set_scale(ScaleMode::from_u32(mode), inverted != 0);
}

#[no_mangle]
pub unsafe extern "C" fn nc_set_flags(c: *mut Chart, session_breaks: u32, legend: u32, show_last: u32) {
    (*c).session_breaks = session_breaks != 0;
    (*c).legend = legend != 0;
    (*c).show_last = show_last != 0;
}

/// Display time zone: `n` (from unix time, UTC offset s) pairs, oldest first; n = 0 → New York.
#[no_mangle]
pub unsafe extern "C" fn nc_set_tz(c: *mut Chart, ptr: *const f64, n: usize) {
    let raw = if n == 0 { &[][..] } else { std::slice::from_raw_parts(ptr, n * 2) };
    (*c).tz = raw.chunks_exact(2).map(|r| (r[0] as i64, r[1] as i64)).collect();
}

/// Unix time now for the forming candle's countdown (≤ 0 hides it).
#[no_mangle]
pub unsafe extern "C" fn nc_set_now(c: *mut Chart, now: f64) {
    (*c).now = (now > 0.0).then_some(now as i64);
}

/// Bar the drawn legend describes; −1 = the last bar.
#[no_mangle]
pub unsafe extern "C" fn nc_set_hover(c: *mut Chart, i: i32) {
    (*c).hover = (i >= 0).then_some(i as usize);
}

#[no_mangle]
pub unsafe extern "C" fn nc_stretch_price(c: *mut Chart, dy: f32) {
    (*c).stretch_price(dy);
}

#[no_mangle]
pub unsafe extern "C" fn nc_pan_price(c: *mut Chart, dy: f32) {
    (*c).pan_price(dy);
}

#[no_mangle]
pub unsafe extern "C" fn nc_drag_price(c: *mut Chart, dy: f32) {
    (*c).drag_price(dy);
}

/// Zoom into a CSS box of the main chart; 1 = zoomed, 0 = box too small.
#[no_mangle]
pub unsafe extern "C" fn nc_zoom_box(c: *mut Chart, x0: f32, y0: f32, x1: f32, y1: f32) -> u32 {
    (*c).zoom_box(x0, y0, x1, y1) as u32
}

/// The view as 5 f64 (spacing, right offset, lo, hi, auto) written to `out`.
#[no_mangle]
pub unsafe extern "C" fn nc_view_get(c: *mut Chart, out: *mut f64) {
    std::slice::from_raw_parts_mut(out, 5).copy_from_slice(&(*c).view_state());
}

#[no_mangle]
pub unsafe extern "C" fn nc_view_set(c: *mut Chart, spacing: f64, offset: f64, lo: f64, hi: f64, auto: f64) {
    (*c).set_view_state([spacing, offset, lo, hi, auto]);
}

#[no_mangle]
pub unsafe extern "C" fn nc_reset_scale(c: *mut Chart) {
    (*c).reset_scale();
}

#[no_mangle]
pub unsafe extern "C" fn nc_reset_view(c: *mut Chart) {
    (*c).reset_view();
}

#[no_mangle]
pub unsafe extern "C" fn nc_auto_scale(c: *mut Chart) -> u32 {
    (*c).auto_scale as u32
}

#[no_mangle]
pub unsafe extern "C" fn nc_scroll_to(c: *mut Chart, t: f64) {
    (*c).scroll_to_time(t as i64);
}

/// Fractional index of the bar at the left edge (load older history when it gets close to 0).
#[no_mangle]
pub unsafe extern "C" fn nc_first_visible(c: *mut Chart) -> f64 {
    (*c).index_at(0.0)
}

#[no_mangle]
pub unsafe extern "C" fn nc_update_last(c: *mut Chart, t: f64, o: f64, h: f64, l: f64, cl: f64, v: f64) {
    (*c).update_last(Bar { t: t as i64, o, h, l, c: cl, v });
}

#[no_mangle]
pub unsafe extern "C" fn nc_set_pane_height(c: *mut Chart, k: u32, h: f32) {
    (*c).set_pane_height(k as usize, h);
}

/// Overlays, line series and panes as JSON (see `spec::Layers`); returns 1 when it parsed.
#[no_mangle]
pub unsafe extern "C" fn nc_set_layers(c: *mut Chart, ptr: *const u8, len: usize) -> u32 {
    let s = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    spec::apply_json(&mut *c, s).is_ok() as u32
}

/// Drawings + selection + hover as JSON (see `spec::DrawStateJson`); returns 1 when it parsed.
#[no_mangle]
pub unsafe extern "C" fn nc_set_drawings(c: *mut Chart, ptr: *const u8, len: usize) -> u32 {
    let s = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    spec::set_drawings_json(&mut *c, s).is_ok() as u32
}

/// Index of the drawing under CSS (x, y) or −1; its handle (−1 = body) is then at `nc_hit_handle`.
#[no_mangle]
pub unsafe extern "C" fn nc_hit(c: *mut Chart, x: f32, y: f32, tol: f32) -> i32 {
    let hit = (*c).hit_drawing(x, y, tol);
    HIT_HANDLE.store(hit.map_or(-1, |h| h.1), Ordering::Relaxed);
    hit.map_or(-1, |h| h.0 as i32)
}

static HIT_HANDLE: AtomicI32 = AtomicI32::new(-1);

#[no_mangle]
pub extern "C" fn nc_hit_handle() -> i32 {
    HIT_HANDLE.load(Ordering::Relaxed)
}

/// Fractional bar index under CSS x.
#[no_mangle]
pub unsafe extern "C" fn nc_logical_at(c: *mut Chart, x: f32) -> f64 {
    (*c).index_at(x)
}

#[no_mangle]
pub unsafe extern "C" fn nc_x_of_logical(c: *mut Chart, l: f64) -> f32 {
    (*c).x_of(l)
}

#[no_mangle]
pub unsafe extern "C" fn nc_time_of_logical(c: *mut Chart, l: f64) -> f64 {
    (*c).time_of_logical(l)
}

#[no_mangle]
pub unsafe extern "C" fn nc_logical_of_time(c: *mut Chart, t: f64) -> f64 {
    (*c).logical_of_time(t)
}

#[no_mangle]
pub unsafe extern "C" fn nc_price_at(c: *mut Chart, y: f32) -> f64 {
    (*c).price_at(y)
}

#[no_mangle]
pub unsafe extern "C" fn nc_y_of_price(c: *mut Chart, p: f64) -> f32 {
    (*c).y_of(p)
}

/// The open / high / low / close of bar round(l) nearest to y; NaN outside the bars.
#[no_mangle]
pub unsafe extern "C" fn nc_magnet(c: *mut Chart, l: f64, y: f32) -> f64 {
    (*c).magnet_price(l, y)
}

/// ICT overlay switches as JSON (see `spec::IctJson`); returns 1 when it parsed.
#[no_mangle]
pub unsafe extern "C" fn nc_set_ict(c: *mut Chart, ptr: *const u8, len: usize) -> u32 {
    let s = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    spec::set_ict_json(&mut *c, s).is_ok() as u32
}

/// Session boxes as JSON (see `spec::SessionsJson`); returns 1 when it parsed.
#[no_mangle]
pub unsafe extern "C" fn nc_set_sessions(c: *mut Chart, ptr: *const u8, len: usize) -> u32 {
    let s = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    spec::set_sessions_json(&mut *c, s).is_ok() as u32
}

/// Higher-timeframe bars for the ICT overlays: `ptr` → `n` bars of 6 f64 (t, o, h, l, c, v); n = 0 removes them.
#[no_mangle]
pub unsafe extern "C" fn nc_set_htf(c: *mut Chart, tf_secs: f64, ptr: *const f64, n: usize) {
    let bars = if n == 0 {
        Vec::new()
    } else {
        let raw = std::slice::from_raw_parts(ptr, n * 6);
        raw.chunks_exact(6).map(|r| Bar { t: r[0] as i64, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }).collect()
    };
    (*c).set_htf(tf_secs as i64, bars);
}
