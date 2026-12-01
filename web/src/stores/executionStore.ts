import { create } from 'zustand'
import { getExecutions, getExecution, getExecutionYaml, getExecutionNodes, getExecutionLogs } from '@/services/workflowService'
import type { ExecutionStatus, ExecutionNode, ExecutionLog } from '@/types/execution'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' | 'FATAL'

interface LogFilter {
  levels: LogLevel[]
  searchQuery: string
  nodeFilter: string | null
  autoScroll: boolean
}

interface ExecutionState {
  isExecuting: boolean
  runningExecutionId: string | null
  // 本次运行所属流水线 id。isExecuting 是全局标记，仅凭它会导致「A 流水线在跑
  // 时打开 B 流水线详情页，B 的运行按钮也显示运行中」；运行态判定必须叠加归属。
  // null 表示未知（旧路径/测试直调）：调用方按「视为本流水线在跑」回退
  runningWorkflowId: string | null
  // 本端运行中但未被选中期间，其实时日志被隔离丢弃（执行间严格隔离，未选中零痕迹）；
  // 重新选中该执行时依此标记从 DB 重载日志补齐缺口。null 表示无缺口
  liveLogGapExecutionId: string | null
  executions: ExecutionStatus[]
  selectedExecutionId: string | null
  selectedExecution: ExecutionStatus | null
  // 选中执行的运行时快照 YAML（该执行的独立图定义，与流水线模板解耦）；
  // null 表示无快照或未加载，画布回退用模板渲染
  selectedExecutionYaml: string | null
  executionNodes: ExecutionNode[]
  executionLog: ExecutionLog[]
  logsTotal: number
  // 因内存上限被裁掉（含实时缓冲区溢出）的日志条数，供 UI 显式提示「已省略 N 条」。
  // 语义变化：日志面板不再保证「从第一条起全都在」，但绝不静默丢——计数始终可见
  droppedFromFront: number
  loadingHistory: boolean
  // 执行历史分页（下拉懒加载）：total 为后端总数，page 为已加载到的页码
  executionsTotal: number
  executionsPage: number
  executionsWorkflowId: string | null
  loadingMoreExecutions: boolean
  loadingNodes: boolean
  loadingLogs: boolean
  loadingOlder: boolean
  loadingSelected: boolean
  logFilter: LogFilter

  loadExecutions: (workflowId: string) => Promise<void>
  // 下拉懒加载下一页执行历史（到底自动触发，内部判重与并发保护）
  loadMoreExecutions: () => Promise<void>
  selectExecution: (id: string | null) => Promise<void>
  loadExecutionNodes: (executionId: string) => Promise<void>
  loadLatestLogs: (executionId: string) => Promise<void>
  loadOlderLogs: () => Promise<void>
  startExecution: (id: string, workflowId?: string) => void
  stopExecution: () => void
  // 续跑选中执行：仅标记运行中（保留已执行节点状态与历史日志，增量追加）
  beginContinue: (id: string, workflowId?: string) => void
  // 续跑（CLI/API 触发，不发 execution.started）时刷新选中执行的上下文：
  // 快照 YAML（可能已追加节点）、节点记录与执行详情。不清空现有状态，
  // 避免回放态画布闪烁；返回时若已不再选中该执行则丢弃结果
  refreshExecutionContext: (id: string) => Promise<void>
  updateExecutionStatus: (executionId: string, status: ExecutionStatus['status']) => void
  updateExecutionMetadata: (executionId: string, metadata: Record<string, unknown>) => void
  setExecutionNodes: (nodes: ExecutionNode[]) => void
  appendRealtimeLog: (entry: ExecutionLog) => void
  // 标记某执行在本端运行但未被选中期间丢过实时日志（重新选中时需 DB 重载补齐）
  markLiveLogGap: (executionId: string) => void
  setLogFilter: (filter: Partial<LogFilter>) => void
  clearLogs: () => void
  exportLogs: (format: 'json' | 'txt' | 'markdown') => string
}

// 日志分页大小：初始加载最后 300 条，向上滚动时按 300 条一页懒加载更旧的日志
const LOG_PAGE_SIZE = 300

// 实时日志环形窗口容量（P0）：executionLog 只保留最近 MAX_LIVE_LOGS 条，
// 更早的从头部裁掉并计入 droppedFromFront。没有上限时 [...old, ...batch] 的
// 追加会退化成 O(n²)，几小时长跑直接把页面拖死
export const MAX_LIVE_LOGS = 2000

// 实时缓冲区上限：SSE 爆发式推送（如循环节点刷屏）时缓冲可能堆积，
// 超出即丢弃最早的条目并计数（下一次 flush 计入 droppedFromFront）
export const MAX_BUFFERED_LOGS = 5000

// 用户手工「加载更早日志」后允许的窗口上限：实时裁剪不会吃掉刚加载的历史，
// 但总保留量仍有硬上限，避免手工翻页把内存重新撑爆
export const MAX_RETAINED_LOGS = 10000

// 执行历史分页大小：下拉滚动到底时按 50 条一页懒加载更早的执行
const EXECUTION_PAGE_SIZE = 50

// 过滤条件变化时防抖重载日志
let filterDebounceTimer: ReturnType<typeof setTimeout> | null = null

// 实时日志批量追加：SSE 高频推送时先入缓冲，合并为一次 set 再通知订阅者，
// 避免每条日志都触发一次全量重渲染（渲染风暴）
const REALTIME_LOG_FLUSH_MS = 150
let realtimeLogBuffer: unknown[] = []
let realtimeLogTimer: ReturnType<typeof setTimeout> | null = null
// 缓冲区因超限丢弃的条数（尚未计入 state，flush 时一次性落账）
let bufferedDropCount = 0

export const useExecutionStore = create<ExecutionState>((set, get) => {
  // 立即将缓冲区中的实时日志落进 state；在替换/清空 executionLog 的操作前调用，
  // 防止异步 flush 把旧日志追加到已切换的执行实例上
  const flushRealtimeLogs = () => {
    if (realtimeLogTimer) {
      clearTimeout(realtimeLogTimer)
      realtimeLogTimer = null
    }
    const droppedInBuffer = bufferedDropCount
    bufferedDropCount = 0
    if (realtimeLogBuffer.length === 0) {
      if (droppedInBuffer > 0) {
        set((state) => ({ droppedFromFront: state.droppedFromFront + droppedInBuffer }))
      }
      return
    }
    const batch = realtimeLogBuffer.map(normalizeLog)
    realtimeLogBuffer = []
    set((state) => {
      const appended = state.executionLog.concat(batch)
      // 环形窗口：正常长跑裁到 MAX_LIVE_LOGS；若用户手工加载过更早的分页，
      // 以「追加前的长度」为下限（封顶 MAX_RETAINED_LOGS），避免刚加载的历史
      // 被下一批实时日志裁掉；两种情况都保持「窗口 = 最新 N 条」的语义，
      // 因此 loadOlderLogs 的 offset = executionLog.length 依旧成立
      const keep = Math.min(Math.max(MAX_LIVE_LOGS, state.executionLog.length), MAX_RETAINED_LOGS)
      const overflow = appended.length - keep
      return {
        executionLog: overflow > 0 ? appended.slice(overflow) : appended,
        logsTotal: state.logsTotal + batch.length,
        droppedFromFront: state.droppedFromFront + Math.max(0, overflow) + droppedInBuffer,
      }
    })
  }

  return {
  isExecuting: false,
  runningExecutionId: null,
  runningWorkflowId: null,
  liveLogGapExecutionId: null,
  executions: [],
  executionsTotal: 0,
  executionsPage: 0,
  executionsWorkflowId: null,
  loadingMoreExecutions: false,
  selectedExecutionId: null,
  selectedExecution: null,
  selectedExecutionYaml: null,
  executionNodes: [],
  executionLog: [],
  logsTotal: 0,
  droppedFromFront: 0,
  loadingHistory: false,
  loadingNodes: false,
  loadingLogs: false,
  loadingOlder: false,
  loadingSelected: false,
  logFilter: {
    levels: ['INFO', 'WARN', 'ERROR', 'DEBUG'],
    searchQuery: '',
    nodeFilter: null,
    autoScroll: true,
  },

  loadExecutions: async (workflowId) => {
    // 面板折叠/展开会重新挂载 ExecutionContextBar 并重调本方法。已翻过多页时
    // 不能整表替换回第 1 页（那会把已加载的第 2..N 页丢掉，返回时列表突然变短）；
    // 改为「第 1 页增量合并 + 保留已加载页码」
    const prev = get()
    const preservePages =
      prev.executionsWorkflowId === workflowId && prev.executionsPage > 1 && prev.executions.length > 0
    set({ loadingHistory: true })
    try {
      const resp = await getExecutions({ workflow_id: Number(workflowId), page: 1, page_size: EXECUTION_PAGE_SIZE })
      if (resp.code === 200 && resp.data) {
        const firstPage = (resp.data.items || []).map(normalizeExecution)
        const state = get()
        // 合并时保留已加载的后续分页，且以最新拉回的第 1 页为准（含刚跑完的新执行）
        const firstPageIds = new Set(firstPage.map((e) => e.id))
        const executions = preservePages
          ? [...firstPage, ...state.executions.filter((e) => !firstPageIds.has(e.id))]
          : firstPage
        const selectedId = state.selectedExecutionId
        const selectedExecution = selectedId
          ? executions.find((e) => e.id === selectedId) || state.selectedExecution
          : state.selectedExecution
        set({
          executions,
          selectedExecution,
          loadingHistory: false,
          executionsTotal: resp.data.total ?? executions.length,
          executionsPage: preservePages ? state.executionsPage : 1,
          executionsWorkflowId: workflowId,
        })
      }
    } catch (error) {
      set({ loadingHistory: false })
      console.error('Failed to load executions', error)
    }
  },

  loadMoreExecutions: async () => {
    const state = get()
    if (!state.executionsWorkflowId || state.loadingHistory || state.loadingMoreExecutions) return
    if (state.executions.length >= state.executionsTotal) return
    set({ loadingMoreExecutions: true })
    try {
      const nextPage = state.executionsPage + 1
      const resp = await getExecutions({
        workflow_id: Number(state.executionsWorkflowId),
        page: nextPage,
        page_size: EXECUTION_PAGE_SIZE,
      })
      if (resp.code === 200 && resp.data) {
        const existing = new Set(get().executions.map((e) => e.id))
        const more = (resp.data.items || [])
          .map(normalizeExecution)
          .filter((e) => !existing.has(e.id))
        set({
          executions: [...get().executions, ...more],
          executionsPage: nextPage,
          executionsTotal: resp.data.total ?? get().executionsTotal,
          loadingMoreExecutions: false,
        })
        return
      }
      set({ loadingMoreExecutions: false })
    } catch (error) {
      set({ loadingMoreExecutions: false })
      console.error('Failed to load more executions', error)
    }
  },

  selectExecution: async (id) => {
    // 切换执行实例前落盘缓冲日志，避免 flush 晚于日志重载而串数据
    flushRealtimeLogs()
    const switching = get().selectedExecutionId !== id
    set({
      selectedExecutionId: id,
      selectedExecution: null,
      selectedExecutionYaml: null,
      loadingSelected: true,
      // 切到新执行时清空上一执行的日志窗口与省略计数：运行中的执行走 live 分支
      // 不重载日志，不清的话 A 的日志会原样留在 B 的视图里（串台）
      ...(switching ? { executionLog: [], logsTotal: 0, droppedFromFront: 0 } : null),
    })
    if (!id) {
      set({ executionNodes: [], executionLog: [], logsTotal: 0, droppedFromFront: 0, loadingSelected: false })
      return
    }
    // 正在实时执行的实例：日志由 SSE 逐条推送，此时若从 DB 重载，
    // 异步响应返回时会覆盖已到达的实时日志（竞态），故跳过日志重载。
    // 例外：取消选中期间该执行的实时日志被隔离丢弃（liveLogGapExecutionId 标记），
    // 重新选中时必须从 DB 重载补齐缺口
    const isLiveExecution =
      get().isExecuting &&
      get().runningExecutionId === id &&
      get().liveLogGapExecutionId !== id
    try {
      const [execResp, yamlResp] = await Promise.all([
        getExecution(id),
        // 快照获取失败（旧执行无快照/网络问题）不阻塞回放，画布回退模板渲染
        getExecutionYaml(id).catch(() => null),
        get().loadExecutionNodes(id),
        isLiveExecution ? Promise.resolve() : get().loadLatestLogs(id),
      ])
      // 过期守卫：等待响应期间用户已取消选中或改选其他执行，丢弃本次结果。
      // 否则迟到的 selectedExecution 会触发画布 metadata 播种，把旧执行的
      // 节点输出（如 save-image 的图片）重新写回已退出的画布
      if (get().selectedExecutionId !== id) return
      if (execResp.code === 200 && execResp.data) {
        set({ selectedExecution: normalizeExecution(execResp.data) })
      }
      if (yamlResp?.code === 200 && yamlResp.data?.hasSnapshot) {
        set({ selectedExecutionYaml: yamlResp.data.yaml })
      }
      // 日志缺口已随本次 DB 重载补齐（live 且无缺口时本就连续，无需清除）
      if (get().liveLogGapExecutionId === id) set({ liveLogGapExecutionId: null })
    } catch (error) {
      console.error('Failed to select execution', error)
    } finally {
      // 仅当前选中仍是本次 id 时才收尾 loading，避免清掉新一次选择的加载态
      if (get().selectedExecutionId === id) set({ loadingSelected: false })
    }
  },

  loadExecutionNodes: async (executionId) => {
    set({ loadingNodes: true })
    try {
      const resp = await getExecutionNodes(executionId)
      // 过期守卫（执行间严格隔离）：等待响应期间用户已取消选中或改选其他执行，
      // 丢弃本次结果——否则迟到的节点记录会在后续 syncCanvasStatusesFromExecutionNodes
      // 时被播种到不属于它的画布上
      if (get().selectedExecutionId !== executionId) {
        set({ loadingNodes: false })
        return
      }
      if (resp.code === 200 && resp.data) {
        set({ executionNodes: resp.data.map(normalizeNode), loadingNodes: false })
      }
    } catch (error) {
      set({ loadingNodes: false })
      console.error('Failed to load execution nodes', error)
    }
  },

  // 加载最后 N 条日志（desc 取回后反转为时间正序展示）
  loadLatestLogs: async (executionId) => {
    flushRealtimeLogs()
    set({ loadingLogs: true })
    try {
      const { logFilter } = get()
      const resp = await getExecutionLogs(executionId, {
        node_id: logFilter.nodeFilter || undefined,
        search: logFilter.searchQuery || undefined,
        order: 'desc',
        limit: LOG_PAGE_SIZE,
        offset: 0,
      })
      // 过期守卫：等待响应期间选中已变化，丢弃迟到的日志（否则串到别的执行视图）
      if (get().selectedExecutionId !== executionId) {
        set({ loadingLogs: false })
        return
      }
      if (resp.code === 200 && resp.data) {
        const logs = (resp.data.items || []).map(normalizeLog).reverse()
        // 重新载入尾页 = 日志窗口重建，省略计数随之清零（否则「已省略 N 条」会虚报）
        set({ executionLog: logs, logsTotal: resp.data.total, droppedFromFront: 0, loadingLogs: false })
      }
    } catch (error) {
      set({ loadingLogs: false })
      console.error('Failed to load latest logs', error)
    }
  },

  // 懒加载更旧的日志：desc 序下 offset = 已加载条数，取回后 prepend 到头部
  loadOlderLogs: async () => {
    const { selectedExecutionId, executionLog, logsTotal, loadingOlder, loadingLogs, logFilter } = get()
    if (!selectedExecutionId || loadingOlder || loadingLogs) return
    if (executionLog.length >= logsTotal) return
    set({ loadingOlder: true })
    try {
      const resp = await getExecutionLogs(selectedExecutionId, {
        node_id: logFilter.nodeFilter || undefined,
        search: logFilter.searchQuery || undefined,
        order: 'desc',
        limit: LOG_PAGE_SIZE,
        offset: executionLog.length,
      })
      // 过期守卫：翻页加载期间用户改选了其他执行，丢弃——否则 A 的旧日志
      // 会被 prepend 进 B 的日志列表
      if (get().selectedExecutionId !== selectedExecutionId) {
        set({ loadingOlder: false })
        return
      }
      if (resp.code === 200 && resp.data) {
        const older = (resp.data.items || []).map(normalizeLog).reverse()
        const existingIds = new Set(executionLog.map((l) => l.id))
        set((state) => ({
          executionLog: [...older.filter((l) => !existingIds.has(l.id)), ...state.executionLog],
          logsTotal: resp.data.total,
          loadingOlder: false,
        }))
      } else {
        set({ loadingOlder: false })
      }
    } catch (error) {
      set({ loadingOlder: false })
      console.error('Failed to load older logs', error)
    }
  },

  startExecution: (id, workflowId) => {
    flushRealtimeLogs()
    set((state) => ({
      isExecuting: true,
      runningExecutionId: id,
      runningWorkflowId: workflowId ? String(workflowId) : null,
      selectedExecutionId: id,
      executionLog: [],
      logsTotal: 0,
      droppedFromFront: 0,
      executionNodes: [],
      liveLogGapExecutionId: null,
      // 新执行立即进历史列表（置顶占位）：execution.started 是全局事件、前端故意
      // 忽略，不占位的话本次运行在下拉历史里看不到，必须刷新页面才出现
      executions: upsertExecutionHead(state, id, workflowId),
    }))
  },

  stopExecution: () =>
    set({
      isExecuting: false,
      runningExecutionId: null,
      runningWorkflowId: null,
      liveLogGapExecutionId: null,
    }),

  beginContinue: (id, workflowId) =>
    set({
      isExecuting: true,
      runningExecutionId: id,
      // 未传时保留既有归属，避免续跑把归属清成 null（那会退化成全局判定）
      runningWorkflowId: workflowId ? String(workflowId) : get().runningWorkflowId,
    }),

  refreshExecutionContext: async (id) => {
    try {
      const [execResp, yamlResp] = await Promise.all([
        getExecution(id),
        // 快照获取失败（旧执行无快照/网络问题）不阻塞其余刷新
        getExecutionYaml(id).catch(() => null),
        get().loadExecutionNodes(id),
      ])
      if (get().selectedExecutionId !== id) return
      if (execResp.code === 200 && execResp.data) {
        set({ selectedExecution: normalizeExecution(execResp.data) })
      }
      if (yamlResp?.code === 200 && yamlResp.data?.hasSnapshot) {
        set({ selectedExecutionYaml: yamlResp.data.yaml })
      }
    } catch (error) {
      console.error('Failed to refresh execution context', error)
    }
  },

  updateExecutionStatus: (executionId, status) => {
    set((state) => {
      const executions = state.executions.map((e) =>
        e.id === executionId ? { ...e, status } : e
      )
      const selectedExecution =
        state.selectedExecution?.id === executionId
          ? { ...state.selectedExecution, status }
          : state.selectedExecution
      return { executions, selectedExecution }
    })
  },

  updateExecutionMetadata: (executionId, metadata) => {
    set((state) => {
      const executions = state.executions.map((e) =>
        e.id === executionId
          ? { ...e, metadata: { ...(e.metadata || {}), ...metadata } }
          : e
      )
      const selectedExecution =
        state.selectedExecution?.id === executionId
          ? {
              ...state.selectedExecution,
              metadata: {
                ...(state.selectedExecution.metadata || {}),
                ...metadata,
              },
            }
          : state.selectedExecution
      return { executions, selectedExecution }
    })
  },

  setExecutionNodes: (nodes) => set({ executionNodes: nodes }),

  appendRealtimeLog: (entry) => {
    realtimeLogBuffer.push(entry)
    // 缓冲区也必须有界：flush 周期内爆发式推送时不能无限堆数组
    if (realtimeLogBuffer.length > MAX_BUFFERED_LOGS) {
      const overflow = realtimeLogBuffer.length - MAX_BUFFERED_LOGS
      realtimeLogBuffer = realtimeLogBuffer.slice(overflow)
      bufferedDropCount += overflow
    }
    if (!realtimeLogTimer) {
      realtimeLogTimer = setTimeout(flushRealtimeLogs, REALTIME_LOG_FLUSH_MS)
    }
  },

  markLiveLogGap: (executionId) => set({ liveLogGapExecutionId: executionId }),

  setLogFilter: (filter) => {
    const prev = get().logFilter
    set((state) => ({
      logFilter: { ...state.logFilter, ...filter },
    }))
    // 节点过滤与搜索改为服务端过滤（分页懒加载下客户端过滤会漏未加载的旧日志），
    // 条件变化时防抖重载最后一页日志。实时执行期间不重载，避免覆盖 SSE 推送的日志。
    const serverFilterChanged =
      (filter.nodeFilter !== undefined && filter.nodeFilter !== prev.nodeFilter) ||
      (filter.searchQuery !== undefined && filter.searchQuery !== prev.searchQuery)
    if (!serverFilterChanged) return
    const { selectedExecutionId, isExecuting, runningExecutionId } = get()
    if (!selectedExecutionId) return
    if (isExecuting && runningExecutionId === selectedExecutionId) return
    if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
    filterDebounceTimer = setTimeout(() => {
      get().loadLatestLogs(selectedExecutionId)
    }, 300)
  },

  clearLogs: () => {
    flushRealtimeLogs()
    set({ executionLog: [], logsTotal: 0, droppedFromFront: 0 })
  },

  exportLogs: (format) => {
    const { executionLog } = get()
    switch (format) {
      case 'json':
        return JSON.stringify(executionLog, null, 2)
      case 'txt':
        return executionLog
          .map(
            (log) =>
              `${formatTime(log.timestamp)} ${log.level.toUpperCase()} [${log.nodeName}] ${log.message}`
          )
          .join('\n')
      case 'markdown':
        return executionLog
          .map(
            (log) =>
              `- **${formatTime(log.timestamp)}** \`${log.level.toUpperCase()}\` **[${log.nodeName}]** ${log.message}`
          )
          .join('\n')
    }
  },
  }
})

function normalizeMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value) return undefined
  // 后端 metadata_json 列以 JSON 字符串返回，需解析
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  return typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

// 新执行的列表占位（data §2.4a）：execution.started 是全局事件、前端故意忽略，
// 新执行若不就地插入，历史下拉里看不到本次运行，必须刷新页面才出现。
// 仅当列表确实属于该流水线时插入，避免把 A 的占用塞进 B 的历史下拉。
function upsertExecutionHead(
  state: Pick<ExecutionState, 'executions' | 'executionsWorkflowId'>,
  id: string,
  workflowId?: string,
): ExecutionStatus[] {
  const wfId = workflowId ? String(workflowId) : null
  if (wfId && state.executionsWorkflowId && state.executionsWorkflowId !== wfId) {
    return state.executions
  }
  const now = new Date()
  const placeholder: ExecutionStatus = {
    id,
    workflowId: wfId ?? '',
    status: 'pending',
    trigger: 'manual',
    startedAt: now,
    durationMs: 0,
    createdAt: now,
  }
  if (state.executions.some((e) => e.id === id)) {
    return state.executions.map((e) => (e.id === id ? { ...e, ...placeholder, metadata: e.metadata } : e))
  }
  return [placeholder, ...state.executions]
}

function normalizeExecution(item: unknown): ExecutionStatus {
  const e = item as Record<string, unknown>
  return {
    id: String(e.id),
    workflowId: String(e.workflow_id ?? e.workflowId ?? ''),
    status: String(e.status || 'pending') as ExecutionStatus['status'],
    trigger: String(e.trigger || 'manual'),
    startedAt: parseDate(e.started_at ?? e.startedAt),
    completedAt: parseDate(e.completed_at ?? e.completedAt),
    durationMs: Number(e.duration_ms ?? e.durationMs ?? 0),
    result: e.result ? String(e.result) : undefined,
    errorMessage: e.error_message ? String(e.error_message) : undefined,
    errorNodeId: e.error_node_id ? String(e.error_node_id) : undefined,
    metadata: normalizeMetadata(e.metadata),
    createdAt: parseDate(e.created_at ?? e.createdAt) || new Date(),
  }
}

function normalizeNode(item: unknown): ExecutionNode {
  const n = item as Record<string, unknown>
  return {
    id: String(n.id),
    executionId: String(n.execution_id ?? n.executionId ?? ''),
    nodeId: String(n.node_id ?? n.nodeId ?? ''),
    nodeName: String(n.node_name ?? n.nodeName ?? n.node_id ?? ''),
    status: String(n.status || 'pending') as ExecutionNode['status'],
    startedAt: parseDate(n.started_at ?? n.startedAt),
    completedAt: parseDate(n.completed_at ?? n.completedAt),
    durationMs: Number(n.duration_ms ?? n.durationMs ?? 0),
    output: n.output ? String(n.output) : undefined,
    error: n.error ? String(n.error) : undefined,
  }
}

function normalizeLog(item: unknown): ExecutionLog {
  const l = item as Record<string, unknown>
  return {
    id: String(l.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`),
    executionId: Number(l.execution_id ?? l.executionId ?? 0),
    nodeId: l.node_id ? String(l.node_id) : undefined,
    nodeName: String(l.node_name ?? l.nodeName ?? l.node_id ?? 'system'),
    stepName: l.step_name ? String(l.step_name) : undefined,
    level: String(l.level || 'info').toUpperCase() as ExecutionLog['level'],
    message: String(l.message ?? ''),
    output: l.output ? String(l.output) : undefined,
    timestamp: parseDate(l.timestamp) || new Date(),
  }
}

function parseDate(value: unknown): Date | undefined {
  if (!value) return undefined
  const d = new Date(value as string | number)
  return isNaN(d.getTime()) ? undefined : d
}

function formatTime(date: Date): string {
  const h = String(date.getHours()).padStart(2, '0')
  const m = String(date.getMinutes()).padStart(2, '0')
  const s = String(date.getSeconds()).padStart(2, '0')
  const ms = String(date.getMilliseconds()).padStart(3, '0')
  return `${h}:${m}:${s}.${ms}`
}
