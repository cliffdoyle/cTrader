//! Plain C-ABI exports for the browser (no wasm-bindgen): the TypeScript wrapper `terminal/src/chart/nova/novaChart.ts`
//! passes bars through a buffer from `nc_alloc`, calls `nc_render` and copies the RGBA pixels into a canvas.
#![allow(clippy::missing_safety_doc)]

use crate::chart::{Bar, Chart};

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

/// Crosshair readout as UTF-8 JSON; returns its length, the bytes are at `nc_info_ptr`.
#[no_mangle]
pub unsafe extern "C" fn nc_info(c: *mut Chart, x: f32, y: f32) -> usize {
    (*c).info(x, y).len()
}

#[no_mangle]
pub unsafe extern "C" fn nc_info_ptr(c: *mut Chart) -> *const u8 {
    (*c).last_info().as_ptr()
}
