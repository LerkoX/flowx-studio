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
 * 流水线连线（按执行状态分色，用户 2026-12-07 要求「连线按状态区分颜色」）：
 * - 目标端箭头指示 source → target 方向
 * - 正在走（目标节点 running）：青→紫渐变 + 流动虚线，最粗最亮
 * - 已走过（两端 success）：绿色实线
 * - 即将走（源 success、目标未轮到）：琥珀色静态虚线——执行前沿，
 *   此前与「完全未涉及」的边同为灰色，看不出流程推进到哪
 * - 失败（目标 failed）：红色实线（上游成功的边不染红，避免误导）
 * - 未涉及：灰色实线，最细最淡，退到背景层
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
  // 就绪态（源 success、目标未轮到）：只在没有更高优先级状态时生效
  const isReady = edgeData.ready === true && !isAnimated && !isFailed && !isTraversed
  // 关联高亮压暗：有选中节点时，不在其上下游路径上的连线退到背景
  const isDimmed = edgeData.flowDimmed === true
  // 关联高亮：处于选中节点的上下游路径上的连线（不压暗）
  const isHighlighted = edgeData.flowHighlighted === true
  // 流动动画只给「与选中节点直接相连」的一跳边（flowFlowing）或运行中的边。
  // 整条上下游链路（可能上百条）只高亮不流动：全链路 dashoffset 动画每帧
  // 重绘上百条 path，实测让 fps 从 18.1 掉到 15.2。
  const isFlowingHighlight = edgeData.flowFlowing === true
  const label = typeof edgeData.label === 'string' ? edgeData.label : undefined

  const idleColor = 'var(--edge-idle)'
  const traversedColor = 'var(--edge-traversed)'
  const failedColor = 'var(--edge-failed)'
  const readyColor = 'var(--edge-ready)'
  const stroke = isFailed
    ? failedColor
    : isAnimated
      ? `url(#gradient-${id})`
      : isTraversed
        ? traversedColor
        : isReady
          ? readyColor
          : idleColor
  const arrowFill = isFailed
    ? 'var(--edge-failed)'
    : isAnimated
      ? '#a855f7'
      : isTraversed
        ? 'var(--edge-traversed)'
        : isReady
          ? 'var(--edge-ready)'
          : 'var(--edge-idle-arrow)'

  // 连线加粗。
  // ⚠️ 必须走 **inline style**：React Flow 自带的
  //   `.react-flow__edge-path { stroke-width: var(--xy-edge-stroke-width, ...) }`
  // 会覆盖 SVG 的 stroke-width **属性**（CSS 优先级高于 presentation attribute）。
  // 早前把 strokeWidth 写成 prop 渲染成属性，实测 computed style 恒为 1px——
  // 无论参数调到 18/26/130/155，用户看到的都是 1px 细线（反复「线还是细」的真因）。
  //
  // 数值：以 1px 基线看，7~12px 已是显著加粗又不至于盖住节点：
  //   idle 7 / ready 9 / traversed 10 / failed 11 / animated 12
  // idle 比其余档更细，配合更淡的不透明度把「没轮到」压到背景层
  const strokeWidth = isFailed
    ? 11
    : isAnimated
      ? 12
      : isTraversed
        ? 10
        : isReady
          ? 9
          : 7
  // 流动方向指示：仅运行中的边、或与选中节点直接相连的一跳边，
  // 虚线沿 source→target 方向滚动（edgeFlow 关键帧驱动 dash offset）
  const isFlowing = isAnimated || isFlowingHighlight
  // 不透明度按状态分层（与颜色/线宽三维区分）：未执行的 idle 不要双重压暗，
  // 否则颜色变量的 0.55 再乘 0.55 = 0.3，比旧版发白的灰线还淡
  const pathOpacity = isDimmed
    ? 0.12
    : isFailed
      ? 0.95
      : isAnimated
        ? 1
        : isHighlighted
          ? 0.95
          : isTraversed
            ? 0.9
            : isReady
              ? 0.85
              // 未涉及：更淡（0.55 的颜色 alpha × 0.72 ≈ 0.40），把视觉重心
              // 让给运行/就绪/已走过的边
              : 0.72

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
          // marker 单位默认是 strokeWidth，线宽 8~12px → 箭头约 10~14px
          markerWidth="1.2"
          markerHeight="1.2"
          orient="auto-start-reverse"
        >
          <path d="M 0.8 1.2 L 8.8 5 L 0.8 8.8 z" fill={arrowFill} fillOpacity={pathOpacity} />
        </marker>
      </defs>

      {/* 连线：运行中 dasharray 周期为 16，配合 edgeFlow 关键帧沿路径方向流动；
          已流过（两端均成功）、失败、未执行均为实线无动画。
          perf：不加霓虹光晕路径 / drop-shadow filter——缩放画布时 SVG filter 与
          大半径描边每帧重绘，是画布卡顿来源之一；状态靠线宽 + 颜色 + 流动动画表达 */}
      <path
        id={id}
        className="react-flow__edge-path"
        d={edgePath}
        // 关联高亮压暗标记：单测断言用（样式走 strokeOpacity/fillOpacity）
        data-flow-dimmed={isDimmed ? 'true' : undefined}
        stroke={stroke}
        // strokeWidth 不在这里写: 它会被 React Flow 的 CSS 规则覆盖，
        // 必须放进 style（见上方常量注释）
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        markerEnd={`url(#arrow-${id})`}
        // ⚠️ 用 stroke-opacity（SVG 绘制属性）而不是 style.opacity（CSS 元素属性）：
        // 后者会给每条边的 <svg> 创建独立合成层（324 个！），软件渲染下每帧都要
        // 重新合成整个子树。stroke-opacity 只是描边绘制时的混合系数，不建层。
        // 实测（workflow 397 / zoom 0.29 / 选中态 170 条流动边，SwiftShader）：
        //   style.opacity 19.7 fps → stroke-opacity 23.3 fps（+18%），视觉一致。
        strokeOpacity={pathOpacity}
        style={{
          // inline style 优先级高于 .react-flow__edge-path 的 class 规则
          strokeWidth: `${strokeWidth}px`,
          // 虚线周期必须随线宽放大：早前固定 '10 6'（周期 16）在真实线宽只有
          // 1px（被 CSS 覆盖时）看起来是清晰虚线；线宽恢复 8~12px 后，6px 的
          // 间隔在粗线上几乎看不见，流动动画就「消失」了（用户实测反馈）。
          // 取 30/20（周期 50）+ 关键帧 dashoffset -50，对 8~12px 线宽都明显。
          // 就绪态用静态虚线 12/8 表示「下一个要跑」（不做 dashoffset 动画：
          // 上百条边的每帧重绘正是 perf 事故来源，静态虚线零额外成本）。
          strokeDasharray: isFlowing ? '30 20' : isReady ? '12 8' : 'none',
          animation: isFlowing ? 'edgeFlow 0.7s linear infinite' : 'none',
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
