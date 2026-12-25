# Mangosteen 架构减法、协议松绑与体验重塑方案（v2.0 源码核验定稿版）

> 状态：架构评审定稿与施工路线图（基于 `HEAD 972290ae2` 全仓源码审计、提交史复盘及 `codex 0.179.0` / `agy 1.6.4` 协议核验）  
> 核心目标：**确立诚实的本地安全边界，拆除束缚本地工具链的防御性重封装，释放协议层被丢弃的原生 Harness 能力，修复高危断路与隐性性能退化，收敛多端维护表面积。**

---

## 1. 背景定位、根因诊断与两条宪法级原则

### 1.1 赛道定位校准
在当前 **Multi-Agent Worktree Workspace / ADE（智能体开发环境）** 赛道中，主流产品已收敛为三条路线：

- **对话驱动多引擎控制平面**（直接对标）：如 **T3 Code**（`pingdotgg/t3code`）、**Codeg**、**Morph Code**、**cc-haha**、**Happier**。共同特征是不转售 Token，直接驱动本地已登录订阅（Claude Code、Codex、AGY 及通用 ACP Agent），以独立 Git Worktree 承载并行线程并支持跨端异步协同。
- **商业标杆与工作区多路复用器**：如 **OpenAI Codex Desktop App**、**Conductor**、**Paradev（原 Superset）**、**Emdash**、**Xum（原 Coder Mux）**。（重看板前置规划的 Vibe Kanban 停运，进一步印证了 Mangosteen v7「零表单 L1 对话即执行」方向的正确性。）
- **终端 TUI 多路复用器**：如 **Supacode**、**cmux**、**Claude Squad**、**dmux**。

### 1.2 核心矛盾根因（基于提交史复盘）
Mangosteen v7 并非一开始就过度设计，而是在**未先明确威胁模型**的前提下，在“完全信任”与“云端零信任”之间发生了三次剧烈摇摆：
1. `abdd2164c`（12/08）：删除 622 行 `ApprovalBroker` 全面转向 Full Access，并写下 `docs/APPROVAL_BROKER.md` 承诺不套系统沙箱；
2. `8aacbd062`（12/22）：未更新文档，反向给 `agent` / `check` / `preview` 叠上重型 OS 沙箱（`bwrap`/`sandbox-exec`）+ `systemd-run` 资源硬限 + 严格环境变量白名单；
3. `5970bb510`（12/23）：为堵住外层 `bwrap` 的逃逸漏洞（`INV-5.4`~`5.6`），又叠加了抢占 Git `.lock` 物化松散引用、占位 `.git/hooks`、全盘只读掩码等高复杂度补丁。

结果导致：
- **文码严重背离**：文档承诺本地 Full Access，代码默认给写码/Checks/预览套上苛刻 OS 沙箱与白名单；
- **两头钳制模型与 Harness**：外层用 OS 沙箱和硬切片束缚工具链与长程记忆，内层驱动又在协议上悄悄丢弃了前沿 CLI 的子代理、流式输出、原生 Plan Mode、`session/load` 和权威上下文窗口；
- **高回归维护税**：全仓 387 次提交中总计 `fix` 提交占 **28.7%**（111/387，近 50 次提交升至 **42.0%**），其中涉及多端同步、沙箱、并发锁与 Git 分支边界的修复占**全部 fix 提交的 45%~51%**（占全仓总提交约 12.9%）。

### 1.3 两条宪法级架构原则（避免未来再次摇摆）
1. **安全模型诚实原则**：本地默认定位为**“高信任个人开发机控制面”**——信任本机开发者工具链与宿主环境变量，默认不套外层 `bwrap`，也绝不用形同虚设的空壳检查伪造强隔离假象；将安全防线聚焦到真正有意义的 3 条红线（Hub 自身控制面变量不注入子进程、远程预览反代严格校验 `-pgid` 防 SSRF、Plan/Review 只读边界如实实现或如实标注）。
2. **Harness-Native First 原则**：**凡是前沿 CLI 协议原生提供的能力（原生沙箱、原生 `/compact`、原生 `collaborationMode`、子代理协作、实时工具流式输出、权威上下文窗口、动态模型/技能列表、`session/load`），Mangosteen 一律透明透传与呈现，绝不二次发明劣化版**；把工程资源集中投入原生 CLI 做不到的跨 Worktree、跨引擎、跨端控制面护城河。

---

## 2. 六大核心病灶拆解（源码级核验）

### 2.1 沙箱、资源上限与环境清洗：外层防御自断本地开发者工具链
1. **文码背离且反向关闭 Codex 原生沙箱**
   - `docs/APPROVAL_BROKER.md` 声明普通写码不套系统沙箱；但 `src/hub/executor/run_supervisor.ts:749-750` 默认开启 `wantsWriteScopedCodingSandbox`（仅当配置未公开环境变量 `MANGOSTEEN_ALLOW_FULL_ACCESS_UNSANDBOXED=1` 时关闭），同时 `task_delivery.ts:1006`（Checks）与 `preview.ts:439`（Preview）也默认套上 `bwrap/sandbox-exec`。（注：`terminal.ts` 未使用 OS 沙箱，仅经过 `env_sanitizer`。）
   - 为避免双重沙箱嵌套，`src/hub/codex_app_server.ts:185-190` 对写码/Plan 轮下发 `danger-full-access` + `externalSandbox`（无头降级传 `--dangerously-bypass-approvals-and-sandbox`），此外 `headless_driver.ts:22` 硬编码 `osSandbox: "none"` 导致无头 Review 降级时反而触发 `bwrap` + `codex exec -s read-only` 双重嵌套。
2. **硬编码 `$HOME` 白名单与版本管理器割裂，误杀多技术栈与自定义 ACP**
   - `src/hub/sandbox_guard.ts:26-68` 锁死全盘只读后仅放行 26 个硬编码缓存目录，`HARNESS_STATE_REL_DIRS.acp` 仅放行 `~/.config/acp` 与 `~/.cache/acp`，且 `L904` 仅挂载宿主已存在的目录（首次启动缺失目录直接 `EROFS`）。
   - Java/Kotlin（`~/.m2`、`~/.gradle`）、.NET（`~/.nuget`）、`gh`（`~/.config/gh`）、云 CLI、以及写 `~/.claude` / `~/.pi` / `~/.local/share/opencode` 的自定义 ACP Agent 全部报错；更割裂的是，`env_sanitizer.ts` 放行了 `XDG_*`、`MISE_*`、`RUSTUP_*`、`PYENV_*`、`NVM_*`，但 `sandbox_guard.ts` 未挂载对应可写目录，工具一触发自动安装即 `EROFS`。
   - `resolveWorktreeWriteSandboxPaths` 未挂载 `refs/stash`、`packed-refs` 与非 `task/*` 分支引用，导致 Agent 在 Worktree 内执行 `git stash` 或 `git checkout -b` 直接失败。
3. **环境变量白名单阉割私有仓、认证代理与 MCP 生态 + `systemd-run` 限额过紧**
   - `sandbox_guard.ts:13-22` 用 `tmpfs(0000)` / `/dev/null` 屏蔽 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.npmrc`、`~/.pypirc`、`~/.docker/config.json`、`~/.git-credentials`。
   - `src/hub/env_sanitizer.ts:151-162, 282-333` 剥离了 Agent 的 `SSH_AUTH_SOCK`（仅 `terminal` 特例放行）、`GH_TOKEN`/`GITHUB_TOKEN`、`NPM_TOKEN`、`DATABASE_URL`、第三方 MCP API Key，甚至将**带账密的企业 HTTP 代理**（`http://user:pass@proxy:8080`）一并剥离导致直接断网。
   - `sandbox_guard.ts:73, 1029-1044` 用 `systemd-run` 将 `MemoryHigh` 强行封顶在 `8G`、`TasksMax` 封顶 `1024`（内核线程数而非进程数），在大内存工作站跑 Rust/JVM/并行 Chromium 测试极易抖动或 `EAGAIN`。（注：`DBUS_SESSION_BUS_ADDRESS` 被剥离仅在无 `XDG_RUNTIME_DIR` 的非标环境下影响 `systemd-run`。）
4. **篡改 Git 锁文件的脆弱黑魔法 + 无 `bwrap` 直接罢工**
   - `sandbox_guard.ts:403-485` 的 `materializePackedRefIfNeeded` 在处理顶级分支（如 `attach` 模式）时手动解析 `packed-refs`、在 Hub 主线程用 `Atomics.wait` + `spawnSync` 抢占 `<ref>.lock`，撞锁即剥夺 `refs/heads` 写权限；并通过 `GIT_CONFIG_COUNT` 伪造 `pushInsteadOf`（属旧产品策略残留）。
   - `run_supervisor.ts:848-860` 在无 `bwrap` 的 Linux / Docker / Windows 下直接抛错拒绝启动 `Plan`、非 Codex `Review` 乃至通用工作区（General Workspace）Auto 对话。
   - Checks 使用 `sh -lc`（Ubuntu 上为 `dash`）而 Preview 使用 `bash -lc`，导致含 `pipefail` / `[[` 的 Check 命令在宿主终端正常、在 Mangosteen 内神秘报错。
5. **HTML 原型预览 CSP 过死**
   - `src/web/lib/htmlSandbox.ts:16-17` 用 `default-src 'none'` 封死一切外部样式/脚本，同时 `prompt.ts` 禁止外部引用，迫使模型手搓冗长内联 CSS/JS；但**直接放行 `esm.sh`/`unpkg` 亦不可取**（见排雷 7，应由 Hub 本地提供离线静态 Vendor 包）。

### 2.2 协议层阉割（核心增量病灶）：前沿模型与原生 Harness 能力被静默丢弃
1. **原生子代理与多代理协作被隐身或封杀**
   - `codex_app_server.ts:974-1377` 完全忽略 Codex v2 `collabAgentToolCall` / `collabToolCall`；`acp_driver.ts` 扁平化追踪工具（`RunTraceEvent.parentCallId` 已定义但全仓零赋值）；`harness_slash_commands.ts:17-20` 硬封杀 `/swarm`、`/schedule`。
2. **工具实时流式输出与结构化 Diff 被吞掉 + 现网误报 Bug**
   - `codex_app_server.ts:1379-1520` 丢弃 `item/commandExecution/outputDelta`、`item/fileChange/outputDelta`、`item/mcpToolCall/progress`、`turn/diff/updated`；且 `fileChange`（`L1247-1261`）不仅丢弃 `item.changes[*].diff`，还**漏发 `tool.start`**——导致 `trace_collector.ts:358-363` 永不置位 `hasWriteActivity`，Codex 连续用 `apply_patch` 写码 15 轮会误报 `pure_read_drift`！
   - `acp_driver.ts:1476` 仅在终态发射工具输出，且 `L298-307` 处理 `{ type: "diff", path, oldText, newText }` 时静默丢弃 `path` 与 `oldText`。
3. **原生 Plan Mode 与 `developerInstructions` 通道被弃用**
   - `codex_app_server.ts` 从未传 `collaborationMode`（`plan`）或 `developerInstructions`，而是把全部角色/工作区/交接样板拼进 User Prompt，污染用户历史并迫使 `validate/input.ts` 用正则反清洗；`acp_driver.ts` 丢弃 `sessionUpdate: "plan"` 与 `current_mode_update`。
4. **丢弃权威实时上下文窗口，靠过时正则盲猜**
   - Codex `tokenUsage.modelContextWindow`（`L1425`）与 ACP `usage_update.size`（`L1518`）全被丢弃，回退到 `pricing.ts:39-59` 硬编码正则表（如写死 Claude 200K、`catalog.ts:12-30` 残留过期型号回退），扭曲 85% 压缩提醒与空回复溢出判断。
5. **标准 ACP 协议与动态模型/技能发现被削平**
   - `acp_driver.ts:1786` 仅调不稳定 `session/resume`，**不支持标准 ACP v1 `session/load` 和 `session/set_mode`**，导致合规 ACP Agent 每轮必掉 `fresh_handoff`；`mcpServers: []` 硬编码为空且关闭 `fs/*`、`terminal/*` 客户端能力。
   - Codex 不调 `model/list` / `skills/list` RPC（读私有缓存 `~/.codex/models_cache.json`），Custom ACP 不从 `session/new` `configOptions` 反哺模型目录，且 `discovery.ts:46` 生产代码中残留开发机硬编码路径 `.local/share/mise/installs/node/24.18.0/bin`。
   - `src/core/skills.ts` 漏扫 `~/.codex/skills`、`.gemini/skills`、`~/.gemini/skills`，且 `prompt.ts:454` 注入 `SKILL.md` 时**未传入 `loaded.skill.path`**，导致依赖相对 `scripts/`/`references/` 的技能全部失效；`MGS_CORE_SLASH_COMMANDS` 硬拦截 `/plan` `/review` `/compact`，Codex 至今零原生斜杠菜单。

### 2.3 上下文工程与会话接力：机械硬切片、吞错与死代码
1. **清库式 1.2KB 硬切片 `/compact` 摧毁长程记忆（且波及通用会话晋升）**
   - `context_brief.ts:550-634`（`buildDeterministicCompaction`）生成至多 4.8KB 字符拼接摘要，`buildHotBriefEntries`（`L936-942`）二次截断为 **前 900B + 后 300B**；`turn_queue.ts:128-132` 随即清空全部 `providerSessions` 并杀掉 Warm Worker。
   - **同类漏网点**：`src/hub/promote.ts:204`（通用会话晋升为项目任务）同样调用 `buildDeterministicCompaction()`，首轮即被截断到 1.2KB。
2. **原生会话 Resume 吞错导致无辜失忆**
   - `acp_driver.ts:1785-1804` 与 `codex_app_server.ts:1731-1752` 在 `catch` 块中仅检查 `if (closed) throw err;`。只要管道未断，瞬时 RPC 超时或网络波动即被误判为“原生会话已失效”而重置。
3. **`outputLanguage: "auto"` 是死代码 + 首轮负向说教 + `/review` 大 Diff 碎片化**
   - **关键现网 Bug**：`executor.ts:477-480, 626-629` 调用 `resolveEffectiveOutputLanguage` 时**从未传入 `contextText`**，导致 `core/language.ts:19-45` 永远回落 `"zh-CN"`——即便用户显式选择 `"auto"` 也完全无效！同时 `turn_queue.ts:264, 444` 还硬编码了中文 `/plan` 默认提示词。
   - `prompt.ts:239` 全局注入保守架构说教；`buildReviewPromptWithMetrics`（`L617-1089`，近 400 行）把大 Diff 切成满是 `# [... hunk omitted ...]` 的 52KB 碎片塞进首轮 Prompt（小 Diff 直接内联体验好，但大 Diff 硬塞既拖慢 TTFT 又阻碍模型自主追踪调用链）。
   - `handoff.md` 容量上限在文档（16KB）、写入常量（48KB）与校验常量（128KB）三处失步；面向调试的 `ContextTab.tsx` 不仅常驻右栏，还被 `RightPanel.tsx:249` 设为通用会话空状态的默认页签，每次刷新都触发服务端重算 Prompt 预览。

### 2.4 权限审批、提问锁与 Git WIP 自动化：刚性边界破坏协同流
1. **Plan 模式权限模型错位**
   - `run_supervisor.ts:706-710` 给 `Plan` 传的是 **`permissionPolicy: "write"`**，导致 `acp_driver.ts:273` 主动把 AGY/ACP 切到 `"yolo"`/`"accept-edits"`，`approval_policy.ts:17` 自动批准一切写入——全靠外层 `bwrap` 兜底源码只读；而 `approval_policy.ts` 既没有 `paths` 入参，在 `osSandboxActive === false` 时又会拒绝 100% ACP 权限请求。
2. **ACP 断路 URL 授权提问**
   - Codex 端已全栈支持 `mode: "url"`（`codex_app_server.ts:872-912`），但 `acp_driver.ts` 既未在 `initialize`（`L1714`）宣告 `url` 能力，又在 `L1197` 写死 `mode !== "form" || !requestedSchema` 直接 `cancel`（且存在 `L1211` 空指针与 `L1264` 响应格式两处陷阱）。
3. **提问无 TTL 永久霸占排他写锁**
   - `waitingElicitationCount > 0` 时，`run_supervisor.ts:1327-1342` 每 10 秒刷新 `lastActivityAt` 冻结看门狗（且 `Plan` 模式同样持有 `code_lock` 排他写锁），漏看一张卡片即永久锁死工作区。
4. **每轮强制 `git add -A` WIP Commit 破坏双开 IDE 与 `attach` 分支**
   - `post_run_pipeline.ts:297-345` 在每轮写码后（甚至**失败、超时、取消**的轮次！）只要工作区 `dirty` 就调用 `commitTaskWipCheckpoint` 执行 `git add -A && git commit --no-verify`，瞬间清空 VS Code/Cursor 的 Unstaged Changes、卷入未 ignore 临时文件、污染 `attach` 分支历史。

### 2.5 模型调度、池化、预览与运行态摩擦
1. **沙箱预览（Sandbox Preview）零配置缺失与端口死等**
   - `task_delivery_routes.ts:290` 与 `ChecksTab.tsx:424` 在前置层就拦截了空 `previewCommand`；`preview.ts` 强塞随机 `$PORT` 并死等 20s（不读 `$PORT` 的 Vite 直接超时被杀）；且 `touchPreview()`（`preview.ts:279`）全仓零调用，活跃预览满 15 分钟必被强杀。
2. **死超时矩阵、百行正则猜模型与自定义 ACP 池化隔离缺陷**
   - `harness_cmd.ts:98-123` 的 `ACTION_TIMEOUT_DEFAULTS` 与 `resolveRunTimeouts` 100% 是死代码（仅 `summarize` 有独立 60s 超时）。
   - `discovery/capabilities.ts:93-199` 用百行正则猜模型档位，AGY 新无后缀模型会被锁死为 `supportedEfforts: []`。
   - Custom `"acp"` 在 4 处被排除出 Warm Pool（`worker_pool.ts:18, 152, 170`、`acp_driver.ts:2447`），且 `leaseKey` 绑死 `sandboxSignature`，`Shift+Tab` 切一次 `Plan/Auto` 就杀热进程；同时 `HarnessCatalog.runtimeSlashCommands` 按 `"acp"` 记账导致多 Custom ACP 互相覆盖。
3. **主线程阻塞、Trace 内存/断流与日常 UX 卡点**
   - `check_reuse.ts:479-533`（699 行）在 `tool.end` 里同步跑 3 次 `execFileSync("git")`（最长卡死 Bun 事件循环 15s）+ 同步 SHA-256。
   - `RunTraceCollector` 中 100 行 `memoryRing` 零调用，而 `run_supervisor.ts:1064` 无限 `push` 到 `handle.traceEvents` 泄漏内存，超 8MB 后 `trace_collector.ts:410` 连实时 WS 事件也丢弃导致 UI 假死。
   - `delivery_summarizer.ts` 首次总结因 `scope: "readonly"` 错过热 `lead` Worker 而冷启 CLI 喂 20KB Diff；`MANGOSTEEN_CHECK_CONCURRENCY` 默认 `1`；`composerPaste.ts` 4 行即折叠（还为此手写了 95 行纯 TS SHA-256）；`attachments.ts` 仅允许 12 种后缀，禁传 `.ts`/`.py`/`.sql`/`.yaml`/`.diff`/`.svg`。

### 2.6 隐性过度工程与多端表面积失控（精确盘点）
全仓生产代码 **~121.5K LOC**（Web 48.2K / Hub 38.9K / Core 19.8K / Desktop Rust+UI 7.9K / Server 4.8K / CLI 2.6K + Tests 57.4K）：
- **Git 交付层（9,259 LOC）的真实结构**：`task_delivery.ts`（2,811 行 / 61 抛错）实际仅 **39.5%（1,109 行）** 为 Git 交付（其余 60.5% 为 Checks 与安全文件预览）；全仓**无 `git rebase`、无 Submodule、无 Pre-commit Hook 执行**。真正多余的是为清理 `wip:` 提交历史而写的 **155 行多父提交图重写器**（`task_delivery.ts:1767-1919`）、`src/core/git/` 中 **7 个约 216 行死导出函数**、以及交付遇合并冲突/远端拒推时缺少“一键交由 Agent 解决”的弹性出口。
- **三层重复编排 + 飞书巨石**：相同任务变更逻辑在 `server/project_api`（1,505 行）、`channels/workspace_backend.ts`（883 行）与 `channels/controller.ts`（4,241 行，含 215 行内联本地回退）中重复写了三遍。
- **未进 Prompt 的 1,869 行私有 Markdown 组件**：`ChartBlock`（821 行）+ `DecisionCard`（388 行）+ `MindMapView`（660 行）在 `prompt.ts` 中零提及，模型根本不知道这些自定义语法存在。
- **并非“轻壳”的桌面端**：`apps/desktop`（7,868 行）含 92 个 Tauri Command、1,322 行 SSH/WSL 装机脚本与内置 Axum 反代，与 Web SPA + 飞书 + 多节点隧道共同拉高维护成本。

---

## 3. 落地前的七大关键技术排雷（施工强约束）

执行任何 Phase 代码改造时，**必须严格遵守以下 7 项源码级修正**，避免引入回归、数据损坏或安全漏洞：

### 排雷 1：Plan 模式不能靠“原生 `readOnly` + 现有 Approval”兼顾写 `plan.md`
- **致命矛盾**：`Plan` 今日靠外层 `bwrap` 只放行 `taskDir`；一旦撤掉 `bwrap`：
  - Codex `{ type: "readOnly" }` 会拒绝写入 `plan.md`，而 `{ type: "workspaceWrite", writableRoots: [taskDir] }` 永远放行源码 `cwd`；且 Codex `0.179.0` 禁止从 `read-only` 线程中途升权到 `dangerFullAccess`（必须高权限起底 `thread/start`，只读轮在 `turn/start` 向下收紧）。
  - 现有 22 行 `approval_policy.ts` 无 `paths` 入参、Codex 不回调，且 `osSandboxActive === false` 时 `L19` 会 100% 拒绝 ACP 只读命令，直接弄挂 Active Review。
- **正确做法（推荐方案 A）**：
  1. 将 `Plan` 模式重构为**真正全只读**：Codex 下发原生 `collaborationMode: "plan"` + `sandboxPolicy: { type: "readOnly" }`（`thread/start` 用高权限起底以支持同线程热切 `Plan ↔ Auto`）；ACP 切原生 `plan` mode（兼容 `session/set_mode`），并修复 `approval_policy.ts` 在只读模式下按读/写意图判定而非依赖 `osSandboxActive`；
  2. **`plan.md` 改为由 Hub 落盘**（提取 Plan 轮结构化产出或通过专用受控写动作持久化），彻底消除 Agent 写 `.mangosteen/tasks/<id>/` 的需求（同时根治 `INV-5.4` 篡改 `task.json` 提权与 Plan 对 `bwrap` 的全部依赖）。
  3. 若过渡期仍保留 Agent 直写 `plan.md`，则明确标注无 `bwrap` 时退化为“原生 `plan` mode + 提示词软约束”，绝不虚假宣称有内核强制隔离。

### 排雷 2：取消每轮 WIP Commit 改隐藏快照，必须同步改造 5 处下游链路
`src/core/git/snapshot.ts:441-570` 与 `task_worktree.ts:1540-1657` **已具备** `GIT_INDEX_FILE` + `write-tree/commit-tree` 写 `refs/mangosteen/checkpoints/<taskId>/<msgId>`（含 `-idx`）的能力。取消 `post_run_pipeline.ts:336` 的自动 WIP Commit 时，必须同步处理：
1. **独立 Ref 命名空间**：`task_rewind.ts:302-371` 的 `pruneTaskCheckpointRefs` 会清空 `refs/mangosteen/checkpoints/<taskId>/` 下所有不在 `messages[].checkpoint.refName` 中的引用！运行级/审查级快照必须写入独立前缀（如 `refs/mangosteen/run-checkpoints/<taskId>/<runId>` 与 `refs/mangosteen/reviews/<taskId>/<runId>`），或纳入保留集合。
2. **增量 `/review` 改快照对快照 Diff**：`executor.ts:678` 在工作区脏时把 `headBefore` 置 `null` 会彻底禁用增量复审；且侧枝合成提交通不过 `isAncestorCommit(prev, "HEAD")`，`observeIncrementalDiff` 也会把已存在的 `??` 未跟踪文件重复算作新增。必须用 `previousReviewSnapshot` 对当前 `captureWorkingTreeTreeOid` 做 snapshot-to-snapshot `git diff`，并用 `prev^1` 校验基线祖先。
3. **`detectExternalCodeChanges` 改快照对比**：`session_coordinator.ts` 改存 `lastSyncedSnapshotCommit`，对比当前工作树快照 OID，避免 `HEAD` 停在 `baseHead` 导致单行手改被误报为全历史外部变更。
4. **冲突雷达缓存改按 `status` 哈希**：`task_worktree.ts:1066` 的 `overlapFilesCache` 解除 `isClean === true` 限制，改以 `(head, baseTip, baseHead, sha256(statusOut))` 为键，避免缓存永久穿透。
5. **UI 回退菜单升级 + 堵住既有 `git gc` Ref 泄漏 + 交付预检前置**：
   - 将 RightPanel “WIP 检查点”迁移至消息/快照检查点（经 `restoreTaskWorktreeToCheckpoint` 恢复，严禁对合成提交执行裸 `git reset --hard`）；
   - 修复 `task_worktree.ts:2058` 仅在 `willDeleteBranch` 时删 Ref 的既有泄漏：改为在**任务关闭/交付时**统一删除该任务所有 `refs/mangosteen/*/<taskId>/*`（而 `markRecycled: true` 空闲回收打开任务时不删 Ref）；
   - `mergeTaskToMain` / `syncTaskWorktreeWithMain` 先用 `captureWorkingTreeTreeOid` 做无副作用冲突预检，通过后再通过 `squashBranchCommitsToSingleCommit` 一次性提交，杜绝冲突报错却已改写分支的 Bug。

### 排雷 3：提问 30 分钟 TTL 必须按类型分流，杜绝明文泄密与破坏会话历史
1. **禁止休眠的类型（到期强制 `cancel` + 清晰提示）**：
   - `mode: "url"`（OAuth）与所有 `codex_mcp_elicitation`（挂在活 MCP 子进程 RPC + 短效回调端口，杀进程后不可续答，`TaskMessage.questions` 亦无对应字段）；
   - 任何含 `secret: true` 的表单（`AsyncQuestionsCard` 续答调用 `formatElicitationAnswerPrompt` 时 `redactSecrets: false`，休眠续答会把密码明文落盘进 `task.json`、`handoff.md` 与模型上下文！）；
   - 空 Schema 确认卡片（`fields.length === 0`）。
2. **允许优雅休眠的类型**：仅限 `codex_user_input`、`acp_tool_question`（AGY）及非 MCP 无 `secret` 表单。
3. **休眠协议闭环**：必须先向挂起 RPC 回复取消（`{ answers: {} }` / `{ action: "cancel" }`）→ 发送 `turn/interrupt` / `session/cancel` → **等待 3~5s 干净结算**（避免原生会话留下孤儿 `tool_use` 导致下次 `resume` 报 400）→ 在 `post_run_pipeline.ts` 新增 `hibernated` 结算分支，显式落盘 `questions` **并提交 `providerSessions` 游标** → 释放 `code_lock` 与进程。
4. **飞书预期校准**：飞书目前仅支持实时 `ElicitationBroker` 卡片，不支持 `persistedQuestions`；需后续补充过期卡片续答路由，前期不宣称飞书支持休眠卡片续答。

### 排雷 4：原生 `/compact` 需按协议分层实现，并守住跨引擎与 Rewind 一致性
1. **协议差异**：
   - **Codex（`0.179.0`）**：支持异步 `thread/compact/start`（返回 `{}` 后流式推送 `turn/started` → `contextCompaction` → `turn/completed`），**不支持 `<focus>` 参数**，需按异步可取消 Run/Phase 调度而非同步阻塞；
   - **ACP / AGY（`1.6.4`）**：**不存在 `session/compact` RPC**；AGY 通过 `session/prompt` 接收原生 `/compact`（且带参数 `/compact <msg>` 会压缩后立刻将 `<msg>` 当新提问执行，与 focus 语义冲突！）。ACP 侧须先检测 `availableCommands` 是否含 `compact`：无参直接透传原生 `/compact`，带 focus 或 Agent 不支持时降级为轻量 LLM 语义总结（同时支持消费 ACP `compaction_update` / `compaction_summary_chunk` 通知）。
2. **三项状态联动**：
   - 原生压缩**不清空**当前 Runtime 游标与 Warm Worker，仅失效其他 Runtime 的旧游标；**不推进 `compactedUpToMessageId`**（除非成功捕获完整语义摘要并移除 900B+300B 截断），避免未来跨引擎切换时 `handoff.md` 丢失压缩前上下文；
   - `trace_collector.ts:329` 在收到 `context.compaction` 时重置上下文占用水位（记录 `finalContextTokens`），避免 UI 永远卡在 `>=85%`；
   - `task_rewind.ts` 将原生 `/compact` 记为变更会话历史的事件，Rewind 跨过压缩点时自动失效对应游标；同步去除 `promote.ts:204` 对 `buildDeterministicCompaction()` 的调用。

### 排雷 5：`runtimeIdentity` 分桶与 Custom ACP Warm Pool 的 4 项硬约束
1. **分桶键设计**：
   - Codex → `lead::codex`（注意 Codex 拒绝同 thread 跨 `model_provider` 切换，遇 provider 错误自动回退新线程）；
   - AGY → `lead::agy`（AGY 服务端自带轨迹转码与 `StripThoughtSignatures`）；
   - Custom ACP → `lead::acp::<agentId>`；若 `bareModel` 含明确多后端 provider 前缀（如 `anthropic/...` vs `google/...`），按 **`lead::acp::<agentId>::<provider>`** 子分桶，防止跨厂商 `thought_signature` 报 400。
2. **严禁静默锁死旧模型**：`acp_driver.ts:1906-1947` 在 `session/resume` 后若显式切模型失败或服务端不支持切模型，**必须中止 Resume 并回退 `session/new`（`fresh_handoff`）**，禁止继续跑旧模型。
3. **Warm Pool 与斜杠缓存隔离**：`worker_pool.ts` 单槽替换、`maxIdlePerHarness` 与 `HarnessCatalog.runtimeSlashCommands` 均升级为按 `runtimeIdentity` 记账；修复 `run_supervisor.ts:1303` 池化路径漏剥离 Custom ACP `<agentId>/` 模型前缀的问题；修改/删除 `acp.json` 节点时主动驱逐对应 Warm Worker（并提供每 Agent 可选 `warmPool: false` 退路）。
4. **迁移与 Rewind 兼容**：`providerSessionBucketKeys` 保留旧 `scope::harness::model` 读取回退；`task_rewind.ts:62`（`runTouchesProviderCursor`）同步改为按 `runtimeIdentity` 匹配。

### 排雷 6：ACP `mode: "url"` 需四点同步打通
1. `acp_driver.ts:1714`：`initialize` 宣告 `{ elicitation: { form: {}, url: {} } }`；
2. `acp_driver.ts:1197`：放行 `mode === "url"` 并经 `parseSafeHttpUrl` 校验；
3. `acp_driver.ts:1211`：无 `toolCallId` 时先判空 `requestedSchema`，避免 `url` 模式下 `requestedSchema.properties` 抛 `TypeError`；
4. `acp_driver.ts:1264`：`mode === "url"` 接受时不附加 `content: {}`（与 `ElicitationBroker` 及协议规范对齐）。

### 排雷 7：HTML 沙箱离线化（严禁放行公共 npm CDN）+ Preview 端口嗅探防 SSRF
1. **HTML 沙箱**：因对话流对 ```` ```html ```` 是零点击自动渲染，放行 `esm.sh`/`unpkg` 会引入任意公开 npm 包执行、零点击 `<script src>` 数据外泄与国内/内网断网问题。改为 **Hub 本地静态路径内置仓库已安装的 Tailwind / Lucide / Chart.js 固定版本离线包**（或 Blob 注入），保持 `connect-src 'none'` 与双层无 `allow-same-origin` 隔离。
2. **Preview 零配置与端口嗅探**：
   - 上游同步放开 `task_delivery_routes.ts:290` 与 `ChecksTab.tsx:424` 的空命令拦截，无配置时探测 `package.json` `dev` 脚本；
   - Stdout 嗅探必须**去 ANSI 转义码 + 按行缓冲 + 兼容 IPv6 `[::1]`**；
   - **安全硬门槛**：因 `node_runtime.ts:314, 358` 仅以 `previewManager.isActivePort(port)` 作远程预览 SSRF 边界，嗅探到的端口**必须经 OS Socket 表验证归属当前预览子进程 `-pgid` 且禁止匹配 Hub 自身端口**（同时自然杜绝 Vite 打印 `Port 5173 is in use` 时误连兄弟任务端口）；
   - 接入 `touchPreview()` 刷新活跃租期，并将冷启动超时适度放宽（如 45~60s）。

---

## 4. 架构取舍边界、兼容底线与反转触发条件

### 4.1 坚决保留并做深的核心护城河（Keep & Double Down）
- **L1 异步多 Worktree 指挥台 + 多任务文件冲突雷达 + 轻量化被动 Check 认领**；
- **零提示词税的沉浸式文档流 + 右侧行内 Diff 批注一键修复 + 人类主导的异构 `/review`**；
- **常驻主控 Hub + `mgs node` 主动出站隧道（含安全远端预览反代）+ 飞书轻交互闭环**。

### 4.2 不可破坏的兼容与安全底线
- **Schema 读兼容底线**：`src/core/validate/runs.ts` 是 fail-closed 的。清理 `heal` 死代码与 `wipCommitHash` 时，**必须在验证层继续宽容读取历史 `heal`、`auto_heal`、`wipCommitHash` 与旧 `providerSessions` 键**，绝不让老任务加载报 `corrupt_record`。
- **控制面密钥透明告知**：取消默认 `bwrap` 后，宿主机 `~/.mangosteen-hub/{auth.json, nodes.json, acp.json, secrets/}` 将不再被文件系统掩码隔离（保持 `0600` 权限且不经环境变量注入子进程）。开启局域网访问或飞书远程审查外部不可信仓库时，在设置页明确提示该信任边界。

### 4.3 边界反转触发条件（Revisit Triggers）
- **何时才启用外层强隔离**：仅当产品形态转向**“多租户共享服务器 / 自动执行外部不可信 PR 或 Webhook 的公网托管平台”**时（提供显式 `--untrusted-sandbox` 或直接基于容器/microVM，而非宿主机 `bwrap` 目录黑客式拼贴）。
- **何时才由外层拼装历史摘要**：仅当发生**跨 Runtime 引擎切换**（如 Codex ↔ AGY）、无原生压缩能力、或接入无状态自定义 Agent 时。

---

## 5. 分阶段落地执行路线图（修订版）

### Phase 0：紧急止血、断路与现网 Bug 修复（2~3 天 · 低风险高收益）

| 改造项 | 涉及文件 | 具体动作 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **修通 `outputLanguage: "auto"` 与中文硬编码** | `src/hub/executor.ts`<br>`src/core/language.ts`<br>`src/hub/prompt.ts`<br>`src/hub/executor/turn_queue.ts` | 修复 `executor.ts` 未传 `contextText` 导致 `"auto"` 永远退化为 `"zh-CN"` 的死代码 Bug，默认改 `"auto"` 并直通 `languageDirective("auto")`；去掉 `turn_queue.ts:264, 444` 中文 `/plan` 默认硬编码。 | 英文仓库/英文提问在未配置语言时默认英文回复；无参 `/plan` 随语境响应。 |
| **修复原生会话 Resume 吞错** | `src/hub/codex_app_server.ts`<br>`src/hub/drivers/acp_driver.ts`<br>`src/hub/harness_cmd.ts` | 复用 `isSessionExpiredError()` 区分明确过期与瞬时 RPC/网络超时；非过期异常禁止吞掉降级 `fresh_handoff`。 | 模拟瞬时 RPC 超时不再误触发“原生会话已失效”重置。 |
| **打通 ACP URL 授权提问** | `src/hub/drivers/acp_driver.ts` | 按排雷 6 同步修复 `L1714` 握手、`L1197` 放行、`L1211` 空指针、`L1264` 响应形态。 | ACP Agent 发起 OAuth/URL 提问可在 Web 与飞书正常弹出并回调，无 `TypeError`。 |
| **激活分动作超时 + 分流提问 TTL** | `src/hub/executor/run_supervisor.ts`<br>`src/hub/elicitation_broker.ts`<br>`src/hub/executor/post_run_pipeline.ts`<br>`src/hub/codex_app_server.ts`<br>`src/hub/drivers/acp_driver.ts` | 接入 `resolveRunTimeouts()` 实施分动作空闲与总时长上限；按排雷 3 对提问实施 30m TTL（非敏感纯问答走干净结算休眠 + 游标落盘；URL/MCP/含 `secret`/空表单强制超时取消）。 | 悬空提问超 TTL 后自动释放 `code_lock`；含 `secret` 表单绝不落盘明文；休眠续答不报 400。 |
| **修复现网 Trace / 发现 / 体验毛刺** | `src/hub/codex_app_server.ts`<br>`src/hub/trace_collector.ts`<br>`src/hub/executor/run_supervisor.ts`<br>`src/hub/discovery.ts`<br>`src/web/lib/composerPaste.ts`<br>`src/core/task_delivery.ts` | 为 Codex `fileChange` 补发 `tool.start` 根治 `pure_read_drift` 误报；修复 Trace 超 8MB 切断实时 WS 推送及 `handle.traceEvents` 内存泄漏；删 `discovery.ts:46` 硬编码开发机路径；统一 `handoff.md` 容量常量；粘贴折叠阈值提至 20 行；默认 Check 并发提至 2。 | Codex 连续改码 20 轮零 `pure_read_drift` 误报；超 8MB 长任务 UI 实时流畅不假死；双任务 Check 并行运行。 |

---

### Phase 1：沙箱去枷锁、Plan 边界重塑与离线 HTML 原型（约 1 周）

| 改造项 | 涉及文件 | 具体动作 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **默认回归本地高信任模式** | `src/hub/executor/run_supervisor.ts`<br>`src/hub/sandbox_guard.ts`<br>`src/core/task_delivery.ts`<br>`src/hub/preview.ts`<br>`docs/APPROVAL_BROKER.md`<br>`docs/DOMAIN_CONTRACT.md` | 写码、Checks、Preview 默认关闭外层 `bwrap/sandbox-exec` 并默认关闭或大幅放宽 `systemd-run` 8G/1024 线程硬顶；删除 `materializePackedRefIfNeeded` 手撕 `.lock` 与伪造 `pushInsteadOf`；Checks 统一改用 `bash -lc`/宿主登录 Shell；同步更新文档与无 `bwrap` 环境行为。 | Docker/无 `bwrap` Linux/Windows 开箱即用；Java/.NET/`gh`/`git stash`/自定义 ACP 零 `EROFS`；Rust/Playwright 无 `8G`/`1024` 假 OOM。 |
| **重塑 Plan 模式真只读边界** | `src/hub/executor/run_supervisor.ts`<br>`src/hub/approval_policy.ts`<br>`src/hub/codex_app_server.ts`<br>`src/hub/drivers/acp_driver.ts`<br>`src/hub/executor/post_run_pipeline.ts` | 按排雷 1 将 Plan 改为真正只读（Codex `collaborationMode: "plan"` + per-turn `readOnly`，高权限起底支持热切；ACP 切原生 `plan` mode 兼容 `session/set_mode`），由 Hub 接管 `plan.md` 落盘；修复 `approval_policy.ts` 在无外层沙箱下误杀 Active Review 只读命令的 Bug。 | `Plan ↔ Auto` 热切换不杀热进程、不改业务源码、`plan.md` 正常生成，且无 `bwrap` 时 Active Review 正常工作。 |
| **环境变量改“最小黑名单”** | `src/hub/env_sanitizer.ts`<br>`src/hub/terminal.ts` | 默认保留宿主 `SSH_AUTH_SOCK`、认证 HTTP 代理、云 CLI、私有包凭据、`DATABASE_URL`、`DBUS_SESSION_BUS_ADDRESS` 与 MCP API Key；仅黑名单剥离 Mangosteen 自身内部控制变量（保留 `--untrusted-sandbox` 可选严格模式）。 | 私有 npm/Git、认证企业代理、GPG 签名、第三方 MCP 与内置终端行为与宿主 Shell 一致。 |
| **全量开放 Custom ACP Warm Pool** | `src/hub/executor/worker_pool.ts`<br>`src/hub/executor/run_supervisor.ts`<br>`src/hub/drivers/acp_driver.ts`<br>`src/hub/harness_catalog.ts` | 按排雷 5 允许自定义 `"acp"` 入池（按 `runtimeIdentity` 隔离单槽驱逐、上限与斜杠缓存，修复池化路径 `<agentId>/` 前缀剥离，`acp.json` 变更自动驱逐）；解除 `Plan/Auto` 对进程级 `leaseKey` 的绑定。 | 多 Custom ACP 并发互不驱逐且免冷启；`Shift+Tab` 切 `Plan/Auto` 零重启。 |
| **HTML 沙箱改离线本地 Vendor 包** | `src/web/lib/htmlSandbox.ts`<br>`src/server/web_assets.ts`<br>`src/hub/prompt.ts` | 按排雷 7 由 Hub 本地静态服务内置仓库已有的 Tailwind / Lucide / Chart.js 固定版本运行时，保持 `connect-src 'none'` 零外网访问；更新 Prompt 引导使用本地内置运行时。 | 离线/国内环境秒开现代 Tailwind + 图标 + 图表交互原型，且零外网数据外泄与供应链风险。 |

---

### Phase 2：原生协议释放、上下文、无侵入快照与零配置预览（2 周）

| 改造项 | 涉及文件 | 具体动作 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **协议层原生能力全量释放（核心增量）** | `src/hub/codex_app_server.ts`<br>`src/hub/drivers/acp_driver.ts`<br>`src/hub/discovery.ts`<br>`src/hub/discovery/catalog.ts`<br>`src/hub/pricing.ts`<br>`src/core/skills.ts` | **Codex**：对接 `developerInstructions`、`outputDelta`（命令/文件流式输出）、`fileChange` diff、`collabAgentToolCall`、`tokenUsage.modelContextWindow`、`model/list`、`skills/list`。<br>**ACP**：补齐 `session/load` 回退、`session/set_mode`、`usage_update.size`、流式 `tool_call_update`、保留完整 `diff` (`path`/`oldText`/`newText`)、`plan` 更新、动态 `configOptions` 反哺模型目录。<br>**Skills**：补扫 `~/.codex/skills` / `.gemini/skills` / `~/.gemini/skills`，注入 `SKILL.md` 时附带真实文件路径。 | Codex/ACP 实时看到命令流式输出与子代理步骤；上下文窗口精确使用模型权威上报值；仅支持 `session/load` 的 ACP Agent 正常续聊；相对路径 Skill 正常执行。 |
| **分层原生 `/compact` 与 `runtimeIdentity` 分桶** | `src/hub/executor/turn_queue.ts`<br>`src/hub/executor/session_coordinator.ts`<br>`src/hub/routing.ts`<br>`src/hub/context_brief.ts`<br>`src/hub/promote.ts`<br>`src/core/task_rewind.ts` | 按排雷 4 & 5 实施 `scope::runtimeIdentity`（含多后端 ACP provider 子分桶 + 切模型失败回退 `session/new`）；Codex 走异步 `thread/compact/start`，ACP 按可用命令透传（避开 AGY 带参续跑陷阱），无原生能力走轻量 LLM 语义摘要；保住跨引擎 `handoff.md`、重置水位条、Rewind 联动失效；同步摘除 `promote.ts` 的 1.2KB 硬切片。 | 同 CLI 切换快慢模型命中 `native_resume` 且永不静默锁旧模型；`/compact` 后保留核心上下文且水位条归位；通用会话晋升不再丢细节。 |
| **瘦身首轮与 `/review` Prompt** | `src/hub/prompt.ts`<br>`src/web/components/mangosteen/RightPanel.tsx` | 移除 `buildRolePrefix` 保守说教；`/review` 改为**分档策略**（≤16KB 小 Diff 原样内联保速度，>16KB 大 Diff 注入需求 + 变更文件统计由 Reviewer 按需 `git diff`/`read`）；`ContextTab` 收纳进调试开关且不再作为通用会话默认页签。 | 小改动 `/review` 零多余往返，大改动 TTFT 显著下降且能发现跨文件调用链缺陷。 |
| **无侵入隐藏快照替代强制 WIP Commit** | `src/core/task_worktree.ts`<br>`src/core/task_rewind.ts`<br>`src/core/task_delivery.ts`<br>`src/core/git/diff.ts`<br>`src/hub/executor.ts`<br>`src/hub/context_brief.ts`<br>`src/hub/executor/post_run_pipeline.ts` | 停用 `post_run_pipeline.ts` 自动 `git add -A && git commit`，复用已有隐藏 Ref 机制并按排雷 2 同步改造全部 5 个下游（独立 Ref 命名空间、增量 `/review` snapshot-to-snapshot、`lastSyncedSnapshotCommit`、冲突雷达缓存改 `status` 哈希、任务关闭统一清 Ref 堵住 `git gc` 泄漏、交付前无副作用冲突预检）。 | 双开 VS Code/Cursor 每轮结束不丢失 Unstaged Changes，`attach` 分支干净；增量 `/review`、外部修改感知、冲突雷达缓存、Rewind 与 `git gc` 全部正常。 |
| **沙箱预览零配置与防 SSRF 端口自发现** | `src/hub/preview.ts`<br>`src/server/project_api/task_delivery_routes.ts`<br>`src/web/components/mangosteen/ChecksTab.tsx`<br>`src/hub/nodes/node_runtime.ts` | 按排雷 7 放开前后端空命令限制，自动探测 `package.json` `dev` 脚本；ANSI 清洗 + 行缓冲 + IPv6 兼容 + `-pgid` Socket 归属校验防 SSRF 与兄弟端口误连；接入 `touchPreview()` 刷新空闲租期。 | 标准 Vite/Next.js/Bun 项目零配置一键启动预览，并发多任务不串端口，远程节点无法通过假 stdout 端口越权访问 Hub API。 |

---

### Phase 3：架构瘦身与多端表面积收敛（持续演进）

1. **拆解 `task_delivery.ts` 与软化交付异常出口**
   - 将 2,811 行的 `task_delivery.ts` 按职责拆分为 `task_diff_preview.ts`、`task_checks.ts` 与 `task_delivery.ts`；
   - 取消 WIP Commit 后，安全删除 155 行多父提交图重写器（`L1767-1919`）、`src/core/git/` 中 7 个死导出函数（~216 行）与 Git < 2.38 过时回退分支；
   - 完整保留防丢码与锁安全不变量，在合并冲突 / 远端保护拒推 / GPG 签名失败弹窗中增加 **「一键交由当前任务 Agent 在 Worktree 内同步并解决冲突」** 入口。
2. **清理死代码、阻塞逻辑与冗余封装**
   - 删除 `heal` 执行逻辑、`buildHealPromptWithMetrics` 及英文 `README.md` 过时描述（**保留 `core/validate/runs.ts` 读兼容**）；
   - 简化 `discovery/capabilities.ts`，优先采信 Codex `model/list` 与 ACP `configOptions` 原生元数据，未知模型默认透传档位不锁死 UI；
   - 重写同步阻塞事件循环的 `check_reuse.ts`（改为异步轻量快照验证）；放开 `attachments.ts` 常见源码/配置文件后缀白名单；
   - 抽取 `acp_driver.ts` 与 `codex_app_server.ts` 共享 JSON-RPC 2.0 传输与进程组生命周期底座；`delivery_summarizer.ts` 改走热会话或轻量快速请求；
   - 决策处理 1,869 行未进 Prompt 的私有 `chart`/`decision`/`mindmap` 组件（要么清理减负、要么正式纳入能力规范，消除死重资产）。
3. **消灭三层重复编排并收敛多端战线**
   - 让 `src/hub/channels/controller.ts`（4,241 行）拆分为协议无关事件总线 + 飞书插件，并统一通过本地项目 API 派发变更，**删除 883 行 `channels/workspace_backend.ts` 与控制器内 215 行内联本地回退**；
   - 确立 **Web Hub** 为唯一全功能真源，冻结 `apps/desktop`（7.8K LOC）与飞书的重度交付功能膨胀，聚焦高频轻交互闭环（看进度、答提问、收通知、轻量推进）。
