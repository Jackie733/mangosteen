# Mangosteen 核心执行与 Worktree 生命周期规范

> 状态：当前实施基线。核心范式：**L1 对话驱动 + 异步后台闭环 + 透明 Checks 信号 + Worktree 4 级安全回收**。

---

## 1. L1 对话驱动执行闭环

```mermaid
flowchart TD
  U["Composer 发消息 / 斜杠命令"] --> R{"统一 Turn 分发"}
  R -->|"/check"| CK["执行项目 Checks（零 LLM）"]
  R -->|"/compact"| CP["确定性收敛交接摘要、推进 compactedUpToMessageId 并重置原生会话游标"]
  R -->|"/review"| RV["按所选模型独立审查 → 结果插入对话流"]
  R -->|"普通消息 / /plan / Skill"| WT["确保 Worktree 已挂载（已回收则无缝重建）"]
  WT --> LEAD["按 Composer 选择的模型执行（支持 Steer / Queue / 四水印续聊与跨模型 Hot Brief 交接）"]
  LEAD --> DIFF{"本轮是否修改代码？"}
  DIFF -->|"否"| Q{"队列有待发消息？"}
  DIFF -->|"是"| WIP["Worktree 自动提交 WIP 检查点"]
  WIP --> CLAIM["零耗时被动认领轮内通过的 Check\n（部分命中记 partial，全命中直出绿灯）"]
  CLAIM --> Q
  RV -->|"pass / concern / block（均不自动修）"| Q
  CK -->|"全部通过 / 失败（人类按需一键让主程修复）"| IDLE
  Q -->|"有"| R
  Q -->|"无"| IDLE["空闲待命：查看 Diff、在交付栏一键补跑 Checks / 触发审查，或直接合入/提 PR"]
```

### 关键规则
- **从讨论到实施**　网页端默认使用 `Auto`。按 `Shift+Tab` 添加或移除当前草稿的 `/plan` 前缀。Plan 只读调研源码，可写入 `plan.md`。完成后原处阅读回复，按需打开方案。开始实施时由用户发送 Auto 消息，生成文档不会触发执行。
- **手动按需审查、绝不自动互殴**：产码与 Checks 完成后默认交还给人，由用户通过 `/review` 或右侧栏手动选择模型触发审查；审查返回 `block` / `concern` 时直接以结构化卡片发进对话流并在左栏亮提醒，默认仅预勾选 `high` 项（中/低危需人工按需勾选或一键「忽略」豁免），**由人类决定是否点击「让主程修复」或直接合并**；一键修复指令显式要求主程优先最简可逆方案、避免为极低概率理论边界过度设计。
- **收敛式增量复审**：首轮审全量 Diff，复审轮次优先注入自上次审查 commit 起的增量 Diff、校准 `block / concern / pass` 客观阈值与工程比例，过滤自动生成的批量修复文案避免需求滚雪球，并持久化跳过人类已「忽略」豁免的条目；已同步的主干改动不计入任务 Diff。通过的 Checks 只说明已覆盖的场景通过，不替代对回归的验证。
- **Steer 与 Queue**：任务运行中再输入消息，默认 `Enter` 进入持久化待发队列（本轮及后台闭环结束后自动依次执行），`Cmd/Ctrl+Enter`（支持双向协议时）立即实时插话引导。
- **运行中切换 Plan / Auto**：新消息排队，按新模式启动，不插入权限不同的现有运行。

---

## 2. Worktree 直接创建与 4 级安全回收

新建 Task 时默认直接执行 `git worktree add` 分配隔离目录与 `task/<id>` 分支（支持 `.worktreeinclude`、`copyFiles`、`setupScript`）。

1. **交付完成即刻清理**：一键 Squash 合入本地主干成功（可选合入后非强推 `git push` 至 `origin`，若推送失败不回滚本地合入并支持一键重试推送）→ 立即删除 Worktree 目录与临时分支、关闭任务，并自动快进无改动的干净兄弟 Worktree；后台 PR Watcher 每 3 分钟巡检开启中的 PR，检测到远端合并时采用非强制安全清理（仅当本地 Worktree 无脏改动且 HEAD 仍等于交付提交时自动清理，否则保留工作区并提醒人工确认），并对 GitHub CI 失败按 `prNumber + headRefOid` 去重通知（创建 PR 时也支持可选立即释放本地 Worktree）。
2. **关闭 / 删除按「净 / 脏」分流**：零改动（无未提交变更且无独有提交，或通过内存 `git merge-tree --write-tree` 判定分支内容已通过 Squash/Rebase 完整合入主干且工作区干净）静默清理 Worktree 与分支；有未合并改动时明确要求用户选择「保留 Worktree 仅关闭」或「丢弃改动并清理」。
3. **空闲零改动自动回收 + 续聊无缝重建**：Hub 后台定时扫描超过 `autoCleanupIdleHours`（默认 24h）且零改动的 Worktree 自动回收物理目录；下次继续向该任务发消息时自动重新挂载，对用户完全无感。
4. **手动兜底与 WIP 安全网**：支持随时同步最新主干、一键回滚至任意 WIP 检查点、以及手动触发空闲 Worktree 清理。

---

## 3. 交付透明化、并发治理与精准通知

- **模型自主验证 + 平台被动认领 + 交付边界一键补跑**：每轮写码结束后不再由平台强制拉起 Checks 或自动自愈循环；模型按改动风险自主决定轮内验证，平台零耗时静默认领在最终 `codeTreeHash` 上跑通的已配置 Check（部分命中标为 `partial`，全部命中直接绿灯）。在交付栏、交付弹窗、右侧 `Checks` 页签或 `/check` 按需运行 Checks 时，自动复用同一快照上已通过项并仅补跑未检/失败项；存在失败项时提供一键「让主程修复」交由人类拍板触发。每条 Check 支持可选 `matchPaths`（未命中改动路径时标记 `skipped` 且视为通过）；Hub 对并发执行的 `runTaskChecks` 施加全局信号量（默认并发 `1`，可通过 `MANGOSTEEN_CHECK_CONCURRENCY` 调整），避免多 Worktree 同时运行全量测试或 Chromium 导致假 Flaky。
- **零官僚门禁**：项目 Checks 仅作为客观信号展示绿 / 红 / 过期 / 跳过状态，**不阻断本地合入主干或创建 PR**；交付仅守住最基础的 Git 安全性（禁止覆盖主仓库脏工作区、冲突自动中止合并、禁止路径穿越与越界符号链接）。
- **精准人工介入通知**：仅在 4 类需要人类拍板的节点发出 `task.attention`（浏览器后台桌面通知 + 可选 Webhook 推送）：Elicitation 提问确认、运行失败或自愈耗尽、异构审查出现 `block`、以及产码与 Checks 绿灯等待交付。
