// 画布图片缩略图 URL 改写（perf：画布缩放卡顿治理，2026-12-07）。
//
// 背景：回放态画布经 /api/v1/media/file 原图直出（exec 2237 实测 195 张 PNG
// 共 111MB），缩小画布时全部进入视口同时解码，缩放每帧重光栅化导致卡顿。
// 服务端 /media/file 支持 ?w=<px> 缩略参数（等比缩放 + 磁盘缓存），
// 本模块在 widgetProps 唯一出口（GlowNode）给图片 URL 统一追加 w 参数，
// 所有节点 widget（对比控件、原图展示等）零改动自动生效。

/**
 * 画布展示用缩略图宽度。
 *
 * 演进：768（首版，兼顾 620px 卡片 × 2x HiDPI）→ 512（用户 2026-12-07 要求再小）。
 * 依据：画布通常工作在 zoom 0.3~0.6，节点卡片实际显示宽度 78~372px；512 已覆盖
 * 该区间且留有余量，单图像素量降 56%（768² → 512²），位图内存与解码开销同步下降。
 */
export const CANVAS_THUMB_WIDTH = 512

// 图片扩展名判定：URL 形态为 /api/v1/media/file?path=...png（path 是查询值，
// 扩展名后只可能跟 & 或结尾）；gif 除外（可能是动图，服务端也不缩）
const IMAGE_EXT_RE = /\.(png|jpe?g|webp)(&|$)/i
const HAS_W_RE = /[?&]w=\d+/

/**
 * 给 Studio 媒体出口的图片 URL 追加缩略参数。
 * 不改写：非 media/file URL（远程对象地址等）、非图片（视频/音频）、
 * 已带 w 参数的 URL。null/undefined 原样返回。
 */
export function withImageThumb<T extends string | undefined | null>(url: T, w: number = CANVAS_THUMB_WIDTH): T {
  if (!url) return url
  if (!url.includes('/media/file')) return url
  if (!IMAGE_EXT_RE.test(url)) return url
  if (HAS_W_RE.test(url)) return url
  return `${url}&w=${w}` as T
}
