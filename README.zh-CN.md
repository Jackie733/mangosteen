[English](README.md) | **简体中文**

# Mangosteen — 本地优先的智能体开发环境 ADE

本地优先、多设备、Agent 无关的**对话驱动异步多 Worktree 指挥台（Conversational Async Worktree Control Plane）**，采用纯 **Rust + GPUI** 原生架构（`apps/desktop` + `crates/mgs-*`）并配套原生 SwiftUI iOS 客户端（`apps/ios`），帮助开发者并行统筹**多个 Git 项目**与**多份 Coding Agent CLI 算力（Codex、AGY 及自定义 ACP Agent）**。

告别满屏终端窗口和重型工单状态机：每个 **Task** 默认独占 1 个隔离 **Git Worktree** + 1 条统一**主对话流** + 可选 `plan.md` + 透明 Checks 信号与异构代码审查，随时查看 Diff、批注修复并一键合入主干或提交 GitHub / Gitee PR。

仓库：[Jackie733/mangosteen](https://github.com/Jackie733/mangosteen)

---

## 核心特性

1. **L1 对话驱动指挥台（零表单异步并行）**
   - 左侧栏一键 `+` 即开新任务并自动分配独立 Git Worktree（`task/<id>`），支持 `.worktreeinclude`、`copyFiles` 与 `setupScript`。
   - 默认 `Auto` 模式自然衔接探讨与写码；按 `Shift+Tab` 或输入 `/plan` 进入源码只读的 `Plan` 模式调研并产出 `plan.md`（支持划词引用到输入框）。
   - 统一跨引擎核心指令（`/plan` `/review` `/check` `/compact`）、自动扫描仓库/用户级 `SKILL.md`、`@` Worktree 文件搜索、>32 KB 大粘贴自动转附件，以及运行中 **Queue 排队**与 **Steer 实时插话**（`Cmd/Ctrl+Enter`）。

2. **多 CLI 算力统筹与跨引擎无缝接力**
   - 自动探测本机 `codex`、`agy` 与自定义 ACP 模型目录，支持全局模型可见性管理、模型收藏以及按项目记忆最近使用模型。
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

6. **Anywhere ADE：常驻主控 Hub、多设备节点与精准推送**
   - 以用户级后台服务常驻运行（`mgs open` / `mgs start`，默认 `127.0.0.1:4318`），支持显式开启带密码鉴权的局域网访问（`mgs service install --host 0.0.0.0`）。
   - **多设备主控与主动出站节点（`mgs node`）**：一台常驻主控 Hub 可统一纳管多台远端设备（如 Windows WSL、Linux 开发机、另一台 Mac）。远端机器无需暴露端口，运行无头 `mgs node` 通过单一出站 WebSocket 隧道连接主控 Hub，支持按设备独立配置模型可见性/CLI 刷新/自定义 ACP Agent、跨设备将通用会话转入远端项目、以及主控侧动态端口反代的远端沙箱预览（HTTP + WebSocket HMR）。
   - **精准人工介入通知闭环**：支持浏览器后台桌面通知 + 远端 **Webhook 推送** + **飞书私聊机器人**（双向对话、卡片交互、图片收发与直达任务链接 `/?project=...&task=...`），仅在提问确认、自愈耗尽/失败、审查阻塞或检查通过待交付时推送。

---

## 快速上手

### 1. 原生桌面端（Rust + GPUI，推荐）

准备 Git 与 Rust（`rust-toolchain.toml` 会自动选择工作区工具链），在仓库根目录执行：

```sh
cargo run --release -p mgs-desktop --bin mangosteen-desktop
```

桌面端内置零跳进程内本地 Hub、原生系统托盘、全局 QuickBar 快捷键（`Cmd/Ctrl+Shift+M`）、GPU 终端（支持本机与远端设备 `/ws/terminal`）以及按需挂载的离线 HTML / Mermaid 沙箱预览。

本地打包安装包：

```sh
./scripts/package-macos-gpui.sh                  # macOS .app + .dmg + mgs + mgs-relay
pwsh -File scripts/package-windows-gpui.ps1      # Windows 便携 ZIP + NSIS 安装包
```

### 2. 无头 Hub CLI（`mgs`）与用户级常驻服务

可通过一键安装脚本（`scripts/install.sh` / `scripts/install.ps1`）或源码编译独立 Rust 二进制：

```sh
cargo build --release -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay
./target/release/mgs service install
./target/release/mgs status
```

macOS 使用 LaunchAgent，Linux/WSL2 使用 systemd 用户服务（默认监听 `127.0.0.1:4318`，直接复用当前用户的 Agent CLI 与认证状态）。

需要从局域网或 Tailscale 其他设备接入时：

```sh
mgs service install --host 0.0.0.0
```

首次非 loopback 安装会自动生成并在终端打印访问密码（密码以 scrypt 哈希保存在 `~/.mangosteen-hub/auth.json`，权限 `0600`）；后续如需重置密码再运行 `mgs service password`。

#### 多设备执行节点接入（`mgs node`）

如果需要在一台常驻主控 Hub 或桌面端里统一调度其他设备（如 Windows WSL2、Linux 服务器）上的代码仓与 Agent CLI：

1. 在桌面端「添加设备」直接一键初始化 WSL / SSH / 直连设备，或确保主控 Hub 开启局域网访问（`mgs service install --host 0.0.0.0`）。
2. 如需通过出站隧道接入，在「设置 → 远端节点」新增节点（如 `id: wsl`）并复制一次性接入命令：

```sh
# 仅保存凭证并安装为用户级常驻节点服务（推荐，自动捕获当前 shell 代理环境变量）
mgs node connect http://<主控地址>:4318 --id wsl --token <一次性令牌> --save-only
mgs node install
mgs node status
```

节点上线后，左侧栏会自动按设备分组展示本机与远端项目，并在对应设备上执行 Git/Worktree、Agent CLI、终端、Checks 与沙箱预览（预览由主控 Hub 分配隔离端口穿透 HTTP 与 WebSocket 热更新）；远端关机离线时自动保留缓存视图并清晰标示离线状态。详情见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

#### 飞书私聊接入

在飞书企业自建应用中启用机器人，授权接收私聊消息（`im:message.p2p_msg:readonly`）和以应用身份发送消息（`im:message:send_as_bot`）；如需下载用户发送的图片/文件附件，还需开通 `im:message:readonly`（或 `im:message`）；如需原位更新长任务进度卡片和回传 AI 生成的图片，一并开通 `im:message:update`、`im:resource`（未开通时会自动静默降级，不影响文字与卡片收发）。事件订阅选择长连接并添加 `im.message.receive_v1`（及自定义菜单事件 `application.bot.menu_v6`），回调配置选择长连接并添加 `card.action.trigger`，发布应用版本。飞书要求本地客户端在线才能保存长连接配置。 [飞书长连接配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

在 Web UI「全局设置 → 消息渠道」中填写 App ID、App Secret、允许操作的用户 `open_id` 及新对话默认工作空间，打开开关并保存，Hub 会立即连接，不需要重启。若已在「通知与 Webhook」填写 `publicBaseUrl`，飞书卡片还会自动附带「在 MGS 打开」直达按钮。App Secret 只保存在本机的 `~/.mangosteen-hub/secrets/feishu_app_secret`（权限 `0600`），不写入 `hub.json`，接口不回显，也不会传给 Agent 子进程。此前使用同一个飞书应用的测试监听器应先退出。

也可以改用下面三个环境变量。设置后以环境变量为准，界面变为只读。

| 变量 | 值 |
| --- | --- |
| `MANGOSTEEN_FEISHU_APP_ID` | 企业自建应用的 App ID |
| `MANGOSTEEN_FEISHU_APP_SECRET_FILE` | 存有 App Secret 的本地文件路径。将文件放在仓库外，权限设为 `0600` |
| `MANGOSTEEN_FEISHU_OPEN_ID` | 允许操作 MGS 的飞书用户 `open_id`，由同一个应用获取 |

私聊采用「当前任务」模型，支持交互式卡片、自定义菜单、进度更新与双向图片/附件：

- 直接发消息（文本、图片、文件或图文混排）会继续当前任务。没有当前任务时，会在默认工作空间（或通过 `/projects` 卡片选定的项目，支持远端节点项目）新建任务并设为当前任务。
- 引用机器人的**任务关联消息或卡片**（如进度卡、回复卡、状态卡、AI 提问卡、提醒卡）回复，会发给该消息所属的任务并切换为当前任务；`/tasks`、`/projects` 列表卡片不绑定单个任务，请直接点击卡片按钮或发送 `/use 编号`。
- **渠道命令**：`/new [项目] [需求]`、`/tasks`、`/use 编号`、`/where`、`/end`、`/status`、`/diff [编号]`、`/close [编号]`、`/stop`、`/model [编号|名称|auto]`（按设备节点独立记忆）、`/projects`、`/help`；飞书自定义菜单（`application.bot.menu_v6`）支持无参数命令（如 `new`、`tasks`、`where`、`diff`、`stop`、`model`、`projects`、`help`）。`/tasks`、`/projects`、`/where`、`/model`、`/diff`、`/close` 和 AI 提问均以交互式卡片展示。
- **工程指令与 Skills 透传**：直接发送 `/plan [需求]`、`/review`、`/check`、`/compact [重点]` 或当前工作区已发现的 `/<技能名>`（`SKILL.md`），会直接透传给 `HubExecutor` 在当前任务（或 `/plan` 新建任务）执行。
- 任务执行中会自动原位更新进度卡片（展示当前思考/工具调用阶段并提供停止按钮）；结束后自动推送结果卡片并回传 AI 生成的图片附件。所有本机与远端节点任务的 AI 提问、需人工介入、审查阻塞、待交付及 PR 提醒也会自动推送。

当前任务、按节点模型选择、编号与消息对应关系保存在 Hub 目录的 `channels/feishu.json`，Hub 重启后仍可直接续聊或引用旧消息。

### 3. 代码检查与测试

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p mgs-desktop --no-default-features --all-targets -- -D warnings
cargo test --workspace
cargo test -p mgs-desktop --no-default-features
```

---

## 架构与文档导航

| 文档 | 说明 |
| :--- | :--- |
| [English README](README.md) | 英文说明与快速上手 |
| [docs/DESIGN.md](docs/DESIGN.md) | 权威产品定位、三栏架构、核心设计规范与权限边界说明 |
| [docs/design/README.md](docs/design/README.md) | Web 工作台设计指南、组件用法和可复现的界面验收清单 |
| [docs/FLOW.md](docs/FLOW.md) | L1 执行闭环、Checks 分层/全局队列与 Worktree 4 级回收 |
| [docs/DOMAIN_CONTRACT.md](docs/DOMAIN_CONTRACT.md) | 磁盘目录结构与核心领域不变量 |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | macOS/Linux/WSL2 服务托管、局域网访问、升级与恢复指南 |

---

## 运行与安全边界

- **本地数据策略**：业务状态落在各仓库 `.mangosteen/`（默认通过 `.git/info/exclude` 保持仓库干净）；全局项目列表、隔离 Worktree、暂存附件与统计数据存于 `~/.mangosteen-hub/`。
- **可控子进程**：每个外部 CLI 子进程独立成进程组（`-pgid`），支持一键彻底终止无残留孤儿进程。
- **Git 安全底线**：合入主干前强制校验主仓无脏改动、冲突自动中止回退、严禁路径穿越与越界符号链接，非强制模式绝不静默丢弃含未合并改动的 Worktree。
