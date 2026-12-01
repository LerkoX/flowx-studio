import yaml from 'js-yaml'
import type mermaidType from 'mermaid'
import type { NodeWidgetParamSource } from '@/types/nodeWidget'

export interface ParsedNode {
  id: string
  label: string
}

export interface ParsedEdge {
  source: string
  target: string
  /** 转移条件标签（如 loop 回环条件），已剥离 {{ }} 模板符号 */
  label?: string
}

export interface ParsedGraph {
  nodes: ParsedNode[]
  edges: ParsedEdge[]
  /** flowchart subgraph 分组（仅 flowchart/graph 图头时存在）；nodeIds 为组内成员节点 ID */
  groups?: ParsedGroup[]
}

export interface ParsedGroup {
  id: string
  title: string
  nodeIds: string[]
}

/** 文本扫描出的 subgraph 块（不依赖 mermaid 的分组记账） */
export interface ScannedSubgraph {
  /** 显式声明的组 ID（`subgraph G3["标题"]` 的 G3）；自动 ID 形式下为 undefined */
  id?: string
  /** 组标题（已去引号）；无标题时缺省 */
  title?: string
  /** 块内出现过的节点 ID（含嵌套子组内的成员，按出现顺序、块内已去重） */
  nodeIds: string[]
}

// flowchart 语句里的连线符号（`-->` / `--x` / `-.->` / `==>` / `---` / `~~~` 等）
const FLOW_ARROW_RE = /\s*(?:<-->|<==>|--+[>ox]|==+[>ox]?|-\.+[>ox]?|~{3,}|--+)\s*/g

// 节点 ID 的起始字符集：遇到 shape 语法（[ ( { < ` 等）或修饰符（::: & @ 引号）即截断
const NODE_TOKEN_RE = /^[^\s[\](){}<>|&;:,"'@~*\\]+/

// 非节点声明的语句（样式/分类/交互/方向等指令行整行跳过）
const DIRECTIVE_RE = /^(?:style|classDef|class|linkStyle|click|accTitle|accDescr|direction)\b/

const SUBGRAPH_HEADER_RE = /^subgraph\b\s*(.*)$/
const SUBGRAPH_END_RE = /^end\b/

/** 去引号 + 去方括号（`["标题"]` → `标题`） */
function cleanSubgraphTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/^'|'$/g, '')
    .trim()
}

/**
 * 解析 subgraph 头：`subgraph G3["标题"]` / `subgraph G3 [标题]` / `subgraph "标题"` / `subgraph G3`。
 * 只把「紧跟 `[` 的第一个 token」当 ID，多词无 ID 的标题不会被误判成节点 ID。
 */
function parseSubgraphHeader(rest: string): { id?: string; title?: string } {
  const body = rest.trim()
  if (!body) return {}
  if (body.startsWith('"') || body.startsWith("'")) {
    return { title: cleanSubgraphTitle(body) || undefined }
  }
  const bracket = body.indexOf('[')
  if (bracket > 0) {
    const id = body.slice(0, bracket).trim()
    const title = cleanSubgraphTitle(body.slice(bracket))
    return { id: id || undefined, title: title || id || undefined }
  }
  if (!/\s/.test(body)) return { id: body, title: body }
  return { title: cleanSubgraphTitle(body) || undefined }
}

/** 从一条 flowchart 语句里取出所有节点 ID（边端点 + 裸节点声明，含 `A & B` 语法） */
function collectStatementNodeIds(text: string): string[] {
  const out: string[] = []
  // 先剥掉 shape 里的文本（A[标签] / A(圆角) / A{判定} / A[[库]] / A{{六边}}），
  // 标签内容可能含箭头、空格甚至 [*]，不能参与切分（顺手也去掉了 [*] 占位）
  const cleaned = text.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ')
  for (const segment of cleaned.split(FLOW_ARROW_RE)) {
    // 剥离 `-->|label|` 的管道标签（标签里可能含空格/中文）
    const noLabel = segment.replace(/^\s*\|[^|]*\|\s*/, '')
    for (const piece of noLabel.split('&')) {
      const m = NODE_TOKEN_RE.exec(piece.trim())
      if (m) out.push(m[0])
    }
  }
  return out
}

/**
 * 文本扫描 flowchart 的 subgraph 块成员。
 *
 * 为什么不直接信 mermaid 的 `db.getSubGraphs()[].nodes`：那是解析器内部的记账结果，
 * 只保证「边端点」入册；**块内单独出现的裸节点行**（`subgraph G3\n  MergeA\nend`）
 * 在不同 mermaid 版本里的入册行为并不一致，一旦漏记，该节点就会掉出分组
 * （画布上表现为「分组框只包住 1 个节点、其余成员不属于任何分组」）。
 * 这里按源码文本独立扫一遍，与 mermaid 的结果取并集，保证「组内出现过的节点
 * 都属于该组」不随解析器实现漂移。
 *
 * 语义：
 * - 裸节点行、边端点、`A & B` 组合写法都算成员；
 * - 嵌套子组的成员同时计入父组（父组框自然包住整棵子树）；
 * - `[*]` 占位符、`style`/`class`/`direction` 等指令行不算节点；
 * - 只做「出现即成员」，实不存在的 ID 由调用方按真实顶点表过滤。
 */
export function scanSubgraphMembers(graph: string): ScannedSubgraph[] {
  const blocks: ScannedSubgraph[] = []
  // 打开中的 subgraph 栈：[块, 块内已收集的 ID 集合]
  const stack: Array<{ block: ScannedSubgraph; seen: Set<string> }> = []

  for (const rawLine of graph.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('%%')) continue

    const header = SUBGRAPH_HEADER_RE.exec(line)
    if (header) {
      const { id, title } = parseSubgraphHeader(header[1])
      const block: ScannedSubgraph = { id, title, nodeIds: [] }
      blocks.push(block)
      stack.push({ block, seen: new Set<string>() })
      continue
    }

    if (SUBGRAPH_END_RE.test(line)) {
      stack.pop()
      continue
    }

    if (DIRECTIVE_RE.test(line)) continue

    // 一行里出现的节点计入**当前栈上所有**未闭合的组（嵌套成员归属父组）
    for (const id of collectStatementNodeIds(line)) {
      for (const frame of stack) {
        if (frame.seen.has(id)) continue
        frame.seen.add(id)
        frame.block.nodeIds.push(id)
      }
    }
  }

  return blocks
}

// mermaid 体积较大（~600KB），动态导入按需加载，避免拖慢首屏
let mermaidInstance: typeof mermaidType | null = null

async function getMermaid() {
  if (!mermaidInstance) {
    mermaidInstance = (await import('mermaid')).default
    mermaidInstance.initialize({ startOnLoad: false })
  }
  return mermaidInstance
}

/**
 * 解析 FlowX YAML 中的 stateDiagram-v2 图定义。
 *
 * 使用官方 mermaid 解析器（getDiagramFromText + stateDb）提取状态与转移关系，
 * 完整支持 stateDiagram-v2 语法（嵌套 state、描述、direction 等）。
 * 渲染仍由 ReactFlow 画布完成（保留执行状态高亮等交互），此处只做结构解析。
 * 解析失败时抛出错误。
 */
export async function parseWorkflowGraph(yamlConfig: string): Promise<ParsedGraph> {
  const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
  if (!doc || typeof doc !== 'object') {
    throw new Error('Invalid YAML: workflow config is not an object')
  }

  const graph = (doc.Graph || doc.graph || '') as string
  if (typeof graph !== 'string' || !graph.trim()) {
    throw new Error('Invalid YAML: missing Graph section')
  }

  const firstLine = graph.trim().split('\n', 1)[0].trim()
  if (/^(flowchart|graph)(\s|$)/.test(firstLine)) {
    return parseFlowchart(graph)
  }
  return parseStateDiagram(graph)
}

/**
 * 解析 flowchart/graph 图定义（支持 subgraph 分组）。
 *
 * flowchart 语法没有 [*] 起止伪状态，FlowX 约定沿用 stateDiagram 写法：
 * [*] --> X 标记入口、X --> [*] 标记出口。预处理阶段把它们映射为
 * __start__/__end__ 虚拟节点，与 stateDiagram 路径的画布表现一致。
 * subgraph 仅作视觉分组，成员关系通过 groups 返回，边全部拍平。
 */
async function parseFlowchart(graph: string): Promise<ParsedGraph> {
  const mermaid = await getMermaid()

  // [*] 起点/终点 → __start__/__end__（flowchart 解析器只接受 \w+ 节点 ID）
  const preprocessed = graph
    .split('\n')
    .map((line) => {
      let out = line.replace(/^(\s*)\[\*\](\s*-->)/, '$1__start__$2')
      out = out.replace(/(-->(?:\|[^|]*\|)?\s*)\[\*\](\s*)$/, '$1__end__$2')
      // mermaid 官方解析器对含 {{ }}/< 等特殊字符的管道标签要求加引号，
      // 未加引号的标签自动补上（后端 mermaid-check 两种写法都接受）
      out = out.replace(/\|([^"|][^|]*)\|/g, (_m, label) => `|"${label}"|`)
      return out
    })
    .join('\n')

  const diagram = await mermaid.mermaidAPI.getDiagramFromText(preprocessed)
  if (diagram.type !== 'flowchart-v2' && diagram.type !== 'flowchart') {
    throw new Error(`Graph must be a flowchart, got: ${diagram.type}`)
  }

  const db = diagram.db as {
    getVertices(): Map<string, { id: string; text?: string; label?: string }>
    getEdges(): Array<{ start: string; end: string; text?: string }>
    getSubGraphs(): Array<{ id: string; title: string; nodes: string[] }>
  }

  const vertices = db.getVertices()
  const rawEdges = db.getEdges()
  const subGraphs = db.getSubGraphs()

  const nodesMap = new Map<string, ParsedNode>()
  const edges: ParsedEdge[] = []

  for (const [id, v] of vertices) {
    if (id === '__start__' || id === '__end__') continue
    const label = (v.text || v.label || id).trim() || id
    nodesMap.set(id, { id, label })
  }

  const extractLabel = (text?: string): string | undefined => {
    if (!text) return undefined
    // mermaid 对标签文本做 HTML 转义（如 < → &lt;），还原后再剥离模板符号
    const unescaped = text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
    const stripped = unescaped.replace(/^\{\{\s*/, '').replace(/\s*\}\}$/, '').trim()
    return stripped || undefined
  }

  let hasStartEdge = false
  let hasEndEdge = false
  for (const e of rawEdges) {
    const label = extractLabel(e.text)
    if (e.start === '__start__') {
      if (nodesMap.has(e.end)) {
        hasStartEdge = true
        edges.push({ source: '__start__', target: e.end, label })
      }
      continue
    }
    if (e.end === '__end__') {
      if (nodesMap.has(e.start)) {
        hasEndEdge = true
        edges.push({ source: e.start, target: '__end__', label })
      }
      continue
    }
    if (nodesMap.has(e.start) && nodesMap.has(e.end)) {
      edges.push({ source: e.start, target: e.end, label })
    }
  }

  if (hasStartEdge) nodesMap.set('__start__', { id: '__start__', label: 'Start' })
  if (hasEndEdge) nodesMap.set('__end__', { id: '__end__', label: 'End' })

  const nodes: ParsedNode[] = []
  const start = nodesMap.get('__start__')
  const end = nodesMap.get('__end__')
  if (start) nodes.push(start)
  for (const [id, node] of nodesMap) {
    if (id !== '__start__' && id !== '__end__') nodes.push(node)
  }
  if (end) nodes.push(end)

  // subgraph 成员关系：mermaid 只保证「边端点」入册（节点数组里还会混入嵌套子组 ID），
  // 裸节点行可能漏记 → 与文本扫描结果取并集（见 scanSubgraphMembers）
  const scanned = scanSubgraphMembers(graph)
  const scannedById = new Map<string, ScannedSubgraph>()
  const scannedByTitle = new Map<string, ScannedSubgraph>()
  for (const block of scanned) {
    if (block.id) scannedById.set(block.id, block)
    if (block.title) scannedByTitle.set(block.title, block)
  }
  const blockOf = (g: { id: string; title?: string }): ScannedSubgraph | undefined => {
    const byId = scannedById.get(g.id)
    if (byId) return byId
    const title = cleanSubgraphTitle(g.title || '')
    return title ? scannedByTitle.get(title) : undefined
  }

  // 分组顺序 = 图里**声明顺序**（不是 mermaid 的嵌套后序）：
  // ① 嵌套时父组先于子组，父组才能先认领整棵子树的成员——否则父组就只剩
  //    自己直属的节点，父组框包不住子树（而 mermaid 返回的数组是子组在前）；
  // ② 调色板按声明顺序配色，不受嵌套层级影响。
  const declarationIndex = new Map<ScannedSubgraph, number>()
  scanned.forEach((block, idx) => declarationIndex.set(block, idx))
  const ordered = subGraphs
    .map((g, idx) => ({ g, idx, block: blockOf(g) }))
    .sort((a, b) => {
      const ai = a.block ? declarationIndex.get(a.block)! : Number.MAX_SAFE_INTEGER
      const bi = b.block ? declarationIndex.get(b.block)! : Number.MAX_SAFE_INTEGER
      return ai === bi ? a.idx - b.idx : ai - bi
    })

  const groups: ParsedGroup[] = []
  for (const { g, block } of ordered) {
    const extra = block?.nodeIds ?? []
    const members: string[] = []
    const seen = new Set<string>()
    for (const nid of [...g.nodes, ...extra]) {
      // 过滤：不存在的顶点、嵌套子组 ID、[*] 起止伪状态
      if (!nodesMap.has(nid) || nid === '__start__' || nid === '__end__') continue
      if (seen.has(nid)) continue
      seen.add(nid)
      members.push(nid)
    }
    if (members.length === 0) continue
    groups.push({
      id: g.id,
      title: cleanSubgraphTitle(g.title || '') || g.id,
      nodeIds: members,
    })
  }

  // 同一节点只归属首个出现它的分组（与 AutoLayout / GroupFrames 的归属口径一致，
  // 在这里先收敛一次，避免下游三处各自去重、口径漂移）
  const claimed = new Set<string>()
  for (const g of groups) {
    g.nodeIds = g.nodeIds.filter((id) => (claimed.has(id) ? false : (claimed.add(id), true)))
  }

  return { nodes, edges, groups: groups.length > 0 ? groups : undefined }
}

/**
 * 从 FlowX YAML 中提取各节点实例的 nodeRef（节点包名）。
 * 返回 { 节点实例ID: 节点包名 }，用于画布将节点实例与节点包（含 ui 配置）关联。
 * 解析失败或节点未声明 nodeRef 时对应条目缺省。
 */
export function parseNodeRefs(yamlConfig: string): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
    if (!doc || typeof doc !== 'object') return result
    const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
    if (!nodes || typeof nodes !== 'object') return result
    for (const [id, def] of Object.entries(nodes)) {
      if (!def || typeof def !== 'object') continue
      const config = (def as Record<string, unknown>).config as Record<string, unknown> | undefined
      const ref = config?.nodeRef ?? (def as Record<string, unknown>).nodeRef
      if (typeof ref === 'string' && ref) result[id] = ref
    }
  } catch {
    // YAML 解析失败时返回已提取部分
  }
  return result
}

/**
 * 从 FlowX YAML 中提取各节点实例的参数绑定（config.params）。
 * 返回 { 节点实例ID: { 参数名: 绑定值 } }，值为常量或上游引用模板字符串。
 * 标量值统一转为 string（与后端 parseParamBindings 的 %v 语义一致）。
 * 解析失败或节点未绑定参数时对应条目缺省。
 */
export function parseNodeParams(yamlConfig: string): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {}
  try {
    const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
    if (!doc || typeof doc !== 'object') return result
    const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
    if (!nodes || typeof nodes !== 'object') return result
    for (const [id, def] of Object.entries(nodes)) {
      if (!def || typeof def !== 'object') continue
      const config = (def as Record<string, unknown>).config as Record<string, unknown> | undefined
      const raw = config?.params
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const params: Record<string, string> = {}
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        params[k] = typeof v === 'string' ? v : String(v)
      }
      if (Object.keys(params).length > 0) result[id] = params
    }
  } catch {
    // YAML 解析失败时返回已提取部分
  }
  return result
}

// 整串单模板匹配：{{ ... }}（允许内部空白），多模板拼接/混合文本视为字面值
const FULL_TEMPLATE_RE = /^\{\{\s*([^{}]+?)\s*\}\}$/

// 去掉模板过滤器（如 {{ Param.x | default(1) }} → "Param.x"）
function templateBase(expr: string): string {
  return expr.split('|')[0].trim()
}

// 解析单个绑定值的来源：{{ Param.xxx }} → workflow；{{ NodeId.field }} → node；其余 → literal
function resolveParamSource(
  raw: string,
  workflowParams: Record<string, unknown>,
  nodeNames: Record<string, string>,
): NodeWidgetParamSource {
  const m = FULL_TEMPLATE_RE.exec(raw)
  if (!m) return { kind: 'literal' }
  const base = templateBase(m[1])
  if (base.startsWith('Param.')) {
    const paramName = base.slice('Param.'.length).trim()
    const source: NodeWidgetParamSource = { kind: 'workflow', paramName }
    if (paramName && Object.prototype.hasOwnProperty.call(workflowParams, paramName)) {
      const v = unwrapWorkflowParamValue(workflowParams[paramName])
      if (v !== undefined) source.paramValue = v
    }
    return source
  }
  const dot = base.indexOf('.')
  if (dot > 0) {
    const nodeId = base.slice(0, dot).trim()
    const field = base.slice(dot + 1).trim()
    if (nodeId && field) {
      const source: NodeWidgetParamSource = { kind: 'node', nodeId, field }
      const displayName = nodeNames[nodeId]
      if (displayName) source.nodeName = displayName
      return source
    }
  }
  // 无法识别的模板表达式：按字面值处理（组件回退展示原始绑定串）
  return { kind: 'literal' }
}

// Param 区参数值解包：支持标量或 { value, description } 结构，统一转字符串
function unwrapWorkflowParamValue(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'object' && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>
    if ('value' in obj) return unwrapWorkflowParamValue(obj.value)
    return undefined
  }
  return typeof v === 'string' ? v : String(v)
}

/**
 * 从 FlowX YAML 中提取各节点实例的显示名（Nodes.<id>.name）。
 * 返回 { 节点实例ID: 显示名 }，未设置 name 的节点条目缺省。
 */
export function parseNodeNames(yamlConfig: string): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
    if (!doc || typeof doc !== 'object') return result
    const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
    if (!nodes || typeof nodes !== 'object') return result
    for (const [id, def] of Object.entries(nodes)) {
      if (!def || typeof def !== 'object') continue
      const name = (def as Record<string, unknown>).name
      if (typeof name === 'string' && name) result[id] = name
    }
  } catch {
    // YAML 解析失败时返回已提取部分
  }
  return result
}

/**
 * 解析各节点实例参数绑定的来源信息（供节点自定义 UI 渲染「该值从哪来」）。
 * 返回 { 节点实例ID: { 参数名: 来源 } }：
 * - {{ Param.xxx }} → { kind: 'workflow', paramName, paramValue（Param 区当前值） }
 * - {{ NodeId.field }} → { kind: 'node', nodeId, nodeName, field }（runtimeValue 由画布运行时补充）
 * - 字面值 / 无法识别的模板 → { kind: 'literal' }
 */
export function parseParamSources(
  yamlConfig: string,
): Record<string, Record<string, NodeWidgetParamSource>> {
  const result: Record<string, Record<string, NodeWidgetParamSource>> = {}
  try {
    const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
    if (!doc || typeof doc !== 'object') return result
    const workflowParams = ((doc.Param || doc.param) || {}) as Record<string, unknown>
    const nodeNames = parseNodeNames(yamlConfig)
    const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
    if (!nodes || typeof nodes !== 'object') return result
    for (const [id, def] of Object.entries(nodes)) {
      if (!def || typeof def !== 'object') continue
      const config = (def as Record<string, unknown>).config as Record<string, unknown> | undefined
      const raw = config?.params
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const sources: Record<string, NodeWidgetParamSource> = {}
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const strVal = typeof v === 'string' ? v : String(v)
        sources[k] = resolveParamSource(strVal, workflowParams, nodeNames)
      }
      if (Object.keys(sources).length > 0) result[id] = sources
    }
  } catch {
    // YAML 解析失败时返回已提取部分
  }
  return result
}

async function parseStateDiagram(graph: string): Promise<ParsedGraph> {
  const mermaid = await getMermaid()

  const diagram = await mermaid.mermaidAPI.getDiagramFromText(graph)
  if (diagram.type !== 'stateDiagram' && diagram.type !== 'state') {
    throw new Error(`Graph must be a stateDiagram-v2, got: ${diagram.type}`)
  }

  // stateDiagram 的 db 提供 getStates()/getRelations()
  const db = diagram.db as {
    getStates(): Map<string, { id: string; type?: string; descriptions?: string[] }>
    getRelations(): Array<{ id1: string; id2: string; title?: string }>
  }

  const states = db.getStates()
  const relations = db.getRelations()

  const nodesMap = new Map<string, ParsedNode>()
  const edges: ParsedEdge[] = []

  // 注册普通状态节点；mermaid 官方解析器将 [*] 起止伪状态表示为
  // id 形如 root_start / root_end 的节点（type 为 default）。
  // 注意只匹配 root_ 前缀，节点本身可以合法命名为 start/end
  const startIds: string[] = []
  const endIds: string[] = []
  for (const [id, stmt] of states) {
    if (/(^|_)root_start\d*$/.test(id)) {
      startIds.push(id)
      continue
    }
    if (/(^|_)root_end\d*$/.test(id)) {
      endIds.push(id)
      continue
    }
    const label = stmt.descriptions?.[0] || id
    nodesMap.set(id, { id, label })
  }

  const isStart = (id: string) => startIds.includes(id)
  const isEnd = (id: string) => endIds.includes(id)
  let hasStartEdge = false
  let hasEndEdge = false

  // mermaid 转移标签形如 "{{ iteration < 3 }}"，剥离模板符号后作为条件展示
  const extractLabel = (title?: string): string | undefined => {
    if (!title) return undefined
    const text = title.replace(/^\{\{\s*/, '').replace(/\s*\}\}$/, '').trim()
    return text || undefined
  }

  for (const rel of relations) {
    const { id1, id2 } = rel
    const label = extractLabel(rel.title)
    if (isStart(id1) && isStart(id2)) continue
    if (isEnd(id1) && isEnd(id2)) continue

    if (isStart(id1)) {
      // [*] --> X  ⇒  __start__ --> X
      if (nodesMap.has(id2)) {
        hasStartEdge = true
        edges.push({ source: '__start__', target: id2, label })
      }
      continue
    }
    if (isEnd(id2)) {
      // X --> [*]  ⇒  X --> __end__
      if (nodesMap.has(id1)) {
        hasEndEdge = true
        edges.push({ source: id1, target: '__end__', label })
      }
      continue
    }
    if (nodesMap.has(id1) && nodesMap.has(id2)) {
      edges.push({ source: id1, target: id2, label })
    }
  }

  if (hasStartEdge) {
    nodesMap.set('__start__', { id: '__start__', label: 'Start' })
  }
  if (hasEndEdge) {
    nodesMap.set('__end__', { id: '__end__', label: 'End' })
  }

  // 起始/终止节点排在首尾，保持画布上稳定的阅读顺序
  const nodes: ParsedNode[] = []
  const start = nodesMap.get('__start__')
  const end = nodesMap.get('__end__')
  if (start) nodes.push(start)
  for (const [id, node] of nodesMap) {
    if (id !== '__start__' && id !== '__end__') nodes.push(node)
  }
  if (end) nodes.push(end)

  return { nodes, edges }
}
