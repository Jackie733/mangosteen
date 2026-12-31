//! Pure-Rust headless multi-tab terminal session manager (`TerminalTabManager`).
//!
//! Supports up to [`MAX_TERMINALS_PER_TASK`] (`4`) concurrent tabs per task and cleanly attaches to:
//! - In-process [`mgs_hub::terminal::TerminalManager`] (zero-hop local PTY with replay + live push)
//! - Standalone `portable-pty` local shells
//! - Remote WebSocket byte stream sinks ([`RemoteTerminalSink`])
//! - Headless virtual VT tabs (for deterministic testing and PTY-unavailable fallback)

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Context as _, Result, anyhow};
use mgs_hub::terminal::{
    CreateTerminalOptions, TerminalEvent, TerminalManager, TerminalSessionStatus,
    TerminalSubscription,
};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};

use super::vt::{
    DEFAULT_COLS, DEFAULT_ROWS, SearchMatch, SelectionRange, TerminalSnapshot, TerminalVt,
};

pub use mgs_hub::terminal::MAX_TERMINALS_PER_TASK;

pub type DirtyNotifier = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalTabStatus {
    Running,
    Exited(Option<i32>),
    Detached,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalTabInfo {
    pub id: String,
    pub title: String,
    pub backend_label: String,
    pub status: TerminalTabStatus,
    pub hub_term_id: Option<String>,
    pub cwd: Option<PathBuf>,
    pub cols: usize,
    pub rows: usize,
}

/// Sink trait for driving a remote terminal session (e.g. over Hub WebSocket).
pub trait RemoteTerminalSink: Send + Sync {
    fn send_input(&self, data: &[u8]) -> Result<()>;
    fn send_resize(&self, cols: u16, rows: u16) -> Result<()>;
    fn close(&self);
}

#[derive(Clone)]
struct HubRestartSpec {
    manager: Arc<TerminalManager>,
    project_root: PathBuf,
    task_id: String,
    cwd: PathBuf,
    shell: Option<String>,
}

enum TerminalBackend {
    Hub {
        manager: Arc<TerminalManager>,
        term_id: String,
        subscription: Mutex<Option<TerminalSubscription>>,
        close_on_drop: bool,
        restart_spec: Option<HubRestartSpec>,
    },
    LocalPty {
        master: Mutex<Option<Box<dyn MasterPty + Send>>>,
        writer: Mutex<Option<Box<dyn Write + Send>>>,
        child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
        cwd: Option<PathBuf>,
        shell: Option<String>,
    },
    Remote {
        sink: Arc<dyn RemoteTerminalSink>,
    },
    Virtual,
}

impl TerminalBackend {
    fn label(&self) -> String {
        match self {
            Self::Hub { term_id, .. } => format!("Hub PTY ({term_id})"),
            Self::LocalPty { shell, .. } => {
                let name = shell.as_deref().unwrap_or("shell");
                format!("Local PTY ({name})")
            }
            Self::Remote { .. } => "Remote WS PTY".to_string(),
            Self::Virtual => "Virtual VT".to_string(),
        }
    }

    fn hub_term_id(&self) -> Option<String> {
        match self {
            Self::Hub { term_id, .. } => Some(term_id.clone()),
            _ => None,
        }
    }

    fn write(&self, bytes: &[u8], vt: &Arc<Mutex<TerminalVt>>) -> Result<()> {
        match self {
            Self::Hub {
                manager, term_id, ..
            } => {
                let text = String::from_utf8_lossy(bytes);
                manager
                    .write(term_id, &text)
                    .map_err(|err| anyhow!("hub terminal write failed: {err}"))
            }
            Self::LocalPty { writer, .. } => {
                if let Ok(mut guard) = writer.lock()
                    && let Some(w) = guard.as_mut()
                {
                    w.write_all(bytes)?;
                    w.flush()?;
                }
                Ok(())
            }
            Self::Remote { sink } => sink.send_input(bytes),
            Self::Virtual => {
                if let Ok(mut guard) = vt.lock() {
                    guard.feed_bytes(bytes);
                }
                Ok(())
            }
        }
    }

    fn resize(&self, cols: usize, rows: usize) -> Result<()> {
        let clamped_cols = cols.clamp(2, 500) as u16;
        let clamped_rows = rows.clamp(1, 500) as u16;
        match self {
            Self::Hub {
                manager, term_id, ..
            } => manager
                .resize(term_id, i64::from(clamped_cols), i64::from(clamped_rows))
                .map_err(|err| anyhow!("hub terminal resize failed: {err}")),
            Self::LocalPty { master, .. } => {
                if let Ok(guard) = master.lock()
                    && let Some(m) = guard.as_ref()
                {
                    m.resize(PtySize {
                        rows: clamped_rows,
                        cols: clamped_cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    })?;
                }
                Ok(())
            }
            Self::Remote { sink } => sink.send_resize(clamped_cols, clamped_rows),
            Self::Virtual => Ok(()),
        }
    }

    fn shutdown(&self) {
        match self {
            Self::Hub {
                manager,
                term_id,
                subscription,
                close_on_drop,
                ..
            } => {
                if let Ok(mut sub) = subscription.lock()
                    && let Some(handle) = sub.take()
                {
                    handle.unsubscribe();
                }
                if *close_on_drop {
                    let _ = manager.close(term_id);
                }
            }
            Self::LocalPty {
                master,
                writer,
                child,
                ..
            } => {
                if let Ok(mut w) = writer.lock() {
                    w.take();
                }
                if let Ok(mut m) = master.lock() {
                    m.take();
                }
                if let Ok(mut c) = child.lock()
                    && let Some(mut proc_handle) = c.take()
                {
                    let _ = proc_handle.kill();
                    let _ = proc_handle.wait();
                }
            }
            Self::Remote { sink } => sink.close(),
            Self::Virtual => {}
        }
    }
}

struct TerminalTab {
    id: String,
    title: String,
    cwd: Option<PathBuf>,
    vt: Arc<Mutex<TerminalVt>>,
    status: Arc<Mutex<TerminalTabStatus>>,
    backend: TerminalBackend,
}

impl TerminalTab {
    fn info(&self) -> TerminalTabInfo {
        let (cols, rows) = self
            .vt
            .lock()
            .map(|v| (v.size().cols, v.size().rows))
            .unwrap_or((DEFAULT_COLS, DEFAULT_ROWS));
        let status = self
            .status
            .lock()
            .map(|s| *s)
            .unwrap_or(TerminalTabStatus::Detached);
        TerminalTabInfo {
            id: self.id.clone(),
            title: self.title.clone(),
            backend_label: self.backend.label(),
            status,
            hub_term_id: self.backend.hub_term_id(),
            cwd: self.cwd.clone(),
            cols,
            rows,
        }
    }
}

/// Manages up to [`MAX_TERMINALS_PER_TASK`] terminal tabs for a task/view.
pub struct TerminalTabManager {
    tabs: Vec<Arc<TerminalTab>>,
    active_tab_id: Option<String>,
    next_tab_seq: AtomicU64,
    dirty_notifier: Option<DirtyNotifier>,
}

impl Default for TerminalTabManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for TerminalTabManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

impl TerminalTabManager {
    pub fn new() -> Self {
        Self {
            tabs: Vec::new(),
            active_tab_id: None,
            next_tab_seq: AtomicU64::new(1),
            dirty_notifier: None,
        }
    }

    pub fn with_dirty_notifier(notifier: DirtyNotifier) -> Self {
        let mut mgr = Self::new();
        mgr.dirty_notifier = Some(notifier);
        mgr
    }

    pub fn set_dirty_notifier(&mut self, notifier: Option<DirtyNotifier>) {
        self.dirty_notifier = notifier;
    }

    pub fn max_tabs(&self) -> usize {
        MAX_TERMINALS_PER_TASK
    }

    pub fn tab_count(&self) -> usize {
        self.tabs.len()
    }

    pub fn is_full(&self) -> bool {
        self.tabs.len() >= MAX_TERMINALS_PER_TASK
    }

    pub fn active_tab_id(&self) -> Option<&str> {
        self.active_tab_id.as_deref()
    }

    pub fn set_active_tab(&mut self, tab_id: &str) -> bool {
        if self.tabs.iter().any(|t| t.id == tab_id) {
            self.active_tab_id = Some(tab_id.to_string());
            true
        } else {
            false
        }
    }

    pub fn tabs(&self) -> Vec<TerminalTabInfo> {
        self.tabs.iter().map(|t| t.info()).collect()
    }

    pub fn active_tab_info(&self) -> Option<TerminalTabInfo> {
        self.active_tab().map(|t| t.info())
    }

    fn next_tab_id(&self) -> (String, u64) {
        let seq = self.next_tab_seq.fetch_add(1, Ordering::Relaxed);
        (format!("tab-{seq}"), seq)
    }

    fn notify_dirty(&self) {
        if let Some(cb) = &self.dirty_notifier {
            cb();
        }
    }

    fn find_tab(&self, tab_id: &str) -> Option<&Arc<TerminalTab>> {
        self.tabs.iter().find(|t| t.id == tab_id)
    }

    fn active_tab(&self) -> Option<&Arc<TerminalTab>> {
        let id = self.active_tab_id.as_deref()?;
        self.find_tab(id)
    }

    /// Creates (or reuses) a PTY session inside `mgs_hub::terminal::TerminalManager`
    /// and binds it to a tab with zero-hop in-process replay + live event streaming.
    pub fn attach_hub_session(
        &mut self,
        manager: Arc<TerminalManager>,
        options: CreateTerminalOptions,
    ) -> MangosteenResult<TerminalTabInfo> {
        if !options.reuse_existing && self.is_full() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("单个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端会话"),
            ));
        }

        let restart_spec = HubRestartSpec {
            manager: Arc::clone(&manager),
            project_root: options.project_root.clone(),
            task_id: options.task_id.clone(),
            cwd: options.cwd.clone(),
            shell: options.shell.clone(),
        };

        let info = manager.create_or_get(options)?;

        // If reusing an already-attached tab, focus and return it.
        if let Some(existing) = self
            .tabs
            .iter()
            .find(|t| t.backend.hub_term_id().as_deref() == Some(info.id.as_str()))
        {
            let existing_id = existing.id.clone();
            let existing_info = existing.info();
            self.active_tab_id = Some(existing_id);
            return Ok(existing_info);
        }

        if self.is_full() {
            let _ = manager.close(&info.id);
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("单个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端会话"),
            ));
        }

        self.attach_hub_term_internal(manager, &info.id, None, true, Some(restart_spec))
    }

    /// Attaches a tab to an existing `term_id` already managed by `mgs_hub::terminal::TerminalManager`.
    pub fn attach_existing_hub_session(
        &mut self,
        manager: Arc<TerminalManager>,
        term_id: &str,
        title: Option<String>,
        close_on_drop: bool,
    ) -> MangosteenResult<TerminalTabInfo> {
        if let Some(existing) = self
            .tabs
            .iter()
            .find(|t| t.backend.hub_term_id().as_deref() == Some(term_id))
        {
            let existing_id = existing.id.clone();
            let existing_info = existing.info();
            self.active_tab_id = Some(existing_id);
            return Ok(existing_info);
        }
        if self.is_full() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("单个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端会话"),
            ));
        }
        self.attach_hub_term_internal(manager, term_id, title, close_on_drop, None)
    }

    fn attach_hub_term_internal(
        &mut self,
        manager: Arc<TerminalManager>,
        term_id: &str,
        title: Option<String>,
        close_on_drop: bool,
        restart_spec: Option<HubRestartSpec>,
    ) -> MangosteenResult<TerminalTabInfo> {
        let replay = manager.replay(term_id, None).ok_or_else(|| {
            MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("终端会话不存在: {term_id}"),
            )
        })?;

        let cols = usize::from(replay.info.cols).max(2);
        let rows = usize::from(replay.info.rows).max(1);
        let vt = Arc::new(Mutex::new(TerminalVt::new(cols, rows)));
        if !replay.data.is_empty()
            && let Ok(mut guard) = vt.lock()
        {
            guard.feed_bytes(replay.data.as_bytes());
        }

        let initial_status = match replay.info.status {
            TerminalSessionStatus::Running => TerminalTabStatus::Running,
            TerminalSessionStatus::Exited => TerminalTabStatus::Exited(replay.info.exit_code),
        };
        let status = Arc::new(Mutex::new(initial_status));

        let vt_for_sub = Arc::clone(&vt);
        let status_for_sub = Arc::clone(&status);
        let dirty_for_sub = self.dirty_notifier.clone();
        let sub = manager.subscribe(
            term_id,
            Arc::new(move |event| {
                match event {
                    TerminalEvent::Output { data, .. } => {
                        if let Ok(mut guard) = vt_for_sub.lock() {
                            guard.feed_bytes(data.as_bytes());
                        }
                    }
                    TerminalEvent::Exit { exit_code, .. } => {
                        if let Ok(mut st) = status_for_sub.lock() {
                            *st = TerminalTabStatus::Exited(exit_code);
                        }
                    }
                }
                if let Some(cb) = &dirty_for_sub {
                    cb();
                }
            }),
        );

        // Drain any output emitted between `replay()` and `subscribe()`.
        if let Some(delta) = manager.replay(term_id, Some(replay.cursor as i64))
            && !delta.data.is_empty()
            && let Ok(mut guard) = vt.lock()
        {
            guard.feed_bytes(delta.data.as_bytes());
        }

        let (tab_id, seq) = self.next_tab_id();
        let tab = Arc::new(TerminalTab {
            id: tab_id.clone(),
            title: title.unwrap_or_else(|| format!("Terminal {seq}")),
            cwd: Some(PathBuf::from(replay.info.cwd)),
            vt,
            status,
            backend: TerminalBackend::Hub {
                manager,
                term_id: term_id.to_string(),
                subscription: Mutex::new(Some(sub)),
                close_on_drop,
                restart_spec,
            },
        });
        let tab_info = tab.info();
        self.tabs.push(tab);
        self.active_tab_id = Some(tab_id);
        self.notify_dirty();
        Ok(tab_info)
    }

    /// Spawns a standalone local shell via `portable-pty` without requiring a Hub `TerminalManager`.
    pub fn spawn_local_pty(
        &mut self,
        cwd: Option<PathBuf>,
        shell: Option<String>,
        cols: usize,
        rows: usize,
    ) -> Result<TerminalTabInfo> {
        if self.is_full() {
            return Err(anyhow!(
                "maximum {MAX_TERMINALS_PER_TASK} terminal tabs reached"
            ));
        }

        let cols = cols.clamp(2, 500);
        let rows = rows.clamp(1, 500);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows as u16,
                cols: cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("openpty failed")?;

        let resolved_shell = shell.clone().unwrap_or_else(default_local_shell);
        let mut cmd = CommandBuilder::new(&resolved_shell);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if let Some(dir) = &cwd {
            cmd.cwd(dir);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .with_context(|| format!("failed to spawn shell `{resolved_shell}`"))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("PTY reader clone failed")?;
        let writer = pair
            .master
            .take_writer()
            .context("PTY writer take failed")?;

        let vt = Arc::new(Mutex::new(TerminalVt::new(cols, rows)));
        let status = Arc::new(Mutex::new(TerminalTabStatus::Running));
        let vt_bg = Arc::clone(&vt);
        let status_bg = Arc::clone(&status);
        let dirty_bg = self.dirty_notifier.clone();

        std::thread::Builder::new()
            .name("mgs-desktop-pty-reader".to_string())
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if let Ok(mut guard) = vt_bg.lock() {
                                guard.feed_bytes(&buf[..n]);
                            }
                            if let Some(cb) = &dirty_bg {
                                cb();
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                if let Ok(mut st) = status_bg.lock() {
                    *st = TerminalTabStatus::Exited(None);
                }
                if let Some(cb) = &dirty_bg {
                    cb();
                }
            })
            .ok();

        let (tab_id, seq) = self.next_tab_id();
        let tab = Arc::new(TerminalTab {
            id: tab_id.clone(),
            title: format!("Shell {seq}"),
            cwd: cwd.clone(),
            vt,
            status,
            backend: TerminalBackend::LocalPty {
                master: Mutex::new(Some(pair.master)),
                writer: Mutex::new(Some(writer)),
                child: Mutex::new(Some(child)),
                cwd,
                shell: Some(resolved_shell),
            },
        });
        let tab_info = tab.info();
        self.tabs.push(tab);
        self.active_tab_id = Some(tab_id);
        self.notify_dirty();
        Ok(tab_info)
    }

    /// Attaches a tab backed by a remote WebSocket byte stream sink.
    pub fn attach_remote_stream(
        &mut self,
        id: Option<String>,
        title: String,
        cols: usize,
        rows: usize,
        sink: Arc<dyn RemoteTerminalSink>,
    ) -> Result<TerminalTabInfo> {
        if self.is_full() {
            return Err(anyhow!(
                "maximum {MAX_TERMINALS_PER_TASK} terminal tabs reached"
            ));
        }
        let (generated_id, _) = self.next_tab_id();
        let tab_id = id.unwrap_or(generated_id);
        let tab = Arc::new(TerminalTab {
            id: tab_id.clone(),
            title,
            cwd: None,
            vt: Arc::new(Mutex::new(TerminalVt::new(cols, rows))),
            status: Arc::new(Mutex::new(TerminalTabStatus::Running)),
            backend: TerminalBackend::Remote { sink },
        });
        let tab_info = tab.info();
        self.tabs.push(tab);
        self.active_tab_id = Some(tab_id);
        self.notify_dirty();
        Ok(tab_info)
    }

    /// Creates an in-memory virtual VT tab (no OS PTY required).
    pub fn create_virtual_tab(
        &mut self,
        title: String,
        cols: usize,
        rows: usize,
    ) -> Result<TerminalTabInfo> {
        if self.is_full() {
            return Err(anyhow!(
                "maximum {MAX_TERMINALS_PER_TASK} terminal tabs reached"
            ));
        }
        let (tab_id, _) = self.next_tab_id();
        let tab = Arc::new(TerminalTab {
            id: tab_id.clone(),
            title,
            cwd: None,
            vt: Arc::new(Mutex::new(TerminalVt::new(cols, rows))),
            status: Arc::new(Mutex::new(TerminalTabStatus::Running)),
            backend: TerminalBackend::Virtual,
        });
        let tab_info = tab.info();
        self.tabs.push(tab);
        self.active_tab_id = Some(tab_id);
        self.notify_dirty();
        Ok(tab_info)
    }

    /// Feeds incoming bytes (e.g., from a remote WebSocket stream) into a tab's VT state machine.
    pub fn feed_bytes(&self, tab_id: &str, bytes: &[u8]) -> bool {
        let Some(tab) = self.find_tab(tab_id) else {
            return false;
        };
        if let Ok(mut guard) = tab.vt.lock() {
            guard.feed_bytes(bytes);
        }
        self.notify_dirty();
        true
    }

    /// Marks a remote or virtual tab as exited.
    pub fn mark_exited(&self, tab_id: &str, exit_code: Option<i32>) -> bool {
        let Some(tab) = self.find_tab(tab_id) else {
            return false;
        };
        if let Ok(mut st) = tab.status.lock() {
            *st = TerminalTabStatus::Exited(exit_code);
        }
        self.notify_dirty();
        true
    }

    pub fn write_tab(&self, tab_id: &str, bytes: &[u8]) -> Result<()> {
        let tab = self
            .find_tab(tab_id)
            .ok_or_else(|| anyhow!("terminal tab `{tab_id}` not found"))?;
        tab.backend.write(bytes, &tab.vt)?;
        if let Ok(mut vt) = tab.vt.lock() {
            vt.scroll_to_bottom();
        }
        self.notify_dirty();
        Ok(())
    }

    pub fn write_active(&self, bytes: &[u8]) -> Result<()> {
        let id = self
            .active_tab_id
            .as_deref()
            .ok_or_else(|| anyhow!("no active terminal tab"))?;
        self.write_tab(id, bytes)
    }

    pub fn resize_tab(&self, tab_id: &str, cols: usize, rows: usize) -> Result<()> {
        let tab = self
            .find_tab(tab_id)
            .ok_or_else(|| anyhow!("terminal tab `{tab_id}` not found"))?;
        let changed = if let Ok(mut vt) = tab.vt.lock() {
            let prev = vt.size();
            vt.resize(cols, rows);
            vt.size() != prev
        } else {
            false
        };
        if changed {
            tab.backend.resize(cols, rows)?;
            self.notify_dirty();
        }
        Ok(())
    }

    pub fn resize_active(&self, cols: usize, rows: usize) -> Result<()> {
        let Some(id) = self.active_tab_id.as_deref() else {
            return Ok(());
        };
        self.resize_tab(id, cols, rows)
    }

    pub fn clear_tab(&self, tab_id: &str) {
        if let Some(tab) = self.find_tab(tab_id)
            && let Ok(mut vt) = tab.vt.lock()
        {
            vt.clear();
            self.notify_dirty();
        }
    }

    pub fn clear_active(&self) {
        if let Some(id) = self.active_tab_id.as_deref() {
            self.clear_tab(id);
        }
    }

    /// Restarts a Hub-backed or local-PTY tab in-place, preserving its tab order and dimensions.
    pub fn restart_tab(&mut self, tab_id: &str) -> Result<TerminalTabInfo> {
        let idx = self
            .tabs
            .iter()
            .position(|t| t.id == tab_id)
            .ok_or_else(|| anyhow!("terminal tab `{tab_id}` not found"))?;

        let old = self.tabs.remove(idx);
        let title = old.title.clone();
        let (cols, rows) = old
            .vt
            .lock()
            .map(|v| (v.size().cols, v.size().rows))
            .unwrap_or((DEFAULT_COLS, DEFAULT_ROWS));

        let hub_spec = match &old.backend {
            TerminalBackend::Hub { restart_spec, .. } => restart_spec.clone(),
            _ => None,
        };
        let local_spec = match &old.backend {
            TerminalBackend::LocalPty { cwd, shell, .. } => Some((cwd.clone(), shell.clone())),
            _ => None,
        };

        old.backend.shutdown();

        let new_info = if let Some(spec) = hub_spec {
            self.attach_hub_session(
                spec.manager,
                CreateTerminalOptions {
                    project_root: spec.project_root,
                    task_id: spec.task_id,
                    cwd: spec.cwd,
                    cols: Some(cols as i64),
                    rows: Some(rows as i64),
                    reuse_existing: false,
                    shell: spec.shell,
                },
            )
            .map_err(|err| anyhow!("hub restart failed: {err}"))?
        } else if let Some((cwd, shell)) = local_spec {
            self.spawn_local_pty(cwd, shell, cols, rows)?
        } else {
            self.create_virtual_tab(title, cols, rows)?
        };

        // Move the freshly appended tab back to its original slot position.
        if let Some(last) = self.tabs.pop() {
            let insert_at = idx.min(self.tabs.len());
            self.tabs.insert(insert_at, last);
        }
        Ok(new_info)
    }

    pub fn close_tab(&mut self, tab_id: &str) -> bool {
        let Some(idx) = self.tabs.iter().position(|t| t.id == tab_id) else {
            return false;
        };
        let removed = self.tabs.remove(idx);
        removed.backend.shutdown();

        if self.active_tab_id.as_deref() == Some(tab_id) {
            self.active_tab_id = if self.tabs.is_empty() {
                None
            } else {
                let next_idx = idx.min(self.tabs.len() - 1);
                Some(self.tabs[next_idx].id.clone())
            };
        }
        self.notify_dirty();
        true
    }

    pub fn close_all(&mut self) {
        let drained = std::mem::take(&mut self.tabs);
        self.active_tab_id = None;
        for tab in drained {
            tab.backend.shutdown();
        }
    }

    pub fn snapshot(&self, tab_id: &str) -> Option<TerminalSnapshot> {
        let tab = self.find_tab(tab_id)?;
        tab.vt.lock().ok().map(|vt| vt.snapshot())
    }

    pub fn active_snapshot(&self) -> Option<TerminalSnapshot> {
        let id = self.active_tab_id.as_deref()?;
        self.snapshot(id)
    }

    pub fn scroll_lines(&self, tab_id: &str, delta: i32) {
        if let Some(tab) = self.find_tab(tab_id)
            && let Ok(mut vt) = tab.vt.lock()
        {
            vt.scroll_lines(delta);
            self.notify_dirty();
        }
    }

    pub fn scroll_active_lines(&self, delta: i32) {
        if let Some(id) = self.active_tab_id.as_deref() {
            self.scroll_lines(id, delta);
        }
    }

    pub fn scroll_to_top(&self, tab_id: &str) {
        if let Some(tab) = self.find_tab(tab_id)
            && let Ok(mut vt) = tab.vt.lock()
        {
            vt.scroll_to_top();
            self.notify_dirty();
        }
    }

    pub fn scroll_to_bottom(&self, tab_id: &str) {
        if let Some(tab) = self.find_tab(tab_id)
            && let Ok(mut vt) = tab.vt.lock()
        {
            vt.scroll_to_bottom();
            self.notify_dirty();
        }
    }

    pub fn extract_selection(&self, tab_id: &str, selection: SelectionRange) -> Option<String> {
        let tab = self.find_tab(tab_id)?;
        tab.vt.lock().ok().map(|vt| vt.extract_selection(selection))
    }

    pub fn extract_active_selection(&self, selection: SelectionRange) -> Option<String> {
        let id = self.active_tab_id.as_deref()?;
        self.extract_selection(id, selection)
    }

    pub fn search(&self, tab_id: &str, query: &str, case_sensitive: bool) -> Vec<SearchMatch> {
        self.find_tab(tab_id)
            .and_then(|tab| {
                tab.vt
                    .lock()
                    .ok()
                    .map(|vt| vt.search(query, case_sensitive))
            })
            .unwrap_or_default()
    }

    pub fn search_active(&self, query: &str, case_sensitive: bool) -> Vec<SearchMatch> {
        self.active_tab_id
            .as_deref()
            .map(|id| self.search(id, query, case_sensitive))
            .unwrap_or_default()
    }

    pub fn scroll_to_match(&self, tab_id: &str, target: &SearchMatch) -> bool {
        let Some(tab) = self.find_tab(tab_id) else {
            return false;
        };
        if let Ok(mut vt) = tab.vt.lock() {
            vt.scroll_to_match(target);
            self.notify_dirty();
            return true;
        }
        false
    }

    pub fn is_bracketed_paste(&self, tab_id: &str) -> bool {
        self.find_tab(tab_id)
            .and_then(|tab| tab.vt.lock().ok().map(|vt| vt.is_bracketed_paste_enabled()))
            .unwrap_or(false)
    }

    pub fn is_active_bracketed_paste(&self) -> bool {
        self.active_tab_id
            .as_deref()
            .is_some_and(|id| self.is_bracketed_paste(id))
    }
}

fn default_local_shell() -> String {
    #[cfg(target_os = "windows")]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
    }
}
