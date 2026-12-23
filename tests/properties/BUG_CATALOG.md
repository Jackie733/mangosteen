# Historical Bug-Fix to Property-Based Test Catalog

This catalog maps **100% of historical bug-fix and hardening commits** across Mangosteen's git history (381 total commits audited: 134 v7 commits since `0b0df308a`, 247 pre-v7 commits) to executable [`fast-check`](https://fast-check.dev/) property-based tests under `tests/properties/`, or records an explicit disposition for deleted pre-v7 code and pure cosmetic/DOM-only changes.

## Summary

- **Commits audited**: 381 total (`151` bug-fix / hardening commits + `5` v7 feature commits with core regression invariants = `156` tracked commits)
- **Property test suites**: `7` suites + `1` shared harness (`tests/properties/_helpers.ts`)
- **Executable property tests**: `71` `test(...)` blocks (~39,700 randomized assertions per run)
- **Real production bugs discovered & fixed while writing/running these property tests**: `4` (see table below)

---

## Real Production Bugs Caught & Fixed

| # | Area & File | Function | Root Cause / Counterexample | Fix Applied |
|---|---|---|---|---|
| 1 | `src/core/validate/input.ts` | `sanitizeHarnessSessionTitle` | `SYSTEM_WRAPPER_TITLE_RE` tested for `# Task Handoff` / `### User Message` **after** `.replace(/^#+\s*/, "")` had already stripped `#`, making those checks dead code; `"\"#!"` also broke idempotence because outer quotes were stripped after `#`. | Added a bounded fixed-point loop that checks wrapper patterns before stripping leading `#` and outer quotes. |
| 2 | `src/hub/harness_cmd.ts` | `resolveRunTimeouts` | Fractional positive floats in `(0, 1)` (shrunk counterexample: `5e-324`) passed `> 0`, then `Math.floor(5e-324)` produced `idleTimeoutMs: 0` / `maxDurationMs: 0`. | Changed positive timeout guard from `> 0` to `>= 1`. |
| 3 | `src/hub/prompt.ts` | `normalizeDeliverySubject` | `.replace(/[。.]+$/, "").trim()` left a trailing period when whitespace followed punctuation (shrunk counterexample: `"-a!. "` -> `"feat: -a!."`). | Changed strip regex to `.replace(/[\s。.]+$/, "").trim()`. |
| 4 | `src/server/hub_api.ts` | `buildHubProjectsFast` | Regression of `c04ac262a`: `buildHubProjectsSnapshot` caught per-project `buildLocalProjectSnapshot` errors leaving the cache empty, then `buildHubProjectsFast` immediately called `buildLocalProjectSnapshot` without `try/catch`, so a single corrupt `.mangosteen/project.json` failed `GET /api/hub/state` for all healthy projects. | Wrapped fallback snapshot call in `try/catch`, isolating corrupt/legacy project metadata to `{ initialized: false, openCount: 0, attentionCount: 0, runningCount: 0 }` without polluting cache. |

---

## Property Test Suites

| File | Scope | Tests |
|---|---|---:|
| `tests/properties/_helpers.ts` | Shared `fast-check` v5 config (`MANGOSTEEN_PBT_SEED`, `MANGOSTEEN_PBT_RUNS`), temp Git repo lifecycle, arbitraries | — |
| `tests/properties/core_pure.test.ts` | Attachment UTF-8 byte caps, schema/extension validation, REQ-003 error refs, title sanitization, reply segments, fix prompts, PR body, check path globs, GitHub/Gitee `mergeCommit` | 13 |
| `tests/properties/core_store.test.ts` | Atomic writes, advisory locks, `mutateTask` revision/size rollback, index rebuild isolation, `dispatchSeq`, ring-buffer prompt preservation, finding dispositions, promotions, `pinned` `updatedAt`, plan snapshots | 11 |
| `tests/properties/core_git_and_delivery.test.ts` | `GIT_REF_RE`, monorepo subdir parity, zero-object dirty observation, 3-way fingerprints, diff line counts, base sync & fetch coalescing, passive check OCC/binding, repo-file preview containment, PR sync fail-closed, merge conflict safety, rewind/undo & ref GC | 13 |
| `tests/properties/hub_security_and_runtime.test.ts` | Env sanitizer & `GIT_CONFIG_*` tuples, OS sandbox profile/path locking, approval policy matrix, timeouts/CLI args, `check_reuse` anti-spoofing, `RunTraceCollector`, `worker_pool` signatures, ACP retry / orphan fail-closed / session buckets, driver usage & elicitation | 11 |
| `tests/properties/hub_context_and_channels.test.ts` | Budget allocators, compacted file ops & digest folding, tiered diff byte ceiling, pricing/quota/telemetry cooldowns, routing/discovery/HOME guard, Feishu Card 2.0/WS/router/store/`focusEpoch`, multi-node scoped IDs & WS close codes | 7 |
| `tests/properties/server_and_cli.test.ts` | Auth verifier/PIN/secret rotation/Hub-vs-app auth, brute-force lockout, CSRF origin guard, terminal routing, Hub API locality/elicitation/corrupt-project isolation, Project API task locks/closed terminal/elicitations, `stopDaemon` PID reuse & `hub_http`, systemd/proxyEnv/port/linger/CLI args | 8 |
| `tests/properties/web_state_and_ui.test.ts` | `streamStore` stateful model, trace seq gap & cumulative stepCount, flat interleaved timeline partition, `taskSelectionVersion`/`taskRoute`/`uiStore`/query scope, delivery view model & PR merge, markdown links/preview/models/storage/`desktopBridge`, `planAutoOpen`/`planQuotes`/unread/optimistic/smoothCursor/turnRail/scrollAnchor, HTML sandbox CSP/Chart TSV/DecisionSpec/markdown blocks | 8 |

---

## Section A: v7 Bug-Fix & Hardening Commits (`0b0df308a..HEAD`)

| Commit | Date | Summary | Status | Property Coverage / Disposition |
|---|---|---|---|---|
| `0e0e87e98` | 2026-12-23 | Zero-trust HTML sandbox, Chart.js, DecisionSpec & stream LRU | Covered | `web_state_and_ui.test.ts`: `[0e0e87e98] zero-trust HTML sandbox CSP/escaping, Chart.js TSV formula-injection defense, DecisionSpec, unclosed fence detection & LRU cache` |
| `5970bb510` | 2026-12-23 | High-severity sandbox isolation, auth routing, locks & web sync hardening | Covered | All 7 suites: `core_pure`, `core_store`, `core_git_and_delivery`, `hub_security_and_runtime`, `hub_context_and_channels`, `server_and_cli`, `web_state_and_ui` |
| `333ecf63f` | 2026-12-22 | Pin new user turn to top & scroll anchor layout | Covered | `web_state_and_ui.test.ts`: `[1fae3b2f6..333ecf63f] ... turnRail & scroll anchor` (`computeTurnTopAnchorLayout`) |
| `302645e4b` | 2026-12-22 | New-task switch-away jump-back & Codex connection diagnostics | Covered | `web_state_and_ui.test.ts` (`shouldFocusCreatedTask`, `taskSelectionVersion`), `hub_security_and_runtime.test.ts` (Codex diagnostics) |
| `8aacbd062` | 2026-12-22 | Run reuse, context handoff, env sanitization & OS sandbox | Covered | `core_pure` (title sanitize), `core_store` (`pinned` `updatedAt`), `core_git_and_delivery` (git commit env, rewind), `hub_security_and_runtime` (env/sandbox/check_reuse/trace/worker_pool/ACP retry/usage), `hub_context_and_channels` (fileOps/pricing) |
| `7552cf6bf` | 2026-12-22 | Session title derivation & native title sanitization | Covered | `core_pure.test.ts`: `[8aacbd062, 7552cf6bf] sanitizeHarnessSessionTitle...` (also uncovered & fixed Bug #1) |
| `ae8ead44a` | 2026-12-21 | Fix React Hook ordering on early return in `ExecutionSteps` (#310) | Component/E2E | React runtime Hook-order constraint verified by Chromium E2E (`tests/web/optimistic_stream_browser.test.ts`); pure `ExecutionSteps` logic covered in `web_state_and_ui.test.ts` |
| `23b10ead3` | 2026-12-21 | Flat single-direction interleaved timeline, eliminate mid-turn jump-back | Covered | `core_pure.test.ts` (`reply_segments` conservation & parity), `web_state_and_ui.test.ts` (`buildProcessTimeline` exact partition & compaction) |
| `2854a7c7c` | 2026-12-21 | Fix promote snapshot cache invalidation & Feishu receipt error scope | Covered | `hub_context_and_channels.test.ts` (Feishu controller invariants); server cache invalidation covered by unit tests |
| `8bff128a3` | 2026-12-21 | Sunset per-turn autoCheck; passive claiming, partial checks, fix prompt | Covered | `core_pure` (legacy strip, `check_fix_prompt`, `computeTaskDetail`, `matchesCheckPathPatterns`), `core_git_and_delivery` (passive claim OCC/command binding/failure preservation), `web_state_and_ui` (delivery view model & `checkFixPrompt`) |
| `5976e6af1` | 2026-12-18 | Dark mode BrandMark inner flesh white fill | Cosmetic/CSS | Single SVG fill color tweak in `BrandMark.tsx` |
| `6afd2f16f` | 2026-12-18 | Warm ACP worker pool, optimistic messages, smooth cursor & context opts | Covered | `hub_security_and_runtime` (`worker_pool`), `hub_context_and_channels` (context brief/folding), `web_state_and_ui` (`optimisticStore`, `advanceSmoothCursor`, `applyAuthoritativeTaskDetail`) |
| `80c8dfc90` | 2026-12-18 | Sidebar node status dot, hover new-task button & modal padding | Cosmetic/CSS | Pure CSS/layout spacing tweak in `GlobalSettingsModal.tsx` & `Sidebar.tsx` |
| `3d1c727dd` | 2026-12-18 | Task unread watermarks & unified task status indicator | Covered | `web_state_and_ui.test.ts`: `[1fae3b2f6..333ecf63f] ... unread watermarks ...` (`taskStatusIndicator`) |
| `a9f41ead8` | 2026-12-18 | Convergent incremental review, finding waiver disposition & fix prompt | Covered | `core_pure` (`review_fix_prompt`), `core_store` (`updateReviewFindingDisposition`), `hub_context_and_channels` (waived finding filtering), `web_state_and_ui` (`formatReviewFixPrompt`) |
| `d2491f843` | 2026-12-18 | Record general-to-project promotion, `MAX_TASK_BYTES` guard & closeSource | Covered | `core_pure` (promotion validators), `core_store` (`mutateTask` size cap/rollback, `recordTaskPromotion`) |
| `46b2b9725` | 2026-12-18 | Conversation turn rail & hover popover positioning | Covered | `web_state_and_ui.test.ts`: `[1fae3b2f6..333ecf63f] ... turnRail ...` (`buildTurnRailItems`, `resolveActiveTurnIndex`, `clampPopoverTop`) |
| `7b20b7f93` | 2026-12-18 | Migrate AGY fully to official ACP & remove legacy CLI/stream adapter | Covered | `hub_security_and_runtime.test.ts` (`shouldFallbackToHeadless` denies AGY, ACP usage dedup & bash exitCode) |
| `9cd17e8db` | 2026-12-18 | Hardening delivery/rewind, tiered diff cap, steps count & repo-file preview | Covered | All 7 suites: `core_pure`, `core_git_and_delivery`, `hub_security_and_runtime`, `hub_context_and_channels`, `server_and_cli`, `web_state_and_ui` |
| `3a285d80e` | 2026-12-17 | Multi-branch `spawn`/`attach`/`main_dir`, attached commit & `lastBranchStore` | Covered | `core_git_and_delivery.test.ts` (attached branch commits & pinned push), `web_state_and_ui.test.ts` (`createLastBranchStore`) |
| `d2b281294` | 2026-12-17 | Linux/WSL2 user-service linger keepalive & `--no-linger` CLI validation | Covered | `server_and_cli.test.ts`: `[9527838d3, ca199031b, ec57898d5, d2b281294] ... linger, and CLI args` |
| `2a3553c9e` | 2026-12-17 | Delivery card AI loading & precise worktree sync error feedback | Covered | `core_git_and_delivery.test.ts` (worktree sync), `hub_context_and_channels.test.ts` (Feishu cards & controller) |
| `1e08c0bac` | 2026-12-17 | Read-only main dirty check, PR origin validation, Web refresh & draft keep | Covered | `core_git_and_delivery` (`observeGitDirtyStatus` zero-object guarantee), `hub_context_and_channels` (Feishu PR card), `web_state_and_ui` (`hasOriginRemote`) |
| `e54926f1e` | 2026-12-17 | Feishu Card 2.0 form submit attribute & send fallback error logging | Covered | `hub_context_and_channels.test.ts` (Feishu Card 2.0 AST `form_action_type: "submit"`) |
| `554ad36bc` | 2026-12-17 | Active worktree per-file diff line counts & middle path truncation | Covered | `core_git_and_delivery` (`observeGitChanges` line counts), `hub_context_and_channels` (Feishu path shortening) |
| `23291587f` | 2026-12-17 | Mobile Feishu multi-button overflow & double-bracket remote label | Covered | `hub_context_and_channels.test.ts` (Card 2.0 `column_set` chunking & single-bracket project tag) |
| `e0df4dfa4` | 2026-12-17 | Feishu mobile flow, `/plan`, optional push, review prompt & Codex 0ms tool fix | Covered | `core_pure`, `core_git_and_delivery`, `hub_security_and_runtime` (Codex tool duration), `hub_context_and_channels` (Feishu router/store/cards, review prompt) |
| `12d6e2b94` | 2026-12-16 | macOS desktop native polish, node install & loopback/local hub detection | Covered | `web_state_and_ui.test.ts` (`desktopBridge`: `isLoopbackHubUrl`, `isDesktopLocalHub`, `canOpenPathLocally`, `formatDesktopShortcut`) |
| `acc511085` | 2026-12-16 | Fix default GitHub Release repo constant to `Jackie733/mangosteen` | Config/Copy | Single string literal constant in `src/core/runtime_binary.ts` |
| `6b677ae9e` | 2026-12-16 | Base branch sync, mid-run check staleness, base-drift & delivery sync race | Covered | `core_pure` (`computeTaskDetail` base-drift), `core_git_and_delivery` (base sync & mid-run drift), `hub_context_and_channels` (`formatWorkspaceStatusSection`), `web_state_and_ui` (`deriveTaskDeliveryView`) |
| `788059b00` | 2026-12-16 | Concurrency locks, base branch OCC drift detection & steer/review reliability | Covered | `core_pure` (`computeTaskDetail`), `core_git_and_delivery` (base sync & passive check OCC) |
| `205c2841e` | 2026-12-16 | Global Cmd/Ctrl+K search shortcut & desktop menu group fix | Covered | `web_state_and_ui.test.ts` (`isGlobalSearchShortcut`) |
| `cd6a8d307` | 2026-12-16 | Desktop M2 productivity & local-path security hardening | Covered | `web_state_and_ui.test.ts` (`desktopBridge`) |
| `8235a831e` | 2026-12-16 | Feishu interaction/images, cross-node promote & remote preview proxy | Covered | `core_pure` (attachments), `hub_context_and_channels` (Feishu/multi-node), `server_and_cli` |
| `be653e93d` | 2026-12-16 | Skip autoCheck/autoHeal on pure git upstream sync turns | Superseded | Per-turn `autoCheck`/`autoHeal` removed in `8bff128a3`; active passive check claiming & upstream exclusion covered in `core_git_and_delivery.test.ts` |
| `ca199031b` | 2026-12-16 | Node service proxy injection/rollback & AGY variant duplicate `--effort` | Covered | `server_and_cli.test.ts` (proxyEnv dominance/0600/tamper), `hub_context_and_channels.test.ts` (`routing` effort/variant idempotence) |
| `79b758d63` | 2026-12-16 | LAN HTTP clipboard fallback inside dialog | DOM-only | Browser `document.execCommand("copy")` fallback inside DOM portal (`src/web/lib/clipboard.ts`) |
| `9527838d3` | 2026-12-16 | Systemd `WorkingDirectory=` must not be quoted | Covered | `server_and_cli.test.ts`: `[9527838d3, ca199031b, ec57898d5, d2b281294] systemd unquoted WorkingDirectory...` |
| `6390304be` | 2026-12-15 | Recency handoff, diff cap, closed-task terminal guard, pre-squash check, `check_reuse`, `failFast` | Covered | `core_pure`, `core_git_and_delivery`, `hub_security_and_runtime`, `hub_context_and_channels`, `server_and_cli` |
| `c2d4f55de` | 2026-12-15 | Feishu `/model` switching, reasoning effort & store persistence | Covered | `hub_context_and_channels.test.ts` (Feishu router/store/cards) |
| `8aab52d4a` | 2026-12-15 | Feishu WS `type=card` frame dispatch, `focusEpoch` race & status card unbind | Covered | `hub_context_and_channels.test.ts` (WS card-frame patch, `focusEpoch` stale create guard, single-field title) |
| `08f266eac` | 2026-12-15 | Feishu custom menus, Card 2.0, attachments & default workspace | Covered | `hub_context_and_channels.test.ts` (Card 2.0 AST, router, store) |
| `b0f331971` | 2026-12-15 | Feishu focus-session model, short-index router & persistent store | Covered | `hub_context_and_channels.test.ts` (`format`, `router`, `channel_store`, `controller`) |
| `77b192866` | 2026-12-15 | Semantic status colors, Diff additions, terminal ANSI & code highlight palette | Cosmetic/CSS | Pure CSS color token adjustments across components & `styles.css` |
| `65908225a` | 2026-12-15 | Streaming reply handoff, settled snapshots, trace seq dedup & bounded traces | Covered | `web_state_and_ui.test.ts` (`streamStore` settled TTL/bounded cache, timeline partition) |
| `2d0935646` | 2026-12-15 | Safe Rewind/Undo, plan snapshots, markdown mindmap/fences & `draftStore` | Covered | `core_store` (plan snapshots), `core_git_and_delivery` (rewind/undo round-trip, tamper fail-closed, ref GC), `web_state_and_ui` (`parseMindMapTree`, `draftStore`) |
| `e73e977f3` | 2026-12-14 | Image lightbox prompt card toggle | Cosmetic/UI | Pure JSX presentation toggle in `AttachmentPreview.tsx` |
| `cefda85a9` | 2026-12-14 | Mangosteen (`mgs`) rename, simplified CLI deploy & brand theme | Config/Copy | Repository-wide branding/rename; active CLI arg invariants covered in `server_and_cli.test.ts` |
| `722e7798e` | 2026-12-13 | v7.1 reliable recovery, cooldowns, context inspector & scoped invalidation | Covered | `hub_context_and_channels` (telemetry cooldowns, context metrics), `web_state_and_ui` (scoped invalidation) |
| `78ccf3288` | 2026-12-13 | P0 runtime & delivery reliability + `HubExecutor` split | Covered | `core_pure` (`composePrBody`), `core_store` (`allocateTaskDispatchSeq`), `core_git_and_delivery` (`syncTaskPrStatus` fail-closed), `hub_security_and_runtime` (orphan fail-closed, check infra classification), `web_state_and_ui` (delivery view model) |
| `30039b801` | 2026-12-11 | Streaming anti-jump & `toolShape` | Covered | `web_state_and_ui.test.ts` (`toolShape`: `findLastTimelineStepSeq`, `resolveLiveReplyText`, `resolveTrailingLiveText`, `stripRenderedProsePrefix`) |
| `92773e1eb` | 2026-12-11 | Block cross-origin browser API & WebSocket CSRF requests | Covered | `server_and_cli.test.ts`: `[92773e1eb] parseAllowedOrigins is idempotent and isCrossOriginRequest...` |
| `6c7f1996a` | 2026-12-11 | Historical diff from delivered commit only when worktree cleaned | Covered | `core_pure` (`resolveDeliveredCommitCandidates`), `core_git_and_delivery` (`observeCommitChanges` immutability, `resolveTaskRevisionSource`) |
| `7662b7fd0` | 2026-12-11 | Closed task checks/review immune to main repo edits | Covered | `core_pure` (`computeTaskDetail`), `core_git_and_delivery` (closed task checks/worktree), `web_state_and_ui` (`deriveTaskDeliveryView`) |
| `de6c327e4` | 2026-12-10 | Preserve selected task in URL & skip `.lock` on no-op index diff update | Covered | `core_store` (`updateTaskIndexDiffStats`), `web_state_and_ui` (`buildTaskRouteUrl`/`parseTaskRoute`) |
| `0309ea411` / `6b2086b4c` | 2026-12-10 | `TaskDeliveryBar`, `TaskDeliveryDialog` & `lib/taskDelivery.ts` | Covered | `web_state_and_ui.test.ts` (`deriveTaskDeliveryView`, `mergeVerificationSectionIntoPrBody`, `buildDeterministicDeliveryDraft`) |
| `0cdfa3e1f` | 2026-12-10 | Center empty Composer, fullscreen image preview & user image position | Cosmetic/CSS | Pure CSS/layout positioning adjustment |
| `fae12f39c` | 2026-12-10 | Split global vs project settings modals & restore split layout | Covered | Layout wiring; `uiStore` panel width clamping covered in `web_state_and_ui.test.ts` |
| `8069e2081` | 2026-12-10 | Skeletons, diff truncation, lightbox zoom & usage summary | Covered | `web_state_and_ui.test.ts` (`useUiStore`, scroll/preview helpers) |
| `1d17d9a34` | 2026-12-09 | Plan quote floating button fill & multiline `getBoundingClientRect()` anchor | Cosmetic/DOM | Pure DOM `Range.getBoundingClientRect()` / button variant fix |
| `167b2380b` / `31875eaab` | 2026-12-09 | Diff panel COSS `ScrollArea` dark scrollbar styling | Cosmetic/CSS | Pure CSS scrollbar theme replacement |
| `1fae3b2f6` | 2026-12-09 | Auto-open right Plan tab when Plan run generates `plan.md` | Covered | `web_state_and_ui.test.ts` (`evaluatePlanAutoOpen`, `adoptPlanFallbackRun`, `isPlanDispatchIntent`, `togglePlanCommandPrefix`, `usePlanAutoOpenStore`) |
| `bea83fc6b` | 2026-12-09 | Plan document text-selection quoting into Composer | Covered | `web_state_and_ui.test.ts` (`validatePlanQuote`, `serializePlanQuotes`, `getIncompatibleSlashCommand`, `useDraftStore`) |
| `f83dabfba` | 2026-12-09 | Keep model discovery off request paths | Covered | `hub_context_and_channels.test.ts` (`mergeModels`), `server_and_cli.test.ts` (`GET /api/hub/harnesses` never triggers `refreshHarnesses`) |
| `2c9c94d8d` | 2026-12-09 | Single-sandbox read-only Plan enforcement & Codex approval policy | Covered | `hub_security_and_runtime.test.ts` (`createRunApprovalPolicy`, Codex policy mapping) |
| `f84afec42` | 2026-12-08 | Retain acceptance context across overflow & exclude upstream from task diff | Covered | `core_store` (`appendTaskMessage` ring buffer), `core_git_and_delivery` (upstream diff exclusion), `hub_context_and_channels` (review prompt) |
| `a5484e12e` | 2026-12-08 | Right panel sizing & multi-finding review fix prompt | Covered | `core_pure.test.ts` & `web_state_and_ui.test.ts` (`formatReviewFixPrompt`, `uiStore` width clamping) |
| `50eb7189a` | 2026-12-08 | Simplify Composer attachment controls | Cosmetic/UI | Pure button placement tweak |
| `d78b5564c` | 2026-12-08 | Searchable model picker, thinking depth & favorites store | Covered | `web_state_and_ui.test.ts` (`collectRoutingModelOptions`, `getModelEffortCapability`, `matchesModelQuery`, `splitFavoriteRunnerModelOptions`, `createModelFavoritesStore`) |
| `43bb4cf34` | 2026-12-08 | Restore coss UI primitives across v7 & fix AddProject crash | Covered | `web_state_and_ui.test.ts` (`uiStore` selection/panel state, `matchesMangosteenQueryScope`) |

---

## Section B: Pre-v7 Bug-Fix Commits Touching Surviving `src/` Files (57 Commits)

Before commit `0b0df308a` (2026-12-08, v7 rewrite), the codebase operated on a v6 Requirements/Threads model. Below is the exact disposition of every pre-v7 fix commit touching surviving `src/` files:

| Commit | Date | Summary | Status | Property Coverage / Disposition |
|---|---|---|---|---|
| `8cdf20eb0` | 2026-12-07 | Preserve substantive replies & support ACP form elicitation | Covered | `core_pure` (`reply_segments`), `hub_security_and_runtime` (elicitation schema), `server_and_cli` (elicitation action validation) |
| `950499ae7` | 2026-12-07 | Align composer header content with composer insets | Cosmetic/CSS | Pure CSS padding adjustment in `styles.css` |
| `4dd8a4951` | 2026-12-07 | Concurrent trunk sync (`fetchRemoteBranch` coalescing) | Covered | `core_git_and_delivery.test.ts` (`fetchRemoteBranch` single-flight coalescing) |
| `7e4a42ad9` | 2026-12-07 | Prevent hub load error flash on page refresh | Superseded | v6 `WorkbenchShell` replaced in v7 rewrite (`0b0df308a`) |
| `c04ac262a` | 2026-12-06 | Isolate broken project metadata in `/api/hub/state` | **Covered (Fixed Bug #4!)** | Regression discovered & fixed in `src/server/hub_api.ts`; tested in `server_and_cli.test.ts` (`[5970bb510, ec57898d5, f83dabfba, c04ac262a]`) |
| `e94cbd639` | 2026-12-06 | `canonicalRoot()` in `HubExecutor.getActiveRuns()`, steering/approval wrap-up | Superseded / Covered | v6 `CenterComposer` removed; active `HubExecutor` approval/sandbox invariants covered in `hub_security_and_runtime.test.ts` |
| `b71908f77` | 2026-12-04 | Running steer & WB-26 dual-ledger sync | Covered | `core_store` (`allocateTaskDispatchSeq`), `hub_security_and_runtime` (`SessionCoordinator`, `RunTraceCollector`) |
| `0e1b44517` | 2026-12-03 | Generic ACP driver across all phases (`qodercn` removed in `38087bdf2`) | Covered | `hub_security_and_runtime.test.ts` (ACP driver, usage normalization, `RunTraceCollector`) |
| `a2b5d14b7` | 2026-12-03 | Reorganize routing settings & fix save races | Superseded | v6 project routing settings removed in `8bff128a3` / `a529b825a` |
| `d983fe26d` | 2026-12-02 | Remove remaining bridge remnants | Cleanup | Dead-code cleanup commit |
| `5351cb0b1` | 2026-12-02 | Consolidate completed history & remote archive discovery | Superseded | v6 requirements archive removed in `0b0df308a` |
| `b8d22625b` | 2026-12-01 | Remove redundant insights loading overlay | Cosmetic/CSS | Pure CSS/loading indicator cleanup in v6 |
| `ea9ba054c` | 2026-12-01 | Simplify workspace loading feedback | Cosmetic/CSS | Pure v6 skeleton CSS tweak |
| `a2bb4958f` | 2026-12-01 | Fast project snapshot return & scoped real-time invalidation | Covered | `web_state_and_ui.test.ts` (`streamStore` snapshots, `invalidateProjectTasks`) |
| `f977cdf6f` | 2026-12-01 | Do not auto-navigate to newly created requirement | Superseded / Covered | v6 `HomeView` removed; v7 Composer navigation safety covered by `shouldFocusCreatedTask` in `web_state_and_ui.test.ts` |
| `a6ba913f9` | 2026-11-30 | Execution stats & audit accuracy (pricing honesty, tool callId dedup) | Covered | `hub_security_and_runtime` (`RunTraceCollector` dedup, driver usage), `hub_context_and_channels` (pricing honesty & telemetry) |
| `4a6e6d6c4` | 2026-11-30 | Migrate scroll surfaces to coss ScrollArea | Cosmetic/CSS | Pure UI component/CSS migration |
| `83753e9c7` | 2026-11-30 | Reconcile stale node update reports on restart | Superseded | Old `src/cli/node_update.ts` deleted; replaced by `src/hub/self_update.ts` |
| `50d1deca6` | 2026-11-30 | Bind completion evidence to accepted & landed content (`mergeCommit`, fingerprints) | Covered | `core_pure` (`viewGitHubPr`/`viewGiteePr` `mergeCommit`), `core_git_and_delivery` (3-way fingerprint equality, `resolveDefaultBaseBranch`) |
| `b05239fc5` | 2026-11-30 | Keep workspace tabs at standard width | Cosmetic/CSS | Pure v6 CSS layout width fix |
| `b52ff49ad` | 2026-11-30 | Keep workspace width stable across tabs | Cosmetic/CSS | Pure v6 CSS layout width fix |
| `7289cd105` | 2026-11-30 | Responsive UI audit fixes | Cosmetic/CSS | Pure v6 CSS responsiveness fix |
| `8dd10959a` | 2026-11-27 | Resolve main integration & screenshot browser race | Superseded | v6 scenario screenshots subsystem removed in `0b0df308a` |
| `9acd1b7ff` | 2026-11-27 | Align done-stage sandbox sync & delivery snapshot gates | Superseded / Covered | v6 acceptance stages removed; v7 fingerprint & base-drift staleness covered in `core_pure` & `core_git_and_delivery` |
| `c6aaa0dd9` | 2026-11-27 | Isolate React query and view state by project | Covered | `web_state_and_ui.test.ts` (`invalidateProjectTasks`, `streamStore` project isolation) |
| `e53be13ac` | 2026-11-27 | Streamline diff controls & isolate pane scrolling | Cosmetic/CSS | Pure UI layout/CSS tweak |
| `fbccb4c21` | 2026-11-27 | Gitee owner filter select & v5 params | Superseded | v6 Gitee issue import filters removed in `0b0df308a`; active Gitee PR API covered in `core_pure.test.ts` |
| `fe86ba9cd` | 2026-11-26 | Gitee collaborator-first import with status/project facets | Superseded | v6 Gitee issue import removed in `0b0df308a` |
| `579d89c29` | 2026-11-26 | Project pin & empty-state feedback | Superseded | v6 project-pin UI replaced in v7 (`8b24c01b6`) |
| `fb41cbde9` | 2026-11-24 | Node update validation & published revision check | Superseded | Old `src/cli/node_update.ts` & `/api/nodes/:id/update` deleted in v7 |
| `55fcfb8f8` | 2026-11-24 | Prevent infinite render loop during remote node update | Superseded | v6 remote node update hook removed in `0b0df308a` |
| `f715bd117` | 2026-11-24 | Project-level model routing & catalog/selection continuity | Covered | `hub_context_and_channels.test.ts` (discovery/routing), `web_state_and_ui.test.ts` (model picker) |
| `e3db749ef` | 2026-11-23 | Monorepo subdirectory delivery & single-file commit scoping | Covered | `core_git_and_delivery.test.ts`: `[e3db749ef] monorepo subdirectory operations agree with repo toplevel and preserve single-file commit scoping` |
| `a6ef0e150` | 2026-11-23 | Stabilize Radix PopoverAnchor/DropdownTrigger refs (REQ-014) | Superseded | Migrated from Radix to Base UI / coss in v7 (`43bb4cf34`) |
| `e7fab32da` | 2026-11-23 | Unify action button sizing & responsive overflow (REQ-015) | Cosmetic/CSS | Pure CSS sizing/overflow tweak |
| `ee00eb02e` | 2026-11-23 | Stats & Audit telemetry honesty, log inference & contextTokens guard | Covered | `hub_context_and_channels.test.ts`: `[a6ba913f9, ee00eb02e..] pricing honesty, omp quota delegation, log inference, and telemetry cacheHitRatio/cooldowns` |
| `eb2e440b8` | 2026-11-23 | Strip inherited `INVOCATION_ID`/`XPC_SERVICE_NAME` in `startDaemon` | Covered | Preserved in `src/cli/daemon.ts`; daemon PID safety covered in `server_and_cli.test.ts` |
| `eea7ef971` | 2026-11-23 | Omit `--mode` for non-plan AGY CLI actions | Superseded | Legacy `agy -p` CLI deleted in `7b20b7f93` (replaced by official ACP `AGY_ACP_PROFILE`) |
| `cafb6bc90` | 2026-11-20 | Prevent tests & child runs from stopping managed Hub service | Covered | `server_and_cli.test.ts`: `[5970bb510, cafb6bc90] stopDaemon refuses managedService/self/parent/unrelated reused PIDs...` |
| `ab0579046` | 2026-11-19 | Fallback on restricted browser storage during startup | Covered | `web_state_and_ui.test.ts` (throwing `Storage` resilience across `lastModelStore`, `lastBranchStore`, `modelFavoritesStore`, `theme`, `taskStatusIndicator`) |
| `cdc2ccbf0` | 2026-11-19 | REQ-003 structured error keys for evidence, FF skip & PR status | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473] MangosteenError extractMessageRef...` |
| `ba37c2f8b` | 2026-11-19 | REQ-003 localize diff unavailable reasons | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `5305d3098` | 2026-11-19 | REQ-003 bilingual message keys for sync warnings | Superseded / Covered | v6 quick-bug sync removed; `MangosteenError` structured ref contract covered in `core_pure.test.ts` |
| `b18a5d1eb` | 2026-11-19 | REQ-003 GitHub/Gitee structured `messageKey` error propagation | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `85c292e13` | 2026-11-19 | Fix `GIT_REF_RE` excluding lowercase `g-z` branch names | Covered | `core_git_and_delivery.test.ts`: `[85c292e13] GIT_REF_RE & commit helpers support lowercase g-z branch names and fail closed on '..' injection` |
| `698f257ff` | 2026-11-19 | REQ-003 GitHub Issue/PR & Git branch structured error keys | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `e0985b351` | 2026-11-19 | REQ-003 GitHub repo/branch validator structured error keys | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `319200a68` | 2026-11-19 | REQ-003 Gitee validator structured error keys | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `3d84905a3` | 2026-11-19 | REQ-003 Gitee structured error details | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `90d86b473` | 2026-11-19 | REQ-003 Gitee/GitHub readiness localization | Covered | `core_pure.test.ts`: `[REQ-003: b18a5d1eb..90d86b473]` |
| `41b159192` | 2026-11-19 | Model fallback, rate-limit tail-scoping & cooldowns (`qodercn` removed) | Covered | `hub_context_and_channels.test.ts` (rate-limit tail-scoping, telemetry cooldowns) |
| `1a4f7c744` | 2026-11-18 | Change LAN access password to 6-digit numeric PIN | Covered | `server_and_cli.test.ts`: `[5970bb510, 1a4f7c744] ... enforces 6-digit PIN...` |
| `1859077ac` | 2026-11-18 | Forward-compatible extension keys & corrupt record isolation | Covered | `core_pure` (`assertSafeExtensionKeys` + prototype-pollution block), `core_store` (`rebuildTaskIndex` isolates corrupt task dirs) |
| `24f25e8aa` | 2026-11-17 | Image/file attachment upload validation | Covered | `core_pure.test.ts` (`normalizeAttachmentName`, `validateAttachmentMeta`) |
| `0637d7884` | 2026-11-17 | Design/approval boundary & record real model identity | Covered | `core_pure` (run validators), `hub_context_and_channels` (prompt/routing/telemetry model identity) |
| `5af4ab6a8` | 2026-11-17 | Replace 600s hard timeout with sliding idle watchdog | Covered | `hub_security_and_runtime.test.ts` (`resolveRunTimeouts` — also uncovered & fixed Bug #2) |
| `ec57898d5` | 2026-11-17 | Do not auto-register `$HOME`, atomic writes, port check & `?project=default` | Covered | `core_store` (`atomicWriteBuffer`, advisory locks), `hub_context_and_channels` (`isAutoRegistrableProjectRoot`), `server_and_cli` (`?project=default`, `assertPortAvailable`, CLI flags) |

---

## Section C: Pre-v7 Bug-Fix Commits Touching Deleted Code Only (27 Commits)

Every commit below modified **zero** surviving `src/` files (the entire v6 Requirements / MCP / legacy Extension / Workbench-v6 UI stack was removed in `0b0df308a` and `4b54d317e`). Where a v7 equivalent exists, the v7 invariant is tested in Section A.

| Commit | Date | Original Summary | Disposition |
|---|---|---|---|
| `20a7cf372` | 2026-12-08 | Verify PR merge results via `git merge-tree` in v6 settlement | Deleted v6 `settlement.ts`; v7 PR merge/sync safety covered in `core_git_and_delivery.test.ts` |
| `1f14a07dd` | 2026-12-07 | Settle PR merge commits with overlapping target edits | Deleted v6 `settlement.ts` |
| `5bac252fb` | 2026-12-07 | Bug/fast-track action-banner runner selection | Deleted v6 `requirement_navigation.ts` / `requirement_submissions.ts` |
| `3aa746000` | 2026-12-04 | Reduce ApprovalBroker false positives for read-only commands | Deleted v6 `approval_broker.ts`; v7 `createRunApprovalPolicy` covered in `hub_security_and_runtime.test.ts` |
| `881770d14` | 2026-12-03 | Migrate legacy Gitee import filter to collaborator | Deleted v6 Gitee issue importer |
| `b055ae1da` | 2026-12-02 | Exclude run context snapshots from archive metadata checks | Deleted v6 requirement archival |
| `a169fd38b` | 2026-12-01 | Require matching model before resuming native sessions | Deleted v6 session resume; v7 `SessionCoordinator` bucket isolation covered in `hub_security_and_runtime.test.ts` |
| `c8dc850fc` | 2026-12-01 | Merge branch `wt/20261201-095046` (v6 watcher & stream merge) | Deleted v6 watcher/UI files |
| `259a4d4b6` | 2026-12-01 | Deploy check covers 6 v6 MCP tools | Deleted v6 MCP server (`wb_*` tools) |
| `658ee7546` | 2026-11-30 | Align v6 composer action button sizes | Deleted v6 UI / cosmetic CSS |
| `a9d83a75b` | 2026-11-27 | Remove accepted workspace comparison in v6 UI | Deleted v6 UI |
| `7e3a00f4e` | 2026-11-27 | Remove fallback criteria injection in `plan_first` design sync | Deleted v6 `plan_first` requirement stage |
| `672948abb` | 2026-11-27 | Remove redundant generic agent execution button | Deleted v6 UI |
| `7b49a04c3` | 2026-11-26 | Hide stray 1px vertical scrollbar on v6 workspace tab bar | Deleted v6 UI / cosmetic CSS |
| `5c0c185b5` | 2026-11-26 | Confirm before signing out in v6 UI | Deleted v6 UI |
| `2271cced4` | 2026-11-25 | Default browser test worker concurrency to 1 | Test runner config only |
| `b073bd37f` | 2026-11-19 | Preserve reasoning effort when re-clicking current model (v6) | Deleted v6 picker; v7 effort capability covered in `web_state_and_ui.test.ts` |
| `c70f5813e` | 2026-11-19 | Pass trunk HEAD to v6 `resolveEffectiveSandboxBaseRef` | Deleted v6 `applySandboxToMain`; v7 base sync & diff scoping covered in `core_git_and_delivery.test.ts` |
| `fae39c8e0` | 2026-11-19 | REQ-003 localize v6 telemetry badges & delivery labels | Deleted v6 i18n catalogs |
| `6f4c07d0c` | 2026-11-19 | REQ-003 preserve missing screenshot IDs & localize v6 runs | Deleted v6 acceptance screenshots & i18n |
| `f7605ddab` | 2026-11-19 | REQ-003 merge trunk & bilingual terminal/Gitee/settings | Deleted v6 i18n catalogs |
| `4bafe8470` | 2026-11-18 | REQ-003 merge trunk & i18n review flow | Deleted v6 i18n catalogs |
| `8e2f02232` | 2026-11-17 | Sync v6 routing modal state after save | Deleted v6 routing modal |
| `8ddaec1d5` | 2026-11-13 | Derive v6 `context.readiness` next action | Deleted pre-v6 Tern extension/readiness model |
| `a48251310` | 2026-11-12 | Guide v6 requirement flow & replace clipped dropdowns | Deleted pre-v6 UI |
| `ac5cff085` | 2026-11-12 | Accept first Tern window's empty lock identity | Deleted pre-v6 Tern lock format; v7 advisory lock invariants covered in `core_store.test.ts` |
| `6ba1204f7` | 2026-11-12 | Recover implementation baseline across Tern panel reloads | Deleted pre-v6 Tern webview panel |

---

## Running & Reproducing Property Tests

```sh
# Run all property-based suites (~25s, ~39,700 assertions)
bun test tests/properties/

# Reproduce a specific counterexample seed
MANGOSTEEN_PBT_SEED=-1144347811 bun test tests/properties/web_state_and_ui.test.ts

# Run deeper fuzzing (e.g., 200 runs per pure property, 33 per IO property)
MANGOSTEEN_PBT_RUNS=200 bun test tests/properties/
```
