import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  useNodesState,
  useEdgesState,
  useReactFlow,
  useStoreApi,
  ReactFlowProvider,
  type Node,
  type Edge,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import GlowNode from '@/components/GlowNode'
import TerminalNode from '@/components/TerminalNode'
import GradientEdge from '@/components/GradientEdge'
import { autoLayout, type LayoutDegradedReason } from './AutoLayout'
import { computeFlowHighlight } from './flowHighlight'
import {
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  MULTI_SELECTION_KEY_CODES,
  RELAYOUT_REFIT_COALESCE_MS,
  PROGRAMMATIC_MOVE_GUARD_MS,
  RELAYOUT_REFIT_USER_GRACE_MS,
  CANVAS_LOD_MIN_NODES,
  canvasFitPadding,
  nextLowZoomState,
  nodeIntersectsViewport,
  visibleWorldRect,
  shouldRefitAfterRelayout,
  viewportForContent,
  type CanvasBounds,
  type NodeWorldRect,
} from './canvasViewport'
import { useTouchGestureWatchdog } from './useTouchGestureWatchdog'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useExecutionStore, selectActiveRun } from '@/stores/executionStore'
import { syncCanvasStatusesFromExecutionNodes, selectExecutionAndSync } from './executionSelection'
import { onCanvasFocus } from './canvasFocus'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { parseWorkflowGraph, parseParamSources, type ParsedGroup } from '@/utils/mermaidParser'
import { nodeStatusClass } from '@/utils/nodeStatusClass'
import yaml from 'js-yaml'
import GroupFrames from './GroupFrames'
import { updateWorkflow, getWorkflow, getWorkflowExecutors, getExecutions, getExecution, getExecutionMedia, continueExecution } from '@/services/workflowService'
import { resolveNodes } from '@/services/nodeService'
import type { NodeDefinition } from '@/types/node'
import type { ExecutorResolutionResult, NodeRuntimeData, OutputIncompleteReason } from '@/types/workflow'
import { useEventStream } from '@/services/eventService'
import { ApiError } from '@/services/api'
import { toast } from '@/stores/toastStore'
import type { ExecutionLog, ExecutionStatus } from '@/types/execution'
import { ArrowUpDown, ArrowLeftRight, Eye, LockKeyholeOpen, History, FoldVertical, UnfoldVertical } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const nodeTypes = { glowNode: GlowNode, terminalNode: TerminalNode }
const edgeTypes = { gradientEdge: GradientEdge }

// 预览帧节流窗口（perf P-14）：GPU 生成期同一节点可达 1~10 fps，逐帧写 store 会让
// widget 的 <img>/canvas 每帧重新解码。合并到 ~5fps（窗口内只保留最后一帧，trailing），
// 最后一帧一定会送达，中间帧仅用于推进进度条
const NODE_PREVIEW_THROTTLE_MS = 200

// 实测尺寸重排的防抖窗口：收缩/展开会让 ResizeObserver 在 300ms 过渡里连续上报
// 中间尺寸，等尺寸稳定再跑 ELK，避免中间态布局反复落地
const MEASURED_LAYOUT_DEBOUNCE_MS = 120
// 节点参数防抖持久化的挂起冲刷句柄（模块级，画布单实例）
// 运行流水线从 DB 读 YAML：800ms 防抖窗口内点击运行会拿到旧参数，
// 运行前必须 await flushNodeParamsPersist() 把挂起的 PUT 立即落库
let pendingParamsFlush: (() => Promise<void>) | null = null

/** 冲刷节点参数写回的防抖持久化；无挂起变更时立即返回 */
export async function flushNodeParamsPersist(): Promise<void> {
  if (pendingParamsFlush) await pendingParamsFlush()
}

const statusMap: Record<string, string> = {
  running: 'running',
  success: 'success',
  failed: 'failed',
}

// 判断边是否处于活跃（高亮）状态：目标节点 running 时，只有「目标上一轮结束后
// 又完成过一次」的源节点入边才亮——循环图中可区分正向边与回边的真实触发来源；
// 无时间戳数据（打开历史执行/中途进入运行）时回退为「目标运行即亮」
function isEdgeActive(
  edge: Edge,
  statuses: Record<string, string>,
  completedAt: Record<string, number>,
  prevCompletedAt: Record<string, number>,
): boolean {
  if (statuses[edge.target] !== 'running') return false
  if (Object.keys(completedAt).length === 0) return true
  const sourceAt = completedAt[edge.source]
  if (!sourceAt) return false
  return sourceAt > (prevCompletedAt[edge.target] ?? 0)
}

// 判断边是否已走过（实线）：两端当前都成功，或两端都曾真实完成过。
// 完成时间戳只在真实 running → 终态时更新（循环迭代中跳过上游节点
// 重发的 node_complete 不污染），且只增不减——因此循环体外的入环边在
// 目标节点重跑（running）期间保持实线，不会回退成 idle 流动虚线
function isEdgeTraversed(
  source: string,
  target: string,
  statuses: Record<string, string>,
  completedAt: Record<string, number>,
): boolean {
  if (statuses[source] === 'success' && statuses[target] === 'success') return true
  return completedAt[source] !== undefined && completedAt[target] !== undefined
}

// 判断边是否「即将被走」（就绪态）：源节点已完成、目标节点还没轮到。
// 这类边此前和「完全未涉及」的边一样是 idle 灰，执行时看不出流程前沿在哪；
// 现在单独给琥珀色静态虚线（用户 2026-12-07 要求按状态区分连线颜色）。
// 目标已是 success/running/failed/skipped 都不算就绪：分别由 traversed /
// animated / failed / skipped 档表达，避免一档颜色覆盖两种语义。
export function isEdgeReady(source: string, target: string, statuses: Record<string, string>): boolean {
  if (statuses[source] !== 'success') return false
  const targetStatus = statuses[target]
  if (targetStatus === undefined || targetStatus === '') return true
  return targetStatus === 'idle' || targetStatus === 'pending'
}

// ── YAML → 画布视图（一次解析，多处复用）──────────────────────────────────────
// 此前同一份 YAML 会被 parseNodeRefs / parseNodeNames / parseNodeParams /
// parseParamSources（内部又调 parseNodeNames）+ parseWorkflowGraph 各自 yaml.load 一遍，
// 「改一个节点参数」就是 6~7 次全量解析。这里一次解析出画布需要的全部派生信息，
// 并顺带算出「图结构签名」——参数写回时签名不变，从而跳过解析与布局。
// 参数来源（paramSources）仍复用 mermaidParser 的实现（需要模板解析，且只在 YAML 变化时算一次）。

interface CanvasDocView {
  /** 本次解析的 YAML 原文（供 parseWorkflowGraph 复用，避免二次 load） */
  yamlConfig: string
  graphType: 'stateDiagram' | 'flowchart' | 'unknown'
  nodeRefs: Record<string, string>
  nodeNames: Record<string, string>
  nodeParams: Record<string, Record<string, string>>
  /**
   * 图结构签名：**只有它变化才需要重跑 mermaid 解析 + ELK 布局**。
   * 组成（节点参数值刻意排除在外，参数写回走轻量 data 补丁）：
   *  1. 图类型 + Graph 段内容（逐行去尾部空白、丢空行）—— 覆盖节点/边/边标签/
   *     起止标记/subgraph 分组的全部变化；
   *  2. Nodes 键集合 + 每节点的 nodeRef / name / executor —— 决定节点包 ui、图标、
   *     标题与执行器徽章（新增/删除/改名/换包都属结构变化）；
   *  3. 顶层 Executors 段 —— 执行器徽章的实例信息（type/host/image）。
   * 条目排序 + \u0000 分隔：同一结构不同书写顺序得到同一签名。
   */
  structKey: string
}

function detectGraphType(graphText: string): CanvasDocView['graphType'] {
  const firstLine = graphText.trim().split('\n', 1)[0]?.trim() ?? ''
  if (/^(flowchart|graph)(\s|$)/.test(firstLine)) return 'flowchart'
  if (/^state(Diagram|Diagram-v2)?(\s|$)/.test(firstLine)) return 'stateDiagram'
  return 'unknown'
}

// 逐行去尾部空白并丢弃空行：yaml.dump 重写导致的排版差异不该触发重排
function normalizeGraphText(graphText: string): string {
  return graphText
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => line.trim() !== '')
    .join('\n')
}

function stringifyUnknown(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 解析 YAML 得到画布视图；YAML 不是对象时返回 null（交由 parseWorkflowGraph 报错） */
function parseCanvasDoc(yamlConfig: string): CanvasDocView | null {
  let doc: Record<string, unknown> | undefined
  try {
    doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
  } catch {
    return null
  }
  if (!doc || typeof doc !== 'object') return null

  const graphText = typeof (doc.Graph ?? doc.graph) === 'string' ? ((doc.Graph ?? doc.graph) as string) : ''
  const graphType = detectGraphType(graphText)
  const nodeRefs: Record<string, string> = {}
  const nodeNames: Record<string, string> = {}
  const nodeParams: Record<string, Record<string, string>> = {}
  const nodeSigs: string[] = []

  const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
  if (nodes && typeof nodes === 'object') {
    for (const [id, def] of Object.entries(nodes)) {
      if (!def || typeof def !== 'object') continue
      const nodeDef = def as Record<string, unknown>
      const config = (nodeDef.config as Record<string, unknown> | undefined) ?? {}
      const ref = config.nodeRef ?? nodeDef.nodeRef
      if (typeof ref === 'string' && ref) nodeRefs[id] = ref
      const name = nodeDef.name
      if (typeof name === 'string' && name) nodeNames[id] = name
      const raw = config.params
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const params: Record<string, string> = {}
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          // 与 mermaidParser.parseNodeParams 同语义：标量统一转 string
          params[k] = typeof v === 'string' ? v : String(v)
        }
        if (Object.keys(params).length > 0) nodeParams[id] = params
      }
      const executor = config.executor ?? nodeDef.executor
      nodeSigs.push(
        [id, typeof ref === 'string' ? ref : '', typeof name === 'string' ? name : '', stringifyUnknown(executor)].join(
          '\u0001',
        ),
      )
    }
  }

  const structKey = [
    graphType,
    normalizeGraphText(graphText),
    nodeSigs.sort().join('\n'),
    stringifyUnknown(doc.Executors ?? doc.executors),
  ].join('\u0000')

  return { yamlConfig, graphType, nodeRefs, nodeNames, nodeParams, structKey }
}

// nodeRef 集合签名：resolve 节点定义的 effect 依赖它（图边变化不必重取定义）
function nodeRefsKey(nodeRefs: Record<string, string>): string {
  return [...new Set(Object.values(nodeRefs))].sort().join('|')
}

// 节点定义回包是否与本地一致（一致则保持原对象，切断「resolve → 再解析」那一轮）
function sameNodeDefs(
  prev: Record<string, NodeDefinition | null>,
  next: Record<string, NodeDefinition | null>,
): boolean {
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length !== nextKeys.length) return false
  for (const key of nextKeys) {
    const a = prev[key]
    const b = next[key]
    if (a === b) continue
    if (!a || !b) return false
    // ui/icon 等派生字段跟随节点包更新（updatedAt）变化，比较这三项即可
    if (a.id !== b.id || a.name !== b.name || a.updatedAt !== b.updatedAt) return false
  }
  return true
}

// 注入节点 data 的执行器徽章字段（图重建与增量到达都走这里，保持一致）
function executorFieldsFor(
  nodeId: string,
  info: ExecutorResolutionResult | null,
  incomplete: Record<string, OutputIncompleteReason>,
) {
  const executor = info?.nodes?.[nodeId]
  const executorInstance = executor?.executor ? info?.executors?.[executor.executor] : undefined
  return {
    executor,
    executorInstance,
    outputIncomplete: incomplete[nodeId],
  }
}

// ── 运行期数据注入（perf P-10）───────────────────────────────────────────────
// xyflow 的 nodes 是 state：定向补丁必须生成新数组，但**只替换目标节点对象**——
// 其余节点保持引用相等，GlowNode/TerminalNode 的 memo 因此整片跳过（旧实现每次
// 预览帧都对全部节点做一遍 data 映射并让所有节点对象换代，连带整图重建 reconcile）。

/** 把一份运行时数据合并进单个节点；无变化时返回 null（调用方可保持原引用） */
function patchedRuntimeNode(node: Node, runtime: NodeRuntimeData | undefined): Node | null {
  const cur = node.data as Record<string, unknown>
  const inputs = runtime?.inputs
  const outputs = runtime?.outputs
  const preview = runtime?.preview
  const media = runtime?.media
  // 引用未变直接跳过：store 的 merge 写只对真正变化的节点换新对象
  if (
    cur.inputs === inputs &&
    cur.outputs === outputs &&
    cur.preview === preview &&
    cur.media === media
  ) {
    return null
  }
  return { ...node, data: { ...cur, inputs, outputs, preview, media } }
}

/**
 * 定向补丁：只更新 nodeId 对应的节点（其余节点对象引用不变）。
 * 返回原数组表示无变化——调用方据此跳过 setNodes 的 re-render。
 */
export function syncRuntimeDataForNode(
  nodes: Node[],
  nodeId: string,
  runtime: NodeRuntimeData | undefined,
): Node[] {
  const index = nodes.findIndex((n) => n.id === nodeId)
  if (index < 0) return nodes
  const patched = patchedRuntimeNode(nodes[index], runtime)
  if (!patched) return nodes
  const next = nodes.slice()
  next[index] = patched
  return next
}

/**
 * 布局结果落地时保留选中态。
 *
 * 布局产物（ELK 重排 / 图重新解析）是全新节点对象，`selected` 不在其中：
 * 直接 setNodes 会把用户刚点中的节点静默取消选中（画布看上去「点了一下又灭了」）。
 * 这里按 id 把上一份节点的 selected 搬过来；未变化的节点保持原引用，
 * 避免整图节点对象换代导致 GlowNode 全量重渲染。
 */
export function carryNodeSelection(next: Node[], prev: Node[]): Node[] {
  if (prev.length === 0) return next
  const selectedIds = new Set(prev.filter((n) => n.selected).map((n) => n.id))
  if (selectedIds.size === 0) return next
  return next.map((n) => {
    const shouldSelect = selectedIds.has(n.id)
    if (!!n.selected === shouldSelect) return n
    return { ...n, selected: shouldSelect }
  })
}

/** 全表兜底同步（冷路径）：逐节点比引用，只替换真正变化的节点对象 */
export function syncRuntimeDataForAll(
  nodes: Node[],
  runtimeMap: Record<string, NodeRuntimeData>,
): Node[] {
  let next: Node[] | null = null
  for (let i = 0; i < nodes.length; i++) {
    const patched = patchedRuntimeNode(nodes[i], runtimeMap[nodes[i].id])
    if (!patched) continue
    if (!next) next = nodes.slice()
    next[i] = patched
  }
  return next ?? nodes
}

function WorkflowCanvasInner({
  action,
  onShowHistory,
}: {
  action?: React.ReactNode
  onShowHistory?: () => void
}) {
  const { t, i18n } = useTranslation()
  // 布局降级提示（P-3/P-4）：解析失败与布局失败是两条独立通路，文案必须分开——
  // 旧实现把 ELK 超时/崩溃冒泡到解析的 catch，用户看到的是「图语法错误」而画布被清空。
  // 同一会话每类原因只提示一次：布局在每次节点尺寸变化时都可能重试，不能反复弹
  const layoutNotifyRef = useRef<Set<LayoutDegradedReason>>(new Set())
  // 语言经 ref 读取：回调保持稳定引用（否则切换语言会让解析 effect 依赖变化而重跑整图）
  const langRef = useRef(i18n.language)
  langRef.current = i18n.language
  const notifyLayoutDegraded = useCallback(
    (reason: LayoutDegradedReason) => {
      if (layoutNotifyRef.current.has(reason)) return
      layoutNotifyRef.current.add(reason)
      const en = (langRef.current || 'zh-CN').startsWith('en')
      toast.error(
        reason === 'timeout'
          ? en
            ? 'Graph layout timed out — showing an estimated layout.'
            : '自动布局超时，已降级为估算布局；可切换布局方向或收缩/展开节点重试'
          : en
            ? 'Graph layout failed — showing an estimated layout.'
            : '自动布局失败，已降级为估算布局（图结构本身已正确解析）',
      )
    },
    [],
  )
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([])
  // flowchart subgraph 分组（stateDiagram 图恒为空数组，不渲染分组框）
  const [graphGroups, setGraphGroups] = useState<ParsedGroup[]>([])
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([])
  const [direction, setDirection] = useState<'TB' | 'LR'>('LR')
  // preview：只能平移画布、切换布局方向；edit：额外可拖动节点、编辑参数
  const [mode, setMode] = useState<'preview' | 'edit'>('preview')
  // 解析 effect 不能依赖 mode（切换模式重跑 mermaid+dagre 会丢失手动拖动的位置），
  // 构建节点 data 时通过 ref 读当前模式；mode 变化由独立 effect 同步 data.interactive
  const modeRef = useRef(mode)
  modeRef.current = mode
  // 当前画布节点/边镜像：图解析回调是异步的，diff 增删节点时不能用渲染闭包快照
  const nodesRef = useRef<Node[]>([])
  const edgesRef = useRef<Edge[]>([])
  // 分组镜像：实测尺寸重排的 effect 依赖不含 graphGroups，经 ref 读最新值
  const graphGroupsRef = useRef<ParsedGroup[]>([])
  graphGroupsRef.current = graphGroups
  // 外部更新（workflow.updated SSE）回读最新流水线定义的防抖句柄
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 新增节点逐个入场期间为 true：暂停「实测尺寸重排」，避免部分图重排抖动
  const staggeringRef = useRef(false)
  // 实测尺寸重排的去重 key（不含位置，重排只改 position 不会循环）。
  // 语义是「**已经落地**的尺寸集合」，只有布局真正应用后才写入——详见实测重排 effect
  const layoutKeyRef = useRef('')
  // 布局代次（perf P-5 竞态）：画布有两条独立的布局通路——
  // ① 图重建（解析 effect，用估算尺寸）② 实测尺寸重排（尺寸变化防抖）。
  // 两条通路各自 await 一次 async 布局，谁先返回谁先写位置；于是旧请求晚到就会
  // 覆盖新结果（E2E round4 实测：超时降级的紧凑布局先落地，随后用估算尺寸算完的
  // 旧布局又把它盖掉）。用「领票 → 落地验票」保证**后发者优先**：
  // 每次发起布局领一张单调递增的票，落地时票号若小于已落地的最大票号，
  // 说明更新的布局已经写过位置，本次结果直接丢弃。
  const layoutTicketRef = useRef(0)
  const appliedLayoutTicketRef = useRef(0)
  const claimLayoutTicket = useCallback(() => {
    layoutTicketRef.current += 1
    return layoutTicketRef.current
  }, [])
  const commitLayoutTicket = useCallback((ticket: number) => {
    // 过期结果：更新的布局（票号更大）已经落地过，本次不得写回
    if (ticket < appliedLayoutTicketRef.current) return false
    appliedLayoutTicketRef.current = ticket
    return true
  }, [])
  // 请求一次实测重排的信号：入场/退场 stagger 动画期间实测重排被跳过，
  // 动画结束后靠它再触发一次（此时尺寸已稳定，不能只清 key 等状态变化）
  const [layoutEpoch, setLayoutEpoch] = useState(0)
  const { fitView, setCenter, getZoom, setViewport, getNodesBounds } = useReactFlow()
  const flowStore = useStoreApi()
  const isMobile = useIsMobile()
  // 画布根容器：幽灵手势看门狗在其内定位 .react-flow__renderer
  const canvasRootRef = useRef<HTMLDivElement>(null)
  // d3-zoom 幽灵手势看门狗（移动端）：捏合后 touchend 丢失会导致单指拖动被当成
  // 双指缩放，所有手指离屏后手势仍存活时强制收尾（详见 hook 注释）
  useTouchGestureWatchdog(isMobile, canvasRootRef)
  // isMobile 经 ref 读取：取景回调保持稳定引用（否则跨断点时解析 effect 依赖变化会重跑整图）
  const isMobileRef = useRef(isMobile)
  isMobileRef.current = isMobile

  // ---- 低缩放 LOD（perf：大图全图取景的媒体光栅化治理）----
  // 实测：233 节点全图取景 zoom≈0.06，610 img / 466 video 同时参与光栅化
  // （位图内存 ~1.1GB），缩放每帧重合成 → 卡顿。zoom 低于阈值时在画布根打
  // data-zoom-low，widget 内容区 content-visibility:hidden 整块跳过渲染
  // （不卸载、状态保留、放大即恢复）。单例订阅 + rAF 节流：缩放动画每帧只写
  // 一次 DOM 属性，不触发任何 React 重渲染；迟滞区间防临界点抖动。
  //
  // 叠加节点数门槛（CANVAS_LOD_MIN_NODES）：小/中图永不触发 LOD——避免
  // 「明明是能看清的小画布却被隐藏内容」。节点数读 nodesRef（图重建时同步更新）。
  useEffect(() => {
    const root = canvasRootRef.current
    if (!root) return
    let low = false
    let raf = 0
    const sync = () => {
      raf = 0
      const zoom = flowStore.getState().transform[2]
      const bigEnough = nodesRef.current.length >= CANVAS_LOD_MIN_NODES
      const next = bigEnough && nextLowZoomState(zoom, low)
      if (next === low) return
      low = next
      lodToggleAtRef.current = Date.now()
      if (low) {
        // 把每个节点的**实测尺寸**写成 CSS 变量，供 contain-intrinsic-size 使用。
        // 用固定兜底值会让 LOD 态与真实尺寸不一致（实测真实高度 318~818 差异极大），
        // 放大恢复内容时尺寸突变 → 要么触发整图重排（跳闪），要么抑制重排后节点
        // 按错误尺寸排布而**重叠**（用户 2026-12-07 实测）。逐节点精确值可让
        // LOD 切换前后盒子尺寸完全一致 → 既不跳闪也不重叠。
        const byId = new Map<string, Element>()
        root.querySelectorAll('.react-flow__node').forEach((el) => {
          const id = el.getAttribute('data-id')
          if (id) byId.set(id, el)
        })
        for (const n of nodesRef.current) {
          const m = n.measured
          const el = byId.get(n.id)
          if (!el || !m?.width || !m?.height) continue
          const style = (el as HTMLElement).style
          style.setProperty('--lod-w', `${Math.round(m.width)}px`)
          style.setProperty('--lod-h', `${Math.round(m.height)}px`)
        }
        root.setAttribute('data-zoom-low', '1')
      } else {
        root.removeAttribute('data-zoom-low')
      }
    }
    sync()
    // 节点数变化（切工作流/图重建）也要重算：订阅 store 已覆盖 zoom/平移，
    // 但节点数变而不动视口时需要 layoutEpoch 之类的信号——一次性 timer 兜底
    const unsub = flowStore.subscribe(() => {
      if (!raf) raf = requestAnimationFrame(sync)
    })
    return () => {
      unsub()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [flowStore])
  // ---- 视口外节点裁剪（perf P-VP：放大过程中的绘制/布局治理）----
  // 用户最常遇到的卡顿动作是「全览（zoom 0.063）→ 连点放大」：这一瞬间 233 个
  // 节点的完整内容（195 图 + 9 视频 + 全部表单）同时从 LOD 占位块恢复渲染。
  // 实测该动作基线 24.3 fps → 视口外节点 visibility:hidden 后 33.9 fps（+40%）。
  //
  // 用 visibility 而非 content-visibility：后者必须配 contain-intrinsic-size，
  // 而它参与布局并被 xyflow 的 ResizeObserver 读回 measured，形成尺寸收缩的
  // 反馈回路（实测 286×318 → 83×92 → 23×26 逐帧塌陷）。visibility 保留布局
  // 尺寸，measured / fitView / getNodesBounds 全部不受影响，只跳过绘制。
  //
  // 与 LOD 互补：LOD 管全览缩小（所有节点都在视口内），本机制管中/大缩放。
  // 直接写 DOM inline style（零 React 重渲染），状态记在 dataset 上避免重复写。
  useEffect(() => {
    const root = canvasRootRef.current
    if (!root) return
    let raf = 0
    const sync = () => {
      raf = 0
      const state = flowStore.getState()
      const [tx, ty, zoom] = state.transform
      const visible = visibleWorldRect(
        { x: tx, y: ty, zoom },
        { width: root.clientWidth, height: root.clientHeight },
      )
      if (!visible) return
      root.querySelectorAll<HTMLElement>('.react-flow__node').forEach((el) => {
        const id = el.getAttribute('data-id')
        if (!id) return
        const node = state.nodeLookup.get(id) as
          | (Node & {
              internals?: { positionAbsolute?: { x: number; y: number } }
              dragging?: boolean
              measured?: { width?: number; height?: number }
            })
          | undefined
        if (!node || node.hidden) return
        const pos = node.internals?.positionAbsolute ?? node.position
        const w = node.measured?.width ?? 0
        const h = node.measured?.height ?? 0
        // 选中/拖拽中的节点强制渲染：隐藏会破坏拖拽跟随与选中框
        const keep = node.selected === true || node.dragging === true
        const inside =
          keep || nodeIntersectsViewport({ x: pos.x, y: pos.y, width: w, height: h }, visible)
        const wasCulled = el.dataset.offscreenCulled === '1'
        if (inside === !wasCulled) return
        if (inside) {
          el.style.visibility = ''
          delete el.dataset.offscreenCulled
        } else {
          el.style.visibility = 'hidden'
          el.dataset.offscreenCulled = '1'
        }
      })
    }
    sync()
    const unsub = flowStore.subscribe(() => {
      if (!raf) raf = requestAnimationFrame(sync)
    })
    return () => {
      unsub()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [flowStore])

  const [, setSelectedNode] = useState<string | null>(null)

  // ---- 选中节点关联高亮（点节点突出全上下游链路）----
  // 集合语义见 flowHighlight.ts：选中节点 ∪ 全部祖先 ∪ 全部后代 + 路径边；
  // 同级节点（含上级的同级）不在路径上，被压暗退到背景。
  const flowHighlight = useMemo(() => {
    const selectedIds = nodes.filter((n) => n.selected).map((n) => n.id)
    return computeFlowHighlight(edges, selectedIds)
  }, [nodes, edges])
  // 压暗标记只在「有选中」时注入，且未命中集合的项才换代；无选中时直接复用
  // 原数组——常态渲染路径保持对象引用稳定（perf：换代会让 GradientEdge 的
  // memo 全灭，连带 MiniMap 重渲染）。
  const displayNodes = useMemo(() => {
    if (!flowHighlight) return nodes
    return nodes.map((n) =>
      flowHighlight.nodeIds.has(n.id) ? n : { ...n, data: { ...n.data, flowDimmed: true } },
    )
  }, [nodes, flowHighlight])
  const displayEdges = useMemo(() => {
    if (!flowHighlight) return edges
    return edges.map((e) => {
      if (flowHighlight.edgeIds.has(e.id)) {
        // 路径边：高亮（不压暗）。只有「与选中节点直接相连」的一跳边才播放
        // 流动动画——整条链路常有上百条边，全做 dashoffset 动画会每帧重绘上百条
        // path（实测 170 条流动边让 fps 从 18.1 掉到 15.2）。
        return {
          ...e,
          data: {
            ...(e.data ?? {}),
            flowHighlighted: true,
            flowFlowing: flowHighlight.directEdgeIds.has(e.id),
          },
        }
      }
      // 路径之外的边压暗退到背景
      return { ...e, data: { ...(e.data ?? {}), flowDimmed: true } }
    })
  }, [edges, flowHighlight])

  // ---- 重排后自动取景（perf P-C1）----
  // 事故：59 节点大图初始 fitView（zoom 0.205）后，实测尺寸重排把包围盒从
  // 4102 撑到 13000 高，zoom 没有跟随 —— 44/59 节点被挤出视口。
  // 用户手动平移/缩放的时刻（宽限期内不自动取景，避免「拖到一半被拽回去」）
  const lastUserMoveAtRef = useRef<number | null>(null)
  // 程序性视口移动（取景/节点定位）的抑制窗口：xyflow 的 onMoveStart 对
  // setViewport/setCenter 的动画同样触发，不得误记成用户手动操作。
  // 挂载即带窗口：ReactFlow 的初始 fitView prop 不经过 fitCanvasToContent，
  // 其 onMoveStart 在任何 effect 之前触发，只有实例化时预置窗口才盖得住
  const programmaticMoveUntilRef = useRef(Date.now() + PROGRAMMATIC_MOVE_GUARD_MS)
  const markProgrammaticMove = useCallback(() => {
    programmaticMoveUntilRef.current = Date.now() + PROGRAMMATIC_MOVE_GUARD_MS
  }, [])
  const handleMoveStart = useCallback(() => {
    const now = Date.now()
    if (now < programmaticMoveUntilRef.current) return
    lastUserMoveAtRef.current = now
  }, [])
  // 用户是否在取景宽限期内手动操作过（调度时与触发时各查一次：合并窗口内
  // 用户开始拖动也不得再取景）
  const isUserInRefitGrace = useCallback((now = Date.now()) => {
    const at = lastUserMoveAtRef.current
    const graceMs = RELAYOUT_REFIT_USER_GRACE_MS
    return at !== null && now - at < graceMs
  }, [])

  /**
   * 把全部节点放进视口（取景）。
   *
   * 优先用实测包围盒自行算 zoom 并在 [minZoom, maxZoom] 内 clamp 后 setViewport：
   * 内置 fitView 在内容超宽（如 16970px 的降级布局）时会被 minZoom 夹住，
   * 夹住后仍然居中，就会把两侧边缘节点留在视口外（E2E round3 的 25/48 节点不可见）。
   * 失败（jsdom 无视口尺寸 / 节点未测量）时退回 fitView。
   */
  const fitCanvasToContent = useCallback(
    (duration = 500) => {
      const padding = canvasFitPadding(isMobileRef.current)
      // 程序性视口移动：抑制窗口内的 onMoveStart 不记成用户手动操作
      markProgrammaticMove()
      try {
        const { width, height } = flowStore.getState()
        const bounds = getNodesBounds(nodesRef.current)
        const viewport = viewportForContent(
          bounds,
          { width, height },
          { padding, minZoom: CANVAS_MIN_ZOOM, maxZoom: CANVAS_MAX_ZOOM },
        )
        if (viewport) {
          setViewport(viewport, { duration })
          return
        }
      } catch (err) {
        // 取景失败不能影响画布：静默退回内置 fitView
        console.warn('[canvas] fit to content failed, falling back to fitView:', err)
      }
      fitView({ padding, duration })
    },
    [fitView, getNodesBounds, setViewport, flowStore, markProgrammaticMove],
  )
  // 连续重排合并：窗口内的多次重排落地只取景一次（收缩动画期间 ResizeObserver
  // 连续上报 → 多轮重排，逐轮取景会连续拽动视野）
  const refitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // LOD 切换时刻：切换会让节点 measured 尺寸在 intrinsic 与实际之间换位，
  // 从而换代 measuredSizeKey。这类尺寸差异是纯显示层的（LOD 只在极低缩放
  // 生效、看不清细节），不得用它触发 ELK 全图重排——否则用户放大看到内容
  // 的瞬间，整图会被重新布局（跳闪）。
  const lodToggleAtRef = useRef(0)
  const scheduleRefit = useCallback(() => {
    if (refitTimerRef.current) clearTimeout(refitTimerRef.current)
    refitTimerRef.current = setTimeout(() => {
      refitTimerRef.current = null
      if (isUserInRefitGrace()) return
      fitCanvasToContent(RELAYOUT_REFIT_COALESCE_MS)
    }, RELAYOUT_REFIT_COALESCE_MS)
  }, [fitCanvasToContent, isUserInRefitGrace])
  // 卸载时清掉挂起的取景定时器
  useEffect(() => {
    return () => {
      if (refitTimerRef.current) clearTimeout(refitTimerRef.current)
    }
  }, [])

  /**
   * 重排落地后按需重新取景（判定口径见 shouldRefitAfterRelayout）：
   * 内容尺寸变化超阈值或视口外节点超比例、且用户不在宽限期内，才取景一次。
   *
   * @param prevNodes 重排落地前的节点（旧位置；尺寸已是实测值）
   * @param nextNodes 重排落地后的节点（新位置 + 实测尺寸）
   */
  const maybeRefitAfterRelayout = useCallback(
    (prevNodes: Node[], nextNodes: Node[]) => {
      const rectOf = (n: Node): NodeWorldRect => {
        const ui = (n.data as Record<string, unknown> | undefined)?.ui as
          | { width?: number; height?: number }
          | undefined
        const width = n.measured?.width ?? (ui ? (ui.width || 260) + 28 : 220)
        const height = n.measured?.height ?? (ui ? 100 + (ui.height || 120) + 24 : 100)
        return { x: n.position.x, y: n.position.y, width, height }
      }
      const boundsOf = (list: Node[]): CanvasBounds | null => {
        if (list.length === 0) return null
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const n of list) {
          const r = rectOf(n)
          minX = Math.min(minX, r.x)
          minY = Math.min(minY, r.y)
          maxX = Math.max(maxX, r.x + r.width)
          maxY = Math.max(maxY, r.y + r.height)
        }
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      }
      const prevBounds = boundsOf(prevNodes)
      const nextBounds = boundsOf(nextNodes)
      if (!prevBounds || !nextBounds) return
      const { width, height, transform } = flowStore.getState()
      const nodeRects = nextNodes.map(rectOf)
      const decision = shouldRefitAfterRelayout({
        prevBounds,
        nextBounds,
        nodeRects,
        viewport: { x: transform[0], y: transform[1], zoom: transform[2] },
        viewportSize: { width, height },
        lastUserMoveAt: lastUserMoveAtRef.current,
        now: Date.now(),
      })
      if (!decision.refit) return
      scheduleRefit()
    },
    [flowStore, scheduleRefit],
  )
  // 精确选择器订阅：避免 store 中无关字段变化触发整个画布重渲染
  const currentWorkflow = useWorkflowStore((s) => s.currentWorkflow)
  const nodeStatuses = useWorkflowStore((s) => s.nodeStatuses)
  const nodeCompletedAt = useWorkflowStore((s) => s.nodeCompletedAt)
  const nodePrevCompletedAt = useWorkflowStore((s) => s.nodePrevCompletedAt)
  // 运行时数据（入参/返回/预览帧/媒体）**不再整表订阅**（perf P-10）：
  // 每个节点 GlowNode 按自己的 id 订阅所需切片，画布只在「条目数变化」时做一次
  // 全表兜底同步（新节点首帧 / 退出回放清空），其余路径按事件涉及的节点定向补丁。
  // 整表订阅的代价：任何一帧预览都会让整块画布组件重渲染 + 对全部节点做 O(N) data 映射
  const runtimeEntryCount = useWorkflowStore((s) => Object.keys(s.nodeRuntimeData).length)
  const updateNodeStatus = useWorkflowStore((s) => s.updateNodeStatus)
  const setNodeRuntimeData = useWorkflowStore((s) => s.setNodeRuntimeData)
  // 顶栏一键收缩/展开所有节点：全局信号下发到各节点组件，尺寸变化触发实测重排
  const nodesCollapsed = useWorkflowStore((s) => s.nodesCollapsed)
  const setNodesCollapsed = useWorkflowStore((s) => s.setNodesCollapsed)
  // 画布引用的节点包定义：按 YAML 中的 nodeRef 集合批量 resolve（不拉全量列表），
  // key 为 YAML 原样 ref 字符串；nodeDefsTick 由节点变更 SSE 触发重取
  const [resolvedNodeDefs, setResolvedNodeDefs] = useState<Record<string, NodeDefinition | null>>({})
  const [nodeDefsTick, setNodeDefsTick] = useState(0)
  // 各节点最终跑在哪个执行器（画布徽章）：编辑态按定义实时解析、回放态用执行快照。
  // 同时用 ref 保存一份：图重新解析（重建节点）时读取最新值，避免徽章闪失
  const [executorInfo, setExecutorInfo] = useState<ExecutorResolutionResult | null>(null)
  const executorInfoRef = useRef<ExecutorResolutionResult | null>(null)
  const selectedExecutionId = useExecutionStore((s) => s.selectedExecutionId)
  const runningExecutionId = useExecutionStore((s) => s.runningExecutionId)
  const runningWorkflowId = useExecutionStore((s) => s.runningWorkflowId)
  const selectedExecutionYaml = useExecutionStore((s) => s.selectedExecutionYaml)
  const executionsList = useExecutionStore((s) => s.executions)
  const selectedExecution = useExecutionStore((s) => s.selectedExecution)
  const observedRun = useExecutionStore((s) => s.observedRun)
  // 后台运行指示：有存活执行（本端发起的，或按执行列表反查到的他端运行）、
  // 但当前未选中任何执行（编辑态）。只在它属于当前流水线时展示，
  // 避免点进去把画布拽到别的流水线（ux A-2）
  const activeRun = selectActiveRun(
    { runningExecutionId, runningWorkflowId, observedRun },
    currentWorkflow?.id,
  )
  const showBackgroundRun = !!activeRun && activeRun.id !== selectedExecutionId

  // 编辑态补充：拉最近一次成功执行的节点输出（metadata 扁平点键还原），
  // 经 data.lastOutputs 下发给 GlowNode，widget 的 paramSources.runtimeValue
  // 在无运行实例时也能解析（mask-paint 底图、绑上游地址的模型下拉等）。
  // 刻意不进 nodeRuntimeData store：避免编辑态「返回」区显示旧数据。
  const [lastRunOutputs, setLastRunOutputs] = useState<Record<string, Record<string, string>>>({})
  useEffect(() => {
    const wfId = currentWorkflow?.id
    if (mode !== 'edit' || !wfId) { setLastRunOutputs({}); return }
    let cancelled = false
    ;(async () => {
      try {
        const list = await getExecutions({ workflow_id: Number(wfId), status: 'success', page: 1, page_size: 1 })
        const latest = list.data?.items?.[0]
        if (!latest || cancelled) return
        const detail = await getExecution(String(latest.id))
        if (cancelled) return
        // metadata 可能是 JSON 字符串（API 直出）或已解析对象
        let meta: unknown = detail.data?.metadata
        if (typeof meta === 'string') { try { meta = JSON.parse(meta) } catch { meta = undefined } }
        const runtime = (((meta as Record<string, unknown> | undefined)?.metadata) ?? {}) as Record<string, unknown>
        const byNode: Record<string, Record<string, string>> = {}
        for (const [key, value] of Object.entries(runtime)) {
          const dot = key.indexOf('.')
          if (dot <= 0) continue
          const nodeId = key.slice(0, dot)
          const field = key.slice(dot + 1)
          if (!byNode[nodeId]) byNode[nodeId] = {}
          byNode[nodeId][field] = typeof value === 'string'
            ? value
            : (value && typeof value === 'object' && 'value' in (value as Record<string, unknown>)
              ? String((value as Record<string, unknown>).value)
              : JSON.stringify(value))
        }
        setLastRunOutputs(byNode)
      } catch { /* 装饰性数据，失败静默 */ }
    })()
    return () => { cancelled = true }
  }, [mode, currentWorkflow?.id, runningExecutionId])

  // 增量注入 lastOutputs（只改 data 保持 position 不变，避免丢失手动布局）
  useEffect(() => {
    setNodes((prev) =>
      prev.map((n) => {
        const cur = n.data as Record<string, unknown>
        if (cur.lastOutputs === lastRunOutputs) return n
        return { ...n, data: { ...cur, lastOutputs: lastRunOutputs } }
      })
    )
  }, [lastRunOutputs, setNodes])

  // 画布图数据源：回放态（选中执行且有快照）用该执行的运行时快照渲染——
  // 快照是该执行的独立图定义（续跑追加节点后与模板已解耦）；
  // 编辑态或无快照的旧执行回退用流水线模板
  const sourceYaml =
    selectedExecutionId && selectedExecutionYaml
      ? selectedExecutionYaml
      : currentWorkflow?.yamlConfig

  // 回放态+编辑模式=直接改执行快照（钉住机制：改实例不改流水线定义），
  // 仅限已终态的执行（运行/暂停中改图是设计边界）；编辑态仍写回流水线模板
  const selectedExecStatus =
    executionsList.find((e) => String(e.id) === String(selectedExecutionId))?.status ??
    selectedExecution?.status
  const replayEditing =
    !!selectedExecutionId &&
    !!selectedExecutionYaml &&
    mode === 'edit' &&
    (selectedExecStatus === 'success' ||
      selectedExecStatus === 'failed' ||
      selectedExecStatus === 'cancelled')
  const replayEditingRef = useRef(replayEditing)
  replayEditingRef.current = replayEditing
  const paramsEditable =
    replayEditing || (!!currentWorkflow && sourceYaml === currentWorkflow.yamlConfig)

  // 一次 yaml.load 解析出画布需要的全部派生信息（节点 ref/名称/参数 + 图结构签名）：
  // 参数写回只改变量值，structKey 不变 → 不跑 mermaid 解析/ELK 布局（perf P-1/P-2）
  const canvasDoc = useMemo(() => (sourceYaml ? parseCanvasDoc(sourceYaml) : null), [sourceYaml])
  // 结构签名：YAML 无法解析时回退用原文做 key，让解析 effect 仍能报错（不静默吞掉）
  const structKey = canvasDoc ? canvasDoc.structKey : sourceYaml ? `raw:${sourceYaml}` : ''
  // 解析 effect 是异步的（mermaid 动态加载）：期间参数/数据源可能又变，统一读 ref 最新值
  const canvasDocRef = useRef<CanvasDocView | null>(canvasDoc)
  canvasDocRef.current = canvasDoc
  const sourceYamlRef = useRef(sourceYaml)
  sourceYamlRef.current = sourceYaml

  // 参数绑定来源（Param / 上游节点 / 字面值）：仅在 YAML 变化时算一次，参数补丁与解析共用
  const paramSourcesView = useMemo(
    () => (sourceYaml ? parseParamSources(sourceYaml) : {}),
    [sourceYaml],
  )
  const paramSourcesRef = useRef(paramSourcesView)
  paramSourcesRef.current = paramSourcesView

  // nodeRef 集合签名：节点定义只随它（或节点包变更）重取，参数写回不再发 HTTP
  const nodeRefKey = useMemo(() => nodeRefsKey(canvasDoc?.nodeRefs ?? {}), [canvasDoc])

  // 组件 onParamsChange → 写回内存 yamlConfig（workflowStore.updateNodeParams）
  // → 防抖持久化到后端（滑杆类控件会连续触发，合并为一次 PUT）
  // PUT 带乐观锁基线（baseRevision）：若流水线在本页编辑期间被他端（另一标签页/
  // 设备/CLI）修改，服务端返回 409——回读最新版本并提示，不再静默整量覆盖。
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistNow = useCallback(async () => {
    const latest = useWorkflowStore.getState().currentWorkflow
    if (!latest) return
    try {
      await updateWorkflow(latest.id, {
        name: latest.name,
        description: latest.description,
        intent: latest.intent,
        yamlConfig: latest.yamlConfig,
        status: latest.status,
        baseRevision: latest.revision,
      })
    } catch (err) {
      console.error('Failed to persist node params:', err)
      if (err instanceof ApiError && err.status === 409) {
        // 他端已改：回读最新版同步本地，提示用户刚才的改动未保存
        try {
          const resp = await getWorkflow(String(latest.id))
          const cur = useWorkflowStore.getState().currentWorkflow
          if (resp.data && cur && String(resp.data.id) === String(cur.id)) {
            useWorkflowStore.getState().setCurrentWorkflow({ ...resp.data, id: String(resp.data.id) })
          }
        } catch (e) {
          console.error('Failed to refetch workflow after conflict:', e)
        }
        toast.error(t('canvas.paramsConflict'))
      } else {
        toast.error(t('canvas.paramsPersistFailed', { message: err instanceof Error ? err.message : String(err) }))
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const handleNodeParamsChange = useCallback((nodeId: string, params: Record<string, string>) => {
    useWorkflowStore.getState().updateNodeParams(nodeId, params)
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
    // 挂起期间注册模块级冲刷句柄：运行流水线从 DB 读 YAML，
    // 800ms 防抖窗口内点运行会用到旧参数，运行前必须 await 冲刷
    pendingParamsFlush = async () => {
      if (!persistTimerRef.current) return
      clearTimeout(persistTimerRef.current)
      persistTimerRef.current = null
      pendingParamsFlush = null
      await persistNow()
    }
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null
      pendingParamsFlush = null
      persistNow()
    }, 800)
  }, [persistNow])

  // 回放态改实例：写回快照内存态 → 防抖持久化走 continue {yaml, run:false}。
  // 后端拒绝（如 SUCCESS 节点不可改）时 toast + 回读最新快照还原显示，不静默
  const snapshotPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const snapshotPersistNow = useCallback(async () => {
    const st = useExecutionStore.getState()
    const execId = st.selectedExecutionId
    const yamlStr = st.selectedExecutionYaml
    if (!execId || !yamlStr) return
    try {
      await continueExecution(execId, yamlStr, false)
    } catch (err) {
      console.error('Failed to persist snapshot params:', err)
      toast.error(t('canvas.paramsPersistFailed', { message: err instanceof Error ? err.message : String(err) }))
      try {
        await st.refreshExecutionContext(execId)
      } catch {
        // 回读失败时保留本地状态（下一次操作再同步）
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const handleSnapshotParamsChange = useCallback((nodeId: string, params: Record<string, string>) => {
    useExecutionStore.getState().updateSnapshotNodeParams(nodeId, params)
    if (snapshotPersistTimerRef.current) clearTimeout(snapshotPersistTimerRef.current)
    snapshotPersistTimerRef.current = setTimeout(() => {
      snapshotPersistTimerRef.current = null
      void snapshotPersistNow()
    }, 800)
  }, [snapshotPersistNow])
  // 节点 data 构建通过 ref 读最新 handler（builder 依赖保持稳定，不触发整图重建）
  const handleSnapshotParamsChangeRef = useRef(handleSnapshotParamsChange)
  handleSnapshotParamsChangeRef.current = handleSnapshotParamsChange

  useEffect(() => {
    return () => {
      // 卸载前把挂起的防抖写回立即落库（fire-and-forget）：
      // 离开画布页时 800ms 窗口内的参数修改不能丢
      if (persistTimerRef.current && pendingParamsFlush) {
        pendingParamsFlush().catch(() => undefined)
      }
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
      // 回放态快照防抖同口径：离开画布页窗口内的修改立即落库
      if (snapshotPersistTimerRef.current) {
        clearTimeout(snapshotPersistTimerRef.current)
        snapshotPersistTimerRef.current = null
        void snapshotPersistNow().catch(() => undefined)
      }
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
      pendingParamsFlush = null
    }
  }, [])

  // 镜像当前画布节点/边，供图解析完成回调 diff 出增删节点
  useEffect(() => {
    nodesRef.current = nodes
    edgesRef.current = edges
  }, [nodes, edges])

  // 按 YAML 中的 nodeRef 集合批量 resolve 节点包定义（含 ui 配置）；
  // nodeRef 集合变化（切换流水线/快照、增删节点、换节点包）或节点包变更 SSE 时重取，
  // 保证重新导入（ui 尺寸/bundle 更新、版本升降）后能拿到最新定义。
  // 依赖是 ref 集合签名而不是整串 YAML：参数写回不再触发一次 HTTP
  useEffect(() => {
    const refs = nodeRefKey ? nodeRefKey.split('|') : []
    if (refs.length === 0) {
      setResolvedNodeDefs((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }
    let cancelled = false
    resolveNodes(refs)
      .then((resp) => {
        if (cancelled || resp.code !== 200 || !resp.data) return
        const mapped: Record<string, NodeDefinition | null> = {}
        for (const [ref, def] of Object.entries(resp.data.items)) {
          // 后端返回的 id 是 number，前端类型是 string
          mapped[ref] = def ? { ...def, id: String(def.id) } : null
        }
        // 回包内容与本地一致时保持原对象：新对象会重跑解析 effect，
        // 那一轮解析只拿到同样的定义，白白再跑一次 mermaid + ELK
        setResolvedNodeDefs((prev) => (sameNodeDefs(prev, mapped) ? prev : mapped))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [nodeRefKey, nodeDefsTick])

  // 解析 YAML Graph 并渲染工作流。
  // 依赖是**图结构签名**（见 CanvasDocView.structKey）而不是整串 YAML：
  // 节点参数写回只改变量值，签名不变 → 不解析、不重排，手工拖好的位置得以保留；
  // 增删节点/改边/改分组/换节点包仍走完整重解析 + 布局（后文实测重排语义不变）
  useEffect(() => {
    const view = canvasDocRef.current
    const yamlConfig = view?.yamlConfig ?? sourceYamlRef.current ?? ''
    if (!yamlConfig) {
      setNodes([])
      setEdges([])
      setGraphGroups([])
      return
    }

    // 节点实例 ID → 节点包名、显示名（一次 yaml.load 的派生结果）
    const nodeRefs = view?.nodeRefs ?? {}
    // 节点实例 ID → 显示名（YAML Nodes.<id>.name），画布节点名称优先用它展示
    const nodeNames = view?.nodeNames ?? {}
    // 节点实例 ID → 节点包定义（含 ui 配置）：按批量 resolve 结果直接索引，
    // 后端语义：name@version 精确匹配；裸名解析到最新版本；
    // 锁定版本已删除时回退同名最新版本。未命中的 ref 为 null
    const matchNodeDef = (instanceId: string) => {
      const ref = nodeRefs[instanceId]
      if (!ref) return undefined
      return resolvedNodeDefs[ref] ?? undefined
    }

    // 过期取消：首次进入时 mermaid 动态加载较慢，若节点定义在此期间加载完成
    // 触发了新一轮解析，旧的慢解析结果不得覆盖新结果（否则子 UI 首次不显示）
    let cancelled = false
    // 新增节点逐个入场的延迟定时器，effect 清理时一并取消
    const staggerTimers: ReturnType<typeof setTimeout>[] = []

    parseWorkflowGraph(yamlConfig)
      .then(async ({ nodes: parsedNodes, edges: parsedEdges, groups: parsedGroups }) => {
        // 本次重建的位置全部来自估算尺寸（rawNodes 是全新对象，没有 measured，
        // AutoLayout 只能按 ui 配置占位），此前那次「按实测尺寸重排」的去重 key
        // 随之失效：若不清空，重建后实测尺寸与上一份恰好相同时（折叠态切换
        // 模板/执行快照时尺寸不变是常态）会被去重命中而跳过重排，画布就永久停在
        // 估算尺寸（展开态量级）的大间距上，且再也不会自愈
        layoutKeyRef.current = ''
        // 状态读取必须取解析完成时刻的最新值（getState），不能用 effect 闭包快照：
        // mermaid 解析是异步的，期间 selectExecutionAndSync 可能已把执行状态
        // 同步进 store（选中/清除历史执行），用闭包快照重建节点会把刚同步的
        // 状态用旧值覆盖（出现「选中显示 idle、清除反而显示 success」的反转）
        const {
          nodeStatuses: curStatuses,
          nodeCompletedAt: curCompletedAt,
          nodePrevCompletedAt: curPrevCompletedAt,
          nodeRuntimeData: curRuntimeData,
        } = useWorkflowStore.getState()
        // 解析完成时刻的最新值：执行器归属、"输出可能不完整"标记与失败原因
        const curExecutorInfo = executorInfoRef.current
        const curIncomplete = incompleteRef.current
        const curNodeErrors = nodeErrorsRef.current
        // 参数同样取解析完成时刻的最新值：mermaid 解析期间用户可能又改了参数
        // （参数写回不改结构签名，不会取消本次解析，但会更新这两个 ref）
        const curNodeParams = canvasDocRef.current?.nodeParams ?? {}
        const curParamSources = paramSourcesRef.current

        const rawNodes: Node[] = parsedNodes.map((n) => {
          const nodeDef = n.id === '__start__' || n.id === '__end__' ? undefined : matchNodeDef(n.id)
          return {
            id: n.id,
            type: n.id === '__start__' || n.id === '__end__' ? 'terminalNode' : 'glowNode',
            position: { x: 0, y: 0 },
            // 状态 class 供 LOD 占位块上色（低缩放时整节点不参与绘制）
            className: nodeStatusClass(curStatuses[n.id] || 'idle'),
            data: {
              id: n.id,
              name: nodeNames[n.id] || n.label,
              status: curStatuses[n.id] || 'idle',
              accentColor: nodeDef?.ui ? '#a855f7' : '#6366f1',
              icon: nodeDef?.icon,
              inputs: curRuntimeData[n.id]?.inputs,
              outputs: curRuntimeData[n.id]?.outputs,
              preview: curRuntimeData[n.id]?.preview,
              media: curRuntimeData[n.id]?.media,
              direction,
              nodeRef: nodeDef?.name,
              nodeDbId: nodeDef?.id,
              nodeUpdatedAt: nodeDef?.updatedAt ? String(nodeDef.updatedAt) : undefined,
              ui: nodeDef?.ui,
              params: curNodeParams[n.id],
              paramSources: curParamSources[n.id],
              ...executorFieldsFor(n.id, curExecutorInfo, curIncomplete),
              // 失败原因（无记录时为 undefined，卡片据此决定是否渲染错误摘要）
              errorMessage: curNodeErrors[n.id],
              // 非编辑（预览）模式：节点不可拖动、内嵌 UI 不可交互
              // （选中不受影响：选中是视图反馈，两种模式都要能高亮）
              interactive: modeRef.current === 'edit',
              onParamsChange: paramsEditable
                ? (params: Record<string, string>) =>
                    replayEditingRef.current
                      ? handleSnapshotParamsChangeRef.current(n.id, params)
                      : handleNodeParamsChange(n.id, params)
                : undefined,
            },
          }
        })

        const rawEdges: Edge[] = parsedEdges.map((e, idx) => ({
          id: `e${idx}`,
          source: e.source,
          target: e.target,
          sourceHandle: 'source',
          targetHandle: 'target',
          type: 'gradientEdge',
          data: {
            animated: isEdgeActive(
              { source: e.source, target: e.target } as Edge,
              curStatuses,
              curCompletedAt,
              curPrevCompletedAt,
            ),
            traversed: isEdgeTraversed(e.source, e.target, curStatuses, curCompletedAt),
            ready: isEdgeReady(e.source, e.target, curStatuses),
            label: e.label,
          },
        }))

        // 布局失败/超时不再冒泡到解析的 catch（那会把「布局超时」误报成「图语法错误」并清空画布）：
        // autoLayout 内部已降级为估算布局并带回 degraded 原因，这里只做一次性提示，
        // 画布照常渲染（节点按分层网格排开，用户仍可继续操作/重试）
        // 竞态守卫（布局代次令牌，perf P-5）：布局在飞期间实测重排（防抖后发起，
        // 票号必然更大）可能已经落地——按「后发者优先」本次解析结果算过期，直接写回
        // 会把画布盖回旧位置（E2E round4 实测：超时降级的紧凑布局先落地，随后旧
        // 长带结果又把它盖掉）。但解析布局承载的是**新图结构**，纯丢弃等于丢图
        // （新图永不落地，直到下一次结构/尺寸变化才自愈——大图 ELK 长达 20~30s，
        // 飞行窗口里一次收缩/展开就能踩中）。因此过期后限量重发（复用同一份
        // rawNodes/rawEdges）：重发的票号最大，落地必然生效；连续超限则放弃并
        // 告警，画布保持较新布局，等下一次依赖变化自然重跑。
        const PARSE_LAYOUT_MAX_REISSUES = 2
        let attemptTicket = claimLayoutTicket()
        let result = await autoLayout(rawNodes, rawEdges, { direction, groups: parsedGroups })
        let reissues = 0
        for (;;) {
          if (cancelled) return
          // 过期结果不得写回：期间可能有更新的布局（实测尺寸重排）已经落地
          if (commitLayoutTicket(attemptTicket)) break
          if (reissues >= PARSE_LAYOUT_MAX_REISSUES) {
            console.warn(
              `[canvas] parse layout superseded ${reissues + 1} times while in flight; giving up ` +
                '(canvas keeps the newer layout until the next structure/size change)',
            )
            return
          }
          reissues += 1
          console.warn('[canvas] parse layout superseded while in flight; re-issuing with a fresh ticket')
          attemptTicket = claimLayoutTicket()
          result = await autoLayout(rawNodes, rawEdges, { direction, groups: parsedGroups })
        }
        const {
          nodes: layoutedNodes,
          edges: layoutedEdges,
          degraded,
        } = result
        // 分组框与已落地的节点一起切换：提前 setGraphGroups 会在「解析被丢弃/重发」
        // 的窗口里让 GroupFrames 按新图分组去包旧图节点，出现错框/空框
        setGraphGroups(parsedGroups ?? [])
        if (degraded) notifyLayoutDegraded(degraded)
        // 与当前画布 diff：后台（CLI/API）更新带来的新增节点逐个延迟挂载，
        // 配合节点组件的入场弹簧动画形成依次出现的丝滑效果；
        // 被删节点打 leaving 标记播缩小淡出动画后再移除；
        // 已有节点原地更新数据/位置，不重复播入场动画
        const prevIds = new Set(nodesRef.current.map((n) => n.id))
        const layoutedIds = new Set(layoutedNodes.map((n) => n.id))
        const addedNodes = layoutedNodes.filter((n) => !prevIds.has(n.id))
        const removedNodes = nodesRef.current.filter((n) => !layoutedIds.has(n.id))
        // 非起止节点有交集才算「同一幅图的增量更新」；切换流水线/执行时
        // 整图节点都是新的，逐个入场会拖慢首屏，直接全量设置
        const isTerminalId = (id: string) => id === '__start__' || id === '__end__'
        const hasOverlap = layoutedNodes.some((n) => !isTerminalId(n.id) && prevIds.has(n.id))

        if (prevIds.size === 0 || !hasOverlap || (addedNodes.length === 0 && removedNodes.length === 0)) {
          // 首次加载/整图切换/无增删：全量设置（选中态跨重建保留）
          setNodes(carryNodeSelection(layoutedNodes, nodesRef.current))
          setEdges(layoutedEdges)
          return
        }

        const addedIds = new Set(addedNodes.map((n) => n.id))
        // 已挂载节点集合：边在两端节点都出现后才随之出现
        const available = new Set(prevIds)
        staggeringRef.current = true

        // 逐个删除：按链尾→链头倒序，每个节点间隔 400ms 播缩小淡出，动画结束再移除；
        // 连向被删节点的旧边改 id（leaving-*）暂时保留，随该节点开始淡出时撤掉
        const removedIds = new Set(removedNodes.map((n) => n.id))
        const leavingQueue = [...removedNodes].reverse()
        const leavingEdges = edgesRef.current
          .filter((e) => removedIds.has(e.source) || removedIds.has(e.target))
          .map((e) => ({ ...e, id: `leaving-${e.id}`, data: { ...e.data, animated: false } }))

        setNodes(
          carryNodeSelection(
            [...layoutedNodes.filter((n) => !addedIds.has(n.id)), ...removedNodes],
            nodesRef.current,
          ),
        )
        // layoutedEdges 已不含连向被删节点的边（图解析结果），补上 leavingEdges 过渡
        setEdges([
          ...layoutedEdges.filter((e) => !addedIds.has(e.source) && !addedIds.has(e.target)),
          ...leavingEdges,
        ])

        leavingQueue.forEach((node, i) => {
          const start = i * 400
          // 开始淡出：打 leaving 标记（组件播 0.3s 缩小淡出），同时撤掉连向它的边
          staggerTimers.push(
            setTimeout(() => {
              if (cancelled) return
              available.delete(node.id)
              setNodes((nds) =>
                nds.map((n) =>
                  n.id === node.id
                    ? {
                        ...n,
                        draggable: false,
                        selectable: false,
                        data: { ...n.data, leaving: true, interactive: false },
                      }
                    : n,
                ),
              )
              setEdges((eds) =>
                eds.filter(
                  (e) =>
                    !e.id.startsWith('leaving-') || (e.source !== node.id && e.target !== node.id),
                ),
              )
            }, start),
          )
          // 淡出动画结束后真正移除节点
          staggerTimers.push(
            setTimeout(() => {
              if (cancelled) return
              setNodes((nds) => nds.filter((n) => n.id !== node.id))
            }, start + 320),
          )
        })

        addedNodes.forEach((node, i) => {
          // 超过 10 个新增时后续节点共享最后一个延迟槽位，避免大批量更新拖太久
          const slot = Math.min(i, 9)
          staggerTimers.push(
            setTimeout(() => {
              if (cancelled) return
              available.add(node.id)
              setNodes((nds) => (nds.some((n) => n.id === node.id) ? nds : [...nds, node]))
              setEdges((eds) => {
                const existing = new Set(eds.map((e) => e.id))
                const toAdd = layoutedEdges.filter(
                  (e) => available.has(e.source) && available.has(e.target) && !existing.has(e.id),
                )
                return toAdd.length ? [...eds, ...toAdd] : eds
              })
            }, 150 + slot * 400),
          )
        })
        // 全部出现后恢复实测重排并平滑缩放视野，保证新节点进入可视区
        const lastAddDelay = addedNodes.length > 0 ? 150 + Math.min(addedNodes.length - 1, 9) * 400 : 0
        const lastRemoveDone = leavingQueue.length > 0 ? (leavingQueue.length - 1) * 400 + 320 : 0
        staggerTimers.push(
          setTimeout(() => {
            if (cancelled) return
            staggeringRef.current = false
            // stagger 期间跳过了实测尺寸重排，这里必须补一次：否则整图会停在本轮
            // 重建时的**估算尺寸**布局上（新节点尺寸没参与排布，节点挤在一起），
            // 只有手动收缩再展开改变尺寸 key 才会自愈
            layoutKeyRef.current = ''
            setLayoutEpoch((e) => e + 1)
            // 实测重排是防抖异步的，等它落地后再取景，避免按旧位置取景
            staggerTimers.push(
              setTimeout(() => {
                if (cancelled) return
                fitCanvasToContent(500)
              }, 360),
            )
          }, Math.max(lastAddDelay + 500, lastRemoveDone > 0 ? lastRemoveDone + 400 : 0)),
        )
      })
      .catch((err) => {
        if (cancelled) return
        console.error('Failed to parse workflow graph:', err)
        setNodes([])
        setEdges([])
        setGraphGroups([])
        // 图解析失败必须显性报错（此前只 console.error + 清空画布，
        // 用户看到空白画布无任何提示，无法定位是 yaml 图语法问题）
        toast.error(t('canvas.graphParseFailed', { message: err instanceof Error ? err.message : String(err) }))
      })

    return () => {
      cancelled = true
      staggeringRef.current = false
      staggerTimers.forEach(clearTimeout)
    }
  }, [
    structKey,
    direction,
    resolvedNodeDefs,
    paramsEditable,
    handleNodeParamsChange,
    setNodes,
    setEdges,
    claimLayoutTicket,
    commitLayoutTicket,
    notifyLayoutDegraded,
  ])

  // 参数写回（图结构不变）：只把新的 params / paramSources 合并进已有节点的 data，
  // 不重建节点、不动 position、不跑 ELK——手工拖好的布局不再被参数编辑冲掉，
  // 也不再为了一个参数变化重跑 mermaid 解析（perf P-1 / ux E-3）
  useEffect(() => {
    const nodeParams = canvasDoc?.nodeParams
    setNodes((nds) => {
      let changed = false
      const next = nds.map((node) => {
        const params = nodeParams?.[node.id]
        const paramSources = paramSourcesView[node.id]
        // 引用未变直接跳过：一次参数提交只影响被改的那个节点
        if (node.data.params === params && node.data.paramSources === paramSources) return node
        changed = true
        return { ...node, data: { ...node.data, params, paramSources } }
      })
      return changed ? next : nds
    })
  }, [canvasDoc, paramSourcesView, setNodes])

  // 模式切换时只同步节点的 interactive 标记（不重跑图解析/布局，保留手动位置）
  useEffect(() => {
    const interactive = mode === 'edit'
    setNodes((nds) =>
      nds.map((node) =>
        node.data.interactive === interactive
          ? node
          : { ...node, data: { ...node.data, interactive } },
      ),
    )
  }, [mode, setNodes])

  // 实测尺寸 key：只在「全部节点已测量且尺寸集合变化」时换代。
  // 节点数据/状态更新（预览帧、状态着色）不改变节点引用尺寸，key 引用保持稳定，
  // 使下面的重排 effect 不被高频数据更新唤醒
  const measuredSizeKey = useMemo(() => {
    if (nodes.length === 0) return ''
    if (!nodes.every((n) => n.measured?.width && n.measured?.height)) return ''
    return (
      direction +
      '|' +
      nodes
        .map((n) => `${n.id}:${Math.round(n.measured!.width!)}x${Math.round(n.measured!.height!)}`)
        .join('|')
    )
  }, [nodes, direction])

  // 按实测尺寸重排：首帧布局只能按估算尺寸占位，组件挂载/详情展开后节点实际
  // 尺寸会变化（React Flow 自动测量到 node.measured），此处检测到变化后重跑 ELK，
  // 避免节点重叠。key 不含位置，重排只改 position 不改变 measured，因此不会循环。
  // 新增节点逐个入场期间跳过：此时画布是部分图，重排会让已有节点位置抖动。
  //
  // 去重 key 只在布局**应用成功**后记账：早期版本在调度前就写入 key，于是
  // 状态同步/连线更新/参数注入等任意 setNodes/setEdges 引发的 effect 重跑会命中
  // 同一 key 提前 return，同时 cleanup 把那轮还在飞的布局置为 cancelled——两个
  // 都落不了地，画布就永久停在上一次（估算尺寸）的位置上，节点看起来挤成一团，
  // 直到手动收缩再展开改变实测尺寸 key 才自愈。
  //
  // effect 依赖 memo 化的 measuredSizeKey 而非整个 nodes/edges：否则预览帧等高频
  // 更新每次都取消并重建防抖定时器，ELK 重排会被持续事件流饿死（永远等不到
  // 120ms 静默窗口）。布局输入取防抖触发时刻 ref 镜像的最新节点/边。
  useEffect(() => {
    if (staggeringRef.current) return
    if (!measuredSizeKey) return
    if (measuredSizeKey === layoutKeyRef.current) return

    let cancelled = false
    // 收缩/展开是 300ms 的 CSS 过渡，ResizeObserver 期间会上报一长串中间尺寸；
    // 防抖到尺寸稳定后再跑 ELK，避免中间态布局反复抢占最终布局
    const timer = setTimeout(() => {
      // LOD 切换引起的尺寸换代直接记账吸收，不跑 ELK：
      // content-visibility:hidden 时节点盒子由 contain-intrinsic-size 接管，
      // 与真实 measured 必然有差异（实测真实高度 318~818、宽 286~366），
      // 换位瞬间的 measuredSizeKey 换代是纯显示层变化。若照常重排，用户
      // 放大到能看到内容的同一帧整图会被重新布局 → 可见的跳闪。
      // 仅适用于「已有实测布局落地」（layoutKeyRef 非空）之后——首轮
      // 估算→实测重排是画布可用性命脉，绝不能吸收。
      const lodWindowMs = 1500
      if (layoutKeyRef.current !== '' && Date.now() - lodToggleAtRef.current < lodWindowMs) {
        layoutKeyRef.current = measuredSizeKey
        return
      }
      // 领票时刻 = 真正发起布局的时刻（不是调度时刻）：防抖窗口内可能有更新的
      // 图重建布局已经发起，票号顺序必须反映真实的请求先后
      const ticket = claimLayoutTicket()
      autoLayout(nodesRef.current, edgesRef.current, { direction, groups: graphGroupsRef.current })
        .then(({ nodes: layoutedNodes, edges: layoutedEdges, degraded }) => {
        if (cancelled) return
          if (degraded) {
            // 重排超时/失败：保留当前位置（估算布局只会让节点跳一次更差的位置），
            // 并清除去重 key，等下一次尺寸变化再试。
            // 位置未变但节点尺寸已变（收缩/展开）：同样的取景判定仍然适用 ——
            // 展开后内容撑大、节点跑到视口外时把视野拉回来（perf P-C1）
            console.warn('Measured-size relayout degraded:', degraded)
            layoutKeyRef.current = ''
            notifyLayoutDegraded(degraded)
            maybeRefitAfterRelayout(nodesRef.current, nodesRef.current)
            return
          }
          // 过期结果不得写回：这条重排在飞期间可能已有更新的布局落地
          if (!commitLayoutTicket(ticket)) {
            console.warn('[canvas] dropping stale measured relayout (superseded by a newer layout)')
            return
          }
          layoutKeyRef.current = measuredSizeKey
          // 重排只改 position：选中态必须跟过去，否则「选中 → 展开/收起 → 选中丢失」
          const prevNodes = nodesRef.current
          setNodes(carryNodeSelection(layoutedNodes, nodesRef.current))
          setEdges(layoutedEdges)
          // 重排落地后按需重新取景（perf P-C1）：尺寸变化超阈值或视口外节点
          // 超比例、且用户不在宽限期内时，把内容重新纳入视口（只触发一次）
          maybeRefitAfterRelayout(prevNodes, layoutedNodes)
        })
        .catch((err) => {
          if (cancelled) return
          console.error('Failed to run ELK layout:', err)
        })
    }, MEASURED_LAYOUT_DEBOUNCE_MS)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [measuredSizeKey, direction, layoutEpoch, setNodes, setEdges, notifyLayoutDegraded, claimLayoutTicket, commitLayoutTicket, maybeRefitAfterRelayout])

  // 实时同步执行状态：空状态表（退出回放态/新执行开始）时全量复位为 idle，
  // 不能 early-return，否则上一轮的着色会残留在节点上
  useEffect(() => {
    setNodes((nds) => {
      let changed = false
      const next = nds.map((node) => {
        const status = nodeStatuses[node.id] || 'idle'
        if (status !== node.data.status) {
          changed = true
          return {
            ...node,
            className: nodeStatusClass(status),
            data: { ...node.data, status },
          }
        }
        return node
      })
      return changed ? next : nds
    })

    setEdges((eds) => {
      let changed = false
      const next = eds.map((edge) => {
        const animated = isEdgeActive(edge, nodeStatuses, nodeCompletedAt, nodePrevCompletedAt)
        const traversed = isEdgeTraversed(edge.source, edge.target, nodeStatuses, nodeCompletedAt)
        const ready = isEdgeReady(edge.source, edge.target, nodeStatuses)
        const status = nodeStatuses[edge.target] === 'failed' ? 'failed' : 'normal'
        // 复杂图中若绕行后仍有轻微交叉，执行中的路径优先保持在节点上方
        const zIndex = animated ? 10 : 0
        // 引用保护：可视字段全未变化时返回原边——否则每个节点事件都让所有边
        // 换代，GradientEdge 的 memo 全灭（连带 MiniMap 重渲染）
        if (
          edge.data?.animated === animated &&
          edge.data?.traversed === traversed &&
          edge.data?.ready === ready &&
          edge.data?.status === status &&
          (edge.zIndex ?? 0) === zIndex
        ) {
          return edge
        }
        changed = true
        return {
          ...edge,
          zIndex,
          data: { ...edge.data, animated, traversed, ready, status },
        }
      })
      return changed ? next : eds
    })
  }, [nodeStatuses, nodeCompletedAt, nodePrevCompletedAt, setNodes, setEdges])

  // 运行期数据注入（perf P-10）：
  // ① 定向补丁：SSE/回放同步已知 payload.node_id（node_complete 输出、媒体产物、
  //    回放播种），只替换该节点对象，其余节点保持引用 → xyflow 只重渲染这一个节点；
  // ② 全表兜底（冷路径）：仅在「运行时数据条目数变化」时跑一次——新节点首次有数据
  //    （0→1）、退出回放整表清空（N→0），保留原有语义（重建后仍能把已恢复的
  //    inputs/outputs/preview/media 摆回画布）。
  // 注意：实时预览帧（node_preview/frame）走 GlowNode 自己的 store 订阅，**不经过**
  // 这里的 data 注入——那是执行态最高频的路径，注入会让画布每帧重建 nodes 数组。
  const syncAllNodeRuntime = useCallback(() => {
    const runtimeMap = useWorkflowStore.getState().nodeRuntimeData
    setNodes((nds) => syncRuntimeDataForAll(nds, runtimeMap))
  }, [setNodes])
  const patchNodeRuntime = useCallback(
    (nodeId: string) => {
      // store 的 set 是同步的：调用方 setNodeRuntimeData 之后立刻取到的就是新值
      const runtime = useWorkflowStore.getState().nodeRuntimeData[nodeId]
      setNodes((nds) => syncRuntimeDataForNode(nds, nodeId, runtime))
    },
    [setNodes],
  )
  useEffect(() => {
    syncAllNodeRuntime()
  }, [runtimeEntryCount, syncAllNodeRuntime])

  // 预览帧写入（节流后的真正落地）：只写 store（目标节点自己订阅，见下方注释）。
  // executionId 是排队时的事件归属：节流窗口内用户可能已切/退执行，落地前必须
  // 重新校验（否则上一执行的帧会在 resetNodeRuntimeData 之后回灌到画布上）
  type PreviewUpdate = { progress?: number; job_id?: string; path?: string; executionId?: string }
  const applyPreviewFrame = useCallback(
    (nodeId: string, update: PreviewUpdate) => {
      if (
        update.executionId !== undefined &&
        String(update.executionId) !== useExecutionStore.getState().selectedExecutionId
      ) {
        return
      }
      const existing = useWorkflowStore.getState().nodeRuntimeData[nodeId]?.preview
      const url = update.path
        ? `/api/v1/media/file?path=${encodeURIComponent(update.path)}&t=${Date.now()}`
        : existing?.url
      if (!url) {
        // 还没有任何帧（物化未完成）：仅刷新进度条，等带 path 的事件补上帧地址
        if (existing) setNodeRuntimeData(nodeId, { preview: { ...existing, progress: update.progress } })
      } else {
        setNodeRuntimeData(nodeId, {
          preview: { url, progress: update.progress, jobId: update.job_id || undefined },
        })
      }
      // 刻意**不**做 data 注入：预览帧是执行态最热的路径，而 GlowNode 自己按 id
      // 订阅 store 里的 preview（见 GlowNode 的 runtime 订阅）——注入会让画布组件
      // 每帧重建 nodes 数组，连带 MiniMap/GroupFrames/工具栏整片 reconcile。
      // 这里写 store 即可：只有目标节点那一个 GlowNode 重渲染（O(N) → O(1)）
    },
    [setNodeRuntimeData],
  )
  // 每节点一个合并槽：窗口内只保留最新一帧（trailing flush），避免逐帧解码
  const previewSlotsRef = useRef<
    Map<string, { timer: ReturnType<typeof setTimeout> | null; pending: PreviewUpdate | null }>
  >(new Map())
  const queuePreviewFrame = useCallback(
    (nodeId: string, update: PreviewUpdate) => {
      const slots = previewSlotsRef.current
      let slot = slots.get(nodeId)
      if (!slot) {
        slot = { timer: null, pending: null }
        slots.set(nodeId, slot)
      }
      slot.pending = update
      if (slot.timer) return
      const self = slot
      slot.timer = setTimeout(() => {
        self.timer = null
        const pending = self.pending
        self.pending = null
        if (pending) applyPreviewFrame(nodeId, pending)
      }, NODE_PREVIEW_THROTTLE_MS)
    },
    [applyPreviewFrame],
  )
  // 卸载时清掉挂起的节流定时器（画布切换/退出页面不留悬挂任务）
  useEffect(() => {
    const slots = previewSlotsRef.current
    return () => {
      for (const slot of slots.values()) if (slot.timer) clearTimeout(slot.timer)
      slots.clear()
    }
  }, [])

  // 执行器归属查询：编辑态按当前定义解析（与运行链路同一事实源），
  // 回放态带 executionId 用执行快照解析（不随后续修改漂移）。
  // 失败只影响徽章显示，不阻塞画布。
  // 依赖图结构签名（含 nodeRef / executor / Executors 段）而非整串 YAML：
  // 参数写回、回声重写字符串都不再发这次 HTTP
  const replayMode = !!(selectedExecutionId && selectedExecutionYaml)
  useEffect(() => {
    const wfId = currentWorkflow?.id
    if (!wfId || !structKey) {
      executorInfoRef.current = null
      setExecutorInfo(null)
      return
    }
    let cancelled = false
    getWorkflowExecutors(String(wfId), replayMode ? String(selectedExecutionId) : undefined)
      .then((resp) => {
        if (cancelled) return
        const data = resp.code === 200 ? resp.data ?? null : null
        executorInfoRef.current = data
        setExecutorInfo(data)
      })
      .catch(() => {
        if (cancelled) return
        executorInfoRef.current = null
        setExecutorInfo(null)
      })
    return () => {
      cancelled = true
    }
  }, [currentWorkflow?.id, structKey, replayMode, selectedExecutionId, nodeDefsTick])

  // 「输出可能不完整」标记：flowx 在执行器流被截断 / 声明 extract 却零提取时写入
  // <node>.__stream_truncated / <node>.__extract_missing，随 node_complete 事件合并进
  // 执行 metadata（键为扁平点键），这里还原成按节点的提示。
  const incompleteByNode = useMemo(() => {
    const out: Record<string, OutputIncompleteReason> = {}
    const meta = selectedExecution?.metadata as Record<string, unknown> | undefined
    const runtime = (meta?.metadata ?? {}) as Record<string, unknown>
    const isTrue = (value: unknown) => {
      if (value === true || value === 'true') return true
      if (value && typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
        return String((value as Record<string, unknown>).value) === 'true'
      }
      return false
    }
    for (const [key, value] of Object.entries(runtime)) {
      const dot = key.indexOf('.')
      if (dot <= 0 || !isTrue(value)) continue
      const nodeId = key.slice(0, dot)
      const field = key.slice(dot + 1)
      if (field === '__stream_truncated') out[nodeId] = 'stream-truncated'
      else if (field === '__extract_missing') out[nodeId] = 'extract-missing'
    }
    return out
  }, [selectedExecution])
  const incompleteRef = useRef<Record<string, OutputIncompleteReason>>({})
  incompleteRef.current = incompleteByNode

  // 节点失败原因（ux B-2）：执行节点记录里的 error 文本按 nodeId 归集，
  // 由下面的注入 effect 写进 node.data.errorMessage，供失败节点卡片直接展示。
  // 回放态来自快照节点记录；实时运行在 execution.completed 后会重载同样的记录。
  const executionNodes = useExecutionStore((s) => s.executionNodes)
  const nodeErrors = useMemo(() => {
    const out: Record<string, string> = {}
    for (const n of executionNodes) {
      const message = n.error?.trim()
      if (message) out[n.nodeId] = message
    }
    return out
  }, [executionNodes])
  const nodeErrorsRef = useRef<Record<string, string>>({})
  nodeErrorsRef.current = nodeErrors

  // 增量注入徽章/提示/失败原因（执行器查询、metadata、失败原因晚于图解析到达时生效），
  // 只改 data 保持 position 不变，避免丢失手动布局。
  // 回包是全新对象，必须按内容比较：否则每次查询都会把所有节点的 data 换代，
  // GlowNode 全量重渲染
  useEffect(() => {
    setNodes((prev) => {
      let changed = false
      const next = prev.map((n) => {
        const badge = executorFieldsFor(n.id, executorInfo, incompleteByNode)
        const errorMessage = nodeErrors[n.id]
        const cur = n.data as Record<string, unknown>
        if (
          stringifyUnknown(cur.executor) === stringifyUnknown(badge.executor) &&
          stringifyUnknown(cur.executorInstance) === stringifyUnknown(badge.executorInstance) &&
          cur.outputIncomplete === badge.outputIncomplete &&
          cur.errorMessage === errorMessage
        ) {
          return n
        }
        changed = true
        return { ...n, data: { ...cur, ...badge, errorMessage } }
      })
      return changed ? next : prev
    })
  }, [executorInfo, incompleteByNode, nodeErrors, setNodes])

  // 节点定位（ux B-2）：右侧「节点」面板 / 失败横幅请求把视野移到某个节点。
  // 走 canvasFocus 事件通道而不是 useReactFlow 直调——面板在 Provider 外。
  // 依赖刻意不含 nodes：订阅一次常驻，目标节点从 nodesRef 镜像里取最新值。
  useEffect(() => {
    return onCanvasFocus((nodeId) => {
      const node = nodesRef.current.find((n) => n.id === nodeId)
      if (!node) return
      // 同时把该节点设为唯一选中：选中态是「定位成功」的视觉确认
      setNodes((prev) => {
        let changed = false
        const next = prev.map((n) => {
          const shouldSelect = n.id === nodeId
          if (!!n.selected === shouldSelect) return n
          changed = true
          return { ...n, selected: shouldSelect }
        })
        return changed ? next : prev
      })
      // 居中：按实测尺寸取中心点（未测量时用节点默认尺寸兜底）；
      // 已放大的视野保持当前缩放，缩得很小的视野拉到 0.6 以便看清节点内容
      // 程序性移动：抑制窗口内的 onMoveStart 不记成用户手动操作（perf P-C1）
      markProgrammaticMove()
      const width = node.measured?.width ?? 260
      const height = node.measured?.height ?? 120
      setCenter(node.position.x + width / 2, node.position.y + height / 2, {
        zoom: Math.max(getZoom(), 0.6),
        duration: 500,
      })
    })
  }, [setNodes, setCenter, getZoom, markProgrammaticMove])

  // 将执行实例 metadata 中的节点输出（扁平点键：GetWeather.city）按节点分发到 nodeRuntimeData，
  // 驱动画布节点的「返回」区域与自定义 UI 组件展示真实数据
  useEffect(() => {
    const meta = selectedExecution?.metadata as Record<string, unknown> | undefined
    const runtime = (meta?.metadata ?? {}) as Record<string, unknown>
    const byNode: Record<string, Record<string, string>> = {}
    for (const [key, value] of Object.entries(runtime)) {
      const dot = key.indexOf('.')
      if (dot <= 0) continue
      const nodeId = key.slice(0, dot)
      const field = key.slice(dot + 1)
      if (!byNode[nodeId]) byNode[nodeId] = {}
      byNode[nodeId][field] = typeof value === 'string' ? value : JSON.stringify(value)
    }
    for (const [nodeId, outputs] of Object.entries(byNode)) {
      setNodeRuntimeData(nodeId, { outputs })
      patchNodeRuntime(nodeId)
    }
  }, [selectedExecution, setNodeRuntimeData, patchNodeRuntime])

  // 恢复节点预览（路线 A）：刷新页面/切换执行后拉媒体产物清单，把 kind=frame 的
  // 最新一份还原为 preview（物化缓存在磁盘，Studio 重启/第三方断网后仍可供给）；
  // 其余 kind（如 kind=input 的输入原图）回到 media 映射，供 widget 对比区使用。
  // 执行中的实时帧仍由 SSE node_preview 事件覆盖
  useEffect(() => {
    if (!selectedExecutionId) return
    let cancelled = false
    getExecutionMedia(String(selectedExecutionId))
      .then((resp) => {
        if (cancelled) return
        const items = resp.data?.media || []
        type Item = { path: string; updatedAt: string }
        const latestFrame: Record<string, Item> = {}
        const latestByKind: Record<string, Record<string, Item>> = {}
        for (const it of items) {
          const at = new Date(it.updatedAt).getTime()
          const kindMap = (latestByKind[it.nodeId] = latestByKind[it.nodeId] || {})
          const prevKind = kindMap[it.kind]
          if (!prevKind || at > new Date(prevKind.updatedAt).getTime()) {
            kindMap[it.kind] = { path: it.path, updatedAt: it.updatedAt }
          }
          if (it.kind !== 'frame') continue
          const cur = latestFrame[it.nodeId]
          if (!cur || at > new Date(cur.updatedAt).getTime()) {
            latestFrame[it.nodeId] = { path: it.path, updatedAt: it.updatedAt }
          }
        }
        for (const [nodeId, it] of Object.entries(latestFrame)) {
          setNodeRuntimeData(nodeId, {
            preview: {
              url: `/api/v1/media/file?path=${encodeURIComponent(it.path)}&t=${new Date(it.updatedAt).getTime()}`,
            },
          })
          patchNodeRuntime(nodeId)
        }
        for (const [nodeId, kindMap] of Object.entries(latestByKind)) {
          const media: Record<string, string> = {}
          for (const [kind, it] of Object.entries(kindMap)) {
            media[kind] = `/api/v1/media/file?path=${encodeURIComponent(it.path)}&t=${new Date(it.updatedAt).getTime()}`
          }
          setNodeRuntimeData(nodeId, { media })
          patchNodeRuntime(nodeId)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [selectedExecutionId, setNodeRuntimeData, patchNodeRuntime])

  // 订阅 SSE 事件
  // 注意：/api/v1/events 是**全局流**——所有流水线的执行事件都推过来（无 workflow 过滤）。
  // 执行/节点/预览类事件必须先用它圈定「本画布正在展示的那个执行」，否则别的流水线的
  // 运行会改写本画布：事故现场 = 选中运行中的执行（回放态），几分钟后别的流水线开始
  // （execution.started）→ selectExecution(别人的 id) → 页面的「选中执行不属于本
  // 流水线 ⇒ 退出回放态」 effect 立即生效，看起来就是「选中过一会自己取消了」；
  // 同理别人完成时的 stopExecution() 会把本端的运行态一起清掉，别人的 node_start
  // 还会因节点 id 跨流水线重名（Save/MaskPaint…）把本画布的节点点亮。
  //
  // 回读当前工作流最新定义（乐观锁回声跳过：revision 是内容哈希，一致即未变；
  // 老服务端不下发 revision 时回退比较 yamlConfig）。调用前先把本地挂起的
  // 参数写回冲刷落库，避免回读到未含本地编辑的旧版本覆盖内存状态。
  const refreshCurrentWorkflow = useCallback(async () => {
    const wf = useWorkflowStore.getState().currentWorkflow
    if (!wf) return
    await flushNodeParamsPersist()
    const resp = await getWorkflow(String(wf.id))
    const latest = useWorkflowStore.getState().currentWorkflow
    if (!resp.data || !latest || String(resp.data.id) !== String(latest.id)) return
    // 回声短路：revision 一致 = 确实没变（内容哈希）；老服务端不下发 revision 时比较 yamlConfig。
    // ⚠️ 不能改成「只看 yamlConfig 是否相同」：本端参数写回的 PUT 会让 revision 变，
    // 而 revision 是下一次 PUT 的乐观锁基线（baseRevision 取本地这份），跳过回写会让
    // 后续写回全部 409。画布侧重排已经由结构签名短路，这里保留原语义。
    const unchanged = resp.data.revision
      ? resp.data.revision === latest.revision
      : resp.data.yamlConfig === latest.yamlConfig
    if (unchanged) return
    useWorkflowStore.getState().setCurrentWorkflow({ ...resp.data, id: String(resp.data.id) })
  }, [])

  // 判定规则（执行间严格隔离，用户确认的语义）：
  // - eventAppliesToCanvas（视觉/日志数据）：只认「回放态选中的」那个执行。
  //   未选中任何执行时画布绝对干净——即使本端发起的运行还在后台跑，其节点事件、
  //   预览帧、输出、日志一律不进画布与日志面板；选中历史执行 A 时，正在跑的 B
  //   同样不得串进来。
  // - eventAppliesToRun（生命周期管理）：认「选中的」或「本页正在运行的」。
  //   只用于更新执行列表状态与停跑标记（不停跑 isExecuting 会卡死、运行按钮
  //   永远禁用），不直接渲染画布，故不受「未选中零痕迹」约束。
  const eventAppliesToCanvas = (payload: {
    execution_id?: unknown
    executionId?: unknown
  }) => {
    const rawId = payload?.execution_id ?? payload?.executionId
    if (rawId === undefined || rawId === null) return false
    const s = useExecutionStore.getState()
    return String(rawId) === s.selectedExecutionId
  }
  const eventAppliesToRun = (payload: {
    execution_id?: unknown
    executionId?: unknown
  }) => {
    const rawId = payload?.execution_id ?? payload?.executionId
    if (rawId === undefined || rawId === null) return false
    const s = useExecutionStore.getState()
    const id = String(rawId)
    return (
      id === s.runningExecutionId ||
      id === s.selectedExecutionId ||
      // 后台运行（他端发起）：收尾/暂停/恢复事件同样要写回，
      // 否则 observedRun 永远停在 running，胶囊变幽灵（更新执行状态即清空）
      id === s.observedRun?.executionId
    )
  }
  useEventStream('/api/v1/events', (type, data) => {
    if (type === 'workflow.updated') {
      // 后台（CLI/API/他端页面）更新了当前流水线：防抖回读最新定义，驱动画布增量刷新。
      // 注意 currentWorkflow.id 运行时可能是 number（列表页点击直接存入原始 API 项），
      // 比较前统一转字符串
      const payload = data as { id?: number | string }
      const wf = useWorkflowStore.getState().currentWorkflow
      if (!wf || payload.id === undefined || String(payload.id) !== String(wf.id)) return
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null
        refreshCurrentWorkflow().catch((err) =>
          console.error('Failed to refresh workflow after external update:', err)
        )
      }, 250)
      return
    }

    if (type === 'node.created' || type === 'node.updated' || type === 'node.deleted') {
      // 节点包后台变更（import/update/delete）：重取画布引用到的节点定义，
      // 按 nodeRef 重新匹配 ui 配置与版本
      setNodeDefsTick((t) => t + 1)
      return
    }

    // 新执行开始：**故意什么都不做**。本端点运行后的「自动进入该执行回放态」
    // 由页面 handleRun 依接口返回的 execution_id 本地完成（见 WorkflowCanvasPage），
    // 不依赖这个全局事件——否则他端（CLI/另一台设备）一齐跑，编辑态画布就会被
    // 拽进别人的回放态，或平白多出一身运行特效
    if (type === 'execution.started') {
      return
    }

    if (type === 'execution.updated') {
      // 快照被外部更新（CLI continue --no-run）：仅改图不执行。
      // 若当前正选中该执行，刷新快照与节点记录——新增节点以 idle 入场动画出现，
      // 状态不变（没有运行）
      const payload = data as { execution_id?: number }
      if (payload.execution_id) {
        const id = String(payload.execution_id)
        const execStore = useExecutionStore.getState()
        if (execStore.selectedExecutionId === id) {
          void execStore
            .refreshExecutionContext(id)
            .then(() => syncCanvasStatusesFromExecutionNodes())
        }
      }
      return
    }

    if (type === 'execution_start') {
      const payload = data as {
        execution_id?: number
        params?: Record<string, unknown>
      }
      if (payload.execution_id) {
        const id = String(payload.execution_id)
        // 别的流水线的续跑与本画布无关（否则会污染 executions 列表与运行态）
        if (!eventAppliesToRun(payload)) return
        useExecutionStore.getState().updateExecutionMetadata(id, {
          status: 'running',
          params: payload.params || {},
        })
        // 续跑（CLI/API 的 continue）不产生 execution.started 事件：若当前正选中
        // 该执行（回放态），主动刷新上下文——续跑可能已向快照追加节点，不刷新
        // 画布仍按旧快照渲染，新增节点不显示也无动画（此前需手动刷新页面）。
        // isExecuting 为 true 说明是本端发起的运行/续跑（execution.started 或
        // beginContinue 已处理），跳过避免重复拉取
        const execStore = useExecutionStore.getState()
        if (execStore.selectedExecutionId === id && !execStore.isExecuting) {
          // 带上归属：续跑的运行态只算在本流水线头上，不得把别的流水线详情页
          // 的运行按钮一起置成「运行中」
          execStore.beginContinue(id, useWorkflowStore.getState().currentWorkflow?.id)
          void execStore
            .refreshExecutionContext(id)
            .then(() => syncCanvasStatusesFromExecutionNodes())
        }
      }
      return
    }

    if (type === 'execution_paused') {
      const payload = data as { execution_id?: number }
      if (eventAppliesToRun(payload)) {
        useExecutionStore.getState().updateExecutionStatus(String(payload.execution_id), 'paused')
      }
      return
    }

    if (type === 'execution_resumed') {
      const payload = data as { execution_id?: number }
      if (eventAppliesToRun(payload)) {
        useExecutionStore.getState().updateExecutionStatus(String(payload.execution_id), 'running')
      }
      return
    }

    if (type === 'execution_cancelled') {
      const payload = data as { execution_id?: number }
      if (eventAppliesToRun(payload)) {
        const id = String(payload.execution_id)
        useExecutionStore.getState().updateExecutionStatus(id, 'cancelled')
        // 取消后运行中节点被终止：后端已将 running 节点落库 cancelled，
        // 重新拉取节点状态并同步画布，避免残留黄灯。
        // 仅当前正选中该执行才动画布——未选中时画布必须零痕迹
        if (useExecutionStore.getState().selectedExecutionId === id) {
          void useExecutionStore.getState().loadExecutionNodes(id).then(() => syncCanvasStatusesFromExecutionNodes())
        }
      }
      return
    }

    if (type === 'node_start') {
      const payload = data as { execution_id?: number; node_id?: string }
      // 节点 id 跨流水线重名（Save/MaskPaint …）：不过滤的话别人跑的节点
      // 会把本画布的节点点亮成 running
      if (payload.node_id && eventAppliesToCanvas(payload)) {
        updateNodeStatus(payload.node_id, 'running')
      }
      return
    }

    if (type === 'node_preview') {
      // 节点上报的媒体产物事件（路线 A 媒体通道统一化）：payload.path 是 Studio
      // 物化后的磁盘路径 → 用通用 media 出口直读（刷新/重启/第三方断网仍可供给
      // 最后一帧）。preview-frame 专用接口已删除：物化完成的事件带 path → 更新帧地址；
      // 物化中的纯进度事件（无 path）保留上一帧 url 只更新进度。
      const payload = data as {
        execution_id?: number
        node_id?: string
        progress?: number
        job_id?: string
        path?: string
        kind?: string
      }
      if (!payload.node_id || !eventAppliesToCanvas(payload)) return
      // 按 kind 分流：只有 frame（含缺省，兼容旧节点）驱动画布预览帧；其它 kind
      //（如节点执行时物化的输入原图 kind=input）存进 media 映射——否则输入原图会把
      // 过程帧顶掉（widget 的对比区靠 media.input 拿原图，见 compareInput 区）。
      const nodeId = payload.node_id
      const kind = payload.kind || 'frame'
      if (kind !== 'frame') {
        if (!payload.path) return
        const mediaUrl = `/api/v1/media/file?path=${encodeURIComponent(payload.path)}&t=${Date.now()}`
        const prevMedia = useWorkflowStore.getState().nodeRuntimeData[nodeId]?.media
        setNodeRuntimeData(nodeId, {
          media: { ...(prevMedia || {}), [kind]: mediaUrl },
        })
        patchNodeRuntime(nodeId)
        return
      }
      // 帧事件走 ~5fps 合并（trailing）：窗口内只保留最新一帧，最后一帧必达（P-14）
      queuePreviewFrame(nodeId, {
        progress: payload.progress,
        job_id: payload.job_id,
        path: payload.path,
        executionId: payload.execution_id !== undefined ? String(payload.execution_id) : undefined,
      })
      return
    }

    if (type === 'node_complete') {
      const payload = data as {
        execution_id?: number
        node_id?: string
        status?: string
        // 后端 persistRuntimeEvent 会把事件 Data 展开到顶层，outputs 与 node_id 平级
        outputs?: Record<string, unknown>
      }
      if (payload.node_id && eventAppliesToCanvas(payload)) {
        updateNodeStatus(payload.node_id, statusMap[payload.status || ''] || 'idle')
        // 节点终结后保留最后一帧预览：帧源（推理服务帧缓冲 1h TTL）与 Studio
        // 来源映射（2h TTL）在执行结束后仍可拉取，最后一次上报的 url 保持有效，
        // 画布继续展示该帧（进度条由组件在终态自行隐藏）；帧过期后由组件的
        // img onerror 回退占位。新一轮 node_preview/切换执行会覆盖或清空
        // 节点输出随 node_complete 实时下发：驱动画布节点 UI 即时展示输出，
        // 不必等执行结束后 metadata 的一次性同步（循环中跳过节点重发的事件
        // 携带相同输出，重复设置幂等无副作用）
        const outputs = payload.outputs
        if (outputs && Object.keys(outputs).length > 0) {
          const normalized: Record<string, string> = {}
          for (const [k, v] of Object.entries(outputs)) {
            normalized[k] = typeof v === 'string' ? v : JSON.stringify(v)
          }
          setNodeRuntimeData(payload.node_id, { outputs: normalized })
          patchNodeRuntime(payload.node_id)
        }
      }
      return
    }

    if (type === 'execution.log') {
      const payload = data as {
        execution_id?: number
        node_id?: string
        node_name?: string
        step_name?: string
        level?: string
        message?: string
        output?: string
        timestamp?: string
      }
      if (payload.execution_id) {
        if (eventAppliesToCanvas(payload)) {
          useExecutionStore.getState().appendRealtimeLog({
            id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            executionId: payload.execution_id,
            nodeId: payload.node_id,
            nodeName: payload.node_name || payload.node_id || 'system',
            stepName: payload.step_name,
            level: (payload.level?.toUpperCase() as ExecutionLog['level']) || 'INFO',
            message: payload.message || '',
            output: payload.output,
            timestamp: payload.timestamp ? new Date(payload.timestamp) : new Date(),
          })
        } else {
          // 严格隔离：日志不属于「正在展示的执行」一律丢弃。例外记账——若是本端
          // 正在运行（但未被选中）的执行，标记日志缺口：重新选中它时 selectExecution
          // 会依此从 DB 重载补齐（否则 live 执行跳过重载，缺口永远补不上）
          const s = useExecutionStore.getState()
          const id = String(payload.execution_id)
          if (id === s.runningExecutionId) s.markLiveLogGap(id)
        }
      }
      return
    }

    if (type === 'execution_complete') {
      const payload = data as {
        execution_id?: number
        status?: string
        params?: Record<string, unknown>
        metadata?: Record<string, unknown>
      }
      // 别的流水线的收尾事件不得停掉本端的运行态（stopExecution 是全局的）
      if (payload.execution_id && eventAppliesToRun(payload)) {
        const id = String(payload.execution_id)
        useExecutionStore.getState().updateExecutionMetadata(id, {
          status: (payload.status || 'success').toLowerCase(),
          params: payload.params || {},
          metadata: payload.metadata || {},
        })
        // 同步顶层执行状态：续跑不走 execution.completed（点事件），仅靠本事件收尾，
        // 不更新的话 selectedExecution.status 会一直停在 running，顶部暂停按钮残留
        useExecutionStore
          .getState()
          .updateExecutionStatus(
            id,
            (payload.status || 'success').toLowerCase() as ExecutionStatus['status'],
          )
        // 续跑（continue）不产生 execution.completed 事件，此处兜底结束运行态；
        // 普通运行该调用幂等（随后的 execution.completed 会重复设置，无副作用）
        if (useExecutionStore.getState().runningExecutionId === id) {
          useExecutionStore.getState().stopExecution()
        }
      }
      return
    }

    if (type === 'execution.completed') {
      const payload = data as { execution_id?: number; status?: string }
      if (eventAppliesToRun(payload)) {
        const id = String(payload.execution_id)
        if (useExecutionStore.getState().runningExecutionId === id) {
          useExecutionStore.getState().stopExecution()
        }
        useExecutionStore.getState().updateExecutionStatus(
          id,
          (payload.status as ExecutionStatus['status']) || 'success'
        )
        // 仅当前正选中该执行才重载刷新终态（节点/日志/metadata 落库后的最终态）；
        // 未选中时不得把画布拽进回放态——用户可能正刻意留在编辑态（零痕迹）
        if (useExecutionStore.getState().selectedExecutionId === id) {
          useExecutionStore.getState().selectExecution(id)
        }
      }
    }
  }, () => {
    // SSE 断线重连：断线期间错过的 workflow.updated 不会补发，
    // 重连后主动回读一次当前工作流，避免页面长期持有旧定义
    refreshCurrentWorkflow().catch((err) =>
      console.error('Failed to resync workflow after SSE reconnect:', err)
    )
  })

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNode(node.id)
  }, [])


  // 一键收缩/展开所有节点：节点尺寸变化 → measuredSizeKey 换代 → 实测重排落地
  // 后由「重排自动取景」统一重新取景（perf P-C1）。
  // 不再用 setTimeout(450) 定时取景：实测重排是异步的（防抖 120ms + ELK 秒级），
  // 450ms 时重排往往未落地，定时取景用的是**旧位置 + 新尺寸**的错误包围盒，
  // 会把视野拽到一个错误的框上，重排落地后再拽回来 —— 连续两次反向动画。
  const handleToggleAllNodes = useCallback(() => {
    setNodesCollapsed(!nodesCollapsed)
  }, [nodesCollapsed, setNodesCollapsed])

  return (
    <div className="w-full h-full relative" ref={canvasRootRef}>
      <ReactFlow
        nodes={displayNodes}
        edges={displayEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={onNodeClick}
        // 移动端禁用双击缩放：触屏双击会绕过 d3-zoom 的 filter（xyflow 源码注释
        // 明示），是移动端「意外缩放」的常见来源；捏合缩放不受影响
        zoomOnDoubleClick={!isMobile}
        // 用户手动平移/缩放的时刻：重排自动取景的宽限期基准（perf P-C1）。
        // 程序性移动（setViewport/setCenter 动画）同样会触发本回调，由
        // handleMoveStart 内的抑制窗口过滤
        onMoveStart={handleMoveStart}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: canvasFitPadding(isMobile) }}
        // 0.02：降级布局的大图可达 ~1.7 万 px 宽，0.1 下 fitView 被夹住会丢节点
        minZoom={CANVAS_MIN_ZOOM}
        maxZoom={CANVAS_MAX_ZOOM}
        nodesDraggable={mode === 'edit'}
        nodesConnectable={false}
        // 选中恒开（预览态也一样）：选中是**视图级反馈**而非编辑能力——
        // 预览态禁掉后点节点毫无反应，用户看不出自己点了谁（E2E round2 事故）。
        // 拖动/连线仍由 nodesDraggable / nodesConnectable 单独门控。
        elementsSelectable
        // 编辑态禁用退格删除：结构编辑属 YAML 的职责，画布上误按 Backspace
        // 删掉节点/边会造成「画布与 YAML 漂移」（删了没落库、再解析又复活，ux E-5）
        deleteKeyCode={null}
        panOnScroll={true}
        panOnDrag={true}
        selectionOnDrag={false}
        // 多选键位：同时接受 Shift / Control / Meta。
        // xyflow 默认在 Linux/Windows 上只认 Control（Shift 是框选键），但本画布
        // selectionOnDrag=false（Shift 不承担框选），所以 Shift+点击 可以安全地
        // 复用为多选键——否则 E2E 用 Shift+点击 只能选中 1 个节点。
        multiSelectionKeyCode={[...MULTI_SELECTION_KEY_CODES]}
        className="canvas-background"
      >
        {/* 星空点阵背景 */}
        <Background
          color="var(--canvas-dots)"
          gap={isMobile ? 16 : 24}
          size={1}
          style={{ background: 'transparent' }}
        />

        {/* 控制按钮 - 移动端隐藏 */}
        {!isMobile && (
          <Controls
            className="!bg-[var(--node-surface)] !border-white/10 !rounded-xl"
            style={{
              // @ts-expect-error React Flow custom style
              button: { background: 'transparent', color: 'rgb(var(--color-ink) / 0.6)', border: 'none' },
            }}
          />
        )}

        {/* flowchart subgraph 分组背景框（覆盖层，位于节点/边之下） */}
        <GroupFrames groups={graphGroups} />

        {/* 小地图：桌面/移动端均显示；移动端抬高避开底部 Tab 栏 */}
        <MiniMap
          className={`!bg-[var(--node-surface)] !border-white/10 !rounded-xl
                     ${isMobile ? '!mb-14 !mr-2' : ''}`}
          style={{ width: isMobile ? 144 : 200, height: isMobile ? 104 : 150 }}
          nodeColor={(node) => {
            // 状态色走 CSS 变量：浅色主题下自动加深（与 index.css --status-* 浅色变体同源）
            const colors: Record<string, string> = {
              idle: 'var(--status-idle)',
              running: 'var(--status-running)',
              success: 'var(--status-success)',
              failed: 'var(--status-error)',
              skipped: '#64748b',
            }
            return colors[node.data?.status as string] || 'var(--status-idle)'
          }}
          maskColor="var(--minimap-mask)"
          maskStrokeColor="rgba(34,211,238,0.85)"
          maskStrokeWidth={isMobile ? 2 : 1.5}
          pannable
          zoomable={false}
        />

      </ReactFlow>

      {/* 顶部工具栏：流水线名称/ID + 当前执行 ID + 运行控制按钮。
          不再使用浮动画布上的圆角胶囊（Panel），改为固定顶栏。
          控件全部出现时（运行中：运行/暂停/终止 + 历史 + 模式 + 方向）
          宽度可能不足，内层容器支持横向滑动，避免控件互相重叠 */}
      <div
        className={`absolute top-0 inset-x-0 z-10
                    border-b border-white/10 bg-panel/95
                    ${isMobile ? 'h-11' : 'h-12'}`}
      >
        <div
          className={`flex items-center gap-2 h-full overflow-x-auto overflow-y-hidden
                      scrollbar-hide ${isMobile ? 'px-2' : 'px-4'}`}
        >
        {/* 左侧：流水线名称 + 流水线 ID + 当前执行 ID */}
        <div className="flex items-center gap-2 flex-shrink-0">
          <span
            className={`text-white/80 font-medium truncate ${
              isMobile ? 'text-xs max-w-[120px]' : 'text-sm max-w-[240px]'
            }`}
          >
            {currentWorkflow?.name || t('canvas.noWorkflowSelected')}
          </span>
          {currentWorkflow && (
            <span className="text-white/35 text-xs flex-shrink-0 font-mono">
              #{currentWorkflow.id}
            </span>
          )}
          {selectedExecutionId && (
            <button
              onClick={onShowHistory}
              className="flex-shrink-0 text-xs px-1.5 py-0.5 rounded font-mono
                         bg-indigo-400/10 text-indigo-300 border border-indigo-400/20
                         hover:bg-indigo-400/20 transition-colors cursor-pointer"
              title={t('canvas.history')}
            >
              {t('canvas.currentExecution')} #{selectedExecutionId}
            </button>
          )}
          {/* 未选中任何执行（编辑态）但本端仍有运行中的执行：常驻「执行中 #id」胶囊，
              点击回到该执行——退出回放态后仍能看到/停下后台任务（ux A-2）。
              跨流水线的运行不在这里出现，避免点进去把本画布拽到别的流水线 */}
          {!selectedExecutionId && showBackgroundRun && activeRun && (
            <button
              onClick={() => {
                void selectExecutionAndSync(activeRun.id)
              }}
              className="flex-shrink-0 text-xs px-1.5 py-0.5 rounded font-mono
                         bg-cyan-400/10 text-cyan-300 border border-cyan-400/20
                         hover:bg-cyan-400/20 transition-colors cursor-pointer animate-pulse"
              title={t('canvas.selectExecution')}
            >
              {`${activeRun.status === 'paused' ? t('canvas.paused') : t('canvas.executing')} #${activeRun.id}`}
            </button>
          )}
        </div>

        {/* 右侧：运行/暂停按钮（action）+ 历史执行 + 预览/编辑切换 + 方向切换。
            ml-auto：宽度充足时贴右；不足时随整栏横向滑动 */}
        <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
        {action}
        <button
          onClick={onShowHistory}
          className="p-1.5 rounded-md flex-shrink-0 transition-colors
                     text-white/60 hover:text-white/80 hover:bg-white/10"
          title={t('canvas.history')}
        >
          <History className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
        </button>
        <button
          onClick={handleToggleAllNodes}
          className={`p-1.5 rounded-md flex-shrink-0 transition-colors ${
            nodesCollapsed
              ? 'text-cyan-300 bg-cyan-400/15 hover:bg-cyan-400/25'
              : 'text-white/60 hover:text-white/80 hover:bg-white/10'
          }`}
          title={nodesCollapsed ? t('canvas.expandAllNodes') : t('canvas.collapseAllNodes')}
        >
          {nodesCollapsed ? (
            <UnfoldVertical className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          ) : (
            <FoldVertical className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          )}
        </button>
        <button
          onClick={() => {
            const next = mode === 'preview' ? 'edit' : 'preview'
            // 进入编辑模式不再退出回放态：回放态+编辑=直接改当前执行实例的快照
            //（钉住机制，参数经 continue {run:false} 写回快照），编辑态无选中执行时
            // 仍编辑流水线模板定义
            setMode(next)
          }}
          className={`p-1.5 rounded-md flex-shrink-0 transition-colors ${
            mode === 'edit'
              ? 'text-cyan-300 bg-cyan-400/15 hover:bg-cyan-400/25'
              : 'text-white/60 hover:text-white/80 hover:bg-white/10'
          }`}
          title={mode === 'preview' ? t('canvas.previewMode') : t('canvas.editMode')}
        >
          {mode === 'preview' ? (
            <Eye className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          ) : (
            <LockKeyholeOpen className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          )}
        </button>
        <button
          onClick={() => setDirection((d) => (d === 'TB' ? 'LR' : 'TB'))}
          className="p-1.5 rounded-md flex-shrink-0 transition-colors
                     text-white/60 hover:text-white/80 hover:bg-white/10"
          title={direction === 'TB' ? t('canvas.switchToHorizontal') : t('canvas.switchToVertical')}
        >
          {direction === 'TB' ? (
            <ArrowLeftRight className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          ) : (
            <ArrowUpDown className={isMobile ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
          )}
        </button>
        </div>
        </div>
      </div>
    </div>
  )
}

export default function WorkflowCanvas({
  action,
  onShowHistory,
}: {
  action?: React.ReactNode
  onShowHistory?: () => void
}) {
  return (
    <ReactFlowProvider>
      <WorkflowCanvasInner action={action} onShowHistory={onShowHistory} />
    </ReactFlowProvider>
  )
}
