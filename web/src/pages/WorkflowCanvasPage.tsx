import { Fragment, useEffect, useMemo, useState } from 'react'
import { useParams, useSearchParams, Navigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronRight, ChevronLeft, Play, Pause, Loader2, History, Square, Clock } from 'lucide-react'
import WorkflowCanvas, { flushNodeParamsPersist } from '@/features/workflow-canvas/WorkflowCanvas'
import WorkflowConfigPanel from '@/features/workflow-canvas/WorkflowConfigPanel'
import ExecutionContextBar from '@/features/workflow-canvas/ExecutionContextBar'
import ExecutionNodesPanel from '@/features/workflow-canvas/ExecutionNodesPanel'
import AnimatedTabContent from '@/features/workflow-canvas/AnimatedTabContent'
import SnapshotHistoryDrawer from '@/features/workflow-canvas/SnapshotHistoryDrawer'
import { selectExecutionAndSync } from '@/features/workflow-canvas/executionSelection'
import LogViewer from '@/components/LogViewer'
import { useAppStore } from '@/stores/appStore'
import { useWorkflowStore, flushParamPanelEdits } from '@/stores/workflowStore'
import { useExecutionStore, selectActiveRun } from '@/stores/executionStore'
import { runWorkflow, continueExecution, pauseExecution, resumeExecution, cancelExecution, getWorkflow } from '@/services/workflowService'
import { parseNodeRefs } from '@/utils/mermaidParser'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { useConfirm } from '@/hooks/useConfirm'
import { useTranslation } from 'react-i18next'
import { toast } from '@/stores/toastStore'

// 编辑态 tab：流水线定义级数据；回放态 tab：单次执行级数据。
// 历史不再作为平级 tab，而是顶部执行上下文条的选择入口
type EditingTab = 'params' | 'yaml' | 'metadata'
type PlaybackTab = 'logs' | 'metadata' | 'yaml' | 'nodes'
type TabType = EditingTab | PlaybackTab

const editingTabs: { key: EditingTab; labelKey: string }[] = [
  { key: 'params', labelKey: 'canvas.tabParams' },
  { key: 'yaml', labelKey: 'canvas.tabYaml' },
  { key: 'metadata', labelKey: 'canvas.tabMetadata' },
]

const playbackTabs: { key: PlaybackTab; labelKey: string }[] = [
  { key: 'logs', labelKey: 'canvas.tabLogs' },
  { key: 'metadata', labelKey: 'canvas.tabMetadata' },
  { key: 'yaml', labelKey: 'canvas.tabYaml' },
  { key: 'nodes', labelKey: 'canvas.tabNodes' },
]

/**
 * 运行控制（暂停/恢复/终止）的目标执行与状态。
 *
 * 目标优先取「本端运行中的执行」（runningExecutionId），而不是「选中的执行」：
 * 点执行上下文条的 × 退出回放态后 selectedExecution 被清空，若仍看选中执行，
 * 暂停/终止入口会整体消失，正在烧卡的任务就再也停不下来（ux A-2）。
 * 选中就是该运行中执行时用真实状态（paused 时要显示「恢复」），否则以运行态为准。
 */
export function resolveRunControl(input: {
  runningExecutionId: string | null
  // 运行中执行的状态：后台运行（他端发起）可能是 paused（此时要显示「恢复」）。
  // 本端发起的运行没有单独状态时按 running 兜底
  runningStatus?: string
  selectedExecutionId: string | null
  selectedStatus?: string
}): { id: string | null; status?: string } {
  const { runningExecutionId, runningStatus, selectedExecutionId, selectedStatus } = input
  if (runningExecutionId) {
    return {
      id: runningExecutionId,
      status:
        runningExecutionId === selectedExecutionId
          ? selectedStatus ?? runningStatus ?? 'running'
          : runningStatus ?? 'running',
    }
  }
  return { id: selectedExecutionId, status: selectedStatus }
}

export default function WorkflowCanvasPage() {
  const { t } = useTranslation()
  const [tab, setTab] = useState<TabType>('params')
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const { paramsPanelCollapsed, toggleParamsPanel, mobileParamsOpen, setMobileParamsOpen } = useAppStore()
  const isMobile = useIsMobile()
  const currentWorkflow = useWorkflowStore((s) => s.currentWorkflow)
  const setCurrentWorkflow = useWorkflowStore((s) => s.setCurrentWorkflow)
  // 不订阅 params：运行参数在 handleRun 里从 store 实时读（冲刷完 Param 面板才取）
  const runningExecutionId = useExecutionStore((s) => s.runningExecutionId)
  const runningWorkflowId = useExecutionStore((s) => s.runningWorkflowId)
  const observedRun = useExecutionStore((s) => s.observedRun)
  const selectedExecutionId = useExecutionStore((s) => s.selectedExecutionId)
  const selectedExecution = useExecutionStore((s) => s.selectedExecution)
  const selectedExecutionYaml = useExecutionStore((s) => s.selectedExecutionYaml)
  const executionNodes = useExecutionStore((s) => s.executionNodes)
  const beginContinue = useExecutionStore((s) => s.beginContinue)
  const [starting, setStarting] = useState(false)
  const [pausePending, setPausePending] = useState(false)
  const [cancelPending, setCancelPending] = useState(false)
  // 快照历史抽屉（顶栏「历史」入口）：编辑态看流水线模板版本，回放态看执行快照版本
  const [snapshotHistoryOpen, setSnapshotHistoryOpen] = useState(false)
  // 运行按钮不再探测「本流水线存活执行」来禁用：没选中任何执行时（编辑态）按钮
  // 总是可点，同流水线允许多次并发发起（资源竞争由执行器/全局并发上限约束）。
  // 运行态只跟着选中执行自身的状态（selectedRunning）走
  const { confirm, dialog: confirmDialog } = useConfirm()
  const { id: routeWorkflowId } = useParams<{ id: string }>()
  const [searchParams, setSearchParams] = useSearchParams()

  // 回放态 = 已选中某次执行；执行是回放态下其他 tab 的数据主体
  const isPlayback = !!selectedExecutionId
  const tabs = isPlayback ? playbackTabs : editingTabs

  // 当前模式的合法 tab：**渲染期归一化**，不做「先渲染非法组合、effect 里再纠正」。
  // 两步提交会让 tab 内容容器的 key 连续变两次（editing-params → playback-params →
  // playback-logs），中间那个 key 会被 AnimatePresence 记成「退出中」并卡死，
  // 内容区就永久停在旧内容上（真机事故：直接按 URL 进入回放态后「日志」高亮、
  // 内容仍是「流水线参数」）。state 本身保留记忆：回到该模式时仍回到上次看的 tab
  const activeTab: TabType = isPlayback
    ? tab === 'params'
      ? 'logs'
      : tab
    : tab === 'logs' || tab === 'nodes'
      ? 'params'
      : tab

  // 回放态下图中尚未执行的节点（YAML Nodes 键即图节点 ID）。
  // 优先基于该执行的快照 YAML 判定（执行实例与模板解耦后，快照才是
  // 该执行的图真相）；无快照的旧执行回退用模板
  const selectedFinished =
    !!selectedExecution && ['success', 'failed', 'cancelled'].includes(selectedExecution.status)
  const pendingNodeIds = useMemo(() => {
    if (!isPlayback) return []
    const source = selectedExecutionYaml || currentWorkflow?.yamlConfig
    if (!source) return []
    const refs = parseNodeRefs(source)
    const executed = new Set(executionNodes.map((n) => n.nodeId))
    return Object.keys(refs).filter((id) => !executed.has(id))
  }, [isPlayback, selectedExecutionYaml, currentWorkflow?.yamlConfig, executionNodes])

  // 本流水线当前「可观测的运行中执行」：本端发起的优先，其次是按执行列表反查到的
  // 他端运行（CLI / 另一台设备）。跨流水线的运行不算，避免 A 在跑时锁死 B 的画布
  const activeRun = selectActiveRun(
    { runningExecutionId, runningWorkflowId, observedRun },
    routeWorkflowId ?? currentWorkflow?.id,
  )

  // 运行按钮三态：
  // - 编辑态：本流水线没有存活执行时**可点**；已有存活执行（无论谁发起）则禁用，
  //   否则一点就能再堆一串并发执行——而那恰恰是最需要「先停下来」的场景。
  //   要再发起就先在上下文条里把正在跑的那个停掉
  // - 选中已结束执行 + 图中有新增节点：续跑该执行
  // - 选中已结束执行 + 无新增节点：禁用（无节点可跑）
  const continueMode = isPlayback && selectedFinished && pendingNodeIds.length > 0
  const selectedRunning = selectedExecution?.status === 'running'
  // 编辑态被存活执行挡住：只有「本流水线」的存活执行才挡（activeRun 已含归属判定）
  const blockedByActiveRun = !isPlayback && !!activeRun
  const runDisabled = !currentWorkflow || starting || blockedByActiveRun || (isPlayback && !continueMode)
  const runBusy = starting || (isPlayback ? selectedRunning : blockedByActiveRun)

  // 路由携带工作流 ID：浏览器刷新后内存中的 currentWorkflow 丢失，
  // 此处按 URL 中的 id 重新拉取并恢复，保证刷新后仍停留在流水线内页
  useEffect(() => {
    if (!routeWorkflowId) return
    if (currentWorkflow && String(currentWorkflow.id) === routeWorkflowId) return
    let cancelled = false
    getWorkflow(routeWorkflowId)
      .then((resp) => {
        if (cancelled || !resp.data) return
        setCurrentWorkflow({ ...resp.data, id: String(resp.data.id) })
      })
      .catch((err) => console.error('Failed to restore workflow:', err))
    return () => {
      cancelled = true
    }
  }, [routeWorkflowId, currentWorkflow, setCurrentWorkflow])

  // URL 携带 ?execution=xx：刷新后恢复回放态
  useEffect(() => {
    const routeExecutionId = searchParams.get('execution')
    if (!routeExecutionId || routeExecutionId === selectedExecutionId) return
    selectExecutionAndSync(routeExecutionId)
    // 仅在 URL 执行 id 变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  // 选中执行变化时回写 URL（replace，不产生历史记录堆叠）
  // 注意读取 getState() 实时状态：挂载时上面的恢复 effect 已同步设置 selectedExecutionId，
  // 此处若用渲染快照（仍为 null）会误清 URL 参数
  useEffect(() => {
    const routeExecutionId = searchParams.get('execution')
    const currentId = useExecutionStore.getState().selectedExecutionId
    if (currentId && currentId !== routeExecutionId) {
      setSearchParams({ execution: currentId }, { replace: true })
    } else if (!currentId && routeExecutionId) {
      setSearchParams({}, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedExecutionId])

  // 打开画布 / 切换流水线时反查「本流水线是否有他端发起的存活执行」：
  // runningExecutionId 只在本浏览器发起运行时写入，不反查的话 CLI / 另一台设备起的
  // 执行在画布里完全不可见（没有胶囊、没有暂停/终止，运行按钮还能再点出并发执行）
  useEffect(() => {
    if (!routeWorkflowId) return
    void useExecutionStore.getState().syncObservedRun(routeWorkflowId)
  }, [routeWorkflowId])

  // 页面长时间挂着时执行可能在他端结束，而标签页休眠/SSE 断线会丢掉收尾事件：
  // 窗口重新可见时再核对一次，避免胶囊永远停在「执行中」
  useEffect(() => {
    if (!routeWorkflowId) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void useExecutionStore.getState().syncObservedRun(routeWorkflowId)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [routeWorkflowId])

  // 切换流水线时若选中的执行属于其他流水线，退出回放态
  useEffect(() => {
    if (
      routeWorkflowId &&
      selectedExecution?.workflowId &&
      selectedExecution.workflowId !== routeWorkflowId
    ) {
      selectExecutionAndSync(null)
    }
  }, [routeWorkflowId, selectedExecution?.workflowId])

  // 前端不提供流水线编辑界面，无 ID 的空画布无意义，重定向回列表页。
  // 重定向判断放在所有 hooks 之后：/canvas 与 /canvas/:id 共用本组件，
  // 参数变化不触发卸载，提前 return 会破坏 hooks 顺序
  if (!routeWorkflowId) return <Navigate to="/" replace />

  // 内页运行：携带参数面板中的参数触发执行；SSE 事件驱动画布状态与日志。
  // 运行后由本函数按接口返回的 executionId 直接进入新执行的回放态（不再依赖
  // execution.started 事件——那是个全局事件，分不出“我点的运行”和“他端起的运行”）
  const handleRun = async () => {
    if (!currentWorkflow || starting) return
    setStarting(true)
    try {
      // 节点 UI 参数写回有 800ms 防抖：防抖窗口内运行会读到 DB 旧参数，先冲刷
      await flushNodeParamsPersist()
      // Param 面板的输入落在组件本地（只有「保存」/自动保存才写回 store+YAML）：
      // 不冲刷就会「改了 seed 立刻点运行，跑的却是上一次的 seed」（ux I-3）
      await flushParamPanelEdits()
      if (isPlayback) {
        // 回放态续跑：执行实例是独立个体，图以 DB 中的运行时快照为准——
        // 有快照时不带 YAML（纯增量重跑未执行节点）；
        // 无快照的旧执行回退带模板 YAML（后端会报「无快照无法续跑」）
        if (!continueMode || !selectedExecutionId) return
        if (selectedExecutionYaml) {
          await continueExecution(selectedExecutionId)
        } else {
          await continueExecution(selectedExecutionId, currentWorkflow!.yamlConfig)
        }
        beginContinue(selectedExecutionId, currentWorkflow.id)
      } else {
        const runParams: Record<string, unknown> = {}
        // 读 store 实时值而非渲染快照：上面刚冲刷完 Param 面板的未保存编辑，
        // 闭包里的 params 还是冲刷之前的值
        Object.values(useWorkflowStore.getState().params).forEach((p) => {
          runParams[p.key] = p.value
        })
        const resp = await runWorkflow(currentWorkflow.id, runParams)
        // 本端发起的运行：拿接口返回的 execution_id 直接进入它的回放态。
        // 这里**不能**等 SSE 的 execution.started（以前就是那样）——事件是全局流，
        // 分不出“我点的运行”和“CLI/另一台设备起的运行”，等它就会把他端的运行
        // 也拽进回放态；而且执行很快就开跑，等事件会丢掉开头几个节点的特效。
        const runId = resp?.data?.executionId
        if (runId) {
          useWorkflowStore.getState().setNodeStatuses({})
          useWorkflowStore.getState().resetNodeRuntimeData()
          useExecutionStore.getState().startExecution(String(runId), currentWorkflow.id)
          await selectExecutionAndSync(String(runId))
        }
      }
      setTab('logs')
      if (isMobile) setMobileParamsOpen(true)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }

  // 暂停/恢复：以「本端运行中的执行」为准（runningExecutionId），不依赖 isExecuting——
  // 浏览器刷新后 isExecuting 重置为 false，但 paused 执行仍需要恢复入口。
  // 退出回放态后 selectedExecution 为空，若仍看选中执行，暂停/终止入口会整体消失
  // （ux A-2：关不掉的长跑任务），因此目标与状态走 resolveRunControl。
  // 状态由 SSE（execution_paused/execution_resumed）回写 selectedExecution.status，
  // 暂停为层边界生效——点击后当前层节点跑完才挂起，按钮先行进入 pending 反馈
  const runControl = resolveRunControl({
    // 后台运行（他端发起）同样是暂停/终止的目标：否则 CLI 起来的任务在画布里
    // 既看不见也停不下来
    runningExecutionId: activeRun?.id ?? null,
    runningStatus: activeRun?.status,
    selectedExecutionId,
    selectedStatus: selectedExecution?.status,
  })
  const liveExecutionId = runControl.id
  const liveStatus = runControl.status
  const isPaused = liveStatus === 'paused'
  const showPauseResume = !!liveExecutionId && (liveStatus === 'running' || liveStatus === 'paused')
  const handlePauseResume = async () => {
    if (!liveExecutionId || pausePending) return
    setPausePending(true)
    try {
      if (isPaused) {
        await resumeExecution(liveExecutionId)
      } else {
        await pauseExecution(liveExecutionId)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPausePending(false)
    }
  }
  const pauseResumeButton = showPauseResume ? (
    <button
      onClick={handlePauseResume}
      disabled={pausePending}
      className="flex items-center justify-center w-7 h-7 rounded-md flex-shrink-0
                 text-[var(--warn-text)] hover:bg-amber-400/15
                 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      title={isPaused ? t('canvas.resumeExecution') : t('canvas.pauseExecution')}
    >
      {pausePending ? (
        <Loader2 size={13} className="animate-spin" />
      ) : isPaused ? (
        <Play size={13} className="ml-px" />
      ) : (
        <Pause size={13} />
      )}
    </button>
  ) : null

  // 终止：真终止运行中节点进程，执行置为 cancelled（可用续跑恢复）。
  // 状态由 SSE（execution_cancelled）回写，按钮先行进入 pending 反馈
  const showCancel = showPauseResume
  const handleCancel = async () => {
    if (!liveExecutionId || cancelPending) return
    const ok = await confirm({
      title: t('canvas.cancelExecution'),
      message: t('canvas.cancelExecutionHint'),
      confirmText: t('canvas.cancelExecution'),
    })
    if (!ok) return
    setCancelPending(true)
    try {
      await cancelExecution(liveExecutionId)
      // 乐观清理后台运行标记：终止请求已被接受，胶囊应立刻消失；
      // SSE 的 execution_cancelled 会再兜底一次（status 落终态同样清空）
      useExecutionStore.getState().clearObservedRun(liveExecutionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCancelPending(false)
    }
  }
  const cancelButton = showCancel ? (
    <button
      onClick={handleCancel}
      disabled={cancelPending}
      className="flex items-center justify-center w-7 h-7 rounded-md flex-shrink-0
                 text-rose-300 hover:bg-rose-400/15
                 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      title={t('canvas.cancelExecution')}
    >
      {cancelPending ? <Loader2 size={13} className="animate-spin" /> : <Square size={12} />}
    </button>
  ) : null

  // 运行按钮渲染在画布顶部工具栏内（与流水线名/ID、方向切换按钮并排）。
  // 移动端为图标-only 按钮，桌面端保留文字
  const runTitle = isPlayback
    ? continueMode
      ? t('canvas.continueExecution')
      : t('canvas.noNewNodes')
    : blockedByActiveRun && activeRun
      ? t('canvas.runBlockedByActiveRun', { id: activeRun.id })
      : runBusy
        ? t('canvas.executing')
        : t('canvas.runWorkflow')
  const runButton = currentWorkflow ? (
    isMobile ? (
      <button
        onClick={handleRun}
        disabled={runDisabled}
        className="flex items-center justify-center w-7 h-7 rounded-md flex-shrink-0
                   bg-indigo-500/80 hover:bg-indigo-500 text-on-accent
                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        title={runTitle}
      >
        {runBusy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} className="ml-px" />}
      </button>
    ) : (
      <button
        onClick={handleRun}
        disabled={runDisabled}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md flex-shrink-0
                   bg-indigo-500/80 hover:bg-indigo-500 text-on-accent text-xs font-medium
                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        title={runTitle}
      >
        {runBusy ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
        {runBusy
          ? t('canvas.executing')
          : continueMode
            ? t('canvas.continueRun')
            : t('common.run')}
      </button>
    )
  ) : null

  // 顶栏「历史」（快照历史）入口：图标 + tooltip，打开右侧抽屉。
  // 与既有 History 图标按钮（执行历史下拉）区分：本入口是流水线/执行的 YAML 版本
  // 时间线（快照），编辑态与回放态都可用——回放态下自动切换为该执行的快照历史
  // 修改记录（快照历史）入口：固定在顶部标签栏第 2 位（跟在第一个 tab 后面），
  // 不再放右侧工具按钮区（canvasAction）
  const snapshotHistoryTabButton = (
    <button
      onClick={() => setSnapshotHistoryOpen(true)}
      className="px-3 flex items-center justify-center flex-shrink-0
                 text-white/60 hover:text-white/80 hover:bg-white/5 transition-colors"
      title={t('canvas.tabHistory')}
      data-testid="snapshot-history-entry"
    >
      <Clock size={isMobile ? 13 : 14} />
    </button>
  )

  // 顶部工具栏动作区：运行/续跑按钮 + 实时执行时的暂停/恢复/终止按钮 + 快照历史入口
  const canvasAction = (
    <>
      {runButton}
      {pauseResumeButton}
      {cancelButton}
    </>
  )

  const renderTabContent = () => {
    switch (activeTab) {
      case 'logs':
        return <LogViewer />
      case 'nodes':
        return <ExecutionNodesPanel onNodeFiltered={() => setTab('logs')} />
      case 'yaml':
      case 'metadata':
      case 'params':
      default:
        return <WorkflowConfigPanel view={activeTab} />
    }
  }

  // 顶部工具栏「当前执行」徽标/历史按钮：展开历史执行下拉。
  // 桌面端需确保右侧面板展开，移动端打开底部抽屉（与底部历史入口行为一致）
  const handleShowHistory = () => {
    setSwitcherOpen(true)
    if (isMobile) {
      setMobileParamsOpen(true)
    } else if (paramsPanelCollapsed) {
      toggleParamsPanel()
    }
  }

  const contextBar = (
    <ExecutionContextBar
      workflowId={currentWorkflow?.id || routeWorkflowId}
      open={switcherOpen}
      onOpenChange={setSwitcherOpen}
    />
  )

  // 快照恢复成功后的联动刷新：
  // - workflow（编辑态）：服务端 yamlConfig 已变更 → 重新拉取写回 store，
  //   画布经既有 setCurrentWorkflow 链路整体重渲染
  // - execution（回放态）：服务端发布 execution.updated，store 订阅自动刷回放画布；
  //   这里主动再拉一次执行与节点状态并同步画布，兑底 SSE 断线丢事件的场景
  const handleSnapshotRestored = () => {
    if (isPlayback && selectedExecutionId) {
      void selectExecutionAndSync(selectedExecutionId)
    } else if (routeWorkflowId) {
      getWorkflow(routeWorkflowId)
        .then((resp) => {
          if (resp.data) setCurrentWorkflow({ ...resp.data, id: String(resp.data.id) })
        })
        .catch((err) => console.error('Failed to refresh workflow after restore:', err))
    }
  }

  const snapshotDrawer = (
    <SnapshotHistoryDrawer
      open={snapshotHistoryOpen}
      onClose={() => setSnapshotHistoryOpen(false)}
      kind={isPlayback ? 'execution' : 'workflow'}
      targetId={isPlayback ? selectedExecutionId : (currentWorkflow?.id ?? routeWorkflowId ?? null)}
      executionStatus={selectedExecution?.status ?? null}
      onRestored={handleSnapshotRestored}
    />
  )

  // 移动端：底部抽屉式面板
  if (isMobile) {
    return (
      <div className="h-full flex relative">
        {/* 中央画布区域 */}
        <div className="flex-1 relative">
          <WorkflowCanvas action={canvasAction} onShowHistory={handleShowHistory} />
        </div>

        {/* 移动端底部标签栏：当前模式的 tab + 历史执行入口 */}
        <div className="fixed inset-x-0 bottom-0 z-50 h-12
                        bg-panel/95 border-t border-white/10
                        flex items-center justify-around px-2 pb-safe">
          {tabs.map((tabItem, idx) => (
            <Fragment key={tabItem.key}>
              <button
                onClick={() => {
                  if (activeTab === tabItem.key && mobileParamsOpen) {
                    setMobileParamsOpen(false)
                  } else {
                    setTab(tabItem.key)
                    setMobileParamsOpen(true)
                  }
                }}
                className={`flex-1 py-2 text-xs font-medium transition-colors ${
                  activeTab === tabItem.key && mobileParamsOpen
                    ? 'text-indigo-300'
                    : 'text-white/50'
                }`}
              >
                {t(tabItem.labelKey)}
              </button>
              {/* 修改记录固定在标签栏第 2 位 */}
              {idx === 0 && snapshotHistoryTabButton}
            </Fragment>
          ))}
          {/* 历史执行入口：打开抽屉并展开执行选择器 */}
          <button
            onClick={() => {
              setSwitcherOpen(true)
              setMobileParamsOpen(true)
            }}
            className={`flex-1 py-2 text-xs font-medium transition-colors flex items-center justify-center gap-1 ${
              switcherOpen && mobileParamsOpen ? 'text-indigo-300' : 'text-white/50'
            }`}
          >
            <History size={13} />
            {t('canvas.history')}
          </button>
        </div>

        {/* 遮罩层：不放进 AnimatePresence，关闭时立即从 DOM 移除。
            若参与退出动画编排，移动端时序下偶发退出不完成、元素以 opacity:0
            残留 DOM，不可见但仍拦截整个画布的触摸事件 */}
        {mobileParamsOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm"
            onClick={() => setMobileParamsOpen(false)}
          />
        )}

        {/* 移动端参数面板抽屉 */}
        <AnimatePresence>
          {mobileParamsOpen && (
              <motion.div
                key="params-drawer"
                className="fixed inset-x-0 bottom-0 z-30 h-[75vh]
                           bg-panel/95 backdrop-blur-2xl
                           border-t border-white/10 rounded-t-2xl
                           flex flex-col"
                // 关闭期间立即禁用指针事件：即使退出动画被打断导致元素残留，
                // 也不会拦截画布触摸
                style={{ pointerEvents: mobileParamsOpen ? 'auto' : 'none' }}
                initial={{ y: '100%' }}
                animate={{ y: 0 }}
                exit={{ y: '100%' }}
                transition={{ type: 'spring', stiffness: 300, damping: 30 }}
              >
                {/* 执行上下文条 */}
                {contextBar}

                {/* 标签切换 */}
                <div className="flex border-b border-white/10 items-center">
                  {tabs.map((tabItem) => (
                    <TabButton
                      key={tabItem.key}
                      active={activeTab === tabItem.key}
                      onClick={() => setTab(tabItem.key)}
                      label={t(tabItem.labelKey)}
                    />
                  ))}
                  <button
                    onClick={() => setMobileParamsOpen(false)}
                    className="px-4 flex items-center justify-center
                             text-white/40 hover:text-white/70
                             hover:bg-white/5 transition-colors"
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </div>

                {/* 面板内容 */}
                <div className="flex-1 overflow-hidden pb-14">
                  <AnimatedTabContent
                    contentKey={`${isPlayback ? 'playback' : 'editing'}-${activeTab}`}
                    className={`h-full ${activeTab === 'logs' ? 'pb-14' : 'overflow-auto p-4 pb-14'}`}
                  >
                    {renderTabContent()}
                  </AnimatedTabContent>
                </div>
              </motion.div>
          )}
        </AnimatePresence>
        {snapshotDrawer}
        {confirmDialog}
      </div>
    )
  }

  // 桌面端布局
  return (
    <div className="h-full flex relative">
      {confirmDialog}
      {/* 中央画布区域 */}
      <div className="flex-1 relative">
        <WorkflowCanvas action={canvasAction} onShowHistory={handleShowHistory} />
      </div>

      {/* 右侧面板 */}
      <AnimatePresence initial={false}>
        {!paramsPanelCollapsed && (
          <motion.div
            // perf（2026-12-07）：去掉 backdrop-blur-2xl（400px 宽面板盖在画布上，
            // 24px 模糊每帧重算 → 画布缩放 fps 腰斩）。改 92% 实色，视觉几乎无差。
            className="flex-shrink-0 border-l border-white/10
                       bg-panel/92 flex flex-col"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: 400, opacity: 1 }}
            exit={{ width: 0, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
          >
            {/* 执行上下文条：选择历史执行进入回放态 */}
            {contextBar}

            {/* 标签切换 */}
            <div className="flex border-b border-white/10">
              {tabs.map((tabItem, idx) => (
                <Fragment key={tabItem.key}>
                  <TabButton
                    active={activeTab === tabItem.key}
                    onClick={() => setTab(tabItem.key)}
                    label={t(tabItem.labelKey)}
                  />
                  {/* 修改记录固定在标签栏第 2 位 */}
                  {idx === 0 && snapshotHistoryTabButton}
                </Fragment>
              ))}
              {/* 收起按钮 */}
              <button
                onClick={toggleParamsPanel}
                className="px-3 flex items-center justify-center
                         text-white/40 hover:text-white/70
                         hover:bg-white/5 transition-colors"
                title={t('canvas.collapsePanel')}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            {/* 面板内容 */}
            <div className="flex-1 overflow-hidden">
              <AnimatedTabContent
                contentKey={`${isPlayback ? 'playback' : 'editing'}-${activeTab}`}
                className={`h-full ${activeTab === 'logs' ? '' : 'overflow-auto p-4'}`}
              >
                {renderTabContent()}
              </AnimatedTabContent>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 参数面板收起后的展开按钮 */}
      <AnimatePresence>
        {paramsPanelCollapsed && (
          <motion.button
            initial={{ opacity: 0, x: 10 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 10 }}
            onClick={toggleParamsPanel}
            className="absolute right-0 top-1/2 -translate-y-1/2 z-40
                     w-6 h-16 flex items-center justify-center
                     bg-white/5 hover:bg-white/10
                     border border-white/10 rounded-l-lg
                     text-white/40 hover:text-white/70
                     transition-colors"
            title={t('canvas.expandPanel')}
          >
            <ChevronLeft className="w-4 h-4" />
          </motion.button>
        )}
      </AnimatePresence>
      {snapshotDrawer}
    </div>
  )
}

function TabButton({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <button
      onClick={onClick}
      className={`
        flex-1 py-3 text-sm font-medium transition-all relative
        ${active ? 'text-white' : 'text-white/40 hover:text-white/60'}
      `}
    >
      {label}
      {active && (
        <motion.div
          className="absolute bottom-0 left-4 right-4 h-[2px] bg-gradient-to-r from-indigo-400 to-purple-400 rounded-full"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        />
      )}
    </button>
  )
}
