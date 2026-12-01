/**
 * 画布视口参数与取景计算。
 *
 * 事故背景（E2E round3）：46 节点 / 9 分组的图降级成估算布局后内容宽度约
 * 16970px，而画布 `minZoom` 是 0.1 —— 1440px 宽的视口在 zoom=0.1 下只能装下
 * 约 14400px，fitView 被 minZoom 夹住，初始就有 25/48 节点在视口外；点「一键
 * 收缩所有节点」后仍有 2 个节点被挤在边缘外。
 *
 * 这里把「能装下多宽的图」变成显式计算：
 * - `CANVAS_MIN_ZOOM` 取 0.02（1440px 视口 ≈ 5.7 万 px 宽内容，远超任何实际流水线）；
 * - `viewportForContent()` 自行按包围盒算 zoom 并在 [minZoom, maxZoom] 内 clamp，
 *   再居中，避免 fitView 内部被 minZoom 夹紧后仍把边缘节点留在视口外。
 */

/** 画布最小缩放：0.02 下 1440px 宽视口可容纳约 5.7 万 px 宽的内容 */
export const CANVAS_MIN_ZOOM = 0.02
/** 画布最大缩放 */
export const CANVAS_MAX_ZOOM = 2

/** fitView 边距（视口比例）：桌面 8% / 移动端 5% */
export const CANVAS_FIT_PADDING = 0.08
export const CANVAS_FIT_PADDING_MOBILE = 0.05

/**
 * 多选键位：xyflow 默认在 Linux/Windows 上只认 Control（Shift 是框选键，
 * 而本画布 `selectionOnDrag={false}` 意味着 Shift 不承担框选职责），
 * E2E 用 Shift+点击 只能选中 1 个节点。这里显式同时接受 Shift / Control / Meta，
 * 让「Shift 也能多选」在三个平台一致。
 *
 * 取舍：Shift 在本画布上不会与框选冲突（框选需要 selectionOnDrag=true），
 * 所以 Shift 可以安全地复用来做多选点击。
 */
export const MULTI_SELECTION_KEY_CODES = ['Shift', 'Control', 'Meta'] as const

export interface CanvasBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface CanvasViewportSize {
  width: number
  height: number
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface FitViewportOptions {
  /** 边距（视口比例），默认 CANVAS_FIT_PADDING */
  padding?: number
  minZoom?: number
  maxZoom?: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** 移动端/桌面端的取景边距 */
export function canvasFitPadding(isMobile: boolean): number {
  return isMobile ? CANVAS_FIT_PADDING_MOBILE : CANVAS_FIT_PADDING
}

/**
 * 内容完整落入视口所需的缩放（未 clamp）。
 *
 * 与 xyflow `getViewportForBounds` 同一口径：`padding` 是视口比例，
 * 即内容按 `1 + padding` 放大后再缩放到视口（8% 边距 = 两侧各 4%）。
 */
export function requiredFitZoom(
  bounds: CanvasBounds,
  viewport: CanvasViewportSize,
  padding: number = CANVAS_FIT_PADDING,
): number | null {
  if (!(bounds.width > 0) || !(bounds.height > 0)) return null
  if (!(viewport.width > 0) || !(viewport.height > 0)) return null
  const pad = clamp(padding, 0, 0.5)
  const factor = 1 + pad
  return Math.min(viewport.width / (bounds.width * factor), viewport.height / (bounds.height * factor))
}

/**
 * 计算把内容完整放进视口的 viewport（zoom 已 clamp + 居中）。
 *
 * 返回 null 表示信息不足（包围盒/视口尺寸无效），调用方应退回 `fitView`。
 * 注意：zoom 被 clamp 到 `minZoom` 说明内容比「能装下的极限」还大——此时边缘
 * 仍会有节点在视口外，所以 `CANVAS_MIN_ZOOM` 必须足够小（见文件头注释）。
 */
export function viewportForContent(
  bounds: CanvasBounds,
  viewport: CanvasViewportSize,
  options: FitViewportOptions = {},
): CanvasViewport | null {
  const { padding = CANVAS_FIT_PADDING, minZoom = CANVAS_MIN_ZOOM, maxZoom = CANVAS_MAX_ZOOM } = options
  const zoom = requiredFitZoom(bounds, viewport, padding)
  if (zoom === null) return null
  const clamped = clamp(zoom, minZoom, maxZoom)
  return {
    x: viewport.width / 2 - (bounds.x + bounds.width / 2) * clamped,
    y: viewport.height / 2 - (bounds.y + bounds.height / 2) * clamped,
    zoom: clamped,
  }
}
