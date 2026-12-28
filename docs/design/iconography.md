# 图标、操作与触控可见性

[导航](README.md) · [按钮实现](../../src/web/components/ui/button.tsx) · [品牌标识](../../src/web/components/BrandMark.tsx) · [base.css](../../src/web/styles/base.css)

通用操作优先从 `lucide-react` 复用已有图标；品牌标识与模型厂商分别使用 [BrandMark](../../src/web/components/BrandMark.tsx) 与 [ModelVendorIcon](../../src/web/components/ui/ModelVendorIcon.tsx)。

| 场景 | 尺寸建议 | 关注点 |
| --- | --- | --- |
| 标签或副标题旁装饰图标 | 12–14px | 文字已表达含义时必须标 `aria-hidden="true"` |
| 常规按钮与 `TaskHeader` 操作 | 16px | 继承文字颜色，复用 `Button` 尺寸与 `focus-visible:ring-ring` |
| 工具栏纯图标 / `TabletIconRail` | `Button` `icon-sm` 或 `icon` | 必须提供 `aria-label` 与 `title`/Tooltip，触控热区 `>= 44px` |
| 状态切换按钮 | 位置固定不跳动 | 切换态使用 `aria-pressed`，抽屉/浮层触发器使用 `aria-expanded` 与 `aria-controls` |

## 触控常显（`.touch-visible`）

桌面端允许用 `opacity-0 group-hover:opacity-100` 保持列表和代码区安静（例如 `TaskRow` 的兄弟 `⋯` 菜单、Diff 行批注按钮、代码块复制与消息操作）。为消灭平板与手机端 hover 盲区，所有依赖悬停显露的可交互控件**必须同时添加 `.touch-visible` 类**：

```css
/* src/web/styles/base.css */
@media (hover: none), (pointer: coarse) {
  .touch-visible {
    opacity: 1 !important;
    pointer-events: auto !important;
  }
}
```

## 示例

```tsx
<Button
  variant="ghost"
  size="icon-sm"
  className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 touch-visible"
  aria-label="自动换行"
  aria-pressed={wrap}
  onClick={() => setWrap((value) => !value)}
>
  <WrapText aria-hidden="true" />
</Button>
```

**操作反馈验收**：键盘能聚焦且焦点环不被父容器裁切；复制成功替换为对勾时不改变按钮尺寸、不丢失焦点；在粗指针设备或无 hover 环境下无需悬停即可发现并触发操作。
