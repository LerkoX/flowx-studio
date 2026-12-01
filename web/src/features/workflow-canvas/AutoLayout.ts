import ELK, { type ELK as ElkApi, type ElkExtendedEdge, type ElkNode, type ElkPoint } from 'elkjs/lib/elk-api.js'
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url'
import type { Node, Edge } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'

// 起止虚拟节点（[*] 映射的 __start__/__end__）不进 ELK：compound 分组布局下，
// 根层级的起止节点连向组内节点的跨层级边会打乱 ELK 全局分层
//（INCLUDE_CHILDREN 对跨层级边的层分配有已知缺陷，[*] 会被夹到中间列）。
// 改为只对业务节点做 ELK 布局，起止节点布局后手动钉在图的两端；
// 起止边不带 routePoints，GradientEdge 自动回退贝塞尔曲线。
const TERMINAL_START = '__start__'
const TERMINAL_END = '__end__'

const NODE_WIDTH = 220
const NODE_HEIGHT = 100
const RANK_SEP = 64
const NODE_SEP = 28

// 分组内边距：与 GroupFrames 的 PAD/TITLE_H 对齐（顶部多留标题胶囊高度），
// 使 ELK 算出的组边界与前端按成员位置画的框基本一致
const GROUP_PAD_SIDE = 20
const GROUP_PAD_TOP = 50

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
}

/** 布局降级原因：timeout=ELK 超时未返回；layout-error=ELK 抛错/worker 崩溃 */
export type LayoutDegradedReason = 'timeout' | 'layout-error'

export interface AutoLayoutResult {
  nodes: Node[]
  edges: Edge[]
  /** 出现时表示本次结果的坐标来自估算布局（不是 ELK），调用方可据此提示/跳过落地 */
  degraded?: LayoutDegradedReason
}

// ELK 布局超时护栏：worker 挂起（或极大数据量）时 `elk.layout()` 可能永不 resolve，
// 早期版本没有任何超时，画布会永久停在上一次的布局上（节点挤成一团且无任何提示）。
// 5s 已远高于正常大图（200 节点）的布局耗时（几十~几百 ms）
export const AUTO_LAYOUT_TIMEOUT_MS = 5000

/** 布局超时错误（可识别类型：调用方/日志据此区分超时与真实布局错误） */
export class LayoutTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`ELK layout timed out after ${timeoutMs}ms`)
    this.name = 'LayoutTimeoutError'
  }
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
  const timeoutMs = options.timeoutMs ?? AUTO_LAYOUT_TIMEOUT_MS
  try {
    return await layoutWithElk(nodes, edges, options, timeoutMs)
  } catch (err) {
    // 布局失败不能炸掉整张图：降级为估算布局（分层网格），由调用方决定是否提示。
    // 早期版本把这条错误冒泡到「图解析」的 catch，用户看到的是「图语法错误」
    //（P-3 的误报），且画布被整个清空——现在解析与布局是两条独立通路
    const degraded: LayoutDegradedReason =
      err instanceof LayoutTimeoutError || (err as Error | null)?.name === 'LayoutTimeoutError'
        ? 'timeout'
        : 'layout-error'
    console.warn(`[autoLayout] falling back to estimated layout (${degraded}):`, err)
    return { ...estimateLayout(nodes, edges, options), degraded }
  }
}

/**
 * 估算布局（降级路径）：按最长路径分层 + 层内顺序排布，不做交叉优化也不路由连线。
 *
 * 目标是「ELK 不可用时画布仍可见、可操作、可再重试」，而不是与 ELK 竞争质量：
 * 节点按有向边分层（环上节点归入最后一层），层内按原始顺序纵向/横向排开。
 */
export function estimateLayout(
  nodes: Node[],
  edges: Edge[],
  options: AutoLayoutOptions = {},
): { nodes: Node[]; edges: Edge[] } {
  const { direction = 'TB', nodeSizeOverride } = options
  const sizeOf = (node: Node): Size => nodeSizeOverride ?? nodeSize(node)
  const ids = new Set(nodes.map((n) => n.id))

  const indegree = new Map<string, number>()
  const success: Record<string, string[]> = {}
  for (const n of nodes) {
    indegree.set(n.id, 0)
    success[n.id] = []
  }
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue
    success[e.source].push(e.target)
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1)
  }

  // 最长路径分层（Kahn），环上残留节点统一补到最后一层
  const layer = new Map<string, number>()
  const queue = nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id)
  const expanded = new Set(queue)
  for (const id of queue) layer.set(id, 0)
  let cursor = 0
  while (cursor < queue.length) {
    const id = queue[cursor++]
    const current = layer.get(id) ?? 0
    for (const next of success[id] ?? []) {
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
  for (const n of nodes) {
    if (!layer.has(n.id)) layer.set(n.id, 0)
    maxLayer = Math.max(maxLayer, layer.get(n.id) ?? 0)
  }
  // 环上节点（Kahn 无法展开）统一补到最后一层，避免与入口节点叠在原点
  for (const n of nodes) if (!expanded.has(n.id)) layer.set(n.id, maxLayer)

  // 层内顺序：保持输入顺序（Mermaid 声明序），空层不占位
  const byLayer = new Map<number, string[]>()
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0
    const bucket = byLayer.get(l)
    if (bucket) bucket.push(n.id)
    else byLayer.set(l, [n.id])
  }
  const sizeById = new Map(nodes.map((n) => [n.id, sizeOf(n)]))
  const orderedLayers = [...byLayer.entries()].sort((a, b) => a[0] - b[0])

  const positions = new Map<string, { x: number; y: number }>()
  let offset = 0
  for (const [, memberIds] of orderedLayers) {
    const sizes = memberIds.map((id) => sizeById.get(id)!)
    const maxW = Math.max(...sizes.map((s) => s.width), NODE_WIDTH)
    const maxH = Math.max(...sizes.map((s) => s.height), NODE_HEIGHT)
    if (direction === 'LR') {
      let y = 0
      memberIds.forEach((id, i) => {
        positions.set(id, { x: offset, y })
        y += sizes[i].height + NODE_SEP
      })
      offset += maxW + RANK_SEP
    } else {
      let x = 0
      memberIds.forEach((id, i) => {
        positions.set(id, { x, y: offset })
        x += sizes[i].width + NODE_SEP
      })
      offset += maxH + RANK_SEP
    }
  }

  return {
    nodes: nodes.map((node) => {
      const p = positions.get(node.id) ?? { x: 0, y: 0 }
      return { ...node, position: { x: Math.round(p.x), y: Math.round(p.y) } }
    }),
    // 估算布局不路由连线：清掉旧 routePoints，让 GradientEdge 回退贝塞尔曲线
    edges: edges.map((edge) => {
      const data = { ...(edge.data ?? {}) } as Record<string, unknown>
      delete data.routePoints
      return { ...edge, data }
    }),
  }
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

  // 按 id 建索引，避免 leafOf 里对每个节点做一次线性查找（O(N²) → O(N)）
  const nodeById = new Map(flowNodes.map((n) => [n.id, n]))
  const leafOf = (id: string): ElkNode => {
    const node = nodeById.get(id)
    const size = node ? effectiveNodeSize(node) : { width: NODE_WIDTH, height: NODE_HEIGHT }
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
    graph.children = [
      ...validGroups.map((g) => ({
        id: `__group__${g.id}`,
        layoutOptions: {
          'elk.padding': `[top=${GROUP_PAD_TOP},left=${GROUP_PAD_SIDE},bottom=${GROUP_PAD_SIDE},right=${GROUP_PAD_SIDE}]`,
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

  const layoutedNodesById = new Map<string, ElkNode>()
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

  // 起止节点钉位：__start__ 钉在图入口端（LR=最左列 / TB=最上行），
  // __end__ 钉在出口端，副轴对齐其邻居节点的平均中心，保证 [*] 永远在两端
  const terminalPositions = new Map<string, { x: number; y: number }>()
  if (terminalNodes.length > 0 && layoutedNodesById.size > 0) {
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
    for (const t of terminalNodes) {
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

  const layoutedEdges = edges.map((edge) => {
    const data = { ...(edge.data ?? {}) } as Record<string, unknown>
    delete data.routePoints

    const points = layoutedEdgesById.get(edge.id)
      ? routePoints(layoutedEdgesById.get(edge.id)!)
      : undefined
    if (points && points.length >= 2) {
      data.routePoints = points
    }

    return { ...edge, data }
  })

  return { nodes: layoutedNodes, edges: layoutedEdges }
}
