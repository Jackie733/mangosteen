//! Shared UTF-8 newline-delimited JSON-RPC stream framer and minimal `initialize` probe over stdio.
//!
//! Mirrors `src/hub/drivers/jsonrpc_process.ts`.

use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use mgs_core::fs::is_process_alive;
use mgs_core::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, is_process_group_alive,
    kill_tokio_child_process_tree,
};
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;

pub const DEFAULT_MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS: u64 = 6_000;

/// Incremental UTF-8 decoder that buffers incomplete trailing multi-byte sequences across reads.
#[derive(Default)]
pub struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub fn decode(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        let mut combined;
        let slice = if self.pending.is_empty() {
            bytes
        } else {
            combined = std::mem::take(&mut self.pending);
            combined.extend_from_slice(bytes);
            combined.as_slice()
        };

        let mut out = String::new();
        let mut rest = slice;
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        // SAFETY: `from_utf8` verified `..valid_up_to` is valid UTF-8.
                        out.push_str(unsafe {
                            std::str::from_utf8_unchecked(&rest[..valid_up_to])
                        });
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            rest = &rest[valid_up_to + invalid_len..];
                        }
                        None => {
                            self.pending.extend_from_slice(&rest[valid_up_to..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let pending = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&pending).into_owned()
    }
}

/// Shared JSON-RPC 2.0 error payload returned by stdio driver connections.
#[derive(Debug, Clone)]
pub struct RpcError {
    pub message: String,
    pub rpc_code: Option<i64>,
}

impl RpcError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            rpc_code: None,
        }
    }

    pub fn with_code(message: impl Into<String>, rpc_code: Option<i64>) -> Self {
        Self {
            message: message.into(),
            rpc_code,
        }
    }
}

/// Pending JSON-RPC 2.0 request awaiting a response from the child worker.
pub struct PendingRpc {
    pub method: String,
    pub tx: oneshot::Sender<Result<Value, RpcError>>,
}

/// Coerces a JSON-RPC `id` field (number or decimal string) into `i64`.
pub fn json_rpc_id_to_i64(id: &Value) -> Option<i64> {
    id.as_i64()
        .or_else(|| id.as_u64().and_then(|u| i64::try_from(u).ok()))
        .or_else(|| id.as_str().and_then(|s| s.parse::<i64>().ok()))
}

/// Dispatches a JSON-RPC response object (`result` or `error`) to its waiting [`PendingRpc`].
pub fn resolve_pending_rpc(req: PendingRpc, msg: &Map<String, Value>) {
    if let Some(err_val) = msg.get("error").filter(|v| v.is_object()) {
        let err_rec = err_val.as_object().expect("checked is_object");
        let err_msg = err_rec
            .get("message")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| err_val.to_string());
        let rpc_code = err_rec.get("code").and_then(Value::as_i64);
        let _ = req.tx.send(Err(RpcError::with_code(
            format!("{}: {err_msg}", req.method),
            rpc_code,
        )));
    } else {
        let result = msg.get("result").cloned().unwrap_or(Value::Null);
        let _ = req.tx.send(Ok(result));
    }
}

/// Awaits a pending JSON-RPC oneshot response with optional timeout and cleanup callback.
pub async fn await_rpc_response<F>(
    rx: oneshot::Receiver<Result<Value, RpcError>>,
    timeout_ms: Option<u64>,
    closed_msg: impl Into<String>,
    timeout_msg: impl Into<String>,
    on_timeout: F,
) -> Result<Value, RpcError>
where
    F: FnOnce(),
{
    let closed_msg = closed_msg.into();
    if let Some(ms) = timeout_ms {
        match tokio::time::timeout(Duration::from_millis(ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(RpcError::new(closed_msg)),
            Err(_) => {
                on_timeout();
                Err(RpcError::new(timeout_msg))
            }
        }
    } else {
        match rx.await {
            Ok(res) => res,
            Err(_) => Err(RpcError::new(closed_msg)),
        }
    }
}

/// Sends a POSIX signal to a child's dedicated process group, falling back to the child PID.
#[cfg(unix)]
pub fn signal_child_process_group(pid: u32, child_exited: bool, sig: libc::c_int) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: `killpg` targets the child's dedicated process group (never our own PID/group).
    if unsafe { libc::killpg(raw_pid, sig) } == 0 {
        return true;
    }
    let err = std::io::Error::last_os_error().raw_os_error();
    if err == Some(libc::ESRCH) && child_exited {
        return false;
    }
    // SAFETY: fallback signal to the child PID when it is not a process group leader.
    unsafe { libc::kill(raw_pid, sig) == 0 }
}

/// Returns true once neither the child process group nor the child PID itself is still alive.
pub fn is_process_group_gone(pid: u32, child_exited: bool) -> bool {
    !is_process_group_alive(pid) && (child_exited || !is_process_alive(pid))
}

/// Incremental UTF-8 newline-delimited JSON-RPC stream framer for persistent stdio workers.
///
/// Protects long-lived workers against unbounded buffer growth when an oversized corrupted
/// line arrives, without losing sync for subsequent newline-terminated lines.
pub struct LineFramer {
    on_line: Box<dyn FnMut(&str) + Send>,
    on_activity: Option<Arc<dyn Fn() + Send + Sync>>,
    max_line_bytes: usize,
    utf8: Utf8StreamDecoder,
    line_buf: String,
    dropping_oversized: bool,
}

impl LineFramer {
    pub fn new(
        on_line: impl FnMut(&str) + Send + 'static,
        on_activity: Option<Arc<dyn Fn() + Send + Sync>>,
        max_line_bytes: Option<usize>,
    ) -> Self {
        Self {
            on_line: Box::new(on_line),
            on_activity,
            max_line_bytes: max_line_bytes.unwrap_or(DEFAULT_MAX_LINE_BYTES),
            utf8: Utf8StreamDecoder::default(),
            line_buf: String::new(),
            dropping_oversized: false,
        }
    }

    fn decode_utf8_streaming(&mut self, bytes: &[u8]) -> String {
        self.utf8.decode(bytes)
    }

    fn finish_utf8(&mut self) -> String {
        self.utf8.finish()
    }

    fn emit_line(&mut self, raw: &str) {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        (self.on_line)(line);
    }

    pub fn push(&mut self, buf: &[u8]) {
        if !buf.is_empty()
            && let Some(cb) = &self.on_activity
        {
            cb();
        }
        let chunk = self.decode_utf8_streaming(buf);
        let Some(first_nl) = chunk.find('\n') else {
            if !self.dropping_oversized {
                self.line_buf.push_str(&chunk);
                if self.line_buf.len() > self.max_line_bytes {
                    self.line_buf.clear();
                    self.dropping_oversized = true;
                }
            }
            return;
        };

        let mut start = 0usize;
        let mut nl_idx = Some(first_nl);
        let mut first = true;
        while let Some(idx) = nl_idx {
            let piece = &chunk[start..idx];
            if first {
                first = false;
                if self.dropping_oversized {
                    self.dropping_oversized = false;
                    self.line_buf.clear();
                } else {
                    let mut line = std::mem::take(&mut self.line_buf);
                    line.push_str(piece);
                    if line.len() <= self.max_line_bytes {
                        self.emit_line(&line);
                    }
                }
            } else if piece.len() <= self.max_line_bytes {
                self.emit_line(piece);
            }
            start = idx + 1;
            nl_idx = chunk[start..].find('\n').map(|off| start + off);
        }

        if start < chunk.len() {
            let tail = &chunk[start..];
            if tail.len() > self.max_line_bytes {
                self.line_buf.clear();
                self.dropping_oversized = true;
            } else {
                self.line_buf.push_str(tail);
            }
        }
    }

    pub fn flush(&mut self) {
        let rest = self.finish_utf8();
        if self.dropping_oversized {
            self.line_buf.clear();
            self.dropping_oversized = false;
            return;
        }
        let mut combined = std::mem::take(&mut self.line_buf);
        combined.push_str(&rest);
        if !combined.trim().is_empty() {
            self.emit_line(&combined);
        }
    }
}

#[derive(Debug, Clone)]
pub struct JsonRpcProbeOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub params: Map<String, Value>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct JsonRpcProbeResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub result: Option<Map<String, Value>>,
    pub error: Option<String>,
}

fn parse_initialize_response_line(raw_line: &str) -> Option<Result<Map<String, Value>, String>> {
    let line = raw_line.trim();
    if !line.starts_with('{') {
        return None;
    }
    let parsed: Value = serde_json::from_str(line).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("id").and_then(Value::as_i64) != Some(1) {
        return None;
    }
    if let Some(res) = obj.get("result").and_then(Value::as_object) {
        return Some(Ok(res.clone()));
    }
    if let Some(err) = obj.get("error") {
        let err_msg = err
            .as_object()
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| err.to_string());
        return Some(Err(format!("ACP initialize 返回错误: {err_msg}")));
    }
    None
}

/// Runs a minimal JSON-RPC 2.0 `initialize` handshake over stdio and terminates the probe process group cleanly.
pub async fn probe_jsonrpc_initialize(opts: JsonRpcProbeOptions) -> JsonRpcProbeResult {
    let started = Instant::now();
    let timeout_ms = opts.timeout_ms.unwrap_or(DEFAULT_PROBE_TIMEOUT_MS);

    let resolved =
        match resolve_command_spawn(&opts.command, &opts.args, &ShellResolveDeps::default()) {
            Ok(r) => r,
            Err(err) => {
                return JsonRpcProbeResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    result: None,
                    error: Some(format!("无法启动命令 {}: {}", opts.command, err.message)),
                };
            }
        };

    let mut cmd = Command::new(&resolved.command);
    cmd.args(&resolved.args)
        .current_dir(&opts.cwd)
        .env_clear()
        .envs(&opts.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_tokio_process_group(&mut cmd);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return JsonRpcProbeResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                result: None,
                error: Some(format!("无法启动命令 {}: {}", opts.command, err)),
            };
        }
    };

    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(mut err_stream) = stderr {
            let mut chunk = [0u8; 512];
            while buf.len() < 1024 {
                match err_stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = String::from_utf8_lossy(&chunk[..n]);
                        let remaining = 1024usize.saturating_sub(buf.len());
                        if s.len() <= remaining {
                            buf.push_str(&s);
                        } else {
                            for ch in s.chars() {
                                if buf.len() + ch.len_utf8() > 1024 {
                                    break;
                                }
                                buf.push(ch);
                            }
                            break;
                        }
                    }
                }
            }
        }
        buf
    });

    let init_line = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": Value::Object(opts.params),
        })
    );

    if let Some(writer) = stdin.as_mut() {
        if let Err(err) = writer.write_all(init_line.as_bytes()).await {
            drop(stdin);
            kill_tokio_child_process_tree(&mut child, KillProcessTreeOptions::default()).await;
            stderr_handle.abort();
            return JsonRpcProbeResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                result: None,
                error: Some(err.to_string()),
            };
        }
        let _ = writer.flush().await;
    }

    let read_future = async {
        let mut out_stream = stdout.take()?;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let mut framer = LineFramer::new(
            move |line| {
                let _ = tx.send(line.to_string());
            },
            None,
            None,
        );
        let mut buf = [0u8; 4096];
        loop {
            match out_stream.read(&mut buf).await {
                Ok(0) => {
                    framer.flush();
                    while let Ok(line) = rx.try_recv() {
                        if let Some(parsed) = parse_initialize_response_line(&line) {
                            return Some(parsed);
                        }
                    }
                    return None;
                }
                Ok(n) => {
                    framer.push(&buf[..n]);
                    while let Ok(line) = rx.try_recv() {
                        if let Some(parsed) = parse_initialize_response_line(&line) {
                            return Some(parsed);
                        }
                    }
                }
                Err(_) => return None,
            }
        }
    };

    let outcome = tokio::time::timeout(Duration::from_millis(timeout_ms), read_future).await;
    let latency_ms = started.elapsed().as_millis() as u64;

    let result = match outcome {
        Ok(Some(Ok(res_map))) => JsonRpcProbeResult {
            ok: true,
            latency_ms,
            result: Some(res_map),
            error: None,
        },
        Ok(Some(Err(err_msg))) => JsonRpcProbeResult {
            ok: false,
            latency_ms,
            result: None,
            error: Some(err_msg),
        },
        Ok(None) => {
            let status_code = tokio::time::timeout(Duration::from_millis(250), child.wait())
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|st| st.code());
            let stderr_text = tokio::time::timeout(Duration::from_millis(200), stderr_handle)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            let trimmed_err = stderr_text.trim();
            let tail = if trimmed_err.is_empty() {
                String::new()
            } else {
                let clipped: String = trimmed_err.chars().take(240).collect();
                format!(": {clipped}")
            };
            let code_label = status_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "null".to_string());
            drop(stdin);
            kill_tokio_child_process_tree(&mut child, KillProcessTreeOptions::default()).await;
            return JsonRpcProbeResult {
                ok: false,
                latency_ms,
                result: None,
                error: Some(format!("进程提前退出 (code={code_label}){tail}")),
            };
        }
        Err(_) => {
            let secs = (timeout_ms as f64 / 1000.0).round() as u64;
            JsonRpcProbeResult {
                ok: false,
                latency_ms,
                result: None,
                error: Some(format!("ACP initialize 握手超时（>{secs}s）")),
            }
        }
    };

    drop(stdin);
    stderr_handle.abort();
    kill_tokio_child_process_tree(&mut child, KillProcessTreeOptions::default()).await;
    result
}
