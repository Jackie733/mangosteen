# UI 变更验收清单

[导航](README.md) · [仓库测试约定](../../AGENTS.md) · [浏览器布局场景](../../tests/web/reading_layout_browser.test.ts)

按变更范围选用。记录实际运行的命令、视口和未验证内容；没有实际启动 Chromium 的跳过结果必须单独标记。

## 核心自动化守卫（快速单测）

样式、Token、Z-Index、流式重绘隔离与纯前端状态改动，先运行以下快速单测（均包含于 `bun run test:fast`）：

| 守卫范围 | 测试文件 |
| --- | --- |
| Plum 浅/深 OKLab WCAG AA、coss `--color-accent` 隔离、Tailwind v4 模块化编译与 `theme-color` | [tests/web/theme_contrast.test.ts](../../tests/web/theme_contrast.test.ts) |
| 语义 Z-Index 阶梯静态守卫（禁止 `src/web/` 出现 `>= 100` 裸魔法 z-index） | [tests/web/z_index_guard.test.ts](../../tests/web/z_index_guard.test.ts) |
| 流式输出 0 重绘隔离（`activeRunStatusByTaskKey` / `pendingElicitationCountByTaskKey`） | [tests/web/stream_store_isolation.test.ts](../../tests/web/stream_store_isolation.test.ts) |
| 安静 `WorkLog` 与桌面 Composer 原位审批变身逻辑 | [tests/web/worklog_and_composer_morph.test.ts](../../tests/web/worklog_and_composer_morph.test.ts) |
| `@pierre/diffs` + `shiki` 零 WASM 高亮与分批缓存 | [tests/web/shiki_diff_highlighter.test.ts](../../tests/web/shiki_diff_highlighter.test.ts) |

## 浏览器基线与截图对照

首次使用或新建 worktree 先执行 `bun install`。浏览器探测规则见 [browser_env.ts](../../tests/web/browser_env.ts)，可用 `MANGOSTEEN_CHROME_PATH` 指定可执行文件。

```sh
bun run test:browser:smoke
bun test tests/web/reading_layout_browser.test.ts
```

需要留图对照时启用 `MANGOSTEEN_CAPTURE_UI=1`（输出位于已忽略的 `.build/design/`）：

```sh
MANGOSTEEN_CAPTURE_UI=1 bun test tests/web/reading_layout_browser.test.ts
```

| 截图文件（`.build/design/`） | CSS 视口 | 观察重点 |
| --- | --- | --- |
| `desktop.png` | 1360 × 984 | Joined Paper Card、对话段落、`48px` 顶栏、表格与长路径 |
| `plan-dark.png` | 1540 × 1000 | Plum Dark 5 层 Surface、`--elev-*` 顶部微高光、计划与回复层级 |
| `mobile.png` | 390 × 1060 | 移动单舞台、代码自动换行、底部输入与菜单无裁切 |

**自动断言**覆盖正文处于视口内、滚动区无横向溢出、标题前距大于后距、混排文本与路径未改写、窄屏代码换行有效。

## 按改动补充浏览器套件

| 改动领域 | 对应测试文件（在路径前加 `bun test`） |
| --- | --- |
| Plum 主题切换与 `theme-color` 同步 | [tests/web/theme_browser.test.ts](../../tests/web/theme_browser.test.ts) |
| 三栏工作台、可调左栏、全幅设置、焦点恢复 | [tests/web/workspace_core_browser.test.ts](../../tests/web/workspace_core_browser.test.ts) |
| `48px` Quiet Header、`TaskControlPopover`、MAX-1 条件条 | [tests/web/stage_header_browser.test.ts](../../tests/web/stage_header_browser.test.ts) |
| 统一收件箱、单槽位 `TaskRow` 与内联分诊 | [tests/web/desktop_inbox_browser.test.ts](../../tests/web/desktop_inbox_browser.test.ts) |
| 平板 `768×1024` / `1024×768` Icon Rail 与 Overlay Inspector | [tests/web/tablet_layout_browser.test.ts](../../tests/web/tablet_layout_browser.test.ts) |
| 手机 3-Tab PWA、快切器、`vaul` Snap Sheet、审批与桌面/移动切换 | [tests/web/mobile_shell_browser.test.ts](../../tests/web/mobile_shell_browser.test.ts) |
| `DismissibleLayer`、双 Esc 防误中断、`?`/`⌘⇧/` 快捷键表 | [tests/web/a11y_keyboard_browser.test.ts](../../tests/web/a11y_keyboard_browser.test.ts) |
| 流式输出、历史滚动锚点、Composer 输入菜单 | [tests/web/conversation_scroll_browser.test.ts](../../tests/web/conversation_scroll_browser.test.ts) |
| 计划阅读、`SelectionIsland` 引用与独立滚动 | [tests/web/plan_browser.test.ts](../../tests/web/plan_browser.test.ts) |
| Shiki 高亮 Diff、Split 分栏、全屏审查与行级批注 | [tests/web/diff_review_browser.test.ts](../../tests/web/diff_review_browser.test.ts) |
| 消息特性、代码高亮、Mermaid 与沙盒组件 | [tests/web/message_features_browser.test.ts](../../tests/web/message_features_browser.test.ts) |
| 审批变身、Steer 草稿保留、交付与配额恢复 | [tests/web/elicitation_browser.test.ts](../../tests/web/elicitation_browser.test.ts) · [tests/web/delivery_browser.test.ts](../../tests/web/delivery_browser.test.ts) · [tests/web/v71_features_browser.test.ts](../../tests/web/v71_features_browser.test.ts) |

## 人工与真机审查清单

- [ ] **层级与主题（Plum 浅/深）** 切换浅/深与跟随系统，核对 5 层 Surface、暗色顶部微高光、中性 `bg-accent` 悬停（不染紫）、无深色首屏白闪。
- [ ] **桌面键盘与防误触** 验证 Tab/Shift+Tab 焦点环、Skip-to-Content 链接、`DismissibleLayer` 逐层 `Esc`、运行中双 `Esc` 防误中断、`?`/`⌘⇧/` 速查表与 `⌘/` 模型切换互不冲突。
- [ ] **平板端（`768×1024` & `1024×768`）** 竖屏 `56px` Icon Rail + `300px` 抽屉、横屏 `260px` 侧栏、右侧 Overlay Inspector 展开时 `CenterStage >= 540px`。
- [ ] **触控常显（`.touch-visible`）** 在触屏或 DevTools 粗指针模拟下，确认 `TaskRow` `⋯`、Diff 行批注按钮、代码块复制与消息操作无需 hover 即可看见并点击，热区 `>= 44px`。
- [ ] **PWA 与网络恢复（iOS Safari / 主屏 PWA / Android Chrome / 局域网 HTTP）**
  - `/manifest.webmanifest` 与 `/sw.js` 正常注册（非 `MANGOSTEEN_DEV_WEB=1` 且 `isSecureContext`），登录 302 不污染缓存；
  - 锁屏或切后台返回后 WS `ping/pong` 及时重连并追平消息；
  - 局域网 HTTP 下 `serviceWorker` / `setAppBadge` 优雅降级无报错（首期不依赖 VAPID Web Push）。
- [ ] **飞书内置浏览器 WebView** 验证中文输入法组字不误发、聚焦输入框 `16px` 不自动缩放、`visualViewport` 弹起软键盘时顶栏与 Composer 无错位、底部安全区留白正常、横向滚动 Diff/代码块/终端不误触 `SnapSheet` 下拉关闭（`data-vaul-no-drag`）。
- [ ] **读写连续性与减少动态效果** 上翻阅读时新流式输出不跳屏，审批原位变身切自由 Steer 不丢草稿；开启 `prefers-reduced-motion: reduce` 后过渡归零且焦点正常恢复。

## PR 验证记录模板

```text
变化和原因：
复现步骤与示例数据：
已测环境（系统、浏览器/WebView、视口、Plum 浅/深主题）：
执行的命令及通过、失败、跳过数量（注明 Chromium 是否实际运行）：
前后可观察差异和截图：
未覆盖范围或已知限制：
```
