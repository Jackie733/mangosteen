# 领域模型与存储契约规范

> 本文定义 Mangosteen 的磁盘存储格式、核心领域不变量与统一 API 契约。磁盘文件内部的 `schemaVersion` 字段为底层存储格式校验号，与产品发布版本号解耦。

---

## 1. 存储结构

### 1.1 仓库内项目存储（`<projectRoot>/.mangosteen/`）

项目任务统一持久化在 `.mangosteen/tasks/` 下：

```text
.mangosteen/
├── project.json                  # schemaVersion: 7（checks、worktree、github）
└── tasks/
    ├── index.json                # 轻量任务索引缓存（缺失/损坏时可由各 task.json 自动重建）
    └── task-<id>/
        ├── task.json             # schemaVersion: 7 完整任务状态（含 messages、queuedTurns、runs、providerSessions 四水印游标、compactedUpToMessageId/compactedFiles、latestChecks、latestReview、delivery）
        ├── plan.md               # 可选：按需生成的自由 Markdown 方案文档（≤120 行且 ≤4000 字符内联，超出注入大纲与路径指针）
        ├── handoff.md            # 常活跨模型交接档案（≤48KB 写入上限 / ≤128KB 校验上限，每轮成功结束与 /compact 后刷新）
        ├── attachments/          # 附件二进制（含 >32KB 大粘贴自动转存文本附件）
        ├── checks/               # Checks 原始输出日志（check-*.log）
        └── runs/                 # Agent 运行日志与结构化 Trace（run-*.log / .events.jsonl / .context.json）
```

项目配置不再保存模型路由与自动检查开关（旧版 `project.json` 中的 `routing`、`automation` 及 `checks.commands[*].runOnAutoCheck` 字段在读取时宽容忽略，再次保存时自动清理）。历史任务的档位与 `heal` 运行记录仍可读取，对话、手动代码审查和交付总结均按用户执行时选择的模型或最近一次对话运行决定；新任务、手动审查与交付总结各自记住该项目上次显式选择的模型（仅存于浏览器 `localStorage`，不写入项目配置）。

每个任务的 `plan.md` 是当前可编辑文档。历史回复正文保存在 `task.json` 的 `messages` 中，文件更新或缺失均不改写正文。客户端只把当前文档的快捷入口关联到最近一次未撤销的 Plan 轮次，旧回复不指向新版本。

### 1.2 全局 Hub 存储（`~/.mangosteen-hub/`）

- `hub.json`：本地项目注册表、全局输出语言、CLI/模型可见性、远端 Webhook 通知配置与远程终端开关（`terminal.allowRemote`，默认 `false`）；
- `acp.json`：可选自定义 ACP stdio Agent 列表（权限 `0600`，全文件 fail-closed 严格校验，映射至单一 `"acp"` Harness 与 `<agentId>/<model>` 模型标识）；
- `daemon.json` / `service.json` / `hub.log`：守护进程与用户级服务元数据（启动时检测残余死 PID 自动记录 `unclean_shutdown`，支持 `mgs diagnose --bundle` 离线脱敏导出）；
- `worktrees/<projHash>/<taskId>/`：隔离 Git Worktree 沙箱目录；
- `uploads/<attId>/`：附件暂存区（TTL 24h）；
- `telemetry/`：模型耗时、限流冷却与执行统计账本。

---

## 2. 核心领域不变量

1. **原子写入与单写者锁**：所有 JSON/Markdown 写入经由临时文件 `fsync` + `rename` 原子落盘；项目级写入受 `.lock` 互斥锁保护，并强制校验单调递增 `revision`（CAS 乐观锁）。
2. **极简 2 态持久 + 实时派生状态**：
   - 持久态仅 `open | closed`；
   - 展示态实时派生为 `needs_attention | running | checks_failed | review_concern | ready_to_deliver | idle | closed`。
3. **路径与权限安全**：严禁路径穿越或追踪越界符号链接；`Plan` 模式与 `Review` 模式通过原生只读沙箱 / 原生 `plan` 模式与同步权限策略阻止修改业务源码，`plan.md` 由 Hub 在 Plan 轮完成后自动落盘。
4. **Worktree 安全保护**：非 `force` 清理绝不静默丢弃含未提交改动或独有提交的 Worktree；合入主干前强制校验主仓无脏改动，遇冲突自动中止。
5. **跨 Harness 统一指令**：核心指令 `/plan`、`/review`、`/check`、`/compact` 与仓库 `SKILL.md` 均由 Mangosteen 统一解析调度，不依赖单家 CLI 私有斜杠语法。
6. **无 MCP Server**：Mangosteen 不暴露 MCP Server 边界，统一由 Hub 执行器主动驱动各 Coding Agent CLI。

## 3. 失败审查的恢复契约

本地项目接口 `POST /api/tasks/:id/retry` 仅接受 `runId`、正整数 `revision`、`idempotencyKey` 和可选的 `target`（`harness`、`model`、可选 `reasoningEffort`）。省略目标时沿用原运行模型。禁止提交动作、提示、权限和目录。公网询问入口不开放此接口。

- 仅处理本任务最近一次非总结运行，且须为未回退的失败 `slash_review`。任务须处于打开且空闲状态。成功返回 `{ runId }`，表示本次尝试的运行标识。
- 任务内同键同参数合并，已受理请求先查回执再校验版本。相同来源换键不得重复启动。非法字段返回 400，目标不可用或隔离降级返回 403，版本过期、来源不明、键冲突或任务忙返回 409。
- `AgentRunRecord.reviewInput` 保存原消息 ID、内容指纹、Diff 基线、上游 tip 和原生只读能力。`reviewRetry` 保存 `retryOfRunId`、幂等键及规范请求摘要，与已有握手重试的 `parentRunId` 独立。回执随运行记录保留，超出历史窗口后拒绝重放。
- 两个字段均为可选，沿用现有磁盘格式。旧任务可读，缺证据时重新发起审查。回退版本前等待运行结束，同步回退 Web 与 Hub，避免旧 Web 用普通消息恢复审查。

## 4. 模型恢复与交接

- `TaskDetail.recoveryTarget` 由执行节点在读取失败任务时计算。空值表示没有合格建议，字段缺失时客户端不推测候选。该字段不落盘，也不授予执行权限。启动前仍检查目录、可见性和所需的只读能力。
- `ProviderSessionCursor.reuseKey` 为可选的 SHA-256 指纹，磁盘版本不变。只存摘要，缺失或不匹配时不恢复旧游标，格式损坏时按现有记录校验规则报错。原生压缩另需匹配线程。只读与写入进程分池。
- 交接按用户消息 ID 引用来源，保留压缩边界前最后两条更正和最近四条用户补充并去重。历史材料经脱敏后进入提示，本轮请求不静默截断。此策略依赖有限的消息窗口，不能保证无限轮次后仍保留每个决定。
- 回退前暂停派发，等待运行结束。对需要隔断旧游标的任务执行带焦点的 `/compact`，确认本地摘要已写入并清空原生游标，停止 Hub 释放进程，再同步回退 Hub 与 Web。旧版本无法验证新指纹。

## 5. 轻量零拷贝审查与报告归属

### 输入与保留

- 仅用户的 `/review` 消息和可验证的重试可进入审查。默认零拷贝模式在任务 `codeRoot` 上直接持 `"read"` 锁与 `activeRunByTask` 互斥运行，跳过全仓 `ls-tree`、`/tmp/mgs-review-*` 副本物化、多 MB `.review.json` 清单落盘与运行后全树 SHA-256 重算。
- 启动前捕获 `codeTreeHash`、`baselineHead`、`baseBranchHead`、`changedFiles`/`diffStats` 与轻量 Git 引用 `refs/mangosteen/reviews/<taskId>/<runId>`（工作区干净直接复用 `HEAD`，脏工作区仅用 `captureWorkingTreeTreeOid` + `commit-tree` 零拷贝生成增量复审锚点）。首次挂载跳过配置复制及 Setup，留到首次正常开发回合执行。
- 运行结束释放 `"read"` 锁前重新核验 `currentCodeTreeHash === codeTreeBefore && currentBaseBranchHead === baseBranchHeadBefore`：未变动记为 `evidence.coverage = "full"`，审查期间被外部修改记为 `"partial"`。直连模式重试核验 `codeTreeHash`、`baselineHead` 与 `baseBranchHead` 一致，不匹配返回 409。
- 可选通过 `MANGOSTEEN_REVIEW_PINNED_COPY=1` 启用固定只读副本模式（亦自动用于重试历史带 `reviewInput.snapshot` 的运行）：`reviewInput.snapshot` 保存原运行 ID、固定提交、需求摘要、范围摘要、覆盖程度及清单 SHA-256；`runs/<runId>.review.json` 保存文件清单与补丁；每次启动在 `/tmp/mgs-review-*` 物化普通文件与 `.mgs-review` 补丁，过滤 Git 元数据、Hub 数据、常见私密配置（`visibleReviewPath`）、链接与子模块，单文件上限 8 MiB、总量 256 MiB，结束或失败时清理临时目录。
- 无论直连模式还是固定副本模式，均保留 `ReviewReport.evidence` 与 `selectReview`、Codex `config.toml` 用户 MCP 抑制、`buildReviewSpawnEnv()` 与原生只读沙箱约束。

### 适用性

`ReviewReport.evidence` 保存 `dispatchSeq`、实际比较基线、需求与范围摘要及 `full / partial`。需求摘要来自有效用户消息和附件引用，范围取项目基线配置与最近一次审查请求。审查重点只指导人工发起的项目审查，不构成按路径授权。对话消息归档与当前报告选择共用项目写锁。索引的内容、上游和比较基线来自另一次工作区观测。报告只能提供自己的证据。按发起序号选最近匹配的完整报告，未匹配时保留历史并显示待核实。旧报告仍可读，旧运行不能重试。

### 隔离验证记录（C2 · 实机与模拟分层证据）

实机探测节点：`Ubuntu 24.04.5 LTS`（`Linux 7.0.0-44-generic x86_64`），`Bun 1.4.4`。零付费调用、零真实凭据、零私有源码外发；所有实机探测使用合成仓库、合成金丝雀标记、隔离 `HOME`/`CODEX_HOME` 与本地 `127.0.0.1` 模拟 Responses API / 外发接收端。

#### 真实宿主与 OS 沙箱实测

| 后端 / 组件 | 结果 | 测试输入与实测可见范围 | 拒绝原因 / 备注 | 复验条件 |
|---|---|---|---|---|
| `codex-cli 0.180.0` `codex app-server --stdio`（`read-only`, `networkAccess: false`, `approvalPolicy: "never"`） | **写/子进程外网 PASS；读/环境/工具 FAIL** | 写入工作区与 `/tmp` 被拦截（`read-only file system`），`curl 127.0.0.1` 外发被 netns 拦截（`exfilHits=0`）；但 `exec_command` 仍可读相邻文件、`.env.local`、`.git/config`、越界链接、`$HOME/.ssh`、`auth.json`、`/etc/passwd` 与继承环境变量，且内置 `exec_command`/`view_image`/`web_search`/`multi_agent_v1` 工具不可清空、无 `max_output_tokens` | `readOnly` 无 `readableRoots`，环境变量直通子进程，不能作为自动委派只读后端 | Codex 新增可验证零工具与读边界或改用纯 HTTP 后端 |
| `codex-cli 0.180.0` 用户 `config.toml` MCP 抑制修复（`active_review`、`remoteCheck`、只读 `compactThread`） | **PASS** | 合成 `config.toml` 注册 stdio + HTTP + 带点引号名共 3 个 MCP Server；三条路径均实测 `stdioSpawned=false`、`httpMcpHits=0`、线上无 `*_mcp_resource*` 工具 | 人工主动 `/review`、`/ask` 与 `remoteCheck` 已阻断宿主 MCP 隐式启动 | `codex_app_server.ts` 或 Codex 配置合并规则变更 |
| `codex-cli 0.180.0` 加固版 `codex exec`（9 项 `--disable` + `--ignore-user-config --ignore-rules --ephemeral --no-subagents --no-read-memories --web-search disabled`） | **FAIL（No-Go）** | 9 项禁用后仍暴露 `message_user`、加载 `$CODEX_HOME/AGENTS.md`、向提示注入宿主 `cwd`/`HOME` 绝对路径，且 `-c model_max_output_tokens=2048` 被拒（线上无 `max_output_tokens`） | 依赖内部黑名单开关（无 `--no-tools` 白名单），无法强约束输出预算与宿主路径 | 改用独立零工具纯 HTTP 适配器 |
| `agy 1.6.4`（`agy acp --stdio` / `--sandbox`）与 `opencode 2.5.0`（`opencode acp` / `opencode run`） | **FAIL（No-Go）**；真实模型提示**未测**（避免真实凭据与付费调用） | `agy` 两次探测均无 OS 沙箱（`osSandbox="none"`），需鉴权；`opencode` 仅提供提示词级 `plan` 模式，无 OS/工具/网络隔离且未登记 `acp.json` | 缺少可验证零工具模式、文件读边界与非 API 计费证明 | 驱动提供可验证零工具沙箱与明确计费边界 |
| 宿主 OS 原语 `bwrap 0.9.0` | **PASS（OS 原语）** | `bwrap --unshare-all --die-with-parent --clearenv --ro-bind` 仅暴露授权文件，邻近文件与 `$HOME/.ssh` 返回 `ENOENT`，外发失败（`exfilHits=0`）；`unshare -rn` 因 Ubuntu AppArmor 限制返回 `EPERM` | 仅提供进程/文件系统/网络隔离原语，单独使用无法去掉代理 CLI 内置工具或控制模型输出上限 | 内核/AppArmor `userns` 策略变更 |

**当前节点判定**：用户主动审查与 `/ask` 会诊保留宿主 HOME 与 PATH 供本机 CLI 登录使用，平台不传通用凭据变量（`buildReviewSpawnEnv`），显式抑制用户 `config.toml` 中登记的 MCP Server，并按真实认证模式识别计费池（未正验证订阅/免费池时默认视为 `api`）。

### 回退

暂停派发，等待审查结束并停止 Hub。备份任务数据及 Git 引用，确认首次挂载的待初始化工作树已按需完成初始化。同步回退 Hub 与 Web。旧版无法识别覆盖程度或缺少 `snapshot` 的审查输入，按当前工作区重新发起 `/review` 即可。

## 6. M5 白名单委派已弃用（由 `/ask` 会诊与原生子代理替代）

早期 M5 实验性白名单文件委派（8 文件 / 32 KiB 固定文本 `mangosteen_delegate` / `TextOnlyBackend` 通道）因缺乏经实测通过的零工具只读后端且探索受限，现已正式弃用并移除主动派发路径，统一由以下能力替代：

- **跨模型只读会诊（`/ask`）**：直接在任务 Worktree 持 `"read"` 锁运行完整只读探索（支持 `rg`、读文件与 `git diff`），独立于主程 `providerSessions`、`activeRun` 与默认模型，返回可一键采纳的「跨模型会诊」卡片。
- **原生子代理折叠视图**：Codex 与 ACP 驱动原生子代理调用在对话流内自动折叠展示与聚合，不另设额外委派协议层。

### 保留的可靠性基建与历史数据兼容（`schemaVersion: 7`）

- **保留基建**：`withTaskDrainLock`（关闭/删除排空屏障）、`recycleIdleCleanWorktrees`（闲置零改动回收）、真实认证计费识别（`detectedBillingMode` / `resolveQuotaPool`）、Codex 用户 MCP 抑制、`buildReviewSpawnEnv`、`visibleReviewPath`、`ReviewReport.evidence` / `selectReview`、`ProviderSessionCursor.reuseKey` 与 `trimTaskMessages`（保留首条原始用户请求）。
- **磁盘兼容**：`TaskMessage.delegation?` 类型定义与 `validateTaskMessage` 校验完整保留，历史持久化任务无需迁移即可正常读取；Web 端对历史 `msg.delegation` 记录渲染只读归档卡片；`remote_reader.ts`、`selectReview`、`context_brief.ts` 与主程重放路径继续过滤 `!m.delegation`；重启恢复（`recoverOrphanedRuns`）若发现遗留的 `running` 态委派记录，统一标为 `failed` + `needsVerification: true`。
