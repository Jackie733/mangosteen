# Mangosteen Phase 0 — GPUI PoC Workbench (`gpui-poc`)

Standalone Phase 0 Go/No-Go verification workbench built on **`gpui-kit 1.2.0` (`gpui-fast`)**, **`gpui-webview 1.2.0`**, **`wry 0.57.3`**, **`tray-icon 0.29.0` (`ksni`)**, **`global-hotkey 0.11.0`**, **`portable-pty 0.9.0`**, and **`alacritty_terminal 0.26.0`**.

All 6 Phase 0 risk scenarios are wired into a single sidebar workbench, with headless pure-Rust unit tests exposed via `src/lib.rs` (`src/core/**`) so CI validates core logic without requiring a display server.

---

## Toolchain & Prerequisites

### Rust MSRV

- **Required Rust version**: **Rust `1.100.0+`** (pinned to `1.101.0` in `rust-toolchain.toml`).
  - `gpui-kit 1.2.0` (`gpui-fast 0.1.25`, `gpui 0.3.0`, and `gpui-pre-macros 0.3.16`) requires Rust `1.100.0+` (`std::mem::DropGuard` `#144426` and `str::trim_prefix` `#142312`) and `edition = "2024"`.
  - If your local `stable` toolchain is older (e.g. `1.98.1`), run `rustup update stable` before building the GUI binary. Headless pure-Rust unit tests (`cargo test -p gpui-poc --no-default-features --lib`) compile and pass on older Rust toolchains too.

### macOS (Apple Silicon / Intel)

- Install Xcode Command Line Tools (Metal shader toolchain, AppKit, and WKWebView are built-in):
  ```sh
  xcode-select --install
  ```
- Build & run:
  ```sh
  cargo check -p gpui-poc
  cargo test -p gpui-poc
  cargo run -p gpui-poc --release
  ```

### Windows (x64 — DirectX 12 + WebView2)

- Install MSVC Build Tools (`x86_64-pc-windows-msvc`) + Windows 10/11 SDK and Evergreen WebView2 Runtime (pre-installed on Windows 11).
- `src/main.rs` automatically sets `GPUI_DISABLE_DIRECT_COMPOSITION=true` before starting GPUI so WebView2 renders inside the GPUI window.
- Build & run:
  ```powershell
  cargo check -p gpui-poc
  cargo test -p gpui-poc
  cargo run -p gpui-poc --release
  ```

### Linux (Ubuntu 24.04 / Debian)

- Install required native `-dev` packages (GPUI X11/Vulkan + WebKitGTK 4.1 + C/C++ toolchain for `tree-sitter` grammars):
  ```sh
  sudo apt-get update
  sudo apt-get install -y \
    gcc g++ clang pkg-config \
    libfontconfig-dev libwayland-dev \
    libwebkit2gtk-4.1-dev libxkbcommon-x11-dev libx11-xcb-dev \
    libxcb-shape0-dev libxcb-xfixes0-dev \
    libssl-dev libzstd-dev libasound2-dev \
    libvulkan1 libvulkan-dev mesa-vulkan-drivers
  ```
- `tray-icon` uses `default-features = false, features = ["ksni"]` (pure D-Bus StatusNotifierItem) to avoid a `gtk-sys 0.19` vs `0.18` collision with `gpui-webview 1.2.0` (`wry 0.57.3`).
- `src/main.rs` launches with `gpui_kit::platform::linux(WindowingModes::X11)` because WebKitGTK embeds only in X11 / XWayland windows.
- Build & run:
  ```sh
  cargo check -p gpui-poc
  cargo test -p gpui-poc
  cargo run -p gpui-poc --release
  ```

### Feature Flags & Syntax Highlighting Notes

- Default features: `gui`, `tree-sitter` (`gpui-kit` enables `gpui-fast`, `component`, `assets`, `x11`, `syntect`, plus `tree-sitter-rust`, `tree-sitter-typescript`, `tree-sitter-markdown`, `tree-sitter-diff`).
- **Syntax highlighting without `tree-sitter` C compilation** (uses `syntect` only, ~200 languages, faster clean builds):
  ```sh
  cargo check -p gpui-poc --no-default-features --features gui
  ```
- **Headless pure-Rust core unit tests** (no GPU/X11/WebKitGTK required):
  ```sh
  cargo test -p gpui-poc --no-default-features --lib
  ```

---

## Architecture

```text
experiments/gpui-poc/
├── Cargo.toml
├── README.md
└── src/
    ├── lib.rs                  # Headless-testable pure-Rust core library
    ├── core/
    │   ├── diff_gen.rs         # Procedural 3,200+ line multi-file Git unified diff generator
    │   ├── stream.rs           # Bilingual Markdown token source + 60Hz StreamCoalescer
    │   ├── sandbox.rs          # mgs-sandbox custom protocol builder, CSP, URL helper, IPC parser
    │   └── terminal_vt.rs      # alacritty_terminal VT wrapper, ANSI RGB mapper, key encoder, 10k stress payload
    ├── main.rs                 # GPUI Fast bootstrap, frameless TitleBar, sidebar shell, clean close lifecycle
    └── scenarios/
        ├── ime.rs              # Scenario 1: Chinese IME
        ├── shell.rs            # Scenario 2: Desktop Shell (TitleBar, Tray, Global Hotkey, Theme)
        ├── markdown.rs         # Scenario 3: 60Hz Streaming Markdown
        ├── diff_review.rs      # Scenario 4: 3,200+ Line Multi-File Diff Review
        ├── terminal.rs         # Scenario 5: 120Hz GPU PTY Terminal
        └── sandbox.rs          # Scenario 6: Built-in HtmlSandboxPreview
```

---

## 6-Scenario Manual QA Checklist & Target Metrics

| # | Scenario | Verification Steps | Target Go/No-Go Metric |
| --- | --- | --- | --- |
| **S1** | **Chinese IME** | Switch to Pinyin / Wubi / Rime on macOS, Windows, and Linux. Type in Single-Line `Input`, Multi-Line Composer `Textarea`, and Inline Diff Comment box. Press Backspace/Esc mid-composition and commit with Space/Enter/digits. | Candidate popup tracks caret accurately in all 3 inputs; zero duplicate commits; zero garbled UTF-8 or cursor drift on multi-line CJK. |
| **S2** | **Desktop Shell** | Drag window by frameless `TitleBar`; test macOS traffic lights & Windows min/max/close; test Tray icon Show/Hide/Quit menu; press `Cmd+Shift+M` (macOS) / `Ctrl+Shift+M` (Win/Linux); toggle Dark/Light theme. | Frameless drag & native controls feel native; tray & global hotkey toggle focus reliably (graceful fallback message when headless); theme switches instantaneously with zero contrast breakage. |
| **S3** | **60Hz Streaming Markdown** | Click **Start 60Hz Stream**. Watch live bilingual Markdown + fenced Rust/TS code blocks render. Scroll **up** while streaming, verify auto-scroll pauses (`Pinned by User`), then return to bottom or click **Jump to Bottom**. | Sustained `~60 Hz` coalesced flush cadence, syntax highlighting without flicker, zero scroll fight when reading history, smooth tail resume. |
| **S4** | **3,200+ Line Diff Review** | Inspect generated 3,200+ line / 6-file patch. Toggle Split vs Unified mode; scroll rapidly top-to-bottom; collapse/expand files; click gutter `+` (or **+ Comment Top Visible Line**) and save Chinese inline comments. | Smooth 60+ FPS scrolling across 3,200+ lines with syntax highlighting and sticky headers; inline comments stay anchored across fold/mode switches. |
| **S5** | **120Hz GPU PTY Terminal** | Click terminal to focus, run interactive shell commands (arrows, Ctrl+C, clear, UTF-8), resize window, then click **Stress Output (10k lines)**. | Live PTY I/O + ANSI 256/truecolor + cursor render accurately; 10,000-line stress burst parses and repaints smoothly without freezing the UI thread. |
| **S6** | **Built-in `HtmlSandboxPreview`** | Confirm **Active WebView Slots: 0 / 1** at startup. Click **Mount WebView Lazily**, verify `mgs-sandbox` origin badge, click **Approve Plan**, **Refresh Chart**, and **Test CSP** buttons inside HTML, verify IPC log & host Ack. Toggle Desktop/Mobile width, click **Test GPUI Overlay Z-Order**, then **Destroy WebView** and close window. | `0` WebView instances at cold start; bidirectional IPC round-trips cleanly; external `fetch` blocked by strict CSP; overlay renders above WebView on macOS & Linux X11/XWayland *(known upstream limitation: Windows WebView2 covers GPUI overlays inside its bounds)*; `0` slots & zero crash on Destroy / window close. |
