//! Pure parsing of inbound channel text into a structured intent.
//!
//! Mirrors `src/hub/channels/router.ts`.

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoreAgentSlashCommand {
    Review,
    Check,
    Compact,
}

impl CoreAgentSlashCommand {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Check => "check",
            Self::Compact => "compact",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSlotScope {
    #[default]
    Lead,
    Review,
}

impl ModelSlotScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lead => "lead",
            Self::Review => "review",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliverIntentMode {
    Merge,
    Pr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanSubcommand {
    Show,
    Prompt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelIntent {
    Help,
    Ping,
    Projects,
    Tasks,
    Where,
    End,
    New {
        target: Option<String>,
        text: String,
    },
    Use {
        target: String,
    },
    Status {
        target: Option<String>,
    },
    Stop {
        target: Option<String>,
    },
    Model {
        scope: ModelSlotScope,
        target: Option<String>,
    },
    Diff {
        target: Option<String>,
    },
    Deliver {
        target: Option<String>,
        mode: DeliverIntentMode,
    },
    Sync {
        target: Option<String>,
    },
    Push {
        target: Option<String>,
    },
    Plan {
        subcommand: PlanSubcommand,
        args: String,
        raw_text: String,
    },
    Go {
        text: String,
    },
    Auto,
    Close {
        target: Option<String>,
        force: bool,
    },
    Promote {
        target: Option<String>,
        prompt: String,
    },
    AgentSlash {
        command: CoreAgentSlashCommand,
        text: String,
    },
    UnknownCommand {
        command: String,
        args: String,
        raw_text: String,
    },
    Text {
        text: String,
    },
}

pub const CHANNEL_HELP: &str = concat!(
    "直接发消息（或图片/文件）：继续当前任务（没有当前任务时新建对话）\n",
    "引用我的某条消息回复：发给那条消息所属的任务，并切换为当前任务\n",
    "\n",
    "/new [项目] [需求] · 新建任务并切换（只发 /new 或 /new 项目 则下一条消息建任务）\n",
    "/tasks · 最近任务（可点按钮切换或停止）\n",
    "/use 编号 · 切换当前任务\n",
    "/where · 查看当前任务\n",
    "/end · 结束当前任务（不关闭，只解除绑定）\n",
    "/status [编号] · 任务状态\n",
    "/diff [编号] · 查看代码变更摘要\n",
    "/deliver [编号] · 交付任务（合入主干 / 合入并推送 / 创建 PR）\n",
    "/pr [编号] · 创建、更新或查看 PR 状态\n",
    "/sync [编号] · 同步最新主干到当前沙箱\n",
    "/push [编号] · 将已合入的本地主干推送到远端\n",
    "/close [编号] · 关闭任务（有未合并改动时弹出确认）\n",
    "/stop [编号] · 停止运行\n",
    "/model [review] [编号|名称|auto] · 查看或切换主程 / 审查模型\n",
    "/projects · 项目列表（可点按钮选定新建任务的项目）\n",
    "/promote [项目] [首条指令] · 将当前通用会话转入项目（不填项目则弹出选择卡片）\n",
    "\n",
    "规划与工程指令：/plan [需求|show] · /go [补充]（批准方案并实施）· /auto（退出 Plan）· /review · /check · /compact · /<技能名>",
);

fn slash_command_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)^/(\S+)\s*(.*)$").expect("valid slash command regex"))
}

fn first_token(text: &str) -> Option<&str> {
    text.split_whitespace().next()
}

fn is_review_scope_token(token: &str) -> bool {
    token.eq_ignore_ascii_case("review")
        || token.eq_ignore_ascii_case("reviewer")
        || token == "审查"
}

fn is_plan_show_token(args: &str) -> bool {
    args.eq_ignore_ascii_case("show") || args.eq_ignore_ascii_case("view") || args == "查看"
}

fn is_force_token(token: &str) -> bool {
    token.eq_ignore_ascii_case("--force")
        || token.eq_ignore_ascii_case("-f")
        || token.eq_ignore_ascii_case("force")
        || token == "强制"
}

pub fn parse_channel_text(input: &str) -> ChannelIntent {
    let text = input.trim();
    let Some(caps) = slash_command_re().captures(text) else {
        return ChannelIntent::Text {
            text: text.to_string(),
        };
    };
    let raw_command = caps.get(1).map_or("", |m| m.as_str());
    let command = raw_command.to_ascii_lowercase();
    let args = caps.get(2).map_or("", |m| m.as_str()).trim();
    let first = first_token(args).unwrap_or("");
    let optional_target = (!first.is_empty()).then(|| first.to_string());

    match command.as_str() {
        "help" | "h" => ChannelIntent::Help,
        "ping" => ChannelIntent::Ping,
        "projects" | "p" => ChannelIntent::Projects,
        "tasks" | "t" | "ls" => ChannelIntent::Tasks,
        "where" | "w" => ChannelIntent::Where,
        "end" => ChannelIntent::End,
        "new" | "n" => ChannelIntent::New {
            target: optional_target,
            text: args.to_string(),
        },
        "use" | "u" | "cd" => {
            if let Some(target) = optional_target {
                ChannelIntent::Use { target }
            } else {
                ChannelIntent::Help
            }
        }
        "status" | "s" => ChannelIntent::Status {
            target: optional_target,
        },
        "stop" => ChannelIntent::Stop {
            target: optional_target,
        },
        "model" | "models" | "m" => {
            if is_review_scope_token(first) {
                let rest = drop_first_token(args);
                ChannelIntent::Model {
                    scope: ModelSlotScope::Review,
                    target: (!rest.is_empty()).then_some(rest),
                }
            } else {
                ChannelIntent::Model {
                    scope: ModelSlotScope::Lead,
                    target: (!args.is_empty()).then(|| args.to_string()),
                }
            }
        }
        "diff" | "d" => ChannelIntent::Diff {
            target: optional_target,
        },
        "deliver" | "merge" => ChannelIntent::Deliver {
            target: optional_target,
            mode: DeliverIntentMode::Merge,
        },
        "pr" => ChannelIntent::Deliver {
            target: optional_target,
            mode: DeliverIntentMode::Pr,
        },
        "sync" => ChannelIntent::Sync {
            target: optional_target,
        },
        "push" => ChannelIntent::Push {
            target: optional_target,
        },
        "plan" => {
            if is_plan_show_token(args) {
                ChannelIntent::Plan {
                    subcommand: PlanSubcommand::Show,
                    args: String::new(),
                    raw_text: text.to_string(),
                }
            } else {
                ChannelIntent::Plan {
                    subcommand: PlanSubcommand::Prompt,
                    args: args.to_string(),
                    raw_text: text.to_string(),
                }
            }
        }
        "go" | "exec" | "implement" | "run" => ChannelIntent::Go {
            text: args.to_string(),
        },
        "auto" => ChannelIntent::Auto,
        "close" => {
            let tokens: Vec<&str> = args.split_whitespace().collect();
            let force = tokens.iter().any(|tok| is_force_token(tok));
            let target = tokens
                .iter()
                .find(|tok| !is_force_token(tok))
                .map(|s| (*s).to_string());
            ChannelIntent::Close { target, force }
        }
        "promote" | "to" => ChannelIntent::Promote {
            prompt: if optional_target.is_some() {
                drop_first_token(args)
            } else {
                String::new()
            },
            target: optional_target,
        },
        "review" => ChannelIntent::AgentSlash {
            command: CoreAgentSlashCommand::Review,
            text: text.to_string(),
        },
        "check" => ChannelIntent::AgentSlash {
            command: CoreAgentSlashCommand::Check,
            text: text.to_string(),
        },
        "compact" => ChannelIntent::AgentSlash {
            command: CoreAgentSlashCommand::Compact,
            text: text.to_string(),
        },
        _ => ChannelIntent::UnknownCommand {
            command: raw_command.to_string(),
            args: args.to_string(),
            raw_text: text.to_string(),
        },
    }
}

/// Strips the first whitespace-delimited token from text.
pub fn drop_first_token(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^\S+\s*").expect("valid drop first token regex"));
    re.replace(text, "").trim().to_string()
}
