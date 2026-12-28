# UI 变更验收清单

[导航](README.md) · [仓库测试约定](../../AGENTS.md) · [浏览器布局场景](../../tests/web/reading_layout_browser.test.ts)

按变更范围选用。记录实际运行的命令、视口和未验证内容。没有启动 Chromium 的跳过结果单独标记。

## 复现同一组场景

从仓库根目录运行。首次使用先执行 `bun install`。浏览器查找规则见 [browser_env.ts](../../tests/web/browser_env.ts)，可用 `MANGOSTEEN_CHROME_PATH` 指定可执行文件。

```sh
bun run test:browser:smoke
bun test tests/web/reading_layout_browser.test.ts
```

需要留图对照时，用下列命令替代第二条。测试启动临时仓库与本地服务，使用内置示例内容，无需调用真实模型。

```sh
MANGOSTEEN_CAPTURE_UI=1 bun test tests/web/reading_layout_browser.test.ts
```

PowerShell 写法如下。

```powershell
$previous = $env:MANGOSTEEN_CAPTURE_UI
$env:MANGOSTEEN_CAPTURE_UI = "1"
try {
  bun test tests/web/reading_layout_browser.test.ts
} finally {
  $env:MANGOSTEEN_CAPTURE_UI = $previous
}
```

| 文件，位于 `.build/design/` | CSS 视口 | 观察重点 |
| --- | --- | --- |
| `desktop.png` | 1360 × 984 | 对话段落、标题距离、表格、长路径 |
| `plan-dark.png` | 1540 × 1000 | 深色三栏、计划与回复的层级 |
| `mobile.png` | 390 × 1060 | 收起两栏，代码自动换行，输入区可见 |

截图默认关闭。启用后会覆盖同名文件，目录已忽略。对照两次修改时，在相同 Chromium、字体和缩放下分别运行，保留前一组图片。忽略临时任务 ID 等动态内容。

**自动断言**包括正文处于视口内、所在滚动区域无横向溢出、标题前距大于后距、混排文本和路径未改写、窄屏代码换行有效。截图用于人工对照，测试不做逐像素比对。

**如何读日志。** 开启截图后，`measure` 是首段宽度，`before` 与 `after` 是标题两侧的实际间距，`contentOverflow` 测正文容器，`paneOverflow` 测所属滚动区。前者大于零而后者为零时，检查行内代码的装饰、内边距和断行，不能仅凭外层没有滚动条判定正文完好。

**方案阅读**　在查看 Diff、输入草稿或上滚阅读历史时完成 Plan，检查焦点、阅读位置和页签保持不变。覆盖首屏前完成、请求迟到和切换任务。手机端保持抽屉关闭，文件可从回复或右栏手动打开。

## 按改动补充测试

| 改动 | 对应测试文件（在路径前加 `bun test`） |
| --- | --- |
| 主题、系统偏好 | [tests/web/theme_browser.test.ts](../../tests/web/theme_browser.test.ts) |
| 侧栏、设置、模型选择、焦点 | [tests/web/workspace_core_browser.test.ts](../../tests/web/workspace_core_browser.test.ts) |
| 流式输出、历史滚动、输入菜单 | [tests/web/conversation_scroll_browser.test.ts](../../tests/web/conversation_scroll_browser.test.ts) |
| 计划、引用、独立滚动 | [tests/web/plan_browser.test.ts](../../tests/web/plan_browser.test.ts) |
| 消息、代码高亮、图表 | [tests/web/message_features_browser.test.ts](../../tests/web/message_features_browser.test.ts) |
| Diff、文件定位、审查 | [tests/web/diff_review_browser.test.ts](../../tests/web/diff_review_browser.test.ts) |
| 额度提示、换模型确认、独立审查重试与上下文预览 | [tests/web/v71_features_browser.test.ts](../../tests/web/v71_features_browser.test.ts) |
| 远程授权、飞书直达、断线重连、空闲锁定与写入回执 | [tests/web/remote_workspace_browser.test.ts](../../tests/web/remote_workspace_browser.test.ts) |

远程场景使用本地 `openssl` 生成一次性测试证书，通过 HTTPS 和 WSS 运行。覆盖 390 × 844、320 × 568、844 × 390 和模拟键盘收起前后的可见视口。设置 `MANGOSTEEN_CAPTURE_UI=1` 后，在 390 × 844 视口输出 `remote-home.png`、`remote-home-dark.png`、`remote-list.png`、`remote-task.png`、`remote-diff.png`、`remote-send.png` 和 `remote-answer.png`。

## 人工审查

- [ ] **层级** 缩小到 50% 仍能识别主要区域，恢复原倍率后检查小字和标题归属。
- [ ] **真实内容** 中英文混排、超长路径、空列表、多位计数都能辨认。复制命令、引用计划，比较原文与结果。
- [ ] **读写连续性** 上翻时收到新消息，回复完成后仍能找到原段落。中文输入法确认候选词时不误发消息。
- [ ] **可访问性** 用 Tab 和 Shift+Tab 遍历，焦点可见，纯图标按钮有名称，状态有文字。切换明暗主题和减少动态效果。
- [ ] **布局** 测试相关断点两侧、200% 缩放与触屏路径。记录实际覆盖的操作系统，关注不同系统字体的换行差异。

## 可直接放入 PR 的验证记录

```text
变化和原因：
复现步骤与示例数据：
已测环境（系统、浏览器、视口、主题）：
执行的命令及通过、失败、跳过数量：
前后可观察差异和截图：
未覆盖范围或已知限制：
```
