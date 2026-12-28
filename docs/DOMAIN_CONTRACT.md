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
