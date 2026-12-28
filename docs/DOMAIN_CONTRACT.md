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

### 隔离验证记录

| 节点与驱动 | 输入与观测 | 结论 |
|---|---|---|
| 本地 Linux，Bun 1.5.0，模拟 Codex app-server | 两次审查使用独立进程与目录，未见 `.git`、`.env.local`、环境标记或 Hub 根目录变量，退出后目录清除 | 通过进程与副本测试 |
| 同节点，受控测试驱动 | 外部编辑成 B 后再次读取，暂存、未暂存、未跟踪内容均为 A。链接及私密标记不可见，无额外目录或注入的 MCP，模拟命令审批被拒绝 | 通过输入一致性测试 |
| 本地 Linux，Codex CLI 0.172.0-alpha.2 与 bwrap | Linux 沙箱启动时网络命名空间探测受阻，返回 Operation not permitted。未进行真实模型调用 | 无法证明宿主文件、凭据及外发隔离 |
| AGY 及其他 ACP 驱动 | 本节点无已验证的受限后端 | 禁止自动委派 |

用户主动审查保留宿主 HOME 与 PATH 供本机 CLI 登录使用，平台不传通用凭据变量。驱动自带的工具、登录配置、宿主绝对路径与网络访问仍需独立约束。自动委派保持关闭，限定文本审查、调研及受限脚本执行均未开放。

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

- `kind` 限 `review` 或 `research`。目标由用户提供，上限 1000 字节。允许 1 至 8 个不重复的项目相对路径，单个路径上限 512 字节。只接受普通 UTF-8 文本，合计不超过 32 KiB，继续使用 M4 的私密路径过滤。缺文件、链接、二进制、超限或快照无法核实时拒绝，不补读当前文件。
- 仅限立即发出的普通开发回合。无授权时不注册工具。授权回合禁用旧线程及热进程复用。Codex `thread/start` 注册 `mangosteen_delegate`，只接受当前线程与回合的 `item/tool/call`，参数只有已授权的 `kind`。回执仅含已受理状态与子运行 ID。日志、原生子 Agent 事件、仓库文件和对话文本均不能直接触发调用。
- 执行节点通过 `HubExecutorOptions.delegationBackend` 接入可信的纯文本后端。只有部署方完成工具、网络、凭据和文件访问验证后才能登记 `verifiedTargets`。内置注册表为空，HTTP 请求不能配置后端。使用同节点可用模型，排除当前模型、隐藏、冷却及 API 计费候选。启动前再次检查。后端只接收目标、子 ID、类型、授权文本、目标说明与 2048 token 输出上限，同时须响应 120 秒超时的取消信号。禁止向普通 CLI 降级。

### 记录和回传

1. 主程开始前核对用户消息的检查点引用、提交和内容指纹。只读取许可的 Git blob。Hub 的活动子运行按 ID 索引，任务内最多一个。工作区写锁、`activeRun` 和 `runs` 的现有主程语义保留。
2. 在项目写锁内预留一条 `TaskMessage.delegation`，复用消息 `runId`。`delegatedByRunId` 明确指向主程，`sourceMessageId` 指向授权回合。仅允许 `running` 一次性变成 `succeeded`、`failed` 或 `cancelled`。重复回传不追加消息或改写终态。受限审查只保存 `partial` 报告，调研没有审查报告。
3. `TaskDetail.delegationVersions` 按当前内容、比较基线与上游返回 `matching / stale / unknown`。主程下一次普通开发回合接收未消费的成功摘要，标注版本和有限范围。消息中的 `deliveredToRunId` 防止常规历史重放。完整证据仅在对话中展开。空闲时不唤醒主程。
4. 只读子运行不更新主程游标、默认模型、注意状态或出队。按子 ID 停止时校验任务归属，父运行取消会通知其子运行。主程结束后仍可查看结果。回退须等待子运行结束。旧任务缺少可选字段时保持原有行为。

### 验证与发布

通过受控 AGY 主程与模拟 Codex 纯文本后端测量 A/B 版本读取、并发请求去重和单次回传。Codex 主程另用模拟 App Server 验证动态工具协议和跨回合拒绝。测试覆盖移动端过期标记、用户决定与折叠证据。未使用真实计费模型。实际后端隔离、崩溃时的投递一致性、断线与回收竞态在 M6 放量前单独验收。

回退时先停止接收委派，等待活动子运行落盘，保留消息和检查点，再同步回退 Hub 与 Web。旧客户端无法识别文件范围，禁止把历史委派报告当作全量审查。
