import { MangosteenError } from "../core/errors.ts";
import { ensureGeneralWorkspaceInitializedSync, initProject, listTasks } from "../core/engine.ts";
import { normalizeOutputLanguage } from "../core/language.ts";
import { GENERAL_WORKSPACE_ID } from "../core/types.ts";
import { collectDiagnostics, writeDiagnosticsBundle } from "../hub/diagnostics.ts";
import {
  createRegisteredNode,
  listRegisteredNodes,
  readNodeClientConfig,
  removeRegisteredNode,
  rotateRegisteredNodeToken,
  writeNodeClientConfig,
} from "../hub/nodes/node_registry.ts";
import { startMangosteenNode } from "../hub/nodes/node_runtime.ts";
import { isAutoRegistrableProjectRoot, readDaemonInfo, readHubConfig, registerHubProject, resolveHubDir } from "../hub/registry.ts";
import { ensureAuthCredentials, isLoopbackBind, resetAuthPassword } from "../server/auth.ts";
import { configureRemoteGrant, disableRemote, readRemoteConfig, revokeRemoteSessions, setRemotePassword } from "../server/remote_config.ts";
import { startMangosteenServer } from "../server/index.ts";
import { resolveForegroundServePort, type ParsedArgs } from "./args.ts";
import { runDeploymentCheck } from "./check.ts";
import { getDaemonStatus, isDaemonHealthy, lanUrlFor, openUrlInBrowser, startDaemon, stopDaemon } from "./daemon.ts";
import { printJson } from "./helpers.ts";
import { requestLocalHubJson } from "./hub_http.ts";
import { formatLingerStatusLines } from "./linger.ts";
import { createNodeServiceManager, type NodeServiceAction } from "./node_service.ts";
import type * as userService from "./service.ts";

export type CliServices = Pick<typeof userService, "readServiceInstallation" | "installUserService" | "controlUserService"> & {
  nodeService?: Pick<ReturnType<typeof createNodeServiceManager>, "control">;
};

function localBrowserUrl(url: string): string {
  return url.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
}

function formatServiceStatusLines(action: string, result: userService.ServiceStatus): string {
  if (!result.installed) {
    return action === "uninstall"
      ? "Mangosteen 用户服务已卸载（项目与 Hub 数据均已保留）。"
      : "Mangosteen 用户服务未安装（运行 mgs service install 或 bun run deploy 安装）。";
  }
  const lines: string[] = [];
  const stateLabel = result.healthy ? "运行中（健康）" : result.active ? "已启动（未通过健康检查）" : "已停止";
  const prefix =
    action === "install"
      ? "Mangosteen 用户服务已安装并启动"
      : action === "restart"
        ? "Mangosteen 用户服务已重启"
        : action === "stop"
          ? "Mangosteen 用户服务已停止"
          : action === "start"
            ? "Mangosteen 用户服务已启动"
            : `Mangosteen 用户服务状态：${stateLabel}`;
  lines.push(action === "status" ? prefix : `${prefix}（${stateLabel}）`);
  if (result.manager && result.id) lines.push(`  服务标识：${result.id} (${result.manager})`);
  if (result.url) lines.push(`  本机地址：${localBrowserUrl(result.url)}`);
  if (result.lanUrl) lines.push(`  局域网地址：${result.lanUrl}`);
  lines.push(...formatLingerStatusLines(result.linger, result.lingerWarning));
  if (result.generatedPassword) {
    lines.push("");
    lines.push(`  已生成局域网访问密码：${result.generatedPassword}`);
    lines.push("  请妥善保存；浏览器登录或使用 Authorization: Bearer 访问时输入此密码即可。");
  }
  return lines.join("\n");
}

export async function executeCliCommand(
  parsed: ParsedArgs,
  root: string,
  asJson: boolean,
  services: CliServices,
): Promise<number> {
  const { command, positionals, flags } = parsed;

  switch (command) {
    case "init": {
      const name = typeof flags.get("name") === "string" ? (flags.get("name") as string) : undefined;
      const privacy = flags.get("privacy") === "tracked" ? "tracked" : "local";
      const outputLanguage =
        typeof flags.get("lang") === "string" ? normalizeOutputLanguage(flags.get("lang") as string) : undefined;
      const project = await initProject(root, {
        name,
        privacyMode: privacy,
        outputLanguage,
      });
      if (asJson) printJson({ project });
      else process.stdout.write(`已初始化 Mangosteen 项目：${project.name} (${root})\n`);
      return 0;
    }

    case "tasks":
    case "list": {
      const scope =
        flags.get("scope") === "closed" || flags.get("scope") === "all"
          ? (flags.get("scope") as "closed" | "all")
          : "open";
      const useGeneral = flags.get("general") === true;
      const targetRoot = useGeneral ? ensureGeneralWorkspaceInitializedSync().root : root;
      const items = listTasks(targetRoot, { scope });
      if (asJson) {
        printJson({ items, ...(useGeneral ? { projectId: GENERAL_WORKSPACE_ID } : {}) });
      } else if (items.length === 0) {
        process.stdout.write(useGeneral ? "暂无通用会话。\n" : "暂无任务。\n");
      } else {
        for (const item of items) {
          const diff =
            !useGeneral && item.diffStats.filesChanged > 0
              ? ` (+${item.diffStats.additions} -${item.diffStats.deletions})`
              : "";
          process.stdout.write(`[${item.derivedStatus}] ${item.id}  ${item.title}${diff}\n`);
        }
      }
      return 0;
    }

    case "remote": {
      const action = positionals[0];
      const dir = resolveHubDir();
      const allowed = action === "enable" ? ["bind", "peer", "port", "origin", "projects", "json"] :
        action === "allow" ? ["project", "actions", "model", "confirm-isolated", "json"] :
        action === "readonly" ? ["project", "json"] : ["json"];
      if (positionals.length !== 1 || [...flags.keys()].some(k => !allowed.includes(k))) {
        throw new MangosteenError("invalid_input", "远程入口参数错误，请查看 mgs --help");
      }
      let password: string | undefined;
      if (action === "enable") {
        const value = (name: string) => {
          const input = flags.get(name);
          if (typeof input !== "string" || !input.trim()) throw new MangosteenError("invalid_input", `需要 --${name}`);
          return input.trim();
        };
        const projects = value("projects").split(",").map(id => id.trim());
        const local = readHubConfig().projects;
        if (projects.some(id => local.filter(p => p.id === id).length !== 1)) {
          throw new MangosteenError("invalid_input", "只可启用已注册的本地项目 ID");
        }
        password = setRemotePassword(dir, {
          bind: value("bind"), peer: value("peer"), origin: value("origin"), projects,
          roots: projects.map(id => local.find(p => p.id === id)!.root),
          port: flags.has("port") ? Number(value("port")) : 14318,
        });
      } else if (action === "allow" || action === "readonly") {
        const project = flags.get("project");
        if (project !== undefined && (typeof project !== "string" || !project)) {
          throw new MangosteenError("invalid_input", "需要有效的项目 ID");
        }
        if (action === "readonly") configureRemoteGrant(dir, project);
        else {
          const raw = flags.get("actions");
          const model = flags.get("model");
          const actions = typeof raw === "string" ? raw.split(",") : [];
          const send = actions.includes("turn");
          const uid = process.getuid?.();
          if (!project || !actions.length || actions.some(a => !["stop", "answer", "turn"].includes(a)) ||
              (send ? !uid || typeof model !== "string" || flags.get("confirm-isolated") !== true :
                flags.has("model") || flags.has("confirm-isolated"))) {
            throw new MangosteenError("invalid_input", "需要 --project 和 --actions stop,answer。turn 另需非 root 隔离账户、--model 和 --confirm-isolated");
          }
          configureRemoteGrant(dir, project, {
            project, stop: actions.includes("stop"), answer: actions.includes("answer"),
            ...(send ? { turn: { model: String(model), uid: uid! } } : {}),
          });
        }
      } else if (action === "password") password = setRemotePassword(dir);
      else if (action === "revoke") revokeRemoteSessions(dir);
      else if (action === "disable") disableRemote(dir);
      else if (action !== "status") throw new MangosteenError("invalid_input", "请使用 mgs remote enable | status | allow | readonly | password | revoke | disable");
      const cfg = readRemoteConfig(dir);
      const summary = cfg ? { bind: cfg.bind, peer: cfg.peer, port: cfg.port, origin: cfg.origin, projects: cfg.projects, mode: cfg.mode, grants: cfg.grants } : null;
      if (asJson) printJson({ settings: summary, password });
      else {
        process.stdout.write(summary ? `远程入口配置（非在线探测）：${JSON.stringify(summary)}\n` : "远程入口已禁用\n");
        if (password) process.stdout.write(`远程口令（仅显示一次）：${password}\n`);
        if (action === "revoke") process.stdout.write("已更新远程会话代次，Hub 将断开所有旧连接。\n");
      }
      return 0;
    }

    case "service": {
      const action = positionals[0];
      if (!action || !["install", "uninstall", "start", "stop", "restart", "status", "password"].includes(action) || positionals.length !== 1) {
        throw new MangosteenError("invalid_input", "用法: mgs service install [--port <1..65535>] [--host <addr>] [--no-linger] | start | stop | restart | status | password | uninstall");
      }
      for (const flag of flags.keys()) {
        if (flag !== "json" && flag !== "root" && !(action === "install" && (flag === "port" || flag === "host" || flag === "no-linger"))) {
          throw new MangosteenError("invalid_input", `未知服务参数: --${flag}`);
        }
      }
      if (action === "password") {
        const { password } = resetAuthPassword();
        if (asJson) {
          printJson({ password });
        } else {
          process.stdout.write(`已生成新的局域网访问密码：\n\n  ${password}\n\n请妥善保存；浏览器登录或使用 Authorization: Bearer 访问时输入此密码即可。\n`);
        }
        return 0;
      }
      const portFlag = flags.get("port");
      if (portFlag !== undefined && (typeof portFlag !== "string" || !/^\d+$/.test(portFlag) || Number(portFlag) < 1 || Number(portFlag) > 65535)) {
        throw new MangosteenError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      const hostFlag = flags.get("host");
      if (hostFlag !== undefined && (typeof hostFlag !== "string" || !hostFlag.trim())) {
        throw new MangosteenError("invalid_input", `无效监听地址: ${String(hostFlag)}`);
      }
      const noLingerFlag = flags.get("no-linger");
      if (noLingerFlag !== undefined && noLingerFlag !== true) {
        throw new MangosteenError("invalid_input", "--no-linger 不接受参数值");
      }
      const result = action === "install"
        ? await services.installUserService({
            ...(typeof portFlag === "string" ? { port: Number(portFlag) } : {}),
            ...(typeof hostFlag === "string" ? { host: hostFlag.trim() } : {}),
            ...(noLingerFlag === true ? { noLinger: true } : {}),
          })
        : await services.controlUserService(action as "start" | "stop" | "restart" | "status" | "uninstall");
      if (asJson) printJson(result);
      else process.stdout.write(`${formatServiceStatusLines(action, result)}\n`);
      return 0;
    }

    case "start": {
      const installation = services.readServiceInstallation();
      const portFlag = flags.get("port");
      const hostFlag = flags.get("host");
      const expectedHost = installation?.host ?? "127.0.0.1";
      const port = typeof portFlag === "string" ? Number(portFlag) : installation?.port ?? 4318;
      const hostname = typeof hostFlag === "string" ? hostFlag : expectedHost;
      if ((portFlag !== undefined && typeof portFlag !== "string") || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new MangosteenError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      if (installation && (port !== installation.port || hostname !== expectedHost || hostFlag === true)) {
        throw new MangosteenError(
          "invalid_input",
          `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置`,
        );
      }
      const maybeGitOrMgs = isAutoRegistrableProjectRoot(root);
      if (maybeGitOrMgs) {
        registerHubProject(root, { activate: true });
      }
      if (installation) {
        const service = await services.controlUserService("start");
        const daemon = await getDaemonStatus();
        const payload = { ...daemon.info, started: service.healthy, service };
        if (asJson) {
          printJson(payload);
        } else {
          const lines = [`Mangosteen Hub 运行中（${service.id}）：${service.url ? localBrowserUrl(service.url) : ""}`];
          if (service.lanUrl) lines.push(`  局域网地址：${service.lanUrl}`);
          process.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      const creds = !isLoopbackBind(hostname) ? ensureAuthCredentials() : null;
      const res = await startDaemon({
        port,
        hostname,
        registerRoot: maybeGitOrMgs ? root : undefined,
      });
      const lanUrl = lanUrlFor(hostname, res.info.port);
      const payload = { ...res.info, started: res.started, ...(lanUrl ? { lanUrl } : {}), ...(creds?.password ? { generatedPassword: creds.password } : {}) };
      if (asJson) {
        printJson(payload);
      } else {
        const lines = [
          res.started
            ? `Mangosteen Hub 已后台启动 (PID ${res.info.pid})：${localBrowserUrl(res.info.url)}`
            : `Mangosteen Hub 已在运行 (PID ${res.info.pid})：${localBrowserUrl(res.info.url)}`,
        ];
        if (lanUrl) lines.push(`  局域网地址：${lanUrl}`);
        if (creds?.password) lines.push(`  已生成局域网访问密码：${creds.password}`);
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }

    case "stop": {
      if (services.readServiceInstallation()) {
        const result = await services.controlUserService("stop");
        if (asJson) printJson(result);
        else process.stdout.write(`Mangosteen Hub 已停止（${result.id ?? "用户服务"}）。\n`);
        return 0;
      }
      const result = await stopDaemon();
      if (asJson) printJson(result);
      else process.stdout.write(result.stopped ? `Mangosteen Hub 已停止 (PID ${result.pid})。\n` : "Mangosteen Hub 未在运行。\n");
      return 0;
    }

    case "restart": {
      const installation = services.readServiceInstallation();
      const portFlag = flags.get("port");
      const hostFlag = flags.get("host");
      const expectedHost = installation?.host ?? "127.0.0.1";
      const port = typeof portFlag === "string" ? Number(portFlag) : installation?.port ?? 4318;
      const hostname = typeof hostFlag === "string" ? hostFlag : expectedHost;
      if ((portFlag !== undefined && typeof portFlag !== "string") || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new MangosteenError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      if (installation) {
        if (port !== installation.port || hostname !== expectedHost || hostFlag === true) {
          throw new MangosteenError(
            "invalid_input",
            `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置`,
          );
        }
        const service = await services.controlUserService("restart");
        const daemon = await getDaemonStatus();
        const payload = { ...daemon.info, restarted: true, service };
        if (asJson) {
          printJson(payload);
        } else {
          const lines = [`Mangosteen Hub 已重启（${service.id}）：${service.url ? localBrowserUrl(service.url) : ""}`];
          if (service.lanUrl) lines.push(`  局域网地址：${service.lanUrl}`);
          process.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      await stopDaemon();
      const res = await startDaemon({ port, hostname });
      const lanUrl = lanUrlFor(hostname, res.info.port);
      const payload = { ...res.info, restarted: true, ...(lanUrl ? { lanUrl } : {}) };
      if (asJson) {
        printJson(payload);
      } else {
        const lines = [`Mangosteen Hub 已重启 (PID ${res.info.pid})：${localBrowserUrl(res.info.url)}`];
        if (lanUrl) lines.push(`  局域网地址：${lanUrl}`);
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }

    case "status": {
      const service = services.readServiceInstallation() ? await services.controlUserService("status") : null;
      const status = await getDaemonStatus();
      const payload = { ...status, service };
      if (asJson) {
        printJson(payload);
      } else {
        const lines: string[] = [];
        if (status.running && status.info) {
          lines.push(`Mangosteen Hub：运行中 (PID ${status.info.pid}) · ${localBrowserUrl(status.info.url)}`);
        } else {
          lines.push("Mangosteen Hub：未运行");
        }
        if (service?.lanUrl) {
          lines.push(`局域网地址：${service.lanUrl}`);
        } else if (status.info?.hostname) {
          const lan = lanUrlFor(status.info.hostname, status.info.port);
          if (lan) lines.push(`局域网地址：${lan}`);
        }
        if (service?.installed) {
          const lingerSuffix = service.linger ? ` · linger=${service.linger}` : "";
          lines.push(
            `系统服务：${service.id} (${service.manager}) · active=${service.active} · healthy=${service.healthy}${lingerSuffix}`,
          );
          if (service.lingerWarning) {
            lines.push(`  提示：${service.lingerWarning}`);
          }
        } else {
          lines.push("系统服务：未安装（可运行 bun run deploy 或 mgs service install）");
        }
        lines.push(`已注册项目：${status.projectsCount} 个`);
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }

    case "open": {
      const installation = services.readServiceInstallation();
      const portFlag = flags.get("port");
      const hostFlag = flags.get("host");
      if (installation) {
        const expectedHost = installation.host ?? "127.0.0.1";
        if ((portFlag !== undefined && (typeof portFlag !== "string" || Number(portFlag) !== installation.port)) || (hostFlag !== undefined && hostFlag !== expectedHost)) {
          throw new MangosteenError(
            "invalid_input",
            `已托管的 Hub 固定监听 ${expectedHost}:${installation.port}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置`,
          );
        }
      }
      const openGeneral = flags.get("general") === true;
      const withGeneralRoute = (url: string) => {
        if (!openGeneral) return url;
        const parsedUrl = new URL(url);
        parsedUrl.searchParams.set("project", GENERAL_WORKSPACE_ID);
        return parsedUrl.toString();
      };
      const maybeGitOrMgs = !openGeneral && isAutoRegistrableProjectRoot(root);
      if (maybeGitOrMgs) {
        registerHubProject(root, { activate: true });
      }
      if (installation) {
        const service = await services.controlUserService("start");
        if (!service.healthy || !service.url) throw new MangosteenError("execution_failed", "用户服务未通过健康检查，不能打开 Web");
        const openUrl = withGeneralRoute(localBrowserUrl(service.url));
        openUrlInBrowser(openUrl);
        if (asJson) {
          printJson({ url: openUrl, service });
        } else {
          const lines = [`已打开 Mangosteen：${openUrl}`];
          if (service.lanUrl) lines.push(`  局域网地址：${service.lanUrl}`);
          process.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      const port = typeof portFlag === "string" ? Number(portFlag) : undefined;
      if (portFlag !== undefined && (typeof portFlag !== "string" || !Number.isSafeInteger(port) || port! < 1 || port! > 65535)) {
        throw new MangosteenError("invalid_input", `无效端口号: ${String(portFlag)}`);
      }
      const hostname = typeof hostFlag === "string" ? hostFlag : undefined;
      if (hostFlag !== undefined && (typeof hostFlag !== "string" || !hostFlag.trim())) {
        throw new MangosteenError("invalid_input", `无效监听地址: ${String(hostFlag)}`);
      }
      const res = await startDaemon({
        ...(port !== undefined ? { port } : {}),
        ...(hostname ? { hostname: hostname.trim() } : {}),
        registerRoot: maybeGitOrMgs ? root : undefined,
      });
      const openUrl = withGeneralRoute(localBrowserUrl(res.info.url));
      openUrlInBrowser(openUrl);
      if (asJson) {
        printJson({ url: openUrl, pid: res.info.pid });
      } else {
        process.stdout.write(`已打开 Mangosteen：${openUrl} (PID ${res.info.pid})\n`);
      }
      return 0;
    }

    case "check": {
      for (const flag of flags.keys()) {
        if (!["json", "url", "root"].includes(flag)) {
          throw new MangosteenError("invalid_input", `未知检查参数: --${flag}`);
        }
      }
      const urlFlag = flags.get("url");
      if (urlFlag !== undefined && (typeof urlFlag !== "string" || !urlFlag.trim())) {
        throw new MangosteenError("invalid_input", "--url requires an HTTP(S) Hub origin.");
      }
      const rootFlag = flags.get("root");
      if (rootFlag !== undefined && (typeof rootFlag !== "string" || !rootFlag.trim())) {
        throw new MangosteenError("invalid_input", "--root requires an absolute path.");
      }
      const result = await runDeploymentCheck({
        url: typeof urlFlag === "string" ? urlFlag.trim() : undefined,
        root: typeof rootFlag === "string" ? rootFlag.trim() : undefined,
        silent: asJson,
      });
      if (asJson) printJson(result);
      return result.passed ? 0 : 1;
    }

    case "serve": {
      const hubMode = flags.get("single") !== true;
      const host = typeof flags.get("host") === "string" ? (flags.get("host") as string) : "127.0.0.1";
      const port = resolveForegroundServePort(flags.get("port"));
      const handle = await startMangosteenServer({ root, port, hostname: host, hubMode });
      process.stdout.write(`Mangosteen ${hubMode ? "Hub" : "Server"} listening at ${handle.url}\n`);
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        handle.stop();
        await handle.waitForShutdown?.();
        process.exit(0);
      };
      process.once("SIGINT", () => {
        void shutdown();
      });
      process.once("SIGTERM", () => {
        void shutdown();
      });
      await new Promise(() => {});
      return 0;
    }

    case "diagnose": {
      const daysFlag = flags.get("days");
      let days = 7;
      if (daysFlag !== undefined) {
        if (typeof daysFlag !== "string" || !/^\d+$/.test(daysFlag) || Number(daysFlag) < 1 || Number(daysFlag) > 90) {
          throw new MangosteenError("invalid_input", `无效天数参数 --days: ${String(daysFlag)}（需为 1..90 的整数）`);
        }
        days = Number(daysFlag);
      }
      const taskFlag = flags.get("task");
      const taskId = typeof taskFlag === "string" && taskFlag.trim() ? taskFlag.trim() : undefined;
      const keepHome = flags.get("keep-home") === true;
      const bundleFlag = flags.get("bundle");
      const rootFlag = flags.get("root");
      const diagRoot = typeof rootFlag === "string" ? root : isAutoRegistrableProjectRoot(root) ? root : undefined;

      if (bundleFlag !== undefined && bundleFlag !== false) {
        const outPath = typeof bundleFlag === "string" ? bundleFlag : undefined;
        const written = await writeDiagnosticsBundle({
          root: diagRoot,
          days,
          taskId,
          keepHome,
          outPath,
        });
        if (asJson) {
          printJson({
            path: written.path,
            bytes: written.bytes,
            truncated: written.bundle.truncated,
            failedRunsCount: written.bundle.failedRuns.length,
            uncleanShutdownCount: written.bundle.uncleanShutdownCount,
          });
        } else {
          process.stdout.write(
            `已生成脱敏诊断包：${written.path}（${(written.bytes / 1024).toFixed(1)} KiB，失败运行 ${written.bundle.failedRuns.length} 条，异常退出记录 ${written.bundle.uncleanShutdownCount} 次）\n`,
          );
        }
        return 0;
      }

      const bundle = await collectDiagnostics({
        root: diagRoot,
        days,
        taskId,
        keepHome,
      });
      if (asJson) {
        printJson(bundle);
      } else {
        const installedClis = bundle.harnesses.filter((h) => h.installed).map((h) => h.id);
        const legacyWarnings = bundle.hub.projects
          .filter((p) => p.legacyConfigFields && p.legacyConfigFields.length > 0)
          .map((p) => `配置提示: 项目 ${p.name} 的 .mangosteen/project.json 含已废弃字段 (${p.legacyConfigFields!.join(", ")})，已忽略，保存配置后会自动清理。`);
        process.stdout.write(
          [
            `Mangosteen v${bundle.meta.mangosteenVersion} (Bun ${bundle.meta.bunVersion}, ${bundle.meta.platform}/${bundle.meta.arch})`,
            `Hub Daemon: ${bundle.daemon.alive ? `运行中 (PID ${bundle.daemon.info?.pid}, ${bundle.daemon.info?.url})` : bundle.daemon.present ? "已停止（存在残余 daemon.json）" : "未运行"}`,
            `已注册项目: ${bundle.hub.projectCount} 个 · 已检测 CLI: ${installedClis.length > 0 ? installedClis.join(", ") : "无"}`,
            `异常退出记录: ${bundle.uncleanShutdownCount} 次 · 近 ${bundle.meta.days} 天失败运行样本: ${bundle.failedRuns.length} 条`,
            ...legacyWarnings,
            `提示：运行 mgs diagnose --bundle [路径] 可导出完整脱敏诊断包。`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }

    case "nodes": {
      const action = positionals[0] ?? "list";
      const hubDir = resolveHubDir();
      const resolveDisplayHubUrl = (): { url: string; warning?: string } => {
        const explicit = flags.get("hub");
        if (typeof explicit === "string" && explicit.trim()) {
          const cleaned = explicit.trim().replace(/\/+$/, "");
          let warning: string | undefined;
          try {
            if (isLoopbackBind(new URL(cleaned).hostname)) {
              warning = "注意：指定的 --hub 为本机回环地址，仅限同机测试；跨设备请提供局域网/Tailscale 可达地址。";
            }
          } catch {
            // Invalid URL will be rejected by node connect.
          }
          return { url: cleaned, warning };
        }
        const daemon = readDaemonInfo();
        if (daemon) {
          const lan = lanUrlFor(daemon.hostname, daemon.port);
          if (lan) return { url: lan };
          if (isLoopbackBind(daemon.hostname)) {
            const suggestedLan = lanUrlFor("0.0.0.0", daemon.port) ?? `http://<hub-lan-ip>:${daemon.port}`;
            return {
              url: suggestedLan,
              warning: `注意：当前 Hub 仅监听本机回环地址 (${daemon.url})，远端设备无法直连；请先运行 mgs service install --host 0.0.0.0（或 mgs serve --host 0.0.0.0）监听局域网，或通过 --hub <可达地址> 指定地址。`,
            };
          }
          return { url: daemon.url };
        }
        return {
          url: "http://<hub-lan-ip>:4318",
          warning: "提示：尚未检测到运行中的局域网 Hub；请先在主控机运行 mgs service install --host 0.0.0.0，并将 <hub-lan-ip> 替换为实际局域网地址（或使用 --hub <url>）。",
        };
      };

      const tryCallRunningHub = async <T>(
        method: "POST" | "DELETE",
        pathname: string,
        body?: unknown,
      ): Promise<T | null> => {
        const daemon = readDaemonInfo();
        if (!daemon) return null;
        if (!(await isDaemonHealthy(daemon, hubDir))) return null;
        return requestLocalHubJson<T>(
          daemon.hostname,
          daemon.port,
          method,
          pathname,
          hubDir,
          body,
          AbortSignal.timeout(5_000),
        );
      };

      if (action === "list") {
        const nodes = listRegisteredNodes();
        if (asJson) {
          printJson({
            nodes: nodes.map((n) => ({
              id: n.id,
              name: n.name,
              createdAt: n.createdAt,
              lastSeenAt: n.lastSeenAt,
              lastMeta: n.lastMeta,
              cachedProjectCount: n.cachedProjects?.length ?? 0,
            })),
          });
        } else if (nodes.length === 0) {
          process.stdout.write("尚未注册远端执行节点（运行 mgs nodes add <id> [--name <显示名>] 创建）。\n");
        } else {
          for (const n of nodes) {
            const seen = n.lastSeenAt ? new Date(n.lastSeenAt).toLocaleString() : "从未连接";
            const host = n.lastMeta?.hostname ? ` (${n.lastMeta.hostname})` : "";
            process.stdout.write(`- ${n.id}  ${n.name}${host}  项目缓存: ${n.cachedProjects?.length ?? 0}  最后活跃: ${seen}\n`);
          }
        }
        return 0;
      }

      if (action === "add") {
        const id = positionals[1];
        if (!id) throw new MangosteenError("invalid_input", "用法: mgs nodes add <id> [--name <显示名>] [--hub <url>]");
        const name = typeof flags.get("name") === "string" ? (flags.get("name") as string) : undefined;
        const liveRes = await tryCallRunningHub<{
          node: { id: string; name: string; createdAt?: number } | null;
          token: string;
        }>("POST", "/api/hub/nodes", { id, name });
        const { node, token } = liveRes?.node
          ? { node: { id: liveRes.node.id, name: liveRes.node.name, createdAt: liveRes.node.createdAt ?? Date.now() }, token: liveRes.token }
          : createRegisteredNode({ id, name });
        const { url: hubUrl, warning } = resolveDisplayHubUrl();
        const connectCommand = `mgs node connect ${hubUrl} --id ${node.id} --token ${token}`;
        if (asJson) {
          printJson({
            node: { id: node.id, name: node.name, createdAt: node.createdAt },
            token,
            connectCommand,
            ...(warning ? { warning } : {}),
          });
        } else {
          process.stdout.write(
            [
              `已注册远端执行节点：${node.name} (${node.id})`,
              ...(warning ? ["", warning] : []),
              "",
              "请在目标设备（如 Windows WSL）上执行以下命令接入主控 Hub：",
              `  ${connectCommand}`,
              "",
              "如需开机自启，可加 --save-only 保存配置后运行：",
              "  mgs node install",
              "",
              "提示：此令牌仅展示一次，如需重置请运行 mgs nodes rotate-token " + node.id,
            ].join("\n") + "\n",
          );
        }
        return 0;
      }

      if (action === "rotate-token") {
        const id = positionals[1];
        if (!id) throw new MangosteenError("invalid_input", "用法: mgs nodes rotate-token <id> [--hub <url>]");
        const liveRes = await tryCallRunningHub<{
          node: { id: string; name: string } | null;
          token: string;
        }>("POST", `/api/hub/nodes/${encodeURIComponent(id)}/rotate-token`);
        const { node, token } = liveRes?.node
          ? { node: liveRes.node, token: liveRes.token }
          : rotateRegisteredNodeToken(id);
        const { url: hubUrl, warning } = resolveDisplayHubUrl();
        const connectCommand = `mgs node connect ${hubUrl} --id ${node.id} --token ${token}`;
        if (asJson) {
          printJson({
            node: { id: node.id, name: node.name },
            token,
            connectCommand,
            revokedLiveSession: Boolean(liveRes),
            ...(warning ? { warning } : {}),
          });
        } else {
          process.stdout.write(
            [
              `已为节点 ${node.name} (${node.id}) 轮换访问令牌${liveRes ? "并断开旧连接" : ""}：`,
              ...(warning ? ["", warning] : []),
              `  ${connectCommand}`,
            ].join("\n") + "\n",
          );
        }
        return 0;
      }

      if (action === "remove" || action === "rm") {
        const id = positionals[1];
        if (!id) throw new MangosteenError("invalid_input", "用法: mgs nodes remove <id>");
        const liveRes = await tryCallRunningHub<{ ok: boolean }>("DELETE", `/api/hub/nodes/${encodeURIComponent(id)}`);
        if (!liveRes) {
          removeRegisteredNode(id);
        }
        if (asJson) printJson({ ok: true, removed: id, revokedLiveSession: Boolean(liveRes) });
        else process.stdout.write(`已移除远端节点：${id}${liveRes ? "（已断开在线会话）" : ""}\n`);
        return 0;
      }

      throw new MangosteenError("invalid_input", "用法: mgs nodes list | add <id> [--name <显示名>] | rotate-token <id> | remove <id>");
    }

    case "node": {
      const action = positionals[0];
      if (!action) {
        throw new MangosteenError(
          "invalid_input",
          "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only] | run | status | install [--no-linger] | start | stop | restart | uninstall",
        );
      }

      if (action === "connect") {
        const hubUrl = positionals[1];
        const nodeId = typeof flags.get("id") === "string" ? (flags.get("id") as string) : "";
        const token = typeof flags.get("token") === "string" ? (flags.get("token") as string) : "";
        if (!hubUrl || !nodeId || !token) {
          throw new MangosteenError("invalid_input", "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only]");
        }
        const saved = writeNodeClientConfig({ hubUrl, nodeId, token });
        if (flags.get("save-only") === true) {
          if (asJson) {
            printJson({ saved: true, hubUrl: saved.hubUrl, nodeId: saved.nodeId });
          } else {
            process.stdout.write(`已保存节点配置 (${saved.nodeId} → ${saved.hubUrl})；运行 mgs node run 或 mgs node install 启动。\n`);
          }
          return 0;
        }
        const handle = await startMangosteenNode({
          hubUrl: saved.hubUrl,
          nodeId: saved.nodeId,
          token: saved.token,
          root,
          onStatusChange: (st, detail) => {
            if (!asJson) {
              process.stdout.write(`[mangosteen-node:${saved.nodeId}] ${st}${detail ? ` — ${detail}` : ""}\n`);
            }
          },
        });
        let shuttingDown = false;
        const shutdown = async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          handle.stop();
          await handle.waitForShutdown?.();
          process.exit(0);
        };
        process.once("SIGINT", () => {
          void shutdown();
        });
        process.once("SIGTERM", () => {
          void shutdown();
        });
        await new Promise(() => {});
        return 0;
      }

      if (action === "run") {
        const saved = readNodeClientConfig();
        if (!saved) {
          throw new MangosteenError("not_initialized", "尚未配置节点连接信息；请先运行 mgs node connect <hubUrl> --id <id> --token <token>");
        }
        const handle = await startMangosteenNode({
          hubUrl: saved.hubUrl,
          nodeId: saved.nodeId,
          token: saved.token,
          root,
          onStatusChange: (st, detail) => {
            if (!asJson) {
              process.stdout.write(`[mangosteen-node:${saved.nodeId}] ${st}${detail ? ` — ${detail}` : ""}\n`);
            }
          },
        });
        let shuttingDown = false;
        const shutdown = async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          handle.stop();
          await handle.waitForShutdown?.();
          process.exit(0);
        };
        process.once("SIGINT", () => {
          void shutdown();
        });
        process.once("SIGTERM", () => {
          void shutdown();
        });
        await new Promise(() => {});
        return 0;
      }

      if (["install", "start", "stop", "restart", "status", "uninstall"].includes(action)) {
        if (positionals.length !== 1) {
          throw new MangosteenError(
            "invalid_input",
            "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only] | run | status | install [--no-linger] | start | stop | restart | uninstall",
          );
        }
        for (const flag of flags.keys()) {
          if (flag !== "json" && flag !== "root" && !(action === "install" && flag === "no-linger")) {
            throw new MangosteenError("invalid_input", `未知节点服务参数: --${flag}`);
          }
        }
        const noLingerFlag = flags.get("no-linger");
        if (noLingerFlag !== undefined && noLingerFlag !== true) {
          throw new MangosteenError("invalid_input", "--no-linger 不接受参数值");
        }
        const nodeSvc = services.nodeService ?? createNodeServiceManager();
        const res = await nodeSvc.control(
          action as NodeServiceAction,
          action === "install" && noLingerFlag === true ? { noLinger: true } : undefined,
        );
        if (asJson) {
          printJson(res);
        } else if (!res.installed) {
          process.stdout.write(
            action === "uninstall"
              ? "Mangosteen 节点用户服务已卸载。\n"
              : `Mangosteen 节点用户服务未安装${res.hubUrl ? `（已保存配置: ${res.nodeId} → ${res.hubUrl}，运行 mgs node install 安装自启）` : "（请先运行 mgs node connect）"}。\n`,
          );
        } else {
          process.stdout.write(
            [
              `Mangosteen 节点服务状态：${res.active ? "运行中" : "已停止"} (${res.id}, ${res.manager})`,
              ...(res.nodeId && res.hubUrl ? [`  节点标识：${res.nodeId} → ${res.hubUrl}`] : []),
              ...formatLingerStatusLines(res.linger, res.lingerWarning),
            ].join("\n") + "\n",
          );
        }
        return 0;
      }

      throw new MangosteenError(
        "invalid_input",
        "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only] | run | status | install [--no-linger] | start | stop | restart | uninstall",
      );
    }

    default:
      throw new MangosteenError("invalid_input", `未知命令: ${command}（运行 mgs --help 查看可用命令）`);
  }
}
