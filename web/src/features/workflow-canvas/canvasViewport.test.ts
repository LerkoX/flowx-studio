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
  RELAYOUT_REFIT_USER_GRACE_MS,
  boundsSizeDeltaRatio,
  canvasFitPadding,
  nodesOutsideRatio,
  requiredFitZoom,
  shouldRefitAfterRelayout,
  viewportForContent,
  visibleWorldRect,
  type NodeWorldRect,
  type RelayoutRefitInput,
  nodeIntersectsViewport,
  CANVAS_OFFSCREEN_PAD,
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

describe('重排后自动取景的决策（perf P-C1）', () => {
  // P-C1 事故形状：59 节点重排后包围盒 4102→13000 高，zoom 没跟随，44/59 节点出视口
  const PREV = { x: 0, y: 0, width: 4000, height: 4100 }
  const NEXT = { x: 0, y: 0, width: 5000, height: 13000 }
  const NOW = 1_000_000

  /** 构造“内容在视口外”的场景：zoom 固定、可见窗口只盖住左上角 */
  function outsideInput(overrides: Partial<RelayoutRefitInput> = {}): RelayoutRefitInput {
    const zoom = 0.2
    const nodeRects: NodeWorldRect[] = Array.from({ length: 59 }, (_, i) => ({
      x: 200 + (i % 10) * 500,
      y: 200 + Math.floor(i / 10) * 900,
      width: 300,
      height: 400,
    }))
    return {
      prevBounds: PREV,
      nextBounds: NEXT,
      nodeRects,
      viewport: { x: -80, y: -80, zoom },
      viewportSize: { width: 1440, height: 800 },
      lastUserMoveAt: null,
      now: NOW,
      ...overrides,
    }
  }

  it('① 未手动操作：尺寸变化超阈值 → 取景', () => {
    const d = shouldRefitAfterRelayout(outsideInput())
    expect(d.refit).toBe(true)
    expect(d.reason).toBe('size-delta')
  })

  it('① 已手动操作且在宽限期内 → 不取景（不抢视角），超过宽限期 → 允许取景', () => {
    const recent = outsideInput({ lastUserMoveAt: NOW - 1_000 })
    expect(shouldRefitAfterRelayout(recent)).toEqual({ refit: false, reason: null })

    const stale = outsideInput({ lastUserMoveAt: NOW - (RELAYOUT_REFIT_USER_GRACE_MS + 1) })
    const d = shouldRefitAfterRelayout(stale)
    expect(d.refit).toBe(true)
    expect(d.reason).toBe('size-delta')
  })

  it('① 尺寸变化未超阈值但视口外节点超比例 → 取景（nodes-outside）', () => {
    // 内容尺寸几乎没变，但视口只盖住左上角：54/59 个节点中心在视口外
    const input = outsideInput({
      prevBounds: { x: 0, y: 0, width: 5000, height: 8000 },
      nextBounds: { x: 0, y: 0, width: 5000, height: 8000 },
    })
    const d = shouldRefitAfterRelayout(input)
    expect(d.refit).toBe(true)
    expect(d.reason).toBe('nodes-outside')
  })

  it('① 尺寸变化小且全部节点在视口内 → 不取景', () => {
    // zoom 0.2 + viewport(-80,-80) → 可见世界区 x∈[400,7600], y∈[400,4400]：
    // 节点全部排在可见区内
    const input = outsideInput({
      prevBounds: { x: 400, y: 400, width: 6000, height: 2000 },
      nextBounds: { x: 400, y: 400, width: 6000, height: 2000 },
      nodeRects: Array.from({ length: 20 }, (_, i) => ({
        x: 500 + (i % 10) * 600,
        y: 500 + Math.floor(i / 10) * 900,
        width: 300,
        height: 400,
      })),
    })
    expect(shouldRefitAfterRelayout(input)).toEqual({ refit: false, reason: null })
  })

  it('① 阈值可配置：自定义 sizeDeltaThreshold/outsideRatioThreshold 生效', () => {
    // 实际变化率 ≈ max(500/4000, 8900/4100) ≈ 2.17；阈值 3 → 不触发 size-delta
    const strict = outsideInput({ sizeDeltaThreshold: 3 })
    expect(shouldRefitAfterRelayout(strict).reason).toBe('nodes-outside')

    // 关掉视口外判定 + 放大尺寸阈值 → 完全不触发
    const off = outsideInput({ sizeDeltaThreshold: 3, outsideRatioThreshold: 1.1 })
    expect(shouldRefitAfterRelayout(off)).toEqual({ refit: false, reason: null })
  })

  it('辅助函数：尺寸变化率 / 可见世界矩形 / 视口外占比', () => {
    // 变化率以基准为分母（非对称）：4102→13000 高的实测事故 ≈ 2.17，反向 ≈ 0.68
    expect(boundsSizeDeltaRatio(PREV, NEXT)).toBeCloseTo(8900 / 4100, 6)
    expect(boundsSizeDeltaRatio(NEXT, PREV)).toBeCloseTo(8900 / 13000, 6)
    // 平移不影响尺寸变化率
    expect(boundsSizeDeltaRatio(PREV, { ...NEXT, x: 999, y: 999 })).toBe(boundsSizeDeltaRatio(PREV, NEXT))
    // 无效包围盒 → Infinity（宁可多取景）
    expect(boundsSizeDeltaRatio({ ...PREV, width: 0 }, NEXT)).toBe(Infinity)

    const visible = visibleWorldRect({ x: -100, y: -200, zoom: 0.5 }, { width: 1000, height: 800 })!
    expect(visible).toEqual({ x: 200, y: 400, width: 2000, height: 1600 })
    expect(visibleWorldRect({ x: 0, y: 0, zoom: 0 }, { width: 1000, height: 800 })).toBeNull()

    const visibleRect = visibleWorldRect({ x: 0, y: 0, zoom: 1 }, { width: 1000, height: 800 })
    const rects = [
      { x: 100, y: 100, width: 50, height: 50 }, // 中心在内
      { x: 900, y: 100, width: 300, height: 50 }, // 部分出界，中心在外 → 算出界
      { x: -1500, y: 0, width: 100, height: 100 }, // 完全在外
    ]
    expect(nodesOutsideRatio(rects, visibleRect)).toBeCloseTo(2 / 3, 6)
    expect(nodesOutsideRatio(rects, null)).toBe(0)
    expect(nodesOutsideRatio([], visibleRect)).toBe(0)
  })
})

describe('nextLowZoomState（低缩放 LOD 迟滞）', () => {
  it('进入阈值以下才开启，退出阈值以上才关闭，区间内保持原状态', async () => {
    const { nextLowZoomState, CANVAS_LOD_ENTER_ZOOM, CANVAS_LOD_EXIT_ZOOM } = await import('./canvasViewport')
    // 非低缩放出发：低于进入阈值才进入
    expect(nextLowZoomState(CANVAS_LOD_ENTER_ZOOM - 0.01, false)).toBe(true)
    expect(nextLowZoomState(CANVAS_LOD_ENTER_ZOOM, false)).toBe(false)
    expect(nextLowZoomState(CANVAS_LOD_ENTER_ZOOM + 0.01, false)).toBe(false)
    // 迟滞区间（进入阈值~退出阈值）：保持上一状态
    const mid = (CANVAS_LOD_ENTER_ZOOM + CANVAS_LOD_EXIT_ZOOM) / 2
    expect(nextLowZoomState(mid, false)).toBe(false)
    expect(nextLowZoomState(mid, true)).toBe(true)
    // 已进入低缩放：高于退出阈值才恢复
    expect(nextLowZoomState(CANVAS_LOD_EXIT_ZOOM - 0.01, true)).toBe(true)
    expect(nextLowZoomState(CANVAS_LOD_EXIT_ZOOM, true)).toBe(false)
  })
})

describe('nodeIntersectsViewport（视口外节点裁剪，perf P-VP）', () => {
  const visible = { x: 0, y: 0, width: 1000, height: 800 }

  it('完全在视口内的节点命中', () => {
    expect(nodeIntersectsViewport({ x: 100, y: 100, width: 300, height: 400 }, visible)).toBe(true)
  })

  it('远离视口（超出外扩）的节点不命中', () => {
    expect(
      nodeIntersectsViewport(
        { x: visible.width + CANVAS_OFFSCREEN_PAD + 10, y: 0, width: 300, height: 400 },
        visible,
      ),
    ).toBe(false)
    expect(
      nodeIntersectsViewport(
        { x: -CANVAS_OFFSCREEN_PAD - 500, y: 0, width: 300, height: 400 },
        visible,
      ),
    ).toBe(false)
  })

  it('跨越边界但仍有重叠的节点命中（部分可见）', () => {
    expect(
      nodeIntersectsViewport({ x: visible.width - 50, y: 100, width: 300, height: 400 }, visible),
    ).toBe(true)
  })

  it('外扩 padding 让即将进入视口的节点提前渲染', () => {
    const justOutside = { x: visible.width + 100, y: 100, width: 300, height: 400 }
    expect(nodeIntersectsViewport(justOutside, visible, 400)).toBe(true)
    expect(nodeIntersectsViewport(justOutside, visible, 50)).toBe(false)
  })

  it('默认外扩量 CANVAS_OFFSCREEN_PAD = 400', () => {
    expect(CANVAS_OFFSCREEN_PAD).toBe(400)
    expect(
      nodeIntersectsViewport(
        { x: visible.width + CANVAS_OFFSCREEN_PAD - 1, y: 0, width: 10, height: 10 },
        visible,
      ),
    ).toBe(true)
    expect(
      nodeIntersectsViewport(
        { x: visible.width + CANVAS_OFFSCREEN_PAD + 1, y: 0, width: 10, height: 10 },
        visible,
      ),
    ).toBe(false)
  })
})
