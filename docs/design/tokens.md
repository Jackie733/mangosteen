# 设计变量

[导航](README.md) · [样式源文件](../../src/web/styles.css) · [排版](typography.md)

## 三层映射

| 用途 | 基础值 | 语义或主题入口 | 组件用法 |
| --- | --- | --- | --- |
| 外框底色 | `--token-chrome` | 侧栏与外层工作台底色 | `bg-[var(--token-chrome)]`（悬浮主画布外框） |
| 主画布 | `--token-canvas` | `--background` | `bg-background`（桌面悬浮主画布、卡片） |
| 主要文字 | `--token-ink` | `--foreground` | `text-foreground` |
| 辅助文字 | 墨色与画布的混色 | `--muted-foreground` | `text-muted-foreground` |
| 品牌强调 | `--token-accent` | `--brand` | `text-brand` |
| 交互焦点 | `--token-accent` | `--ring` | `focus-visible:ring-ring`，配合可见的 ring 宽度 |
| 阅读字号 | 目标 15px | `--fs-reading` | 已支持时使用 `<MarkdownContent reading ... />` |
| 等宽内容 | `--mono` | `--font-mono` | `font-mono` |

`:root` 定义基础值，`[data-theme="dark"]` 覆盖主题，`@theme inline` 将变量映射给 Tailwind。`--type-*` 使用 px，`--text-*` 使用 rem，默认根字号下数值相近。改动某一侧时检查另一侧及浏览器字号缩放。

## 新增样式时

1. 找到同类组件及其变体。优先复用 `Button`、`Badge`、`Kbd` 等入口，检查 `cn()` 合并后的最终类名。
2. 区分作用范围。一个设置项的说明使用 `text-xs text-muted-foreground` 即可。只有需要在多个位置独立调整同一语义时才新增变量。
3. 给变量按用途命名，在样式源文件里定义并记录使用位置。颜色同时验证两套主题。字号检查继承的行高和容器高度。
4. 静态写出完整的工具类。服务端在打包时扫描 Web 源码，动态拼接类名可能漏掉生成结果。参见 [Web 资源构建](../../src/server/web_assets.ts)。

## 示例

```tsx
<div className="flex min-w-0 flex-col gap-1">
  <span className="text-sm font-medium text-foreground">并发上限</span>
  <span className="text-xs text-muted-foreground">
    当前运行 <span className="tabular-nums">3 / 8</span>
  </span>
</div>
```

这里使用比例字体和等宽数字。模型名、路径与计数各自选择合适的字体，避免整行变成日志的视觉密度。
