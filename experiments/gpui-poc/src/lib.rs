//! Pure-Rust core logic for the Mangosteen Phase 0 GPUI PoC.
//!
//! Exposed as a library so headless CI and local environments can run unit tests
//! for diff generation, 60Hz stream coalescing, custom sandbox protocol handling,
//! and `alacritty_terminal` VT grid state transitions without a display server.

pub mod core;
