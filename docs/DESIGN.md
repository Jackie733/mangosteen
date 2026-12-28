# Mangosteen 架构与产品设计规范（对话驱动异步多 Worktree 指挥台）

> 状态：当前权威设计基线。数据契约见 [DOMAIN_CONTRACT.md](DOMAIN_CONTRACT.md)，L1 执行与回收流程见 [FLOW.md](FLOW.md)。

---

## 1. 产品定位与核心设计哲学

**定位**：本地优先、常驻运行、Agent 无关的**对话驱动异步多 Worktree 指挥台（Conversational Async Worktree Control Plane）**。

开发者通过统一会话入口指挥多个本地 Git 项目与多份 AI CLI 订阅算力（Codex、AGY 以及通过 `~/.mangosteen-hub/acp.json` 动态接入的自定义 ACP Agent），每个任务默认在独立 Git Worktree 沙箱中并行执行，后台自动完成 WIP 检查点与透明 Checks 自愈，人类按需手动触发代码审查、随时查看 Diff 一键交付。

### 核心设计原则
1. **L1 对话即执行（方案 A）**：消除重型工单状态机与顶部固定阶段按钮栏。默认 `Auto` 模式下由自然对话决定讨论还是写码；用 `Shift+Tab` 为当前消息添加 `/plan` 前缀或直接输入该指令可在源码只读的环境下调研和产出可选的 `plan.md`。
2. **一等实体极简统一**：每个项目下只有 `Task`（1 Task = 1 独立 Worktree + 1 条统一主对话流 + 可选 `plan.md` + 最新 Checks/Review 事实）。
3. **模型自主内循环 + 透明 Checks 交付验真（替代硬门禁与每轮强制重跑）**：内循环写码由模型按改动风险自主决定最小充分验证，平台零耗时被动认领在最终代码快照上跑通的已配置 Check；项目 Checks 与异构 Review 只提供清晰客观的绿/部分已验证/未运行/红/过期/跳过事实，绝不阻断开发者自主合并代码。交付栏与交付弹窗支持一键补跑未检项（自动复用同快照已通过项），失败时由人类在 Checks 页签或对话流卡片一键触发「让主程修复」。Check 命令支持可选 `matchPaths` 路径条件触发，并通过 Hub 级全局 Check 并发队列（默认并发 1）避免多 Worktree 并行测试互踩。
4. **指令三层解耦**：V1 统一提供 5 个跨引擎核心指令（`/plan` `/ask` `/review` `/check` `/compact`）+ 仓库通用 `SKILL.md` 扫描注入；高频能力（思考强度、权限策略、Steer/Queue）由 Driver 适配层翻译，绝不硬编码各家私有指令。其中 `/ask <问题>` 启动独立只读跨模型会诊（默认挑选与主程异构的可用模型，直接在当前 Worktree 只读调研，不改动主程游标与 Composer 默认模型），以「跨模型会诊」卡片回插对话流并支持一键「采纳并交给主程执行」。
5. **模型选择与上下文连续性**　执行节点在挂载工作树前检查目标、驱动和权限，在启动前复核。显式选择和已有主程模型保持固定。新任务未指定模型时，从已安装、可见、未冷却、费用已确认的候选中按目录顺序选择。失败后只给出建议，审查优先使用与主程不同的模型，随后考虑不同额度池。公网 Plan 保持授权节点与模型。

**会话复用**　原生游标、热进程与原生压缩共用执行环境指纹。驱动、运行身份、任务、目录挂载、权限、工具或环境不匹配时，重新开会话并交接。普通续聊只传增量。审查和交付总结使用独立只读会话。仅当热 ACP 会话明确支持 Plan 且切换得到确认时，才允许从写入模式在原会话内继续规划。

**交接预算与精简上下文**　永远保障当前用户输入（`user_message` / `user_focus` / `@mentions` / 附件）与核心系统指令发出，绝不因历史记录或背景超限硬拒绝本轮请求。已知窗口时按每 token 约 3 个 UTF-8 字节估算输入，预留四分之一窗口用于回复（上限 4096 token），请求之外默认最多注入 64 KiB 背景；超出预算时按清晰分层优先丢弃旧方案与弱背景提示、其次历史对话，被裁内容标出任务内来源，极端情况下即使单轮用户输入本身撑满窗口也仅优雅裁剪冗余指令并完整保留本轮请求。审查与交付提示词中超过 8 KiB 的 `worktree_diff` / `incremental_diff` 自动指针化为「变更文件 +/- 统计 + hunk 标题 + 按需执行 `git diff -- <path>` 指引」（交付场景附紧凑预览），避免向 Prompt 倾倒大补丁。常活交接档案 `handoff.md` 精简为 4 段可读结构（目标与关键决策 / 工作区状态 / 近期进展 / 待处理事项与下一步，目标 `<= 12 KiB`、硬上限 `16 KiB`），读取校验仍保持 `48–128 KiB` 向后兼容旧档案。

**审查恢复**　恢复按钮仅选择原运行及可选的新模型。Hub 从立即或排队审查留下的用户消息还原重点，重新走独立的 `review` 路径。两种入口都使用 `active_review`，不复用主会话、不改 Composer 默认模型、不添加新的用户发言。若原驱动提供原生只读沙箱，备选目标也必须具备该能力。执行节点提供建议，启动时由 Hub 再次检查。

**固定审查输入（M4）**　首次审查在稳定点捕获工作区，按实际比较基线生成累计及增量补丁。每次审查都从 Git 对象构造独立文件副本，启动新进程。恢复仍要求已挂载的独立工作树。活动文件从 A 变为 B 后可以重审保留的 A，重试不会改动 B。基线变化、引用被回收、清单损坏时明确拒绝。

审查消息保存原报告。任务列表、详情、交付摘要和 PR 草稿只采用与当前工作区、上游、比较基线、需求和范围相符的完整报告。同范围按发起顺序选择。部分覆盖单独显示，无法确认时提示“待核实”。

默认启用用户主动发起的可信串行审查。固定副本解决读取版本一致性，同一用户下的进程仍可能访问宿主。未验证工具禁用、文件边界或网络隔离的后端不能接收自动委派。验证记录见 [领域契约](DOMAIN_CONTRACT.md)。

**受限委派与可靠性加固（M5–M6）**　Hub 保留一个主程指针，单独按 ID 管理一个只读子运行。授权仅对启用独立 Worktree 的当前开发回合有效，派发前失败自动回滚用户消息与检查点引用。主程使用原写锁，子运行仅通过定向 `git ls-tree` 读取用户指定的检查点文件文本。主程可以写 B，子运行仍然读取 A。子运行不持有活动目录读锁，不能申请下一层委派。

在支持受控工具的主程上，Hub 只为已授权的回合开放一次调用（瞬态握手重试不继承授权）。节点须同时具备经过独立验证的纯文本后端，并在派发与工具调用时机复核版本与可用性（漂移即 fail-closed）。内置配置未登记任何合格后端，保留手动 `/review`。Codex 动态工具只提供主程的请求通道，AGY 及其他 ACP 驱动暂未开放该通道。

子运行沿用任务消息与更新事件。列表、旧客户端和主队列仍按主程运行状态工作。主程成功结束后，子运行可以单独完成。下一次普通开发回合通过派发前原子 `deliveryAttemptRunId` 占位并在执行后升级为 `deliveredToRunId` 保证仅消费一次；超时归类为 `failed`，主动停止归类为 `cancelled`，后端无响应或崩溃窗口证据不足时标记 `needsVerification` 而不猜测成功或自动重发。关闭、删除、回退、`sync-pr` 及闲置回收统一持锁排空并保护脏改动与快照引用。详细契约与限制见 [领域契约](DOMAIN_CONTRACT.md)。

---

## 2. 三栏信息架构

工作台的排版、组件与交互细节见 [界面设计指南](design/README.md)，改动后可按 [验收清单](design/review-checklist.md) 复测。

1. **左栏（极简异步任务指挥台）**：`项目分组 → Task 列表`，零表单一键 `+` 开新任务；每行展示状态指示灯、单行标题、多 Worktree 共享修改文件冲突预警图标与 `+add -del` 变更行数；支持「活跃 / 待处理 / 已关闭」轻筛选。
2. **中栏（居中沉浸文档流 + 3 层极简 Composer）**：
   - 模型回复采用无框舒展 Markdown，上方紧贴默认折叠的紧凑工具/思考摘要行（流式期固定容器防跳动，支持命令退出码/补丁 Diff/写入/清单/原生子代理折叠等结构化 `ToolShape` 展示，连续原生子代理调用自动聚合为单行可展开摘要，点击按需加载 Trace 明细）；
   - 异构审查与 `/ask` 跨模型只读会诊结果直接以结构化卡片回插对话流，审查 finding 支持一键「让主程修复」，会诊卡片支持一键「采纳并交给主程执行」（未采纳前不污染主程上下文）；全局快捷键 `Mod+Shift+J` 可打开「待处理速审队列」汇总提问确认、失败、审查建议与待交付任务；
   - 3 层 Composer：`ComposerDock`（空闲完全隐藏，仅浮出提问卡 / 排队条 / 中段折叠粘贴芯片 / 附件与 `@文件` 芯片）+ `ComposerEditor`（`/` 核心指令与 Skills、`@` Worktree 文件模糊搜索、`>=4 行 || >=1000 字` 中段粘贴自动折叠、>32KB 粘贴自动转附件）+ `ComposerFooter`（模型/思考深度含同订阅池并发提醒、模型上报时的上下文窗口占用指示器、`>=85%` 一键插入 `/compact `、单一发送/停止/Queue+Steer 按钮）。普通执行统一使用 Full Access，不设审批选项。
3. **右栏（默认收起的工程交付抽屉）**：中栏顶栏可直接展开 `Diff +X -Y` 或 `Checks`。`Diff` 默认左列选文件、右列读单文件补丁并支持代码行内批注（汇总后一键放入输入框或发给主程修复）；窄栏通过顶部「变更文件」搜索切换，长行可手动换行。Checks、审查警告与多 Worktree 冲突雷达留在 Diff 工具栏下方；「交付」菜单包含 Squash 合入主干、创建/同步 PR、同步主干、WIP 回滚与清理 Worktree。其他页签为 `Checks`（含一键沙箱预览）、按需出现的 `Plan`、按需懒加载的 Worktree 持久化 `终端`（Bun PTY + `/ws/terminal` 本机默认隔离）与低频 `Runs` 审计。Plan 回复在对话中阅读。最新一轮方案成功后，如果回复未包含完整的 `plan.md`，可点「查看方案」打开文档。历史任务仍可手动打开右栏的方案页签，编辑或选文引用。通用会话的右栏默认展示文件。
   - 桌面端初次展开时，右栏与中栏等宽；拖动分隔线可缩窄右栏，最大只能拖到与中栏等宽。窄屏下右栏覆盖中栏。

---

## 3. 分层技术架构

- **`src/core/`**：领域模型与原子存储（`task_store.ts`、`task_engine.ts`、`task_worktree.ts`、`task_delivery.ts`、`skills.ts`、`git/`、`github.ts`、`attachments.ts`）。
- **`src/hub/`**：统一 L1 执行器（`executor.ts`）、上下文简报与常活交接档案（`context_brief.ts`）、一键任务交接派生（`handoff.ts`）、精简 Prompt 与 Review 解析（`prompt.ts`）、多 CLI 双向驱动（`drivers/`：`codex app-server`、纯协议 `agy acp` 及自定义 ACP Agent）、自定义 ACP 配置（`acp_config.ts`）、持久化终端管理（`terminal.ts`）、后台 PR Watcher（`pr_watcher.ts`）、离线脱敏诊断打包（`diagnostics.ts`）、`ElicitationBroker`、精准人类介入通知与 Webhook 分发（`notifications.ts`）、`routing.ts`、`discovery/`、`pricing.ts`、`telemetry.ts`、`preview.ts`。
- **`src/server/`**：HTTP/WS Hub 服务与项目级 Task API（`project_routes.ts`、`task_routes.ts`、`task_delivery_routes.ts`、`run_elicitation_routes.ts`），移除旧 MCP 服务。
- **`src/cli/`**：精简 `mgs` CLI（`open/start/stop/restart/status/check/serve/init/tasks/diagnose/service`）。
- **`src/web/`**：React 19 + TanStack Query + Zustand + coss UI (`src/web/components/mangosteen/`)。

---

## 4. 执行权限与沙箱（本地高信任控制面）

Mangosteen 定位为**个人 / 可信内网本地开发机控制面**，不通过脆弱的宿主 OS 沙箱黑魔法（`bwrap` / `sandbox-exec` / `systemd-run`）阉割开发者本机环境，而是充分释放 Agent CLI 与大模型的原生协议能力：

- **默认（本地高信任模式）**：普通对话（`Auto`）、Checks、沙箱预览与内置终端保留完整宿主工具链、认证代理与 MCP 生态；`env_sanitizer.ts` 仅通过最小黑名单剥离 Mangosteen Hub 自身内部控制密钥并补充回环 `NO_PROXY`。Worktree 提供 Git 分支与工作目录隔离。
- **Plan 模式**：业务源码与 Git 元数据保持只读。Codex 使用独立的原生 `collaborationMode: "plan"` + per-turn `readOnly` 沙箱执行，并经由原生 `developerInstructions` 传递角色指令；ACP / AGY 切换至原生 `plan` 模式并通过 `_meta.antigravity.systemPrompt.append` 注入角色指令，同时以引号感知的 `approval_policy` 只读命令策略阻止源码与文件系统写入。Plan 轮产出的结构化 Markdown 方案由 Hub 自动落盘至任务目录 `plan.md`。
- **代码审查（`/review`）、跨模型会诊（`/ask`）与交付总结**：Codex 使用原生 `readOnly` 沙箱并抑制用户 `config.toml` MCP；ACP / AGY 使用只读模式与引号感知只读命令策略，允许安全执行 `rg` / `git diff` / 文件读取等只读命令，同时拒绝重定向写盘、配置注入与破坏性命令。

| 操作 | 本地高信任控制面行为 |
|---|---|
| 普通对话（`Auto`） | Full Access；保留宿主工具链与生态；最小黑名单环境变量 |
| `Plan` | Codex 原生 `collaborationMode: "plan"` + per-turn `readOnly` / ACP 原生 `plan` 模式 + 引号感知只读审批策略；Hub 自动持久化 `plan.md` |
| `/review` / `/ask` / 交付总结 | Codex 原生 `readOnly`（抑制用户 MCP） / ACP 只读模式与引号感知只读命令策略 |
| Checks / Preview | 宿主 `bash -lc` 直接执行；Preview 严格校验目标端口归属当前任务进程组（`-pgid`）且仅在 `running` 态放通，防止本地 SSRF |

> 安全边界提示：Mangosteen 面向单用户或可信团队开发机，本机进程共享同一操作系统用户权限（`~/.mangosteen-hub/` 下凭证文件采用 `0600` 权限且不经环境变量注入子进程）。如需在多租户共享宿主机上运行或自动审查外部不可信仓库，请在容器或独立 VM 内运行 Mangosteen。
