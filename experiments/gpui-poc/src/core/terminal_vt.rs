//! Headless `alacritty_terminal` VT state machine, ANSI color mapping, key encoding,
//! and 10k-line stress payload generator for Phase 0 Scenario 5.

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::term::Config;
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor};

#[derive(Debug, Clone, Copy, Default)]
pub struct NoopEventListener;

impl EventListener for NoopEventListener {
    fn send_event(&self, _event: Event) {}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VtSize {
    pub cols: usize,
    pub rows: usize,
}

impl VtSize {
    pub fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols: cols.max(2),
            rows: rows.max(1),
        }
    }
}

impl Dimensions for VtSize {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgb8 {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb8 {
    pub const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    pub fn to_hex_u32(self) -> u32 {
        (u32::from(self.r) << 16) | (u32::from(self.g) << 8) | u32::from(self.b)
    }
}

pub const DEFAULT_FG: Rgb8 = Rgb8::new(0xE2, 0xE8, 0xF0);
pub const DEFAULT_BG: Rgb8 = Rgb8::new(0x0B, 0x10, 0x1B);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalCell {
    pub c: char,
    pub fg: Rgb8,
    pub bg: Rgb8,
    pub bold: bool,
    pub underline: bool,
}

#[derive(Debug, Clone)]
pub struct TerminalSnapshot {
    pub cols: usize,
    pub rows: usize,
    pub grid: Vec<Vec<TerminalCell>>,
    pub cursor_col: usize,
    pub cursor_row: usize,
    pub cursor_visible: bool,
    pub bytes_processed: u64,
}

impl TerminalSnapshot {
    pub fn row_text(&self, row: usize) -> String {
        self.grid
            .get(row)
            .map(|cells| cells.iter().map(|c| c.c).collect::<String>())
            .unwrap_or_default()
    }
}

pub struct TerminalVt {
    term: Term<NoopEventListener>,
    processor: Processor,
    size: VtSize,
    bytes_processed: u64,
}

impl TerminalVt {
    pub fn new(cols: usize, rows: usize) -> Self {
        let size = VtSize::new(cols, rows);
        let term = Term::new(Config::default(), &size, NoopEventListener);
        Self {
            term,
            processor: Processor::new(),
            size,
            bytes_processed: 0,
        }
    }

    pub fn size(&self) -> VtSize {
        self.size
    }

    pub fn bytes_processed(&self) -> u64 {
        self.bytes_processed
    }

    pub fn feed_bytes(&mut self, bytes: &[u8]) {
        self.processor.advance(&mut self.term, bytes);
        self.bytes_processed += bytes.len() as u64;
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let new_size = VtSize::new(cols, rows);
        if new_size != self.size {
            self.size = new_size;
            self.term.resize(new_size);
        }
    }

    pub fn snapshot(&self) -> TerminalSnapshot {
        let content = self.term.renderable_content();
        let blank_cell = TerminalCell {
            c: ' ',
            fg: DEFAULT_FG,
            bg: DEFAULT_BG,
            bold: false,
            underline: false,
        };
        let mut grid = vec![vec![blank_cell; self.size.cols]; self.size.rows];

        for indexed in content.display_iter {
            let line_idx = indexed.point.line.0 + content.display_offset as i32;
            if line_idx < 0 || line_idx as usize >= self.size.rows {
                continue;
            }
            let col_idx = indexed.point.column.0;
            if col_idx >= self.size.cols {
                continue;
            }

            let cell = indexed.cell;
            let flags = cell.flags;
            if flags.contains(Flags::WIDE_CHAR_SPACER) {
                continue;
            }

            let mut fg = resolve_ansi_color(cell.fg, true);
            let mut bg = resolve_ansi_color(cell.bg, false);
            if flags.contains(Flags::INVERSE) {
                std::mem::swap(&mut fg, &mut bg);
            }

            grid[line_idx as usize][col_idx] = TerminalCell {
                c: cell.c,
                fg,
                bg,
                bold: flags.contains(Flags::BOLD),
                underline: flags.contains(Flags::UNDERLINE),
            };
        }

        let cursor_row = (content.cursor.point.line.0 + content.display_offset as i32)
            .clamp(0, (self.size.rows.saturating_sub(1)) as i32) as usize;
        let cursor_col = content
            .cursor
            .point
            .column
            .0
            .min(self.size.cols.saturating_sub(1));

        TerminalSnapshot {
            cols: self.size.cols,
            rows: self.size.rows,
            grid,
            cursor_col,
            cursor_row,
            cursor_visible: content
                .mode
                .contains(alacritty_terminal::term::TermMode::SHOW_CURSOR),
            bytes_processed: self.bytes_processed,
        }
    }
}

pub fn resolve_ansi_color(color: Color, is_fg: bool) -> Rgb8 {
    match color {
        Color::Spec(rgb) => Rgb8::new(rgb.r, rgb.g, rgb.b),
        Color::Named(named) => match named {
            NamedColor::Black | NamedColor::DimBlack => Rgb8::new(0x1E, 0x29, 0x3B),
            NamedColor::Red | NamedColor::DimRed => Rgb8::new(0xF8, 0x71, 0x71),
            NamedColor::Green | NamedColor::DimGreen => Rgb8::new(0x4A, 0xDE, 0x80),
            NamedColor::Yellow | NamedColor::DimYellow => Rgb8::new(0xFA, 0xCC, 0x15),
            NamedColor::Blue | NamedColor::DimBlue => Rgb8::new(0x60, 0xA5, 0xFA),
            NamedColor::Magenta | NamedColor::DimMagenta => Rgb8::new(0xC0, 0x84, 0xFC),
            NamedColor::Cyan | NamedColor::DimCyan => Rgb8::new(0x22, 0xD3, 0xEE),
            NamedColor::White | NamedColor::DimWhite => Rgb8::new(0xE2, 0xE8, 0xF0),
            NamedColor::BrightBlack => Rgb8::new(0x64, 0x74, 0x8B),
            NamedColor::BrightRed => Rgb8::new(0xFC, 0xA5, 0xA5),
            NamedColor::BrightGreen => Rgb8::new(0x86, 0xEF, 0xAC),
            NamedColor::BrightYellow => Rgb8::new(0xFD, 0xE0, 0x47),
            NamedColor::BrightBlue => Rgb8::new(0x93, 0xC5, 0xFD),
            NamedColor::BrightMagenta => Rgb8::new(0xD8, 0xB4, 0xFE),
            NamedColor::BrightCyan => Rgb8::new(0x67, 0xE8, 0xF9),
            NamedColor::BrightWhite => Rgb8::new(0xFF, 0xFF, 0xFF),
            NamedColor::Foreground | NamedColor::BrightForeground | NamedColor::DimForeground => {
                DEFAULT_FG
            }
            NamedColor::Background => DEFAULT_BG,
            NamedColor::Cursor => Rgb8::new(0x38, 0xBD, 0xF8),
        },
        Color::Indexed(idx) => indexed_256_color(idx, is_fg),
    }
}

fn indexed_256_color(idx: u8, _is_fg: bool) -> Rgb8 {
    match idx {
        0 => Rgb8::new(0x1E, 0x29, 0x3B),
        1 => Rgb8::new(0xEF, 0x44, 0x44),
        2 => Rgb8::new(0x22, 0xC5, 0x5E),
        3 => Rgb8::new(0xEA, 0xB3, 0x08),
        4 => Rgb8::new(0x3B, 0x82, 0xF6),
        5 => Rgb8::new(0xA8, 0x55, 0xF7),
        6 => Rgb8::new(0x06, 0xB6, 0xD4),
        7 => Rgb8::new(0xE2, 0xE8, 0xF0),
        8 => Rgb8::new(0x64, 0x74, 0x8B),
        9 => Rgb8::new(0xF8, 0x71, 0x71),
        10 => Rgb8::new(0x4A, 0xDE, 0x80),
        11 => Rgb8::new(0xFA, 0xCC, 0x15),
        12 => Rgb8::new(0x60, 0xA5, 0xFA),
        13 => Rgb8::new(0xC0, 0x84, 0xFC),
        14 => Rgb8::new(0x22, 0xD3, 0xEE),
        15 => Rgb8::new(0xFF, 0xFF, 0xFF),
        16..=231 => {
            let n = idx - 16;
            let r = n / 36;
            let g = (n % 36) / 6;
            let b = n % 6;
            let to_level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            Rgb8::new(to_level(r), to_level(g), to_level(b))
        }
        232..=255 => {
            let gray = 8 + (idx - 232) * 10;
            Rgb8::new(gray, gray, gray)
        }
    }
}

/// Encodes keyboard input into VT/PTY byte sequences.
pub fn encode_key_input(
    key: &str,
    ctrl: bool,
    alt: bool,
    key_char: Option<&str>,
) -> Option<Vec<u8>> {
    if ctrl && let Some(ch) = key.chars().next() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() {
            let ctrl_byte = (lower as u8) - b'a' + 1;
            return Some(vec![ctrl_byte]);
        }
    }

    let special: Option<&[u8]> = match key {
        "enter" => Some(b"\r"),
        "backspace" => Some(b"\x7f"),
        "tab" => Some(b"\t"),
        "escape" => Some(b"\x1b"),
        "up" => Some(b"\x1b[A"),
        "down" => Some(b"\x1b[B"),
        "right" => Some(b"\x1b[C"),
        "left" => Some(b"\x1b[D"),
        "home" => Some(b"\x1b[H"),
        "end" => Some(b"\x1b[F"),
        "pageup" => Some(b"\x1b[5~"),
        "pagedown" => Some(b"\x1b[6~"),
        "delete" => Some(b"\x1b[3~"),
        "space" => Some(b" "),
        _ => None,
    };

    if let Some(bytes) = special {
        return Some(bytes.to_vec());
    }

    if let Some(text) = key_char
        && !text.is_empty()
    {
        let mut out = Vec::with_capacity(text.len() + usize::from(alt));
        if alt {
            out.push(0x1b);
        }
        out.extend_from_slice(text.as_bytes());
        return Some(out);
    }

    if key.len() == 1 {
        let mut out = Vec::with_capacity(2);
        if alt {
            out.push(0x1b);
        }
        out.extend_from_slice(key.as_bytes());
        return Some(out);
    }

    None
}

/// Generates `lines` ANSI-colored lines (default 10,000) to benchmark GPU terminal throughput.
pub fn generate_stress_payload(lines: usize) -> Vec<u8> {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(lines * 68);
    for i in 1..=lines {
        let color_code = 31 + (i % 6);
        let _ = write!(
            out,
            "\x1b[1;{color_code}m[STRESS {i:05}/{lines:05}]\x1b[0m \x1b[38;5;{}mGPU PTY 120Hz throughput benchmark — 帧率压测\x1b[0m\r\n",
            39 + (i % 180)
        );
    }
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feeds_ansi_colored_text_and_tracks_cursor_and_resize() {
        let mut vt = TerminalVt::new(40, 10);
        vt.feed_bytes(b"\x1b[1;32mHello\x1b[0m \x1b[31mRust\x1b[0m\r\nLine 2");

        let snap = vt.snapshot();
        assert_eq!(snap.cols, 40);
        assert_eq!(snap.rows, 10);
        assert!(snap.row_text(0).starts_with("Hello Rust"));
        assert!(snap.row_text(1).starts_with("Line 2"));
        assert!(snap.grid[0][0].bold);
        assert_eq!(snap.grid[0][0].fg, Rgb8::new(0x4A, 0xDE, 0x80));
        assert_eq!(snap.grid[0][6].fg, Rgb8::new(0xF8, 0x71, 0x71));
        assert_eq!(snap.cursor_row, 1);
        assert_eq!(snap.cursor_col, 6);

        vt.resize(80, 24);
        let resized = vt.snapshot();
        assert_eq!(resized.cols, 80);
        assert_eq!(resized.rows, 24);
    }

    #[test]
    fn encodes_control_arrows_and_utf8_keys() {
        assert_eq!(encode_key_input("c", true, false, None), Some(vec![0x03]));
        assert_eq!(
            encode_key_input("up", false, false, None),
            Some(b"\x1b[A".to_vec())
        );
        assert_eq!(
            encode_key_input("a", false, false, Some("中")),
            Some("中".as_bytes().to_vec())
        );
    }

    #[test]
    fn processes_10k_stress_lines_without_panic() {
        let mut vt = TerminalVt::new(100, 30);
        let payload = generate_stress_payload(10_000);
        vt.feed_bytes(&payload);
        let snap = vt.snapshot();
        assert!(snap.bytes_processed > 500_000);
        let combined: String = (0..snap.rows).map(|r| snap.row_text(r)).collect();
        assert!(combined.contains("STRESS 10000/10000"));
    }
}
