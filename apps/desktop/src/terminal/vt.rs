//! Pure-Rust headless `alacritty_terminal` VT state machine:
//! - ANSI 16 / 256 / TrueColor RGB palette resolution
//! - Scrollback history navigation (`Scroll::Delta`, `Top`, `Bottom`, `PageUp`, `PageDown`)
//! - Viewport cell selection range extraction (for clipboard copy)
//! - Incremental text search across visible + scrollback rows
//! - Keyboard-to-VT encoder & bracketed paste framing
//! - Dynamic grid resize (`cols` x `rows`)

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor};

pub const DEFAULT_COLS: usize = 96;
pub const DEFAULT_ROWS: usize = 28;
pub const DEFAULT_SCROLLBACK_HISTORY: usize = 5_000;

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

    pub const fn to_hex_u32(self) -> u32 {
        ((self.r as u32) << 16) | ((self.g as u32) << 8) | (self.b as u32)
    }
}

pub const DEFAULT_FG: Rgb8 = Rgb8::new(0xE2, 0xE8, 0xF0);
pub const DEFAULT_BG: Rgb8 = Rgb8::new(0x0B, 0x10, 0x1B);
pub const DEFAULT_CURSOR: Rgb8 = Rgb8::new(0x38, 0xBD, 0xF8);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalCell {
    pub c: char,
    pub fg: Rgb8,
    pub bg: Rgb8,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub dim: bool,
    pub strikethrough: bool,
    pub wide: bool,
}

/// Zero-indexed viewport grid coordinate (`row` in `0..rows`, `col` in `0..cols`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct GridPoint {
    pub row: usize,
    pub col: usize,
}

impl GridPoint {
    pub const fn new(row: usize, col: usize) -> Self {
        Self { row, col }
    }
}

/// Inclusive viewport selection range defined by drag anchor and current head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectionRange {
    pub anchor: GridPoint,
    pub head: GridPoint,
}

impl SelectionRange {
    pub const fn new(anchor: GridPoint, head: GridPoint) -> Self {
        Self { anchor, head }
    }

    /// Returns `(start, end)` ordered top-to-bottom, left-to-right.
    pub fn normalized(self) -> (GridPoint, GridPoint) {
        if self.anchor <= self.head {
            (self.anchor, self.head)
        } else {
            (self.head, self.anchor)
        }
    }

    /// Returns `true` when `(row, col)` falls inside the inclusive selection range.
    pub fn contains(self, row: usize, col: usize) -> bool {
        let (start, end) = self.normalized();
        if row < start.row || row > end.row {
            return false;
        }
        if start.row == end.row {
            col >= start.col && col <= end.col
        } else if row == start.row {
            col >= start.col
        } else if row == end.row {
            col <= end.col
        } else {
            true
        }
    }
}

/// A text search match located in either scrollback history (`line < 0`) or live screen (`line >= 0`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchMatch {
    /// Signed `alacritty_terminal` grid line (`-(history_size as i32)..(rows as i32)`).
    pub line: i32,
    /// Inclusive start column.
    pub start_col: usize,
    /// Exclusive end column.
    pub end_col: usize,
}

impl SearchMatch {
    /// Maps this match's grid line to a visible viewport row given `display_offset` and `rows`.
    pub fn viewport_row(&self, display_offset: usize, rows: usize) -> Option<usize> {
        let row = self.line + display_offset as i32;
        if row >= 0 && (row as usize) < rows {
            Some(row as usize)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone)]
pub struct TerminalSnapshot {
    pub cols: usize,
    pub rows: usize,
    pub grid: Vec<Vec<TerminalCell>>,
    pub cursor_col: usize,
    pub cursor_row: usize,
    pub cursor_visible: bool,
    pub display_offset: usize,
    pub history_size: usize,
    pub bytes_processed: u64,
}

impl TerminalSnapshot {
    pub fn row_text(&self, row: usize) -> String {
        self.grid
            .get(row)
            .map(|cells| cells.iter().map(|c| c.c).collect::<String>())
            .unwrap_or_default()
    }

    /// Extracts selected text across one or more viewport rows, trimming trailing padding spaces
    /// on each line and joining multi-row selections with `\n`.
    pub fn extract_selection_text(&self, selection: SelectionRange) -> String {
        if self.rows == 0 || self.cols == 0 {
            return String::new();
        }
        let (start, end) = selection.normalized();
        let start_row = start.row.min(self.rows.saturating_sub(1));
        let end_row = end.row.min(self.rows.saturating_sub(1));
        let mut lines = Vec::with_capacity(end_row - start_row + 1);

        for row in start_row..=end_row {
            let Some(cells) = self.grid.get(row) else {
                continue;
            };
            let col_start = if row == start_row {
                start.col.min(self.cols.saturating_sub(1))
            } else {
                0
            };
            let col_end = if row == end_row {
                end.col.min(self.cols.saturating_sub(1))
            } else {
                self.cols.saturating_sub(1)
            };

            if col_start > col_end {
                lines.push(String::new());
                continue;
            }

            let mut line_str = String::new();
            for cell in &cells[col_start..=col_end] {
                line_str.push(cell.c);
            }
            lines.push(line_str.trim_end_matches(' ').to_string());
        }

        lines.join("\n")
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
        Self::with_scrollback(cols, rows, DEFAULT_SCROLLBACK_HISTORY)
    }

    pub fn with_scrollback(cols: usize, rows: usize, scrolling_history: usize) -> Self {
        let size = VtSize::new(cols, rows);
        let config = Config {
            scrolling_history,
            ..Config::default()
        };
        let term = Term::new(config, &size, NoopEventListener);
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

    pub fn display_offset(&self) -> usize {
        self.term.grid().display_offset()
    }

    pub fn history_size(&self) -> usize {
        self.term.grid().history_size()
    }

    pub fn is_bracketed_paste_enabled(&self) -> bool {
        self.term.mode().contains(TermMode::BRACKETED_PASTE)
    }

    pub fn feed_bytes(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.processor.advance(&mut self.term, bytes);
        self.bytes_processed = self.bytes_processed.saturating_add(bytes.len() as u64);
    }

    /// Clears the visible screen and homes the cursor without resetting process state.
    pub fn clear(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
        self.processor.advance(&mut self.term, b"\x1b[2J\x1b[H");
    }

    /// Performs a full VT reset (`RIS`).
    pub fn reset(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
        self.processor.advance(&mut self.term, b"\x1bc");
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let new_size = VtSize::new(cols, rows);
        if new_size != self.size {
            self.size = new_size;
            self.term.resize(new_size);
        }
    }

    /// Scrolls the viewport by `delta` lines (positive scrolls up into history, negative down).
    pub fn scroll_lines(&mut self, delta: i32) {
        if delta != 0 {
            self.term.scroll_display(Scroll::Delta(delta));
        }
    }

    pub fn scroll_page_up(&mut self) {
        self.term.scroll_display(Scroll::PageUp);
    }

    pub fn scroll_page_down(&mut self) {
        self.term.scroll_display(Scroll::PageDown);
    }

    pub fn scroll_to_top(&mut self) {
        self.term.scroll_display(Scroll::Top);
    }

    pub fn scroll_to_bottom(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
    }

    /// Scrolls the viewport so `target.line` is visible (centered when possible).
    pub fn scroll_to_match(&mut self, target: &SearchMatch) {
        let history = self.term.grid().history_size() as i32;
        let half_rows = (self.size.rows / 2) as i32;
        let desired_offset = if target.line < 0 {
            (-target.line + half_rows).clamp(0, history)
        } else {
            let current_offset = self.term.grid().display_offset() as i32;
            let row = target.line + current_offset;
            if row >= 0 && (row as usize) < self.size.rows {
                return;
            }
            0
        };

        let current_offset = self.term.grid().display_offset() as i32;
        let delta = desired_offset - current_offset;
        if delta != 0 {
            self.term.scroll_display(Scroll::Delta(delta));
        }
    }

    /// Extracts selected text from the currently displayed viewport.
    pub fn extract_selection(&self, selection: SelectionRange) -> String {
        self.snapshot().extract_selection_text(selection)
    }

    /// Searches across both scrollback history and the active screen from oldest to newest line.
    pub fn search(&self, query: &str, case_sensitive: bool) -> Vec<SearchMatch> {
        if query.is_empty() {
            return Vec::new();
        }
        let needle: Vec<char> = if case_sensitive {
            query.chars().collect()
        } else {
            query.to_lowercase().chars().collect()
        };
        if needle.is_empty() {
            return Vec::new();
        }

        let grid = self.term.grid();
        let top_line = -(grid.history_size() as i32);
        let bottom_line = (self.size.rows as i32).saturating_sub(1);
        let mut matches = Vec::new();

        for line_num in top_line..=bottom_line {
            let row = &grid[Line(line_num)];
            let mut chars: Vec<char> = Vec::with_capacity(self.size.cols);
            let mut col_map: Vec<usize> = Vec::with_capacity(self.size.cols);

            for col_idx in 0..self.size.cols {
                let cell = &row[Column(col_idx)];
                if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                    continue;
                }
                if case_sensitive {
                    chars.push(cell.c);
                    col_map.push(col_idx);
                } else {
                    for lower_ch in cell.c.to_lowercase() {
                        chars.push(lower_ch);
                        col_map.push(col_idx);
                    }
                }
            }

            if chars.len() < needle.len() {
                continue;
            }

            let mut idx = 0usize;
            while idx + needle.len() <= chars.len() {
                if chars[idx..idx + needle.len()] == needle[..] {
                    let start_col = col_map[idx];
                    let end_col = col_map[idx + needle.len() - 1] + 1;
                    matches.push(SearchMatch {
                        line: line_num,
                        start_col,
                        end_col,
                    });
                    idx += needle.len();
                } else {
                    idx += 1;
                }
            }
        }

        matches
    }

    pub fn snapshot(&self) -> TerminalSnapshot {
        let content = self.term.renderable_content();
        let history_size = self.term.grid().history_size();
        let blank_cell = TerminalCell {
            c: ' ',
            fg: DEFAULT_FG,
            bg: DEFAULT_BG,
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            strikethrough: false,
            wide: false,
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
            if flags.contains(Flags::DIM) {
                fg = dim_rgb(fg);
            }

            grid[line_idx as usize][col_idx] = TerminalCell {
                c: cell.c,
                fg,
                bg,
                bold: flags.contains(Flags::BOLD),
                italic: flags.contains(Flags::ITALIC),
                underline: flags.intersects(
                    Flags::UNDERLINE
                        | Flags::DOUBLE_UNDERLINE
                        | Flags::UNDERCURL
                        | Flags::DOTTED_UNDERLINE
                        | Flags::DASHED_UNDERLINE,
                ),
                dim: flags.contains(Flags::DIM),
                strikethrough: flags.contains(Flags::STRIKEOUT),
                wide: flags.contains(Flags::WIDE_CHAR),
            };
        }

        let cursor_line = content.cursor.point.line.0 + content.display_offset as i32;
        let cursor_in_viewport = cursor_line >= 0 && (cursor_line as usize) < self.size.rows;
        let cursor_row = cursor_line.clamp(0, self.size.rows.saturating_sub(1) as i32) as usize;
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
            cursor_visible: cursor_in_viewport
                && content.display_offset == 0
                && content.mode.contains(TermMode::SHOW_CURSOR),
            display_offset: content.display_offset,
            history_size,
            bytes_processed: self.bytes_processed,
        }
    }
}

fn dim_rgb(c: Rgb8) -> Rgb8 {
    Rgb8::new(
        (u16::from(c.r) * 2 / 3) as u8,
        (u16::from(c.g) * 2 / 3) as u8,
        (u16::from(c.b) * 2 / 3) as u8,
    )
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
            NamedColor::Cursor => DEFAULT_CURSOR,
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
    shift: bool,
    key_char: Option<&str>,
) -> Option<Vec<u8>> {
    if ctrl
        && let Some(ch) = key.chars().next()
        && key.chars().count() == 1
    {
        let lower = ch.to_ascii_lowercase();
        let ctrl_byte = match lower {
            'a'..='z' => Some((lower as u8) - b'a' + 1),
            '[' => Some(0x1b),
            '\\' => Some(0x1c),
            ']' => Some(0x1d),
            '^' | '6' => Some(0x1e),
            '_' | '/' => Some(0x1f),
            ' ' | '@' | '2' => Some(0x00),
            _ => None,
        };
        if let Some(byte) = ctrl_byte {
            return Some(if alt { vec![0x1b, byte] } else { vec![byte] });
        }
    }

    if shift && key == "tab" {
        return Some(b"\x1b[Z".to_vec());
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
        "insert" => Some(b"\x1b[2~"),
        "delete" => Some(b"\x1b[3~"),
        "space" => Some(b" "),
        "f1" => Some(b"\x1bOP"),
        "f2" => Some(b"\x1bOQ"),
        "f3" => Some(b"\x1bOR"),
        "f4" => Some(b"\x1bOS"),
        "f5" => Some(b"\x1b[15~"),
        "f6" => Some(b"\x1b[17~"),
        "f7" => Some(b"\x1b[18~"),
        "f8" => Some(b"\x1b[19~"),
        "f9" => Some(b"\x1b[20~"),
        "f10" => Some(b"\x1b[21~"),
        "f11" => Some(b"\x1b[23~"),
        "f12" => Some(b"\x1b[24~"),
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

/// Encodes pasted clipboard text for PTY injection, honoring bracketed paste mode when enabled.
pub fn encode_paste(text: &str, bracketed: bool) -> Vec<u8> {
    let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
    if !bracketed {
        return normalized.into_bytes();
    }
    // Strip embedded bracketed-paste end sequence to prevent escape injection.
    let sanitized = normalized.replace("\x1b[201~", "");
    let mut out = Vec::with_capacity(sanitized.len() + 12);
    out.extend_from_slice(b"\x1b[200~");
    out.extend_from_slice(sanitized.as_bytes());
    out.extend_from_slice(b"\x1b[201~");
    out
}

/// Generates `lines` ANSI-colored lines (e.g., 10,000) for GPU terminal throughput benchmarks.
pub fn generate_stress_payload(lines: usize) -> Vec<u8> {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(lines * 68);
    for i in 1..=lines {
        let color_code = 31 + (i % 6);
        let _ = write!(
            out,
            "\x1b[1;{color_code}m[STRESS {i:05}/{lines:05}]\x1b[0m \x1b[38;5;{}mGPU PTY 120Hz throughput benchmark\x1b[0m\r\n",
            39 + (i % 180)
        );
    }
    out.into_bytes()
}
