//! Colours of the two Nova themes (cream light / dark), matching the terminal's `lib/theme.ts` palette.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

pub const fn rgb(r: u8, g: u8, b: u8) -> Rgba {
    Rgba { r, g, b, a: 255 }
}
pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Rgba {
    Rgba { r, g, b, a }
}

impl Rgba {
    pub fn color(self) -> tiny_skia::Color {
        tiny_skia::Color::from_rgba8(self.r, self.g, self.b, self.a)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Theme {
    pub bg: Rgba,
    pub grid: Rgba,
    pub axis_line: Rgba,
    pub text: Rgba,
    pub text_dim: Rgba,
    pub up: Rgba,
    pub up_wick: Rgba,
    pub down: Rgba,
    pub down_wick: Rgba,
    pub session: Rgba,
    pub label_text: Rgba,
}

pub const LIGHT: Theme = Theme {
    bg: rgb(0xfb, 0xfb, 0xf9),
    grid: rgba(20, 20, 15, 14),
    axis_line: rgba(20, 20, 15, 30),
    text: rgb(0x2a, 0x28, 0x24),
    text_dim: rgb(0x6f, 0x6b, 0x63),
    up: rgb(0xc9, 0xa2, 0x3f),
    up_wick: rgb(0x9c, 0x7a, 0x22),
    down: rgb(0x2b, 0x2a, 0x27),
    down_wick: rgb(0x2b, 0x2a, 0x27),
    session: rgba(20, 20, 15, 40),
    label_text: rgb(0xff, 0xff, 0xff),
};

pub const DARK: Theme = Theme {
    bg: rgb(0x18, 0x18, 0x16),
    grid: rgba(255, 255, 250, 12),
    axis_line: rgba(255, 255, 250, 28),
    text: rgb(0xe6, 0xe4, 0xdc),
    text_dim: rgb(0x9a, 0x97, 0x8e),
    up: rgb(0xd4, 0xb0, 0x57),
    up_wick: rgb(0xd4, 0xb0, 0x57),
    down: rgb(0x7a, 0x77, 0x70),
    down_wick: rgb(0x7a, 0x77, 0x70),
    session: rgba(255, 255, 250, 40),
    label_text: rgb(0x12, 0x12, 0x11),
};
