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

/**
 * 低缩放 LOD 阈值（perf：大图全图取景的媒体光栅化治理，2026-12-07）。
 * 实测背景：233 节点画布全图取景 zoom≈0.06，610 img / 466 video 同时参与
 * 光栅化（位图内存 ~1.1GB），缩放每帧重合成 → 卡顿。
 *
 * ⚠️ 阈值演进（三次调低 + 一次层级修正，都是教训）：
 * - 0.28/0.34：用户放大到 0.3（节点已 70px 宽）仍看不到内容——迟滞区间卡住；
 * - 0.15/0.20：仍偏高；
 * - 0.09/0.11 + 节点数门槛：又偏高（fit zoom 仅 0.063，略放大就到迟滞区）；
 * - 0.08/0.10（当前）：只比 fit 略大就恢复，同时仍覆盖全图态。
 *
 * ⚠️ 层级修正（关键）：content-visibility 必须加在**整个节点**
 * （.react-flow__node）上，加在 widget 内容上几乎无收益——实测同画布：
 * 基线 62.4ms → 只隐 widget 内容 47.2ms（无改善）→ 隐整个节点 18.9ms。
 * 瓶颈是 233 个节点的**外壳 DOM**（28,976 个元素）在每帧重绘，不是图片本身。
 *
 * 单靠 zoom 有结构性矛盾：397 的 fit zoom 就是 0.063，阈值若要低于 fit
 * 就会让 LOD 在 fit 时失效（优化白做）。因此叠加节点数门槛：
 * 小/中图（< CANVAS_LOD_MIN_NODES）**永不触发 LOD**，用户任何时候都能看到图片。
 */
export const CANVAS_LOD_ENTER_ZOOM = 0.08
export const CANVAS_LOD_EXIT_ZOOM = 0.1

/** 启用 LOD 所需的最小节点数（小图不隐藏内容，避免「放大了却不显示」） */
export const CANVAS_LOD_MIN_NODES = 80

/**
 * 视口外节点裁剪（perf P-VP，2026-12-07）。
 *
 * 实测场景（workflow 397：233 节点 / 324 边 / headless SwiftShader）：
 * 「全览 zoom0.063 → 连点放大 12 档到 0.56」是用户最常遇到的卡顿动作——
 * 这一瞬间 233 个节点的完整内容（195 图 + 9 视频 + 全部表单）同时从
 * LOD 占位块恢复渲染。基线 24.3 fps → 视口外节点 visibility:hidden 后 33.9 fps（+40%）。
 *
 * 为什么是 visibility 而不是 content-visibility：后者必须配 contain-intrinsic-size，
 * 而它参与布局并被 xyflow 的 ResizeObserver 读回 measured，形成**尺寸收缩的反馈回路**。
 * visibility:hidden 保留布局尺寸（measured/fitView 都正确），只跳过绘制。
 *
 * 与 LOD 互补：LOD 管「全览缩小」（所有节点都在视口内，裁剪无收益）；
 * 本机制管「中/大缩放」（大部分节点在视口外）。
 */
export const CANVAS_OFFSCREEN_PAD = 400

/**
 * 节点矩形是否与可见世界矩形相交（4 边各外扩 pad 个 flow 单位）。
 *
 * 外扩让即将进入视口的节点提前渲染，避免平移/缩放时边缘节点"跳出来"。
 * pad 取 400 flow px：zoom 0.4 下约 160 屏幕 px，足够覆盖一两帧的平移距离。
 */
export function nodeIntersectsViewport(
  rect: NodeWorldRect,
  visible: CanvasBounds,
  pad: number = CANVAS_OFFSCREEN_PAD,
): boolean {
  return (
    rect.x + rect.width >= visible.x - pad &&
    rect.x <= visible.x + visible.width + pad &&
    rect.y + rect.height >= visible.y - pad &&
    rect.y <= visible.y + visible.height + pad
  )
}

/** 低缩放 LOD 状态机：迟滞区间内保持上一状态 */
export function nextLowZoomState(zoom: number, wasLow: boolean): boolean {
  return wasLow ? zoom < CANVAS_LOD_EXIT_ZOOM : zoom < CANVAS_LOD_ENTER_ZOOM
}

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

/* ------------------------------------------------------------------------- *
 * 重排后自动取景（perf P-C1）
 *
 * 事故背景（E2E round C / exec 2160 回放）：打开 59 节点 / 10 分组的大图，
 * t≈2.5s 初始 fitView 完成（zoom 0.2052，全部可见）；t≈5s 实测尺寸重排落地，
 * 内容包围盒高度 4102 → 13000，zoom 没有跟随——44/59 个节点被挤出视口，
 * 用户看到「图突然变得巨大、大部分节点不见了」。
 *
 * 决策逻辑（shouldRefitAfterRelayout）收敛在这里做纯函数，画布组件只负责
 * 采集输入（重排前后包围盒、视口参数、用户操作时间戳）与执行取景。
 *
 * 与用户的约定：
 * - 重排落地后，内容尺寸变化超过 RELAYOUT_REFIT_SIZE_DELTA，**或**视口外节点
 *   占比超过 RELAYOUT_REFIT_OUTSIDE_RATIO，才触发取景——小抖动不抢视角；
 * - 用户最近 RELAYOUT_REFIT_USER_GRACE_MS 内手动平移/缩放过 → 不取景
 *   （「我拖到一半被拽回去」比节点暂时在视口外更伤）；超过宽限期后允许再取景；
 * - 连续重排（收缩动画期间 ResizeObserver 连续上报 → 多次重排）由调用方用
 *   RELAYOUT_REFIT_COALESCE_MS 的合并窗口调度，只取景一次。
 * ------------------------------------------------------------------------- */

/** 重排前后内容尺寸相对变化超过该比例（0.25 = 25%）才自动取景 */
export const RELAYOUT_REFIT_SIZE_DELTA = 0.25
/** 重排落地后视口外节点占比超过该比例（0.05 = 5%）就视为「图跑出视野」必须取景 */
export const RELAYOUT_REFIT_OUTSIDE_RATIO = 0.05
/** 用户手动平移/缩放后的宽限期：窗口内绝不自动取景 */
export const RELAYOUT_REFIT_USER_GRACE_MS = 10_000
/** 连续重排的取景合并窗口：窗口内的多次重排落地只触发一次取景 */
export const RELAYOUT_REFIT_COALESCE_MS = 400
/**
 * 程序性视口移动（fitCanvasToContent / 节点定位的 setViewport 动画）的抑制窗口：
 * xyflow 的 onMoveStart 对这些动画同样触发，窗口内不得误记成用户手动操作。
 */
export const PROGRAMMATIC_MOVE_GUARD_MS = 1500

/**
 * 两个包围盒的尺寸相对变化率：宽/高各自比较取最大（平移不影响，只看尺寸）。
 * 任一包围盒无效（宽高非正）时返回 Infinity——信息缺失时宁可多取景。
 */
export function boundsSizeDeltaRatio(prev: CanvasBounds, next: CanvasBounds): number {
  if (!(prev.width > 0) || !(prev.height > 0)) return Infinity
  if (!(next.width > 0) || !(next.height > 0)) return Infinity
  const dw = Math.abs(next.width - prev.width) / prev.width
  const dh = Math.abs(next.height - prev.height) / prev.height
  return Math.max(dw, dh)
}

/**
 * 视口当前能看到的**世界坐标**矩形（zoom/平移反推）。
 * zoom 非正（初始化前/异常态）时返回 null——调用方跳过视口外判定。
 */
export function visibleWorldRect(
  viewport: CanvasViewport,
  size: CanvasViewportSize,
): CanvasBounds | null {
  if (!(viewport.zoom > 0)) return null
  if (!(size.width > 0) || !(size.height > 0)) return null
  return {
    x: -viewport.x / viewport.zoom,
    y: -viewport.y / viewport.zoom,
    width: size.width / viewport.zoom,
    height: size.height / viewport.zoom,
  }
}

/** 节点矩形（世界坐标）：位置 + 实测尺寸（未测量时 null，跳过该节点） */
export interface NodeWorldRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 中心点落在可见矩形之外的节点占比（部分出界不算——用户仍能看到它）。
 * 无可见矩形（zoom 未初始化）或无节点时返回 0（不触发视口外取景）。
 */
export function nodesOutsideRatio(
  rects: NodeWorldRect[],
  visible: CanvasBounds | null,
): number {
  if (!visible || rects.length === 0) return 0
  let outside = 0
  for (const r of rects) {
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    if (
      cx < visible.x ||
      cx > visible.x + visible.width ||
      cy < visible.y ||
      cy > visible.y + visible.height
    ) {
      outside += 1
    }
  }
  return outside / rects.length
}

export interface RelayoutRefitInput {
  /** 重排落地**前**的内容包围盒（旧位置 + 当前实测尺寸） */
  prevBounds: CanvasBounds
  /** 重排落地**后**的内容包围盒（新位置 + 实测尺寸） */
  nextBounds: CanvasBounds
  /** 重排落地后的全部节点矩形（世界坐标，用于视口外占比） */
  nodeRects: NodeWorldRect[]
  /** 当前视口（xyflow transform）与画布像素尺寸 */
  viewport: CanvasViewport
  viewportSize: CanvasViewportSize
  /** 用户最近一次手动平移/缩放的时刻；null = 从未操作 */
  lastUserMoveAt: number | null
  now: number
  /** 覆盖默认阈值（测试/调用方可调） */
  sizeDeltaThreshold?: number
  outsideRatioThreshold?: number
  userGraceMs?: number
}

export interface RelayoutRefitDecision {
  refit: boolean
  reason: 'size-delta' | 'nodes-outside' | null
}

/**
 * 重排落地后是否应该自动取景（纯决策，不做任何视口写入）。
 *
 * 触发条件（满足其一）+ 用户不在宽限期内：
 * - 内容尺寸变化超过 sizeDeltaThreshold（默认 25%）；
 * - 视口外节点占比超过 outsideRatioThreshold（默认 5%）。
 */
export function shouldRefitAfterRelayout(input: RelayoutRefitInput): RelayoutRefitDecision {
  const {
    prevBounds,
    nextBounds,
    nodeRects,
    viewport,
    viewportSize,
    lastUserMoveAt,
    now,
    sizeDeltaThreshold = RELAYOUT_REFIT_SIZE_DELTA,
    outsideRatioThreshold = RELAYOUT_REFIT_OUTSIDE_RATIO,
    userGraceMs = RELAYOUT_REFIT_USER_GRACE_MS,
  } = input

  // 用户宽限期优先：窗口内手动操作过 → 绝不抢视角
  if (lastUserMoveAt !== null && now - lastUserMoveAt < userGraceMs) {
    return { refit: false, reason: null }
  }

  const delta = boundsSizeDeltaRatio(prevBounds, nextBounds)
  if (delta > sizeDeltaThreshold) return { refit: true, reason: 'size-delta' }

  const outside = nodesOutsideRatio(nodeRects, visibleWorldRect(viewport, viewportSize))
  if (outside > outsideRatioThreshold) return { refit: true, reason: 'nodes-outside' }
  return { refit: false, reason: null }
}
