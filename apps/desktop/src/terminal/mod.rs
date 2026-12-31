//! Embedded 120Hz GPU PTY terminal powered by `portable-pty`, `mgs-hub`, and `alacritty_terminal`.

pub mod remote;
pub mod session;
#[cfg(feature = "gui")]
pub mod view;
pub mod vt;

pub use remote::{
    RemoteTerminalEndpoint, RemoteTerminalFrame, WsRemoteTerminalSink,
    build_remote_terminal_ws_url, compute_terminal_origin, format_remote_terminal_error,
    parse_remote_terminal_frame,
};
pub use session::{
    DirtyNotifier, MAX_TERMINALS_PER_TASK, RemoteTerminalSink, TerminalTabInfo, TerminalTabManager,
    TerminalTabStatus,
};
#[cfg(feature = "gui")]
pub use view::GpuTerminalView;
pub use vt::{
    DEFAULT_BG, DEFAULT_COLS, DEFAULT_CURSOR, DEFAULT_FG, DEFAULT_ROWS, DEFAULT_SCROLLBACK_HISTORY,
    GridPoint, Rgb8, SearchMatch, SelectionRange, TerminalCell, TerminalSnapshot, TerminalVt,
    VtSize, encode_key_input, encode_paste, generate_stress_payload, resolve_ansi_color,
};
