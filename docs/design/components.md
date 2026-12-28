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
| [TaskDiffView](../../src/web/components/mangosteen/TaskDiffView.tsx) | 对照、定位、批注 | 行号、增删标记、比较方向、文件定位、长行策略 |
| [SettingsDialogLayout](../../src/web/components/mangosteen/SettingsDialogLayout.tsx) | 找到并修改配置 | 导航、设置名称与说明的归属、保存反馈和焦点恢复 |

## Diff 比较命名与呈现约定

所有 Diff 入口（右侧面板 [TaskDiffView](../../src/web/components/mangosteen/TaskDiffView.tsx)、顶栏变更入口 [CenterStage](../../src/web/components/mangosteen/CenterStage.tsx)、执行步骤内联补丁 [ExecutionSteps](../../src/web/components/mangosteen/ExecutionSteps.tsx)、远程移动抽屉 [TaskReader](../../src/web/remote/TaskReader.tsx)）共用 [diffLabels.ts](../../src/web/lib/diffLabels.ts) 中的纯函数与文案常量：

- **比较方向与版本角色**：任务级 Diff 统一表达为 `基准 <base> → 当前 <candidate>`（已关闭任务的交付快照为 `基准 <base> → 快照 <已交付 hash>`），与交付/合入方向（`源分支 → 目标分支`）区分，不混用；单次工具调用补丁标注 `编辑前 → 编辑后`。
- **文件计数与增删统计**：文件范围统一使用 `N 个文件`（列表截断时显示 `已显示 M / N 个文件`），增删行数统一使用 `+add` 与 Unicode 减号 `−del` 并配合 `tabular-nums`；无变更时不显示误导性的 `+0 −0`。
- **空差异与不可用状态**：空差异统一标题 `暂无代码变更` 并写明当前比较范围；无法生成差异统一标题 `无法获取代码变更` 并给出具体原因。
- **窄屏、长路径与长差异**：版本角色与方向箭头固定不收缩，长分支名与长文件路径在自身容器内省略或折行且保留 `title` 原文，不遮蔽切文件、换行、刷新与交付控件；单文件超长补丁按窗口行数截断并提供展开入口与自动换行切换。

## 选择组件的例子

**给工具记录加耗时。** 复用现有摘要，在末端使用 `text-xs tabular-nums`。为最常见的位数预留位置，长文件名允许收缩。展开后仍可找到完整路径。用 9、10、100 秒验证状态图标不被挤走。

**给输入框加操作。** 先看 [ComposerDock](../../src/web/components/mangosteen/ComposerDock.tsx) 和 [Composer 基础组件](../../src/web/components/ui/composer.tsx)。一次性提醒与附件进入已有区域，常驻操作复用按钮和菜单。依次验证中文输入、候选菜单的 Enter、发送与停止。

**确认有后果的操作。** 复用 [AlertDialog](../../src/web/components/ui/alert-dialog.tsx)。列出动作、对象和实际影响。确认按钮使用动作名称，例如“关闭任务”。检查取消、重复提交和失败后的恢复。

## 复用边界

颜色、字号和间距沿用[设计变量](tokens.md)。交互由基础组件负责，业务状态由原有数据源负责。局部需求先走变体或组合。修改共享默认值之前，列出受影响的紧凑列表、对话框和窄屏入口。
