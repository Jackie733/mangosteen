//! Procedural 3,200+ line multi-file Git unified diff generator for Phase 0 Scenario 4.
//!
//! Produces strictly valid unified diff patches (`git diff` format) with accurate
//! hunk line counts so `gpui_kit::component::diff::DiffFile::parse` and standard
//! `git apply --stat` parsers handle them cleanly.

use std::fmt::Write as _;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedFileMeta {
    pub path: String,
    pub language: &'static str,
    pub hunks: usize,
    pub additions: usize,
    pub deletions: usize,
    pub first_modified_line: usize,
}

#[derive(Debug, Clone)]
pub struct GeneratedDiff {
    pub unified_patch: String,
    pub files: Vec<GeneratedFileMeta>,
    pub total_lines: usize,
    pub total_hunks: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
}

struct FileSpec {
    path: &'static str,
    language: &'static str,
    hunk_count: usize,
    body_lines_per_hunk: usize,
}

const FILE_SPECS: &[FileSpec] = &[
    FileSpec {
        path: "crates/mgs-core/src/task_engine.rs",
        language: "rust",
        hunk_count: 14,
        body_lines_per_hunk: 42,
    },
    FileSpec {
        path: "crates/mgs-hub/src/executor.rs",
        language: "rust",
        hunk_count: 12,
        body_lines_per_hunk: 44,
    },
    FileSpec {
        path: "crates/mgs-terminal/src/gpu_grid.rs",
        language: "rust",
        hunk_count: 10,
        body_lines_per_hunk: 42,
    },
    FileSpec {
        path: "src/web/components/DiffReviewPanel.tsx",
        language: "typescript",
        hunk_count: 10,
        body_lines_per_hunk: 40,
    },
    FileSpec {
        path: "src/web/stores/streamStore.ts",
        language: "typescript",
        hunk_count: 9,
        body_lines_per_hunk: 40,
    },
    FileSpec {
        path: "docs/PHASE0_BENCHMARK.md",
        language: "markdown",
        hunk_count: 7,
        body_lines_per_hunk: 36,
    },
];

/// Generate a deterministic 3,200+ line multi-file unified diff.
pub fn generate_large_unified_diff() -> GeneratedDiff {
    let mut patch = String::with_capacity(240_000);
    let mut files = Vec::with_capacity(FILE_SPECS.len());
    let mut total_hunks = 0usize;
    let mut total_additions = 0usize;
    let mut total_deletions = 0usize;

    for (file_idx, spec) in FILE_SPECS.iter().enumerate() {
        let _ = writeln!(patch, "diff --git a/{0} b/{0}", spec.path);
        let _ = writeln!(
            patch,
            "index {:07x}..{:07x} 100644",
            0x010a_4000 + file_idx * 97,
            0x089f_1000 + file_idx * 131
        );
        let _ = writeln!(patch, "--- a/{}", spec.path);
        let _ = writeln!(patch, "+++ b/{}", spec.path);

        let mut old_cursor = 1usize;
        let mut new_cursor = 1usize;
        let mut file_additions = 0usize;
        let mut file_deletions = 0usize;
        let mut first_modified_line = 0usize;

        for hunk_idx in 0..spec.hunk_count {
            let mut hunk_lines: Vec<String> = Vec::with_capacity(spec.body_lines_per_hunk + 8);
            let mut old_count = 0usize;
            let mut new_count = 0usize;

            let header_hint = match spec.language {
                "rust" => format!("pub fn handle_stage_{}_{}(&mut self)", file_idx, hunk_idx),
                "typescript" => {
                    format!(
                        "export function renderStage_{}_{}(props: Props)",
                        file_idx, hunk_idx
                    )
                }
                _ => format!("## Stage {}.{} Verification", file_idx + 1, hunk_idx + 1),
            };

            // 3 leading context lines
            for c in 0..3 {
                let line = render_context_line(spec.language, file_idx, hunk_idx, c);
                hunk_lines.push(format!(" {line}"));
                old_count += 1;
                new_count += 1;
            }

            // Interleaved deletions, additions, and context lines
            let pairs = spec.body_lines_per_hunk / 3;
            for p in 0..pairs {
                let del_line = render_deleted_line(spec.language, file_idx, hunk_idx, p);
                hunk_lines.push(format!("-{del_line}"));
                old_count += 1;
                file_deletions += 1;

                let add_line_1 = render_added_line(spec.language, file_idx, hunk_idx, p, 0);
                if first_modified_line == 0 {
                    first_modified_line = new_cursor + new_count;
                }
                hunk_lines.push(format!("+{add_line_1}"));
                new_count += 1;
                file_additions += 1;

                let add_line_2 = render_added_line(spec.language, file_idx, hunk_idx, p, 1);
                hunk_lines.push(format!("+{add_line_2}"));
                new_count += 1;
                file_additions += 1;

                if p % 2 == 1 {
                    let mid_ctx = render_context_line(spec.language, file_idx, hunk_idx, p + 10);
                    hunk_lines.push(format!(" {mid_ctx}"));
                    old_count += 1;
                    new_count += 1;
                }
            }

            // 3 trailing context lines
            for c in 0..3 {
                let line = render_context_line(spec.language, file_idx, hunk_idx, 100 + c);
                hunk_lines.push(format!(" {line}"));
                old_count += 1;
                new_count += 1;
            }

            let _ = writeln!(
                patch,
                "@@ -{},{} +{},{} @@ {}",
                old_cursor, old_count, new_cursor, new_count, header_hint
            );
            for line in &hunk_lines {
                patch.push_str(line);
                patch.push('\n');
            }

            old_cursor += old_count + 18;
            new_cursor += new_count + 18;
            total_hunks += 1;
        }

        total_additions += file_additions;
        total_deletions += file_deletions;

        files.push(GeneratedFileMeta {
            path: spec.path.to_string(),
            language: spec.language,
            hunks: spec.hunk_count,
            additions: file_additions,
            deletions: file_deletions,
            first_modified_line: first_modified_line.max(4),
        });
    }

    let total_lines = patch.lines().count();
    GeneratedDiff {
        unified_patch: patch,
        files,
        total_lines,
        total_hunks,
        total_additions,
        total_deletions,
    }
}

fn render_context_line(lang: &str, file_idx: usize, hunk_idx: usize, seq: usize) -> String {
    match lang {
        "rust" => format!(
            "    let lease_{file_idx}_{hunk_idx}_{seq} = state.acquire_runtime_lease(task_id)?;"
        ),
        "typescript" => format!(
            "  const anchor_{file_idx}_{hunk_idx}_{seq} = useScrollAnchor(viewportRef, isStreaming);"
        ),
        _ => format!(
            "- Checkpoint {file_idx}.{hunk_idx}.{seq}: verify frame pacing under 16.6ms (60Hz target)."
        ),
    }
}

fn render_deleted_line(lang: &str, file_idx: usize, hunk_idx: usize, seq: usize) -> String {
    match lang {
        "rust" => format!(
            "    let legacy_buf_{seq} = old_sync_dispatch(file_{file_idx}, stage_{hunk_idx}, false);"
        ),
        "typescript" => format!(
            "  const legacyRow_{seq} = renderLegacyDiffLine(patch_{file_idx}, hunk_{hunk_idx});"
        ),
        _ => format!(
            "- Legacy WebView pass {file_idx}.{hunk_idx}.{seq}: full DOM re-layout on every chunk."
        ),
    }
}

fn render_added_line(
    lang: &str,
    file_idx: usize,
    hunk_idx: usize,
    seq: usize,
    variant: usize,
) -> String {
    match (lang, variant) {
        ("rust", 0) => {
            format!("    // 中文注释: 第 {file_idx}-{hunk_idx}-{seq} 阶段增量合批，避免主线程卡顿")
        }
        ("rust", _) => format!(
            "    coalescer.enqueue_delta(StageId::new({file_idx}, {hunk_idx}), seq_no({seq}), FrameBudget::Hz120)?;"
        ),
        ("typescript", 0) => format!(
            "  // 虚拟列表行锚点保持: 向上滚动后暂停自动跟随 (block {file_idx}:{hunk_idx}:{seq})"
        ),
        ("typescript", _) => format!(
            "  const virtualRow_{seq} = measureVirtualizedRow({file_idx}, {hunk_idx}, {{ stickyHeader: true }});"
        ),
        (_, 0) => format!(
            "- **GPUI Native Pass {file_idx}.{hunk_idx}.{seq}**: 60Hz/120Hz 帧合批渲染与语法高亮验证通过。"
        ),
        (_, _) => format!(
            "  - Measured P95 frame time: `4.{:02}ms`, RSS delta `+{:.1}MB` across 3,200 diff lines.",
            (file_idx * 7 + hunk_idx * 3 + seq) % 95,
            1.2 + (seq % 5) as f32 * 0.3
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_over_3200_lines_across_multiple_files() {
        let diff = generate_large_unified_diff();
        assert!(
            diff.total_lines >= 3200,
            "expected >= 3200 diff lines, got {}",
            diff.total_lines
        );
        assert!(diff.files.len() >= 5);
        assert!(diff.total_hunks >= 50);
        assert!(diff.total_additions > diff.total_deletions);
    }

    #[test]
    fn unified_diff_hunk_counts_are_exact() {
        let diff = generate_large_unified_diff();
        let mut lines = diff.unified_patch.lines().peekable();
        let mut hunks_checked = 0usize;

        while let Some(line) = lines.next() {
            if let Some(rest) = line.strip_prefix("@@ -") {
                let header_end = rest.find(" @@").expect("hunk header closing @@");
                let coords = &rest[..header_end];
                let (old_part, new_part) = coords.split_once(" +").expect("old + new range");
                let expected_old: usize = old_part
                    .split_once(',')
                    .map(|(_, c)| c.parse().unwrap())
                    .unwrap_or(1);
                let expected_new: usize = new_part
                    .split_once(',')
                    .map(|(_, c)| c.parse().unwrap())
                    .unwrap_or(1);

                let mut actual_old = 0usize;
                let mut actual_new = 0usize;

                while let Some(&next_line) = lines.peek() {
                    if next_line.starts_with("@@ ") || next_line.starts_with("diff --git ") {
                        break;
                    }
                    let body = lines.next().unwrap();
                    if body.starts_with(' ') {
                        actual_old += 1;
                        actual_new += 1;
                    } else if body.starts_with('-') {
                        actual_old += 1;
                    } else if body.starts_with('+') {
                        actual_new += 1;
                    } else {
                        panic!("unexpected hunk body line: {body}");
                    }
                }

                assert_eq!(actual_old, expected_old, "old count mismatch in {line}");
                assert_eq!(actual_new, expected_new, "new count mismatch in {line}");
                hunks_checked += 1;
            }
        }

        assert_eq!(hunks_checked, diff.total_hunks);
    }
}
