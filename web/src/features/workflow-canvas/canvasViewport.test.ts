// @ts-nocheck — 视口取景计算（E2E round3）：minZoom 夹住 fitView 导致大图节点被挤出视口。
//
// 事故现场：46 节点 / 9 分组的图降级成估算布局后内容约 16970×6309，minZoom=0.1
// 时 1440px 视口只能容纳约 14400px，初始 25/48 节点在视口外；收缩所有节点后
// 仍有 2 个节点贴在边缘外。
//
// 约定：
// ① minZoom 足够小（0.02），16970px 宽的内容在常规视口下所需 zoom ≈ 0.07 > minZoom
//    → 不会被夹，全部节点可进视口；
// ② viewportForContent 的 zoom 必须在 [minZoom, maxZoom] 内 clamp，并且居中；
// ③ 多选键位同时接受 Shift 与 Control（Linux 上 xyflow 默认只有 Control）。
import { describe, expect, it } from 'vitest'
import {
  CANVAS_FIT_PADDING,
  CANVAS_FIT_PADDING_MOBILE,
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  MULTI_SELECTION_KEY_CODES,
  canvasFitPadding,
  requiredFitZoom,
  viewportForContent,
} from './canvasViewport'

const CONTENT_16970 = { x: 0, y: 0, width: 16970, height: 6309 }
const DESKTOP_VIEWPORT = { width: 1440, height: 800 }

/** 把内容坐标映射到屏幕坐标（与 xyflow 的 transform 语义一致） */
function toScreen(point: { x: number; y: number }, viewport: { x: number; y: number; zoom: number }) {
  return { x: point.x * viewport.zoom + viewport.x, y: point.y * viewport.zoom + viewport.y }
}

describe('minZoom 与大图取景', () => {
  it('minZoom 足够小：16970px 宽的内容完整入视口所需 zoom 远大于 minZoom（不会被夹）', () => {
    const required = requiredFitZoom(CONTENT_16970, DESKTOP_VIEWPORT, CANVAS_FIT_PADDING)
    expect(required).not.toBeNull()
    // ≈ 1440 / (16970 * 1.08) ≈ 0.0786
    expect(required!).toBeGreaterThan(CANVAS_MIN_ZOOM * 2)
    expect(required!).toBeLessThan(0.1)

    const viewport = viewportForContent(CONTENT_16970, DESKTOP_VIEWPORT, {
      padding: CANVAS_FIT_PADDING,
      minZoom: CANVAS_MIN_ZOOM,
      maxZoom: CANVAS_MAX_ZOOM,
    })
    expect(viewport).not.toBeNull()
    expect(viewport!.zoom, 'zoom 不应被 minZoom 夹紧（夹紧就会把边缘节点留在视口外）').toBeCloseTo(
      required!,
      10,
    )
  })

  it('大图的四个角都落在视口内（留出 padding 边距）', () => {
    const viewport = viewportForContent(CONTENT_16970, DESKTOP_VIEWPORT, {
      padding: CANVAS_FIT_PADDING,
      minZoom: CANVAS_MIN_ZOOM,
      maxZoom: CANVAS_MAX_ZOOM,
    })!
    const corners = [
      { x: CONTENT_16970.x, y: CONTENT_16970.y },
      { x: CONTENT_16970.x + CONTENT_16970.width, y: CONTENT_16970.y },
      { x: CONTENT_16970.x, y: CONTENT_16970.y + CONTENT_16970.height },
      {
        x: CONTENT_16970.x + CONTENT_16970.width,
        y: CONTENT_16970.y + CONTENT_16970.height,
      },
    ]
    for (const corner of corners) {
      const p = toScreen(corner, viewport)
      expect(p.x).toBeGreaterThanOrEqual(-0.001)
      expect(p.x).toBeLessThanOrEqual(DESKTOP_VIEWPORT.width + 0.001)
      expect(p.y).toBeGreaterThanOrEqual(-0.001)
      expect(p.y).toBeLessThanOrEqual(DESKTOP_VIEWPORT.height + 0.001)
    }

    // 内容在视口中居中
    const center = toScreen(
      { x: CONTENT_16970.x + CONTENT_16970.width / 2, y: CONTENT_16970.y + CONTENT_16970.height / 2 },
      viewport,
    )
    expect(center.x).toBeCloseTo(DESKTOP_VIEWPORT.width / 2, 6)
    expect(center.y).toBeCloseTo(DESKTOP_VIEWPORT.height / 2, 6)
  })

  it('手机视口（390×780）上 16970px 内容同样完整入视口', () => {
    const viewport = viewportForContent(CONTENT_16970, { width: 390, height: 780 }, {
      padding: CANVAS_FIT_PADDING_MOBILE,
      minZoom: CANVAS_MIN_ZOOM,
      maxZoom: CANVAS_MAX_ZOOM,
    })!
    expect(viewport.zoom).toBeGreaterThan(CANVAS_MIN_ZOOM)
    const bottomRight = toScreen(
      { x: CONTENT_16970.width, y: CONTENT_16970.height },
      viewport,
    )
    expect(bottomRight.x).toBeLessThanOrEqual(390 + 0.001)
    expect(bottomRight.y).toBeLessThanOrEqual(780 + 0.001)
  })
})

describe('viewportForContent 的 clamp 与退化输入', () => {
  it('内容大到超过 minZoom 能容纳的极限时，zoom 夹到 minZoom（不再无限缩小）', () => {
    const huge = { x: 0, y: 0, width: 2_000_000, height: 1_000_000 }
    const viewport = viewportForContent(huge, DESKTOP_VIEWPORT)!
    expect(viewport.zoom).toBe(CANVAS_MIN_ZOOM)
  })

  it('内容很小时 zoom 夹到 maxZoom（不会为了铺满而过度放大）', () => {
    const tiny = { x: 0, y: 0, width: 100, height: 80 }
    const viewport = viewportForContent(tiny, DESKTOP_VIEWPORT)!
    expect(viewport.zoom).toBe(CANVAS_MAX_ZOOM)
  })

  it('偏移的包围盒同样能正确居中（负坐标不丢）', () => {
    const offset = { x: -5000, y: -3000, width: 1000, height: 600 }
    const viewport = viewportForContent(offset, DESKTOP_VIEWPORT)!
    const center = toScreen({ x: -4500, y: -2700 }, viewport)
    expect(center.x).toBeCloseTo(DESKTOP_VIEWPORT.width / 2, 6)
    expect(center.y).toBeCloseTo(DESKTOP_VIEWPORT.height / 2, 6)
  })

  it('包围盒或视口尺寸无效时返回 null（调用方退回 fitView）', () => {
    expect(viewportForContent({ x: 0, y: 0, width: 0, height: 0 }, DESKTOP_VIEWPORT)).toBeNull()
    expect(viewportForContent(CONTENT_16970, { width: 0, height: 0 })).toBeNull()
    expect(requiredFitZoom({ x: 0, y: 0, width: 0, height: 10 }, DESKTOP_VIEWPORT)).toBeNull()
    expect(requiredFitZoom(CONTENT_16970, { width: 10, height: 0 })).toBeNull()
  })
})

describe('取景边距与多选键位配置', () => {
  it('桌面 8% / 移动端 5% 的取景边距', () => {
    expect(canvasFitPadding(false)).toBe(CANVAS_FIT_PADDING)
    expect(canvasFitPadding(true)).toBe(CANVAS_FIT_PADDING_MOBILE)
  })

  it('多选键同时接受 Shift 与 Control（Linux 上默认只有 Control）', () => {
    const keys = [...MULTI_SELECTION_KEY_CODES]
    expect(keys).toContain('Shift')
    expect(keys).toContain('Control')
  })
})
