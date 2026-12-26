# 组件与信息密度

[导航](README.md) · [基础组件目录](../../src/web/components/ui) · [交互测试清单](review-checklist.md)

## 先定位已有实现

| 区域 | 使用习惯 | 修改时要保留 |
| --- | --- | --- |
| [Sidebar](../../src/web/components/mangosteen/Sidebar.tsx) | 扫读任务和状态 | 单行标题可收缩，状态和操作占位稳定，悬停前后行高不变 |
| [MessageFeed](../../src/web/components/mangosteen/MessageFeed.tsx) | 连续阅读和回看 | 用户换行、附件、上滚暂停跟随、切换任务后的阅读位置 |
| [ExecutionSteps](../../src/web/components/mangosteen/ExecutionSteps.tsx) | 扫读执行进展 | 先给动作与对象，再按需展开输出；保留退出状态和错误线索 |
| [Composer](../../src/web/components/mangosteen/Composer.tsx) | 输入、选择、发送 | 输入法组字、草稿、键盘选项、附件和发送状态 |
| [PlanDocumentPreview](../../src/web/components/mangosteen/PlanDocumentPreview.tsx) | 阅读和引用原文 | 文本选择、引用内容、代码块独立滚动 |
| [TaskDiffView](../../src/web/components/mangosteen/TaskDiffView.tsx) | 对照、定位、批注 | 行号、增删标记、文件定位、长行策略 |
| [SettingsDialogLayout](../../src/web/components/mangosteen/SettingsDialogLayout.tsx) | 找到并修改配置 | 导航、设置名称与说明的归属、保存反馈和焦点恢复 |

## 选择组件的例子

**给工具记录加耗时。** 复用现有摘要，在末端使用 `text-xs tabular-nums`。为最常见的位数预留位置，长文件名允许收缩。展开后仍可找到完整路径。用 9、10、100 秒验证状态图标不被挤走。

**给输入框加操作。** 先看 [ComposerDock](../../src/web/components/mangosteen/ComposerDock.tsx) 和 [Composer 基础组件](../../src/web/components/ui/composer.tsx)。一次性提醒与附件进入已有区域，常驻操作复用按钮和菜单。依次验证中文输入、候选菜单的 Enter、发送与停止。

**确认有后果的操作。** 复用 [AlertDialog](../../src/web/components/ui/alert-dialog.tsx)。列出动作、对象和实际影响。确认按钮使用动作名称，例如“关闭任务”。检查取消、重复提交和失败后的恢复。

## 复用边界

颜色、字号和间距沿用[设计变量](tokens.md)。交互由基础组件负责，业务状态由原有数据源负责。局部需求先走变体或组合。修改共享默认值之前，列出受影响的紧凑列表、对话框和窄屏入口。
