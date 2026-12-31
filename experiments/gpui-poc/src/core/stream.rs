//! 60Hz Streaming Markdown corpus & frame-coalescing state for Phase 0 Scenario 3.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Realistic bilingual (Chinese + English) technical Markdown corpus with fenced
/// Rust & TypeScript code blocks, tables, lists, and architecture notes.
const MARKDOWN_SEGMENTS: &[&str] = &[
    "## Mangosteen Phase 0 — GPUI Fast 60Hz 流式渲染压测\n\n",
    "本测试模拟多 Agent 并发推理时的 **60Hz 增量 Token 流**，验证 `TextViewState::push_str` 与 `MessageScroller` 的组合表现：\n\n",
    "- **帧合批 (Frame Coalescing)**：将高频到达的 token chunk 在单个 `16.6ms` 帧预算内合并提交，避免主线程重排抖动。\n",
    "- **语法高亮 (Syntax Highlighting)**：实时解析 Rust / TypeScript fenced code block，验证无闪烁与零掉帧。\n",
    "- **滚动锚点锁定 (Scroll-Anchor Pinning)**：用户向上回看历史消息时立即停止自动滚动；滚回底部后自动恢复跟随。\n\n",
    "### 1. Rust Coalescer 核心实现\n\n",
    "```rust\n",
    "use std::time::{Duration, Instant};\n\n",
    "pub struct FrameCoalescer {\n",
    "    pending: String,\n",
    "    last_flush: Instant,\n",
    "    budget: Duration,\n",
    "}\n\n",
    "impl FrameCoalescer {\n",
    "    pub fn push_token(&mut self, token: &str) {\n",
    "        self.pending.push_str(token);\n",
    "    }\n\n",
    "    pub fn flush_if_due(&mut self, now: Instant) -> Option<String> {\n",
    "        if self.pending.is_empty() || now.duration_since(self.last_flush) < self.budget {\n",
    "            return None;\n",
    "        }\n",
    "        self.last_flush = now;\n",
    "        Some(std::mem::take(&mut self.pending))\n",
    "    }\n",
    "}\n",
    "```\n\n",
    "### 2. TypeScript Stream Store 对比 (WebView Baseline)\n\n",
    "```typescript\n",
    "export interface StreamFrameMetrics {\n",
    "  readonly chunksPerSec: number;\n",
    "  readonly bytesRendered: number;\n",
    "  readonly scrollPinnedToTail: boolean;\n",
    "}\n\n",
    "export function applyDelta(prev: string, delta: string, followTail: boolean): {\n",
    "  content: string;\n",
    "  shouldScroll: boolean;\n",
    "} {\n",
    "  // 保持已有选区与滚动锚点，不触发全量 DOM Diff\n",
    "  return { content: prev + delta, shouldScroll: followTail };\n",
    "}\n",
    "```\n\n",
    "> **架构结论 (Architecture Note)**：GPUI 将文本排版、语法高亮与 GPU Quad 绘制统一在单次绘制管线中，相比 DOM 重排可显著降低流式输出阶段的 CPU 占用与 GC 抖动。\n\n",
    "| 场景指标 | 目标阈值 | 当前观测策略 |\n",
    "| --- | --- | --- |\n",
    "| 流式推送频率 | `~60 Hz` (`16ms` tick) | 帧合批 + 增量 `push_str` |\n",
    "| 滚动锚点锁定 | 上滑即停，回底恢复 | `MessageScroller::is_following_tail()` |\n",
    "| 中英混排宽度 | 零字符撕裂/错位 | UTF-8 边界安全切片 |\n\n",
];

/// Produces small UTF-8 safe token chunks (3–6 Unicode scalar values per chunk)
/// to faithfully exercise incremental Markdown streaming.
#[derive(Debug, Clone)]
pub struct MarkdownTokenSource {
    corpus: Vec<char>,
    cursor: usize,
    cycle: usize,
}

impl Default for MarkdownTokenSource {
    fn default() -> Self {
        Self::new()
    }
}

impl MarkdownTokenSource {
    pub fn new() -> Self {
        let mut full = String::new();
        for seg in MARKDOWN_SEGMENTS {
            full.push_str(seg);
        }
        Self {
            corpus: full.chars().collect(),
            cursor: 0,
            cycle: 1,
        }
    }

    pub fn reset(&mut self) {
        self.cursor = 0;
        self.cycle = 1;
    }

    /// Returns the next token chunk (`chars_per_chunk` Unicode chars, UTF-8 safe).
    pub fn next_chunk(&mut self, chars_per_chunk: usize) -> String {
        let count = chars_per_chunk.max(1);
        let mut out = String::with_capacity(count * 3);

        for _ in 0..count {
            if self.cursor >= self.corpus.len() {
                self.cursor = 0;
                self.cycle += 1;
                out.push_str(&format!("\n---\n\n#### Stream Cycle #{}\n\n", self.cycle));
            }
            out.push(self.corpus[self.cursor]);
            self.cursor += 1;
        }
        out
    }

    pub fn cycle(&self) -> usize {
        self.cycle
    }
}

/// Pure-Rust scroll anchor state machine mirroring `MessageScroller`'s tail-following contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollFollowState {
    FollowingTail,
    PinnedByUser,
}

impl ScrollFollowState {
    pub fn on_user_scroll_up(&mut self) {
        *self = Self::PinnedByUser;
    }

    pub fn on_reached_bottom(&mut self) {
        *self = Self::FollowingTail;
    }

    pub fn should_auto_scroll(self) -> bool {
        matches!(self, Self::FollowingTail)
    }
}

/// Coalesces rapid incoming token chunks into bounded frame flushes and computes rolling FPS.
#[derive(Debug)]
pub struct StreamCoalescer {
    pending: String,
    frame_interval: Duration,
    last_flush: Option<Instant>,
    recent_flushes: VecDeque<Instant>,
    pub total_chunks_ingested: u64,
    pub total_flushes: u64,
    pub total_bytes_flushed: usize,
    pub follow_state: ScrollFollowState,
}

impl StreamCoalescer {
    pub fn new(target_hz: u32) -> Self {
        let hz = target_hz.max(1);
        Self {
            pending: String::with_capacity(512),
            frame_interval: Duration::from_micros(1_000_000 / u64::from(hz)),
            last_flush: None,
            recent_flushes: VecDeque::with_capacity(128),
            total_chunks_ingested: 0,
            total_flushes: 0,
            total_bytes_flushed: 0,
            follow_state: ScrollFollowState::FollowingTail,
        }
    }

    pub fn push_chunk(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.pending.push_str(chunk);
        self.total_chunks_ingested += 1;
    }

    /// Flushes accumulated text if the frame budget has elapsed (or `force` is true).
    pub fn flush_if_ready(&mut self, now: Instant, force: bool) -> Option<String> {
        if self.pending.is_empty() {
            return None;
        }
        if !force
            && let Some(last) = self.last_flush
            && now.duration_since(last) < self.frame_interval
        {
            return None;
        }

        let batch = std::mem::take(&mut self.pending);
        self.last_flush = Some(now);
        self.total_flushes += 1;
        self.total_bytes_flushed += batch.len();

        self.recent_flushes.push_back(now);
        let cutoff = now.checked_sub(Duration::from_secs(1)).unwrap_or(now);
        while let Some(&front) = self.recent_flushes.front() {
            if front < cutoff {
                self.recent_flushes.pop_front();
            } else {
                break;
            }
        }

        Some(batch)
    }

    /// Rolling flush rate over the last 1 second window.
    pub fn rolling_fps(&self, now: Instant) -> f32 {
        let cutoff = now.checked_sub(Duration::from_secs(1)).unwrap_or(now);
        let count = self.recent_flushes.iter().filter(|&&t| t >= cutoff).count();
        count as f32
    }

    pub fn pending_bytes(&self) -> usize {
        self.pending.len()
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.last_flush = None;
        self.recent_flushes.clear();
        self.total_chunks_ingested = 0;
        self.total_flushes = 0;
        self.total_bytes_flushed = 0;
        self.follow_state = ScrollFollowState::FollowingTail;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_bursts_within_frame_budget_and_flushes_at_60hz() {
        let mut coalescer = StreamCoalescer::new(60);
        let t0 = Instant::now();

        coalescer.push_chunk("你好 ");
        coalescer.push_chunk("GPUI ");
        let first = coalescer.flush_if_ready(t0, false);
        assert_eq!(first.as_deref(), Some("你好 GPUI "));
        assert_eq!(coalescer.total_chunks_ingested, 2);
        assert_eq!(coalescer.total_flushes, 1);

        // Within 5ms (< 16.6ms): should coalesce without flushing
        coalescer.push_chunk("chunk-a");
        coalescer.push_chunk("chunk-b");
        assert_eq!(
            coalescer.flush_if_ready(t0 + Duration::from_millis(5), false),
            None
        );
        assert_eq!(coalescer.pending_bytes(), 14);

        // At 17ms: flushes both coalesced chunks in one batch
        let second = coalescer.flush_if_ready(t0 + Duration::from_millis(17), false);
        assert_eq!(second.as_deref(), Some("chunk-achunk-b"));
        assert_eq!(coalescer.total_flushes, 2);
        assert!(coalescer.rolling_fps(t0 + Duration::from_millis(17)) >= 2.0);
    }

    #[test]
    fn markdown_source_slices_utf8_safely_across_cycles() {
        let mut source = MarkdownTokenSource::new();
        let mut combined = String::new();
        for _ in 0..450 {
            combined.push_str(&source.next_chunk(5));
        }
        assert!(combined.contains("帧合批"));
        assert!(combined.contains("```rust"));
        assert!(combined.contains("```typescript"));
        assert!(source.cycle() >= 2);
    }

    #[test]
    fn scroll_follow_state_pins_on_scroll_up_and_resumes_at_bottom() {
        let mut state = ScrollFollowState::FollowingTail;
        assert!(state.should_auto_scroll());
        state.on_user_scroll_up();
        assert!(!state.should_auto_scroll());
        state.on_reached_bottom();
        assert!(state.should_auto_scroll());
    }
}
