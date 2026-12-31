//! Scenario 5: 120Hz GPU PTY Terminal (`portable-pty` + `alacritty_terminal` + GPUI canvas).

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::*;
use gpui_poc::core::terminal_vt::{
    DEFAULT_BG, Rgb8, TerminalSnapshot, TerminalVt, encode_key_input, generate_stress_payload,
};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};

const CELL_WIDTH_PX: f32 = 8.4;
const CELL_HEIGHT_PX: f32 = 18.0;
const FONT_SIZE_PX: f32 = 13.0;
const PADDING_PX: f32 = 10.0;

struct PtyHandle {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
}

pub struct TerminalScenario {
    vt: Arc<Mutex<TerminalVt>>,
    pty: Arc<Mutex<Option<PtyHandle>>>,
    focus_handle: FocusHandle,
    shell_status: String,
    probe_cmd: &'static [u8],
    last_stress_report: String,
    redraw_count: u64,
    _wakeup_task: Task<()>,
}

impl TerminalScenario {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let initial_cols = 96usize;
        let initial_rows = 28usize;
        let vt = Arc::new(Mutex::new(TerminalVt::new(initial_cols, initial_rows)));
        let (wake_tx, wake_rx) = smol::channel::bounded::<()>(1);

        let (pty_handle, shell_status, probe_cmd) = spawn_local_shell(
            initial_cols as u16,
            initial_rows as u16,
            vt.clone(),
            wake_tx.clone(),
        );

        if pty_handle.is_none()
            && let Ok(mut guard) = vt.lock()
        {
            guard.feed_bytes(
                b"\x1b[1;33m[Fallback VT Mode]\x1b[0m Local PTY unavailable; click 'Stress Output (10k lines)' to benchmark GPU grid rendering.\r\n",
            );
        }

        let wakeup_task = cx.spawn(async move |this, cx| {
            while wake_rx.recv().await.is_ok() {
                let alive = this
                    .update(cx, |this, cx| {
                        this.redraw_count += 1;
                        cx.notify();
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        Self {
            vt,
            pty: Arc::new(Mutex::new(pty_handle)),
            focus_handle: cx.focus_handle(),
            shell_status,
            probe_cmd,
            last_stress_report:
                "Idle — click 'Stress Output (10k lines)' to benchmark VT + GPU redraw".to_string(),
            redraw_count: 0,
            _wakeup_task: wakeup_task,
        }
    }

    fn write_to_pty(&self, bytes: &[u8]) {
        if let Ok(mut guard) = self.pty.lock()
            && let Some(pty) = guard.as_mut()
        {
            let _ = pty.writer.write_all(bytes);
            let _ = pty.writer.flush();
            return;
        }
        // Fallback echo directly into VT when no PTY is attached
        if let Ok(mut vt) = self.vt.lock() {
            vt.feed_bytes(bytes);
        }
    }

    fn run_stress_benchmark(&mut self, cx: &mut Context<Self>) {
        let payload = generate_stress_payload(10_000);
        let byte_len = payload.len();
        let started = Instant::now();
        if let Ok(mut vt) = self.vt.lock() {
            vt.feed_bytes(&payload);
        }
        let elapsed = started.elapsed();
        let secs = elapsed.as_secs_f64().max(1e-6);
        let lines_per_sec = 10_000.0 / secs;
        let mb_per_sec = (byte_len as f64 / (1024.0 * 1024.0)) / secs;
        self.last_stress_report = format!(
            "10,000 ANSI lines ({:.1} KB) parsed in {:.2} ms ({:.0} lines/s, {:.1} MB/s)",
            byte_len as f64 / 1024.0,
            elapsed.as_secs_f64() * 1000.0,
            lines_per_sec,
            mb_per_sec
        );
        self.redraw_count += 1;
        cx.notify();
    }

    fn clear_terminal(&mut self, cx: &mut Context<Self>) {
        if let Ok(mut vt) = self.vt.lock() {
            vt.feed_bytes(b"\x1b[2J\x1b[H");
        }
        cx.notify();
    }
}

fn spawn_local_shell(
    cols: u16,
    rows: u16,
    vt: Arc<Mutex<TerminalVt>>,
    wake_tx: smol::channel::Sender<()>,
) -> (Option<PtyHandle>, String, &'static [u8]) {
    let default_probe: &'static [u8] = if cfg!(target_os = "windows") {
        b"echo Mangosteen GPU PTY OK\r"
    } else {
        b"uname -a && printf '\\033[1;32mMangosteen GPU PTY OK\\033[0m\\n'\r"
    };

    let pty_system = native_pty_system();
    let pair = match pty_system.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }) {
        Ok(pair) => pair,
        Err(err) => return (None, format!("openpty failed: {err}"), default_probe),
    };

    let candidates = shell_candidates();
    let mut spawned = None;
    let mut last_err = String::new();
    for (shell, probe) in candidates {
        let mut cmd = CommandBuilder::new(&shell);
        cmd.env("TERM", "xterm-256color");
        match pair.slave.spawn_command(cmd) {
            Ok(child) => {
                spawned = Some((shell, probe, child));
                break;
            }
            Err(err) => {
                last_err = format!("spawn `{shell}` failed: {err}");
            }
        }
    }

    let Some((shell, probe_cmd, mut child)) = spawned else {
        return (None, last_err, default_probe);
    };

    // Keep child wait on background thread to avoid zombie process
    std::thread::Builder::new()
        .name("mgs-poc-pty-wait".to_string())
        .spawn(move || {
            let _ = child.wait();
        })
        .ok();

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(err) => return (None, format!("PTY reader clone failed: {err}"), probe_cmd),
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(err) => return (None, format!("PTY writer take failed: {err}"), probe_cmd),
    };

    std::thread::Builder::new()
        .name("mgs-poc-pty-reader".to_string())
        .spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = vt.lock() {
                            guard.feed_bytes(&buf[..n]);
                        }
                        // Coalesced notification: bounded(1) avoids flooding GPUI main loop
                        let _ = wake_tx.try_send(());
                    }
                }
            }
        })
        .ok();

    (
        Some(PtyHandle {
            master: pair.master,
            writer,
        }),
        format!("Live PTY ({shell})"),
        probe_cmd,
    )
}

fn shell_candidates() -> Vec<(String, &'static [u8])> {
    #[cfg(target_os = "windows")]
    {
        let mut out = vec![(
            "powershell.exe".to_string(),
            &b"Get-Date; Write-Output 'Mangosteen GPU PTY OK'\r"[..],
        )];
        let fallback = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
        out.push((fallback, &b"echo Mangosteen GPU PTY OK\r"[..]));
        out
    }
    #[cfg(not(target_os = "windows"))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        vec![(
            shell,
            &b"uname -a && printf '\\033[1;32mMangosteen GPU PTY OK\\033[0m\\n'\r"[..],
        )]
    }
}

fn rgb_to_hsla(c: Rgb8) -> Hsla {
    rgb(c.to_hex_u32()).into()
}

fn paint_terminal_snapshot(
    bounds: Bounds<Pixels>,
    snapshot: &TerminalSnapshot,
    window: &mut Window,
    cx: &mut App,
) {
    let base_bg = rgb_to_hsla(DEFAULT_BG);
    window.paint_quad(fill(bounds, base_bg));

    let origin_x = f32::from(bounds.origin.x) + PADDING_PX;
    let origin_y = f32::from(bounds.origin.y) + PADDING_PX;
    let mono_regular = font("monospace");
    let mut mono_bold = font("monospace");
    mono_bold.weight = FontWeight::BOLD;
    let font_size = px(FONT_SIZE_PX);
    let line_height = px(CELL_HEIGHT_PX);

    for (row_idx, row) in snapshot.grid.iter().enumerate() {
        let y = origin_y + (row_idx as f32) * CELL_HEIGHT_PX;
        if y + CELL_HEIGHT_PX > f32::from(bounds.origin.y) + f32::from(bounds.size.height) {
            break;
        }

        // 1. Paint non-default cell background quads
        for (col_idx, cell) in row.iter().enumerate() {
            if cell.bg != DEFAULT_BG {
                let cell_rect = Bounds::new(
                    point(px(origin_x + (col_idx as f32) * CELL_WIDTH_PX), px(y)),
                    size(px(CELL_WIDTH_PX), line_height),
                );
                window.paint_quad(fill(cell_rect, rgb_to_hsla(cell.bg)));
            }
        }

        // 2. Build row text and run-length encoded TextRuns for ANSI foreground & bold
        let mut row_text = String::with_capacity(row.len());
        let mut runs: Vec<TextRun> = Vec::new();

        for cell in row {
            let start_len = row_text.len();
            row_text.push(cell.c);
            let char_bytes = row_text.len() - start_len;
            let color = rgb_to_hsla(cell.fg);
            let is_bold = cell.bold;

            if let Some(last) = runs.last_mut()
                && last.color == color
                && (last.font.weight == FontWeight::BOLD) == is_bold
                && last.underline.is_some() == cell.underline
            {
                last.len += char_bytes;
                continue;
            }

            runs.push(TextRun {
                len: char_bytes,
                font: if is_bold {
                    mono_bold.clone()
                } else {
                    mono_regular.clone()
                },
                color,
                background_color: None,
                underline: if cell.underline {
                    Some(UnderlineStyle {
                        thickness: px(1.0),
                        color: Some(color),
                        wavy: false,
                    })
                } else {
                    None
                },
                strikethrough: None,
            });
        }

        // Trim trailing pure-space cells for fast GPU shaping when line is mostly blank
        if row_text.bytes().any(|b| b != b' ') {
            let shaped = window.text_system().shape_line(
                SharedString::from(row_text),
                font_size,
                &runs,
                Some(px(CELL_WIDTH_PX)),
            );
            let _ = shaped.paint(
                point(px(origin_x), px(y)),
                line_height,
                TextAlign::Left,
                None,
                window,
                cx,
            );
        }
    }

    // 3. Paint block cursor
    if snapshot.cursor_visible {
        let cx_px = origin_x + (snapshot.cursor_col as f32) * CELL_WIDTH_PX;
        let cy_px = origin_y + (snapshot.cursor_row as f32) * CELL_HEIGHT_PX;
        let cursor_rect = Bounds::new(
            point(px(cx_px), px(cy_px)),
            size(px(CELL_WIDTH_PX), line_height),
        );
        window.paint_quad(fill(cursor_rect, hsla(0.55, 0.90, 0.62, 0.65)));
    }
}

impl Focusable for TerminalScenario {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for TerminalScenario {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let is_focused = self.focus_handle.is_focused(window);

        let vt_for_canvas = self.vt.clone();
        let pty_for_canvas = self.pty.clone();
        let (cols, rows, bytes_total) = self
            .vt
            .lock()
            .map(|v| (v.size().cols, v.size().rows, v.bytes_processed()))
            .unwrap_or((96, 28, 0));

        v_flex()
            .size_full()
            .p_4()
            .gap_3()
            // Header & Controls
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Scenario 5 — 120Hz GPU PTY Terminal (`portable-pty` + `alacritty_terminal`)"),
                            )
                            .child(
                                div().text_xs().text_color(muted).child(format!(
                                    "{} · Grid {}x{} · Bytes: {} · Redraws: {} · Focus: {}",
                                    self.shell_status,
                                    cols,
                                    rows,
                                    bytes_total,
                                    self.redraw_count,
                                    if is_focused {
                                        "Focused (type directly)"
                                    } else {
                                        "Click terminal below to type"
                                    }
                                )),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("term-stress")
                                    .primary()
                                    .small()
                                    .label("Stress Output (10k lines)")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.run_stress_benchmark(cx);
                                    })),
                            )
                            .child(
                                Button::new("term-probe-cmd")
                                    .small()
                                    .outline()
                                    .label("Run Shell Probe")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.write_to_pty(this.probe_cmd);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("term-clear")
                                    .small()
                                    .ghost()
                                    .label("Clear")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.clear_terminal(cx);
                                    })),
                            ),
                    ),
            )
            // Benchmark Banner
            .child(
                div()
                    .px_3()
                    .py_2()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .text_xs()
                    .text_color(muted)
                    .child(format!("Throughput: {}", self.last_stress_report)),
            )
            // Interactive GPU Terminal Canvas
            .child(
                div()
                    .id("poc-gpu-terminal")
                    .flex_1()
                    .min_h_0()
                    .rounded_md()
                    .border_1()
                    .border_color(if is_focused { theme.primary } else { border })
                    .overflow_hidden()
                    .track_focus(&self.focus_handle)
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }),
                    )
                    .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _window, cx| {
                        let ks = &ev.keystroke;
                        if let Some(bytes) = encode_key_input(
                            &ks.key,
                            ks.modifiers.control,
                            ks.modifiers.alt,
                            ks.key_char.as_deref(),
                        ) {
                            this.write_to_pty(&bytes);
                            cx.notify();
                        }
                    }))
                    .child(
                        canvas(
                            move |bounds, _window, _cx| {
                                let usable_w = (f32::from(bounds.size.width) - PADDING_PX * 2.0)
                                    .max(CELL_WIDTH_PX * 10.0);
                                let usable_h = (f32::from(bounds.size.height) - PADDING_PX * 2.0)
                                    .max(CELL_HEIGHT_PX * 4.0);
                                let target_cols = (usable_w / CELL_WIDTH_PX).floor() as usize;
                                let target_rows = (usable_h / CELL_HEIGHT_PX).floor() as usize;

                                if let Ok(mut vt) = vt_for_canvas.lock() {
                                    if vt.size().cols != target_cols || vt.size().rows != target_rows
                                    {
                                        vt.resize(target_cols, target_rows);
                                        if let Ok(mut pty_guard) = pty_for_canvas.lock()
                                            && let Some(pty) = pty_guard.as_mut()
                                        {
                                            let _ = pty.master.resize(PtySize {
                                                rows: target_rows.max(1) as u16,
                                                cols: target_cols.max(2) as u16,
                                                pixel_width: 0,
                                                pixel_height: 0,
                                            });
                                        }
                                    }
                                    vt.snapshot()
                                } else {
                                    TerminalVt::new(80, 24).snapshot()
                                }
                            },
                            move |bounds, snapshot, window, cx| {
                                paint_terminal_snapshot(bounds, &snapshot, window, cx);
                            },
                        )
                        .size_full(),
                    ),
            )
    }
}
