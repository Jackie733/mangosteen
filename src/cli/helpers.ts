import { canonicalRoot } from "../core/fs.ts";
import { defaultHubPort } from "../core/shell.ts";

export function resolveDefaultRoot(): string {
  return canonicalRoot(process.cwd());
}

export function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export function helpText(): string {
  const defaultPort = defaultHubPort();
  return [
    "Mangosteen — 对话驱动的异步多 Worktree 指挥台",
    "",
    "用法：mgs <command> [options]",
    "",
    "常用命令：",
    "  mgs open [--general]                                     启动（如未运行）并打开 Web 工作台（--general 直达通用会话）",
    `  mgs start [--port ${defaultPort}] [--host 127.0.0.1]               后台启动 Hub（不打开浏览器）`,
    "  mgs stop                                                 停止后台 Hub",
    "  mgs restart                                              重启后台 Hub",
    "  mgs status                                               查看 Hub 与系统服务运行状态",
    "  mgs check [--url <origin>] [--root <path>]               验证运行中 Hub 的 HTTP/WS/CLI 健康状态",
    `  mgs serve [--port ${defaultPort}] [--host 127.0.0.1] [--single]    前台运行 Hub 服务（默认多项目 Hub）`,
    "  mgs init [--name <name>] [--privacy local|tracked]       初始化当前目录为 Mangosteen 项目",
    "  mgs tasks [--general] [--scope open|closed|all] [--json] 列出当前项目任务或通用会话",
    "  mgs diagnose [--bundle [path]] [--days N] [--task <id>]  输出或导出脱敏离线诊断包（支持 --keep-home）",
    `  mgs service install [--port ${defaultPort}] [--host 127.0.0.1] [--no-linger] [--clear-proxy]  安装并启动本机常驻用户级服务`,
    "  mgs service status | start | stop | restart | password | hold | uninstall  管理本机常驻用户级服务或 WSL 保活",
    "  mgs nodes add <id> [--name <显示名>] [--hub <url>]       在主控 Hub 注册远端执行节点并生成接入命令",
    "  mgs nodes list | rotate-token <id> | remove <id>         管理已注册的远端执行节点",
    "  mgs node connect <hubUrl> --id <id> --token <token>      将当前设备作为无头执行节点接入主控 Hub（支持 --save-only）",
    "  mgs node export enable [--allow-insecure-lan] | disable | status  显式管理本机 Runtime 的出站节点共享",
    "  mgs node run | install [--no-linger] [--clear-proxy] | status | start | stop | restart | uninstall  运行或托管本机执行节点常驻服务",
    "  mgs mobile status | pair | approve | reject | list | revoke | relay | bark  管理 iOS 端配对、加密中继与 Bark 推送",
    "  mgs version [--json]                                     查看当前 Runtime 版本与构建信息",
    "",
    "全局参数：",
    "  --root <path>    指定目标项目根目录",
    "  --json           以 JSON 格式输出",
    "  --version        显示版本号",
    "  --help           显示帮助信息",
  ].join("\n");
}
