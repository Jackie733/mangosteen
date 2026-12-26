# 动效与连续性

[导航](README.md) · [面板样式](../../src/web/styles.css) · [对话滚动实现](../../src/web/hooks/useChatScroll.ts)

## 在变化期间保留阅读位置

| 场景 | 预期体验 | 需要复现的边界 |
| --- | --- | --- |
| 抽屉开合 | 能看出哪个面板发生变化 | 动画中反向操作、切换窄屏、关闭后键盘焦点 |
| 拖动分栏 | 边界跟随指针 | 快速拖动并松开，面板不继续追赶指针 |
| 逐字回复 | 在底部时跟随，上滚后可继续读历史 | 新内容、代码高亮、回复完成同时到达 |
| 切换任务 | 当前任务有明确位置 | 返回旧任务时恢复阅读状态 |
| 加载与反馈 | 预留结果占位，状态有文字含义 | 关闭动画之后仍能辨别运行、成功与失败 |

[面板组件](../../src/web/components/mangosteen/MangosteenPanel.tsx) 使用 `--mangosteen-panel-reveal` 表示展开比例，常规时长 220ms。用户选择的面板宽度与展开比例分别处理。避免让布局、滚动和内容高度同时做过渡。

## 减少动态效果

- CSS 沿用 `prefers-reduced-motion: reduce`。将面板过渡时长归零，并检查新增加的闪烁、位移和循环动画是否需要停用。
- JavaScript 滚动也要响应这一偏好。检查 [useChatScroll](../../src/web/hooks/useChatScroll.ts) 的即时定位分支。焦点和最终位置不能依赖动画结束事件才恢复。
- 连续输出不为每个字符反复入场。阅读变体在稳定段落上优化换行，工具摘要和已完成的代码组件保留身份。

[静态布局测试](../../tests/web/reading_layout_browser.test.ts) 使用减少动态效果模式以稳定测量。正常速度下的打断、跟随与恢复由 [滚动交互测试](../../tests/web/conversation_scroll_browser.test.ts) 和人工检查覆盖。
