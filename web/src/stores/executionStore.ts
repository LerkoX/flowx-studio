import { create } from 'zustand'
import yaml from 'js-yaml'
import { getExecutions, getExecution, getExecutionYaml, getExecutionNodes, getExecutionLogs } from '@/services/workflowService'
import { useWorkflowStore } from '@/stores/workflowStore'
import type { ExecutionStatus, ExecutionNode, ExecutionLog } from '@/types/execution'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' | 'FATAL'

// 后台运行：不是本浏览器发起（CLI / 另一台设备 / 另一个标签页）的执行。
// runningExecutionId 只在本端 startRun 成功时写入，光靠它的话他端发起的执行在
// 画布里完全不可见——没有「执行中 #id」胶囊、没有暂停/终止入口，运行按钮还能再
// 点出一串并发执行（最需要「一键停卡」的场景恰恰看不到也停不下来）。
// 这里保存「按执行列表反查到的本流水线存活执行」，作为可观测的后台运行状态。
export interface ObservedRun {
  executionId: string
  workflowId: string | null
  status: 'running' | 'paused'
}

// 执行终态：落到这些状态即视为「不再运行」，后台运行状态必须清理（防幽灵胶囊）
const TERMINAL_STATUSES = new Set(['success', 'failed', 'cancelled'])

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
  // 后台运行（他端发起）：见 ObservedRun。null 表示本流水线没有存活执行
  observedRun: ObservedRun | null
  selectedExecutionId: string | null
  selectedExecution: ExecutionStatus | null
  // 选中执行的运行时快照 YAML（该执行的独立图定义，与流水线模板解耦）；
  // null 表示无快照或未加载，画布回退用模板渲染
  selectedExecutionYaml: string | null
  executionNodes: ExecutionNode[]
  executionLog: ExecutionLog[]
  logsTotal: number
  // 日志游标（服务端自增 id）：oldestLogId = 窗口内最旧的落库日志 id，
  // 「加载更早」用它作 before_id 游标；newestLogId = 已加载的最新 id，
  // 断线重连后用它作 after_id 只补缺口。null 表示还没从 DB 加载过日志
  //（实时 SSE 条目的 id 是画布生成的合成 id，不参与游标）。
  oldestLogId: number | null
  newestLogId: number | null
  // 服务端 has_more：还有更早的日志可加载。不再用「已加载条数 vs total」
  // 推算（实时追加会让差值失真）
  hasMoreOlder: boolean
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
  // 从执行列表反查该流水线是否有存活执行（running/paused），写入 observedRun。
  // 打开画布 / 切换流水线 / 窗口重新可见时调用；找不到即清空（不留幽灵胶囊）
  syncObservedRun: (workflowId?: string | number | null) => Promise<void>
  clearObservedRun: (executionId?: string) => void
  // 下拉懒加载下一页执行历史（到底自动触发，内部判重与并发保护）
  loadMoreExecutions: () => Promise<void>
  selectExecution: (id: string | null) => Promise<void>
  // SSE 断线重连后的状态对账：按执行 id 重拉执行详情（状态/metadata）、
  // 节点记录与日志缺口（after_id 游标），把断线期间丢的事件补回来
  resyncSelectedExecution: (executionId?: string) => Promise<void>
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
  // 回放态直接改实例：写回选中执行的快照 YAML 中某节点的 config.params。
  // 持久化由画布防抖调 continue {yaml, run:false} 完成，这里只管内存态。
  updateSnapshotNodeParams: (nodeId: string, params: Record<string, string>) => void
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

// 断线重连补缺口：单页大小与最多翻页数（缺口过大时剩下的仍可手工向上翻页）
const RESYNC_LOG_PAGE_SIZE = 500
const RESYNC_LOG_MAX_PAGES = 10

// 日志窗口重置：切执行/清空时日志、总数、省略计数与游标必须一起清，
// 否则新执行的翻页会带着上一执行的游标（串台/漏行）
const LOG_WINDOW_RESET = {
  executionLog: [] as ExecutionLog[],
  logsTotal: 0,
  droppedFromFront: 0,
  oldestLogId: null,
  newestLogId: null,
  hasMoreOlder: false,
}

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

// 后台运行反查的序号：并发/过期响应守卫（只让最后一次反查写回 state）
let observedRunSeq = 0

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
      // 去重：
      //  ① 落库先于发布（INSERT 后才 publish execution.log），初始化/翻页查询与
      //     SSE 推送存在自然重叠窗口——不去重会把同一条日志展示两遍；
      //  ② 断线重连的缺口补齐（after_id）与实时推送也会撞车。
      // DB 行用 id、SSE 条目用内容指纹（见 logDedupeKeys）。
      const seen = new Set<string>()
      for (const l of state.executionLog) for (const k of logDedupeKeys(l)) seen.add(k)
      const fresh = batch.filter((l) => {
        const keys = logDedupeKeys(l)
        if (keys.some((k) => seen.has(k))) return false
        keys.forEach((k) => seen.add(k))
        return true
      })
      const appended = state.executionLog.concat(fresh)
      // 环形窗口：正常长跑裁到 MAX_LIVE_LOGS；若用户手工加载过更早的分页，
      // 以「追加前的长度」为下限（封顶 MAX_RETAINED_LOGS），避免刚加载的历史
      // 被下一批实时日志裁掉；两种情况都保持「窗口 = 最新 N 条」的语义
      const keep = Math.min(Math.max(MAX_LIVE_LOGS, state.executionLog.length), MAX_RETAINED_LOGS)
      const overflow = appended.length - keep
      return {
        executionLog: overflow > 0 ? appended.slice(overflow) : appended,
        logsTotal: state.logsTotal + fresh.length,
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
  oldestLogId: null,
  newestLogId: null,
  hasMoreOlder: false,
  droppedFromFront: 0,
  observedRun: null,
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

  // 反查「本流水线是否有他端发起的存活执行」。
  // 执行列表默认按 created_at 倒序分页，长跑执行的创建时间可能很靠前（≠ 第一页），
  // 因此不能拉第一页再客户端过滤，而要按 status 精确查询（后端 status 过滤）。
  // running 比 paused 优先：有正在烧卡的执行时，胶囊应该指向它（可一键终止）
  syncObservedRun: async (workflowId) => {
    const wideId = workflowId === undefined || workflowId === null || workflowId === ''
      ? null
      : String(workflowId)
    if (!wideId) {
      set({ observedRun: null })
      return
    }
    // 本次反查序号：await 期间又切了流水线或又发起一次反查时，旧结果直接丢弃
    const seq = ++observedRunSeq
    try {
      const [runningResp, pausedResp] = await Promise.all([
        getExecutions({ workflow_id: Number(wideId), status: 'running', page: 1, page_size: 10 }),
        getExecutions({ workflow_id: Number(wideId), status: 'paused', page: 1, page_size: 10 }),
      ])
      if (seq !== observedRunSeq) return
      // status 由服务端过滤，这里再核一遍（列表接口若忽略过滤参数/返回缓存数据，
      // 不核对就会把已结束的执行当成「后台运行中」，留下停不掉的幽灵胶囊）
      const pick = (items: unknown[] | undefined, status: 'running' | 'paused') =>
        (items || [])
          .map(normalizeExecution)
          .filter((e) => e.status === status && String(e.workflowId || wideId) === wideId)
          .sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0))
          .map((e) => ({ executionId: e.id, workflowId: wideId, status }))[0]
      const found =
        pick(runningResp?.data?.items as unknown[] | undefined, 'running') ||
        pick(pausedResp?.data?.items as unknown[] | undefined, 'paused')
      // 本端已在跑的同一个执行不需要「后台」身份
      const local = get().runningExecutionId
      set({ observedRun: found && found.executionId !== local ? found : null })
    } catch (error) {
      if (seq === observedRunSeq) set({ observedRun: null })
      console.error('Failed to observe running executions', error)
    }
  },

  clearObservedRun: (executionId) => {
    const cur = get().observedRun
    if (!cur) return
    if (executionId && cur.executionId !== executionId) return
    set({ observedRun: null })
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
      ...(switching ? LOG_WINDOW_RESET : null),
    })
    if (!id) {
      set({ executionNodes: [], ...LOG_WINDOW_RESET, loadingSelected: false })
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
        const items = resp.data.items || []
        const logs = items.map(normalizeLog).reverse()
        const ids = items.map((it) => toLogCursorId(it.id))
        // 重新载入尾页 = 日志窗口重建，省略计数与游标随之重置
        set({
          executionLog: logs,
          logsTotal: resp.data.total,
          droppedFromFront: 0,
          loadingLogs: false,
          oldestLogId: minCursorId(ids),
          newestLogId: maxCursorId(ids),
          // has_more 由服务端给（满页时它额外探了一条）；旧服务端无此字段时回退条数比较
          hasMoreOlder: resp.data.has_more ?? logs.length < resp.data.total,
        })
      }
    } catch (error) {
      set({ loadingLogs: false })
      console.error('Failed to load latest logs', error)
    }
  },

  // 懒加载更旧的日志：用 before_id 游标（窗口内最旧的落库日志 id）向更早一页，
  // 取回后 prepend 到头部。
  // 不用 offset：运行中执行会实时追加日志，offset=已加载条数 不是稳定游标，
  // 翻页窗口会漂移（重复行/漏行）。游标是自增 id，追加多少都不影响。
  loadOlderLogs: async () => {
    const {
      selectedExecutionId,
      executionLog,
      logsTotal,
      loadingOlder,
      loadingLogs,
      logFilter,
      oldestLogId,
      hasMoreOlder,
    } = get()
    if (!selectedExecutionId || loadingOlder || loadingLogs) return
    // 服务端 has_more=false 即到底；无游标（从未从 DB 加载成功）时退回旧口径
    //（已加载条数 < total），避免彻底无法翻页
    const legacyHasMore = oldestLogId == null && executionLog.length < logsTotal
    if (!hasMoreOlder && !legacyHasMore) return
    set({ loadingOlder: true })
    try {
      const resp = await getExecutionLogs(selectedExecutionId, {
        node_id: logFilter.nodeFilter || undefined,
        search: logFilter.searchQuery || undefined,
        order: 'desc',
        limit: LOG_PAGE_SIZE,
        ...(oldestLogId != null ? { before_id: oldestLogId } : { offset: executionLog.length }),
      })
      // 过期守卫：翻页加载期间用户改选了其他执行，丢弃——否则 A 的旧日志
      // 会被 prepend 进 B 的日志列表
      if (get().selectedExecutionId !== selectedExecutionId) {
        set({ loadingOlder: false })
        return
      }
      if (resp.code === 200 && resp.data) {
        const items = resp.data.items || []
        const older = items.map(normalizeLog).reverse()
        const ids = items.map((it) => toLogCursorId(it.id))
        set((state) => {
          // 去重：游标翻页理论上不重叠，但旧服务端/过滤条件变化时可能重叠，
          // 按 id+内容指纹去重，避免界面上出现重复行
          const seen = new Set<string>()
          for (const l of state.executionLog) for (const k of logDedupeKeys(l)) seen.add(k)
          const fresh = older.filter((l) => {
            const keys = logDedupeKeys(l)
            if (keys.some((k) => seen.has(k))) return false
            keys.forEach((k) => seen.add(k))
            return true
          })
          return {
            executionLog: [...fresh, ...state.executionLog],
            logsTotal: resp.data!.total,
            loadingOlder: false,
            oldestLogId: minCursorId([state.oldestLogId, minCursorId(ids)]),
            hasMoreOlder: resp.data!.has_more ?? items.length >= LOG_PAGE_SIZE,
          }
        })
      } else {
        set({ loadingOlder: false })
      }
    } catch (error) {
      set({ loadingOlder: false })
      console.error('Failed to load older logs', error)
    }
  },

  // SSE 断线重连后的状态对账（data §3.4 缺口 c）：
  // 断线期间的 execution_completed / node_complete / execution.log 不会补发，
  // 只重拉工作流定义会留下「执行早已结束、页面还显示运行中」「日志缺一段」。
  //  ① 执行详情：状态/metadata/错误收敛；已到终态且是本端运行时收尾运行态；
  //  ② 节点记录：重拉并播种画布状态（失败原因徽章 / 节点灯不再停在 running）；
  //  ③ 日志：用 after_id 游标只拉缺口（可能多页），按 id/指纹去重；
  //     没有游标（从未加载过）则退回「重载尾页」。
  // 全程有过期守卫：对账期间用户切走了执行，迟到的结果一律丢弃。
  resyncSelectedExecution: async (executionId) => {
    const id = executionId || get().selectedExecutionId
    if (!id) return

    // ① 执行详情
    try {
      const execResp = await getExecution(id)
      if (get().selectedExecutionId === id && execResp.code === 200 && execResp.data) {
        const normalized = normalizeExecution(execResp.data)
        set({ selectedExecution: normalized })
        get().updateExecutionStatus(id, normalized.status)
        // 断线期间已到终态：本端运行标记必须收尾（否则运行按钮/胶囊永久锁定）
        if (TERMINAL_STATUSES.has(normalized.status) && get().runningExecutionId === id) {
          get().stopExecution()
        }
      }
    } catch (error) {
      console.error('Failed to resync execution state', error)
    }
    if (get().selectedExecutionId !== id) return

    // ② 节点记录 + 画布状态播种（与 executionSelection.syncCanvasStatusesFromExecutionNodes
    //    同口径；此处是 store 侧实现，重连时无需画布参与）
    try {
      await get().loadExecutionNodes(id)
      if (get().selectedExecutionId !== id) return
      const statuses: Record<string, string> = {}
      const completedAt: Record<string, number> = {}
      for (const n of get().executionNodes) {
        statuses[n.nodeId] = n.status
        if (n.completedAt) completedAt[n.nodeId] = n.completedAt.getTime()
      }
      useWorkflowStore.getState().setNodeStatuses(statuses, { completedAt })
    } catch (error) {
      console.error('Failed to resync execution nodes', error)
    }
    if (get().selectedExecutionId !== id) return

    // ③ 日志缺口
    const state = get()
    let cursor = state.newestLogId
    if (cursor == null) {
      // 从未从 DB 加载过（或旧响应无 id）：重载尾页作为基准
      await get().loadLatestLogs(id)
      return
    }
    const { node_id, search } = {
      node_id: state.logFilter.nodeFilter || undefined,
      search: state.logFilter.searchQuery || undefined,
    }
    for (let page = 0; page < RESYNC_LOG_MAX_PAGES; page++) {
      let resp
      try {
        resp = await getExecutionLogs(id, {
          node_id,
          search,
          order: 'asc',
          limit: RESYNC_LOG_PAGE_SIZE,
          after_id: cursor,
        })
      } catch (error) {
        console.error('Failed to resync execution logs', error)
        return
      }
      if (get().selectedExecutionId !== id) return
      if (!(resp.code === 200 && resp.data)) return

      const items = resp.data.items || []
      const ids = items.map((it) => toLogCursorId(it.id))
      const nextCursor = maxCursorId(ids)
      if (items.length > 0) {
        const batch = items.map(normalizeLog)
        set((s) => {
          const seen = new Set<string>()
          for (const l of s.executionLog) for (const k of logDedupeKeys(l)) seen.add(k)
          const fresh = batch.filter((l) => {
            const keys = logDedupeKeys(l)
            if (keys.some((k) => seen.has(k))) return false
            keys.forEach((k) => seen.add(k))
            return true
          })
          if (fresh.length === 0) {
            return { logsTotal: resp.data!.total, newestLogId: maxCursorId([s.newestLogId, nextCursor]) }
          }
          const appended = s.executionLog.concat(fresh)
          // 与实时追加共用同一条环形窗口规则，避免补缺口把内存撞爆
          const keep = Math.min(Math.max(MAX_LIVE_LOGS, s.executionLog.length), MAX_RETAINED_LOGS)
          const overflow = appended.length - keep
          return {
            executionLog: overflow > 0 ? appended.slice(overflow) : appended,
            logsTotal: resp.data!.total,
            droppedFromFront: s.droppedFromFront + Math.max(0, overflow),
            newestLogId: maxCursorId([s.newestLogId, nextCursor]),
            oldestLogId: s.oldestLogId ?? minCursorId(ids),
          }
        })
      } else {
        set({ logsTotal: resp.data.total })
      }
      if (nextCursor == null || nextCursor === cursor) break
      cursor = nextCursor
      if (!resp.data.has_more) break
    }
  },

  startExecution: (id, workflowId) => {
    flushRealtimeLogs()
    set((state) => ({
      isExecuting: true,
      runningExecutionId: id,
      runningWorkflowId: workflowId ? String(workflowId) : null,
      // 本端已接管运行态：后台反查状态让位给 runningExecutionId（否则同一次执行
      // 会同时被当成「本端运行」和「后台运行」，胶囊/按钮各显示一份）
      observedRun: null,
      selectedExecutionId: id,
      ...LOG_WINDOW_RESET,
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

  // 回放态直接改实例：写回选中执行的快照 YAML（仅内存态，持久化由画布防抖完成）。
  // 与 workflowStore.updateNodeParams 同逻辑，只是目标换成 selectedExecutionYaml。
  updateSnapshotNodeParams: (nodeId, params) => {
    set((state) => {
      const snapshotYaml = state.selectedExecutionYaml
      if (!snapshotYaml) return state
      try {
        const doc = yaml.load(snapshotYaml) as Record<string, unknown> | undefined
        if (!doc || typeof doc !== 'object') return state
        const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
        const nodeDef = nodes?.[nodeId] as Record<string, unknown> | undefined
        if (!nodeDef || typeof nodeDef !== 'object') return state
        const config = { ...((nodeDef.config as Record<string, unknown>) ?? {}) }
        if (Object.keys(params).length > 0) {
          config.params = params
        } else {
          delete config.params
        }
        nodeDef.config = config
        const newYaml = yaml.dump(doc, { lineWidth: -1, noRefs: true })
        return { selectedExecutionYaml: newYaml }
      } catch {
        return state
      }
    })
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
      // 后台运行状态跟着状态事件走：终态清理（不留幽灵胶囊），
      // 暂停/恢复同步成可观测状态（否则会对着已暂停的执行显示「暂停」按钮）
      let observedRun = state.observedRun
      if (observedRun?.executionId === executionId) {
        if (TERMINAL_STATUSES.has(status)) {
          observedRun = null
        } else if (status === 'running' || status === 'paused') {
          observedRun = { ...observedRun, status }
        }
      }
      return { executions, selectedExecution, observedRun }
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
    set({ ...LOG_WINDOW_RESET })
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

/**
 * 当前「可观测的运行中执行」（胶囊 / 暂停·终止按钮 / 运行按钮锁定的唯一依据）。
 *
 * 优先级：本端发起的运行（runningExecutionId）> 后台反查到的执行（observedRun）。
 * 两者都要叠加流水线归属：A 流水线在跑时打开 B 画布，B 不应显示任何运行入口
 *（归属未知（null）只认本端那条，视为「当前画布」以向后兼容）。
 */
export function selectActiveRun(
  state: Pick<ExecutionState, 'runningExecutionId' | 'runningWorkflowId' | 'observedRun'>,
  workflowId?: string | number | null,
): { id: string; status: string; local: boolean } | null {
  const wfId =
    workflowId === undefined || workflowId === null || workflowId === '' ? null : String(workflowId)
  const ownWorkflow = (owner: string | null | undefined) =>
    !owner || !wfId || String(owner) === wfId

  const { runningExecutionId, runningWorkflowId, observedRun } = state
  if (runningExecutionId && ownWorkflow(runningWorkflowId)) {
    return { id: runningExecutionId, status: 'running', local: true }
  }
  if (observedRun && ownWorkflow(observedRun.workflowId)) {
    return { id: observedRun.executionId, status: observedRun.status, local: false }
  }
  return null
}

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

// 落库日志的 id 是自增主键（数字）；实时 SSE 条目的 id 是画布生成的合成串
//（`${Date.now()}-随机`），不能当游标用。这里统一成 number | null。
const DB_LOG_ID_PATTERN = /^\d+$/

function toLogCursorId(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null
  if (typeof raw === 'string' && DB_LOG_ID_PATTERN.test(raw)) return Number(raw)
  return null
}

function minCursorId(ids: Array<number | null>): number | null {
  let out: number | null = null
  for (const id of ids) if (id != null && (out == null || id < out)) out = id
  return out
}

function maxCursorId(ids: Array<number | null>): number | null {
  let out: number | null = null
  for (const id of ids) if (id != null && (out == null || id > out)) out = id
  return out
}

/**
 * 日志去重键。
 *
 * DB 日志用自增 id（唯一稳定）；实时 SSE 条目在画布侧生成的 id 无法与 DB 行
 * 对应，只能用「执行+时间戳+节点+级别+内容」指纹。两种键都参与比较：
 * 同一条日志先经 SSE 到达、又出现在 DB 查询结果里时才能被认出来（重连补缺口
 * 与向上翻页都会碰到这种重叠）。
 * 极端情况下同毫秒的同内容多条日志会被当成重复——对日志展示可接受（与报告
 * 建议的「按 id/timestamp 去重」一致）。
 */
function logDedupeKeys(log: ExecutionLog): string[] {
  const keys: string[] = []
  const id = toLogCursorId(log.id)
  if (id != null) keys.push(`id:${id}`)
  keys.push(
    `fp:${log.executionId}|${log.timestamp.getTime()}|${log.nodeId || ''}|${log.level}|${log.message}`,
  )
  return keys
}

function normalizeLog(item: unknown): ExecutionLog {
  const l = item as Record<string, unknown>
  return {
    id: String(l.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`),
    executionId: Number(l.execution_id ?? l.executionId ?? 0),
    // 兼容两种来源：DB/HTTP 返回 snake_case，实时 SSE 条目由画布构造成 camelCase
    //（漏掉 camelCase 回退会让实时日志丢 nodeId，进而无法与 DB 行做内容指纹去重）
    nodeId: l.node_id ? String(l.node_id) : l.nodeId ? String(l.nodeId) : undefined,
    nodeName: String(l.node_name ?? l.nodeName ?? l.node_id ?? l.nodeId ?? 'system'),
    stepName: l.step_name ? String(l.step_name) : l.stepName ? String(l.stepName) : undefined,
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
