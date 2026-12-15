[English](README.md) | **简体中文**

# Mangosteen — 本地优先的智能体开发环境 ADE（v7.0）

单机、常驻运行、Agent 无关的**对话驱动异步多 Worktree 指挥台（Conversational Async Worktree Control Plane）**。帮助开发者在一个极简三栏 Web 工作台内，并行统筹**多个本地 Git 项目**与**多份 Coding Agent CLI 算力（Codex、QoderCN、OpenCode、AGY、OMP）**。

告别满屏终端窗口和重型工单状态机：每个 **Task** 默认独占 1 个隔离 **Git Worktree** + 1 条统一**主对话流** + 可选 `plan.md` + 透明 Checks 信号与异构代码审查，随时查看 Diff、批注修复并一键合入主干或提交 GitHub / Gitee PR。

仓库：[Jackie733/mangosteen](https://github.com/Jackie733/mangosteen)

---

## 核心特性（v7.0）

1. **L1 对话驱动指挥台（零表单异步并行）**
   - 左侧栏一键 `+` 即开新任务并自动分配独立 Git Worktree（`task/<id>`），支持 `.worktreeinclude`、`copyFiles` 与 `setupScript`。
   - 默认 `Auto` 模式自然衔接探讨与写码；按 `Shift+Tab` 或输入 `/plan` 进入源码只读的 `Plan` 模式调研并产出 `plan.md`（支持划词引用到输入框）。
   - 统一跨引擎核心指令（`/plan` `/review` `/check` `/compact`）、自动扫描仓库/用户级 `SKILL.md`、`@` Worktree 文件搜索、>32 KB 大粘贴自动转附件，以及运行中 **Queue 排队**与 **Steer 实时插话**（`Cmd/Ctrl+Enter`）。

2. **多 CLI 算力统筹与跨引擎无缝接力**
   - 自动探测本机 `codex`、`qodercn`、`opencode`、`agy`、`omp` 与模型目录，支持全局模型可见性管理、模型收藏以及按项目记忆最近使用模型。
   - **同订阅池并发提醒**：Composer 模型选择器实时标注各订阅池当前并发运行数，多任务并行时方便错峰分流、降低限流与排队耗时。
   - **双层会话交接**：同引擎优先复用 CLI 原生会话；跨引擎切换或失败重试时自动合成有界 `handoff.md`，上下文不中断。

3. **Worktree 4 级安全回收 + 多任务冲突雷达**
   - **交付即刻清理**（并自动快进无改动的兄弟 Worktree）、**关闭/删除净脏分流保护**、**空闲零改动自动回收**（默认 24h，续聊自动无缝重建）、以及 **WIP 检查点与一键回滚**。
   - **多 Worktree 冲突雷达**：自动检测同项目多个活跃并行任务之间重叠修改的文件，在左侧任务行与右侧 Diff 面板给出温和预警，提前规避合并冲突。

4. **分层透明 Checks 与全局检查并发队列**
   - 项目 Checks 与异构 Review 只提供客观的绿 / 红 / 过期 / 跳过信号，绝不阻断开发者自主交付。
   - 支持 **L1 快速自动检查**（`runOnAutoCheck: true`）与 **L2 交付前重型回归**（`runOnAutoCheck: false`）分层、可选 **`matchPaths` 路径触发规则**（未改动对应路径自动跳过），并内置 **Hub 级全局 Check 并发队列**（默认 `MANGOSTEEN_CHECK_CONCURRENCY=1`），彻底避免多 Worktree 同时跑测试/Chromium 打爆本机算力。
   - 支持最多 2 轮**有界自愈**（第 2 轮自动新会话破局），以及带动态端口分配与空闲回收的一键**沙箱预览**。

5. **低摩擦代码审查与一键交付**
   - **Diff 行内批注一键修复**：在右侧 Diff 视图任意代码行直接添加审查批注，支持跨文件汇总后「放入输入框」或「一键让主程修复」。
   - **按需异构代码审查**：手动指定任意审查模型运行 `/review`，结构化 Findings 直接回插对话流，每条均支持一键让主程修复。
   - **一键交付**：本地 Squash 合入主干、创建/同步 GitHub 或 Gitee PR、同步最新主干与 WIP 回滚。

6. **Anywhere ADE：常驻 Hub、局域网鉴权与精准推送**
   - 以用户级后台服务常驻运行（`mgs open` / `mgs start`，默认 `127.0.0.1:4318`），支持显式开启带密码鉴权的局域网访问（`mgs service install --host 0.0.0.0`）。
   - **精准人工介入通知闭环**：支持浏览器后台桌面通知 + 远端 **Webhook 推送**（自动兼容飞书 / 钉钉 / 企业微信 / Slack / Discord / 通用 JSON，附带直达任务链接 `/?project=...&task=...`），仅在提问确认、自愈耗尽/失败、审查阻塞或检查通过待交付时推送。

---

## 快速上手

### 1. 用户级服务部署（推荐）

准备 Git、当前稳定版 Bun 与固定位置的源码目录，在仓库根目录执行：

```sh
bun run deploy
mgs open
```

macOS 使用 LaunchAgent，Linux/WSL2 使用 systemd 用户服务（默认监听 `127.0.0.1:4318`，直接复用当前用户的 Agent CLI 与认证状态）。打开 Web 后直接在左侧栏添加本地 Git 项目即可，随时可运行 `mgs status` 或 `mgs check` 验证服务健康状态。

需要从局域网或 Tailscale 其他设备（含手机/平板）访问时：

```sh
mgs service install --host 0.0.0.0
```

首次非 loopback 安装会自动生成并在终端打印访问密码（密码以 scrypt 哈希保存在 `~/.mangosteen-hub/auth.json`，权限 `0600`）；后续如需重置密码再运行 `mgs service password`。

### 2. 本地前台开发

```sh
bun install
bun run dev
```

`bun run dev` 会开启 `MANGOSTEEN_DEV_WEB=1` 并在 `127.0.0.1:4318` 前台启动多项目 Hub。注意：不要在同一套安装上同时运行前台 Hub 与托管后台服务。

#### 飞书私聊接入

在飞书企业自建应用中启用机器人，授权接收私聊消息（`im:message.p2p_msg:readonly`）和以应用身份发送消息（`im:message:send_as_bot`）；如需下载用户发送的图片/文件附件，还需开通 `im:message:readonly`（或 `im:message`）；如需更新卡片消息或后续由机器人上传资源，可一并开通 `im:message:update`、`im:resource`。事件订阅选择长连接并添加 `im.message.receive_v1`（及自定义菜单事件 `application.bot.menu_v6`），回调配置选择长连接并添加 `card.action.trigger`，发布应用版本。飞书要求本地客户端在线才能保存长连接配置。 [飞书长连接配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

在 Web UI「全局设置 → 消息渠道」中填写 App ID、App Secret、允许操作的用户 `open_id` 及新对话默认工作空间，打开开关并保存，Hub 会立即连接，不需要重启。界面会实时显示连接状态，连接后可以发送测试消息。App Secret 只保存在本机的 `~/.mangosteen-hub/secrets/feishu_app_secret`（权限 `0600`），不写入 `hub.json`，接口不回显，也不会传给 Agent 子进程。此前使用同一个飞书应用的测试监听器应先退出。

也可以改用下面三个环境变量。设置后以环境变量为准，界面变为只读。

| 变量 | 值 |
| --- | --- |
| `MANGOSTEEN_FEISHU_APP_ID` | 企业自建应用的 App ID |
| `MANGOSTEEN_FEISHU_APP_SECRET_FILE` | 存有 App Secret 的本地文件路径。将文件放在仓库外，权限设为 `0600` |
| `MANGOSTEEN_FEISHU_OPEN_ID` | 允许操作 MGS 的飞书用户 `open_id`，由同一个应用获取 |

私聊采用「当前任务」模型，支持交互式卡片、自定义菜单和图片/文件附件：

- 直接发消息（文本、图片、文件或图文混排）会继续当前任务。没有当前任务时，会在默认工作空间（或通过 `/projects` 卡片选定的项目）新建任务并设为当前任务。
- 引用机器人的**任务关联消息或卡片**（如确认、回复、状态、AI 提问、提醒卡片）回复，会发给该消息所属的任务并切换为当前任务；`/tasks`、`/projects` 列表卡片不绑定单个任务，无法通过引用回复路由，请直接点击卡片按钮或发送 `/use 编号`。
- `/new [项目] [需求]`、`/tasks`、`/use 编号`、`/where`、`/end`、`/status`、`/stop`、`/model [编号|名称|auto]`、`/projects`、`/help` 均支持指令输入；飞书自定义菜单（`application.bot.menu_v6`）仅支持无参数命令（如 `new`、`tasks`、`where`、`stop`、`model`、`projects`、`help`），带参数的操作请手动输入或点击卡片按钮。`/tasks`、`/projects`、`/where`、`/model` 和 AI 提问会以交互式卡片展示，可直接点按钮切换任务、切换模型与思考深度、选定新建项目、停止运行或提交确认选项。
- 从飞书发起或在飞书切换过的任务，每轮运行结果都会发回飞书。所有任务的 AI 提问、需人工介入、审查阻塞、待交付及 PR 提醒也会推送。

当前任务、编号、消息与任务的对应关系保存在 Hub 目录的 `channels/feishu.json`，Hub 重启后仍可直接续聊或引用旧消息。

### 3. 类型检查与测试

```sh
bun run typecheck          # 严格 tsc --noEmit
bun run test:fast          # 隔离无浏览器快速回归
bun run test:browser:smoke # 极速 Chromium 打包与三栏冒烟测试
bun run test:browser       # 并行 Chromium 浏览器 E2E 测试
bun run test               # 完整隔离回归
```

---

## 架构与文档导航

| 文档 | 说明 |
| :--- | :--- |
| [English README](README.md) | 英文说明与快速上手 |
| [docs/DESIGN.md](docs/DESIGN.md) | v7 权威产品定位、三栏架构与核心设计规范 |
| [docs/FLOW.md](docs/FLOW.md) | L1 执行闭环、Checks 分层/全局队列与 Worktree 4 级回收 |
| [docs/DOMAIN_CONTRACT.md](docs/DOMAIN_CONTRACT.md) | Schema v7 磁盘目录结构与核心领域不变量 |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | macOS/Linux/WSL2 服务托管、局域网访问、升级与恢复指南 |
| [docs/APPROVAL_BROKER.md](docs/APPROVAL_BROKER.md) | Plan/Review 只读模式的工具层权限边界说明 |

---

## 运行与安全边界

- **本地数据策略**：业务状态落在各仓库 `.mangosteen/`（默认通过 `.git/info/exclude` 保持仓库干净）；全局项目列表、隔离 Worktree、暂存附件与统计数据存于 `~/.mangosteen-hub/`。
- **可控子进程**：每个外部 CLI 子进程独立成进程组（`-pgid`），支持一键彻底终止无残留孤儿进程。
- **Git 安全底线**：合入主干前强制校验主仓无脏改动、冲突自动中止回退、严禁路径穿越与越界符号链接，非强制模式绝不静默丢弃含未合并改动的 Worktree。
