//! Cross-platform PTY terminal session manager (`portable-pty`).
//!
//! Mirrors `src/hub/terminal.ts` with 100% functional, security, and wire parity:
//! - UTF-16 surrogate-safe bounded scrollback ring buffer with monotonic cursor
//! - Sanitized child environment (`build_sanitized_child_env` with `EnvSanitizePurpose::Terminal`)
//! - Interactive shell resolution (`resolve_interactive_terminal_shell`)
//! - 16ms / 16 KiB output coalescing and multi-subscriber fan-out
//! - Per-task session cap (`MAX_TERMINALS_PER_TASK = 4`), dimension validation (`1..=500`),
//!   1 MiB single-write ceiling, and SIGHUP -> 1s -> SIGKILL teardown

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::fs::canonical_root;
use mgs_core::shell::{ShellResolveDeps, resolve_interactive_terminal_shell};
use mgs_core::task_engine::{EnvSanitizePurpose, SanitizeEnvOptions, build_sanitized_child_env};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rand::RngCore;
use serde::{Deserialize, Serialize};

pub const MAX_TERMINAL_SCROLLBACK_CHARS: usize = 64 * 1024;
pub const MAX_TERMINAL_INPUT_BYTES: usize = 1024 * 1024;
pub const MAX_TERMINALS_PER_TASK: usize = 4;
pub const TERMINAL_COALESCE_MS: u64 = 16;
pub const TERMINAL_COALESCE_BYTES: usize = 16 * 1024;
pub const TERMINAL_MIN_DIM: u16 = 1;
pub const TERMINAL_MAX_DIM: u16 = 500;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalSessionStatus {
    Running,
    Exited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: String,
    pub project_root: String,
    pub task_id: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub status: TerminalSessionStatus,
    pub exit_code: Option<i32>,
    pub created_at: i64,
    pub cursor: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalEvent {
    Output {
        data: String,
        cursor: usize,
    },
    Exit {
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        cursor: usize,
    },
}

pub type TerminalListener = Arc<dyn Fn(TerminalEvent) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalReplay {
    pub data: String,
    pub cursor: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionReplay {
    pub info: TerminalSessionInfo,
    pub data: String,
    pub cursor: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct CreateTerminalOptions {
    pub project_root: PathBuf,
    pub task_id: String,
    pub cwd: PathBuf,
    pub cols: Option<i64>,
    pub rows: Option<i64>,
    pub reuse_existing: bool,
    /// Optional shell override (primarily for tests).
    pub shell: Option<String>,
}

/// Append output to a UTF-16 surrogate-safe bounded scrollback ring buffer
/// while advancing a monotonic UTF-16 code-unit cursor.
#[derive(Debug, Clone)]
pub struct TerminalRingBuffer {
    buf: String,
    buf_utf16_len: usize,
    end_cursor: usize,
    max_chars: usize,
}

impl Default for TerminalRingBuffer {
    fn default() -> Self {
        Self::new(MAX_TERMINAL_SCROLLBACK_CHARS)
    }
}

impl TerminalRingBuffer {
    pub fn new(max_chars: usize) -> Self {
        Self {
            buf: String::new(),
            buf_utf16_len: 0,
            end_cursor: 0,
            max_chars,
        }
    }

    pub fn cursor(&self) -> usize {
        self.end_cursor
    }

    pub fn start_cursor(&self) -> usize {
        self.end_cursor - self.buf_utf16_len
    }

    pub fn append(&mut self, chunk: &str) -> usize {
        if chunk.is_empty() {
            return self.end_cursor;
        }
        let chunk_u16: usize = chunk.chars().map(char::len_utf16).sum();
        self.end_cursor = self.end_cursor.saturating_add(chunk_u16);
        self.buf.push_str(chunk);
        self.buf_utf16_len += chunk_u16;

        if self.buf_utf16_len > self.max_chars {
            let target_cut_u16 = self.buf_utf16_len - self.max_chars;
            let (cut_byte, dropped_u16) =
                utf16_offset_to_safe_byte_index(&self.buf, target_cut_u16);
            self.buf.drain(..cut_byte);
            self.buf_utf16_len -= dropped_u16;
        }
        self.end_cursor
    }

    pub fn replay_since(&self, cursor: Option<i64>) -> TerminalReplay {
        let start = self.start_cursor();
        let Some(raw_cursor) = cursor else {
            return TerminalReplay {
                data: self.buf.clone(),
                cursor: self.end_cursor,
                truncated: start > 0,
            };
        };
        if raw_cursor < 0 {
            return TerminalReplay {
                data: self.buf.clone(),
                cursor: self.end_cursor,
                truncated: start > 0,
            };
        }
        let c = raw_cursor as usize;
        if c >= self.end_cursor {
            return TerminalReplay {
                data: String::new(),
                cursor: self.end_cursor,
                truncated: false,
            };
        }
        if c < start {
            return TerminalReplay {
                data: self.buf.clone(),
                cursor: self.end_cursor,
                truncated: true,
            };
        }
        let (byte_idx, _) = utf16_offset_to_safe_byte_index(&self.buf, c - start);
        TerminalReplay {
            data: self.buf[byte_idx..].to_string(),
            cursor: self.end_cursor,
            truncated: false,
        }
    }
}

/// Converts a UTF-16 code-unit offset into a valid UTF-8 byte boundary in `s`.
/// If `target_u16` lands on the low surrogate (second code unit) of a non-BMP character,
/// advances past the entire surrogate pair so neither UTF-16 nor UTF-8 is ever split mid-character.
fn utf16_offset_to_safe_byte_index(s: &str, target_u16: usize) -> (usize, usize) {
    if target_u16 == 0 {
        return (0, 0);
    }
    let mut acc_u16 = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if acc_u16 >= target_u16 {
            return (byte_idx, acc_u16);
        }
        let ch_u16 = ch.len_utf16();
        acc_u16 += ch_u16;
        if acc_u16 >= target_u16 {
            return (byte_idx + ch.len_utf8(), acc_u16);
        }
    }
    (s.len(), acc_u16)
}

pub fn validate_terminal_dimensions(
    cols: Option<i64>,
    rows: Option<i64>,
) -> MangosteenResult<(u16, u16)> {
    let c = cols.unwrap_or(100);
    let r = rows.unwrap_or(30);
    if c < i64::from(TERMINAL_MIN_DIM)
        || c > i64::from(TERMINAL_MAX_DIM)
        || r < i64::from(TERMINAL_MIN_DIM)
        || r > i64::from(TERMINAL_MAX_DIM)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("终端尺寸必须在 {TERMINAL_MIN_DIM}..{TERMINAL_MAX_DIM} 之间"),
        ));
    }
    Ok((c as u16, r as u16))
}

/// Incremental UTF-8 decoder mirroring JS `TextDecoder("utf-8", { fatal: false })` in stream mode.
#[derive(Default)]
struct StreamingUtf8Decoder {
    pending: Vec<u8>,
}

impl StreamingUtf8Decoder {
    fn decode(&mut self, bytes: &[u8], flush: bool) -> String {
        if bytes.is_empty() && (!flush || self.pending.is_empty()) {
            return String::new();
        }
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(valid) = std::str::from_utf8(&self.pending[..valid_up_to]) {
                            out.push_str(valid);
                        }
                        self.pending.drain(..valid_up_to);
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..invalid_len);
                        }
                        None => {
                            if flush && !self.pending.is_empty() {
                                out.push('\u{FFFD}');
                                self.pending.clear();
                            }
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

fn build_clean_shell_env(task_id: &str, shell_path: &str) -> BTreeMap<String, String> {
    let mut overrides: BTreeMap<String, Option<String>> = BTreeMap::new();
    #[cfg(not(windows))]
    {
        overrides.insert("SHELL".to_string(), Some(shell_path.to_string()));
    }
    #[cfg(windows)]
    {
        let _ = shell_path;
    }
    overrides.insert("TERM".to_string(), Some("xterm-256color".to_string()));
    overrides.insert("COLORTERM".to_string(), Some("truecolor".to_string()));
    overrides.insert("MANGOSTEEN_TASK_ID".to_string(), Some(task_id.to_string()));

    build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Terminal,
        harness: None,
        base_env: None,
        overrides: Some(overrides),
        platform: None,
    })
}

fn generate_terminal_id() -> String {
    let mut bytes = [0u8; 5];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("term-{}", hex::encode(bytes))
}

struct SessionState {
    id: String,
    project_root: String,
    task_id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    status: TerminalSessionStatus,
    exit_code: Option<i32>,
    created_at: i64,
    ring: TerminalRingBuffer,
    pending_out: String,
    flush_armed: bool,
    closed: bool,
    listeners: HashMap<u64, TerminalListener>,
}

impl SessionState {
    fn to_info(&self) -> TerminalSessionInfo {
        TerminalSessionInfo {
            id: self.id.clone(),
            project_root: self.project_root.clone(),
            task_id: self.task_id.clone(),
            cwd: self.cwd.clone(),
            cols: self.cols,
            rows: self.rows,
            status: self.status,
            exit_code: self.exit_code,
            created_at: self.created_at,
            cursor: self.ring.cursor(),
        }
    }
}

struct InternalTerminalSession {
    state: Mutex<SessionState>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
    child_pid: Option<u32>,
}

impl InternalTerminalSession {
    fn flush_pending(&self) {
        let dispatch: Option<(String, usize, Vec<TerminalListener>)> = {
            let mut st = self.state.lock().expect("terminal session lock poisoned");
            st.flush_armed = false;
            if st.pending_out.is_empty() || st.closed {
                st.pending_out.clear();
                None
            } else {
                let chunk = std::mem::take(&mut st.pending_out);
                let cursor = st.ring.cursor();
                let listeners: Vec<TerminalListener> = st.listeners.values().cloned().collect();
                Some((chunk, cursor, listeners))
            }
        };

        if let Some((data, cursor, listeners)) = dispatch {
            for listener in listeners {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    listener(TerminalEvent::Output {
                        data: data.clone(),
                        cursor,
                    });
                }));
            }
        }
    }

    fn schedule_output(self: &Arc<Self>, text: &str) {
        if text.is_empty() {
            return;
        }
        let (flush_now, arm_timer) = {
            let mut st = self.state.lock().expect("terminal session lock poisoned");
            if st.closed {
                return;
            }
            st.ring.append(text);
            st.pending_out.push_str(text);
            if st.pending_out.len() >= TERMINAL_COALESCE_BYTES {
                (true, false)
            } else if !st.flush_armed {
                st.flush_armed = true;
                (false, true)
            } else {
                (false, false)
            }
        };

        if flush_now {
            self.flush_pending();
            return;
        }

        if arm_timer {
            let weak = Arc::downgrade(self);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(TERMINAL_COALESCE_MS)).await;
                    if let Some(session) = weak.upgrade() {
                        session.flush_pending();
                    }
                });
            } else {
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(TERMINAL_COALESCE_MS));
                    if let Some(session) = weak.upgrade() {
                        session.flush_pending();
                    }
                });
            }
        }
    }

    fn terminate(&self) {
        let was_running = {
            let mut st = self.state.lock().expect("terminal session lock poisoned");
            st.closed = true;
            st.flush_armed = false;
            st.pending_out.clear();
            st.listeners.clear();
            st.status == TerminalSessionStatus::Running
        };

        if !was_running {
            return;
        }

        // Send SIGHUP first on Unix, matching TS `proc.kill("SIGHUP")`.
        #[cfg(unix)]
        if let Some(pid) = self.child_pid {
            // SAFETY: libc::kill with SIGHUP on a valid child PID is safe.
            unsafe {
                let _ = libc::kill(pid as libc::pid_t, libc::SIGHUP);
            }
        }

        // Close PTY master/writer handles so the slave receives EOF/SIGHUP.
        if let Ok(mut w) = self.writer.lock() {
            w.take();
        }
        if let Ok(mut m) = self.master.lock() {
            m.take();
        }

        // Schedule SIGKILL escalation after 1s if child is still alive.
        let pid_opt = self.child_pid;
        let child_slot = self.child.lock().ok().and_then(|mut c| c.take());

        std::thread::spawn(move || {
            #[cfg(not(unix))]
            let _ = pid_opt;

            let Some(mut child) = child_slot else {
                #[cfg(unix)]
                if let Some(pid) = pid_opt {
                    std::thread::sleep(Duration::from_millis(1000));
                    if mgs_core::fs::is_process_alive(pid) {
                        unsafe {
                            let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                        }
                    }
                }
                return;
            };

            let deadline = std::time::Instant::now() + Duration::from_millis(1000);
            while std::time::Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let _ = child.kill();
            #[cfg(unix)]
            if let Some(pid) = pid_opt {
                unsafe {
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
            let _ = child.wait();
        });
    }
}

/// Handle returned by [`TerminalManager::subscribe`]. Call [`TerminalSubscription::unsubscribe`]
/// or drop it? Note: callers can either hold it or call `unsubscribe()`; dropping does NOT
/// automatically unsubscribe so it mirrors JS `const unsub = mgr.subscribe(...); unsub();`.
pub struct TerminalSubscription {
    session: std::sync::Weak<InternalTerminalSession>,
    listener_id: u64,
}

impl TerminalSubscription {
    pub fn unsubscribe(self) {
        if let Some(session) = self.session.upgrade()
            && let Ok(mut st) = session.state.lock()
        {
            st.listeners.remove(&self.listener_id);
        }
    }
}

pub struct TerminalManager {
    sessions: Mutex<HashMap<String, Arc<InternalTerminalSession>>>,
    next_listener_id: AtomicU64,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

impl TerminalManager {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next_listener_id: AtomicU64::new(1),
        }
    }

    pub fn list_by_task(
        &self,
        project_root: &Path,
        task_id: &str,
    ) -> MangosteenResult<Vec<TerminalSessionInfo>> {
        let base = canonical_root(project_root)?.to_string_lossy().to_string();
        let sessions = self
            .sessions
            .lock()
            .expect("terminal manager lock poisoned");
        let mut out = Vec::new();
        for s in sessions.values() {
            let st = s.state.lock().expect("terminal session lock poisoned");
            if st.project_root == base && st.task_id == task_id {
                out.push(st.to_info());
            }
        }
        out.sort_by_key(|a| a.created_at);
        Ok(out)
    }

    pub fn get_info(&self, term_id: &str) -> Option<TerminalSessionInfo> {
        let session = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.get(term_id).cloned()
        }?;
        let st = session
            .state
            .lock()
            .expect("terminal session lock poisoned");
        Some(st.to_info())
    }

    pub fn create_or_get(
        &self,
        options: CreateTerminalOptions,
    ) -> MangosteenResult<TerminalSessionInfo> {
        let base = canonical_root(&options.project_root)?
            .to_string_lossy()
            .to_string();
        let (cols, rows) = validate_terminal_dimensions(options.cols, options.rows)?;

        let cwd_meta = std::fs::metadata(&options.cwd);
        if !cwd_meta.map(|m| m.is_dir()).unwrap_or(false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("终端工作目录不存在：{}", options.cwd.display()),
            ));
        }

        // Check existing sessions for this task under lock (reuse or cap-check + prune exited).
        {
            let mut sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            let mut live_count = 0usize;
            let mut stale_ids = Vec::new();
            let mut reuse_info: Option<TerminalSessionInfo> = None;

            for s in sessions.values() {
                let st = s.state.lock().expect("terminal session lock poisoned");
                if st.project_root == base && st.task_id == options.task_id {
                    match st.status {
                        TerminalSessionStatus::Running => {
                            live_count += 1;
                            if options.reuse_existing && reuse_info.is_none() {
                                reuse_info = Some(st.to_info());
                            }
                        }
                        TerminalSessionStatus::Exited => {
                            stale_ids.push(st.id.clone());
                        }
                    }
                }
            }

            if let Some(info) = reuse_info {
                return Ok(info);
            }
            if live_count >= MAX_TERMINALS_PER_TASK {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("单个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端会话"),
                ));
            }
            for stale_id in stale_ids {
                sessions.remove(&stale_id);
            }
        }

        let id = generate_terminal_id();
        let shell = resolve_interactive_terminal_shell(
            options.shell.as_deref(),
            &ShellResolveDeps::default(),
        );
        let env = build_clean_shell_env(&options.task_id, &shell.cmd);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建 PTY 失败: {err}"),
                )
            })?;

        let mut cmd_builder = CommandBuilder::new(&shell.cmd);
        cmd_builder.args(&shell.args);
        cmd_builder.cwd(&options.cwd);
        cmd_builder.env_clear();
        for (k, v) in env {
            cmd_builder.env(k, v);
        }

        let child = pair.slave.spawn_command(cmd_builder).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("启动终端进程失败: {err}"),
            )
        })?;
        let child_pid = child.process_id();
        // Drop slave handle immediately so EOF propagates cleanly on child exit.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("打开 PTY 读取流失败: {err}"),
            )
        })?;
        let writer = pair.master.take_writer().map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("打开 PTY 写入流失败: {err}"),
            )
        })?;

        let session = Arc::new(InternalTerminalSession {
            state: Mutex::new(SessionState {
                id: id.clone(),
                project_root: base,
                task_id: options.task_id,
                cwd: options.cwd.to_string_lossy().to_string(),
                cols,
                rows,
                status: TerminalSessionStatus::Running,
                exit_code: None,
                created_at: now_ms(),
                ring: TerminalRingBuffer::new(MAX_TERMINAL_SCROLLBACK_CHARS),
                pending_out: String::new(),
                flush_armed: false,
                closed: false,
                listeners: HashMap::new(),
            }),
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(Some(writer)),
            child: Mutex::new(Some(child)),
            child_pid,
        });

        let info = {
            let st = session
                .state
                .lock()
                .expect("terminal session lock poisoned");
            st.to_info()
        };

        {
            let mut sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.insert(id, Arc::clone(&session));
        }

        // Background PTY reader + exit notifier thread.
        let session_bg = Arc::clone(&session);
        std::thread::spawn(move || {
            let mut decoder = StreamingUtf8Decoder::default();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let decoded = decoder.decode(&buf[..n], false);
                        if !decoded.is_empty() {
                            session_bg.schedule_output(&decoded);
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }

            let tail = decoder.decode(&[], true);
            if !tail.is_empty() {
                session_bg.schedule_output(&tail);
            }
            session_bg.flush_pending();

            let exit_code = {
                let child_opt = session_bg.child.lock().ok().and_then(|mut c| c.take());
                child_opt
                    .and_then(|mut c| c.wait().ok())
                    .map(|status| status.exit_code() as i32)
            };

            let (cursor, listeners, was_closed) = {
                let mut st = session_bg
                    .state
                    .lock()
                    .expect("terminal session lock poisoned");
                st.status = TerminalSessionStatus::Exited;
                st.exit_code = exit_code;
                let cursor = st.ring.cursor();
                let listeners: Vec<TerminalListener> = st.listeners.values().cloned().collect();
                (cursor, listeners, st.closed)
            };

            if !was_closed {
                for listener in listeners {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        listener(TerminalEvent::Exit { exit_code, cursor });
                    }));
                }
            }
        });

        Ok(info)
    }

    pub fn replay(&self, term_id: &str, cursor: Option<i64>) -> Option<TerminalSessionReplay> {
        let session = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.get(term_id).cloned()
        }?;
        session.flush_pending();
        let st = session
            .state
            .lock()
            .expect("terminal session lock poisoned");
        let replay = st.ring.replay_since(cursor);
        Some(TerminalSessionReplay {
            info: st.to_info(),
            data: replay.data,
            cursor: replay.cursor,
            truncated: replay.truncated,
        })
    }

    pub fn write(&self, term_id: &str, data: &str) -> MangosteenResult<()> {
        let session = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.get(term_id).cloned()
        }
        .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "终端会话不存在"))?;

        {
            let st = session
                .state
                .lock()
                .expect("terminal session lock poisoned");
            if st.status != TerminalSessionStatus::Running {
                return Ok(());
            }
        }

        if data.len() > MAX_TERMINAL_INPUT_BYTES {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "单次终端输入超过 1 MiB 限制",
            ));
        }

        if let Ok(mut writer_guard) = session.writer.lock()
            && let Some(writer) = writer_guard.as_mut()
        {
            let _ = writer.write_all(data.as_bytes());
            let _ = writer.flush();
        }
        Ok(())
    }

    pub fn resize(&self, term_id: &str, cols: i64, rows: i64) -> MangosteenResult<()> {
        let session = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.get(term_id).cloned()
        }
        .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "终端会话不存在"))?;

        let (c, r) = validate_terminal_dimensions(Some(cols), Some(rows))?;
        let is_running = {
            let mut st = session
                .state
                .lock()
                .expect("terminal session lock poisoned");
            st.cols = c;
            st.rows = r;
            st.status == TerminalSessionStatus::Running
        };

        if is_running
            && let Ok(master_guard) = session.master.lock()
            && let Some(master) = master_guard.as_ref()
        {
            let _ = master.resize(PtySize {
                rows: r,
                cols: c,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
        Ok(())
    }

    pub fn subscribe(&self, term_id: &str, listener: TerminalListener) -> TerminalSubscription {
        let session = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.get(term_id).cloned()
        };
        let Some(session) = session else {
            return TerminalSubscription {
                session: std::sync::Weak::new(),
                listener_id: 0,
            };
        };
        let listener_id = self.next_listener_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut st = session
                .state
                .lock()
                .expect("terminal session lock poisoned");
            st.listeners.insert(listener_id, listener);
        }
        TerminalSubscription {
            session: Arc::downgrade(&session),
            listener_id,
        }
    }

    pub fn close(&self, term_id: &str) -> bool {
        let session = {
            let mut sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.remove(term_id)
        };
        let Some(session) = session else {
            return false;
        };
        session.terminate();
        true
    }

    pub fn close_by_task(&self, project_root: &Path, task_id: &str) -> MangosteenResult<usize> {
        let base = canonical_root(project_root)?.to_string_lossy().to_string();
        let target_ids: Vec<String> = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions
                .values()
                .filter_map(|s| {
                    let st = s.state.lock().expect("terminal session lock poisoned");
                    if st.project_root == base && st.task_id == task_id {
                        Some(st.id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let mut count = 0;
        for id in target_ids {
            if self.close(&id) {
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn close_by_project(&self, project_root: &Path) -> MangosteenResult<usize> {
        let base = canonical_root(project_root)?.to_string_lossy().to_string();
        let target_ids: Vec<String> = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions
                .values()
                .filter_map(|s| {
                    let st = s.state.lock().expect("terminal session lock poisoned");
                    if st.project_root == base {
                        Some(st.id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let mut count = 0;
        for id in target_ids {
            if self.close(&id) {
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn close_all(&self) {
        let ids: Vec<String> = {
            let sessions = self
                .sessions
                .lock()
                .expect("terminal manager lock poisoned");
            sessions.keys().cloned().collect()
        };
        for id in ids {
            self.close(&id);
        }
    }
}
