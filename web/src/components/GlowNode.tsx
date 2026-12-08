import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { motion } from 'framer-motion'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { AlertTriangle, ChevronDown, ChevronUp, Loader2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { useExecutionStore } from '@/stores/executionStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { getCurrentTheme } from '@/utils/theme'
import { withImageThumb } from '@/utils/mediaThumb'
import ModuleNodeWidget, { buildWidgetUrl } from '@/components/ModuleNodeWidget'
import NodeEmptyState from '@/components/NodeEmptyState'
import OutputExplorer from '@/components/OutputExplorer'
import type { NodeWidgetExecution, NodeWidgetParamSource, NodeWidgetProps } from '@/types/nodeWidget'
import type { NodeUIConfig } from '@/types/node'
import type { NodePreview, NodeRuntimeData } from '@/types/workflow'
import type { ExecutionStatus } from '@/types/execution'
import type { NodeWidgetStatus } from '@/types/nodeWidget'
import type { ExecutorInstanceInfo, NodeExecutorInfo, OutputIncompleteReason } from '@/types/workflow'

interface GlowNodeData {
  id: string
  name: string
  description?: string
  /** 节点状态；回放态直接播种后端执行节点记录，可能出现 paused/cancelled/pending 等非画布态取值 */
  status: string
  language?: string
  icon?: string
  accentColor?: string
  inputs?: string[]
  outputs?: Record<string, string>
  direction?: 'TB' | 'LR'
  /** 节点包名（config.nodeRef） */
  nodeRef?: string
  /** 节点包数据库 ID（用于加载 ui bundle） */
  nodeDbId?: string
  /** 节点包更新时间（bundle URL 缓存破坏） */
  nodeUpdatedAt?: string
  /** 自定义 UI 组件配置 */
  ui?: NodeUIConfig
  /** 节点实例当前参数绑定（workflow YAML config.params），供自定义 UI 展示 */
  params?: Record<string, string>
  /** 各参数绑定的来源信息（Studio 解析 YAML 生成；node 类的 runtimeValue 由本组件补充） */
  paramSources?: Record<string, NodeWidgetParamSource>
  /** 参数写回回调（编辑态提供；回放态缺省，组件进入只读） */
  onParamsChange?: (params: Record<string, string>) => void
  /** 画布编辑模式标记：false 时节点不可拖动、内嵌 UI 不可交互（缺省视为 true）。
   *  与「选中」无关——选中态由 xyflow 的 selected prop 传入，预览态同样生效 */
  interactive?: boolean
  /** 编辑态补充：本流水线最近一次成功执行的各节点输出（上游节点ID → 字段 → 值），
   * 供 widget 在无运行实例时解析绑定运行时值（mask-paint 底图、绑上游地址的模型下拉等） */
  lastOutputs?: Record<string, Record<string, string>>
  /** 离场标记：节点被外部删除后先播缩小淡出动画，再由画布移除 */
  leaving?: boolean
  /** 关联高亮压暗：有选中节点时，不在其上下游链路上的节点降低不透明度
      退到背景（选中节点 ∪ 全祖先 ∪ 全后代保持原样）；无选中时缺省 */
  flowDimmed?: boolean
  /** 节点运行中推送的实时预览帧（如采样逐帧图像）：透传给自定义 UI 组件
      （props.preview）由其自行渲染；外壳不渲染预览。node_complete 后保留最后一帧
      （帧源有 TTL，过期由组件 onerror 回退），切换/取消选中执行时随运行时数据清除 */
  preview?: NodePreview
  /** 节点其它媒体产物（kind → 媒体出口 URL），目前用于 kind=input 的物化输入
      原图：对比控件在推理服务对象被驱逐后仍能复现「原图」侧 */
  media?: Record<string, string>
  /** 节点最终跑在哪个执行器上（画布查询 /workflows/:id/executors 注入；
      编辑态按当前定义实时解析，回放态用执行快照，与当时实际执行一致） */
  executor?: NodeExecutorInfo
  /** 执行器实例详情（徽章 tooltip 里的镜像/地址） */
  executorInstance?: ExecutorInstanceInfo
  /** 输出可能不完整：执行器流被截断（已重挂/补齐）或声明了 extract 却零提取 */
  outputIncomplete?: OutputIncompleteReason
  /** 节点失败原因（画布按执行节点记录 / SSE 注入）：失败节点卡片直接展示，
   *  用户不必翻日志才能知道为什么红 */
  errorMessage?: string
}

function toWidgetExecution(exec: ExecutionStatus | null): NodeWidgetExecution | null {
  if (!exec) return null
  const toISO = (d?: Date | string) => (d ? (d instanceof Date ? d.toISOString() : String(d)) : undefined)
  return {
    id: exec.id,
    status: exec.status,
    trigger: exec.trigger,
    startedAt: toISO(exec.startedAt),
    completedAt: toISO(exec.completedAt),
    durationMs: exec.durationMs,
    errorMessage: exec.errorMessage,
    errorNodeId: exec.errorNodeId,
    metadata: exec.metadata,
  }
}

// 无引用时的稳定空数组：避免 selector 闭包每次渲染换新引用
const EMPTY_REFS: string[] = []

const statusConfig = {
  idle: { color: '#94a3b8', glow: 'none' },
  running: { color: '#22d3ee', glow: 'cyan' },
  success: { color: '#34d399', glow: 'emerald' },
  failed: { color: '#fb7185', glow: 'rose' },
  skipped: { color: '#64748b', glow: 'none' },
}

// 浅色主题状态色板（深色值在浅灰节点面上对比度不足）：色值加深，与 index.css
// --status-* 浅色变体同族。组件已订阅主题（下方 useSettingsStore），切换时会重渲染
const statusColorsLight: Record<keyof typeof statusConfig, string> = {
  idle: '#64748b',
  running: '#0891b2',
  success: '#059669',
  failed: '#e11d48',
  skipped: '#64748b',
}

// 执行器徽章配色：docker 蓝 / local 灰；降级、匿名实例等带 warning 的用琥珀色提醒
// 双份色板：浅色主题下加深保证浅底可读性
const executorBadgeColor = (info: NodeExecutorInfo, isLight: boolean): string => {
  if (info.warning) return isLight ? '#d97706' : '#fbbf24'
  if (info.type === 'docker') return isLight ? '#0284c7' : '#38bdf8'
  if (info.type === 'local') return isLight ? '#64748b' : '#94a3b8'
  return isLight ? '#7c3aed' : '#a78bfa'
}

const GlowNode = memo(({ data, selected }: NodeProps) => {
  const { t } = useTranslation()
  const nodeData = data as unknown as GlowNodeData
  const { name, description, language, accentColor = '#6366f1' } = nodeData
  // 低缩放 LOD 占位块取色（perf）：content-visibility 加在 React Flow 的节点容器
  // （.react-flow__node，本组件的父级）上，而 CSS 变量只向下继承——因此把节点的
  // accentColor 回写到父级节点的 --node-accent，占位框才能与节点自身配色一致。
  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const parent = rootRef.current?.parentElement
    if (parent) parent.style.setProperty('--node-accent', accentColor)
  }, [accentColor])
  // 节点**原始**状态（透传给 widget / 空态映射）：回放态可能是 pending/cancelled/
  // paused 等画布态之外的取值，不能在这里就归约成 idle，否则 widget 与空态会把
  // 「已取消/已暂停」误报成「尚未执行」
  const nodeStatus = (nodeData.status || 'idle') as NodeWidgetStatus
  // 视觉状态：未知状态回退为 idle（状态色板/光晕只认这 5 种），避免渲染崩溃
  type VisualStatus = keyof typeof statusConfig
  const status = (nodeStatus in statusConfig ? nodeStatus : 'idle') as VisualStatus
  // 状态色按主题取双份色板（组件订阅主题，切换时重渲染）
  // theme 提为组件内常量：主题切换（下方 useSettingsStore 订阅触发重渲染）时
  // widgetProps memo 依赖它换代，ModuleNodeWidget 的 propsKey 随之变化，
  // 从而调用 widget 的 update()（修复 memo 依赖数组不含 theme 的旧缺陷，
  // 此前 theme 只在首次 mount 时正确，切换后 widget 永远收不到新 theme）
  const theme = getCurrentTheme()
  const isLight = theme === 'light'
  const config = isLight
    ? { ...statusConfig[status], color: statusColorsLight[status] }
    : statusConfig[status]
  const isMobile = useIsMobile()

  const hasUI = !!(nodeData.ui?.entry && nodeData.nodeDbId)
  // 执行器徽章：名称/类型/来源/实例详情与输出完整性提示（画布注入）
  const executor = nodeData.executor
  const executorInstance = nodeData.executorInstance
  const outputIncomplete = nodeData.outputIncomplete
  // 失败原因：只在失败节点上展示（成功/跳过节点的记录里也可能带历史错误文本）
  const errorMessage = status === 'failed' ? nodeData.errorMessage?.trim() || undefined : undefined

  // 预览模式：内嵌 UI 不可交互，且不下发 onParamsChange（组件按契约进入只读）
  const interactive = nodeData.interactive !== false
  const uiWidth = nodeData.ui?.width || 260
  // ui.height <= 0：自适应高度——组件内容撑开节点外壳（不定高），此时跳过移动端等比缩放。
  // 注意哨兵值必须用 -1 而非 0：服务端 UI.Height 是 `json:"height,omitempty"`，0 会被丢弃
  const rawUiHeight = nodeData.ui?.height
  const autoHeight = rawUiHeight != null && rawUiHeight <= 0
  const uiHeight = autoHeight ? 0 : (rawUiHeight || 120)
  // 组件宽度 PC/手机同策略：恒按 ui.width 原宽渲染、不缩放；
  // 超宽组件在手机上超出视口，靠画布双指缩放/拖动查看（与 PC 体验一致）
  const widgetWidth = uiWidth

  // 收缩状态：桌面端默认展开；移动端默认收起（ui.collapsed === false 的组件除外）。
  // 节点头部 chevron 单独切换为本地覆盖；顶栏「一键收缩/展开」经全局 tick 信号
  // 下发目标状态并重置本地覆盖。收缩/展开改变节点实测尺寸，画布按尺寸变化自动重排
  const defaultCollapsed = isMobile && !(hasUI && nodeData.ui?.collapsed === false)
  const [collapsedOverride, setCollapsedOverride] = useState<boolean | null>(null)
  const collapseTick = useWorkflowStore((s) => s.nodesCollapseTick)
  const globalCollapsed = useWorkflowStore((s) => s.nodesCollapsed)
  useEffect(() => {
    // 全局信号（含初始挂载外的每次 tick 变化）重置本地覆盖；tick 为 0 时保持默认
    setCollapsedOverride(null)
  }, [collapseTick])
  const collapsed = collapsedOverride ?? (collapseTick > 0 ? globalCollapsed : defaultCollapsed)
  // 带 UI 组件时，桌面端原生入参/返回摘要默认折叠为“查看数据”开关
  const [rawDataExpanded, setRawDataExpanded] = useState(false)

  // 执行器徽章 tooltip：实例名/类型、镜像、地址、解析来源、降级提示
  const executorTooltip = useMemo(() => {
    if (!executor) return undefined
    const sourceKey = executor.source ? `canvas.executorSource_${executor.source.replace(/-/g, '_')}` : ''
    const sourceLabel = sourceKey ? t(sourceKey) : ''
    const lines = [
      `${t('canvas.executorLabel')}: ${executor.executor || '—'} (${executor.type || '—'})`,
    ]
    if (executorInstance?.image) lines.push(`${t('canvas.executorImage')}: ${executorInstance.image}`)
    if (executorInstance?.host) lines.push(`${t('canvas.executorHost')}: ${executorInstance.host}`)
    // i18next 缺键时原样返回 key，此时回退到原始 source 值
    if (sourceLabel && sourceLabel !== sourceKey) lines.push(`${t('canvas.executorSource')}: ${sourceLabel}`)
    if (executor.warning) lines.push(`${t('canvas.executorWarning')}: ${executor.warning}`)
    return lines.join('\n')
  }, [executor, executorInstance, t])

  const outputIncompleteTooltip = outputIncomplete
    ? outputIncomplete === 'stream-truncated'
      ? t('canvas.outputIncompleteStream')
      : t('canvas.outputIncompleteExtract')
    : undefined

  // 仅带 UI 组件的节点订阅执行实例 metadata，避免无关重渲染
  const selectedExecution = useExecutionStore((s) => (hasUI ? s.selectedExecution : null))
  // 实时执行期间降低未执行节点存在感；布尔订阅只在开始/结束时重渲染
  const isExecuting = useExecutionStore((s) => s.isExecuting)
  const runningWorkflowId = useExecutionStore((s) => s.runningWorkflowId)
  // 只订阅 id 字符串（引用稳定），避免参数编辑等引发的 currentWorkflow 换代重渲染
  const currentWorkflowId = useWorkflowStore((s) =>
    s.currentWorkflow ? String(s.currentWorkflow.id) : null,
  )
  // isExecuting 是全局标记，需叠加归属：否则 A 流水线在跑时切到 B，B 画的节点
  // 也会被误判成「待执行」而降低存在感。runningWorkflowId 为 null 时回退旧行为
  const runningHere =
    isExecuting && (!runningWorkflowId || runningWorkflowId === currentWorkflowId)
  const pendingDuringRun = runningHere && status === 'idle'
  // 本节点自己的运行期数据切片（perf P-10）：整表订阅已从画布移除，改由每个节点
  // 按 id 订阅——别的节点的预览帧/输出更新不会唤醒本组件。store 里没有本节点条目时
  // 回退 data 里的构建期种子（回放态首帧、图重建后的首渲染仍可用）。
  const runtime = useWorkflowStore((s) => s.nodeRuntimeData[nodeData.id] as NodeRuntimeData | undefined)
  const inputs = runtime ? runtime.inputs : nodeData.inputs
  const outputs = runtime ? runtime.outputs : nodeData.outputs
  const preview = runtime ? runtime.preview : nodeData.preview
  const media = runtime ? runtime.media : nodeData.media

  // 缩略图改写（perf：画布缩放卡顿治理）：preview/media 里的图片 URL 统一追加
  // ?w=768（服务端等比缩放 + 磁盘缓存）——回放态一张画布可能上百张全尺寸 PNG
  // （111MB 级），浏览器全量解码 + 缩放时每帧重光栅化是卡顿主因。widget 零改动。
  const thumbPreview = useMemo(
    () => {
      if (!preview?.url) return preview
      const thumb = withImageThumb(preview.url)
      return thumb === preview.url ? preview : { ...preview, url: thumb }
    },
    [preview],
  )
  // 运行中进度（0~1，来自节点 preview 上报的 job 步进）：只在有真实数值时展示，
  // 没有预览上报的节点（未配 preview_every）不显示进度条，避免假的 0%
  const rawProgress = preview?.progress
  const runProgress =
    status === 'running' && typeof rawProgress === 'number' && Number.isFinite(rawProgress)
      ? Math.min(1, Math.max(0, rawProgress))
      : null
  const thumbMedia = useMemo(() => {
    if (!media) return media
    let changed = false
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(media)) {
      const t = withImageThumb(v)
      if (t !== v) changed = true
      next[k] = t ?? v
    }
    return changed ? next : media
  }, [media])

  // 仅带 UI 组件的节点订阅运行时数据，且收窄到本节点 paramSources 实际引用的
  // 上游节点输出键（kind === 'node' 的 nodeId.field）：若订阅整个 nodeRuntimeData
  // 映射，任何节点的预览帧/输出更新都会换代整个 map，唤醒所有带 UI 的节点重渲染
  // （连带 widgetProps 的 JSON.stringify diff），这里用引用键数组 + 浅比较保证只有
  // 被引用的上游输出真正变化时本组件才重渲染
  const referencedKeys = useMemo(() => {
    const src = nodeData.paramSources
    if (!hasUI || !src) return EMPTY_REFS
    const keys: string[] = []
    for (const s of Object.values(src)) {
      if (s.kind !== 'node' || !s.nodeId || !s.field) continue
      keys.push(`${s.nodeId}.${s.field}`)
    }
    return keys.length ? keys.sort() : EMPTY_REFS
  }, [hasUI, nodeData.paramSources])
  const referencedValues = useWorkflowStore(
    useShallow((s) =>
      referencedKeys.map((k) => {
        const dot = k.indexOf('.')
        return s.nodeRuntimeData[k.slice(0, dot)]?.outputs?.[k.slice(dot + 1)]
      }),
    ),
  )
  // 引用键 → 值 的索引，供 paramSources 合并时按 nodeId.field 查询
  const runtimeOutputs = useMemo(() => {
    if (referencedKeys.length === 0) return null
    const out: Record<string, Record<string, string | undefined>> = {}
    referencedKeys.forEach((k, i) => {
      const dot = k.indexOf('.')
      const nodeId = k.slice(0, dot)
      const field = k.slice(dot + 1)
      ;(out[nodeId] ||= {})[field] = referencedValues[i]
    })
    return out
  }, [referencedKeys, referencedValues])
  // 订阅主题偏好，切换主题时重渲染 widget
  useSettingsStore((s) => s.systemSettings.theme)

  // 为 node 类参数来源补充上游节点的运行时输出值（执行中/回放有数据时）
  const paramSources = useMemo(() => {
    const src = nodeData.paramSources
    if (!src) return undefined
    let merged = src
    for (const [key, s] of Object.entries(src)) {
      if (s.kind !== 'node' || !s.nodeId || !s.field) continue
      // 优先实时数据（执行中/回放），编辑态回退最近一次成功执行的输出
      const rv = runtimeOutputs?.[s.nodeId]?.[s.field]
        ?? nodeData.lastOutputs?.[s.nodeId]?.[s.field]
      if (rv !== undefined && rv !== s.runtimeValue) {
        if (merged === src) merged = { ...src }
        merged[key] = { ...s, runtimeValue: rv }
      }
    }
    return merged
  }, [nodeData.paramSources, nodeData.lastOutputs, runtimeOutputs])

  const widgetProps = useMemo<NodeWidgetProps>(
    () => ({
      nodeId: nodeData.id,
      nodeRef: nodeData.nodeRef || '',
      // 透传原始状态（含 pending/paused/cancelled），不再先归约成 idle：
      // widget 与宿主空态都靠它区分「未开始 / 已取消 / 已暂停」
      status: nodeStatus,
      inputs: inputs || [],
      outputs: outputs || {},
      params: nodeData.params || {},
      paramSources,
      onParamsChange: interactive ? nodeData.onParamsChange : undefined,
      execution: toWidgetExecution(selectedExecution),
      // 实时预览帧透传给节点自定义 UI（组件自行渲染，外壳不渲染预览）
      preview: thumbPreview,
      // 其它媒体产物（kind → URL）：目前用于 kind=input 的输入原图，供对比控件
      // 在推理服务对象被驱逐后仍能复现原图
      media: thumbMedia,
      theme,
      locale: typeof navigator !== 'undefined' ? navigator.language : 'zh-CN',
    }),
    // 依赖已列全（nodeStatus 已取代旧的内联 status 变量），无需 disable 注释
    [nodeData.id, nodeData.nodeRef, nodeStatus, inputs, outputs, nodeData.params, paramSources, nodeData.onParamsChange, interactive, selectedExecution, thumbPreview, thumbMedia, theme]
  )

  const hasInputs = inputs && inputs.length > 0
  const hasOutputs = outputs && Object.keys(outputs).length > 0
  const hasDetails = hasInputs || hasOutputs
  const leaving = nodeData.leaving === true
  const flowDimmed = nodeData.flowDimmed === true

  const isHorizontal = nodeData.direction === 'LR'
  const targetPosition = isHorizontal ? Position.Left : Position.Top
  const sourcePosition = isHorizontal ? Position.Right : Position.Bottom

  return (
    <motion.div
      ref={rootRef}
      className="relative"
      // 选中态标记：单测/自动化（E2E）断言用，不参与样式
      data-selected={selected ? 'true' : undefined}
      // 关联高亮压暗标记：同样只供断言（样式走 animate.opacity）
      data-flow-dimmed={flowDimmed ? 'true' : undefined}
      // 节点状态：供低缩放 LOD 占位块上色（全图缩小时整个节点被
      // content-visibility 跳过，只剩伪元素色块表达状态，见 index.css）
      data-status={nodeStatus}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      initial={{ scale: 0.85, opacity: 0, y: 10 }}
      animate={leaving ? { scale: 0.6, opacity: 0, y: 8 } : { scale: 1, opacity: flowDimmed ? 0.3 : pendingDuringRun ? 0.55 : 1, y: 0 }}
      transition={
        leaving
          ? { duration: 0.3, ease: 'easeIn' }
          : { type: 'spring', stiffness: 300, damping: 25, mass: 0.8 }
      }
    >
      {/* 选中态：品牌色描边 + 外发光 + 左上角标。
          ① 选中是「视图级」反馈，与执行器模式（预览/编辑）无关——两种模式都必须
             一眼看出谁被选中，否则点击节点完全无反馈（E2E round2）；
          ② 颜色一律走主题变量（--brand-primary/--brand-secondary/--brand-gradient），
             dark/light 两套主题下都可见，禁止硬编码色值；
          ③ 与运行/失败光晕叠加共存（选中不再吃掉状态信号）。 */}
      {selected && (
        <>
          <div
            data-testid="glow-node-selected-ring"
            className="absolute -inset-[3px] rounded-[23px] pointer-events-none"
            style={{
              border: '2px solid var(--brand-primary)',
              boxShadow: '0 0 22px -4px var(--brand-secondary)',
            }}
          />
          <div
            data-testid="glow-node-selected-badge"
            className="absolute -top-1.5 -left-1.5 z-10 w-2.5 h-2.5 rounded-full pointer-events-none"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: '0 0 0 2px var(--node-surface)',
            }}
          />
        </>
      )}

      {/* 运行/失败状态提示（perf：替代原霓虹光晕方案）。
          旧方案（大半径多层 box-shadow 光晕层）在缩放/平移时每帧重栅格化，是画布
          卡顿的主要来源之一；现改为实线描边 + 单层小半径阴影（见下方节点主体
          border/boxShadow），缩放期间纯 GPU 合成、零重绘。 */}

      {/* 状态角标：运行中旋转圈 / 失败脉冲叉。绝对定位在卡片右上角外沿，
          缩放时随节点一起缩小但形状+色彩仍是全图里最跳的点（配合 LOD 块上色
          与卡片 tint，三档缩放都能一眼定位异常节点）。成功态不加角标——
          全图铺满绿点反而淹没真正需要注意的运行/失败节点。 */}
      {(status === 'running' || status === 'failed') && (
        <div
          data-testid="glow-node-status-badge"
          title={status === 'failed' ? t('canvas.badgeFailed') : t('canvas.badgeRunning')}
          className={`absolute -top-2.5 -right-2.5 z-20 flex items-center justify-center rounded-full
                      ${isMobile ? 'w-5 h-5' : 'w-6 h-6'}
                      ${status === 'failed' ? 'animate-pulse' : ''}`}
          style={{
            background: config.color,
            color: '#fff',
            boxShadow: `0 0 0 2px var(--node-surface), 0 0 12px -2px ${config.color}`,
          }}
        >
          {status === 'failed' ? (
            <X size={isMobile ? 13 : 15} strokeWidth={3} aria-hidden />
          ) : (
            <Loader2 size={isMobile ? 12 : 14} strokeWidth={3} className="animate-spin" aria-hidden />
          )}
        </div>
      )}

      {/* 节点主体。
          ⚠ 这里不能用 backdrop-blur：卡片底下就是正在发光的运行态图层，
          backdrop-filter 需要每帧重新采样这块动画背景，Chromium 采样失败时会整块
          回退成白色，表现为运行时「画布全白闪动」。改用等效实色底（--node-surface）后
          观感几乎一致，且不产生 backdrop root。 */}
      <div
        className={`
          relative rounded-[20px] p-3
          bg-[var(--node-surface)] border border-white/10
          transition-colors duration-300
          ${selected
            ? 'border-[color:var(--brand-primary)]'
            : status === 'running'
              ? 'border-[color:var(--status-running)]'
              : status === 'failed'
                ? 'border-[color:var(--status-error)]'
                : ''}
          ${hasUI
            ? 'min-w-[140px]'
            : isMobile
              ? 'min-w-[140px] max-w-[200px]'
              : 'min-w-[200px] max-w-[280px]'}
        `}
        style={{
          // 带内嵌 UI 组件时按组件尺寸撑开节点卡片（移动端有上限）；
          // 收缩态不固定宽度，卡片回到内容宽度
          ...(hasUI && !collapsed ? { width: widgetWidth + 26 } : {}),
          // 阴影分层合成：状态光晕（运行/失败）与选中环叠加共存——
          // 旧实现选中时直接换掉整串阴影，导致选中一个失败/运行中的节点后
          // 状态信号被吃掉（两套主题下选中环也依赖主题变量而非状态色）
          // 状态底色（tint）：运行/失败时整张卡片带一层状态色渐变——远看即
          // 可分辨，比只有 2px 描边醒目得多。纯静态 background-image，不参与
          // 每帧重绘（保留原先「不用大半径光晕」的 perf 结论）。
          ...(status === 'running'
            ? { backgroundImage: `linear-gradient(180deg, ${config.color}26, ${config.color}0a)` }
            : status === 'failed'
              ? { backgroundImage: `linear-gradient(180deg, ${config.color}2e, ${config.color}0d)` }
              : {}),
          // 阴影分层合成：状态光晕（运行/失败）与选中环叠加共存——
          // 旧实现选中时直接换掉整串阴影，导致选中一个失败/运行中的节点后
          // 状态信号被吃掉（两套主题下选中环也依赖主题变量而非状态色）
          boxShadow: [
            'inset 0 1px 0 rgb(var(--color-ink) / 0.05)',
            // 内描边加粗到视觉 4px（border 2px + inset 2px）：不动 border-width
            // 就没有布局尺寸变化，不会触发画布实测重排
            status === 'running' || status === 'failed' ? `inset 0 0 0 2px ${config.color}` : '',
            selected ? '0 0 0 1px var(--brand-primary), 0 0 18px -2px var(--brand-secondary)' : '',
            status === 'running'
              ? // 运行中：单层小半径阴影（perf：替代原 44/92/144px 三层大模糊光晕）
                `0 0 16px -1px ${config.color}b3`
              : status === 'failed'
                ? `0 0 16px -1px ${config.color}b3`
                : '',
          ]
            .filter(Boolean)
            .join(', '),
        }}
      >
        {/* 运行进度条：卡片顶部 3px，宽度随 job 步进推进（transition 走合成层） */}
        {runProgress !== null && (
          <div
            data-testid="glow-node-progress"
            className="absolute top-0 left-0 right-0 h-[3px] overflow-hidden rounded-t-[20px] pointer-events-none z-10"
          >
            <div
              className="h-full transition-[width] duration-500 ease-out"
              style={{ width: `${runProgress * 100}%`, background: config.color }}
            />
          </div>
        )}

        {/* 顶部彩色条 */}
        <div
          className="absolute top-0 left-4 right-4 h-[2px] rounded-b-sm"
          style={{ background: accentColor }}
        />

        {/* 输入连接点 */}
        <Handle
          type="target"
          position={targetPosition}
          id="target"
          className="w-3 h-3 !bg-white/20 !border-white/30"
        />

        {/* 节点内容 */}
        <div className="flex items-start gap-2">
          {/* 图标 */}
          <div
            className={`relative rounded-full flex items-center justify-center flex-shrink-0
                        ${isMobile ? 'w-8 h-8' : 'w-10 h-10'}`}
            style={{ background: `linear-gradient(135deg, ${accentColor}, ${accentColor}80)` }}
          >
            <span className={`text-on-accent ${isMobile ? 'text-base' : 'text-lg'}`}>
              {nodeData.icon || '◆'}
            </span>
          </div>

          <div className="flex-1 min-w-0">
            {/* 名称行：显示名（YAML Nodes.<id>.name，缺省回退图标签）+ 节点实例 ID 标签 */}
            <div className="flex items-center gap-1.5 min-w-0">
              <div
                className={`text-white/90 font-semibold truncate ${isMobile ? 'text-sm' : 'text-base'}`}
              >
                {name}
              </div>
              <span
                className={`px-1 py-px rounded bg-white/5 border border-white/10 text-white/35
                            font-mono flex-shrink-0
                            ${isMobile ? 'text-[9px]' : 'text-[10px]'}`}
              >
                {nodeData.id}
              </span>
            </div>
            {description && (
              <div
                className={`text-white/40 truncate mt-0.5
                            ${isMobile ? 'text-[11px]' : 'text-[13px]'}`}
              >
                {description}
              </div>
            )}
            <div className={`flex items-center gap-1.5 mt-1.5 flex-wrap`}>
              {language && (
                <span className={`px-1.5 py-0.5 rounded-full bg-white/5 text-white/50 border border-white/10
                                  ${isMobile ? 'text-[10px]' : 'text-[11px]'}`}>
                  {language}
                </span>
              )}
              <span
                className={`px-1.5 py-0.5 rounded-full border ${isMobile ? 'text-[10px]' : 'text-[11px]'}`}
                style={{
                  color: config.color,
                  borderColor: `${config.color}40`,
                  background: `${config.color}10`,
                }}
              >
                {status === 'running' && <span className="inline-block w-1.5 h-1.5 rounded-full bg-current animate-pulse mr-1" />}
                {/* 失败节点：状态芯片加⚠图标，与成功/运行态一眼区分（ux B-2） */}
                {status === 'failed' && (
                  <AlertTriangle size={isMobile ? 9 : 10} className="inline-block mr-1 -mt-0.5" aria-hidden />
                )}
                {status}
                {runProgress !== null && ` ${Math.round(runProgress * 100)}%`}
              </span>
              {/* 执行器徽章：节点最终跑在哪（docker/local），悬停看镜像/地址/来源 */}
              {executor && (
                <span
                  className={`px-1.5 py-0.5 rounded-full border max-w-[140px] truncate
                              ${isMobile ? 'text-[10px]' : 'text-[11px]'}`}
                  style={{
                    color: executorBadgeColor(executor, isLight),
                    borderColor: `${executorBadgeColor(executor, isLight)}40`,
                    background: `${executorBadgeColor(executor, isLight)}12`,
                  }}
                  title={executorTooltip}
                >
                  {executor.type === 'docker' ? '🐳 ' : executor.type === 'local' ? '🖥 ' : '⚙ '}
                  {/* 展开器为"镜像不一致"节点合成的内部条目名取决于遍历顺序（不稳定），
                      此时只显示类型；tooltip 里仍给出实例名与镜像/地址 */}
                  {executorInstance && executorInstance.registered === false
                    ? executor.type || executor.executor
                    : executor.executor || executor.type || '—'}
                </span>
              )}
              {/* 输出可能不完整：执行器流被截断，或声明 extract 却零提取 */}
              {outputIncomplete && (
                <span
                  className={`px-1.5 py-0.5 rounded-full border border-amber-400/40 bg-amber-400/10
                              text-[var(--warn-text)] ${isMobile ? 'text-[10px]' : 'text-[11px]'}`}
                  title={outputIncompleteTooltip}
                >
                  ⚠ {t('canvas.outputIncomplete')}
                </span>
              )}
            </div>
            {/* 失败原因摘要（ux B-2）：截断两行 + title 全文（悬浮看全），
                与状态芯片的⚠图标一起让用户在 40+ 节点的图里直接看出为什么红，
                不必先翻日志。颜色走 --status-error（深/浅主题各一套）。 */}
            {errorMessage && (
              <div
                data-testid="glow-node-error"
                className={`mt-1.5 flex items-start gap-1 rounded-md border border-rose-400/40 bg-rose-400/10
                            px-1.5 py-1 text-[var(--status-error)]`}
                title={errorMessage}
              >
                <AlertTriangle size={isMobile ? 11 : 12} className="flex-shrink-0 mt-px" aria-hidden />
                <span className={`line-clamp-2 break-all leading-snug ${isMobile ? 'text-[10px]' : 'text-[11px]'}`}>
                  {errorMessage}
                </span>
              </div>
            )}
          </div>

          {/* 单节点收缩/展开（有可收缩内容时显示）：改变节点尺寸触发画布重排 */}
          {(hasUI || hasDetails) && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                setCollapsedOverride(!collapsed)
              }}
              className="flex-shrink-0 p-0.5 rounded text-white/30 hover:text-white/60
                         hover:bg-white/5 transition-colors pointer-events-auto"
              title={collapsed ? t('canvas.expandNode') : t('canvas.collapseNode')}
            >
              {collapsed ? <ChevronDown size={isMobile ? 12 : 14} /> : <ChevronUp size={isMobile ? 12 : 14} />}
            </button>
          )}
        </div>

        {/* 无自定义 UI、也没有任何输入输出的节点：用统一的「状态→文案」空态代替一片空白。
            否则卡片只有状态芯片，看不出「已跳过 / 已取消 / 成功但无产出」的区别。
            失败节点不在这里重复文案——顶部已有错误摘要条（行为保持不变）。 */}
        {!hasUI &&
          !hasDetails &&
          !errorMessage &&
          (nodeStatus !== 'idle' || pendingDuringRun) && (
            <div className="mt-2">
              <NodeEmptyState
                testId="glow-node-empty-state"
                status={nodeStatus}
                pending={pendingDuringRun}
                hasOutput={false}
                compact
              />
            </div>
          )}

        {/* 输出连接点 */}
        <Handle
          type="source"
          position={sourcePosition}
          id="source"
          className="w-3 h-3 !bg-white/20 !border-white/30"
        />

        {/* 内嵌自定义 UI 组件（未收缩时显示；移动端默认收缩随详情展开） */}
        {hasUI && !collapsed && (
          // 预览/回放态不再拦截指针事件：只读由契约保证（回放态不下发 onParamsChange，
          // 组件自行进入只读）；交互式组件（如对话弹窗、查看详情）在预览态需要可点击。
          // 拖拽/滚轮误触由 ModuleNodeWidget 容器的 nodrag nowheel class 拦截。
          <div
            className="mt-2 pt-2 border-t border-white/10"
          >
            {autoHeight ? (
              // 自适应高度：不定高、不缩放，组件内容直接撑开节点
              <ModuleNodeWidget
                url={buildWidgetUrl(nodeData.nodeDbId!, nodeData.ui!.entry, nodeData.nodeUpdatedAt)}
                width={widgetWidth}
                height={0}
                widgetProps={widgetProps}
                errorMessage={errorMessage}
                pending={pendingDuringRun}
              />
            ) : (
              <ModuleNodeWidget
                url={buildWidgetUrl(nodeData.nodeDbId!, nodeData.ui!.entry, nodeData.nodeUpdatedAt)}
                width={widgetWidth}
                height={uiHeight}
                widgetProps={widgetProps}
                errorMessage={errorMessage}
                pending={pendingDuringRun}
              />
            )}
            {!isMobile && hasDetails && (
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  setRawDataExpanded(!rawDataExpanded)
                }}
                className="mt-1.5 flex items-center gap-1 text-[11px] text-white/30 hover:text-white/60 transition-colors pointer-events-auto"
              >
                {rawDataExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                {rawDataExpanded ? t('canvas.collapseData') : t('canvas.viewData')}
              </button>
            )}
          </div>
        )}

        {/* 入参与返回数据：桌面端随节点收缩隐藏（UI 组件节点仍由「查看数据」开关控制）；
            移动端摘要行常显，内容随收缩展开 */}
        {hasDetails && (isMobile || !collapsed) && (!hasUI || isMobile || rawDataExpanded) && (
          <div className="mt-2 pt-2 border-t border-white/10">
            {isMobile ? (
              <>
                {/* 移动端摘要行 */}
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    setCollapsedOverride(!collapsed)
                  }}
                  className="w-full flex items-center justify-between text-[11px] text-white/40 hover:text-white/60 transition-colors"
                >
                  <span>
                    {hasInputs && t('canvas.inputsCount', { count: inputs!.length })}
                    {hasInputs && hasOutputs && ' | '}
                    {hasOutputs && t('canvas.outputsCount', { count: Object.keys(outputs!).length })}
                  </span>
                  {!collapsed ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>

                {/* 移动端展开内容 */}
                {!collapsed && (
                  <div className="mt-2">
                    {hasInputs && (
                      <div className="mb-2">
                        <div className="text-[11px] text-white/30 uppercase tracking-wider mb-1">{t('canvas.inputs')}</div>
                        <div className="flex flex-wrap gap-1">
                          {inputs!.map((input) => (
                            <span
                              key={input}
                              className="text-[11px] px-1.5 py-0.5 rounded bg-white/5 text-white/50 border border-white/5"
                            >
                              {input}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {hasOutputs && (
                      <OutputExplorer outputs={outputs!} compact />
                    )}
                  </div>
                )}
              </>
            ) : (
              /* 桌面端：完整显示 */
              <>
                {hasInputs && (
                  <div className="mb-2">
                    <div className="text-[11px] text-white/30 uppercase tracking-wider mb-1">{t('canvas.inputs')}</div>
                    <div className="flex flex-wrap gap-1">
                      {inputs!.map((input) => (
                        <span
                          key={input}
                          className="text-[11px] px-1.5 py-0.5 rounded bg-white/5 text-white/50 border border-white/5"
                        >
                          {input}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {hasOutputs && (
                  <OutputExplorer outputs={outputs!} compact />
                )}
              </>
            )}
          </div>
        )}
      </div>
    </motion.div>
  )
})

GlowNode.displayName = 'GlowNode'

export default GlowNode
