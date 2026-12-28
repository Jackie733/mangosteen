# 用户级部署与访问检查

Mangosteen 以单机多项目主控 Hub 为中心，使用当前用户的源码、Git 仓库、Agent CLI 及认证目录；同时支持其他机器（如 Windows WSL2、Linux 开发机或另一台 Mac）以无头执行节点（`mgs node`）通过主动出站 WebSocket 隧道接入同一主控 Hub 统一管理。macOS 使用 LaunchAgent，Linux 和 WSL2 使用 `systemd --user`；Linux / WSL2 下执行 `mgs service install` 与 `mgs node install` 时默认尝试无 `sudo` 启用当前用户的 `loginctl enable-linger`（可用 `--no-linger` 跳过，权限拒绝或不可用时自动降级并给出手动命令）。不安装系统服务、不调用 `sudo`、不修改 `/etc/wsl.conf`、不自动写入 Windows `.wslconfig` 或计划任务，也不提供原生 Windows Bun 服务。Hub 默认只监听 `127.0.0.1:4318`；显式以 `mgs service install --host 0.0.0.0` 安装才启用局域网访问，并以访问密码保护（见 §3）。

macOS 已用 Bun 1.4.4 完成隔离部署验收：生产依赖冻结安装、完整 deploy 脚本、真实 launchd 安装/状态/幂等安装/启停/重启/崩溃恢复/卸载；卸载保留项目及 Hub 数据。HTTP health/HTML/JS/CSS、WebSocket `/ws`、CLI 冒烟检查均通过，Chromium 实际加载 Web 并添加切换项目。Linux 主机可访问用户级 systemd，但 Bun 下载超时，未完成运行验收；WSL2、Windows 客户端、重新登录及重启恢复未验证，需按文末流程验收。Hub 健康不等于外部模型执行成功。

## 1. 准备

- 安装 Git 和建议的当前稳定版 Bun，确认 `git --version`、`bun --version` 可运行。不在部署脚本中下载 Bun、升级系统或拉取 Git。
- 将源码放在该用户可读、长期保留的固定绝对路径；不要部署后移动或删除源码、依赖、Bun。服务启动仍会构建 Web 资源，不能只保留静态页面。
- 在同一用户下安装并登录所需 Agent CLI，先在终端确认能使用。安装不会修改外部 CLI 登录状态。服务不继承交互 shell 的临时环境、API key 或 shell 初始化文件；持久环境只有 HOME、安装时的 PATH、MANGOSTEEN_HUB_DIR，以及在安装时捕获的标准代理变量（见下）。PATH 只保留绝对目录并包含 Bun 所在目录。
- `mgs service install` 会从执行安装的当前 shell 捕获 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及对应小写形式共 8 个标准代理变量，写入 systemd/launchd 服务定义，使 Hub 及其启动的 Agent CLI 子进程走系统代理。其余变量（包括 API key）仍绝不落盘。含代理变量的定义文件权限为 `0600`（代理 URL 可能内嵌凭据）；未设置任何代理变量时，服务定义与旧版本逐字节一致，不会触发无意义的重装。
- 确认端口空闲；冲突会报错，不会自动换端口。部署已有 Hub 时，若改用新端口，会先检查新端口，再停止任何服务。若已有未托管 Hub，先用 `mgs stop` 停止；不要自动终止仍在执行任务的进程。
- 实测 Bun 1.4.4 通过 `bun install --production --frozen-lockfile` 及上述运行时检查；旧系统 Bun 1.0.0 的冻结安装失败。1.4.4 是本次测试版本，不是最低兼容版本声明，建议使用当前稳定版。实际部署和验收请记录所用版本；若 `--frozen-lockfile` 报锁文件格式不支持，升级 Bun，不要删除锁文件绕过检查。临时下载运行时仅用于此次隔离验证，不是部署脚本的行为。

### macOS

在已登录的图形用户会话运行安装；需要可访问的 `launchctl gui/<uid>` 会话。服务定义位于 `~/Library/LaunchAgents/com.mangosteen.hub-<hash>.plist`，下次登录自动加载。退出登录后不承诺继续运行。

### Linux

需要 systemd 及可用的用户会话总线。先运行：

```sh
systemctl --user show-environment
```

失败时先修复用户会话；安装程序不会创建总线或调用 `sudo`。unit 位于 `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/mangosteen-hub-<hash>.service`；如设置 XDG_CONFIG_HOME，必须使用绝对路径。

**会话断开保活（linger）**：

- 执行 `mgs service install`、`mgs node install` 或 `bun run deploy` 时，在服务启动并通过检查后，默认先探测当前用户的 linger 状态：若已启用则幂等跳过；若未启用则自动尝试无 `sudo` 执行 `loginctl --no-ask-password enable-linger <user>`。
- 若希望显式跳过自动启用，可传入 `--no-linger`（例如 `mgs service install --no-linger`、`mgs node install --no-linger` 或 `bun run deploy --no-linger`）；`--no-linger` 仅跳过本次启用，**不会**关闭已启用的 linger。
- 若系统 polkit 策略拒绝无密码授权、缺少 `loginctl` 或处于无 `systemd-logind` 的容器环境，安装程序**绝不调用 `sudo`、不阻塞安装完成**，而是降级输出原因与可手动执行的命令：

```sh
sudo loginctl enable-linger "$USER"
```

- 即便使用 `root` 通过 SSH 登录，由于服务依然托管在 `systemd --user`（`user@0.service`）下，断开 SSH 或机器重启后的自动保活同样依赖 linger（`root` 为 UID 0，安装时通常可直接无 `sudo` 启用成功）。
- `mgs service status`、`mgs node status` 与 `mgs status`（含 `--json`）会实时返回 `linger` 字段（`enabled` / `disabled` / `unavailable`）；非 `enabled` 时会明确提示「断开会话或注销后不保活」。
- 卸载服务（`uninstall`）**不会**执行 `loginctl disable-linger`，避免影响同一用户下同时托管的另一服务（Hub / Node）或其他用户级 systemd 单元。

### WSL2

在 Linux 发行版内部安装，建议源码与业务仓库位于 Linux 文件系统，而不是 `/mnt/c`。前提见 [Microsoft：在 WSL 中使用 systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd)。确认 WSL2 和版本支持 systemd；必要时由用户手动在发行版 `/etc/wsl.conf` 配置：

```ini
[boot]
systemd=true
```

保存所有发行版中的工作后，在 Windows 运行 `wsl --shutdown`，再进入发行版。该命令会停止所有发行版。检查 `systemctl --user show-environment` 可达后再部署；仅看到 PID 1 是 systemd 不足以证明用户会话可用。安装脚本不修改 `/etc/wsl.conf`。

**WSL2 空闲保活边界与配置**：

WSL2 保活分为两层：发行版内部由 `systemd --user` 与 `linger` 负责（安装时同样默认尝试无 `sudo` 启用，可用 `--no-linger` 跳过）；但 Windows 宿主机在关闭全部 WSL 终端窗口后仍会按空闲超时回收发行版实例与 WSL2 虚拟机。如需在关闭所有终端后保持 WSL2 内的 Hub 或 `mgs node` 持续在线，请按 [Microsoft：WSL 高级设置配置（`.wslconfig`）](https://learn.microsoft.com/en-us/windows/wsl/wsl-config) 由用户手动编辑 Windows 侧 `%UserProfile%\.wslconfig`：

```ini
[general]
# 发行版在无前台会话/用户进程后的空闲超时（毫秒，默认 15000）；-1 表示禁用自动关闭
instanceIdleTimeout=-1

[wsl2]
# WSL2 虚拟机在所有发行版停止后的空闲超时（毫秒，默认 60000，仅 Windows 11 支持）；负值如 -1 表示不自动关闭 VM
vmIdleTimeout=-1
```

保存所有发行版中的工作后，在 Windows PowerShell 执行 `wsl --shutdown` 再重新进入目标发行版使 `.wslconfig` 生效。Mangosteen **不会**自动修改 `%UserProfile%\.wslconfig` 或创建 Windows 计划任务；Windows 重启后仍需先启动一次目标发行版及用户会话，不承诺 Windows 开机即自动可用。

## 2. 安装 → 检查 → Web

在固定源码根执行：

```sh
bun run deploy
mgs open
```

首次部署依次执行锁定依赖安装（在未安装开发依赖的部署目录自动使用 `--production --frozen-lockfile`，在已有 `typescript` 的开发目录保留开发依赖；也可显式传 `--production` 或 `--with-dev`）、`bun link`、用户服务安装和健康检查。已有安装时，`deploy` 先停止托管 Hub，再刷新依赖并启动一次；未指定的 `--host`/`--port` 沿用安装记录，首次默认 `127.0.0.1:4318`。`--host` 可用回环、通配地址、局域网 IP 或本机主机名。只安装或更新服务配置可用 `mgs service install`（同样默认沿用已安装的 `--host`/`--port`，同配置且已健康时不重启）。

部署不会拉取源码、删除 lockfile、清理数据或重置密码。

服务的工作目录及 Hub `--root` 固定为当前用户 HOME，不会把源码仓库自动当作业务项目，安装不透传 MANGOSTEEN_ROOT。可在 Web 左栏直接添加本地项目，或按需手动初始化并运行完整健康检查：

```sh
mgs --root /absolute/path/to/project init
mgs check --root /absolute/path/to/project
```

`mgs check`（亦兼容 `bun run deploy:check`）不启动 Hub，不隐式使用 cwd、不初始化或修改项目。省略 `--url` 时自动读取当前 hubDir 的健康 daemon 记录；`--root` 可选，传入时额外校验项目 CLI。检查分别输出 HTTP/WS/CLI PASS/FAIL，任一失败退出非零：

- `/api/health` 与 `/api/hub/state` 的 Hub 标识、健康和 PID；匹配本地记录 URL 时核验 PID。
- `/`、`/app.js`、`/styles.css` 的真实应用入口、内容类型与非空内容，不接受后端 fallback 页面。
- `/ws` 建立连接后关闭，不触发任务。
- 指定 `--root` 时，运行 `mgs tasks --root <path> --json` 校验已初始化项目的任务列表输出。

## 3. 局域网访问与访问密码

默认安装只监听 loopback，CLI 与部署检查等本机同用户客户端无需登录。需要从局域网其他设备访问时，重新安装并显式绑定：

```sh
mgs service install --host 0.0.0.0
```

- 首次以非 loopback 地址安装会生成访问密码并在终端显示。忘记密码时，在 Hub 所在机器运行 `mgs service password` 生成新密码。旧密码立即失效，已登录的浏览器可以继续使用。
- 凭据保存在 `<hubDir>/auth.json`（文件 `0600`，目录 `0700`），只存 scrypt 哈希与 session secret，绝不写入服务定义、日志或项目数据。
- 浏览器访问 `http://<Hub 地址>:4318`，在登录页输入密码；会话 Cookie 有效期 30 天。脚本使用 `Authorization: Bearer <密码>`。非 loopback 请求缺少凭据返回未授权，连续 5 次登录失败锁定 60 秒。
- 修改 host/port 会停止并重写托管配置再启动，可能中断正在执行的任务。
- 无论是否 loopback，Hub 都拒绝来自其他来源的浏览器请求：`/ws`、`/ws/terminal` 握手与带 `Origin` 的 `/api` 请求必须与访问地址同源（同一主机的其他端口也算其他来源，例如 Agent 启动的开发预览页）；缺少 `Origin` 的非 GET 请求若带 `Sec-Fetch-Site: cross-site/same-site` 同样拒绝，返回 `403 forbidden`。CLI 与脚本不发送这些头，不受影响。反向代理改写了 `Host` 时，用 `MANGOSTEEN_ALLOW_ORIGINS=https://mgs.example.com`（逗号分隔）放行对外地址。
- Worktree 持久化终端（`/ws/terminal` 与 `/api/tasks/:id/terminals`）默认仅允许本机 loopback 访问；即使已启用局域网访问密码，非本机客户端仍会被拒绝（`403`），只有在本机全局设置中显式开启 `terminal.allowRemote` 后才放行已登录的局域网终端连接。
- 故障排查可离线执行 `mgs diagnose --bundle [输出路径]`（支持 `--days N`、`--task <id>`、`--keep-home`），自动对 Bearer/API Key/JWT/URL 凭据/Webhook/Home 路径脱敏并严格限制诊断包在 4 MiB 以内，绝不导出 `auth.json` 凭据值。
- 不要以绑定 `0.0.0.0` 作为本地访问故障的回退；共享网络中应同时用系统防火墙限制来源。

## 4. 生命周期、日志与命名空间

```sh
mgs service start
mgs service stop
mgs service restart
mgs service status
# 既有命令也遵循服务所有权：
mgs start
mgs open
mgs stop
mgs restart
mgs status
```

安装后，既有 start/open/stop/restart 由服务管理器处理，不再另起 detached Hub 或直接给托管 PID 发停止信号。open 仅在健康后打开浏览器；start/open 保留当前项目注册语义。显式传入不同端口或非 loopback host 会报错，需重新安装配置。`mgs status` 保留 Hub 信息并增加 service 状态；`mgs service status` 的 installed、active（管理器状态）、healthy（运行时探针）是不同事实，查询不会启动服务；Linux / WSL2 下还会实时返回 `linger`（`enabled` / `disabled` / `unavailable`），未启用时明确提示断开会话或注销后不保活。需要机器可读结果可加全局 `--json`。

macOS stop 使用 bootout，避免 KeepAlive 立即拉回；保留 plist，下次登录仍会自动加载。Linux stop 不取消 enable，下次用户会话仍可启动。缺失或损坏的安装配置、丢失定义、管理器不可达均应诊断为错误，不回退到伪装的后台部署。

默认 hubDir 为 `~/.mangosteen-hub`。自定义时，在部署、CLI、检查中始终使用同一个绝对目录，例如：

```sh
export MANGOSTEEN_HUB_DIR="$HOME/.mangosteen-hub-personal"
bun run deploy --port 14318
mgs service status
bun run deploy:check --root /absolute/path/to/project
```

服务 ID 的 hash 来自规范绝对 hubDir，不同目录有不同服务，但端口仍须不同。`service.json` 是安装记录（权限 0600），`daemon.json` 仅是运行发现记录，不能证明已安装。不要手工改 PID 或复制记录冒充运行状态。未知来源的同名服务文件不会被覆盖或删除。

日志：

- macOS：`<hubDir>/service.log`（stdout/stderr）。
- Linux/WSL：从 `mgs service status` 取得 id，再执行 `journalctl --user -u <id> -f`。
- 未托管后台 Hub：`<hubDir>/hub.log`。

## 5. 更新、改配置与卸载

### 更新当前 Hub

更新源码前先保存任务并停止服务，再在同一个固定源码目录更新：

```sh
mgs stop
# 在固定源码目录审查并执行自己的源码更新操作
bun run deploy
mgs check
```

`mgs service install` 与 `bun run deploy` 均默认沿用已安装的 `--host`/`--port`（显式传 `--host 127.0.0.1` 可切回本机回环）。`mgs service install` 在同配置、已健康时不重启，已停止时启动；`bun run deploy` 会刷新依赖并重启 Hub，默认沿用已安装的 Bun、PATH 和代理设置（加 `--refresh-env` 可从当前 shell 重新捕获）。需仅刷新 Bun、源码路径、PATH 或代理时，在正确环境下执行 `mgs service install` 即可。加载失败会保留可诊断的安装记录；先看状态和日志，不要手工删除记录再启动另一个 Hub。

代理变量是安装时快照：先在安装 shell 中导出新的代理（大小写按所用 Agent CLI 的习惯），再重新运行安装：

```sh
export https_proxy=http://127.0.0.1:20890 http_proxy=http://127.0.0.1:20890
export all_proxy=socks5://127.0.0.1:20890 no_proxy=localhost,127.0.0.1
mgs service install
mgs status
```

若使用 `~/.zshrc` 中的 `proxy_on` 等函数，请先进入交互式 shell 启用代理，再在该 shell 内执行安装；`sudo`、`systemctl --user set-environment` 或修改全局服务环境不是本工具的部署方式。

```sh
mgs service install --port 14318
mgs service uninstall
```

卸载仅停用并移除本应用拥有的定义与安装记录；保留项目、`.mangosteen/`、hubDir 数据、认证、日志、源码及依赖。重复卸载应安全；部分失败不代表卸载成功，检查返回错误和管理器状态。

备份项目 `.mangosteen/` 及 hubDir 前先停服务，避免复制到不一致状态。恢复时保留业务数据，但不要复用旧 `daemon.json` 中的 PID 或另一机器的 service.json/服务定义；在目标用户和机器重新安装服务，并重新验证。不要删除外部 CLI 认证目录。

### 主动选择前台运行

没有可用服务管理器时安装会明确失败。用户可主动选用以下前台方式，但这不是已安装的用户服务：

```sh
bun run serve --root "$HOME"
# 或本地 UI 开发（自动开启 MANGOSTEEN_DEV_WEB=1）：
bun run dev
```

保持终端存活；不要在已托管同一 Hub 时另开此前台进程。未安装服务时，`mgs start`/`mgs open` 仍提供原有未托管后台模式。`mgs serve` 默认即为多项目 Hub 模式并监听 `127.0.0.1:4318`（确需单项目模式可传 `--single`，确需随机端口时显式传入 `--port 0`）。

### MCP 服务管理

如需让 Agent 在对话中接入外部工具（如 Gitee、GitHub、Figma、Jira、数据库等），可在「全局设置 → MCP」（按设备节点独立生效）或「项目设置 → MCP」中管理标准 `stdio` / `http` MCP Server。

- 配置与密钥（环境变量 / HTTP 请求头）仅保存在对应设备的 `<hubDir>/mcp.json` 与 `<hubDir>/mcp-projects/<hash>.json`（权限 `0600`），**绝不写入仓库文件**，也不会回显给浏览器；
- 会话启动时将通过 ACP `mcpServers` 与 Codex `config.mcp_servers` 原生注入给底层 Agent。

## 6. 多设备执行节点（`mgs node`）

主控 Hub 开启局域网或 Tailscale 访问后，可在其他设备（如 WSL2 / Linux / macOS）以无头节点接入，无需在远端设备开放入站端口：

1. 在主控 Hub Web UI「全局设置 → 设备节点」创建节点（或 CLI 管理），系统生成绑定该节点的独立 Bearer 令牌（以 scrypt 哈希存于主控 `<hubDir>/nodes.json`，权限 `0600`）。
2. 在远端设备执行接入与服务安装：

```sh
# 写入节点配置（<hubDir>/node.json，权限 0600），不占用前台终端
mgs node connect http://<主控地址>:4318 --id wsl --token <令牌> --save-only
# 如远端 Agent CLI 需要代理，先在当前 shell 导出 http_proxy/https_proxy/all_proxy/no_proxy
# Linux / WSL2 默认尝试无 sudo 启用 linger（可加 --no-linger 跳过）
mgs node install
mgs node status
```

- **生命周期管理**：支持 `mgs node start / stop / restart / status / uninstall`；macOS 使用独立 LaunchAgent，Linux/WSL2 使用独立 `systemd --user` unit，不监听任何 TCP 端口。重装失败时会自动回滚恢复既有配置与运行状态。Linux / WSL2 下 `mgs node status`（含 `--json`）同步报告 `linger` 状态与未启用保活提示；WSL2 节点如需在关闭全部终端后继续保持在线，请按 §1 WSL2 配置 `%UserProfile%\.wslconfig`。
- **按设备独立配置**：每个节点可在 Web UI「全局设置 → CLI 与模型 / 自定义 ACP」中独立刷新本机 CLI、管理模型可见性与自定义 ACP Agent；飞书渠道也会按设备节点独立记住 `/model` 选择。
- **远端沙箱预览与跨设备转入**：
  - 远端节点启动沙箱预览后，主控 Hub 自动分配独立动态端口，通过节点隧道穿透 HTTP（含 Cookie/重定向）与 WebSocket（支持 Vite/Next 等热更新），同时仅放行远端节点 `PreviewManager` 当前活跃端口以防 SSRF。
  - 通用会话支持跨设备直接转入在线远端节点项目（自动搬运 `plan.md`、`handoff.md`、摘要与附件）。
- **令牌轮换与吊销**：在主控 Hub 重置令牌或移除节点后，既有在线隧道连接会被自动断开，需使用新令牌重新执行 `mgs node connect ... --save-only` 并 `mgs node restart`。

## 7. Windows / WSL2 边界

Windows 浏览器 HTTP/WebSocket 依赖 WSL2 localhost forwarding 及实际网络配置。在 PowerShell 检查：

```powershell
Invoke-RestMethod http://localhost:4318/api/health
```

再打开 `http://localhost:4318`，确认 Web 真实加载和 WebSocket 已连接。连接失败应检查发行版是否启动、用户服务是否 active/healthy、端口及 WSL 网络配置；不要以绑定 `0.0.0.0` 作为故障回退。登录、自动启动或网络测试失败不能标记为“已支持成功”。

## 8. 目标机器验收清单

使用空闲端口（如 14318）、独立临时 hubDir 和临时 Git 项目，所有命令明确传入同一 MANGOSTEEN_HUB_DIR，不操作用户原有服务：

1. 记录平台、Bun 版本；初始化临时项目，deploy → service status，确认 installed/active/healthy 全 true，再运行 deploy:check，逐项 PASS。
2. 浏览器确认实际 Web 而非 fallback，能添加/切换项目且 WebSocket 已连接；不必触发付费 Agent 任务。
3. `mgs stop` 后至少等 6 秒，确认端口仍不可达；`mgs open` 通过管理器恢复且只有一个 Hub；restart 后恢复健康。
4. 重复 install，确认健康 PID 不变。仅对专用测试 Hub 注入崩溃，确认管理器自动恢复；不要对真实任务进程操作。
5. **Linux / Ubuntu 断开 SSH 保活验收**（同时覆盖 `mgs service` 与 `mgs node`）：
   - 在 SSH 会话中执行 `mgs service install`（或 `mgs node install`），检查 `mgs service status --json` / `mgs node status --json` 中的 `linger` 字段。若目标机允许无 `sudo` 启用，应直接为 `enabled`；若受 polkit 限制降级为 `disabled`，确认安装仍成功且输出可复制的 `sudo loginctl enable-linger <user>`，手动执行该命令后再次检查 `status --json` 变为 `enabled`。
   - 记录当前 Hub PID（`mgs status --json`）或节点进程 PID（`systemctl --user show <id> -p MainPID`），断开该用户的**全部** SSH / 登录会话，等待至少 30 秒（超过 `systemd-logind` 会话回收延迟）；期间可从另一台设备探测 Hub `/api/health` 或在主控 Hub 查看节点在线状态。重新 SSH 登录后核对 PID 未变化且服务保持健康/在线。
   - 验证 `--no-linger`：在未启用 linger 的测试用户上执行 `mgs service install --no-linger` / `mgs node install --no-linger`，确认 `status` 诚实展示 `linger: "disabled"` 并提示「断开会话或注销后不保活」；在已启用 linger 的用户上执行 `--no-linger`，确认不会关闭已有 linger（仍为 `enabled`）。
6. **macOS / WSL2 重新登录与空闲保活验收**：
   - macOS 重新登录后检查服务恢复。
   - WSL2 在按 §1 配置 `%UserProfile%\.wslconfig`（`instanceIdleTimeout=-1`、`vmIdleTimeout=-1`）并执行 `wsl --shutdown` 重启后，启动发行版并确认服务健康，关闭全部 WSL 终端窗口等待至少 60 秒，从 Windows PowerShell 运行 `wsl --list --running` 与 `Invoke-RestMethod http://localhost:<port>/api/health` 确认发行版与服务持续在线，再做浏览器验收；Windows 重启后重新进入该用户会话检查恢复。
7. uninstall 后确认管理器不再注册且端口关闭（Linux 下确认不关闭已有 linger），项目和 Hub 数据仍在，再清理自己创建的临时资源。

必须分别记录 macOS、真实 Linux systemd user 会话及真实 WSL2 的结果。无 systemd 容器或注入的管理器测试不能替代实机验收；不可达环境应标记“未验证”，不能宣称跨平台运行已证实。

## 9. 独立单文件二进制分发与桌面端一键部署

除源码目录部署（`bun run deploy`）外，Mangosteen 支持构建自包含单文件 `mgs` 二进制（内嵌预构建前端 Web UI 资源，目标机器无需预装 Bun 或 `git clone`）：

```sh
# 在当前平台编译单文件二进制并生成 dist/manifest.json（含 SHA256）
bun run build:binary

# 终端一键安装并启动 Hub（自动识别 macOS / Linux / WSL2 架构，无 sudo）
curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- --hub
```

- **CI 发布产物**：[.github/workflows/release.yml](../.github/workflows/release.yml) 在推送 `hub-v*` tag 或手动 `workflow_dispatch` 时构建 `mgs-linux-x64`、`mgs-linux-arm64`、`mgs-darwin-arm64`，并同步产出 `manifest.json` 与 `install.sh`。
- **桌面端一键托管**：
  - **macOS / Windows WSL2 单机**：启动页自动探测本机 Hub 与 WSL2 发行版，点击即可自动下载/拉起 `mgs` 并进入工作台。
  - **SSH 远程部署 + 本地加密隧道**：启动页自动读取 `~/.ssh/config` 主机，默认通过 SSH 在远端仅监听 `127.0.0.1:4318` 并由桌面端维护 `ssh -L` 加密隧道，免开放防火墙端口。
  - **一键接入执行节点**：桌面端在「全局设置 → 设备节点」中可直接一键接入本机 WSL2（自动绑定编辑器 WSL 映射）或通过 SSH 一键部署远端 Linux/Mac 节点。
- **UI 内闭环更新与重启**：
  - 「全局设置 → 通用 → 服务版本与更新」展示 Hub 版本（含独立二进制/源码模式）、Desktop 版本，支持检查更新、一键更新并重启 Hub（自动重连刷新）及检查桌面端安装包更新。
  - 「全局设置 → 设备节点」对在线远端节点提供一键「更新」与「重启」按钮（经现有节点出站隧道下发）。

## 10. 产品版本与双轨发布规范

- **产品版本与存储 Schema 解耦**：Hub 与 Desktop 均采用标准语义化版本（`MAJOR.MINOR.PATCH`，自 `1.0.0` 起），仅反映对外产品发布节奏，不跟随内部架构演进或磁盘存储格式编号（`schemaVersion`）跳变。
- **双轨 Git Tag 约定**：
  - **Hub / CLI**：推送 `hub-v<version>`（如 `hub-v1.0.0`）触发 [.github/workflows/release.yml](../.github/workflows/release.yml)，构建各平台单文件二进制、`manifest.json` 与 `install.sh` 并创建草稿 Release。
  - **Desktop 客户端**：推送 `desktop-v<version>`（如 `desktop-v1.0.0`）触发 [.github/workflows/desktop-release.yml](../.github/workflows/desktop-release.yml)，构建 Windows（NSIS/MSI）与 macOS（DMG）安装包并创建草稿 Release。
- **版本单一事实来源**：
  - Hub / CLI 运行时与协议握手统一读取根目录 `package.json` 的 `version`（编译二进制时内嵌至 `embedded_web_assets`）。
  - Desktop 版本需同步更新 `apps/desktop/package.json`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/tauri.conf.json` 与 `apps/desktop/src-tauri/Cargo.lock`。


## 可选的远程入口（默认只读，独立于 LAN 登录）

默认关闭。仅主控 Hub 会加载 `<hubDir>/remote.json`（0600），不启动第二个 Hub。
主控原有端口、CLI、节点隧道及本地免登录规则不变。通过远程入口登录后默认进入单栏只读工作台，手机直接访问原有主控端口仍使用原工作台。

**先完成网络与认证网关配置。** 仅在获准的私网或专用 WireGuard 链路内使用。新端口提供明文 HTTP，
不直接对公网监听。防火墙限定隧道接口与网关源 IP，同时阻断隧道访问普通 Hub、终端和预览端口。
公网 HTTPS 网关必须对全部路径（含 WS 握手）做单用户双因素认证和限流，校验证书并固定 Host，
覆盖 X-Forwarded-Proto 为 https，保留浏览器 Origin。只转发应用 Cookie，清除 Authorization。
网关对页面导航 `/` 保留 302 跳转登录页，对 `/api/` 与 `/ws` 未认证时建议返回 `401` 并附带 `X-Mgs-Gateway-Auth: required` 响应头，以便前端自动刷新回跳网关登录并保留当前任务链接。
网关可以看到解密后的数据。仅授权可交给该网关处理的项目。

在 Hub 所属用户的本地终端执行，项目 ID 从已注册的本地项目 URL 获取。以下值仅为示例。

```sh
mgs remote enable --bind 10.66.0.2 --peer 10.66.0.1 --port 14318 \
  --origin https://mgs.example.com --projects myapp-0123abcd
mgs remote status    # 只显示配置，不代表网络已就绪
mgs remote revoke    # 撤销所有远程会话，保留口令
mgs remote password  # 轮换口令并撤销所有远程会话
mgs remote disable   # 紧急关闭入口，移除远程配置
```

- enable 及 password 会生成并显示一次新口令（包括 JSON 输出），请保存在密码管理器，避免写入日志。
  多个项目 ID 用逗号分隔。只允许明确的私有 IPv4 或单机反代地址 127.0.0.1。禁止通配监听和通用工作区。
- 首次升级二进制需重启 Hub，之后每秒检查配置。配置或口令变化会关闭所有旧连接。
  配置损坏、地址未就绪或端口冲突时保留主控，仅远程入口关闭并自动重试。重启后会话失效。
- POST /api/auth/login 接受 JSON password，使用独立的 __Host-mgs_remote 安全 Cookie。
  GET /api/auth/status 返回 required、authenticated、remote、mode 和剩余有效期 expiresInMs。POST /api/auth/logout 吊销当前会话。
  POST 和 /ws 升级必须携带精确的 HTTPS Origin。
- 应用会话从登录或最近一次服务端确认交互起空闲 30 分钟过期，登录后最多保留 8 小时。
  网关需允许同样受保护的 `POST /api/auth/activity`，无查询参数和请求体。页面在前台点击、触摸、按键、输入或滚轮操作时发送，
  每个标签页每 15 秒最多一次。只发送活动信号，不上传输入内容或客户端时间。多个标签页共用同一应用会话。
  自动同步、回执查询、页面恢复、状态探测和 WS 重连均不续期。离线时到期会遮住工作区，联网后重新核验身份。
- WS 必须在 5 分钟内重新握手。网关单独退出不会立即断开已升级的连接，
  设备丢失时同时吊销网关会话并在本机执行 mgs remote disable，检查旧连接已断开。

### 手机查看任务

通过 HTTPS 网关验证身份后，用远程口令登录。首页优先列出待处理和运行中任务。
也可以从项目进入未关闭或已关闭列表，点进会话后打开「变更」，按文件展开文本差异。
会话不加载外部图片。默认只能查看内容。高权限审批与终端操作始终关闭。

飞书沿用现有任务链接 `https://mgs.example.com/?project=ID&task=task-abc123`。
网关登录回跳应保留这两个参数。应用登录后回到对应任务，权限不足时不切换到其他项目。
如果飞书内置浏览器无法完成登录，可在应用登录页或任务页复制链接，到 Safari 打开并独立登录。
复制的链接仅包含项目与任务 ID，不携带登录凭据。先手动验证示例链路，再决定是否调整飞书
`publicBaseUrl`，无需新增事件订阅。

返回前台或网络恢复时，页面会重新确认身份、连接 WebSocket 并刷新当前视图。
顶部导航显示连接状态和手动刷新按钮。屏宽不足 380px 时，最后同步时间收进「更多选项」。
会话失效后需重新登录。使用完毕请从「更多选项」退出应用，再退出网关。

### 只读接口和项目边界

每次 enable 将项目 ID 与注册的规范化目录一起固定到本地配置。只选已初始化的本地普通项目。
使用早期仅支持认证的 v1 远程配置时，须在本地重新执行 enable 生成 v2 配置和新口令。
移除或更换项目目录会使整组权限失效并撤销会话。用新的项目清单重新 enable。
权限以整个项目为单位，包含该项目已关闭任务、消息、工作区改动和代码文本，内容中可能存在敏感信息。

| 路径 | 返回范围 |
| --- | --- |
| GET /api/hub/state | 已授权项目的 ID 与名称，不继承桌面当前项目 |
| GET /api/hub/attention | 待处理和运行中两组摘要，各最多 100 条，待处理优先且不重复 |
| GET /api/tasks?project=ID | 最多 100 条，scope 可选 open、closed 或 all |
| GET /api/tasks/:id?project=ID | 最近 40 条消息范围内的非系统正文及关联运行 ID，正文合计最多 65536 个 UTF-16 码元 |
| GET /api/tasks/:id/diff?project=ID | 统计和前 100 个文件，追加 &text=1 返回最多 65536 个 UTF-16 码元的文本差异 |
| WS /ws | 当前授权项目的文本增量和刷新通知，不传原始日志、工具跟踪、思考内容、节点事件或控制帧 |

应用只返回明确列出的构建资源。未知路径不会回退到首页。API 返回 no-store。
任务接口不接受省略项目、重复参数、节点选择器或项目请求头。默认拒绝业务写操作。通用工作区、终端、
附件、预览、节点管理、服务重启等均未接入。重连后应从授权接口获取最新状态。

### 按项目授权手机操作

先在测试项目只读试用至少 24 小时，完成权限撤销、跨项目拒绝、断线恢复与本地主控回归验证。
从主控终端操作，`allow` **替换**指定项目的整套授权。清单以外的项目无法授权。每次修改都使现有远程会话失效，需重新登录。
移除授权只阻止后续操作，在途运行需要单独核对。升级前备份配置和回执库。回退到旧版本前先执行 `readonly`。

```sh
mgs remote allow --project myapp-0123abcd --actions stop,answer
mgs remote status
mgs remote readonly --project myapp-0123abcd   # 只撤销这个项目的操作
mgs remote readonly                            # 全部退回只读，保留入口
```

`stop` 只停止当前精确匹配的运行。`answer` 仅提交 Codex 普通用户问题和 ACP 工具问题中的文本与单选答案。
不支持密钥、网页授权、无字段确认或 MCP 表单。回答可能影响主控上已有的高权限运行，请先确认该运行和问题的来源。
过期运行、过期问题或过时的任务版本返回 409，核对刷新后的内容再决定是否操作。

#### 第二阶段：受限文本询问

只有管理员核实 Ubuntu 上的 Hub 使用专用非 root 账户，且账户、Codex 配置、工作树与项目本地配置均适合隔离运行后，
才能加上 `turn`。确认账户无法访问不相关项目、云凭据、管理密钥和特权服务，关闭本机 Codex 的外部 MCP、插件和钩子。
如不能保证这些条件，请保持只读。`--confirm-isolated` 是管理员对环境的确认。程序绑定当前 UID，
不创建账户，也无法自动核实操作系统权限和本机 Codex 配置。请将下列示例中的 MODEL_ID 替换为主控已发现的具体模型 ID。

```sh
mgs remote allow --project myapp-0123abcd --actions stop,answer,turn --model MODEL_ID --confirm-isolated
```

- 只有已有、打开、空闲且已挂载独立 Git 工作树的任务可发送。项目内有运行时暂停发送。输入上限为 1000 个 UTF-16 码元、3000 字节，整个请求体上限 4096 字节。
- 服务端固定 Codex 模型。询问以规划轮次记录，使用独立进程、新会话、原生只读沙箱、禁用沙箱网络并拒绝提权。
  不继承桌面会话或回写其会话游标，不注入 Hub MCP、附件和额外目录，不自动覆盖计划文件。模型推理仍需外部服务。
- 禁止斜杠命令、排队、引导、指定文件、调整执行权限、创建任务、合并或推送。每项目每分钟至多 3 次新询问，停止、回答各 20 次。
- 在测试项目上验证双击、过时停止、重复回答、响应丢失、重启和回退，稳定观察 48 小时后再扩大授权。

#### 请求与回执

以下任务操作要求精确的 HTTPS Origin 和独立应用会话。提交时只接受 `application/json`，查询参数 `project` 必填。
每个请求体都含 `taskId` 和新生成的 UUID v4 `requestId`。下表列出额外字段。

| 路径 | 额外字段 |
| --- | --- |
| POST /api/tasks/:id/stop | runId |
| POST /api/runs/:runId/elicitations/:id | runId、elicitationId、action 固定为 accept、content 为字符串答案映射 |
| POST /api/tasks/:id/turns | text、revision |
| GET /api/remote/requests/:requestId?project=ID&task=任务ID | 无请求体，只核对回执 |

手机只在当前标签页的会话存储中保留未确认请求的编号，不保存正文或离线队列。发送时请勿关闭标签页。
看到「结果待确认」时先点「查询结果」。202 表示仍不确定，404 表示没有可见回执，两种情况都不能据此推断未执行。
网络中断或重新登录后不会自动重发。核对主控消息、运行和问题记录后才能决定是否发起新请求。「已接受」只表示主控接受操作，运行是否成功请看任务。

Hub 在项目锁内将请求归属摘要、载荷摘要和结果写入 `<hubDir>/remote-requests.sqlite`（0600）。
同 ID 不同载荷返回 409。无法确定派发结果时保留占位记录，再次查询可用运行记录核对。
审计表仅含时间、匿名会话标识、项目 ID、操作、请求 ID 和结果，处理新写请求时清理超过 7 天的审计记录。
防重记录单独长期保留。不要删除或回滚此库，否则旧请求可能失去防重保护。正常任务历史仍按原规则保留消息和运行记录。
