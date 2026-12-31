# Repository Guidelines

## Project Overview

Mangosteen is a local-first, multi-device **Conversational Async Worktree Control Plane** built on a unified **Rust + GPUI** workspace (`crates/mgs-*` + `apps/desktop`) with a native SwiftUI iOS companion (`apps/ios`). It coordinates coding-agent CLIs (`codex`, `agy`, and custom ACP agents) across isolated Git worktrees; project checks and heterogeneous reviews surface as transparent signals rather than hard blocking gates.

## Architecture & Data Flow

- **Project state lives on disk.** Each repo owns `.mangosteen/project.json` (checks, worktree, and remote repo config) and `.mangosteen/tasks/task-*/` (`task.json`, optional `plan.md`, `handoff.md`, `attachments/`, `checks/`, and `runs/`). `~/.mangosteen-hub/` holds the cross-project registry, worktrees, and telemetry. (Internal storage files carry an integer `schemaVersion` for on-disk compatibility, decoupled from product release versions.)
- **Shared Rust domain & transport core.** The desktop app (`apps/desktop`), headless CLI (`mgs`), HTTP/WS Hub (`mgs-server`), and E2EE blind relay (`mgs-relay`) all build on `crates/mgs-core`, `crates/mgs-hub`, `crates/mgs-protocol`, `crates/mgs-git`, and `crates/mgs-crypto`. Keep state transitions, worktree lifecycle rules, and delivery safety checks in `crates/mgs-core/`, not in HTTP routes or GPUI views.
- **Zero-hop local Hub + multi-device sync.** `apps/desktop` embeds `LocalHubStack` in-process via `LocalInProcessTransport` for zero-hop local operations and connects to remote/WSL/SSH devices via `RemoteHttpWsTransport` (`crates/mgs-client`). Live deltas/traces flow through `CoalescedStreamHandle` (`StreamStateReducer`) at 60Hz with timestamp/sequence guards.

## Key Directories

- `crates/mgs-protocol/`: canonical wire/storage contracts, errors (`MangosteenError`), task/run/review/mobile types.
- `crates/mgs-crypto/`: Noise_XX / Noise_IK E2EE handshakes, scrypt auth, pairing URIs, SAS verification.
- `crates/mgs-git/`: Git & worktree inspection, diff parsing, branch/sync/squash detection.
- `crates/mgs-core/`: atomic task store, task engine, 4-level worktree lifecycle, checks, delivery, rewind, attachments, skills, runtime lease, node export config.
- `crates/mgs-hub/`: L1 `HubExecutor`, multi-CLI drivers (`codex`, ACP), `ElicitationBroker`, automations, native Feishu channel, PR watcher, PTY `TerminalManager`, preview manager, remote nodes, self-update.
- `crates/mgs-server/`: Axum HTTP/WebSocket Hub API, `/ws/terminal`, `/ws/mobile` + Bonjour + Bark + relay client, `RuntimeEventBus`.
- `crates/mgs-cli/`: standalone `mgs` binary (`open/start/stop/restart/status/check/serve/init/tasks/diagnose/service/node/mobile`).
- `crates/mgs-relay/`: standalone blind E2EE WebSocket relay (`mgs-relay`) deployed via `deploy/ecs/Dockerfile.relay`.
- `crates/mgs-client/`: unified `HubTransport`, multi-device `ConnectionRegistry`, SQLite cache, SSH/WSL/local provisioner, `StreamStateReducer`, deep links, editor launcher.
- `crates/mgs-ffi/`: UniFFI Rust bindings for future iOS XCFramework packaging (`scripts/build-ios-xcframework.sh`).
- `apps/desktop/`: native GPUI + `gpui-kit` desktop app (`mangosteen-desktop`) with embedded local Hub, GPU PTY terminal (`alacritty_terminal` + `portable-pty` + remote `/ws/terminal`), lazy `gpui-webview` HTML/Mermaid sandbox preview, native tray, global hotkey, single instance, and self-contained `assets/{icons,vendor}`.
- `apps/ios/`: native SwiftUI iOS client (independent Swift packages under `apps/ios/Packages/`).

## Development Commands

Toolchain is pinned in `rust-toolchain.toml` (`1.101.0`, `rustfmt`, `clippy`).

```sh
# Run native GPUI desktop app (embeds local Hub in-process)
cargo run --release -p mgs-desktop --bin mangosteen-desktop

# Build standalone CLI & Relay binaries
cargo build --release -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay

# Formatting & strict Clippy gates
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p mgs-desktop --no-default-features --all-targets -- -D warnings
cargo clippy -p mgs-client --no-default-features --all-targets -- -D warnings

# Tests
cargo test --workspace                                          # full Rust test suite
cargo test -p mgs-desktop --no-default-features                 # headless desktop viewmodel & widget tests
cargo test -p mgs-core                                          # focused core domain tests

# Packaging
./scripts/package-macos-gpui.sh                                 # macOS .app + .dmg + mgs + mgs-relay
pwsh -File scripts/package-windows-gpui.ps1                     # Windows portable ZIP + NSIS installer
```

Do not start a foreground `mgs serve` alongside a managed Hub service for the same installation.

## Code Conventions & Common Patterns

- Standard `rustfmt` formatting and zero `clippy -D warnings` across default and `--no-default-features` builds.
- Use `MangosteenError` with stable machine-readable `MangosteenErrorCode` variants in `crates/mgs-protocol/src/errors.rs` and map codes to HTTP status in `crates/mgs-server/src/project_api/shared.rs`.
- Keep desktop viewmodels pure Rust and headless-testable under `cargo test -p mgs-desktop --no-default-features`; gate GPUI / `wry` / `tray-icon` / `global-hotkey` code behind `#[cfg(feature = "gui")]`.
- Keep asynchronous agent runs, cancellation (`-pgid`), turn queueing/steering, and code-root locks inside `mgs-hub`'s `HubExecutor`.

## UI Design & Review

- Follow the [design guide](docs/design/README.md) and reuse Plum Light / Dark semantic tokens in `apps/desktop/src/theme/tokens.rs` and shared primitives in `apps/desktop/src/theme/ui_kit.rs`.
- Keep task lists and tool summaries compact (`32px` task rows). Give conversation and plan prose a separate reading measure. Preserve selectable text, keyboard focus, and scroll-anchor pinning during 60Hz streaming.
- Keep `gpui-webview` (`SandboxPreviewView`) strictly lazy (0 WebViews at startup) and always synchronize `RightInspectorPanel::set_panel_visible(false)` when panels collapse, tabs switch, or modals open.

## Important Docs

- `docs/DESIGN.md`, `docs/FLOW.md`, `docs/DOMAIN_CONTRACT.md`: authoritative architecture, workflow, and on-disk storage contracts.
- `docs/DEPLOYMENT.md`: user services (`mgs service` / `mgs node`), LAN auth, upgrades, and recovery.
- `docs/PHASE5_CUTOVER_CHECKLIST.md`: physical macOS/Windows/iOS QA checklist and cutover status.
