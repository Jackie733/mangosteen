//! Native GPUI + `gpui-kit` desktop application for Mangosteen.
//!
//! Coexists alongside the legacy Tauri desktop app (`apps/desktop/`) until Phase 5 cutover.

// Wave 5A — Desktop Core
pub mod platform;
pub mod state;
pub mod theme;

// Wave 5A — GPU Widgets
pub mod sandbox_preview;
pub mod terminal;

// Wave 5B — Application Views
pub mod views;
