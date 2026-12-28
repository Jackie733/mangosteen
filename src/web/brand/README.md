# 品牌素材

本目录收纳 Mangosteen 界面与浏览器图标实际使用的四个矢量/位图素材（几何山竹横切面徽章：深梅紫果壳 + 6 瓣洁白果肉，呼应统一 Hub 控制面与多隔离 Worktree）。

| 文件 | 规格 | SHA-256 |
| --- | --- | --- |
| `symbol-compact.svg` | 512×512 矢量 SVG（UI 图标） | `7bcfa4fc4f355ef7f2f2bd377e02c9fa0482002322f4c43c73cf89750b9af6a3` |
| `favicon.svg` | 512×512 矢量 SVG（小尺寸通道加宽） | `011cded28249907431bd27a2cca5fc1cba88163d012310cf95ec07b5a483aca7` |
| `favicon.ico` | 多分辨率 PNG-in-ICO（16/24/32/48/64） | `7a515bb698719857b30b77cfc1f334c05ad34d5d2537da9360a05a48f04806b0` |
| `apple-touch-icon.png` | 180×180 不透明圆角友好 PNG | `6c29191c57329517d86a3909847fb03e48968b7f2a55d5de1747df85b8629030` |
| `icon-192.png` | 192×192 PWA & iOS 桌面图标 PNG | `643839d0df41f67eb0c5e807bafc222be10eabad4b2dc1a4033e6c3ff43917e2` |
| `icon-512.png` | 512×512 PWA 高清图标 PNG | `b4da335fc08bfc38ac1fd0fd99c500c8e19b71c00565929b3adcef881abfbc7b` |
| `icon-maskable-512.png` | 512×512 Maskable 自适应图标 PNG（15% 安全边距） | `978ed884d102f5ccbd31375c6894017c168d8daf4c9981ff1ea4ae6f1646c84c` |

浏览器图标与 PWA Manifest 图标在 `src/web/index.html` 与 `src/web/manifest.webmanifest` 中声明，`symbol-compact.svg` 由 `BrandMark` 组件从 `/brand/symbol-compact.svg` 加载；服务端仅按精确路径公开这些文件。
