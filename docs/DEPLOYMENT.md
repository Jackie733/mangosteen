# 用户级部署、多 Runtime 架构与访问检查

Mangosteen 采用**本地优先、多 Runtime 独立执行**架构：

- **每台开发机运行独立常驻 Runtime**：Windows 原生、WSL2、Linux 与 macOS 各自以当前用户运行独立的 `mgs serve` / `mgs service install` 实例（复用本机源码、Git 仓库、Agent CLI 及凭据；原生 Windows 默认监听 `127.0.0.1:4319` 以避开 WSL2 `4318` 端口转发冲突，同一台 Windows 电脑可同时挂载本机 Windows 与多个 WSL 发行版），同一 `<hubDir>` 受单一所有者进程锁 `<hubDir>/runtime.lock` 保护（记录 `bootId` 与进程启动时间，冲突时以退出码 `78` 退出，systemd 配合 `RestartPreventExitStatus=78` 防止无限重启），并持久化唯一身份 `<hubDir>/runtime.json`（`runtimeId`）。
- **桌面端开箱即用 & 多 Runtime 直连**：Windows 与 macOS 版 Mangosteen Desktop 安装包内置同平台 `mgs` 种子二进制（方案 B），首次启动即可离线释放至用户目录（Windows `%LOCALAPPDATA%\Mangosteen\bin\mgs.exe`，macOS `~/.local/bin/mgs`，绝不覆盖源码符号链接且版本号单调递增不降级）并自动接管或启动本机 Runtime。Desktop 通过单固定端口 `*.localhost` 子域名 Bridge（`p-<hash>.localhost`）、按配置独立的本机回环或 `ssh -L` 隧道、`?scope=local` 本机视图与 `runtimeId` 身份绑定，将多台设备聚合到内置「工作空间首页（Workspace Home）」。
- **可选移动端聚合入口（WireGuard）**：一台常在线的 Linux/Ubuntu Runtime 可继续兼任移动端聚合网关；其他设备（含原生 Windows、WSL2、macOS）的完整 Runtime 通过显式授权 `mgs node export enable` 向该入口建立出站隧道共享项目，**不再**在已有完整 Runtime 上安装第二个 `mgs node run` 服务。无头 `mgs node` 仅作为不运行本地 Web/Hub 时的互斥部署方式保留。
- **用户级边界**：macOS 使用 LaunchAgent，Linux 和 WSL2 使用 `systemd --user`（默认尝试无 `sudo` 启用 `loginctl enable-linger`，可传 `--no-linger` 跳过），原生 Windows 使用当前用户会话级任务计划程序（`schtasks.exe` `LogonTrigger` + `LeastPrivilege`，**零 UAC、不安装 Session 0 系统服务**）。不安装系统服务、不调用 `sudo`、不修改 `/etc/wsl.conf`、**绝不自动修改 Windows `%UserProfile%\.wslconfig`**。WSL 登录后保活通过桌面端**默认关闭、用户主动开启**的 Windows 登录计划任务运行 `mgs service hold` 实现。Hub 默认只监听回环（POSIX `127.0.0.1:4318`，原生 Windows `127.0.0.1:4319`）；显式以 `mgs service install --host 0.0.0.0` 安装才启用局域网访问，并以访问密码保护（见 §3）。

macOS 已用 Bun 1.4.4 完成隔离部署验收：生产依赖冻结安装、完整 deploy 脚本、真实 launchd 安装/状态/幂等安装/启停/重启/崩溃恢复/卸载；卸载保留项目及 Hub 数据。HTTP health/HTML/JS/CSS、WebSocket `/ws`、CLI 冒烟检查均通过，Chromium 实际加载 Web 并添加切换项目。Linux 主机、WSL2、Windows 桌面端真机保活、重新登录及重启恢复需按 §8 与 §12 实机验收。Hub 健康不等于外部模型执行成功。

## 1. 准备

- 安装 Git 和建议的当前稳定版 Bun，确认 `git --version`、`bun --version` 可运行（若采用单文件二进制分发，见 §9，目标机无需预装 Bun 或 `git clone`）。不在部署脚本中下载 Bun、升级系统或拉取 Git。
- 源码部署时，将源码放在该用户可读、长期保留的固定绝对路径；不要部署后移动或删除源码、依赖、Bun。服务启动仍会构建 Web 资源，不能只保留静态页面。
- 在同一用户下安装并登录所需 Agent CLI，先在终端确认能使用。安装不会修改外部 CLI 登录状态。服务不继承交互 shell 的临时环境、API key 或 shell 初始化文件；持久环境只有 HOME、安装时的 PATH、MANGOSTEEN_HUB_DIR，以及在安装时捕获的标准代理变量（见下）。PATH 只保留绝对目录并包含 Bun 所在目录。
- `mgs service install` 会从执行安装的当前 shell 捕获 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及对应小写形式共 8 个标准代理变量，写入 systemd/launchd 服务定义，使 Hub 及其启动的 Agent CLI 子进程走系统代理。其余变量（包括 API key）仍绝不落盘。含代理变量的定义文件权限为 `0600`（代理 URL 可能内嵌凭据）；未设置任何代理变量时，服务定义与旧版本逐字节一致，不会触发无意义的重装。
- 确认端口空闲；冲突会报错，不会自动换端口。部署已有 Hub 时，若改用新端口，会先检查新端口，再停止任何服务。若已有未托管 Hub，先用 `mgs stop` 停止；不要自动终止仍在执行任务的进程。
- 实测 Bun 1.4.4 通过 `bun install --production --frozen-lockfile` 及上述运行时检查；旧系统 Bun 1.0.0 的冻结安装失败。1.4.4 是本次测试版本，不是最低兼容版本声明，建议使用当前稳定版。实际部署和验收请记录所用版本；若 `--frozen-lockfile` 报锁文件格式不支持，升级 Bun，不要删除锁文件绕过检查。

### macOS

在已登录的图形用户会话运行安装；需要可访问的 `launchctl gui/<uid>` 会话。服务定义位于 `~/Library/LaunchAgents/com.mangosteen.hub-<hash>.plist`，下次登录自动加载。退出登录后不承诺继续运行。

### Linux

需要 systemd 及可用的用户会话总线。先运行：

```sh
systemctl --user show-environment
```

失败时先修复用户会话；安装程序不会创建总线或调用 `sudo`。unit 位于 `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/mangosteen-hub-<hash>.service`（包含 `RestartPreventExitStatus=78`）；如设置 XDG_CONFIG_HOME，必须使用绝对路径。

**会话断开保活（linger）**：

- 执行 `mgs service install`、`mgs node install` 或 `bun run deploy` 时，在服务启动并通过检查后，默认先探测当前用户的 linger 状态：若已启用则幂等跳过；若未启用则自动尝试无 `sudo` 执行 `loginctl --no-ask-password enable-linger <user>`。
- 若希望显式跳过自动启用，可传入 `--no-linger`（例如 `mgs service install --no-linger`、`mgs node install --no-linger` 或 `bun run deploy --no-linger`）；`--no-linger` 仅跳过本次启用，**不会**关闭已启用的 linger。
- 若系统 polkit 策略拒绝无密码授权、缺少 `loginctl` 或处于无 `systemd-logind` 的容器环境，安装程序**绝不调用 `sudo`、不阻塞安装完成**，而是降级输出原因与可手动执行的命令：

```sh
sudo loginctl enable-linger "$USER"
```

- 即便使用 `root` 通过 SSH 登录，由于服务依然托管在 `systemd --user`（`user@0.service`）下，断开 SSH 或机器重启后的自动保活同样依赖 linger（`root` 为 UID 0，安装时通常可直接无 `sudo` 启用成功）。
- `mgs service status`、`mgs node status` 与 `mgs status`（含 `--json`）会实时返回 `linger` 字段（`enabled` / `disabled` / `unavailable`）；非 `enabled` 时会明确提示「断开会话或注销后不保活」。
- 卸载服务（`uninstall`）**不会**执行 `loginctl disable-linger`，避免影响同一用户下同时托管的另一服务或其他用户级 systemd 单元。

### Windows 原生（Native Windows Runtime）

Mangosteen 原生支持直接管理 Windows 本地仓库（`C:\`、`D:\` 等）与 Windows 本机安装的 Agent CLI（`codex`、`agy` 及自定义 ACP Agent），无需强依赖 WSL2，同时可与本机 WSL2 Runtime 并存：

- **开箱即用（推荐）**：安装 Windows 版 Mangosteen Desktop 后，首次启动自动从安装包离线释放 `mgs.exe` 至 `%LOCALAPPDATA%\Mangosteen\bin\mgs.exe`（并加入当前用户 `Path`），默认在 `127.0.0.1:4319` 启动本机 Runtime 并加入工作空间（避开 WSL2 常用的 `4318` 端口转发）。
- **独立 PowerShell CLI 安装**：

```powershell
irm https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.ps1 | iex
# 或直接安装并启用用户登录计划任务（默认 127.0.0.1:4319，无 UAC）：
& ([ScriptBlock]::Create((irm https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.ps1))) -Hub
```

- **默认 Shell 与终端**：项目 Checks、Worktree setup 脚本与沙箱预览默认使用 PowerShell（优先 `pwsh.exe`，回退 `powershell.exe`），可在 `.mangosteen/project.json` 通过 `"shell": "powershell" | "git-bash" | "cmd"` 按项目覆盖；内置持久化终端直接基于 Bun 原生 Windows ConPTY 运行 PowerShell；Git 操作自动启用 `-c core.longpaths=true` 并隐藏控制台窗口。
- **用户级常驻与自更新**：`mgs service install` 使用当前用户级任务计划程序（`schtasks.exe`，任务名 `MangosteenHub-<hash>`，`LeastPrivilege` + `Hidden`，零 UAC）；`mgs.exe` 自更新采用 Windows rename-aside 策略（先将运行中的 `mgs.exe` 重命名为 `mgs.exe.old`，移入新二进制并在下次启动时清理）。

### WSL2

在 Linux 发行版内部安装，建议源码与业务仓库位于 Linux 文件系统，而不是 `/mnt/c`。前提见 [Microsoft：在 WSL 中使用 systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd)。确认 WSL2 和版本支持 systemd；必要时由用户手动在发行版 `/etc/wsl.conf` 配置：

```ini
[boot]
systemd=true
```

保存所有发行版中的工作后，在 Windows 运行 `wsl --shutdown`，再进入发行版。该命令会停止所有发行版。检查 `systemctl --user show-environment` 可达后再部署；仅看到 PID 1 是 systemd 不足以证明用户会话可用。安装脚本不修改 `/etc/wsl.conf`。

**WSL2 空闲保活：`mgs service hold` + 可选 Windows 登录任务（绝不自动改 `.wslconfig`）**：

WSL2 保活分为两层：发行版内部由 `systemd --user` 与 `linger` 负责（安装时默认尝试无 `sudo` 启用，可用 `--no-linger` 跳过）；Windows 宿主机侧则在无活动客户端进程时按空闲超时回收发行版。

- **推荐方式（按发行版显式开启）**：
  - `mgs service hold [--interval <ms>]` 是一个轻量阻塞客户端：定期探测本机 Runtime 健康状态（**不争抢 `runtime.lock`**），本机服务短暂重启或不可用时保持存活，仅在收到 `SIGINT`/`SIGTERM` 时退出。
  - 在 Mangosteen Desktop 的设备设置中提供**「登录后保持此 WSL 在线」**开关（默认关闭）。仅在用户主动开启后，Desktop 通过 `schtasks.exe` 为当前用户注册登录计划任务，无窗口运行 `wsl.exe -d <distro> --exec <mgs 绝对路径> service hold`，使该 WSL 发行版在关闭所有终端或退出桌面后仍维持在线（供手机端经聚合入口访问）；关闭开关即删除该任务。
  - Desktop 直连 WSL 配置时，若回环端口未就绪，会自动执行 `wsl.exe -d <distro> --exec mgs status --json` 按需唤醒发行版并核验 `runtimeId`。
- **绝不自动修改 `%UserProfile%\.wslconfig`**：全局 `.wslconfig` 影响所有发行版且受 WSL 版本差异影响，Mangosteen 仅在诊断时给出提示，绝不写入 `.wslconfig`。若用户更希望自行手动配置全局空闲超时，可参考 [Microsoft：WSL 高级设置配置（`.wslconfig`）](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)（如 `instanceIdleTimeout=-1`、`vmIdleTimeout=-1`），但 Windows 睡眠/休眠期间仍不承诺后台执行。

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

## 4. 生命周期、Runtime 进程锁/身份、日志与命名空间

```sh
mgs service start
mgs service stop
mgs service restart
mgs service status
mgs service hold [--interval <ms>]
# 既有命令也遵循服务所有权：
mgs start
mgs open
mgs stop
mgs restart
mgs status
```

### 单一所有者进程锁（`runtime.lock`）与持久身份（`runtime.json`）

- **独占进程锁 `<hubDir>/runtime.lock`**（权限 `0600`）：`mgs serve`、`mgs node run` 与前台 `mgs node connect` 在启动执行器与恢复 orphan runs 之前必须获取租约，退出清理完成后释放。锁记录 `{schemaVersion:1, pid, bootId, startTicks, port, instanceNonce}`：
  - Linux 读取 `/proc/sys/kernel/random/boot_id` 与 `/proc/<pid>/stat` 第 22 列（进程启动时间）；macOS 读取 `sysctl kern.boottime` 与 `ps -o lstart= -p <pid>`。
  - 若 `bootId` 不同、`pid === process.pid`、进程已不存在或 `startTicks` 不一致，则判定为过期锁并自动回收（解决 WSL / systemd 冷启动后 PID 复用导致服务无法拉起的问题）。
  - 若另一个实例确实在运行，立即报 `runtime_already_running` 并以**退出码 `78`** 退出。`mgs service install` 与 `mgs node install` 生成的 systemd unit 均包含 `RestartPreventExitStatus=78`，阻止 systemd 循环拉起冲突实例。
  - **注意**：旧版本二进制不识别 `runtime.lock`，因此从旧版 `mgs node` 迁移到完整 Runtime 时必须先停用并卸载旧服务（见 §12）。
- **持久身份 `<hubDir>/runtime.json`**（权限 `0600`）：首次拿到进程锁时原子生成 `{schemaVersion:1, runtimeId}`（UUID v4）。若文件损坏会明确报错 `corrupt_record`，不会静默替换新 ID。`runtimeId`、`protocolVersion` 与 `capabilities`（如 `runtime-id`、`attached-runtime`、`scope-local`）统一暴露在 `mgs status --json`、`/api/health`、`/api/hub/state` 以及节点隧道 hello 握手中。

### 服务控制与命名空间

安装后，既有 `start`/`open`/`stop`/`restart` 由服务管理器处理，不再另起 detached Hub 或直接给托管 PID 发停止信号。`open` 仅在健康后打开浏览器；`start`/`open` 保留当前项目注册语义。显式传入不同端口或非 loopback host 会报错，需重新安装配置。`mgs status` 保留 Hub 信息并增加 `runtimeId`、`capabilities` 与 `service` 状态；`mgs service status` 的 `installed`、`active`（管理器状态）、`healthy`（运行时探针）是不同事实，查询不会启动服务；Linux / WSL2 下还会实时返回 `linger`（`enabled` / `disabled` / `unavailable`），未启用时明确提示断开会话或注销后不保活。需要机器可读结果可加全局 `--json`。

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

备份项目 `.mangosteen/` 及 hubDir 前先停服务，避免复制到不一致状态。恢复时保留业务数据，但不要复用旧 `daemon.json` 中的 PID、`runtime.lock` 或另一机器的 `service.json`/服务定义；在目标用户和机器重新安装服务，并重新验证。不要删除外部 CLI 认证目录。

### 主动选择前台运行

没有可用服务管理器时安装会明确失败。用户可主动选用以下前台方式，但这不是已安装的用户服务：

```sh
bun run serve --root "$HOME"
# 或本地 UI 开发（自动开启 MANGOSTEEN_DEV_WEB=1）：
bun run dev
```

保持终端存活；不要在已托管同一 Hub 时另开此前台进程（同 `<hubDir>` 会触发 `runtime.lock` 冲突并以退出码 `78` 退出）。未安装服务时，`mgs start`/`mgs open` 仍提供原有未托管后台模式。`mgs serve` 默认即为多项目 Hub 模式并监听 `127.0.0.1:4318`（确需单项目模式可传 `--single`，确需随机端口时显式传入 `--port 0`）。

### 桌面自动化

在桌面左栏「全部任务」下打开「自动化」，选择运行设备，点击「新建自动化」。需要该设备运行多项目 Hub，通过本机回环、WSL 或 SSH 回环隧道连接。每条规则只在所选设备运行，不需要打开项目或保持窗口可见。

- **Gitee 工作日晨报**：默认周一至周五 09:00，按所选时区执行，不排除法定节假日。输入 Gitee.com 的 `owner/repo`（每行一个，最多 20 个）和具有用户、仓库与 Issue 读取权限的私人令牌。查询令牌所属用户负责的待办和进行中事项，不限于当天新建。根据类型、标签或标题前缀识别 Bug，其余归为需求；标出逾期和未来 48 小时内到期的事项。截止时间按北京时间显示。
- **Gitee 变更提醒**：默认从启用起每 2 小时查询一次。首次正式运行建立基线，不发历史提醒；以后仅在新分配、移出、状态、优先级或截止日期变化时提醒。查询失败不覆盖上次成功结果。可在保存后点「立即运行」建立基线，手动运行不改变定时计划。
- **对话提问**：在原对话中悬停自己的消息，点「设为自动化」。默认仅手动使用原任务的只读 `/ask`，可编辑问题和频率。试跑和正式运行都会消耗模型额度并将结果写回原对话，不调用 MCP，也不自动改代码。要查询 Gitee，请在编辑器中切换到 Gitee 模板。

Gitee 模板只读调用 Gitee 公共 API v5，不使用模型或 MCP；「试跑」只预览，不保存规则或更新基线。令牌按规则保存在运行设备的 `<hubDir>/automations/`（文件权限 `0600`），不会写进仓库或回显；编辑时留空即保留，删除规则会同时删除其令牌和历史。

暂停后仍可手动运行。设备休眠、Hub 停止或上次运行未结束而错过的计划跳过，不集中补跑。「运行历史」保留最近 30 条记录，可点击事项标题打开 Gitee。启用结果通知时，桌面在线可收到提醒，系统通知受桌面通知偏好控制。退出桌面后，常驻 Hub 仍会调度，稍后可查看历史。

### MCP 服务管理

如需让 Agent 在对话中接入外部工具（如 Gitee、GitHub、Figma、Jira、数据库等），可在「全局设置 → MCP」（按设备节点独立生效）或「项目设置 → MCP」中管理标准 `stdio` / `http` MCP Server。

- 配置与密钥（环境变量 / HTTP 请求头）仅保存在对应设备的 `<hubDir>/mcp.json` 与 `<hubDir>/mcp-projects/<hash>.json`（权限 `0600`），**绝不写入仓库文件**，也不会回显给浏览器；
- 会话启动时将通过 ACP `mcpServers` 与 Codex `config.mcp_servers` 原生注入给底层 Agent。

## 6. 多设备出站共享（`mgs node export`）、SSH 转发与无头节点（`mgs node`）

### 6.1 完整 Runtime 出站共享（推荐：桌面直连 + 手机聚合共享）

当开发机（如 WSL2）已运行独立常驻 Runtime（`mgs service install`）时，若同时希望在手机端经聚合入口（如 Ubuntu）看到该机器上的项目，使用**显式出站共享**，与本机 Web/Desktop 共用同一个 `HubExecutor` 和 `RuntimeEventBus`，**绝不**再安装第二个 `mgs node run` 服务：

1. 在聚合入口 Hub（如 Ubuntu）注册节点并获取独立令牌（`mgs nodes add <id>` 或 Web UI「全局设置 → 设备节点」；主控侧仅存 scrypt 哈希于 `<hubDir>/nodes.json`，权限 `0600`）。
2. 在本机 Runtime 写入连接凭据并显式开启共享：

```sh
# 1) 写入上游连接凭据（<hubDir>/node_client.json，权限 0600），不启动第二个进程
mgs node connect http://127.0.0.1:14318 --id wsl --token <令牌> --save-only

# 2) 显式启用出站共享（原子写入 <hubDir>/node_export.json，并通过本机回环重载）
mgs node export enable

# 3) 查看共享与真实连接状态（服务离线时诚实报告"服务不可达"，不误报已连接）
mgs node export status --json

# 4) 停用出站共享（幂等移除 node_export.json 并重载断开上游，不影响本机任务/终端/预览）
mgs node export disable
```

- **配置文件为唯一事实来源 + 回环显式重载**：
  - `mgs node export enable` 先校验 `node_client.json`，再在锁保护下原子写入 `<hubDir>/node_export.json`（`{schemaVersion:1, hubUrl, nodeId}`，权限 `0600`，不复制令牌）；若本机服务可达，调用仅限本机的 `POST /api/hub/node-export/reload` 立即生效；服务未运行时提示「下次启动时生效」。不使用文件监听，也不做定期轮询。
  - `mgs node export status` 调用仅限本机的 `GET /api/hub/node-export`，返回 `{enabled, connected, nodeId, hubUrl, error}`（绝不回显令牌）。
  - **明文非回环拦截**：若 `hubUrl` 为非回环的明文 `http://` 或 `ws://`，`enable` 默认报错拒绝并建议改用 SSH 转发或 WireGuard；仅当确认处于受信任局域网并显式传入 `--allow-insecure-lan` 时放行。
  - 仅完整多项目 Runtime 加载 `node_export.json`（`--single` 模式不加载），默认关闭共享。上游断线或停用共享只释放隧道与订阅，绝不中断本机正在运行的任务、PTY、预览或桌面端连接；重连后先同步全量快照。

### 6.2 WSL → Ubuntu 加密链路：`ssh -L` systemd user unit（默认推荐）

不要让节点隧道走明文局域网 `ws://`，也**绝不**走公网域名的 `/ws/node`。推荐在 WSL 中使用 `systemd --user` 维持一条持久 `ssh -L` 转发（复用已有 SSH 密钥，无需 `sudo`）：

```ini
# ~/.config/systemd/user/mangosteen-node-ssh-tunnel.service
[Unit]
Description=Mangosteen SSH Forward to Ubuntu Hub
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:14318:127.0.0.1:4318 <ubuntu-ssh-host>
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

> 若 Ubuntu Hub 仅绑定在特定私网/WireGuard IP（而非 `127.0.0.1`），将上述目标地址 `127.0.0.1:4318` 替换为 Ubuntu 实际监听地址。启用命令：`systemctl --user daemon-reload && systemctl --user enable --now mangosteen-node-ssh-tunnel.service`。随后将 WSL 的 `node_client.json` `hubUrl` 指向 `http://127.0.0.1:14318`。若 Windows/WSL 本身已是 WireGuard peer，也可直接指向 WireGuard 私网地址。

### 6.3 挂接隧道（Attached Runtime）安全边界

- **一律非本机信任（`isLocal=false`）**：通过出站隧道发来的请求复用 `runtimeRole: "node"` 受限视图，并**强制按 `isLocal=false` 处理**；即便 WSL → Ubuntu 经 `ssh -L` 转发使连接源看起来来自回环地址，也不会继承任何本机权限。
- **禁止越权与递归控制**：经隧道视图调用二跳/嵌套节点代理、节点管理、`/api/hub/restart` 或 `/api/hub/upgrade` 一律返回 `capability_unsupported`。重启和升级必须直连所属 Runtime 本身执行。
- **终端与预览隔离**：远程终端在 HTTP 与 WebSocket 两侧均检查所属 Runtime 的 `terminal.allowRemote`（关闭时断开远程终端流而不杀本机 PTY）；沙箱预览继续通过 `touchActivePort` 仅放行 `PreviewManager` 活跃端口防 SSRF。
- **作用域隔离**：发往上游的事件仅限本机注册项目、运行与审批，排除回流远端事件及 WSL 本机通用会话（手机端仍使用聚合入口的通用会话）。

### 6.4 传统无头执行节点（`mgs node`，与完整 Runtime 互斥）

仅在**不需要本机 Web/Desktop 直连**的纯远端机器上使用无头节点模式（与完整 Runtime 共用同一 `<hubDir>` 时会被 `runtime.lock` 以退出码 `78` 阻止；`scripts/install.sh --node-join` 检测到已有完整 Runtime 时会自动改用 `node export enable`）：

```sh
# 写入节点配置（<hubDir>/node_client.json，权限 0600），不占用前台终端
mgs node connect http://<主控地址>:4318 --id <nodeId> --token <令牌> --save-only
# 如远端 Agent CLI 需要代理，先在当前 shell 导出 http_proxy/https_proxy/all_proxy/no_proxy
# Linux / WSL2 默认尝试无 sudo 启用 linger（可加 --no-linger 跳过）
mgs node install
mgs node status
```

- **生命周期管理**：支持 `mgs node start / stop / restart / status / uninstall`；macOS 使用独立 LaunchAgent，Linux/WSL2 使用独立 `systemd --user` unit（同样含 `RestartPreventExitStatus=78`），不监听任何 TCP 端口。重装失败时会自动回滚恢复既有配置与运行状态。
- **按设备独立配置**：每个节点/Runtime 可独立刷新本机 CLI、管理模型可见性与自定义 ACP Agent；飞书渠道也会按设备独立记住 `/model` 选择。
- **远端沙箱预览与跨设备转入**：远端启动沙箱预览后，聚合入口自动分配独立动态端口穿透 HTTP（含 Cookie/重定向）与 WebSocket；通用会话支持跨设备直接转入在线节点项目（自动搬运 `plan.md`、`handoff.md`、摘要与附件）。
- **令牌轮换与吊销**：在聚合入口重置令牌或移除节点后，既有在线隧道会被自动断开，需使用新令牌重新执行 `mgs node connect ... --save-only` 并重新加载/重启（完整 Runtime 执行 `mgs node export enable`；无头节点执行 `mgs node restart`）。

## 7. Windows / WSL2 边界

Windows 浏览器与 Mangosteen Desktop 访问 WSL2 Runtime 依赖 WSL2 localhost forwarding 及实际网络配置。在 PowerShell 检查：

```powershell
Invoke-RestMethod http://localhost:4318/api/health
```

再打开 `http://localhost:4318`（或使用 Desktop 直连该 WSL 配置），确认 Web 真实加载、`/api/health` 返回 `runtimeId` 且 WebSocket 已连接。连接失败应检查发行版是否启动（Desktop 连接时会自动通过 `wsl.exe -d <distro> --exec mgs status --json` 唤醒）、用户服务是否 active/healthy、端口及 WSL 网络配置；不要以绑定 `0.0.0.0` 作为故障回退。登录、自动启动或网络测试失败不能标记为“已支持成功”。

## 8. 目标机器验收清单

使用空闲端口（如 14318）、独立临时 hubDir 和临时 Git 项目，所有命令明确传入同一 `MANGOSTEEN_HUB_DIR`，不操作用户原有服务：

1. 记录平台、Bun 版本；初始化临时项目，deploy → `mgs service status`，确认 `installed`/`active`/`healthy` 全 true，确认 `mgs status --json` 返回非空 `runtimeId` 与 `capabilities`，再运行 `mgs check`，逐项 PASS。
2. 浏览器确认实际 Web 而非 fallback，能添加/切换项目且 WebSocket 已连接；不必触发付费 Agent 任务。
3. **单一所有者进程锁验收**：在服务运行中尝试对同一 `MANGOSTEEN_HUB_DIR` 启动第二个 `mgs serve` 或 `mgs node run`，确认立即报错 `runtime_already_running` 并以退出码 `78` 退出；确认 systemd unit 含 `RestartPreventExitStatus=78`；模拟冷启动后的过期锁（`bootId` 不一致或已退出 PID），确认可自动回收并正常启动。
4. `mgs stop` 后至少等 6 秒，确认端口仍不可达；`mgs open` 通过管理器恢复且只有一个 Hub；restart 后恢复健康。
5. 重复 install，确认健康 PID 不变。仅对专用测试 Hub 注入崩溃，确认管理器自动恢复；不要对真实任务进程操作。
6. **Linux / Ubuntu 断开 SSH 保活验收**（覆盖 `mgs service` 与 `mgs node`）：
   - 在 SSH 会话中执行 `mgs service install`（或 `mgs node install`），检查 `status --json` 中的 `linger` 字段。若允许无 `sudo` 启用应为 `enabled`；受 polkit 限制降级为 `disabled` 时确认输出可复制的 `sudo loginctl enable-linger <user>`，手动执行后变为 `enabled`。
   - 记录当前进程 PID，断开该用户的**全部** SSH / 登录会话，等待至少 30 秒，重新登录后核对 PID 未变化且服务保持健康/在线。
   - 验证 `--no-linger` 不关闭已启用的 linger。
7. **macOS / WSL2 保活与出站共享验收**：
   - macOS 重新登录后检查服务恢复。
   - WSL2 开启 Desktop「登录后保持此 WSL 在线」任务（运行 `mgs service hold`），关闭全部 WSL 终端窗口并退出 Desktop 等待至少 60 秒，从 PowerShell 运行 `wsl --list --running` 与 `Invoke-RestMethod http://localhost:<port>/api/health` 确认发行版与 Runtime 持续在线；同时验证 `mgs node export status --json` 与聚合入口访问正常。Windows 睡眠不纳入后台执行承诺。
8. uninstall 后确认管理器不再注册且端口关闭（Linux 下确认不关闭已有 linger），项目和 Hub 数据仍在，再清理自己创建的临时资源。

必须分别记录 macOS、真实 Linux systemd user 会话及真实 WSL2 的结果。无 systemd 容器或注入的管理器测试不能替代实机验收；不可达环境应标记“未验证”，不能宣称跨平台运行已证实。

## 9. 独立单文件二进制分发、安装脚本与桌面端多 Runtime

除源码目录部署（`bun run deploy`）外，Mangosteen 支持构建自包含单文件 `mgs` 二进制（内嵌预构建前端 Web UI 资源，目标机器无需预装 Bun 或 `git clone`）：

```sh
# 在当前平台编译单文件二进制并生成 dist/manifest.json（含 SHA256）
bun run build:binary

# 终端一键安装并启动独立 Runtime（自动识别 macOS / Linux / WSL2，无 sudo）
curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- --hub

# 从旧版无头 mgs node 安全迁移到完整 Runtime（自动检查活动任务、0700 备份、停卸旧 node、安装 Hub 并恢复出站共享）
curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- --hub --migrate-node

# 在已有完整 Runtime 上显式配置出站共享（不安装 mgs node run）
curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- \
  --node-export http://127.0.0.1:14318 --node-id wsl --node-token <令牌>
```

- **`scripts/install.sh` 安全升级与迁移标志**：
  - `--migrate-node`：与 `--hub` 搭配使用时，先检查是否存在活动任务（有运行中任务则拒绝迁移）；以 `0700` 权限备份 `<hubDir>` 配置文件（`hub.json`、`node_client.json`、`node_export.json`，文件 `0600`，绝不打印令牌）至 `<hubDir>/backups/pre-runtime-migration-<timestamp>/`；停止并卸载旧 `mgs node` 服务（必要时从备份恢复 `node_client.json`）；安装完整 `mgs service`；若设置了 `--enable-export` 或迁移前存在 `node_client.json`，自动运行 `mgs node export enable`（仅在显式传入 `--allow-insecure-lan` 时透传该参数）。
  - `--node-export [<hubUrl>]`：在已有完整 Runtime 上通过 `mgs node connect --save-only` + `mgs node export enable` 配置出站共享，绝不安装 `mgs node run`。
  - `--node-join <hubUrl> --node-id <id> --node-token <token>`：若目标机器已安装/运行完整 `mgs service` Runtime，自动切换为 `node connect --save-only` + `node export enable`，绝不并行安装第二个 `mgs node` 服务；仅在无完整 Runtime 时安装无头 `mgs node`。
  - `--allow-insecure-lan`：仅在显式传入时转发给 `mgs node export enable`。
  - **源码安装保护**：若目标 `mgs` 路径为指向 `*.ts` 的符号链接（如 `bun link`），跳过二进制覆盖，避免破坏本地源码开发环境。
- **CI 发布产物**：[.github/workflows/release.yml](../.github/workflows/release.yml) 在推送 `hub-v*` tag 或手动 `workflow_dispatch` 时构建 `mgs-linux-x64`、`mgs-linux-arm64`、`mgs-darwin-arm64`、`mgs-windows-x64.exe`，并同步产出 `manifest.json`、`install.sh` 与 `install.ps1`。
- **桌面端开箱即用种子打包**：[.github/workflows/desktop-release.yml](../.github/workflows/desktop-release.yml) 构建 Windows（NSIS/MSI）与 macOS（DMG）安装包时同步内嵌对应平台的 `mgs` 种子二进制（`seed/mgs-seed.exe` / `seed/mgs-seed`），首次启动自动落盘至标准用户目录并离线初始化本机工作空间。
- **桌面端多 Runtime 直连架构**：
  - **单固定端口 `*.localhost` 子域名 Bridge**：Desktop 仅监听一个持久化固定端口，按配置分配 `p-<profileId 短哈希>.localhost` 子域名路由，天然隔离不同设备的 `localStorage` 与 Cookie（Web 端存储键同时叠加 `runtimeId` 前缀作第二道防线），并按 Host 与连接代次注入对应配置钥匙串中的 Bearer 凭据，彻底杜绝切换设备时的迟到请求串台。（若特定平台的 WebView 不支持 `*.localhost`，退回为按配置持久化固定端口。）
  - **`?scope=local` 本机视图与身份绑定**：Desktop 详情与工作空间聚合请求强制附带 `scope=local`（`/api/hub/state?scope=local`、`/api/hub/attention?scope=local`、`/ws?scope=local`），确保 Ubuntu 上代理的 `wsl::demo` 不会与直连 WSL 重复出现；首次可信连接将 `profileId` 与 `runtimeId` 绑定，若目标 ID 异常变更则进入 `identity_mismatch` 阻断写入；缺少 `scope-local` 能力的旧服务标为 `upgrade_required` 并以单机模式打开。
  - **统一工作空间首页（Workspace Home）**：内置页面并发维持各已加入设备的独立隧道与 watcher，统一呈现跨设备收件箱、全部项目列表、每台设备的 4 项独立状态（本机服务 / 桌面直连 / 手机出站共享 / 保活）、多设备快捷栏与托盘，并支持带 `runtime=<uuid>` 参数的深链 `mangosteen://open?runtime=<uuid>&project=...&task=...`。
  - **一键安装、迁移与升级**：支持对 WSL2/SSH 设备一键部署/升级独立 Runtime、一键迁移旧节点与切换手机出站共享；目标已有最新版本 `mgs` 时支持纯离线直连，不依赖访问 GitHub。

## 10. 产品版本与双轨发布规范

- **产品版本与存储 Schema 解耦**：Hub 与 Desktop 均采用标准语义化版本（`MAJOR.MINOR.PATCH`，自 `1.0.0` 起），仅反映对外产品发布节奏，不跟随内部架构演进或磁盘存储格式编号（`schemaVersion`）跳变。
- **双轨 Git Tag 约定**：
  - **Hub / CLI**：推送 `hub-v<version>`（如 `hub-v1.2.0`）触发 [.github/workflows/release.yml](../.github/workflows/release.yml)，构建各平台单文件二进制、`manifest.json` 与 `install.sh` 并创建草稿 Release。
  - **Desktop 客户端**：推送 `desktop-v<version>`（如 `desktop-v1.1.0`）触发 [.github/workflows/desktop-release.yml](../.github/workflows/desktop-release.yml)，构建 Windows（NSIS/MSI）与 macOS（DMG）安装包并创建草稿 Release。
- **版本单一事实来源**：
  - Hub / CLI 运行时与协议握手统一读取根目录 `package.json` 的 `version`（编译二进制时内嵌至 `embedded_web_assets`）。
  - Desktop 版本需同步更新 `apps/desktop/package.json`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/tauri.conf.json` 与 `apps/desktop/src-tauri/Cargo.lock`。

## 11. 外网移动访问（HTTPS 网关 + WireGuard → 可选聚合入口）

Mangosteen 桌面端直连各台 Runtime，而移动端继续沿用单一公网域名与一台常在线的聚合入口 Runtime（通常为 Ubuntu，默认端口 `4318`）：视口宽度 `< 768px` 自动呈现专为触屏优化的单栏 `MobileShell`（收件箱、全项目、完整对话/新建任务/审批/交付、底部 Sheet 承载变更/计划/检查），`>= 768px` 呈现宽屏桌面工作台，并在设置菜单支持手动切换「自动 / 移动版 / 桌面版」。历史远端深链（如 `/?project=wsl%3A%3Ademo&task=task-abc123`）继续由聚合入口解析并经出站隧道路由到对应 Runtime。

推荐采用 **公网 ECS HTTPS 反向代理 + 双因素认证网关（如 Authelia）+ 私有 WireGuard 隧道** 架构：

1. **网络与加密边界**：
   - ECS 与 Ubuntu 聚合入口之间建立点对点 WireGuard 隧道，双端防火墙（`nftables` / `ufw`）仅允许中转机隧道 IP 访问 Ubuntu 端口 `4318`，继续阻断 SSH、开发预览等其他端口；公网不直接暴露内网机器。
   - **重要安全边界**：公网 ECS 负责终止 HTTPS，**WireGuard 保护的是 ECS → Ubuntu 这一段链路，而非手机到 Runtime 的端到端加密**。ECS 不安装 Mangosteen，不保存项目注册表、执行凭据或任务数据。
   - Ubuntu 通过出站隧道转发到其他 Runtime（如 WSL）的请求一律按 **`isLocal=false`** 处理（详见 §6.3）。
2. **公网网关（Nginx + Authelia 2FA）**：
   - 强制 HTTPS 与单用户双因素认证及登录限流；
   - 仅向聚合入口透传会话 Cookie（`mgs_session`），不透传网关 Cookie，并**清除外部传入的 `Authorization` 头**；
   - **封禁公网 `/ws/node`（强制返回 `404`）**，禁止公网直接接入节点隧道；为 `/ws`（及按需 `/ws/terminal`）配置 WebSocket 升级与长超时（如 `3600s`）；
   - 页面导航 `/` 未认证时 `302` 跳转认证页；`/api/` 与 `/ws` 未认证时返回 `401` 并附带 `X-Mgs-Gateway-Auth: required` 响应头，前端检测到后自动刷新顶层页面完成重新认证并保留 `?project=&task=` 路由。
3. **聚合入口配置**：
   - 在服务环境中配置 `MANGOSTEEN_ALLOW_ORIGINS=https://mgs.example.com` 放行外网同源请求；
   - 如不希望在外网开放 Web 终端，在各台 Runtime 的全局设置中将 `terminal.allowRemote` 保持关闭（`false`）；
   - 飞书与外部 webhook 仍由聚合入口统一汇总，将 `publicBaseUrl` 设为 `https://mgs.example.com`（不在 WSL 上重复配置同一飞书渠道），即可从飞书消息直接点击打开手机端 `MobileShell` 对应任务。

### Authelia 会话超时与移动端保活配置

Authelia 默认会话参数为 `inactivity: '5m'`、`expiration: '1h'`，且 Nginx `auth_request` 仅在新建 HTTP 请求时触发，不会因已建立的 WebSocket `/ws` 流量刷新活跃计时。在手机端切后台、锁屏或长时间查看流式输出时，默认配置会导致每隔几分钟即触发网关过期重登。

Mangosteen 前端已内置前台 HTTP 保活（页面可见且在线时每 `180s` 发送轻量 `GET /api/auth/status` 刷新网关活跃窗口，切后台或离线时自动暂停省电）以及并发 `401` 单次刷新防抖；但设备锁屏或挂起后的长期免重登仍需在 Authelia 侧调大会话有效期并配置持久化存储：

```yaml
session:
  secret: "<至少 32 字节随机密钥>"
  cookies:
    - domain: "example.com"          # 配置根域名，确保认证子域与 mgs.example.com 共享 Cookie
      authelia_url: "https://auth.example.com"
      inactivity: "7d"               # 替代默认 5m，避免手机切后台/锁屏后几分钟即超时
      expiration: "14d"              # 替代默认 1h
      remember_me: "30d"             # 勾选 Remember Me 后的长效会话
  redis:                             # 推荐 Redis 持久化会话（避免内存会话在重启后全部失效）
    host: "127.0.0.1"
    port: 6379

storage:
  local:
    path: "/config/db.sqlite3"       # 持久化 SQLite 存储（或 PostgreSQL/MySQL）
```

移动端使用注意：

- 登录 Authelia 时勾选 **Remember Me**，会话才会应用 `remember_me: '30d'`。
- **iOS PWA Cookie 隔离**：iOS Safari 与「添加到主屏幕」的独立 PWA 各自拥有隔离的 Cookie 容器；首次添加到主屏幕启动时需在 PWA 内单独完成一次 Authelia 登录并勾选 Remember Me，此后即可独立持久保持会话。

## 12. M1 迁移与安全回滚操作手册（Ubuntu → Desktop → WSL）

本手册用于将现有「Ubuntu 主控 + WSL 无头 `mgs node`」平滑升级为「每台设备独立 Runtime + 桌面直连 + 手机沿用聚合入口」架构。建议先在隔离的临时 `MANGOSTEEN_HUB_DIR` 上演练一遍，再安排生产维护窗口。

### 12.1 前置准备与状态记录

1. 备份当前可用的 Desktop 安装包与桌面配置，以及 Ubuntu、WSL 的旧 `mgs` 二进制与用户服务参数。
2. 分别在 Ubuntu 和 WSL 记录：用户名、实际 `hubDir`、监听地址与端口、WSL 发行版名称、节点 ID、代理环境变量，以及一条可正常打开的手机端深链（如 `https://mgs.example.com/?project=wsl%3A%3Ademo&task=...`）。**切勿在终端日志或工单中打印任何令牌或密码。**
3. 核实 Windows 可访问 WSL 回环端口（`http://localhost:4318`），并确认从 SSH 侧可访问 Ubuntu Hub 实际监听地址（若 Ubuntu 仅绑定内网/WireGuard IP，后续转发目标须使用该地址，切勿改写网关依赖的监听地址）。

### 12.2 步骤一：先升级 Ubuntu Runtime

1. 保持原 `hubDir`、节点注册（`nodes.json`）、监听地址与 ECS/WireGuard 网关配置不变，将 Ubuntu 的 `mgs` 升级至新版本（`v1.2.0+`）并重装/重启服务：

   ```sh
   # 二进制安装用户：
   curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- --hub --host <原监听地址> --port <原端口>
   # 或源码部署用户：
   mgs stop && bun run deploy
   ```

2. 验证：
   - `mgs status --json` 返回非空 `runtimeId` 且 `capabilities` 包含 `runtime-id`、`attached-runtime`、`scope-local`；
   - `systemctl --user cat <hub-unit>` 确认已包含 `RestartPreventExitStatus=78`；
   - 旧版 WSL `mgs node` 仍保持在线，原手机端历史深链可正常打开。
   - **严禁**在 Ubuntu 上另起第二套 Hub。

### 12.3 步骤二：升级 Mangosteen Desktop

1. 安装新版 Mangosteen Desktop（`v1.1.0+`）。
2. 启动后核对已有 Ubuntu SSH 配置可正常直连、完成 `runtimeId` 身份绑定并以 `scope=local` 视图加载（不重复混入远端节点项目）。

### 12.4 步骤三：迁移 WSL（旧无头节点 → 独立 Runtime + 出站共享）

1. **确认空闲**：确保 WSL 上无正在执行的任务、待处理审批或需保留的 PTY/沙箱预览，并记录 `mgs node status --json`。
2. **执行迁移**（以下二选一：一键脚本/桌面迁移，或手动分步）：
   - **方式 A（推荐：一键脚本迁移）**：

     ```sh
     # 自动校验无活动任务 → 0700 备份 hub.json/node_client.json/node_export.json → 停卸旧 mgs node → 安装完整 Runtime → 恢复出站共享
     curl -fsSL https://raw.githubusercontent.com/Jackie733/mangosteen/main/scripts/install.sh | sh -s -- --hub --migrate-node --host 127.0.0.1 --port 4318
     ```

     > 若迁移前 `node_client.json` 指向非回环明文局域网地址，建议先按第 4 步切换为 `ssh -L` 回环转发后再执行 `mgs node export enable`；仅在明确信任局域网时追加 `--allow-insecure-lan`。

   - **方式 B（手动分步迁移）**：

     ```sh
     # 1) 停止旧无头节点并确认已退出
     mgs node stop
     mgs node status --json

     # 2) 一致性备份 hubDir 关键配置（mode 0700，绝不打印令牌）及本机项目 .mangosteen/
     TS="$(date -u +%Y%m%dT%H%M%SZ)"
     (umask 077 && mkdir -p "$HOME/.mangosteen-hub/backups/pre-runtime-migration-$TS")
     for f in hub.json node_client.json node_export.json; do
       [ -f "$HOME/.mangosteen-hub/$f" ] && (umask 077 && cp "$HOME/.mangosteen-hub/$f" "$HOME/.mangosteen-hub/backups/pre-runtime-migration-$TS/$f")
     done

     # 3) 卸载旧节点服务，核实 node_client.json 仍在（若丢失则从备份恢复）
     mgs node uninstall
     ls -la "$HOME/.mangosteen-hub/node_client.json"

     # 4) 升级二进制并安装独立 Runtime（同用户、同 hubDir、保留代理环境变量，不搬迁项目目录）
     mgs service install --host 127.0.0.1 --port 4318
     ```

3. **验证本机 Runtime 与桌面直连**：
   - 在 WSL 检查 `mgs service status --json` 与 `mgs status --json`（确认 `runtimeId` 已生成且服务健康）；
   - 在 Windows PowerShell 验证 `Invoke-RestMethod http://localhost:4318/api/health`；
   - 在 Desktop 添加/绑定该 WSL 配置加入工作空间，并按需在设备页开启**「登录后保持此 WSL 在线」**（注册 `mgs service hold` 登录任务）。
4. **启用 WSL → Ubuntu SSH 转发并开启出站共享**：
   - 按 §6.2 在 WSL 安装并启动 `mangosteen-node-ssh-tunnel.service`（转发 `127.0.0.1:14318` → Ubuntu Hub）；
   - 若此前 `node_client.json` 指向局域网直连地址，更新为转发地址（使用既有节点 ID 与令牌）：

     ```sh
     mgs node connect http://127.0.0.1:14318 --id <原nodeId> --token <令牌> --save-only
     ```

   - 确认本机项目完整后启用出站共享并双向核验：

     ```sh
     mgs node export enable
     mgs node export status --json
     ```

   - 在 Ubuntu 设备页确认同一节点 ID 重新上线，且原手机端深链可继续打开同一任务。

### 12.5 步骤四：核心双路径验收

- **路径 1（无 Ubuntu / 无 ECS）**：断开 Ubuntu 与 ECS 后冷启动 Windows，打开 Desktop，确认无需等待 SSH 超时即可直接进入 WSL 查看项目并创建本地任务。
- **路径 2（无桌面进程）**：完全退出 Desktop，确认手机端通过原 HTTPS 域名 + WireGuard 仍可同时访问 Ubuntu 与 WSL 的项目和审批（WSL 由登录保活任务与 `ssh -L` unit 维持在线）。

### 12.6 安全回滚流程（Rollback）

出现以下任一情况应立即停止迁移并回滚：身份不匹配、项目缺失、原手机链路持续无法恢复、存在双执行器并发风险。

> 若仅本机 Runtime 正常而上游共享暂时断连，可保持本机运行（界面显示「共享已断开」），排查 SSH 转发或网络后再验收，无需回滚。

按以下严格顺序回滚：

1. **停止写入**：暂停新增任务/操作，等待 WSL 上在途任务执行完成。
2. **关闭出站共享**：在 WSL 运行 `mgs node export disable`。
3. **停用并卸载新装 WSL Runtime 服务**：运行 `mgs service stop && mgs service uninstall`，确认进程已完全退出且 `runtime.lock` 已释放。
4. **恢复旧二进制与连接配置**：恢复旧版 `mgs` 二进制及备份目录中的 `node_client.json`（权限 `0600`）。**切勿**用迁移前快照覆盖迁移后新产生的任务数据，也**切勿**跨机器复制 `runtime.lock`、`daemon.json` 或 `service.json`。
5. **恢复无头节点服务**：运行 `mgs node install`，检查 `mgs node status --json`，在 Ubuntu 与手机端复查历史深链恢复正常。
6. **按需恢复桌面配置**：如有需要恢复旧版 Desktop 配置。Ubuntu 侧可保持已升级版本（向下兼容旧节点）；Windows 登录保活任务亦可安全保留。
