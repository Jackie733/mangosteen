**English** | [简体中文](README.zh-CN.md)

# Mangosteen — Local-First Agentic Development Environment

A local-first, multi-device, agent-agnostic **Conversational Async Worktree Control Plane (ADE)** built in **Rust + GPUI** for coordinating multiple Git repositories and multiple Coding Agent CLIs (`codex`, `agy`, and custom ACP agents) from one fast native desktop app (`apps/desktop`) with a SwiftUI iOS companion (`apps/ios`) and headless CLI/Hub (`mgs`).

Instead of juggling terminal windows or heavy ticket state machines, every **Task** owns one isolated **Git Worktree**, one unified **conversation stream**, optional `plan.md`, transparent Checks signals, heterogeneous review cards, and one-click local merge or GitHub/Gitee PR delivery.

Repository: [Jackie733/mangosteen](https://github.com/Jackie733/mangosteen)

---

## Core Capabilities

1. **Conversational L1 Control Plane (Zero-Form Task Orchestration)**
   - One-click `+` spawns a Task with a dedicated Git Worktree (`task/<id>`), supporting `.worktreeinclude`, `copyFiles`, and `setupScript`.
   - Stay in `Auto` mode for natural discussion-to-coding flow, or switch to `Plan` (`/plan` or `Shift+Tab`) to research and author `plan.md` in a read-only workspace.
   - Unified cross-engine slash commands (`/plan`, `/review`, `/check`, `/compact`) plus automatic repo/user `SKILL.md` discovery, live `@file` search, large-paste attachment offloading (>32 KB), persistent **Queue**, and real-time **Steer** (`Cmd/Ctrl+Enter`).

2. **Multi-CLI Dispatch & Cross-Harness Continuity**
   - Automatically discovers local `codex`, `agy`, and custom ACP CLIs and catalogs, with global model visibility controls and per-project remembered model selection.
   - **Quota-Pool Concurrency Awareness**: Composer surfaces live concurrent run counts per subscription pool so you can spread parallel tasks across providers and avoid rate-limit contention.
   - **Seamless Handoff**: reuses native CLI sessions on same-harness turns and synthesizes a bounded `handoff.md` when switching harnesses or recovering from failures.

3. **Safe 4-Level Worktree Lifecycle & Conflict Radar**
   - **Instant cleanup on delivery** (with automatic fast-forward of clean sibling worktrees), **clean/dirty close protection**, **idle zero-change auto-recycle** (default 24h) with transparent remount on next message, and **WIP checkpoints + one-click rollback**.
   - **Multi-Worktree Conflict Radar**: detects overlapping modified files across concurrent open tasks and surfaces gentle warnings in both the sidebar and Diff panel before merge collisions happen.

4. **Layered Transparent Checks & Global Check Queue**
   - Checks and heterogeneous reviews surface objective green/red/stale/skipped signals without blocking developer merge sovereignty.
   - Supports **L1 fast checks** (`runOnAutoCheck: true`) vs. **L2 heavy delivery checks** (`runOnAutoCheck: false`), optional glob **`matchPaths`** (skip UI/browser suites automatically when untouched), and a **Hub-wide Check concurrency queue** (default `MANGOSTEEN_CHECK_CONCURRENCY=2`) to keep parallel worktrees responsive.
   - **Agent-driven passive check claiming** (checks already verified by the coding agent on the final working tree are claimed without re-running) plus **zero-config Sandbox Preview** with `package.json` `dev` detection, `-pgid`-verified port discovery, and idle reaping.

5. **Low-Friction Code Review & Delivery**
   - **Inline Diff Line Comments**: click any line in the Diff viewer to add review notes across files, then insert them into Composer or dispatch a structured **one-click fix** directly to the coding agent.
   - **Heterogeneous Code Review**: trigger an independent reviewer model (`/review` or right panel); structured findings appear inline in the conversation stream with one-click fix actions.
   - **One-Click Delivery**: Squash merge to main, create/sync GitHub or Gitee PRs, sync latest main, or rollback to any WIP checkpoint.

6. **Anywhere ADE: Resident Hub, Multi-Device Nodes & Precision Notifications**
   - Runs as a resident user service (`mgs open` / `mgs start`, default `127.0.0.1:4318`) with optional password-protected LAN access (`mgs service install --host 0.0.0.0`).
   - **Multi-Device Primary Hub & Outbound Nodes (`mgs node`)**: one resident Primary Hub coordinates multiple remote machines (e.g., Windows WSL2, Linux boxes, secondary Macs) over a single outbound WebSocket tunnel with zero open ports on remote nodes — including per-node model visibility / CLI refresh / custom ACP agents, cross-node promotion from the General workspace, and Hub-side reverse-proxied remote Sandbox Previews (HTTP + WebSocket HMR).
   - **Precision Human-Attention Notifications & Feishu Bot**: background browser desktop notifications, outgoing **Webhooks** (Feishu / DingTalk / WeCom / Slack / Discord / generic JSON), and a full bidirectional **Feishu private-chat bot** (focus-task model, interactive Card 2.0, `/model` per-node selection, `/diff`, `/close`, `/plan /review /check /compact` & `SKILL.md` passthrough, live in-place progress cards, bidirectional image/file attachments, and clickable task deep links).

---

## Quick Start

### 1. Native Desktop App (Rust + GPUI, Recommended)

Requires Git and Rust (`rust-toolchain.toml` auto-selects the workspace toolchain):

```sh
cargo run --release -p mgs-desktop --bin mangosteen-desktop
```

The desktop app embeds a zero-hop in-process local Hub, native system tray, global QuickBar hotkey (`Cmd/Ctrl+Shift+M`), GPU PTY terminal (local + remote devices), and lazy HTML/Mermaid sandbox preview.

To build distributable installers:

```sh
./scripts/package-macos-gpui.sh                  # macOS .app + .dmg + mgs + mgs-relay
pwsh -File scripts/package-windows-gpui.ps1      # Windows portable ZIP + NSIS installer
```

### 2. Headless Hub CLI (`mgs`) & User-Level Service

Build or install the standalone Rust `mgs` binary (`scripts/install.sh` on macOS/Linux/WSL2, `scripts/install.ps1` on Windows):

```sh
cargo build --release -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay
./target/release/mgs service install
./target/release/mgs status
```

macOS uses a LaunchAgent; Linux/WSL2 uses a systemd user service (`127.0.0.1:4318` by default, reusing your local CLI credentials without modifying login state).

To access a headless Hub from other devices on your LAN or Tailnet:

```sh
mgs service install --host 0.0.0.0
```

First non-loopback installation automatically generates and prints an access password (stored as a scrypt hash in `~/.mangosteen-hub/auth.json` with mode `0600`). To rotate it later, run `mgs service password`.

### 3. Connecting Remote Execution Nodes (`mgs node`)

To manage repositories and Agent CLIs on another machine (such as Windows WSL2) from your Primary Hub or Desktop App:

1. Expose the Hub on your LAN or Tailnet (`mgs service install --host 0.0.0.0`), or add a WSL/SSH/HTTP device directly in Desktop **Add Device**.
2. To attach an outbound node, create a node token in **Settings → Remote Nodes** and run:

```sh
mgs node connect http://<hub-host>:4318 --id wsl --token <one-time-token> --save-only
mgs node install
mgs node status
```

Remote nodes dial outbound over `/ws/node` (no inbound port required), automatically capture shell proxy variables on `mgs node install`, and support full task execution, PTY terminals, cross-node General-workspace promotion, and reverse-proxied Sandbox Previews. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for details.

### 4. Format, Clippy & Tests

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p mgs-desktop --no-default-features --all-targets -- -D warnings
cargo test --workspace
cargo test -p mgs-desktop --no-default-features
```

---

## Architecture & Documentation

| Document | Purpose |
| :--- | :--- |
| [简体中文 README](README.zh-CN.md) | Chinese overview and quick start |
| [docs/DESIGN.md](docs/DESIGN.md) | Authoritative architecture, UI layout, design principles, and permission boundaries |
| [docs/design/README.md](docs/design/README.md) | Web UI design guide, component patterns and visual review checklist (Chinese) |
| [docs/FLOW.md](docs/FLOW.md) | L1 execution loop, Check layering/queue, and 4-level Worktree lifecycle |
| [docs/DOMAIN_CONTRACT.md](docs/DOMAIN_CONTRACT.md) | On-disk layout, invariants, and storage contracts |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | macOS/Linux/WSL2 user services, LAN auth, upgrades, and recovery |

---

## Runtime & Security Boundaries

- **Local-first storage**: project state lives in `<repo>/.mangosteen/` (ignored locally via `.git/info/exclude` by default); cross-project registry, worktrees, uploads, and telemetry live in `~/.mangosteen-hub/`.
- **Process group isolation**: every external CLI child process runs in its own process group (`-pgid`) for clean cancellation without orphan processes.
- **Git safety guardrails**: never overwrites a dirty main checkout during merge, aborts cleanly on merge conflicts, refuses path traversal or escaping symlinks, and never deletes dirty worktrees without explicit confirmation.
