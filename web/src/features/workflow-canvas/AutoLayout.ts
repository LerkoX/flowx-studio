import ELK, { type ELK as ElkApi, type ElkExtendedEdge, type ElkNode, type ElkPoint } from 'elkjs/lib/elk-api.js'
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url'
import type { Node, Edge } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'
import { CANVAS_FIT_PADDING } from './canvasViewport'

// 起止虚拟节点（[*] 映射的 __start__/__end__）不进 ELK：compound 分组布局下，
// 根层级的起止节点连向组内节点的跨层级边会打乱 ELK 全局分层
//（INCLUDE_CHILDREN 对跨层级边的层分配有已知缺陷，[*] 会被夹到中间列）。
// 改为只对业务节点做 ELK 布局，起止节点布局后手动钉在图的两端；
// 起止边不带 routePoints，GradientEdge 自动回退贝塞尔曲线。
const TERMINAL_START = '__start__'
const TERMINAL_END = '__end__'

const NODE_WIDTH = 220
const NODE_HEIGHT = 100
// 节点间距（用户 2026-12-07 反馈「节点之间的连线还是细」后的调整）：
// 线宽已加到 130~185px（见 GradientEdge 的 EDGE_WIDTH_SCALE），但层间距原来只有
// 64px —— 实测边的包围盒只有 1~27px 长，粗线几乎全被两侧节点盖住，看起来仍然
// 「细」。把层间距放到 150px（≈ 最粗连线 185px 的可用区间）让线有空间显示。
// NODE_SEP 同步 28 → 60，避免同层节点把纵向走线也压死。
const RANK_SEP = 150
const NODE_SEP = 60

// 分组内边距：与 GroupFrames 的画框口径精确对齐（AutoLayout.ts 与 GroupFrames.tsx
// 的数值是一对契约，不得单方面改动）——FRAME_PAD(32) 为左右/底部内边距，顶部
// 再加标题带（FRAME_PAD + FRAME_TITLE_H = 32 + 40 = 72）。ELK compound 的
// 包围盒从此与前端按成员位置画的框一致，组边界不会小于 GroupFrames 的框。
const GROUP_PAD_SIDE = 32
const GROUP_PAD_TOP = 72

// 内嵌 UI 组件时节点卡片的额外占位（内边距 + 边框 + 间距）
const WIDGET_PAD_X = 28
const WIDGET_PAD_Y = 24

let elkInstancePromise: Promise<ElkApi> | null = null

function getElk(): Promise<ElkApi> {
  if (elkInstancePromise) return elkInstancePromise

  // 浏览器端使用独立 worker，主包只引入 12KB 的 elk-api，避免 1.6MB
  // bundled/minified worker 进入 Vite 转换链路导致构建内存暴涨。
  if (typeof Worker !== 'undefined') {
    elkInstancePromise = Promise.resolve(new ELK({
      workerUrl: elkWorkerUrl,
      workerFactory: (url) => new Worker(url as string),
    }))
    return elkInstancePromise
  }

  // Vitest/Node 没有浏览器 Worker：测试时回退到 bundled 版本。
  // @vite-ignore 防止生产构建把 bundled worker 打进前端包。
  const bundledModulePath = 'elkjs/lib/elk.bundled.js'
  elkInstancePromise = import(/* @vite-ignore */ bundledModulePath)
    .then((module) => new module.default())
  return elkInstancePromise
}

interface LayoutNodeData {
  ui?: { width?: number; height?: number }
}

interface Size {
  width: number
  height: number
}

function nodeSize(node: Node): Size {
  // 优先使用 React Flow 实测尺寸（组件挂载/详情展开后的真实渲染大小），
  // 保证 ELK 布局占位与实际渲染一致，避免节点重叠
  const measured = node.measured
  if (measured?.width && measured?.height) {
    return { width: measured.width, height: measured.height }
  }
  const data = node.data as LayoutNodeData | undefined
  if (data?.ui) {
    return {
      width: Math.max(NODE_WIDTH, (data.ui.width || 260) + WIDGET_PAD_X),
      height: NODE_HEIGHT + (data.ui.height || 120) + WIDGET_PAD_Y,
    }
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT }
}

function routePoints(edge: ElkExtendedEdge): ElkPoint[] | undefined {
  const section = edge.sections?.[0]
  if (!section) return undefined
  return [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]
}

export interface AutoLayoutOptions {
  direction?: 'TB' | 'LR'
  groups?: ParsedGroup[]
  /** 覆盖节点尺寸（列表页缩略图用收缩态小尺寸，与画布实测展开尺寸不同） */
  nodeSizeOverride?: Size
  /** ELK 布局的兜底超时（毫秒）：超时后降级为估算布局，避免画布永久卡在旧位置 */
  timeoutMs?: number
  /** 降级布局单条「带」的最大交叉轴跨度（px），默认 DEGRADED_LAYOUT_MAX_SPAN */
  degradedMaxSpan?: number
}

/**
 * 降级布局单条「带」的交叉轴跨度基准（px）：按**估算尺寸**（节点 ≈220px 宽）标定，
 * ≈10 个节点宽。实测尺寸（展开大卡片可达 700-900px 宽）下按节点尺度自适应放大
 *（见 degradedSpanLimit），否则层内折行会在大卡片上失效——一张卡就占满一行。
 */
export const DEGRADED_LAYOUT_MAX_SPAN = 2400

/** 降级布局跨度自适应的基准：跨度 ≈ 这么多个「平均节点宽」 */
export const DEGRADED_SPAN_NODE_COUNT = 10
export type LayoutDegradedReason = 'timeout' | 'layout-error'

export interface AutoLayoutResult {
  nodes: Node[]
  edges: Edge[]
  /** 出现时表示本次结果的坐标来自估算布局（不是 ELK），调用方可据此提示/跳过落地 */
  degraded?: LayoutDegradedReason
  /** 本次实际采用的 ELK 超时阈值（毫秒）：降级提示文案与诊断用 */
  timeoutMs: number
}

// ELK 布局超时护栏：worker 挂起（或极大数据量）时 `elk.layout()` 可能永不 resolve，
// 早期版本没有任何超时，画布会永久停在上一次的布局上（节点挤成一团且无任何提示）。
// 小幅图 5s 已远高于正常耗时（几十~几百 ms），但大图（实测 46 节点 + 9 个 subgraph
// 的 compound 布局）在低配机/worker 争抢时会超过 5s——硬编码 5s 会把本来能算完的
// 大图直接降级成估算布局（E2E round3），因此按规模自适应放宽。
export const AUTO_LAYOUT_TIMEOUT_MS = 5000
/** 大图（节点数 > AUTO_LAYOUT_LARGE_GRAPH_NODES）的基础超时 */
export const AUTO_LAYOUT_TIMEOUT_LARGE_MS = 20000
/** 自适应超时的上限：再大也不让首屏等超过这个值 */
export const AUTO_LAYOUT_TIMEOUT_MAX_MS = 30000
/** 超过这个节点数即视为大图（compound/跨组边的布局成本显著上升） */
export const AUTO_LAYOUT_LARGE_GRAPH_NODES = 40

/**
 * 按图规模估算 ELK 布局的超时阈值（毫秒）。
 *
 * - ≤40 节点：基础 5s，边数超阈值时按 20ms/边 轻微放宽（最多到 2×基础）；
 * - >40 节点：基础 20s，超出部分按 200ms/节点 + 40ms/边 递增加宽，上限 30s。
 *
 * 说明：ELK layered + INCLUDE_CHILDREN 的复杂度介于 O(N log N) 与 O(N²) 之间，
 * 这里用线性近似即可——目标是「不误杀」，而不是精确预估耗时。
 */
export function autoLayoutTimeoutMs(nodeCount: number, edgeCount = 0): number {
  const extraEdges = Math.max(0, edgeCount - AUTO_LAYOUT_LARGE_GRAPH_NODES)
  if (nodeCount <= AUTO_LAYOUT_LARGE_GRAPH_NODES) {
    return Math.min(
      AUTO_LAYOUT_TIMEOUT_MS * 2,
      AUTO_LAYOUT_TIMEOUT_MS + extraEdges * 20,
    )
  }
  const overNodes = nodeCount - AUTO_LAYOUT_LARGE_GRAPH_NODES
  return Math.min(
    AUTO_LAYOUT_TIMEOUT_MAX_MS,
    AUTO_LAYOUT_TIMEOUT_LARGE_MS + overNodes * 200 + extraEdges * 40,
  )
}

/** 布局超时错误（可识别类型：调用方/日志据此区分超时与真实布局错误） */
export class LayoutTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`ELK layout timed out after ${timeoutMs}ms`)
    this.name = 'LayoutTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

// 同一张图的降级告警只打一次：布局会在每次节点尺寸变化（实测重排 / 收缩展开）
// 时重试，超时告警会成串刷屏（46 节点大图一次解析实测触发 3~5 次）。
// 签名用「节点数 + 边数 + 节点 id 排序后的轻量哈希」区分不同的图。
const warnedLayoutGraphs = new Set<string>()
const MAX_WARNED_LAYOUT_GRAPHS = 16

function graphSignature(nodes: Node[], edges: Edge[]): string {
  const ids = nodes.map((n) => n.id).sort()
  let hash = 5381
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) hash = ((hash << 5) + hash + id.charCodeAt(i)) | 0
  }
  return `${ids.length}:${edges.length}:${hash}`
}

function warnDegradedOnce(signature: string, message: string, err: unknown): void {
  if (warnedLayoutGraphs.has(signature)) return
  if (warnedLayoutGraphs.size >= MAX_WARNED_LAYOUT_GRAPHS) warnedLayoutGraphs.clear()
  warnedLayoutGraphs.add(signature)
  console.warn(message, err)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new LayoutTimeoutError(timeoutMs)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * 使用 ELK Layered 做全局图布局：节点分层、交叉优化、节点坐标和正交连线路由
 * 在同一次布局中完成，比「dagre 摆节点 + React Flow 各自画贝塞尔线」更接近
 * Mermaid/工程流程图的整齐效果。
 *
 * 传入 groups（flowchart subgraph 分组）时走 compound 层级布局：每组作为
 * 复合节点装载成员，跨组边经 INCLUDE_CHILDREN 参与全局分层——各组在画布上
 * 占据独立区域，GroupFrames 按成员位置画出的包围盒不会互相重叠。
 */
export async function autoLayout(
  nodes: Node[],
  edges: Edge[],
  options: AutoLayoutOptions = {}
): Promise<AutoLayoutResult> {
  // 超时按图规模自适应：46 节点 / 9 分组的 compound 布局在 5s 硬超时下会误降级
  const timeoutMs = options.timeoutMs ?? autoLayoutTimeoutMs(nodes.length, edges.length)
  try {
    const result = await layoutWithElk(nodes, edges, options, timeoutMs)
    return { ...result, timeoutMs }
  } catch (err) {
    // 布局失败不能炸掉整张图：降级为估算布局（分层网格），由调用方决定是否提示。
    // 早期版本把这条错误冒泡到「图解析」的 catch，用户看到的是「图语法错误」
    //（P-3 的误报），且画布被整个清空——现在解析与布局是两条独立通路
    const degraded: LayoutDegradedReason =
      err instanceof LayoutTimeoutError || (err as Error | null)?.name === 'LayoutTimeoutError'
        ? 'timeout'
        : 'layout-error'
    // 同一张图只警告一次（布局在尺寸变化时会重试，否则刷屏）
    warnDegradedOnce(
      graphSignature(nodes, edges),
      `[autoLayout] falling back to estimated layout (${degraded}, timeout=${timeoutMs}ms):`,
      err,
    )
    return { ...estimateLayout(nodes, edges, options), degraded, timeoutMs }
  }
}

/**
 * 降级布局（估算布局）的紧凑化：单条「带」的交叉轴跨度上限（px）。
 *
 * 降级路径不能把画布拉成一条超长带：46 节点 / 9 分组的图整图分层时，同一层的
 * 几十个节点会排成 16970px 宽的长带（E2E round3 实测），即使 minZoom 再小，
 * 首屏也只剩缩略像素。超宽的层必须折行成多行，让降级结果接近一个紧凑矩形。
 * 跨度限制按节点实际尺度自适应（degradedSpanLimit）：估算尺寸下 ≈2400
 *（10 卡/行），实测大卡片下等比放大，折行口径不变。
 */
// 降级布局的主轴（层间）间距：交叉轴（层内）已统一改用 MIN_NODE_GAP（32），
// 与布局出口的最小间距校正同一口径，避免先折行再被推开把跨度预算顶破
const DEGRADED_RANK_SEP = 40

/**
 * 降级布局的交叉轴跨度限制：默认按**当前节点的实际尺度**自适应。
 *
 * 基准 DEGRADED_LAYOUT_MAX_SPAN=2400 是按估算尺寸（≈220px 宽的卡）调的：
 * 实测重排传入的是真实渲染尺寸（展开大卡片 700-900px 宽），固定 2400 会让
 * 每层只装得下 2~3 张卡、层全部竖着堆——59 节点实测能堆到 13000+ 高。
 * 按「10 个平均节点宽」缩放后，大卡片下图依然收敛到 ≈10 卡/行的紧凑矩形。
 */
export function degradedSpanLimit(nodes: Node[], sizeOfNode: (n: Node) => Size, override?: number): number {
  if (override !== undefined) return Math.max(NODE_WIDTH, override)
  let total = 0
  for (const n of nodes) total += sizeOfNode(n).width
  const avg = nodes.length > 0 ? total / nodes.length : NODE_WIDTH
  return Math.max(DEGRADED_LAYOUT_MAX_SPAN, Math.round(avg * DEGRADED_SPAN_NODE_COUNT))
}

/** 单个「块」（一个 subgraph 或未分组节点）在局部坐标系里的排布结果 */
interface BlockPlacement {
  positions: Map<string, { x: number; y: number }>
  width: number
  height: number
}

/**
 * 块内紧凑分层：最长路径分层（环上节点归入末层），层内顺序保持声明序，
 * 单行交叉轴跨度超过 spanLimit 时折行——折出来的多行在主轴方向顺次排开。
 */
function placeBlock(
  memberIds: string[],
  edges: Edge[],
  direction: 'TB' | 'LR',
  sizeById: Map<string, Size>,
  spanLimit: number,
): BlockPlacement {
  const mainOf = (s: Size) => (direction === 'LR' ? s.width : s.height)
  const crossOf = (s: Size) => (direction === 'LR' ? s.height : s.width)

  // 只用块内边分层：跨块边（如起止节点 → 组内节点）不参与本块层划分
  const ids = new Set(memberIds)
  const indegree = new Map<string, number>()
  const success = new Map<string, string[]>()
  for (const id of memberIds) {
    indegree.set(id, 0)
    success.set(id, [])
  }
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue
    success.get(e.source)!.push(e.target)
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1)
  }

  // 最长路径分层（Kahn），环上残留节点统一补到最后一层
  const layer = new Map<string, number>()
  const queue = memberIds.filter((id) => (indegree.get(id) ?? 0) === 0)
  const expanded = new Set(queue)
  for (const id of queue) layer.set(id, 0)
  let cursor = 0
  while (cursor < queue.length) {
    const id = queue[cursor++]
    const current = layer.get(id) ?? 0
    for (const next of success.get(id) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, current + 1))
      const left = (indegree.get(next) ?? 1) - 1
      indegree.set(next, left)
      if (left === 0) {
        expanded.add(next)
        queue.push(next)
      }
    }
  }
  let maxLayer = 0
  for (const id of memberIds) {
    if (!layer.has(id)) layer.set(id, 0)
    maxLayer = Math.max(maxLayer, layer.get(id) ?? 0)
  }
  // 环上节点（Kahn 无法展开）统一补到最后一层，避免与入口节点叠在原点
  for (const id of memberIds) if (!expanded.has(id)) layer.set(id, maxLayer)

  const byLayer = new Map<number, string[]>()
  for (const id of memberIds) {
    const l = layer.get(id) ?? 0
    const bucket = byLayer.get(l)
    if (bucket) bucket.push(id)
    else byLayer.set(l, [id])
  }

  const positions = new Map<string, { x: number; y: number }>()
  let mainOffset = 0
  let crossMax = 0
  // 层内间距直接用最小间距地板：旧值 DEGRADED_NODE_SEP(20) 会被布局出口的
  // 最小间距校正再推开，折行预算就与最终尺寸不符（降级跨度验收线被突破）
  const gap = MIN_NODE_GAP

  for (const [, layerIds] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
    // 层内折行：按交叉轴跨度切分（至少一行一节点，保证超宽单节点不丢）
    const rows: string[][] = []
    let row: string[] = []
    let span = 0
    for (const id of layerIds) {
      const cross = crossOf(sizeById.get(id)!)
      const nextSpan = row.length === 0 ? cross : span + gap + cross
      if (row.length > 0 && nextSpan > spanLimit) {
        rows.push(row)
        row = []
        span = 0
      }
      span = row.length === 0 ? cross : span + gap + cross
      row.push(id)
    }
    if (row.length > 0) rows.push(row)

    for (const ids0 of rows) {
      let crossOffset = 0
      let rowMain = 0
      for (const id of ids0) {
        const size = sizeById.get(id)!
        positions.set(id, {
          x: Math.round(direction === 'LR' ? mainOffset : crossOffset),
          y: Math.round(direction === 'LR' ? crossOffset : mainOffset),
        })
        crossOffset += crossOf(size) + gap
        rowMain = Math.max(rowMain, mainOf(size))
      }
      crossMax = Math.max(crossMax, crossOffset - gap)
      mainOffset += rowMain + DEGRADED_RANK_SEP
    }
  }

  const mainExtent = Math.max(0, mainOffset - DEGRADED_RANK_SEP)
  return {
    positions,
    width: direction === 'LR' ? mainExtent : crossMax,
    height: direction === 'LR' ? crossMax : mainExtent,
  }
}

/**
 * 估算布局（降级路径）：分块紧凑分层 + 层内折行，不做交叉优化也不路由连线。
 *
 * 目标是「ELK 不可用时画布仍紧凑可读、可操作、可再重试」，而不是与 ELK 竞争质量：
 * - 有 subgraph 时每组成一块（块内按内部边分层），块与块按「带」流动排布
 *   （沿交叉轴铺满一条带再换下一条带）；整图分层会把各组的节点混在同一层
 *   排成超长带（16970px 的实测事故）；
 * - 单行交叉轴跨度超过 DEGRADED_LAYOUT_MAX_SPAN 时折行，结果近似紧凑矩形；
 * - 节点按有向边分层（环上节点归入最后一层），层内按原始顺序排开。
 */
export function estimateLayout(
  nodes: Node[],
  edges: Edge[],
  options: AutoLayoutOptions = {},
): { nodes: Node[]; edges: Edge[] } {
  const { direction = 'TB', nodeSizeOverride, groups } = options
  const sizeOf = (node: Node): Size => nodeSizeOverride ?? nodeSize(node)
  // 跨度按当前节点尺度自适应（估算尺寸下与旧常量 2400 一致，不改变既有行为）
  const spanLimit = degradedSpanLimit(nodes, sizeOf, options.degradedMaxSpan)
  const sizeById = new Map(nodes.map((n) => [n.id, sizeOf(n)]))

  // 分块：一个节点只归入首个包含它的组（与 ELK compound 分支同一口径）
  const blocks: string[][] = []
  const claimed = new Set<string>()
  for (const g of groups ?? []) {
    const ids = g.nodeIds.filter((id) => sizeById.has(id) && !claimed.has(id))
    for (const id of ids) claimed.add(id)
    if (ids.length > 0) blocks.push(ids)
  }
  const rest = nodes.map((n) => n.id).filter((id) => !claimed.has(id))
  if (rest.length > 0) blocks.push(rest)

  // 块排布：块按「带」流动排布——先沿交叉轴铺（TB 向右 / LR 向下），
  // 超出 spanLimit 就换一条带（主轴顺次推进）。单列堆叠会让 9 个分组变成
  // 一条 6400px 高的长柱，流动排布后同样是紧凑矩形。
  const positions = new Map<string, { x: number; y: number }>()
  let bandCross = 0 // 当前带内已占用的交叉轴长度
  let bandMain = 0 // 当前带的高度/宽度（= 块主轴尺寸的最大值）
  let bandBase = 0 // 当前带的主轴起点
  const placeAt = (id: string, local: { x: number; y: number }, cross: number, base: number) => {
    positions.set(id, {
      x: Math.round(direction === 'LR' ? local.x + base : local.x + cross),
      y: Math.round(direction === 'LR' ? local.y + cross : local.y + base),
    })
  }
  for (const block of blocks) {
    const placed = placeBlock(block, edges, direction, sizeById, spanLimit)
    const blockMain = direction === 'LR' ? placed.width : placed.height
    const blockCross = direction === 'LR' ? placed.height : placed.width
    // 块间距用分组框级别的间隙：降级路径旧值 DEGRADED_NODE_SEP(20)/RANK_SEP(40)
    // 小于 GroupFrames 的两侧内边距+标题高度，分组框会相撞；与紧凑化路径统一取
    // COMPACT_LAYOUT_BLOCK_GAP（布局出口的块级分离也就不必再二次推开）
    if (bandCross > 0 && bandCross + COMPACT_LAYOUT_BLOCK_GAP + blockCross > spanLimit) {
      bandBase += bandMain + COMPACT_LAYOUT_BLOCK_GAP
      bandCross = 0
      bandMain = 0
    }
    for (const [id, local] of placed.positions) placeAt(id, local, bandCross, bandBase)
    bandCross += blockCross + COMPACT_LAYOUT_BLOCK_GAP
    bandMain = Math.max(bandMain, blockMain)
  }

  const positioned = nodes.map((node) => {
    const p = positions.get(node.id) ?? { x: 0, y: 0 }
    return { ...node, position: { x: Math.round(p.x), y: Math.round(p.y) } }
  })

  return {
    // 降级路径的块内/块间间距与紧凑化路径同一口径（MIN_NODE_GAP / BLOCK_GAP），
    // 出口的最小间距校正作为兜底（自定义尺寸等异常输入）
    nodes: applyLayoutMinGap(positioned, blocks, sizeOf),
    // 估算布局不路由连线：清掉旧 routePoints，让 GradientEdge 回退贝塞尔曲线
    edges: edges.map((edge) => {
      const data = { ...(edge.data ?? {}) } as Record<string, unknown>
      delete data.routePoints
      return { ...edge, data }
    }),
  }
}

/* ------------------------------------------------------------------------- *
 * ELK 结果的紧凑化（perf P-5）
 *
 * 事故背景（E2E round4 / exec 2160）：59 节点 / 10 个 subgraph 的图，ELK 成功
 * 路径给出 **20626×6309** 的包围盒——1440×800 视口首屏只能缩到 zoom≈0.044，
 * 文字完全不可读。上一批只把「超时降级路径」做了紧凑化（分组分块 + 单行跨度
 * 超限折行，2380×660），ELK 成功路径没有等效收敛：layered 布局天然把长链铺成
 * 一条超长带（同一个 pipeline 的一层就是一根 20000px 的柱子）。
 *
 * 这里对 ELK 结果做与降级路径同构的「分组分块 + 层内折行」收敛：
 *  - 一个 subgraph（或未分组节点集合）是一块，**块内保留 ELK 算出的相对位置**
 *    （层顺序、层内顺序都是 ELK 交叉优化的结果，只折不改序）；
 *  - 块内沿主轴（LR=列 / TB=行）把 ELK 的层折成多行/多列，使单块接近目标纵横比；
 *  - 块与块按「带」（shelf）排布，行宽按目标纵横比择优——分组包围盒因此不会重叠。
 *
 * 代价：ELK 的正交连线路由（routePoints）失效，紧凑化后一律回退贝塞尔曲线
 * （节点被移动过，旧路由点会把连线画到错误位置，必须丢弃）。
 * ------------------------------------------------------------------------- */

/** 触发紧凑化的跨度（px）：ELK 结果任一方向超过它就要重排 */
export const COMPACT_LAYOUT_TRIGGER_SPAN = 6000
/** 触发紧凑化的纵横比（长带）：配合 COMPACT_LAYOUT_TRIGGER_MIN_NODES 生效 */
export const COMPACT_LAYOUT_TRIGGER_ASPECT = 6
/** 纵横比判定所需的最小节点数：小图保留「一条龙」的直觉形态，不折行 */
export const COMPACT_LAYOUT_TRIGGER_MIN_NODES = 20
/** 紧凑化目标纵横比（≈1440×800 视口） */
export const COMPACT_LAYOUT_TARGET_ASPECT = 1.8
/**
 * 首屏可读 zoom 下限：紧凑化结果的验收线。1440×800 视口、8% 取景边距下
 * zoom ≥ 0.08 时文字基本可读（E2E 验收口径）。
 */
export const COMPACT_LAYOUT_MIN_ZOOM = 0.08
/** 首屏可读目标的基准视口（compactElkPositions 的默认收敛目标） */
export const COMPACT_LAYOUT_BASE_VIEWPORT = { width: 1440, height: 800 }
/**
 * 紧凑化结果的跨度上限（宽/高）。
 *
 * 旧值固定 6000 是按**估算尺寸**（节点 ≈220px 宽）标定的；实测重排传入真实
 * 渲染尺寸（展开大卡片 700-900px）后，块的最小宽度就接近 800，固定 6000 的
 * 行宽把大块压成 2 块/行、行数堆叠 —— 59 节点实测收敛失败（高度 13000，
 * zoom 0.057）。现在默认用「首屏可读目标」：在基准视口 + COMPACT_LAYOUT_MIN_ZOOM
 * 下能完整容纳的内容尺寸（≈16666×9259，与 canvasViewport 的取景口径一致），
 * 即「紧凑化结果必须能以可读 zoom 一屏装下」。固定值仍可通过 spanCap 参数覆盖。
 */
export const COMPACT_LAYOUT_MAX_SPAN = 6000
/**
 * 块间距：≥ GroupFrames 补偿封顶后的框需求上限（band 100 + pad 66 + PAD 32 =
 * 198，见 GroupFrames 的 FRAME_COMPENSATION_*_CAP），也大于 ELK 分组图的组间
 * 成员间隙（同层 104 + 组 padding 72/32 = 208）——任何 zoom 下分组框互不重叠。
 */
export const COMPACT_LAYOUT_BLOCK_GAP = 208
/** 折行时块内尝试的目标纵横比候选（择优，不是硬约束） */
const COMPACT_BLOCK_ASPECT_CANDIDATES = [1, 1.5, 2.2, 3.2, 4.6] as const

/**
 * 节点间最小间隙（px）——布局出口的最小间距校正目标。
 *
 * 紧凑化折行（foldBlock/shelfPack）与降级网格曾把间距压到 20px，
 * 而节点卡片自带 6px 光晕 + 3px 双层边框：20px 的通道视觉上只剩几像素。
 * exec 2110 / workflow 323 实测「加载视频」(486×779) 与「保存视频」(326×479)
 * 斜对角只隔 20px，x 方向还互相重叠 120px，画布上看就是两张卡压在一起。
 */
export const MIN_NODE_GAP = 32

/**
 * 布局出口的节点最小间距校正（迭代分离）：任意两卡只要在**某一轴**留出
 * minGap 即视为分离充分；不足时沿「需要推开的量更小」的那一轴双向对推
 *（重心守恒，整图不会整体漂移）。只改位置不改顺序，多次迭代处理连锁碰撞。
 *
 * 调用方在返回 moved=true 时必须丢弃 ELK 正交路由（节点被移动后旧路由点失效）。
 */
export function separateNodesByGap(
  nodes: Node[],
  sizeOf: (n: Node) => Size,
  minGap: number = MIN_NODE_GAP,
  maxIterations = 120,
): { nodes: Node[]; moved: boolean } {
  const rects = nodes.map((n) => {
    const size = sizeOf(n)
    return { x: n.position.x, y: n.position.y, width: size.width, height: size.height }
  })
  if (!relaxRects(rects, minGap, maxIterations)) return { nodes, moved: false }
  return {
    nodes: nodes.map((n, i) => ({
      ...n,
      position: { x: Math.round(rects[i].x), y: Math.round(rects[i].y) },
    })),
    moved: true,
  }
}

interface RectLike {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 迭代式矩形分离（节点级与块级共用）：原地修改 rects，返回是否发生移动。
 * 分离判据 = 「至少一个轴向间隙 ≥ minGap」——卡片可以斜对角错位相邻，
 * 只要不视觉压叠即可，避免为了对齐而把整图摊大。
 */
function relaxRects(rects: RectLike[], minGap: number, maxIterations = 120): boolean {
  let moved = false
  for (let iter = 0; iter < maxIterations; iter++) {
    let maxNeed = 0
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]
        const b = rects[j]
        // 负值=该轴重叠，正值=该轴间隙
        const xGap = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width)
        const yGap = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height)
        if (xGap >= minGap || yGap >= minGap) continue
        const needX = minGap - xGap
        const needY = minGap - yGap
        // 收敛判据：最大待推开量 < 0.5px 时不再迭代（避免亚像素抖动）
        maxNeed = Math.max(maxNeed, Math.min(needX, needY))
        if (needX <= needY) {
          const dir = a.x + a.width / 2 <= b.x + b.width / 2 ? 1 : -1
          a.x -= (dir * needX) / 2
          b.x += (dir * needX) / 2
        } else {
          const dir = a.y + a.height / 2 <= b.y + b.height / 2 ? 1 : -1
          a.y -= (dir * needY) / 2
          b.y += (dir * needY) / 2
        }
        moved = true
      }
    }
    if (maxNeed < 0.5) break
  }
  return moved
}

/**
 * 分组块级分离：节点级校正会把块撑大（每条通道 +12px，长链累加），
 * 块间若不再留出 COMPACT_LAYOUT_BLOCK_GAP，GroupFrames 画出的分组框就会相撞。
 * 块作为整体平移（块内布局不变）。
 */
function separateGroupBlocks(
  nodes: Node[],
  blocks: string[][],
  sizeOf: (n: Node) => Size,
  blockGap: number,
): Node[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const members = blocks.map((ids) => ids.filter((id) => byId.has(id))).filter((ids) => ids.length > 0)
  if (members.length < 2) return nodes

  const origins: { x: number; y: number }[] = []
  const rects: RectLike[] = members.map((ids) => {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const id of ids) {
      const n = byId.get(id)!
      const size = sizeOf(n)
      minX = Math.min(minX, n.position.x)
      minY = Math.min(minY, n.position.y)
      maxX = Math.max(maxX, n.position.x + size.width)
      maxY = Math.max(maxY, n.position.y + size.height)
    }
    origins.push({ x: minX, y: minY })
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
  })
  if (!relaxRects(rects, blockGap)) return nodes

  const shiftById = new Map<string, { dx: number; dy: number }>()
  members.forEach((ids, i) => {
    const dx = Math.round(rects[i].x - origins[i].x)
    const dy = Math.round(rects[i].y - origins[i].y)
    if (dx === 0 && dy === 0) return
    for (const id of ids) shiftById.set(id, { dx, dy })
  })
  if (shiftById.size === 0) return nodes
  return nodes.map((n) => {
    const shift = shiftById.get(n.id)
    return shift ? { ...n, position: { x: n.position.x + shift.dx, y: n.position.y + shift.dy } } : n
  })
}

/**
 * 紧凑化/降级路径的最小间距校正入口：先节点级分离，再把分组块拉开。
 * 两条路径的折行间距都必须不小于 MIN_NODE_GAP，过小会在出口被最小间距校正
 * 再次推开（预算与最终尺寸不一致），必须经过这里才能上画布。
 */
function applyLayoutMinGap(nodes: Node[], blocks: string[][], sizeOf: (n: Node) => Size): Node[] {
  const { nodes: separated, moved } = separateNodesByGap(nodes, sizeOf)
  if (!moved) return nodes
  return separateGroupBlocks(separated, blocks, sizeOf, COMPACT_LAYOUT_BLOCK_GAP)
}

/**
 * 在给定视口 + zoom 下限下能完整容纳的内容尺寸（取景边距口径与
 * canvasViewport.viewportForContent 一致）。这是紧凑化/降级布局的
 * 「首屏可读」收敛目标。
 */
export function readableContentSize(
  viewport: Size = COMPACT_LAYOUT_BASE_VIEWPORT,
  minZoom: number = COMPACT_LAYOUT_MIN_ZOOM,
  padding: number = CANVAS_FIT_PADDING,
): Size {
  const factor = 1 + Math.min(Math.max(padding, 0), 0.5)
  return {
    width: viewport.width / (factor * minZoom),
    height: viewport.height / (factor * minZoom),
  }
}

/** 是否需要对 ELK 结果做紧凑化收敛 */
export function needsCompaction(width: number, height: number, nodeCount: number): boolean {
  if (!(width > 0) || !(height > 0)) return false
  if (width > COMPACT_LAYOUT_TRIGGER_SPAN || height > COMPACT_LAYOUT_TRIGGER_SPAN) return true
  const aspect = width / height
  const band =
    aspect > COMPACT_LAYOUT_TRIGGER_ASPECT || aspect < 1 / COMPACT_LAYOUT_TRIGGER_ASPECT
  return band && nodeCount >= COMPACT_LAYOUT_TRIGGER_MIN_NODES && Math.max(width, height) > 2400
}

/** 块的局部排布结果：`local` 以块左上角为原点，`width/height` 是块的包围盒 */
interface BlockRect {
  ids: string[]
  local: Map<string, { x: number; y: number }>
  width: number
  height: number
}

/** 把一组节点的绝对坐标归一化成块局部坐标 */
function blockFromPositions(
  ids: string[],
  absPos: Map<string, { x: number; y: number }>,
  sizeById: Map<string, Size>,
): BlockRect {
  let minX = Infinity
  let minY = Infinity
  for (const id of ids) {
    const p = absPos.get(id)
    if (!p) continue
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { ids, local: new Map(), width: 0, height: 0 }
  }

  const local = new Map<string, { x: number; y: number }>()
  let maxX = 0
  let maxY = 0
  for (const id of ids) {
    const p = absPos.get(id)
    if (!p) continue
    const x = p.x - minX
    const y = p.y - minY
    const size = sizeById.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
    local.set(id, { x, y })
    maxX = Math.max(maxX, x + size.width)
    maxY = Math.max(maxY, y + size.height)
  }
  return { ids: [...local.keys()], local, width: maxX, height: maxY }
}

/**
 * 块内折行：沿主轴把 ELK 的「层」折成多行（LR）/ 多列（TB）。
 *
 * 只做重排不做重分层：同一层的节点仍是同一批、层内顺序（ELK 交叉优化的结果）
 * 与层的先后顺序都保持不变；层本身若在交叉轴上过长（一层里横向排了十几张卡片），
 * 该层会被切成多个连续的子列/子行，仍然紧挨着排。
 *
 * @param targetAspect 目标块纵横比（主轴尺寸 / 交叉轴尺寸）
 */
function foldBlock(
  block: BlockRect,
  sizeById: Map<string, Size>,
  direction: 'TB' | 'LR',
  targetAspect: number,
  spanCap: Size,
): BlockRect {
  // 两个及以下的块不值得折行（折了反而破坏连线直观性）
  if (block.ids.length <= 2) return block
  const lr = direction === 'LR'
  const mainOf = (s: Size) => (lr ? s.width : s.height)
  const crossOf = (s: Size) => (lr ? s.height : s.width)
  // 块内折行间距同步用最小间距地板（与布局出口校正一致，避免二次推开）
  const gap = MIN_NODE_GAP

  // 1) 按主轴坐标聚类成「车道」= ELK 的层（同层节点主轴坐标一致，8px 容差防抖）
  const lanes = new Map<number, string[]>()
  for (const id of block.ids) {
    const p = block.local.get(id)
    if (!p) continue
    const key = Math.round((lr ? p.x : p.y) / 8)
    const bucket = lanes.get(key)
    if (bucket) bucket.push(id)
    else lanes.set(key, [id])
  }
  const orderedLanes = [...lanes.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ids]) =>
      ids.sort((a, b) => {
        const pa = block.local.get(a)!
        const pb = block.local.get(b)!
        const primary = lr ? pa.y - pb.y : pa.x - pb.x
        return primary || pa.x - pb.x || pa.y - pb.y
      }),
    )

  // 2) 目标尺寸：按块的「节点面积」折算目标主轴/交叉轴预算
  let area = 0
  let widestMain = 0
  let widestCross = 0
  for (const id of block.ids) {
    const size = sizeById.get(id)
    if (!size) continue
    area += (mainOf(size) + gap) * (crossOf(size) + gap)
    widestMain = Math.max(widestMain, mainOf(size))
    widestCross = Math.max(widestCross, crossOf(size))
  }
  const aspect = Math.max(0.2, targetAspect)
  // 预算一律夹在跨度上限内：否则单块就能长过 6000，块间排布再优也收不回来
  const capMain = lr ? spanCap.width : spanCap.height
  const capCross = lr ? spanCap.height : spanCap.width
  const budgetMain = Math.min(capMain, Math.max(widestMain, Math.sqrt(area * aspect)))
  const budgetCross = Math.min(capCross, Math.max(widestCross, area / Math.max(budgetMain, 1)))

  // 3) 车道 → 单元：车道在交叉轴过长时切成多个连续单元（层内折行）
  const cells: { ids: string[]; main: number; cross: number }[] = []
  for (const laneIds of orderedLanes) {
    let chunk: string[] = []
    let chunkMain = 0
    let chunkCross = 0
    const flush = () => {
      if (chunk.length === 0) return
      cells.push({ ids: chunk, main: chunkMain, cross: chunkCross })
      chunk = []
      chunkMain = 0
      chunkCross = 0
    }
    for (const id of laneIds) {
      const size = sizeById.get(id)
      if (!size) continue
      const cross = crossOf(size)
      if (chunk.length > 0 && chunkCross + gap + cross > budgetCross) flush()
      chunkCross = chunk.length === 0 ? cross : chunkCross + gap + cross
      chunkMain = Math.max(chunkMain, mainOf(size))
      chunk.push(id)
    }
    flush()
  }

  // 4) 单元逐行铺开：主轴超预算就换行（新行在交叉轴方向推进）
  const positions = new Map<string, { x: number; y: number }>()
  let cursorMain = 0
  let bandCross = 0
  let bandCrossSize = 0
  for (const cell of cells) {
    if (cursorMain > 0 && cursorMain + gap + cell.main > budgetMain) {
      bandCross += bandCrossSize + gap
      cursorMain = 0
      bandCrossSize = 0
    }
    let cross = 0
    for (const id of cell.ids) {
      const size = sizeById.get(id)
      if (!size) continue
      positions.set(id, lr ? { x: cursorMain, y: bandCross + cross } : { x: bandCross + cross, y: cursorMain })
      cross += crossOf(size) + gap
    }
    cursorMain += cell.main + gap
    bandCrossSize = Math.max(bandCrossSize, cell.cross)
  }

  let width = 0
  let height = 0
  for (const [id, p] of positions) {
    const size = sizeById.get(id)
    if (!size) continue
    width = Math.max(width, p.x + size.width)
    height = Math.max(height, p.y + size.height)
  }
  return { ids: [...positions.keys()], local: positions, width, height }
}

interface Packing {
  offsets: { x: number; y: number }[]
  width: number
  height: number
}

/** 书架式排布：块按顺序铺进一行，行宽超限就换行 */
function shelfPack(blocks: BlockRect[], rowWidth: number, gap: number): Packing {
  const offsets: { x: number; y: number }[] = []
  let x = 0
  let y = 0
  let rowHeight = 0
  let width = 0
  blocks.forEach((block) => {
    if (x > 0 && x + block.width > rowWidth) {
      y += rowHeight + gap
      x = 0
      rowHeight = 0
    }
    offsets.push({ x, y })
    x += block.width + gap
    width = Math.max(width, x - gap)
    rowHeight = Math.max(rowHeight, block.height)
  })
  return { offsets, width, height: y + rowHeight }
}

/** 排布打分：纵横比偏离 + 超跨度惩罚（越小越好） */
function packingScore(width: number, height: number, spanCap: Size): number {
  const aspect = height > 0 ? width / height : 0
  const ratio = Math.abs(Math.log(Math.max(aspect, 1e-3) / COMPACT_LAYOUT_TARGET_ASPECT))
  const overshoot =
    Math.max(0, width - spanCap.width) / Math.max(spanCap.width, 1) +
    Math.max(0, height - spanCap.height) / Math.max(spanCap.height, 1)
  return ratio + overshoot * 4
}

/** 行宽候选搜索：选最接近目标纵横比的行宽（跨度超限仍有 overshoot 惩罚，但不再硬 cap ——
 *  硬 cap 在 spanCap.width 会把大块图锁死成「少块/行 → 行数堆叠」的高塔形，实测尺寸下
 *  正是 13000 高的成因；放开后「更宽一行」的候选能参与择优，由分数决定胜负） */
function chooseRowWidth(blocks: BlockRect[], gap: number, spanCap: Size): number {
  const widths = blocks.map((b) => b.width)
  const lo = Math.max(1, ...widths)
  const total = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, blocks.length - 1)
  const hi = Math.max(lo, total)
  let best = { score: Infinity, width: lo }
  for (let i = 0; i <= 24; i++) {
    const width = lo + ((hi - lo) * i) / 24
    const packed = shelfPack(blocks, width, gap)
    const score = packingScore(packed.width, packed.height, spanCap)
    if (score < best.score) best = { score, width }
  }
  return best.width
}

/**
 * 把 ELK 的绝对坐标收敛成紧凑矩形：分组分块 + 块内折行 + 块间书架排布。
 *
 * @param nodes 参与布局的业务节点（不含起止虚拟节点）
 * @param groups 有效分组（成员已按「首个声明组」过滤）
 * @param elkPositions ELK 输出的绝对坐标
 */
export function compactElkPositions(
  nodes: Node[],
  groups: ParsedGroup[],
  elkPositions: Map<string, { x: number; y: number }>,
  direction: 'TB' | 'LR',
  sizeOf: (node: Node) => Size,
  spanCap: Size = { width: COMPACT_LAYOUT_MAX_SPAN, height: COMPACT_LAYOUT_MAX_SPAN },
): Map<string, { x: number; y: number }> {
  const sizeById = new Map(nodes.map((n) => [n.id, sizeOf(n)]))
  const nodeIds = new Set(nodes.map((n) => n.id))

  // 分块：一个节点只归入首个包含它的组（与 ELK compound 分支同一口径）
  const baseBlocks: BlockRect[] = []
  const claimed = new Set<string>()
  for (const group of groups) {
    const ids = group.nodeIds.filter((id) => nodeIds.has(id) && !claimed.has(id))
    for (const id of ids) claimed.add(id)
    if (ids.length > 0) baseBlocks.push(blockFromPositions(ids, elkPositions, sizeById))
  }
  const rest = nodes.map((n) => n.id).filter((id) => !claimed.has(id))
  if (rest.length > 0) baseBlocks.push(blockFromPositions(rest, elkPositions, sizeById))
  if (baseBlocks.length === 0) return new Map()

  // 块内目标纵横比择优（折叠力度不同，最终整图纵横比不同）
  let best: { blocks: BlockRect[]; packing: Packing; score: number } | null = null
  for (const blockAspect of COMPACT_BLOCK_ASPECT_CANDIDATES) {
    const folded = baseBlocks.map((block) =>
      foldBlock(block, sizeById, direction, blockAspect, spanCap),
    )
    const rowWidth = chooseRowWidth(folded, COMPACT_LAYOUT_BLOCK_GAP, spanCap)
    const packing = shelfPack(folded, rowWidth, COMPACT_LAYOUT_BLOCK_GAP)
    const score = packingScore(packing.width, packing.height, spanCap)
    if (!best || score < best.score) best = { blocks: folded, packing, score }
  }

  const positions = new Map<string, { x: number; y: number }>()
  best!.blocks.forEach((block, index) => {
    const offset = best!.packing.offsets[index] ?? { x: 0, y: 0 }
    for (const [id, local] of block.local) {
      positions.set(id, { x: Math.round(offset.x + local.x), y: Math.round(offset.y + local.y) })
    }
  })
  return positions
}

async function layoutWithElk(
  nodes: Node[],
  edges: Edge[],
  options: AutoLayoutOptions,
  timeoutMs: number,
): Promise<{ nodes: Node[]; edges: Edge[] }> {
  const { direction = 'TB', groups, nodeSizeOverride } = options
  const effectiveNodeSize = (node: Node): Size =>
    nodeSizeOverride ?? nodeSize(node)

  const isTerminal = (id: string) => id === TERMINAL_START || id === TERMINAL_END

  // 有效分组：成员节点必须真实存在；一个节点只归入首个包含它的组，
  // 其余出现位置剔除（防止嵌套/重复分组把同一节点塞进多个 compound）
  const nodeIds = new Set(nodes.filter((n) => !isTerminal(n.id)).map((n) => n.id))
  const claimed = new Set<string>()
  const validGroups = (groups ?? [])
    .map((g) => ({
      ...g,
      nodeIds: g.nodeIds.filter((id) => nodeIds.has(id) && !claimed.has(id) && claimed.add(id)),
    }))
    .filter((g) => g.nodeIds.length > 0)

  // 仅 compound（分组）布局排除起止节点：无分组时扁平分层对 [*] 起止边
  // 处理正确且行为成熟，保持原样不引入布局漂移
  const excludeTerminals = validGroups.length > 0
  const terminalNodes = excludeTerminals ? nodes.filter((n) => isTerminal(n.id)) : []
  const flowNodes = excludeTerminals ? nodes.filter((n) => !isTerminal(n.id)) : nodes
  const flowEdges = excludeTerminals
    ? edges.filter((e) => !isTerminal(e.source) && !isTerminal(e.target))
    : edges

  // 节点尺寸只算一次：ELK 输入、紧凑化包围盒、重复检查都复用它
  const sizeById = new Map(flowNodes.map((n) => [n.id, effectiveNodeSize(n)]))
  const leafOf = (id: string): ElkNode => {
    const size = sizeById.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
    return { id, width: size.width, height: size.height }
  }

  const rootLayoutOptions: Record<string, string> = {
    'elk.algorithm': 'layered',
    'elk.direction': direction === 'LR' ? 'RIGHT' : 'DOWN',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.layered.layering.strategy': 'NETWORK_SIMPLEX',
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    // 尽量保留 Mermaid 中节点/连线的声明顺序，减少同层节点无意义交换
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.spacing.nodeNode': String(NODE_SEP),
    'elk.layered.spacing.nodeNodeBetweenLayers': String(RANK_SEP),
    'elk.spacing.edgeNode': '24',
    'elk.spacing.edgeEdge': '12',
    'elk.layered.spacing.edgeNodeBetweenLayers': '24',
    'elk.layered.spacing.edgeEdgeBetweenLayers': '12',
    'elk.separateConnectedComponents': 'true',
    'elk.padding': '[top=24,left=24,bottom=24,right=24]',
  }

  const graph: ElkNode = {
    id: 'root',
    layoutOptions: rootLayoutOptions,
    children: [],
    edges: flowEdges.map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  }

  if (validGroups.length > 0) {
    // 分组感知：每组建成 ELK compound node，INCLUDE_CHILDREN 让跨组边参与
    // 全局分层且坐标输出在根坐标系；布局后成员坐标是组内相对值，需累加
    // 祖先偏移拍平回绝对坐标
    rootLayoutOptions['elk.hierarchyHandling'] = 'INCLUDE_CHILDREN'
    // 组间空间必须容纳 GroupFrames 画出的框（PAD 32 + TITLE 40 + PAD 32）：
    // 同层相邻（LR=上下 / TB=左右）取 nodeNode=104，层间相邻取 betweenLayers=144。
    // 仅分组图覆盖：扁平图保持 28/64 不变。成员级间隙（104+72+32=208 纵向 /
    // 144+32+32=208+ 横向）恒大于框的两侧占用，分组框互不重叠。
    rootLayoutOptions['elk.spacing.nodeNode'] = '104'
    rootLayoutOptions['elk.layered.spacing.nodeNodeBetweenLayers'] = '144'
    graph.children = [
      ...validGroups.map((g) => ({
        id: `__group__${g.id}`,
        layoutOptions: {
          'elk.padding': `[top=${GROUP_PAD_TOP},left=${GROUP_PAD_SIDE},bottom=${GROUP_PAD_SIDE},right=${GROUP_PAD_SIDE}]`,
          // INCLUDE_CHILDREN 下 root 的 layoutOptions 不穿透 compound：
          // 组内层间距会掉到 ELK 默认 20px（配置的 64 未生效，卡片贴死），
          // 必须逐层重声明整套间距（与 root 扁平图的口径一致）。
          'elk.spacing.nodeNode': '28',
          'elk.layered.spacing.nodeNodeBetweenLayers': '64',
          'elk.spacing.edgeNode': '24',
          'elk.spacing.edgeEdge': '12',
          'elk.layered.spacing.edgeNodeBetweenLayers': '24',
          'elk.layered.spacing.edgeEdgeBetweenLayers': '12',
        },
        children: g.nodeIds.map(leafOf),
      })),
      ...flowNodes.filter((n) => !claimed.has(n.id)).map((n) => leafOf(n.id)),
    ]
  } else {
    graph.children = flowNodes.map((n) => leafOf(n.id))
  }

  const elk = await getElk()
  // 超时护栏（P-4）：worker 挂起时不能让画布永久等下去
  const layouted = await withTimeout(elk.layout(graph), timeoutMs)

  let layoutedNodesById = new Map<string, ElkNode>()
  const flatten = (children: ElkNode[] | undefined, offsetX: number, offsetY: number) => {
    for (const child of children ?? []) {
      const absX = offsetX + (child.x ?? 0)
      const absY = offsetY + (child.y ?? 0)
      if (child.children && child.children.length > 0) {
        flatten(child.children, absX, absY)
      } else {
        layoutedNodesById.set(child.id, { ...child, x: absX, y: absY })
      }
    }
  }
  flatten(layouted.children, 0, 0)
  const layoutedEdgesById = new Map((layouted.edges ?? []).map((edge) => [edge.id, edge]))

  // ELK 成功路径的紧凑化（perf P-5）：layered 布局遇到长链会铺成一条超长带
  //（59 节点/10 分组实测 20626×6309，首屏 zoom≈0.044，文字不可读）。
  // 超限时按「分组分块 + 块内折行 + 块间书架排布」收敛，节点被移动后旧的正交
  // 路由点必然失效，紧凑化后一律丢弃 routePoints 走贝塞尔曲线。
  const compactInput = flowNodes.filter((n) => !isTerminal(n.id))
  const elkBounds = (() => {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const [id, node] of layoutedNodesById) {
      if (isTerminal(id)) continue
      const size = sizeById.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      const x = node.x ?? 0
      const y = node.y ?? 0
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x + size.width)
      maxY = Math.max(maxY, y + size.height)
    }
    if (!Number.isFinite(minX)) return { width: 0, height: 0 }
    return { width: maxX - minX, height: maxY - minY }
  })()
  const compacted = needsCompaction(elkBounds.width, elkBounds.height, compactInput.length)
  if (compacted) {
    const elkPositions = new Map<string, { x: number; y: number }>()
    for (const node of compactInput) {
      const laid = layoutedNodesById.get(node.id)
      if (laid) elkPositions.set(node.id, { x: laid.x ?? 0, y: laid.y ?? 0 })
    }
    // 起止虚拟节点钉在内容两端（各占一格 + 一段 rank 间距），预留它们的跨度，
    // 保证「含起止节点」的最终包围盒也不超过上限。
    // 上限 =「首屏可读目标」：基准视口 + zoom 下限下能一屏装下的尺寸（见
    // COMPACT_LAYOUT_MAX_SPAN 注释 —— 固定 6000 在实测大卡片上收敛失败）。
    const readable = readableContentSize()
    const pinnedCount = nodes.filter((n) => isTerminal(n.id)).length
    const reserve = pinnedCount > 0 ? 2 * (NODE_WIDTH + RANK_SEP) : 0
    const spanCap = {
      width: Math.max(COMPACT_LAYOUT_MAX_SPAN, readable.width) - (direction === 'LR' ? reserve : 0),
      height: Math.max(COMPACT_LAYOUT_MAX_SPAN, readable.height) - (direction === 'TB' ? reserve : 0),
    }
    const compactPositions = compactElkPositions(
      compactInput,
      validGroups,
      elkPositions,
      direction,
      effectiveNodeSize,
      spanCap,
    )
    const next = new Map<string, ElkNode>()
    for (const [id, position] of compactPositions) {
      const size = sizeById.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      next.set(id, { id, x: position.x, y: position.y, width: size.width, height: size.height })
    }
    // 紧凑化后起止节点必须重新钉位（它们不参与分块）
    layoutedNodesById = next
  }

  // 起止节点钉位：__start__ 钉在图入口端（LR=最左列 / TB=最上行），
  // __end__ 钉在出口端，副轴对齐其邻居节点的平均中心，保证 [*] 永远在两端
  // 紧凑化后起止节点不在 layoutedNodesById 里，必须走钉位逻辑（否则回退 {0,0}）
  const pinnedTerminals = compacted ? nodes.filter((n) => isTerminal(n.id)) : terminalNodes
  const terminalPositions = new Map<string, { x: number; y: number }>()
  if (pinnedTerminals.length > 0 && layoutedNodesById.size > 0) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const [, n] of layoutedNodesById) {
      minX = Math.min(minX, n.x ?? 0)
      minY = Math.min(minY, n.y ?? 0)
      maxX = Math.max(maxX, (n.x ?? 0) + (n.width ?? 0))
      maxY = Math.max(maxY, (n.y ?? 0) + (n.height ?? 0))
    }
    const neighborCenter = (id: string): { cx: number; cy: number } => {
      const neighborIds =
        id === TERMINAL_START
          ? edges.filter((e) => e.source === id).map((e) => e.target)
          : edges.filter((e) => e.target === id).map((e) => e.source)
      const centers = neighborIds
        .map((nid) => layoutedNodesById.get(nid))
        .filter((n): n is ElkNode => !!n)
        .map((n) => ({ cx: (n.x ?? 0) + (n.width ?? 0) / 2, cy: (n.y ?? 0) + (n.height ?? 0) / 2 }))
      if (centers.length === 0) return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 }
      return {
        cx: centers.reduce((s, c) => s + c.cx, 0) / centers.length,
        cy: centers.reduce((s, c) => s + c.cy, 0) / centers.length,
      }
    }
    for (const t of pinnedTerminals) {
      const size = effectiveNodeSize(t)
      const center = neighborCenter(t.id)
      let position: { x: number; y: number }
      if (direction === 'LR') {
        position =
          t.id === TERMINAL_START
            ? { x: minX - size.width - RANK_SEP, y: center.cy - size.height / 2 }
            : { x: maxX + RANK_SEP, y: center.cy - size.height / 2 }
      } else {
        position =
          t.id === TERMINAL_START
            ? { x: center.cx - size.width / 2, y: minY - size.height - RANK_SEP }
            : { x: center.cx - size.width / 2, y: maxY + RANK_SEP }
      }
      terminalPositions.set(t.id, position)
    }
  }

  const layoutedNodes = nodes.map((node) => {
    if (isTerminal(node.id)) {
      // 分组布局：起止节点被排除在 ELK 之外，用钉位坐标（钉在两端）
      const pinned = terminalPositions.get(node.id)
      if (pinned) {
        return { ...node, position: { x: Math.round(pinned.x), y: Math.round(pinned.y) } }
      }
      // 无分组：起止节点参与了 ELK 布局，必须取 ELK 算出的坐标。
      // 曾一律回退 {0,0}，导致画布上「开始」与「结束」叠在原点重叠
      //（terminalPositions 在无分组时是空 Map，ELK 结果被丢弃）
      const laidTerminal = layoutedNodesById.get(node.id)
      return {
        ...node,
        position: {
          x: Math.round(laidTerminal?.x ?? 0),
          y: Math.round(laidTerminal?.y ?? 0),
        },
      }
    }
    const layoutedNode = layoutedNodesById.get(node.id)
    return {
      ...node,
      position: {
        x: Math.round(layoutedNode?.x ?? 0),
        y: Math.round(layoutedNode?.y ?? 0),
      },
    }
  })

  // 紧凑化后的块内折行间距虽已取 MIN_NODE_GAP，但历史快照/自定义尺寸仍可能
  // 出现贴死的卡片：出口做最小间距校正（节点级 + 分组块级）兜底。
  // 出口做最小间距校正（节点级 + 分组块级）。不紧凑时 ELK 原生间距（28/64）已足够。
  const restIds = flowNodes.filter((n) => !claimed.has(n.id)).map((n) => n.id)
  const layoutBlocks = [...validGroups.map((g) => g.nodeIds), ...(restIds.length > 0 ? [restIds] : [])]
  const finalNodes = compacted
    ? applyLayoutMinGap(layoutedNodes, layoutBlocks, effectiveNodeSize)
    : layoutedNodes

  const layoutedEdges = edges.map((edge) => {
    const data = { ...(edge.data ?? {}) } as Record<string, unknown>
    delete data.routePoints
    // 紧凑化移动过节点：ELK 的路由点已失效，直接回退贝塞尔曲线
    if (compacted) return { ...edge, data }

    const points = layoutedEdgesById.get(edge.id)
      ? routePoints(layoutedEdgesById.get(edge.id)!)
      : undefined
    if (points && points.length >= 2) {
      data.routePoints = points
    }

    return { ...edge, data }
  })

  return { nodes: finalNodes, edges: layoutedEdges }
}
