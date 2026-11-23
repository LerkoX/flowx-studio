import { useEffect, useRef, useState } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'
import { cn } from '@/utils/cn'

/**
 * 流水线结构缩略图：只读、无交互。
 *
 * 与画布同一份解析 + 布局链（parseWorkflowGraph → mermaid → ELK autoLayout），
 * 保证缩略图的节点排布与画布完全一致；唯一差别是节点尺寸走「收缩态」
 * （nodeSizeOverride），且分组（flowchart subgraph）渲染为画布同款背景框。
 *
 * mermaid / elk 均为动态导入（画布 chunk），展开缩略图时才加载，不进列表页首屏 bundle。
 */

// 缩略图节点尺寸（收缩态卡片）与分组框内边距
const NODE_W = 210
const NODE_H = 60
const GROUP_PAD_SIDE = 16
const GROUP_PAD_TOP = 30
const THUMB_PAD = 14

const TERMINAL_START = '__start__'
const TERMINAL_END = '__end__'

// 分组配色板：与画布 GroupFrames 同族
const PALETTE = [
  '168, 85, 247', // 紫
  '34, 211, 238', // 青
  '52, 211, 153', // 绿
  '251, 191, 36', // 琥珀
  '251, 113, 133', // 玫红
]

interface ThumbNode {
  id: string
  label: string
  x: number
  y: number
  terminal: boolean
}

interface ThumbEdge {
  id: string
  x1: number
  y1: number
  x2: number
  y2: number
}

interface ThumbGroup {
  id: string
  title: string
  color: string
  x: number
  y: number
  w: number
  h: number
}

interface ThumbGraph {
  nodes: ThumbNode[]
  edges: ThumbEdge[]
  groups: ThumbGroup[]
  viewBox: string
}

// 布局结果缓存：列表滚动/重渲染会反复挂载卡片，避免重复解析与 ELK 布局
const cache = new Map<string, Promise<ThumbGraph | null>>()
const CACHE_LIMIT = 100

async function buildThumbGraph(yamlConfig: string): Promise<ThumbGraph | null> {
  const [{ parseWorkflowGraph }, { autoLayout }] = await Promise.all([
    import('@/utils/mermaidParser'),
    import('@/features/workflow-canvas/AutoLayout'),
  ])

  const parsed = await parseWorkflowGraph(yamlConfig)
  if (parsed.nodes.length === 0) return null

  // 画布 direction 默认 LR（画布里 direction 存于节点 data，缩略图无从得知；
  // LR 与画布默认一致，足够接近）
  const nodes: Node[] = parsed.nodes.map((n) => ({
    id: n.id,
    position: { x: 0, y: 0 },
    data: { label: n.label },
  }))
  const edges: Edge[] = parsed.edges.map((e, i) => ({
    id: `e${i}`,
    source: e.source,
    target: e.target,
  }))

  const { nodes: layouted } = await autoLayout(nodes, edges, {
    direction: 'LR',
    groups: parsed.groups as ParsedGroup[] | undefined,
    nodeSizeOverride: { width: NODE_W, height: NODE_H },
  })

  const posOf = new Map(layouted.map((n) => [n.id, n.position]))
  const thumbNodes: ThumbNode[] = parsed.nodes.map((n) => {
    const p = posOf.get(n.id) ?? { x: 0, y: 0 }
    return {
      id: n.id,
      label: n.label,
      x: p.x + THUMB_PAD,
      y: p.y + THUMB_PAD,
      terminal: n.id === TERMINAL_START || n.id === TERMINAL_END,
    }
  })

  const center = (id: string) => {
    const n = thumbNodes.find((t) => t.id === id)
    if (!n) return { x: 0, y: 0 }
    if (n.terminal) return { x: n.x + 9, y: n.y + 9 }
    return { x: n.x + NODE_W / 2, y: n.y + NODE_H / 2 }
  }

  const thumbEdges: ThumbEdge[] = parsed.edges
    .filter((e) => posOf.has(e.source) && posOf.has(e.target))
    .map((e, i) => {
      const a = center(e.source)
      const b = center(e.target)
      return { id: `e${i}`, x1: a.x, y1: a.y, x2: b.x, y2: b.y }
    })

  // 分组框：按成员节点的包围盒（与画布 GroupFrames 同一算法）
  const thumbGroups: ThumbGroup[] = (parsed.groups ?? [])
    .map((g, idx) => {
      const members = thumbNodes.filter((n) => !n.terminal && g.nodeIds.includes(n.id))
      if (members.length === 0) return null
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const m of members) {
        minX = Math.min(minX, m.x)
        minY = Math.min(minY, m.y)
        maxX = Math.max(maxX, m.x + NODE_W)
        maxY = Math.max(maxY, m.y + NODE_H)
      }
      return {
        id: g.id,
        title: g.title,
        color: PALETTE[idx % PALETTE.length],
        x: minX - GROUP_PAD_SIDE,
        y: minY - GROUP_PAD_SIDE - GROUP_PAD_TOP,
        w: maxX - minX + GROUP_PAD_SIDE * 2,
        h: maxY - minY + GROUP_PAD_SIDE * 2 + GROUP_PAD_TOP,
      }
    })
    .filter((g): g is ThumbGroup => g !== null)

  let width = 0
  let height = 0
  for (const n of thumbNodes) {
    const w = n.terminal ? n.x + 18 : n.x + NODE_W
    width = Math.max(width, w)
    height = Math.max(height, n.terminal ? n.y + 18 : n.y + NODE_H)
  }
  for (const g of thumbGroups) {
    width = Math.max(width, g.x + g.w)
    height = Math.max(height, g.y + g.h)
  }
  width += THUMB_PAD
  height += THUMB_PAD

  return {
    nodes: thumbNodes,
    edges: thumbEdges,
    groups: thumbGroups,
    viewBox: `0 0 ${width} ${height}`,
  }
}

function getThumb(yamlConfig: string): Promise<ThumbGraph | null> {
  let p = cache.get(yamlConfig)
  if (!p) {
    p = buildThumbGraph(yamlConfig).catch(() => null)
    if (cache.size >= CACHE_LIMIT) cache.clear()
    cache.set(yamlConfig, p)
  }
  return p
}

interface WorkflowThumbnailProps {
  yamlConfig: string
  className?: string
}

function WorkflowThumbnail({ yamlConfig, className }: WorkflowThumbnailProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  // mask/渐变 id 是文档级引用，多张卡片必须唯一（useId 含冒号，去掉更稳）
  const uid = useRef(`thumb-${Math.random().toString(36).slice(2, 10)}`).current
  const [visible, setVisible] = useState(false)
  const [graph, setGraph] = useState<ThumbGraph | null | undefined>(undefined)

  // 交互式视口：单指拖动平移、双指捏合缩放（viewBox 变换，SVG 内所有元素随动）。
  // 初始 viewBox 为整图；一旦用户交互过就脱离「整图适配」状态。
  const [view, setView] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const pointersRef = useRef(new Map<number, { x: number; y: number }>())
  const pinchRef = useRef<{ dist: number; cx: number; cy: number } | null>(null)

  // 进入视口前不解析（50 条列表首屏不会一次性解析全部 YAML）
  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void getThumb(yamlConfig).then((g) => {
      if (cancelled) return
      setGraph(g)
      if (g) {
        const [x, y, w, h] = g.viewBox.split(' ').map(Number)
        setView({ x, y, w, h })
      }
    })
    return () => {
      cancelled = true
    }
  }, [visible, yamlConfig])

  // 屏幕坐标 → SVG 用户坐标（考虑 viewBox 与容器实际尺寸的映射）
  const toSvgPoint = (clientX: number, clientY: number) => {
    const el = containerRef.current
    if (!el || !view) return { x: 0, y: 0 }
    const rect = el.getBoundingClientRect()
    // preserveAspectRatio="xMidYMid meet"：取较小缩放，内容居中，需扣除留白
    const scale = Math.min(rect.width / view.w, rect.height / view.h)
    const offsetX = (rect.width - view.w * scale) / 2
    const offsetY = (rect.height - view.h * scale) / 2
    return {
      x: view.x + (clientX - rect.left - offsetX) / scale,
      y: view.y + (clientY - rect.top - offsetY) / scale,
    }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointersRef.current.size === 2 && view) {
      const [a, b] = [...pointersRef.current.values()]
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      const svgMid = toSvgPoint(mid.x, mid.y)
      pinchRef.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        cx: svgMid.x,
        cy: svgMid.y,
      }
    }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointersRef.current.has(e.pointerId) || !view) return
    e.preventDefault()
    e.stopPropagation()
    const prev = pointersRef.current.get(e.pointerId)!
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (pointersRef.current.size === 1) {
      // 单指平移：按 SVG 坐标系换算位移
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const scale = Math.min(rect.width / view.w, rect.height / view.h)
      setView({ ...view, x: view.x - (e.clientX - prev.x) / scale, y: view.y - (e.clientY - prev.y) / scale })
      return
    }

    if (pointersRef.current.size === 2 && pinchRef.current) {
      // 双指捏合：以初始中点为锚缩放
      const [a, b] = [...pointersRef.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const { dist: dist0, cx, cy } = pinchRef.current
      if (dist0 <= 0) return
      const factor = dist0 / dist
      const minW = 120 // 放大上限（viewBox 越小放得越大）
      const maxW = graph ? Number(graph.viewBox.split(' ')[2]) * 3 : Infinity // 缩小上限
      const newW = Math.min(maxW, Math.max(minW, view.w * factor))
      const newH = newW * (view.h / view.w)
      setView({
        x: cx - ((cx - view.x) / view.w) * newW,
        y: cy - ((cy - view.y) / view.h) * newH,
        w: newW,
        h: newH,
      })
    }
  }

  const onPointerUp = (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    pointersRef.current.delete(e.pointerId)
    if (pointersRef.current.size < 2) pinchRef.current = null
  }

  // 双击复位到整图
  const onDoubleClick = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!graph) return
    const [x, y, w, h] = graph.viewBox.split(' ').map(Number)
    setView({ x, y, w, h })
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative overflow-hidden rounded-lg bg-black/20 border border-white/5',
        className
      )}
    >
      {graph === undefined ? (
        <div className="absolute inset-0 animate-pulse bg-white/[0.03]" />
      ) : graph === null ? (
        <div className="absolute inset-0 flex items-center justify-center text-[11px] text-white/20">
          —
        </div>
      ) : (
        <svg
          viewBox={view ? `${view.x} ${view.y} ${view.w} ${view.h}` : graph.viewBox}
          preserveAspectRatio="xMidYMid meet"
          className="w-full h-full"
          style={{ touchAction: 'none', cursor: 'grab' }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={onDoubleClick}
          aria-hidden="true"
        >
          <defs>
            {/* 画布同款连线渐变（青 → 紫） */}
            <linearGradient id={`${uid}-grad`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#22d3ee" />
              <stop offset="100%" stopColor="#a855f7" />
            </linearGradient>
            {/* 节点区域挖空：连线不盖住节点与文字 */}
            <mask
              id={`${uid}-mask`}
              maskUnits="userSpaceOnUse"
              x={0}
              y={0}
              width="100000"
              height="100000"
            >
              <rect x={0} y={0} width={100000} height={100000} fill="white" />
              {graph.nodes.map((n) =>
                n.terminal ? (
                  <circle key={n.id} cx={n.x + 9} cy={n.y + 9} r={11} fill="black" />
                ) : (
                  <rect
                    key={n.id}
                    x={n.x - 1}
                    y={n.y - 1}
                    width={NODE_W + 2}
                    height={NODE_H + 2}
                    rx={13}
                    fill="black"
                  />
                )
              )}
            </mask>
          </defs>

          {/* 分组背景框（画布 GroupFrames 同款：半透明色块 + 顶部标题） */}
          {graph.groups.map((g) => (
            <g key={g.id}>
              <rect
                x={g.x}
                y={g.y}
                width={g.w}
                height={g.h}
                rx={14}
                fill={`rgba(${g.color}, 0.08)`}
                stroke={`rgba(${g.color}, 0.35)`}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
              <text
                x={g.x + 14}
                y={g.y + GROUP_PAD_TOP / 2 + 6}
                fontSize={16}
                fill={`rgba(${g.color}, 0.9)`}
              >
                {g.title}
              </text>
            </g>
          ))}

          {/* 连线（画布渐变 + 虚线区分回边由 parsed.edges 自身语义承担，此处统一实线渐变） */}
          <g mask={`url(#${uid}-mask)`}>
            {graph.edges.map((e) => (
              <line
                key={e.id}
                x1={e.x1}
                y1={e.y1}
                x2={e.x2}
                y2={e.y2}
                stroke={`url(#${uid}-grad)`}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </g>

          {/* 节点：画布收缩态样式（圆角矩形 + 实色底 + 状态色点 + 标题） */}
          {graph.nodes.map((n) =>
            n.terminal ? (
              <circle
                key={n.id}
                cx={n.x + 9}
                cy={n.y + 9}
                r={8}
                fill="rgba(255,255,255,0.12)"
                stroke="rgba(255,255,255,0.25)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <g key={n.id}>
                <rect
                  x={n.x}
                  y={n.y}
                  width={NODE_W}
                  height={NODE_H}
                  rx={16}
                  fill="var(--node-surface)"
                  stroke="rgba(255,255,255,0.12)"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
                <circle cx={n.x + 20} cy={n.y + NODE_H / 2} r={5} fill="#94a3b8" />
                <text
                  x={n.x + 34}
                  y={n.y + NODE_H / 2 + 6}
                  fontSize={17}
                  fill="rgba(255,255,255,0.85)"
                >
                  {n.label}
                </text>
              </g>
            )
          )}
        </svg>
      )}
    </div>
  )
}

export default WorkflowThumbnail
