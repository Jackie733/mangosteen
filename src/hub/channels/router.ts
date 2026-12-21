/**
 * Pure parsing of inbound channel text into an intent. No I/O here, so the
 * routing table can be unit-tested directly.
 */

export type CoreAgentSlashCommand = "review" | "check" | "compact";

export type ModelSlotScope = "lead" | "review";

export type ChannelIntent =
  | { type: "help" }
  | { type: "ping" }
  | { type: "projects" }
  | { type: "tasks" }
  | { type: "where" }
  | { type: "end" }
  | { type: "new"; target: string | null; text: string }
  | { type: "use"; target: string }
  | { type: "status"; target: string | null }
  | { type: "stop"; target: string | null }
  | { type: "model"; scope: ModelSlotScope; target: string | null }
  | { type: "diff"; target: string | null }
  | { type: "deliver"; target: string | null; mode: "merge" | "pr" }
  | { type: "sync"; target: string | null }
  | { type: "push"; target: string | null }
  | { type: "plan"; subcommand: "show" | "prompt"; args: string; rawText: string }
  | { type: "go"; text: string }
  | { type: "auto" }
  | { type: "close"; target: string | null; force?: boolean }
  | { type: "promote"; target: string | null; prompt: string }
  | { type: "agent_slash"; command: CoreAgentSlashCommand; text: string }
  | { type: "unknown_command"; command: string; args: string; rawText: string }
  | { type: "text"; text: string };

export const CHANNEL_HELP = [
  "直接发消息（或图片/文件）：继续当前任务（没有当前任务时新建对话）",
  "引用我的某条消息回复：发给那条消息所属的任务，并切换为当前任务",
  "",
  "/new [项目] [需求] · 新建任务并切换（只发 /new 或 /new 项目 则下一条消息建任务）",
  "/tasks · 最近任务（可点按钮切换或停止）",
  "/use 编号 · 切换当前任务",
  "/where · 查看当前任务",
  "/end · 结束当前任务（不关闭，只解除绑定）",
  "/status [编号] · 任务状态",
  "/diff [编号] · 查看代码变更摘要",
  "/deliver [编号] · 交付任务（合入主干 / 合入并推送 / 创建 PR）",
  "/pr [编号] · 创建、更新或查看 PR 状态",
  "/sync [编号] · 同步最新主干到当前沙箱",
  "/push [编号] · 将已合入的本地主干推送到远端",
  "/close [编号] · 关闭任务（有未合并改动时弹出确认）",
  "/stop [编号] · 停止运行",
  "/model [review] [编号|名称|auto] · 查看或切换主程 / 审查模型",
  "/projects · 项目列表（可点按钮选定新建任务的项目）",
  "/promote [项目] [首条指令] · 将当前通用会话转入项目（不填项目则弹出选择卡片）",
  "",
  "规划与工程指令：/plan [需求|show] · /go [补充]（批准方案并实施）· /auto（退出 Plan）· /review · /check · /compact · /<技能名>",
].join("\n");

export function parseChannelText(input: string): ChannelIntent {
  const text = input.trim();
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
  if (!match) return { type: "text", text };
  const rawCommand = match[1]!;
  const command = rawCommand.toLowerCase();
  const args = match[2]!.trim();
  const first = /^\S+/.exec(args)?.[0] ?? "";
  const optionalTarget = first || null;
  switch (command) {
    case "help":
    case "h":
      return { type: "help" };
    case "ping":
      return { type: "ping" };
    case "projects":
    case "p":
      return { type: "projects" };
    case "tasks":
    case "t":
    case "ls":
      return { type: "tasks" };
    case "where":
    case "w":
      return { type: "where" };
    case "end":
      return { type: "end" };
    case "new":
    case "n":
      // Project resolution needs workspace data; the controller decides whether `first` names a project.
      return { type: "new", target: optionalTarget, text: args };
    case "use":
    case "u":
    case "cd":
      return first ? { type: "use", target: first } : { type: "help" };
    case "status":
    case "s":
      return { type: "status", target: optionalTarget };
    case "stop":
      return { type: "stop", target: optionalTarget };
    case "model":
    case "models":
    case "m": {
      if (/^(review|reviewer|审查)$/i.test(first)) {
        const rest = dropFirstToken(args);
        return { type: "model", scope: "review", target: rest || null };
      }
      return { type: "model", scope: "lead", target: args || null };
    }
    case "diff":
    case "d":
      return { type: "diff", target: optionalTarget };
    case "deliver":
    case "merge":
      return { type: "deliver", target: optionalTarget, mode: "merge" };
    case "pr":
      return { type: "deliver", target: optionalTarget, mode: "pr" };
    case "sync":
      return { type: "sync", target: optionalTarget };
    case "push":
      return { type: "push", target: optionalTarget };
    case "plan": {
      if (/^(show|view|查看)$/i.test(args)) {
        return { type: "plan", subcommand: "show", args: "", rawText: text };
      }
      return { type: "plan", subcommand: "prompt", args, rawText: text };
    }
    case "go":
    case "exec":
    case "implement":
    case "run":
      return { type: "go", text: args };
    case "auto":
      return { type: "auto" };
    case "close": {
      const tokens = args ? args.split(/\s+/).filter(Boolean) : [];
      const force = tokens.some((tok) => /^(--force|-f|force|强制)$/i.test(tok));
      const target = tokens.find((tok) => !/^(--force|-f|force|强制)$/i.test(tok)) ?? null;
      return { type: "close", target, ...(force ? { force: true } : {}) };
    }
    case "promote":
    case "to":
      return {
        type: "promote",
        target: optionalTarget,
        prompt: optionalTarget ? dropFirstToken(args) : "",
      };
    case "review":
    case "check":
    case "compact":
      return { type: "agent_slash", command, text };
    default:
      return { type: "unknown_command", command: rawCommand, args, rawText: text };
  }
}

/** Strips the first whitespace-delimited token from text. */
export function dropFirstToken(text: string): string {
  return text.replace(/^\S+\s*/, "").trim();
}
