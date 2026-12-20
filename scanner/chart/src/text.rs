//! Text on a tiny-skia pixmap with fontdue: embedded Inter (OFL, subset to Latin + chart symbols), glyph cache, kerning.

use fontdue::{Font, FontSettings, Metrics};
use std::collections::HashMap;
use tiny_skia::Pixmap;

use crate::theme::Rgba;

static REGULAR: &[u8] = include_bytes!("../assets/Inter-Regular.ttf");
static SEMIBOLD: &[u8] = include_bytes!("../assets/Inter-SemiBold.ttf");

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Weight {
    Regular,
    SemiBold,
}

pub struct Fonts {
    fonts: [Font; 2],
    cache: HashMap<(Weight, char, u32), (Metrics, Vec<u8>)>,
}

impl Default for Fonts {
    fn default() -> Self {
        Self::new()
    }
}

impl Fonts {
    pub fn new() -> Self {
        let load = |b: &[u8]| Font::from_bytes(b, FontSettings::default()).expect("embedded font");
        Fonts { fonts: [load(REGULAR), load(SEMIBOLD)], cache: HashMap::new() }
    }

    fn font(&self, w: Weight) -> &Font {
        &self.fonts[w as usize]
    }

    /// The embedded subset has a glyph for `ch`.
    pub fn has(&self, ch: char) -> bool {
        self.fonts[0].lookup_glyph_index(ch) != 0
    }

    /// Width in pixels of `s` at `px`.
    pub fn width(&self, s: &str, px: f32, w: Weight) -> f32 {
        let f = self.font(w);
        let mut x = 0.0;
        let mut prev: Option<char> = None;
        for ch in s.chars() {
            if let Some(p) = prev {
                x += f.horizontal_kern(p, ch, px).unwrap_or(0.0);
            }
            x += f.metrics(ch, px).advance_width;
            prev = Some(ch);
        }
        x
    }

    /// Ascent used to centre text vertically.
    pub fn ascent(&self, px: f32, w: Weight) -> f32 {
        self.font(w).horizontal_line_metrics(px).map(|m| m.ascent).unwrap_or(px * 0.8)
    }

    /// Draws `s` with its baseline at `y` (device pixels), starting at `x`; returns the end x.
    pub fn draw(&mut self, pm: &mut Pixmap, s: &str, x: f32, y: f32, px: f32, w: Weight, color: Rgba) -> f32 {
        let key_px = (px * 4.0).round() as u32; // cache in quarter-pixel steps
        let px = key_px as f32 / 4.0;
        let mut pen = x;
        let mut prev: Option<char> = None;
        let (pw, ph) = (pm.width() as i32, pm.height() as i32);
        for ch in s.chars() {
            if let Some(p) = prev {
                pen += self.font(w).horizontal_kern(p, ch, px).unwrap_or(0.0);
            }
            prev = Some(ch);
            if !self.cache.contains_key(&(w, ch, key_px)) {
                let g = self.font(w).rasterize(ch, px);
                self.cache.insert((w, ch, key_px), g);
            }
            let (m, cov) = &self.cache[&(w, ch, key_px)];
            let gx = (pen + m.xmin as f32).round() as i32;
            let gy = (y - m.height as f32 - m.ymin as f32).round() as i32;
            let data = pm.data_mut();
            for r in 0..m.height as i32 {
                let yy = gy + r;
                if yy < 0 || yy >= ph {
                    continue;
                }
                for c in 0..m.width as i32 {
                    let xx = gx + c;
                    if xx < 0 || xx >= pw {
                        continue;
                    }
                    let a = cov[(r * m.width as i32 + c) as usize] as u32 * color.a as u32 / 255;
                    if a == 0 {
                        continue;
                    }
                    let i = ((yy * pw + xx) * 4) as usize;
                    let blend = |d: u8, s: u8| ((s as u32 * a + d as u32 * (255 - a)) / 255) as u8;
                    data[i] = blend(data[i], color.r);
                    data[i + 1] = blend(data[i + 1], color.g);
                    data[i + 2] = blend(data[i + 2], color.b);
                    data[i + 3] = (a + data[i + 3] as u32 * (255 - a) / 255) as u8;
                }
            }
            pen += m.advance_width;
        }
        pen
    }
}
