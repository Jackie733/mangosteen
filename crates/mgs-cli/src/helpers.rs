//! Shared CLI formatting, root path resolution, bind URL formatting, and I/O context helpers.
//!
//! Mirrors `src/cli/helpers.ts` and `hubBindUrl` in `src/core/net.ts`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mgs_core::fs::canonical_root;
use mgs_core::shell::default_hub_port;
use mgs_hub::registry::resolve_hub_dir;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde::Serialize;

/// Injectable I/O and environment context so CLI commands can be tested in parallel without
/// mutating global process environment variables or standard streams.
#[derive(Clone)]
pub struct CliContext {
    pub cwd: PathBuf,
    pub hub_dir: PathBuf,
    pub stdout: Arc<Mutex<Box<dyn Write + Send>>>,
    pub stderr: Arc<Mutex<Box<dyn Write + Send>>>,
    pub open_browser_disabled: bool,
}

impl CliContext {
    /// Creates a production context bound to process cwd, `resolve_hub_dir()`, and real stdio.
    pub fn stdio() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self {
            cwd,
            hub_dir: resolve_hub_dir(),
            stdout: Arc::new(Mutex::new(Box::new(std::io::stdout()))),
            stderr: Arc::new(Mutex::new(Box::new(std::io::stderr()))),
            open_browser_disabled: false,
        }
    }

    /// Creates a buffered in-memory context for deterministic parallel tests.
    pub fn buffered(cwd: PathBuf, hub_dir: PathBuf) -> (Self, SharedBuffer, SharedBuffer) {
        let out_buf = SharedBuffer::default();
        let err_buf = SharedBuffer::default();
        let ctx = Self {
            cwd,
            hub_dir,
            stdout: Arc::new(Mutex::new(Box::new(out_buf.clone()))),
            stderr: Arc::new(Mutex::new(Box::new(err_buf.clone()))),
            open_browser_disabled: true,
        };
        (ctx, out_buf, err_buf)
    }

    pub fn write_stdout(&self, text: &str) {
        if let Ok(mut out) = self.stdout.lock() {
            let _ = out.write_all(text.as_bytes());
            let _ = out.flush();
        }
    }

    pub fn write_stderr(&self, text: &str) {
        if let Ok(mut err) = self.stderr.lock() {
            let _ = err.write_all(text.as_bytes());
            let _ = err.flush();
        }
    }

    pub fn print_json<T: Serialize>(&self, data: &T) {
        let rendered = serde_json::to_string_pretty(data).unwrap_or_else(|_| "null".to_string());
        self.write_stdout(&format!("{rendered}\n"));
    }
}

/// Thread-safe in-memory buffer implementing [`std::io::Write`].
#[derive(Clone, Default)]
pub struct SharedBuffer {
    inner: Arc<Mutex<Vec<u8>>>,
}

impl SharedBuffer {
    pub fn to_string_lossy(&self) -> String {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        String::from_utf8_lossy(&guard).into_owned()
    }
}

impl Write for SharedBuffer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub fn resolve_default_root(cwd: &Path) -> MangosteenResult<PathBuf> {
    canonical_root(cwd)
}

pub fn print_json<T: Serialize>(data: &T) {
    let rendered = serde_json::to_string_pretty(data).unwrap_or_else(|_| "null".to_string());
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{rendered}");
}

/// Formats `http://<host>:<port>` with proper IPv6 bracket handling.
/// Mirrors `hubBindUrl` in `src/core/net.ts`.
pub fn hub_bind_url(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') && !trimmed.ends_with(']') {
        format!("http://[{trimmed}]:{port}")
    } else {
        format!("http://{trimmed}:{port}")
    }
}

/// Canonicalizes a path even when leaf components do not yet exist.
pub fn canonical_path_lossy(value: &Path) -> PathBuf {
    let abs = if value.is_absolute() {
        value.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(value))
            .unwrap_or_else(|_| value.to_path_buf())
    };
    if abs.exists()
        && let Ok(real) = canonical_root(&abs)
    {
        return real;
    }
    if let (Some(parent), Some(name)) = (abs.parent(), abs.file_name()) {
        if parent == abs {
            return abs;
        }
        return canonical_path_lossy(parent).join(name);
    }
    abs
}

pub fn parse_strict_port(raw: &str) -> MangosteenResult<u16> {
    if !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && let Ok(port) = raw.parse::<u16>()
        && port >= 1
    {
        return Ok(port);
    }
    Err(MangosteenError::new(
        MangosteenErrorCode::InvalidInput,
        format!("无效端口号: {raw}"),
    ))
}

pub fn help_text() -> String {
    let default_port = default_hub_port(None);
    [
        "Mangosteen — 对话驱动的异步多 Worktree 指挥台".to_string(),
        String::new(),
        "用法：mgs <command> [options]".to_string(),
        String::new(),
        "常用命令：".to_string(),
        "  mgs open [--general]                                     启动（如未运行）并打开 Web 工作台（--general 直达通用会话）".to_string(),
        format!("  mgs start [--port {default_port}] [--host 127.0.0.1]               后台启动 Hub（不打开浏览器）"),
        "  mgs stop                                                 停止后台 Hub".to_string(),
        "  mgs restart                                              重启后台 Hub".to_string(),
        "  mgs status                                               查看 Hub 与系统服务运行状态".to_string(),
        "  mgs check [--url <origin>] [--root <path>]               验证运行中 Hub 的 HTTP/WS/CLI 健康状态".to_string(),
        format!("  mgs serve [--port {default_port}] [--host 127.0.0.1] [--single]    前台运行 Hub 服务（默认多项目 Hub）"),
        "  mgs init [--name <name>] [--privacy local|tracked]       初始化当前目录为 Mangosteen 项目".to_string(),
        "  mgs tasks [--general] [--scope open|closed|all] [--json] 列出当前项目任务或通用会话".to_string(),
        "  mgs diagnose [--bundle [path]] [--days N] [--task <id>]  输出或导出脱敏离线诊断包（支持 --keep-home）".to_string(),
        format!("  mgs service install [--port {default_port}] [--host 127.0.0.1] [--no-linger] [--clear-proxy]  安装并启动本机常驻用户级服务"),
        "  mgs service status | start | stop | restart | password | hold | uninstall  管理本机常驻用户级服务或 WSL 保活".to_string(),
        "  mgs nodes add <id> [--name <显示名>] [--hub <url>]       在主控 Hub 注册远端执行节点并生成接入命令".to_string(),
        "  mgs nodes list | rotate-token <id> | remove <id>         管理已注册的远端执行节点".to_string(),
        "  mgs node connect <hubUrl> --id <id> --token <token>      将当前设备作为无头执行节点接入主控 Hub（支持 --save-only）".to_string(),
        "  mgs node export enable [--allow-insecure-lan] | disable | status  显式管理本机 Runtime 的出站节点共享".to_string(),
        "  mgs node run | install [--no-linger] [--clear-proxy] | status | start | stop | restart | uninstall  运行或托管本机执行节点常驻服务".to_string(),
        "  mgs mobile status | pair | approve | reject | list | revoke | relay | bark  管理 iOS 端配对、加密中继与 Bark 推送".to_string(),
        "  mgs version [--json]                                     查看当前 Runtime 版本与构建信息".to_string(),
        String::new(),
        "全局参数：".to_string(),
        "  --root <path>    指定目标项目根目录".to_string(),
        "  --hub-dir <path> 指定 Hub 数据目录（默认 ~/.mangosteen-hub）".to_string(),
        "  --json           以 JSON 格式输出".to_string(),
        "  --version        显示版本号".to_string(),
        "  --help           显示帮助信息".to_string(),
    ]
    .join("\n")
}
