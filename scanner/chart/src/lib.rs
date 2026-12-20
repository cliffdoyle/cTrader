//! Nova chart renderer — one Rust codebase for the browser (WebAssembly, `--features wasm`) and for server-side PNG
//! screenshots (`nova-shot`, default `native` feature). See scanner/README.md "Nova chart".

pub mod chart;
pub mod scale;
pub mod series;
#[cfg(feature = "spec")]
pub mod spec;
pub mod text;
pub mod theme;
pub mod time;

pub use chart::{drawings, Bar, Chart};

#[cfg(feature = "wasm")]
mod wasm_api;
