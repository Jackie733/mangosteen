# 品牌素材

本目录收纳 Mangosteen 界面与浏览器图标实际使用的四个矢量/位图素材（几何山竹横切面徽章：深梅紫果壳 + 6 瓣洁白果肉，呼应统一 Hub 控制面与多隔离 Worktree）。

| 文件 | 规格 | SHA-256 |
| --- | --- | --- |
| `symbol-compact.svg` | 512×512 矢量 SVG（UI 图标） | `7bcfa4fc4f355ef7f2f2bd377e02c9fa0482002322f4c43c73cf89750b9af6a3` |
| `favicon.svg` | 512×512 矢量 SVG（小尺寸通道加宽） | `011cded28249907431bd27a2cca5fc1cba88163d012310cf95ec07b5a483aca7` |
| `favicon.ico` | 多分辨率 PNG-in-ICO（16/24/32/48/64） | `7a515bb698719857b30b77cfc1f334c05ad34d5d2537da9360a05a48f04806b0` |
| `apple-touch-icon.png` | 180×180 不透明圆角友好 PNG | `6c29191c57329517d86a3909847fb03e48968b7f2a55d5de1747df85b8629030` |

浏览器图标在 `src/web/index.html` 中声明，`symbol-compact.svg` 由 `BrandMark` 组件从 `/brand/symbol-compact.svg` 加载；服务端仅按精确路径公开这四个文件。
