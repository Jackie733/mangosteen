import { MangosteenError } from "../core/errors.ts";
import { ensureGeneralWorkspaceInitializedSync, initProject, listTasks } from "../core/engine.ts";
import { normalizeOutputLanguage } from "../core/language.ts";
import { GENERAL_WORKSPACE_ID } from "../core/types.ts";
import { collectDiagnostics, writeDiagnosticsBundle } from "../hub/diagnostics.ts";
import { isAutoRegistrableProjectRoot, registerHubProject } from "../hub/registry.ts";
import { ensureAuthCredentials, isLoopbackBind, resetAuthPassword } from "../server/auth.ts";
import { startMangosteenServer } from "../server/index.ts";
import { resolveForegroundServePort, type ParsedArgs } from "./args.ts";
import { runDeploymentCheck } from "./check.ts";
import { getDaemonStatus, lanUrlFor, openUrlInBrowser, startDaemon, stopDaemon } from "./daemon.ts";
import { printJson } from "./helpers.ts";
import type * as userService from "./service.ts";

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
  services: Pick<typeof userService, "readServiceInstallation" | "installUserService" | "controlUserService">,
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
      else process.stdout.write(`已初始化 Mangosteen v7 项目：${project.name} (${root})\n`);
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

    case "service": {
      const action = positionals[0];
      if (!action || !["install", "uninstall", "start", "stop", "restart", "status", "password"].includes(action) || positionals.length !== 1) {
        throw new MangosteenError("invalid_input", "用法: mgs service install [--port <1..65535>] [--host <addr>] | start | stop | restart | status | password | uninstall");
      }
      for (const flag of flags.keys()) {
        if (flag !== "json" && flag !== "root" && !(action === "install" && (flag === "port" || flag === "host"))) {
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
      const result = action === "install"
        ? await services.installUserService({
            ...(typeof portFlag === "string" ? { port: Number(portFlag) } : {}),
            ...(typeof hostFlag === "string" ? { host: hostFlag.trim() } : {}),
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
          lines.push(
            `系统服务：${service.id} (${service.manager}) · active=${service.active} · healthy=${service.healthy}`,
          );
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
      const shutdown = () => {
        handle.stop();
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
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
        process.stdout.write(
          [
            `Mangosteen v${bundle.meta.mangosteenVersion} (Bun ${bundle.meta.bunVersion}, ${bundle.meta.platform}/${bundle.meta.arch})`,
            `Hub Daemon: ${bundle.daemon.alive ? `运行中 (PID ${bundle.daemon.info?.pid}, ${bundle.daemon.info?.url})` : bundle.daemon.present ? "已停止（存在残余 daemon.json）" : "未运行"}`,
            `已注册项目: ${bundle.hub.projectCount} 个 · 已检测 CLI: ${installedClis.length > 0 ? installedClis.join(", ") : "无"}`,
            `异常退出记录: ${bundle.uncleanShutdownCount} 次 · 近 ${bundle.meta.days} 天失败运行样本: ${bundle.failedRuns.length} 条`,
            `提示：运行 mgs diagnose --bundle [路径] 可导出完整脱敏诊断包。`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }

    default:
      throw new MangosteenError("invalid_input", `未知命令: ${command}（运行 mgs --help 查看可用命令）`);
  }
}
