# Repository Guidelines

## Project Overview

Mangosteen is a single-machine, multi-project **Conversational Async Worktree Control Plane** coordinating coding-agent CLIs (`codex`, `agy`, and custom ACP agents) across isolated Git worktrees. Each task owns a single unified conversation stream and a dedicated worktree; project checks and heterogeneous reviews surface as transparent signals rather than hard blocking gates.

## Architecture & Data Flow

- **Project state lives on disk.** Each repo owns `.mangosteen/project.json` (checks, worktree, and remote repo config) and `.mangosteen/tasks/task-*/` (`task.json`, optional `plan.md`, `handoff.md`, `attachments/`, `checks/`, and `runs/`). `~/.mangosteen-hub/` holds the cross-project registry, worktrees, and telemetry. (Internal storage files carry an integer `schemaVersion` for on-disk compatibility, decoupled from product release versions.)
- **All transports share the domain engine.** CLI and HTTP handlers call `src/core/engine.ts` (`task_store.ts`, `task_engine.ts`, `task_worktree.ts`, `task_delivery.ts`, `skills.ts`). Keep state transitions, worktree lifecycle rules, and delivery safety checks in `src/core/`, not in routes or React components.
- **Browser sync.** Mutations call the project API handler, core validates and persists under a project lock, and the server broadcasts WebSocket updates. The browser invalidates TanStack Query caches and refetches; live streaming deltas/traces update `streamStore` directly with timestamp guards.

## Key Directories

- `src/core/`: task contracts, atomic storage, Git/Worktree 4-level lifecycle, transparent checks/delivery, portable `SKILL.md` discovery, single-owner runtime lease (`runtime_lease.ts`), and outbound node export config (`node_export.ts`).
- `src/hub/`: unified L1 `HubExecutor`, prompt builder (`prompt.ts`), multi-CLI drivers (`drivers/`, `codex_app_server.ts`), `approval_policy.ts` / `ElicitationBroker`, routing, discovery, pricing, telemetry, and sandbox preview manager.
- `src/cli/`, `src/server/`: lean `mgs` CLI (`open/start/stop/restart/status/check/serve/init/tasks/diagnose/service/node`) and HTTP/WebSocket Hub server (`event_bus.ts` for UI/tunnel event fan-out).
- `src/web/`: React 19 client (`components/mangosteen/`, `queries.ts`, `stores/`). `queries.ts` owns server state; `stores/` holds UI, per-task draft, and live stream state.

## Development Commands

```sh
bun install
bun run dev                                                     # foreground Hub with live UI rebuild
bun run serve                                                   # foreground Hub (127.0.0.1:4318)
bun run typecheck                                               # strict tsc --noEmit
bun test tests/core/task_engine.test.ts                         # focused domain tests
bun run test:fast                                               # isolated non-browser regression
bun run test:browser:smoke                                      # fast Chromium bundle & shell smoke test
bun run test:browser                                            # parallel Chromium browser E2E suites
bun run test                                                    # isolated full regression
```

There is no standalone build or lint script. The server bundles the browser entry with `Bun.build` and compiles Tailwind at startup. Set `MANGOSTEEN_DEV_WEB=1` for UI development. Do not start a foreground Hub alongside a managed Hub for the same installation.

## Code Conventions & Common Patterns

- Two-space indentation, double quotes, semicolons, camelCase functions, PascalCase types and React components.
- Use `MangosteenError` with stable machine-readable codes and map codes to HTTP status in `src/server/project_api/shared.ts`.
- Inject services through typed factory parameters (`createProjectApiHandler(deps: ProjectApiDeps)`).
- Keep asynchronous agent runs, cancellation (`-pgid`), turn queueing/steering, and code-root locks inside `HubExecutor`.

## Important Files

- `src/cli/index.ts`: `mgs` entry. `src/server/index.ts`: server composition and web bundling. `src/web/app.tsx`: React entry.
- `src/core/types.ts`, `src/core/validate.ts`, `src/core/task_store.ts`, `src/core/task_engine.ts`: check these together when changing persisted task/project shapes.
- `docs/DESIGN.md`, `docs/FLOW.md`, `docs/DOMAIN_CONTRACT.md`: authoritative architecture and workflow specifications.

## UI Design & Review

- For Web UI changes, start with the [design guide](docs/design/README.md) and follow the links for the affected surface. Check the current branch's `src/web/styles.css` and shared components before using a proposed token or variant.
- Keep task lists and tool summaries compact. Give conversation and plan prose a separate reading measure. Preserve code, path and copied text, keyboard focus, and scroll position during streaming.
- Reuse semantic colors and spacing. Prefer grouping by proximity. Keep status meaning clear in both themes and with reduced motion.
- Use the [UI review checklist](docs/design/review-checklist.md) to select checks and report what ran. For reading layout changes, run `bun test tests/web/reading_layout_browser.test.ts`. Set `MANGOSTEEN_CAPTURE_UI=1` for local comparison screenshots.
- Update the relevant guide page alongside reusable design decisions. Keep task-specific exceptions close to the component.

## Testing & QA

Use `bun:test`. Verification is agent-driven (Mangosteen does not run heavy post-turn auto-checks; any configured check command that passes on the final working tree is passively claimed without re-running). Scale verification proportionally to the change size:
- Trivial tweaks (copy, single CSS color/spacing, comments): skip heavy test suites.
- Code/logic changes: run affected `tests/<area>/*.test.ts` and `bun run typecheck` (or `bun run test:fast` before manual merging).
- UI changes (`src/web/**`, `src/server/web_assets.ts`): scale browser verification to the change size and confirm Chromium actually ran (not skipped):
- Small UI tweaks (copy, styles, minor layout/component adjustments): run `bun run test:browser:smoke` (and optionally a targeted test via `bun test tests/web/<domain>_browser.test.ts -t "<pattern>"`).
- Core UI interaction changes (`workspace_core`, `conversation_scroll`, `diff_review`, `plan`, `delivery`), asset bundling (`src/server/web_assets.ts`), or pre-merge full verification: run the affected `tests/web/*_browser.test.ts` suite(s) or full parallel `bun run test:browser`.
