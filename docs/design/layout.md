# 桌面壳体、浮层层级与多端布局

[导航](README.md) · [app.rs](../../apps/desktop/src/views/shell/app.rs) · [viewmodel.rs](../../apps/desktop/src/views/shell/viewmodel.rs) · [sidebar.rs](../../apps/desktop/src/views/shell/sidebar.rs)

## 桌面壳体布局（Apple Studio Paper）

[`MangosteenDesktopApp`](../../apps/desktop/src/views/shell/app.rs) 采用「外框导航画布 + 右侧 Joined Paper Card」双层壳体结构，窄窗退路逻辑由纯 Rust 函数 [`resolve_narrow_panel_mode`](../../apps/desktop/src/views/shell/viewmodel.rs) 统一裁决并由无头测试守卫：

| 窗口宽度区间 | 左栏（Sidebar） | 中栏（CenterStage） | 右栏（RightInspectorPanel） |
| --- | --- | --- | --- |
| `>= 1200px`（宽屏） | 嵌入式可调左栏（`220–420px`，拖拽松手自动持久化 `sidebar_width`） | `>= 420px` 主舞台 | 嵌入式可调右栏（`360–880px`，拖拽松手自动持久化 `right_panel_width`） |
| `920–1199px`（窄桌面） | 侧栏展开时仍内嵌 | 保底 `>= 420px` | 侧栏同时展开时退化为右侧 Overlay Drawer（按实际纸卡宽度夹紧，点击遮罩或 `Esc` 关闭）；折叠侧栏后自动恢复内嵌 |
| `< 920px`（极窄） | 推荐折叠为顶栏图标入口 | 单列主舞台 | Overlay Drawer |

### 壳体细节契约

- **Frameless TitleBar**：
  - **macOS**：侧栏展开时左栏顶部预留 `40px` 交通灯对齐区（仅空白 spacer 承担 `WindowControlArea::Drag`，绝不吞掉按钮点击）；侧栏折叠时显示精简 `40px` 顶栏（展开侧栏 / 新建任务 / 全局搜索 + 仅在连接异常时显露的降级状态药丸）。
  - **Windows / Linux**：使用统一 `TitleBar` 承载窗口控件与左侧操作入口。
- **One Content Edge（`8px` / `16px` 对齐）**：侧栏顶部导航（「新建任务 / 自动化 / 设置」）、设备/项目分组头与 `32px` 严格单行任务行（`UniformList` 虚拟化）统一左对齐基准线；所有图标按钮与截断任务行均提供原生 `Tooltip`。
- **Joined Paper Card**：中栏（`ChatStageView` + `ComposerDockView`、全幅 `SettingsCanvas` 或 `AutomationView`）与内嵌 `RightInspectorPanel` 共享同一张 `12px` 圆角 `--surface-paper` 纸卡，消除嵌套双边框。

## 根层浮层顺序与 Native WebView 守卫

原生 `gpui-webview`（`SandboxPreviewView`）在操作系统合成层绘制。为彻底杜绝 WebView 穿透浮层或弹窗被 `overflow_hidden` 裁切，桌面端强制遵循以下根层挂载顺序与守卫：

1. **所有模态弹窗与全屏预览提升至根壳体渲染**：`RightInspectorPanel` 内的 4 个交付/回退弹窗（Delivery / Merge / Rewind / CleanWorktree）与全屏沙盒预览通过 `render_root_overlay` 挂在 `MangosteenDesktopApp` 根部，不再嵌套于侧面板容器内。
2. **明确绘制叠层顺序（从底到顶）**：
   `主工作台` → `窄窗右侧抽屉` → `RightInspectorPanel 根浮层（交付弹窗 / 全屏预览）` → `Shell 根模态弹窗（GlobalSearch / AddDevice / EditDevice / MobileExport / ShortcutCheatSheet）` → `全局通知 Toast`（Toast 永远不被弹窗遮挡，带自动关闭定时器）。
3. **WebView 可见性同步（`set_panel_visible`）**：只要满足以下任一条件，立即调用 `right_panel.set_panel_visible(false, cx)`：
   - 离开 `TaskWorkspace` 或无选中任务；
   - 右侧检查器折叠；
   - 任何 Shell 模态弹窗打开；
   - `RightInspectorPanel` 的交付/回退模态弹窗打开（全屏沙盒预览本身除外）；
   - 全局通知 Toast 展示中或 QuickBar 呼出；
   - 窗口即将关闭（`on_window_should_close`）。

## 滚动归属原则

- 横向与纵向 flex 容器一律设置 `min_w_0()` / `min_h_0()`，避免长分支名、长路径或长日志撑爆父级布局。
- 对话流由虚拟化列表承载并维护底部跟随锚点；代码块、Diff 内容、终端网格、弹窗表单体各自拥有独立局部滚动。
- iOS 端（[`apps/ios`](../../apps/ios)）沿用原生 SwiftUI 导航栈与底部 Sheet 规范，共享同一领域状态与 E2EE 实时协议。
