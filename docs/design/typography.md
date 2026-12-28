# 排版：让任务易扫读，让回复可长读

[导航](README.md) · [设计变量](tokens.md) · [markdown.css](../../src/web/styles/markdown.css) · [阅读场景测试](../../tests/web/reading_layout_browser.test.ts)

## 五档界面字号标尺

以下五档用于控件、列表与面板框架（按浏览器根字号 16px 换算，定义于 [tokens.css](../../src/web/styles/tokens.css)）：

| 工具类 / 变量 | 字号 / 行高 | 使用建议 |
| --- | --- | --- |
| `text-xs` / `--type-xs` | 12 / 16px | 时间、计数、快捷键、Diff 统计、次要标签 |
| `text-sm` / `--type-sm` | 13 / 20px | 任务名、`WorkLog` 摘要、设置导航 |
| `text-base` / `--type-base` | 14 / 24px | 常规界面文字、顶栏标题、面板标题 |
| `text-lg` / `--type-lg` | 16 / 24px | 对话框标题、分组主标题 |
| `text-xl` / `--type-xl` | 20 / 28px | 页面主标题、空状态标题 |

## 阅读测度（对话与计划）

[MarkdownContent](../../src/web/components/mangosteen/MarkdownContent.tsx) 的 `reading` 变体（`.console-msg-reading`）将长文阅读与紧凑控件分离，主阅读柱宽度上限 `max-w-[768px]`（`720px` 正文与 Composer 对齐同一轴线）：

| 阅读元素 | 规范 | 说明 |
| --- | --- | --- |
| 对话回复、用户消息与 Plan 正文 | `--fs-reading: 0.9375rem`（15px），行高 `1.6` | 独立于 5 档控件字号 |
| Markdown H1–H4 | 约 20 / 18 / 16 / 15px，字重 600，`text-wrap: balance` | H1–H3 配合微负字距，章节前留白 24px |
| 中英文混排段落 | `max-inline-size: 40ic`（回退 `40em`） | 仅作用于纯文本段落、列表与引用 |
| 代码块、表格、图片、Mermaid | 占满可用阅读栏宽 | 在自身容器内滚动或换行，不受 `40ic` 挤压 |
| 行内代码（`.console-file-ref`） | `max(12px, 0.875em)`，`--surface-sunken` 底色 | 短命令尽量同行，长路径允许折行 |

## 混排、数字与移动端防缩放

- **中西文留白**：阅读流启用 `text-autospace: normal`；代码块、行内代码、`<kbd>` 与文件引用徽章显式设置 `text-autospace: no-autospace`，保证复制原文不失真。
- **断行策略**：流式结束后段落启用 `text-wrap: pretty`，流式进行中保持普通换行防止行尾回跳；长路径与 URL 使用 `overflow-wrap: anywhere`；Diff 与终端保持等宽字符网格。
- **等宽数字**：`TaskRow` 时间戳、`+add −del`、`WorkLog` 步骤数与耗时、费用计数一律使用 `tabular-nums`，避免位数变化引起水平抖动。
- **移动端输入防缩放**：[shell.css](../../src/web/styles/shell.css) 在 `< 768px` 或粗指针设备上强制文本输入类控件（`input`、`textarea`、`select`）为 `font-size: 16px`，彻底阻止 iOS Safari / WebKit 聚焦自动放大页面。

## 字体与验收

沿用系统无衬线与等宽字体栈（`--sans` / `--mono`），优先保障零网络字体重排与离线可用性。修改排版样式后运行 `bun test tests/web/reading_layout_browser.test.ts` 验证正文溢出、标题间距与原文保真。
