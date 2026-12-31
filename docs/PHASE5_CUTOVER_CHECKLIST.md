# Phase 5 Cutover Checklist — Mangosteen Unified Rust + GPUI (`apps/desktop`)

> **Status**: Stage 1 (coexistence merge), Stage 2 (parity, self-contained assets, remote WS PTY terminal, UX upgrades, pure-Rust CI/packaging/Docker), and Stage 3 (legacy Bun/TS & Tauri removal, `apps/desktop-gpui/` promoted to `apps/desktop/`) are **complete on `main`**. `apps/ios` intentionally remains on its standalone Swift packages until future Xcode/XCFramework cutover. Complete the real-hardware QA checklist in Section 2 before cutting public release tags.

---

## 1. Build & Run Commands (macOS / Windows / Linux / iOS)

**Toolchain**: Rust `1.101.0` (auto-selected via `rust-toolchain.toml`, components `rustfmt` + `clippy`).

### Prerequisites by OS
- **macOS (Apple Silicon / Intel)**: Xcode Command Line Tools (`xcode-select --install`). Metal, AppKit, and WKWebView are built-in.
- **Windows 10/11 (x64)**: Visual Studio Build Tools (`x86_64-pc-windows-msvc` + Windows 10/11 SDK for DirectX 12 / DirectWrite) and Evergreen WebView2 Runtime (pre-installed on Windows 11).
- **Linux (Ubuntu 24.04 / Debian)**:
  ```sh
  sudo apt-get update && sudo apt-get install -y --no-install-recommends \
    gcc g++ clang pkg-config \
    libfontconfig-dev libwayland-dev libwebkit2gtk-4.1-dev \
    libxkbcommon-x11-dev libx11-xcb-dev libxcb-shape0-dev libxcb-xfixes0-dev \
    libssl-dev libzstd-dev libasound2-dev \
    libvulkan1 libvulkan-dev mesa-vulkan-drivers
  ```

### Desktop GPUI App (`mgs-desktop`)
```sh
# Launch native GPUI + gpui-kit desktop app (zero-hop local Hub embedded)
cargo run --release -p mgs-desktop --bin mangosteen-desktop

# Build release binary only
cargo build --release -p mgs-desktop --bin mangosteen-desktop

# Headless desktop core / view-model verification (no display server required)
cargo test -p mgs-desktop --no-default-features
```
*(Notes: On Windows, `main.rs` sets `GPUI_DISABLE_DIRECT_COMPOSITION=true` before GPUI/WebView2 initialization. On Linux, `mgs-desktop` starts in X11/XWayland mode so `gpui-webview` WebKitGTK embeds cleanly.)*

### Headless Hub CLI (`mgs`) & Relay (`mgs-relay`)
```sh
# Build stripped thin-LTO release binaries (target/release/mgs & target/release/mgs-relay)
cargo build --release -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay

# Quick smoke check
./target/release/mgs --version
./target/release/mgs version --json
./target/release/mgs-relay --help
```

### iOS XCFramework (`MangosteenCoreFFI.xcframework`)
```sh
# Run on macOS with Xcode installed (builds device arm64 + simulator arm64/x86_64 + Swift 6 bindings)
./scripts/build-ios-xcframework.sh
```

### Full Workspace Verification Gates
```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p mgs-desktop --no-default-features --all-targets -- -D warnings
cargo clippy -p mgs-client --no-default-features --all-targets -- -D warnings
cargo test -p mgs-protocol -p mgs-crypto -p mgs-git -p mgs-relay -p mgs-ffi \
  -p mgs-core -p mgs-hub -p mgs-server -p mgs-cli -p mgs-client
cargo test -p mgs-desktop --no-default-features
```

---

## 2. Physical macOS, Windows & iOS QA Checklist

All items must be verified on real hardware (**macOS Apple Silicon** and **Windows 11 DirectX 12**) before opening the Cutover PR:

### Desktop Native Shell & Performance Redlines
- [ ] **Cold start**: First interactive frame `<= 200 ms` on macOS and Windows.
- [ ] **Idle memory**: Resident memory `<= 120 MB` with embedded local Hub and 0 active WebView instances.
- [ ] **Frameless window chrome**:
  - [ ] macOS: custom titlebar height, traffic-light offsets (`objc2`), double-click zoom, fullscreen transition.
  - [ ] Windows: frameless drag region, resize borders, window shadow, Snap Layouts, DPI scaling.
- [ ] **System tray & global hotkey**:
  - [ ] Tray icon renders cleanly (`tray-icon`), Show / Hide / QuickBar / Quit menu items work.
  - [ ] Global hotkey toggles `QuickBar` / main window visibility; closing and re-opening auxiliary windows works repeatedly with no stale handles.
- [ ] **Single instance & Deep Link**: Launching a second instance or opening `mangosteen://...` focuses the running window and navigates to the target project/task.

### Chinese IME & Input Ergonomics
- [ ] Single-line search/filter input, multi-line `Composer` (`Textarea`), and inline Diff review comment inputs on **macOS (system Pinyin / Sogou)** and **Windows (Microsoft Pinyin / Sogou)**:
  - [ ] Candidate popup tracks caret position accurately.
  - [ ] Composition commit, backspace, Enter/Shift+Enter, Escape, and `Cmd/Ctrl` shortcuts do not swallow or duplicate characters.

### Streaming Chat, Diff Review & GPU Terminal
- [ ] **60Hz streaming Markdown + scroll-anchor pinning**:
  - [ ] Sustained high-frequency streaming with fenced Rust/TS code blocks maintains `p95 <= 8.3 ms` (120Hz) / `<= 16.6 ms` (60Hz).
  - [ ] Scrolling up while streaming locks reading position (zero scroll-jump); returning to bottom resumes auto-follow.
  - [ ] Code/path selection and copy preserve exact text.
- [ ] **3,000+ line Diff review + Delivery**:
  - [ ] Smooth scrolling across multi-file 3k+ line diffs, Split/Unified toggle, syntax highlighting, inline review comments, Checks/Context tabs, and Merge/Push/PR delivery dialog.
- [ ] **120Hz GPU PTY terminal (`portable-pty` + `alacritty_terminal`)**:
  - [ ] Interactive shell (macOS `zsh`, Windows `powershell.exe` / `cmd.exe`), ANSI 256/truecolor, CJK wide glyphs, copy/paste, resize, and high-throughput output (`cargo test` / stress stream) remain smooth.

### Lazy `gpui-webview` (`HtmlSandboxPreview`)
- [ ] **Zero overhead when idle**: 0 WebView instances exist at startup until a preview card is activated.
- [ ] **Sandbox isolation & IPC**: Custom protocol (`mgs-sandbox://localhost/...` on macOS/Linux, `http://mgs-sandbox.localhost/...` on Windows), strict CSP, local `chart.umd.min.js` rendering, Desktop/Mobile viewport toggle, and `window.ipc.postMessage` (`WidgetAction`) round-trip back to GPUI.
- [ ] **Overlay z-order & teardown**:
  - [ ] Switching tabs, collapsing the right inspector, or opening modals/popovers hides/clips the WebView cleanly (especially on Windows where WebView2 sits above GPU surfaces).
  - [ ] Destroying a preview or quitting via window close / Tray Quit / `Cmd+Q` drops `WebView` cleanly before window teardown and releases WebView process memory.

### Zero-Hop Local Hub, Multi-Node & iOS Interop
- [ ] **Zero-hop local Hub**: Creating/running tasks, streaming runs, elicitation approvals, rewind, and delivery work against an existing `.mangosteen/` repository with zero data migration loss (`schemaVersion` forward-compatible).
- [ ] **Remote / WSL / SSH nodes**: Provisioning and connecting remote Rust `mgs` nodes over SSH/WSL/tunnel works end-to-end.
- [ ] **iOS (`MangosteenCoreFFI.xcframework`)**:
  - [ ] Build & run `apps/ios` linked against `MangosteenCoreFFI.xcframework`.
  - [ ] Verify LAN Bonjour discovery, Noise_XX QR pairing + SAS verification, Noise_IK 1-RTT reconnect over `mgs-relay`, task messaging, approvals, and Diff inspection.

---

## 3. Legacy-Stack Cutover Status

- [x] **Promoted GPUI desktop app to `apps/desktop`** and removed legacy Tauri (`apps/desktop/src-tauri/`).
- [x] **Retired legacy TypeScript & Bun stack** (`src/`, `services/relay/`, `tests/`, `experiments/gpui-poc/`, `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json`, and legacy TS build/deploy scripts).
- [x] **Migrated CI, packaging, and Relay Docker to pure Rust** (`.github/workflows/rust-workspace.yml`, `desktop-release.yml`, `release.yml`, `scripts/package-macos-gpui.sh`, `scripts/package-windows-gpui.ps1`, `deploy/ecs/Dockerfile.relay`).
- [x] **Updated core repository docs** (`AGENTS.md`, `README.md`, `README.zh-CN.md`).
- [ ] **Future optional follow-up — Switch `apps/ios` to `MangosteenCoreFFI.xcframework`** (kept on standalone Swift packages per cutover scope).
