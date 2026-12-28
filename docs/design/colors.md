# 色彩与状态

[导航](README.md) · [样式源文件](../../src/web/styles.css) · [主题切换](../../src/web/lib/theme.ts)

## 色彩按用途选择

| 用途 | 推荐入口 | 组合示例 |
| --- | --- | --- |
| 外框与侧栏 | `bg-[var(--token-chrome)]` | 桌面外层框架、侧栏底色（衬托悬浮主画布） |
| 画布与正文 | `bg-background`、`text-foreground` | 悬浮主画布、文档流、主内容 |
| 相邻区域 | `bg-surface`、`border-border` | 代码区、次级卡片、分栏细线 |
| 辅助信息 | `text-muted-foreground` | 时间、说明、非核心元数据 |
| 当前选项和品牌链接 | `text-brand`、`bg-brand-soft` | 选中标识、链接 |
| 普通悬停 | `bg-accent` | 菜单项、工具按钮 |
| 键盘焦点 | `focus-visible:ring-2 focus-visible:ring-ring` | 按钮、菜单、切换器 |

注意两个相近的名字。`--token-accent` 是品牌色的来源，Tailwind 的 `bg-accent` 则映射到中性互动底色。主按钮可以沿用中性 `primary`。避免把每一个可点击元素都染成品牌色。

## 结果与操作

优先复用 [Badge](../../src/web/components/ui/badge.tsx) 的状态变体。成功显示“通过”，失败显示“失败”及可执行的下一步，未运行与过期分别命名。删除一类有后果的操作使用 [Button](../../src/web/components/ui/button.tsx) 的 `destructive` 或 `destructive-outline`。不要只靠红绿区分结果。

## 验收

在浅色、深色和跟随系统切换时复查默认、悬停、选中、聚焦和禁用状态。按实际叠加后的前景与背景测对比度，普通正文以 4.5:1 为目标。淡色文字再叠加透明度时重点检查。对比度不足时优先调整对应语义层，复核两个主题下共享它的组件。

相关测试见 [theme_browser.test.ts](../../tests/web/theme_browser.test.ts)。该测试验证主题切换行为，颜色可读性仍需实测。
