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

  const sizes = new Map<string, Size>()
  const leafOf = (id: string): ElkNode => {
    const size = effectiveNodeSize(flowNodes.find((n) => n.id === id)!)
    sizes.set(id, size)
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
  const layouted = await elk.layout(graph)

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
