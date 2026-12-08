import { useEffect, useMemo, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { AlertTriangle, ChevronDown, Crosshair, Pencil, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useExecutionStore, selectActiveRun } from '@/stores/executionStore'
import { useWorkflowStore } from '@/stores/workflowStore'
import { selectExecutionAndSync } from './executionSelection'
import { requestCanvasFocus } from './canvasFocus'
import i18n from '@/i18n'

interface ExecutionContextBarProps {
  workflowId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

// 执行上下文条：常驻面板顶部，标识当前是「编辑态」还是某次执行的「回放态」，
// 点击展开历史执行下拉列表进行切换，选中执行后可一键返回编辑态
export default function ExecutionContextBar({
  workflowId,
  open,
  onOpenChange,
}: ExecutionContextBarProps) {
  const { t } = useTranslation()
  const executions = useExecutionStore((s) => s.executions)
  const selectedExecutionId = useExecutionStore((s) => s.selectedExecutionId)
  const runningExecutionId = useExecutionStore((s) => s.runningExecutionId)
  const runningWorkflowId = useExecutionStore((s) => s.runningWorkflowId)
  const observedRun = useExecutionStore((s) => s.observedRun)
  const selectedExecution = useExecutionStore((s) => s.selectedExecution)
  const loadingHistory = useExecutionStore((s) => s.loadingHistory)
  const loadingSelected = useExecutionStore((s) => s.loadingSelected)
  const loadExecutions = useExecutionStore((s) => s.loadExecutions)
  const executionsTotal = useExecutionStore((s) => s.executionsTotal)
  const loadingMoreExecutions = useExecutionStore((s) => s.loadingMoreExecutions)
  const loadMoreExecutions = useExecutionStore((s) => s.loadMoreExecutions)
  const executionNodes = useExecutionStore((s) => s.executionNodes)
  const setLogFilter = useExecutionStore((s) => s.setLogFilter)

  useEffect(() => {
    if (workflowId) loadExecutions(workflowId)
  }, [workflowId, loadExecutions])

  // 展示数据优先取列表中的项（SSE 会实时刷新列表状态），详情接口数据兜底
  const current =
    executions.find((e) => e.id === selectedExecutionId) || selectedExecution

  const handleSelect = async (id: string) => {
    onOpenChange(false)
    if (id === selectedExecutionId) return
    await selectExecutionAndSync(id)
  }

  const handleExit = async () => {
    await selectExecutionAndSync(null)
  }

  // 失败可解释（ux B-2）：errorNodeId 与节点记录里的 error 一直拿到却从未渲染，
  // 用户只能自己在 40+ 节点里找红灯。这里解析出「哪个节点失败、为什么」：
  // 优先用执行记录里的 errorNodeId；老数据/实时收尾缺该字段时回退到
  // 第一个 failed 的节点记录（同样能定位）
  const failed = useMemo(() => {
    if (!selectedExecutionId) return null
    const status = (current?.status || '').toLowerCase()
    if (status !== 'failed') return null
    const failedNode = current?.errorNodeId
      ? executionNodes.find((n) => n.nodeId === current.errorNodeId)
      : executionNodes.find((n) => n.status === 'failed')
    const nodeId = current?.errorNodeId || failedNode?.nodeId
    if (!nodeId) return null
    return {
      nodeId,
      nodeName: failedNode?.nodeName || nodeId,
      message: (failedNode?.error || current?.errorMessage || '').trim() || undefined,
    }
  }, [selectedExecutionId, current?.status, current?.errorNodeId, current?.errorMessage, executionNodes])

  // 定位失败节点：画布居中/高亮 + 日志按该节点过滤（复用既有过滤机制，不另造）
  const handleLocateFailed = () => {
    if (!failed) return
    requestCanvasFocus(failed.nodeId)
    setLogFilter({ nodeFilter: failed.nodeId })
  }

  // 执行态汇总：运行中/失败节点计数与逐个定位。数据取画布 nodeStatuses
  // 而不是 executionNodes——后者是 DB 节点记录，运行中只在选中执行时整体重载，
  // 不随 node_start/node_complete 逐条刷新；nodeStatuses 由 SSE 实时更新且
  // 回放态同样被播种，两种状态口径一致。
  // 用途：40+ 节点的大图里失败/运行中的节点很难找到，点计数徽章可逐个跳过去。
  const nodeStatuses = useWorkflowStore((s) => s.nodeStatuses)
  const { runningNodes, failedNodes } = useMemo(() => {
    const running: string[] = []
    const failedList: string[] = []
    for (const [id, st] of Object.entries(nodeStatuses)) {
      if (st === 'running') running.push(id)
      else if (st === 'failed') failedList.push(id)
    }
    return { runningNodes: running, failedNodes: failedList }
  }, [nodeStatuses])
  // 逐个定位游标：同一徽章反复点击按顺序轮转（列表顺序变化时取模兜底）
  const locateCursor = useRef(0)
  const locateCycle = (ids: string[]) => {
    if (ids.length === 0) return
    const nodeId = ids[locateCursor.current % ids.length]
    locateCursor.current += 1
    requestCanvasFocus(nodeId)
  }

  // 本端仍有运行中的执行、但当前已退出回放态（未选中）：常驻「执行中 #id」胶囊，
  // 一点回到该执行——否则退出回放态后界面上没有任何运行中的标识，也找不到入口
  // 停下还在烧卡的任务（ux A-2）。
  // 除了本端发起的运行，也覆盖「后台运行」（CLI / 另一台设备发起，由执行列表
  // 反查得到）：他端跑起来的任务同样得看得见、停得下来
  const activeRun = selectActiveRun(
    { runningExecutionId, runningWorkflowId, observedRun },
    workflowId,
  )
  const backgroundRunId = activeRun && activeRun.id !== selectedExecutionId ? activeRun.id : null
  const backgroundRunStatus = activeRun?.status

  // 下拉滚动到底时懒加载下一页执行历史（store 内部有并发与越页保护）
  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40) {
      void loadMoreExecutions()
    }
  }

  return (
    <div className="relative border-b border-white/10">
      <div className="flex items-center gap-1 pr-2">
        {/* 主区域：点击展开/收起历史执行列表 */}
        <button
          onClick={() => onOpenChange(!open)}
          className="flex-1 flex items-center gap-2 min-w-0 px-3 py-2.5
                     rounded-lg hover:bg-white/5 transition-colors text-left"
          title={t('canvas.selectExecution')}
        >
          {selectedExecutionId ? (
            <>
              <StatusDot status={current?.status || 'pending'} />
              <span className="text-xs font-mono text-white/80 shrink-0">
                #{selectedExecutionId}
              </span>
              {current && <StatusBadge status={current.status} />}
              <span className="text-[11px] text-white/40 truncate">
                {current?.startedAt ? formatDate(current.startedAt) : ''}
              </span>
              {current?.status === 'running' ? (
                <span className="text-[11px] text-[var(--info-text)] shrink-0">{t('canvas.executing')}</span>
              ) : current?.status === 'paused' ? (
                <span className="text-[11px] text-violet-400 shrink-0">{t('canvas.paused')}</span>
              ) : current?.durationMs ? (
                <span className="text-[11px] text-white/30 shrink-0">
                  {formatDuration(current.durationMs)}
                </span>
              ) : null}
            </>
          ) : (
            <>
              <Pencil size={13} className="text-white/40 shrink-0" />
              <span className="text-xs text-white/60 shrink-0">{t('canvas.editingMode')}</span>
              <span className="text-[11px] text-white/30 truncate">
                {t('canvas.selectExecutionHint')}
              </span>
            </>
          )}
          <ChevronDown
            size={14}
            className={`ml-auto text-white/40 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </button>

        {/* 执行态计数（运行中 N / 失败 M）：大图里点一下逐个跳到对应节点。
            放在主按钮外（button 不能嵌套 button），与退出按钮同层。 */}
        {(runningNodes.length > 0 || failedNodes.length > 0) && (
          <div className="flex items-center gap-1 flex-shrink-0">
            {runningNodes.length > 0 && (
              <button
                data-testid="execution-running-count"
                onClick={() => locateCycle(runningNodes)}
                className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border
                           border-cyan-400/30 bg-cyan-400/10 text-[var(--status-running)]
                           hover:bg-cyan-400/20 transition-colors"
                title={t('canvas.locateRunningNode')}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
                {t('canvas.runningSummary', { count: runningNodes.length })}
              </button>
            )}
            {failedNodes.length > 0 && (
              <button
                data-testid="execution-failed-count"
                onClick={() => locateCycle(failedNodes)}
                className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border
                           border-rose-400/30 bg-rose-400/10 text-[var(--status-error)]
                           hover:bg-rose-400/20 transition-colors"
                title={t('canvas.locateFailedNode')}
              >
                <AlertTriangle size={10} aria-hidden />
                {t('canvas.failedSummary', { count: failedNodes.length })}
              </button>
            )}
          </div>
        )}

        {/* 退出回放态，返回编辑态 */}
        {selectedExecutionId && (
          <button
            onClick={handleExit}
            disabled={loadingSelected}
            className="p-1.5 rounded-md text-white/40 hover:text-white/80
                       hover:bg-white/10 transition-colors disabled:opacity-50"
            title={t('canvas.exitPlayback')}
          >
            <X size={13} />
          </button>
        )}

        {/* 后台运行中：本端有运行中的执行但已退出回放态，这里常驻一键回到它的入口 */}
        {backgroundRunId && (
          <button
            onClick={() => handleSelect(backgroundRunId)}
            className="flex items-center gap-1 flex-shrink-0 text-[11px] font-mono px-1.5 py-0.5
                       rounded border border-cyan-400/20 bg-cyan-400/10 text-cyan-300
                       hover:bg-cyan-400/20 transition-colors"
            title={t('canvas.selectExecution')}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${backgroundRunStatus === 'paused' ? 'bg-violet-400' : 'bg-cyan-400 animate-pulse'}`} />
            {backgroundRunStatus === 'paused' ? t('canvas.paused') : t('canvas.executing')} #{backgroundRunId}
          </button>
        )}
      </div>

      {/* 失败横幅（ux B-2）：执行失败时直接告知「在哪个节点失败、为什么」，
          点击「定位」跳到画布该节点并把它设为日志过滤目标。
          只在选中失败执行时出现（运行中/成功不打扰） */}
      {failed && (
        <div
          data-testid="execution-failure-banner"
          className="mx-2 mb-2 rounded-lg border border-rose-400/40 bg-rose-400/10 px-2 py-1.5
                     flex items-start gap-1.5"
        >
          <AlertTriangle
            size={13}
            className="mt-0.5 flex-shrink-0 text-[var(--status-error)]"
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium text-[var(--status-error)] truncate">
              {t('canvas.executionFailedAtNode', { node: failed.nodeName })}
            </div>
            {failed.message && (
              <div className="text-[11px] text-white/50 truncate" title={failed.message}>
                {failed.message}
              </div>
            )}
          </div>
          <button
            onClick={handleLocateFailed}
            className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded
                       text-[11px] text-[var(--status-error)] border border-rose-400/40
                       hover:bg-rose-400/20 transition-colors"
            title={t('canvas.locateFailedNode')}
            aria-label={`${t('canvas.locateFailedNode')}: ${failed.nodeName}`}
          >
            <Crosshair size={11} />
            {t('canvas.locate')}
          </button>
        </div>
      )}

      {/* 历史执行下拉列表 */}
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.15 }}
            className="absolute inset-x-0 top-full z-30 max-h-72 overflow-y-auto
                       bg-panel/95 border-b border-white/10
                       shadow-xl shadow-black/40 p-2 space-y-1.5"
            onScroll={handleListScroll}
          >
            {loadingHistory && executions.length === 0 && (
              <div className="text-center py-6 text-white/30 text-xs">{t('common.loading')}</div>
            )}
            {!loadingHistory && executions.length === 0 && (
              <div className="text-center py-6 text-white/30 text-xs">
                {t('canvas.noExecutions')}
                <br />
                <span className="text-white/20">{t('canvas.noExecutionsHint')}</span>
              </div>
            )}
            {executions.map((execution) => (
              <button
                key={execution.id}
                onClick={() => handleSelect(execution.id)}
                className={`w-full text-left p-2.5 rounded-lg border transition-all ${
                  selectedExecutionId === execution.id
                    ? 'bg-white/10 border-indigo-500/30'
                    : 'bg-white/5 border-white/10 hover:bg-white/[0.08]'
                }`}
              >
                <div className="flex items-center justify-between mb-0.5">
                  <span className="text-xs font-mono text-white/60">
                    #{execution.id}
                  </span>
                  <StatusBadge status={execution.status} />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-white/40">
                    {execution.startedAt ? formatDate(execution.startedAt) : '-'}
                  </span>
                  {execution.durationMs ? (
                    <span className="text-[10px] text-white/30">
                      {formatDuration(execution.durationMs)}
                    </span>
                  ) : null}
                </div>
              </button>
            ))}
            {loadingMoreExecutions && (
              <div className="text-center py-2 text-white/30 text-xs">{t('common.loading')}</div>
            )}
            {!loadingMoreExecutions && executions.length > 0 && executions.length < executionsTotal && (
              <div className="text-center py-2 text-white/20 text-[11px]">
                {t('common.loadedCount', { loaded: executions.length, total: executionsTotal })}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase()
  const colors: Record<string, string> = {
    success: 'bg-emerald-500/15 text-[var(--status-success)] border-emerald-500/20',
    failed: 'bg-rose-500/15 text-[var(--status-error)] border-rose-500/20',
    running: 'bg-cyan-500/15 text-[var(--status-running)] border-cyan-500/20',
    paused: 'bg-violet-500/15 text-violet-400 border-violet-500/20',
    pending: 'bg-amber-500/15 text-[var(--warn-text)] border-amber-500/20',
    cancelled: 'bg-slate-500/15 text-[var(--status-idle)] border-slate-500/20',
  }
  return (
    <span
      className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${colors[normalized] || colors.pending}`}
    >
      {status}
    </span>
  )
}

function StatusDot({ status }: { status: string }) {
  const colors: Record<string, string> = {
    success: 'bg-emerald-400',
    failed: 'bg-rose-400',
    running: 'bg-cyan-400 animate-pulse',
    paused: 'bg-violet-400',
    pending: 'bg-amber-400',
    cancelled: 'bg-slate-400',
  }
  return (
    <span
      className={`w-2 h-2 rounded-full shrink-0 ${colors[status.toLowerCase()] || colors.pending}`}
    />
  )
}

function formatDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return d.toLocaleString(i18n.language, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`
}
