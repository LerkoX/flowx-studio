import { memo } from 'react'
import { type EdgeProps, getBezierPath, EdgeLabelRenderer } from '@xyflow/react'
import { Repeat } from 'lucide-react'

interface RoutePoint {
  x: number
  y: number
}

function isRoutePoint(value: unknown): value is RoutePoint {
  if (!value || typeof value !== 'object') return false
  const point = value as Record<string, unknown>
  return typeof point.x === 'number' && typeof point.y === 'number'
}

function routePath(points: RoutePoint[]): [string, number, number] {
  const path = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`)
    .join(' ')

  // 将条件标签放在折线总长度中点，而不是简单取首尾平均值
  const lengths: number[] = []
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const length = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
    lengths.push(length)
    total += length
  }

  let remaining = total / 2
  for (let i = 1; i < points.length; i++) {
    const length = lengths[i - 1]
    if (remaining <= length || i === points.length - 1) {
      const ratio = length > 0 ? remaining / length : 0
      return [
        path,
        points[i - 1].x + (points[i].x - points[i - 1].x) * ratio,
        points[i - 1].y + (points[i].y - points[i - 1].y) * ratio,
      ]
    }
    remaining -= length
  }

  return [path, points[0].x, points[0].y]
}

/**
 * 流水线连线：
 * - 目标端箭头指示 source → target 方向
 * - 源节点运行中：渐变高亮 + 加速流动 + 霓虹呼吸光晕
 * - 目标节点失败：红色实线
 * - 两端节点均已运行成功：绿色实线、无流动效果（表示流已走过）
 * - 未执行：灰色实线，退到背景层
 * - 携带条件标签时（loop 回环等）在线条中点渲染琥珀色胶囊
 */
const GradientEdge = memo(({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps) => {
  const edgeData = (data as Record<string, unknown>) ?? {}
  const elkRoutePoints = Array.isArray(edgeData.routePoints)
    ? edgeData.routePoints.filter(isRoutePoint)
    : []
  const routeMatchesEndpoints =
    elkRoutePoints.length >= 2 &&
    Math.abs(elkRoutePoints[0].x - sourceX) <= 2 &&
    Math.abs(elkRoutePoints[0].y - sourceY) <= 2 &&
    Math.abs(elkRoutePoints[elkRoutePoints.length - 1].x - targetX) <= 2 &&
    Math.abs(elkRoutePoints[elkRoutePoints.length - 1].y - targetY) <= 2
  const [edgePath, labelX, labelY] = routeMatchesEndpoints
    ? routePath(elkRoutePoints)
    : getBezierPath({
        sourceX, sourceY, sourcePosition,
        targetX, targetY, targetPosition,
      })

  const isAnimated = edgeData.animated === true
  const isFailed = edgeData.status === 'failed'
  const isTraversed = edgeData.traversed === true
  // 关联高亮压暗：有选中节点时，不在其上下游路径上的连线退到背景
  const isDimmed = edgeData.flowDimmed === true
  // 关联高亮：处于选中节点的上下游路径上的连线（流动方向指示见下方 isFlowing）
  const isHighlighted = edgeData.flowHighlighted === true
  const label = typeof edgeData.label === 'string' ? edgeData.label : undefined

  const idleColor = 'var(--edge-idle)'
  const traversedColor = 'var(--edge-traversed)'
  const failedColor = 'var(--edge-failed)'
  const stroke = isFailed
    ? failedColor
    : isAnimated
      ? `url(#gradient-${id})`
      : isTraversed
        ? traversedColor
        : idleColor
  const arrowFill = isFailed
    ? 'var(--edge-failed)'
    : isAnimated
      ? '#a855f7'
      : isTraversed
        ? 'var(--edge-traversed)'
        : 'var(--edge-idle-arrow)'

  // 连线加粗 3.5×（原 idle=4 / traversed=4.5 / failed=5 / animated=5.5）。
  // 矢量效果 non-scaling-stroke 保证缩放画布时粗细恒定；箭头 marker 按
  // strokeWidth 比例缩放（markerWidth 3 ≈ 42px），随线宽自动放大
  const strokeWidth = isFailed
    ? 18
    : isAnimated
      ? 19
      : isTraversed
        ? 16
        : 14
  // 流动方向指示：运行中或处于选中节点的高亮链路上时，虚线沿
  // source→target 方向滚动（edgeFlow 关键帧驱动 dash offset）
  const isFlowing = isAnimated || isHighlighted
  const pathOpacity = isDimmed
    ? 0.15
    : isFailed
      ? 0.95
      : isAnimated
        ? 1
        : isHighlighted
          ? 0.95
          : isTraversed
            ? 0.9
            : 0.55

  return (
    <>
      {/* 渐变与箭头定义 */}
      <defs>
        <linearGradient id={`gradient-${id}`} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#22d3ee" />
          <stop offset="100%" stopColor="#a855f7" />
        </linearGradient>
        <marker
          id={`arrow-${id}`}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          // 线宽加粗 3.5× 后同步缩小 marker 倍数（默认 markerUnits=strokeWidth）：
          // 3×线宽 ≈ 42~57px，保持箭头与旧视觉尺寸同量级
          markerWidth="3"
          markerHeight="3"
          orient="auto-start-reverse"
        >
          <path d="M 0.8 1.2 L 8.8 5 L 0.8 8.8 z" fill={arrowFill} />
        </marker>
      </defs>

      {/* 执行中的底层霓虹光晕：主线仍负责精确路径，光晕只负责状态识别；
          压暗边（不在选中节点的上下游路径上）不渲染光晕 */}
      {isAnimated && !isDimmed && (
        <path
          className="edge-neon-halo"
          d={edgePath}
          stroke={`url(#gradient-${id})`}
          strokeWidth={42}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          pointerEvents="none"
        />
      )}

      {/* 连线：运行中 dasharray 周期为 16，配合 edgeFlow 关键帧沿路径方向流动；
          已流过（两端均成功）、失败、未执行均为实线无动画 */}
      <path
        id={id}
        className="react-flow__edge-path"
        d={edgePath}
        // 关联高亮压暗标记：单测断言用（样式走 style.opacity）
        data-flow-dimmed={isDimmed ? 'true' : undefined}
        stroke={stroke}
        strokeWidth={strokeWidth}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        markerEnd={`url(#arrow-${id})`}
        style={{
          // 压暗边同时去掉光晕（drop-shadow），避免背景边抢视线
          filter: isDimmed
            ? 'none'
            : isAnimated
              ? 'drop-shadow(0 0 4px rgba(34,211,238,0.75)) drop-shadow(0 0 8px rgba(168,85,247,0.45))'
              : isFailed
                ? 'drop-shadow(0 0 4px rgba(251,113,133,0.35))'
                : 'none',
          strokeDasharray: isFlowing ? '10 6' : 'none',
          animation: isFlowing ? 'edgeFlow 0.35s linear infinite' : 'none',
          opacity: pathOpacity,
        }}
      />

      {/* 条件标签（loop 回环条件等） */}
      {label && (
        <EdgeLabelRenderer>
          <div
            title={label}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              // 压暗边的条件标签一并压暗，与路径视觉一致
              opacity: isDimmed ? 0.3 : 1,
            }}
            className="absolute flex items-center gap-1 px-2 py-0.5 rounded-full
              bg-amber-400/10 border border-amber-400/40
              text-[var(--warn-text)] text-[10px] font-mono whitespace-nowrap
              max-w-[180px] overflow-hidden text-ellipsis
              shadow-[0_0_8px_rgba(251,191,36,0.25)] pointer-events-auto"
          >
            <Repeat className="w-2.5 h-2.5 flex-shrink-0" />
            <span className="truncate">{label}</span>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

GradientEdge.displayName = 'GradientEdge'

export default GradientEdge
