import { memo, useCallback, useMemo, useRef } from 'react'
import { useStore, useViewport, type Node, type ReactFlowState } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'

// 框内边距与标题栏高度（flow 坐标系）
export const FRAME_PAD = 32
export const FRAME_TITLE_H = 40

// 缩小到极小（把 1.7 万 px 宽的大图塞进视口 → zoom≈0.07）时，32 flow px 只有 2px，
// 框看起来像"贴在节点上"，标题徽章也会戳出标题带。渲染期按 1/zoom 抬高内边距，
// 保证视觉留白不小于下列**屏幕像素**值；这是纯渲染期补偿，不进包围盒缓存，
// 所以缩放不会触发重算（见 frameLayout）。
export const FRAME_MIN_PAD_PX = 6
export const FRAME_MIN_TITLE_BAND_PX = 20

// 补偿封顶：MIN_PX / zoom 随 zoom→0 无限放大，相邻分组的框会互相重叠、
// 框线穿过节点卡片。封顶后「框需求上限」= band + pad + FRAME_PAD
// ≤ 100 + 66 + 32 = 198 flow px，小于 AutoLayout 分组图的组间间隙
//（纵向 208 / 横向 220，与 AutoLayout 的 GROUP_PAD/组间间距是一对契约）
// → 任何 zoom 下分组框互不重叠。
export const FRAME_COMPENSATION_TITLE_CAP = 100
export const FRAME_COMPENSATION_PAD_CAP = 66

// 既无实测尺寸也无声明尺寸时的估算口径：
// 与 AutoLayout.nodeSize 完全一致（ui 配置占位），避免「框按 220×100 估、
// 节点按 ui 配置渲染」的口径差——旧实现里 FALLBACK 远小于真实节点，
// 首帧/重排窗口内框会明显小于节点。
const ESTIMATE_W = 220
const ESTIMATE_H = 100
const WIDGET_PAD_X = 28
const WIDGET_PAD_Y = 24

const VIEWPORT_ORIGIN: readonly [number, number] = [0, 0]

// 分组配色板（暗色画布）：多分组按序轮换，颜色与节点强调色同族
const PALETTE = [
  { main: '168, 85, 247' }, // 紫
  { main: '34, 211, 238' }, // 青
  { main: '52, 211, 153' }, // 绿
  { main: '251, 191, 36' }, // 琥珀
  { main: '251, 113, 133' }, // 玫红
]

export interface GroupFrame {
  id: string
  title: string
  /** 分组主色（"r, g, b" 形式，供 rgba() 拼接） */
  color: string
  /** flow 坐标系的包围盒（含内边距与标题带） */
  x: number
  y: number
  w: number
  h: number
}

/** 节点在 flow 坐标系里的矩形（左上角 + 宽高） */
export interface GroupNodeRect {
  id: string
  x: number
  y: number
  w: number
  h: number
  /** 隐藏节点不渲染，也不应撑大分组框 */
  hidden: boolean
}

interface UiSize {
  width?: number
  height?: number
}

/** ui 配置估算尺寸：口径与 AutoLayout.nodeSize 保持一致 */
function estimateSize(node: Node): { w: number; h: number } {
  const ui = (node.data as { ui?: UiSize } | undefined)?.ui
  if (!ui) return { w: ESTIMATE_W, h: ESTIMATE_H }
  return {
    w: Math.max(ESTIMATE_W, (ui.width || 260) + WIDGET_PAD_X),
    h: ESTIMATE_H + (ui.height || 120) + WIDGET_PAD_Y,
  }
}

/**
 * 节点实测矩形（与 xyflow 的 nodeToRect 同口径）：
 * 尺寸 `measured → width/height → initialWidth/initialHeight → ui 估算`，
 * 位置优先取内部节点的 `internals.positionAbsolute`（父节点偏移与 origin 已在其中
 * 结算），用户节点按 `origin` 自行折算（origin 默认为左上角 [0,0]）。
 *
 * 为什么不用 `node.measured` 单一口径：画布上节点可能带 `width/initialWidth`
 * （声明尺寸）而没有 measured；而 `origin=[0.5,0.5]` 的节点 position 指向中心点，
 * 直接当左上角用会让包围盒整体偏半个节点。
 */
export function nodeRectOf(node: Node): GroupNodeRect {
  const measured = node.measured
  const declaredW = measured?.width ?? node.width ?? node.initialWidth
  const declaredH = measured?.height ?? node.height ?? node.initialHeight
  const estimate = estimateSize(node)
  const w = declaredW && declaredW > 0 ? declaredW : estimate.w
  const h = declaredH && declaredH > 0 ? declaredH : estimate.h

  const internals = (node as unknown as { internals?: { positionAbsolute?: { x: number; y: number } } })
    .internals
  const absolute = internals?.positionAbsolute
  const origin = node.origin ?? VIEWPORT_ORIGIN
  return {
    id: node.id,
    x: absolute ? absolute.x : node.position.x - origin[0] * w,
    y: absolute ? absolute.y : node.position.y - origin[1] * h,
    w,
    h,
    hidden: node.hidden === true,
  }
}

/**
 * 收集节点矩形表，**内容未变时复用上一份数组引用**。
 *
 * 这是「不重复计算」的闸门：useStore 的 selector 在每次 store 通知（含 pan/zoom
 * 每帧、拖拽每帧）都会跑一遍本函数，内容未变时返回同一个数组 → `useMemo` 命中
 * → 不做 bbox 重算、不重渲染框（perf P-7 的收益保留）。
 */
export function syncNodeRects<V extends Node>(
  prev: readonly GroupNodeRect[] | null,
  nodes: readonly V[],
): readonly GroupNodeRect[] {
  const next: GroupNodeRect[] = []
  let unchanged = prev !== null && prev.length === nodes.length
  for (let i = 0; i < nodes.length; i += 1) {
    const r = nodeRectOf(nodes[i])
    next.push(r)
    if (unchanged) {
      const p = prev![i]
      if (
        p.id !== r.id ||
        p.x !== r.x ||
        p.y !== r.y ||
        p.w !== r.w ||
        p.h !== r.h ||
        p.hidden !== r.hidden
      ) {
        unchanged = false
      }
    }
  }
  return unchanged ? prev! : next
}

/** 节点矩形表 → 各分组包围盒 */
export function computeGroupFrames(
  rects: readonly GroupNodeRect[],
  groups: ParsedGroup[],
): GroupFrame[] {
  if (groups.length === 0) return []
  const groupIndexByNode = new Map<string, number>()
  groups.forEach((g, idx) => {
    for (const id of g.nodeIds) if (!groupIndexByNode.has(id)) groupIndexByNode.set(id, idx)
  })

  const bounds = groups.map(() => ({
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  }))

  // 单遍 O(N)：与 AutoLayout 同口径——一个节点只归属首个包含它的分组，
  // 重复/嵌套分组的后续出现位置忽略
  for (const r of rects) {
    if (r.hidden) continue
    const idx = groupIndexByNode.get(r.id)
    if (idx === undefined) continue
    const b = bounds[idx]
    if (r.x < b.minX) b.minX = r.x
    if (r.y < b.minY) b.minY = r.y
    if (r.x + r.w > b.maxX) b.maxX = r.x + r.w
    if (r.y + r.h > b.maxY) b.maxY = r.y + r.h
  }

  const frames: GroupFrame[] = []
  groups.forEach((g, idx) => {
    const b = bounds[idx]
    if (!Number.isFinite(b.minX) || !Number.isFinite(b.minY)) return
    frames.push({
      id: g.id,
      title: g.title,
      color: PALETTE[idx % PALETTE.length].main,
      x: b.minX - FRAME_PAD,
      y: b.minY - FRAME_PAD - FRAME_TITLE_H,
      w: b.maxX - b.minX + FRAME_PAD * 2,
      h: b.maxY - b.minY + FRAME_PAD * 2 + FRAME_TITLE_H,
    })
  })
  return frames
}

export interface FrameLayout {
  /** flow 坐标系的绘制矩形（含屏幕像素下限补偿） */
  left: number
  top: number
  width: number
  height: number
  /** 标题徽章中心点（flow 坐标） */
  titleX: number
  titleY: number
  /** 标题可用最大宽度（flow 坐标） */
  titleMaxWidth: number
}

/**
 * 包围盒 → 实际绘制矩形（flow 坐标）。
 *
 * 缓存里的包围盒只含固定的 FRAME_PAD / FRAME_TITLE_H；这里再按当前 zoom 补足
 * 「屏幕像素下限」——缩到 zoom=0.07 时 32 flow px 仅 2px，靠这一层把视觉留白
 * 抬到 ≥ FRAME_MIN_PAD_PX 屏幕像素；深 zoom（≤0.06/≤0.2）下补偿封顶在
 * FRAME_COMPENSATION_PAD_CAP / FRAME_COMPENSATION_TITLE_CAP，避免 1/zoom
 * 补偿无限放大导致相邻分组框重叠（框需求上限 198 < 组间间隙 208/220）。
 * 补偿只增不减，因此绘制矩形恒 ⊇ 缓存矩形 ⊇ 全部成员节点的实测矩形。
 */
export function frameLayout(f: GroupFrame, zoom: number): FrameLayout {
  const safeZoom = zoom > 0 ? zoom : 1
  const pad = Math.max(FRAME_PAD, Math.min(FRAME_MIN_PAD_PX / safeZoom, FRAME_COMPENSATION_PAD_CAP))
  const band = Math.max(
    FRAME_TITLE_H,
    Math.min(FRAME_MIN_TITLE_BAND_PX / safeZoom, FRAME_COMPENSATION_TITLE_CAP),
  )
  const extraX = pad - FRAME_PAD
  const extraTop = band - FRAME_TITLE_H
  const left = f.x - extraX
  const top = f.y - extraTop
  return {
    left,
    top,
    width: f.w + extraX * 2,
    height: f.h + extraTop + extraX,
    titleX: left + pad,
    titleY: top + band / 2,
    titleMaxWidth: Math.max(f.w + extraX * 2 - pad * 2, 0),
  }
}

/**
 * flowchart subgraph 分组的背景框覆盖层。
 *
 * 不渲染为 React Flow 节点（避免污染节点数组、干扰增量 diff/自动布局），
 * 而是按成员节点的实时矩形计算包围盒，画在半透明覆盖层上：
 * - 节点矩形直接取自 xyflow **内部 nodeLookup**（`node.measured` 与
 *   `internals.positionAbsolute`）：这是 ResizeObserver 实测到的同一份真值，
 *   比受控节点数组（要等 onNodesChange 回灌）早一帧以上，实测尺寸重排 /
 *   一键展开收缩后框不再滞后于节点（旧实现读受控 nodes，实测到 200ms 的错位窗口，
 *   框明显包不住节点）；
 * - 内容未变时复用上一份矩形表（syncNodeRects），pan/zoom 每帧只做一次 O(N)
 *   只读比较，不重算 bbox、不重渲染框（perf P-7 的收益保留）；
 * - 框坐标是 flow 坐标系：平移/缩放只走 transform，不改包围盒（缩放仅做
 *   屏幕像素下限补偿，见 frameLayout）；
 * - 框体层 z-index 低于 .react-flow__renderer（4），框位于节点与边之下、背景之上；
 * - 标题层独立 z-index 5（高于节点渲染层），缩小时标题不被节点遮盖，
 *   且通过 maxWidth + ellipsis 约束在框宽以内；
 * - pointer-events: none，不拦截画布任何交互。
 */
const GroupFrames = memo(function GroupFrames({ groups }: { groups: ParsedGroup[] }) {
  const { x: vx, y: vy, zoom } = useViewport()

  // 矩形缓存：selector 每次 store 通知都会跑，内容一致时返回同一引用
  const rectsRef = useRef<readonly GroupNodeRect[] | null>(null)
  const selectRects = useCallback((state: ReactFlowState): readonly GroupNodeRect[] => {
    const nodes = Array.from(state.nodeLookup.values())
    const stable = syncNodeRects(rectsRef.current, nodes)
    rectsRef.current = stable
    return stable
  }, [])
  const rects = useStore(selectRects, Object.is)

  const frames = useMemo(
    () => (groups.length > 0 && rects.length > 0 ? computeGroupFrames(rects, groups) : []),
    [rects, groups],
  )

  if (frames.length === 0) return null

  return (
    <>
      {/* 框体层：低于 .react-flow__renderer(4)，在节点/边之下、背景之上 */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 2,
        }}
      >
        {frames.map((f) => {
          const l = frameLayout(f, zoom)
          return (
            <div
              key={f.id}
              style={{
                position: 'absolute',
                transform: `translate(${l.left * zoom + vx}px, ${l.top * zoom + vy}px)`,
                width: l.width * zoom,
                height: l.height * zoom,
                // 分组框边框加粗（用户要求「各种线条都加粗」）：1px → 2.5px，
                // 不透明度 0.35 → 0.55，缩小时也看得出分组边界
                border: `2.5px solid rgba(${f.color}, 0.55)`,
                borderRadius: 14,
                // 柔和的底色 + 顶部渐亮，暗色画布上不抢节点风头
                background: `linear-gradient(180deg, rgba(${f.color}, 0.14) 0%, rgba(${f.color}, 0.07) 100%)`,
                boxShadow: `inset 0 1px 0 rgba(255,255,255,0.04), 0 0 24px rgba(${f.color}, 0.06)`,
              }}
            />
          )
        })}
      </div>

      {/* 标题层：高于节点渲染层(4)，缩小时标题不被节点遮盖 */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 5,
        }}
      >
        {frames.map((f) => {
          const l = frameLayout(f, zoom)
          return (
            <span
              key={f.id}
              style={{
                position: 'absolute',
                transform: `translate(${l.titleX * zoom + vx}px, ${l.titleY * zoom + vy}px) translateY(-50%)`,
                padding: `${2 * zoom}px ${10 * zoom}px`,
                // 字号随缩放变化并钳制在 [10, 14]px，缩小时仍可读、放大时不臃肿
                fontSize: Math.min(Math.max(12 * zoom, 10), 14),
                lineHeight: 1.4,
                // 约束在框宽以内（减去左右留白），超长省略号截断
                maxWidth: Math.max(l.titleMaxWidth * zoom, 0),
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                color: `rgba(${f.color}, 0.95)`,
                // 底色走主题变量：浅色画布上不再是悬浮深黑块（与节点卡片同底）
                background: 'var(--node-surface)',
                border: `2px solid rgba(${f.color}, 0.6)`,
                borderRadius: 999,
                whiteSpace: 'nowrap',
                userSelect: 'none',
                letterSpacing: '0.02em',
              }}
            >
              {f.title}
            </span>
          )
        })}
      </div>
    </>
  )
})

export default GroupFrames
