# 图标与操作

[导航](README.md) · [按钮实现](../../src/web/components/ui/button.tsx) · [品牌标识](../../src/web/components/BrandMark.tsx)

通用操作优先从 `lucide-react` 选已有图标。先搜索相同动作的用法，尤其是侧栏开关、复制、重试、自动换行。品牌和模型提供商使用各自的专用组件。

| 场景 | 建议 | 关注点 |
| --- | --- | --- |
| 标签旁的装饰图标 | 12–14px | 文字已表达含义，图标设置 `aria-hidden` |
| 常规按钮 | 16px | 继承文字颜色，保留基础组件的尺寸和焦点样式 |
| 工具栏纯图标 | `Button` 的 `icon-sm` 或 `icon` | 按钮提供可访问名称，图形尺寸与点击范围分开检查 |
| 状态切换 | 同一个操作保留一致位置 | 切换按钮用 `aria-pressed`，展开面板用 `aria-expanded` 与 `aria-controls` |

```tsx
<Button
  variant="ghost"
  size="icon-sm"
  aria-label="自动换行"
  aria-pressed={wrap}
  onClick={() => setWrap((value) => !value)}
>
  <WrapText aria-hidden="true" />
</Button>
```

**检查操作结果。** 键盘能聚焦并触发，焦点环没有被父容器裁掉，触屏不用悬停也能发现操作。复制成功时替换为对勾，保持按钮外框不变。焦点仍留在原操作上。
