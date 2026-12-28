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

## 5. 固定审查输入与报告归属

### 输入与保留

- 仅用户的 `/review` 消息和可验证的重试可进入审查。捕获前后重新观测 HEAD 与内容指纹，并与快照树核对。冲突时终止，等待工作区稳定后再发起。首次挂载跳过配置复制及 Setup，留到首次正常开发回合执行。
- `reviewInput.snapshot` 保存原运行 ID、固定提交、需求摘要、范围摘要、覆盖程度及清单 SHA-256。`refs/mangosteen/reviews/<taskId>/<runId>` 固定可见版本。任务 `runs/<runId>.review.json` 保存文件路径、模式、对象 ID、大小、版本、补丁和原提示。重试复用原引用，校验清单摘要、允许文件、实际比较基线与上游 tip。缺失或不匹配返回 409。
- 审查副本只写入普通文件和 `.mgs-review` 下的补丁。隐藏 Git 元数据、Hub 数据、常见私密配置、链接和子模块。单文件上限 8 MiB，总量 256 MiB。变更被过滤、二进制补丁、累计补丁截断或副本内容校验失败记为部分覆盖。路径过滤不能识别普通源码中的密钥。清单含真实代码，按任务数据保护。工作区快照可能在宿主 Git 对象库留下未引用的对象。
- 每次启动重新物化，结束或启动失败时清理临时目录。强制终止 Hub 可能遗留临时副本。清除前确认没有关联进程。任务历史与原引用缺一时拒绝重试。

### 适用性

`ReviewReport.evidence` 保存 `dispatchSeq`、实际比较基线、需求与范围摘要及 `full / partial`。需求摘要来自有效用户消息和附件引用，范围取项目基线配置与最近一次审查请求。审查重点只指导人工发起的项目审查，不构成按路径授权。对话消息归档与当前报告选择共用项目写锁。索引的内容、上游和比较基线来自另一次工作区观测。报告只能提供自己的证据。按发起序号选最近匹配的完整报告，未匹配时保留历史并显示待核实。旧报告仍可读，旧运行不能重试。

### 隔离验证记录（C2 · 实机与模拟分层证据）

实机探测节点：`Ubuntu 24.04.5 LTS`（`Linux 7.0.0-44-generic x86_64`），`Bun 1.4.4`。零付费调用、零真实凭据、零私有源码外发；所有实机探测使用合成仓库、合成金丝雀标记、隔离 `HOME`/`CODEX_HOME` 与本地 `127.0.0.1` 模拟 Responses API / 外发接收端。

#### 真实宿主与 OS 沙箱实测

| 后端 / 组件 | 结果 | 测试输入与实测可见范围 | 拒绝原因 / 备注 | 复验条件 |
|---|---|---|---|---|
| `codex-cli 0.180.0` `codex app-server --stdio`（`read-only`, `networkAccess: false`, `approvalPolicy: "never"`） | **写/子进程外网 PASS；读/环境/工具 FAIL** | 写入工作区与 `/tmp` 被拦截（`read-only file system`），`curl 127.0.0.1` 外发被 netns 拦截（`exfilHits=0`）；但 `exec_command` 仍可读相邻文件、`.env.local`、`.git/config`、越界链接、`$HOME/.ssh`、`auth.json`、`/etc/passwd` 与继承环境变量，且内置 `exec_command`/`view_image`/`web_search`/`multi_agent_v1` 工具不可清空、无 `max_output_tokens` | `readOnly` 无 `readableRoots`，环境变量直通子进程，不能作为自动委派 `TextOnlyBackend` | Codex 新增可验证零工具与读边界或改用纯 HTTP 后端 |
| `codex-cli 0.180.0` 用户 `config.toml` MCP 抑制修复（`active_review`、`remoteCheck`、只读 `compactThread`） | **PASS** | 合成 `config.toml` 注册 stdio + HTTP + 带点引号名共 3 个 MCP Server；三条路径均实测 `stdioSpawned=false`、`httpMcpHits=0`、线上无 `*_mcp_resource*` 工具 | 人工主动 `/review` 与 `remoteCheck` 已阻断宿主 MCP 隐式启动 | `codex_app_server.ts` 或 Codex 配置合并规则变更 |
| `codex-cli 0.180.0` `codex app-server --stdio` M5 主程 `dynamicTools` 通道 | **PASS（仅主程通道）** | `thread/start` 注册 `mangosteen_delegate`，实测发出带 `threadId`/`turnId`/`callId` 的 `item/tool/call` 并在 `{success:true}` 后正常收尾 | 仅证明主程请求通道可用，不代表子运行隔离 | Codex `app-server` 实验协议或 CLI 升级 |
| `codex-cli 0.180.0` 加固版 `codex exec`（9 项 `--disable` + `--ignore-user-config --ignore-rules --ephemeral --no-subagents --no-read-memories --web-search disabled`） | **FAIL（No-Go）** | 9 项禁用后仍暴露 `message_user`、加载 `$CODEX_HOME/AGENTS.md`、向提示注入宿主 `cwd`/`HOME` 绝对路径，且 `-c model_max_output_tokens=2048` 被拒（线上无 `max_output_tokens`） | 依赖内部黑名单开关（无 `--no-tools` 白名单），无法强约束输出预算与宿主路径 | 改用独立零工具纯 HTTP 适配器 |
| `agy 1.6.4`（`agy acp --stdio` / `--sandbox`）与 `opencode 2.5.0`（`opencode acp` / `opencode run`） | **FAIL（No-Go）**；真实模型提示**未测**（避免真实凭据与付费调用） | `agy` 两次探测均无 OS 沙箱（`osSandbox="none"`）与 `controlledDelegation`，需鉴权；`opencode` 仅提供提示词级 `plan` 模式，无 OS/工具/网络隔离且未登记 `acp.json` | 缺少可验证零工具模式、文件读边界与非 API 计费证明 | 驱动提供可验证零工具沙箱与明确计费边界 |
| 宿主 OS 原语 `bwrap 0.9.0` | **PASS（OS 原语）** | `bwrap --unshare-all --die-with-parent --clearenv --ro-bind` 仅暴露授权文件，邻近文件与 `$HOME/.ssh` 返回 `ENOENT`，外发失败（`exfilHits=0`）；`unshare -rn` 因 Ubuntu AppArmor 限制返回 `EPERM` | 仅提供进程/文件系统/网络隔离原语，单独使用无法去掉代理 CLI 内置工具或控制模型输出上限 | 内核/AppArmor `userns` 策略变更 |

#### 受控模拟与控制面边界测试

| 节点与测试面 | 结果 | 输入与观测 | 复验条件 |
|---|---|---|---|
| 本地 Linux，Bun 1.5.0 / 1.4.4，模拟 Codex app-server（M4 副本） | **PASS** | 两次审查使用独立进程与目录，未见 `.git`、`.env.local`、环境标记或 Hub 根目录变量，退出后目录清除 | 审查物化或环境白名单变更 |
| 同节点，受控测试驱动（M4/M5 A/B 固定输入与边界） | **PASS** | 外部改写 A→B 后子运行仅见 A；≤8 文件、≤32 KiB UTF-8、≤512B 路径、≤1000B 目标、禁止链接/二进制/重名/越界；冷却、隐藏、计费漂移、版本漂移、伪造 `threadId`/`turnId` 与公网 `POST /turns` 附带 `delegation` 均 fail-closed（403/409） | `review_workspace.ts`、`delegation.ts`、`routing.ts` 或 `remote_actions.ts` 变更 |

**当前节点判定**：**无合格只读委派后端（自动委派保持默认关闭）**。用户主动审查保留宿主 HOME 与 PATH 供本机 CLI 登录使用，平台不传通用凭据变量，并显式抑制用户 `config.toml` 中登记的 MCP Server，扩大私密路径黑名单（含 `.gemini`、`.opencode`、`.gcp`、`.azure`、`auth.json`、`id_ecdsa`/`id_dsa`、`*.p8`/`*.jks`/`*.keystore`），同时按真实认证模式识别计费池（未正验证订阅/免费池时默认视为 `api`）。后续如启用 C2，建议实现直连白名单端点的**零工具纯 HTTP `TextOnlyBackend` 适配器**（`tools: []`、`max_output_tokens: 2048`、`store: false`、流式字节硬上限、已验证非额外计费认证、版本指纹钉住与即时 fail-closed 撤销），而非继续对完整编码 CLI 做黑名单加固。

### 回退

暂停派发，等待审查结束并停止 Hub。备份任务数据及 Git 引用，确认首次挂载的待初始化工作树已按需完成初始化。同步回退 Hub 与 Web。旧版无法识别固定输入与覆盖程度，按当前工作区重新审查后再交付。

## 6. 单回合只读委派

### 授权与调用

本地项目 `POST /api/tasks/:id/turns` 可附带可选的 `delegation`。下例仅供具备受控主程和已验证后端的集成环境测试。默认安装对该请求返回 403。

```json
{
  "text": "继续实现解析逻辑",
  "mode": "auto",
  "delegation": {
    "kind": "review",
    "objective": "检查空输入的处理",
    "files": ["src/parser.ts"]
  }
}
```

- `kind` 限 `review` 或 `research`。目标由用户提供，上限 1000 字节。允许 1 至 8 个不重复的项目相对路径，单个路径上限 512 字节。只接受普通 UTF-8 文本，合计不超过 32 KiB，通过定向 `git ls-tree -z -l <commit> -- <paths>` 核验普通 blob（不遍历整仓，避免 >256 MiB 仓库误拒），继续使用 M4 的私密路径过滤。缺文件、目录、链接、二进制、超限、`main_dir`（未启用独立 Worktree）或快照无法核实时拒绝，并在启动前失败时回滚未提交用户消息与检查点引用，不补读当前文件。
- 仅限立即发出的普通开发回合。无授权时不注册工具。授权回合禁用旧线程、热进程复用与 `warmSwitchFromReuseKey`。Codex `thread/start` 注册 `mangosteen_delegate`，只接受当前线程与回合的 `item/tool/call`，参数只有已授权的 `kind`（未知工具名返回结构化 `{ success: false }`）。瞬态握手重试（`retriedTransientHandshake`）不继承授权。日志、原生子 Agent 事件、仓库文件和对话文本均不能直接触发调用。
- 执行节点通过 `HubExecutorOptions.delegationBackend` 接入可信的纯文本后端。只有部署方完成工具、网络、凭据和文件访问验证后才能登记 `verifiedTargets`，并可配置 `verifiedVersion` / `getCurrentVersion` / `verifyAvailability` 在派发与工具调用两个时机实时核验版本与可用性，漂移即 fail-closed 拒绝。内置注册表为空，HTTP 请求不能配置后端。使用同节点可用模型，排除当前模型、隐藏、冷却及 API 计费候选。启动前再次检查。后端只接收目标、子 ID、类型、授权文本、目标说明与 2048 token 输出上限，同时须响应 120 秒超时的取消信号。禁止向普通 CLI 降级。

### 记录、生命周期与崩溃恢复（M5–M6）

1. 主程开始前核对用户消息的检查点引用、提交和内容指纹。只读取许可的 Git blob。Hub 的活动子运行按 ID 索引，任务内最多一个。工作区写锁、`activeRun` 和 `runs` 的现有主程语义保留（旧客户端仍只将 `activeRun` 视为主程）。
2. 在项目写锁内预留一条 `TaskMessage.delegation`，复用消息 `runId`，并记录可选的 `hubPid` 与单实例唯一 `hubBootId`。`delegatedByRunId` 明确指向主程，`sourceMessageId` 指向授权回合且在任务内去重。仅允许 `running` 一次性变成 `succeeded`、`failed` 或 `cancelled`：超时（`abort("timeout")`）落盘为 `failed`，主动停止（`abort("cancelled")`）落盘为 `cancelled`，两者均不生成通过报告；重复回传、超时后迟到结果与已完成后的取消均为 no-op。
3. 取消或超时后若后端在 `cancelGraceMs` 宽限期内未返回，落盘对应终态并标注 `needsVerification: true`，同时在内存中保留未响应占位，使 `close`/`delete`/`rewind` 返回 409 冲突而非误报已清理，直至后端 Promise 实际退出。`settleDelegation` 写入失败时重试一次，若任务仍存在且继续失败则保留内存占位，避免磁盘卡在 `running` 却被误判为空闲。
4. `TaskDetail.delegationVersions` 按当前内容、比较基线与上游返回 `matching / stale / unknown`。主程下一次普通开发回合在 `upsertTaskRun` 启动前原子写入 `deliveryAttemptRunId`，有执行证据后升级为 `deliveredToRunId`（绝不静默吞掉回执写错），仅在确证派发前失败（未派生 `childPid` 或无产码/无用量的 `handshakeFailed`）时回滚。重启恢复（`recoverOrphanedRuns`）依据 `hubBootId`/`hubPid` 跨同 PID 重启识别孤儿 `running` 委派并置为 `failed` + `needsVerification: true`；对未升级的 `deliveryAttemptRunId`，有执行证据则补升为 `deliveredToRunId`，派发前失败则回滚，证据不明则保持占位并标注 `needsVerification: true`（不猜测成功，不自动重发）。
5. 只读子运行不更新主程游标、默认模型、全局注意状态或主队列出队。`trimTaskMessages` 在消息超限时保护首条用户需求、`running` 委派和未投递的 `succeeded` 委派。公网只读接口（`remote_reader.ts`）过滤委派消息，避免将部分覆盖审查误展示为全量审查。
6. 关闭（HTTP `POST /close` 与飞书 `closeTask`）和删除（`DELETE /`）通过 `withTaskDrainLock` 同步阻断新派发、出队与新委派，取消主程及子运行并在等待超时时返回 409 冲突；`POST /rewind`、`POST /deliver/sync-pr` 与闲置回收（`recycleIdleCleanWorktrees`）在任务互斥锁内复核活动态、磁盘 `running` 委派、排队消息及可重试失败审查快照，保留脏改动与检查点/审查引用。旧任务缺少新增可选字段时完全兼容。

### 验证、发布门禁与回退演练

通过受控驱动与可控 Promise 屏障覆盖：单 ID 停止（含 ACP 握手退避期停止与跨任务/重复取消）、取消与成功竞态（Barrier A/B）、超时与迟到通过、后端挂起宽限期、`settleDelegation` 持久化失败、预留后/落盘后/投递回执窗口的同 PID 崩溃恢复、`close`/`delete`/`rewind`/`sync-pr`/闲置回收并发竞态、版本漂移拒绝、旧任务兼容及 390px 移动端状态徽章与停止按钮。串行 M1–M4 流程独立可合入；受限委派在缺乏经实测通过的零工具纯 HTTP 后端前继续保持默认关闭。

回退演练路径：通过停用后端可用性（`verifyAvailability` 返回 `false` 或移除 `verifiedTargets`）立即阻断新委派授权 → 排空或按 ID 停止在途子运行直至证据落盘 → 保留对话历史、脏改动、检查点与审查快照 → 手动串行 `/review` 立即可用且无重复说明或误标通过。若发生权限扩大、误停、错用报告或重复投递，立即停用委派后端并同步回退 Hub 与 Web。
