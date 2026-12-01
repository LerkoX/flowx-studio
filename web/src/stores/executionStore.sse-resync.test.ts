// SSE 断线重连后的执行状态对账（data §3.4 缺口 c）。
//
// 断线期间的事件（execution.log / node_complete / execution_completed）不会补发。
// 重连后 store 必须：① 按执行 id 重拉执行详情收敛状态；② 重拉节点记录并播种画布；
// ③ 用 after_id 游标补齐日志缺口（按 id/指纹去重，不重复不丢行）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getExecution = vi.fn()
const getExecutionLogs = vi.fn()
const getExecutionNodes = vi.fn()

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: (...args: unknown[]) => getExecution(...args),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false } })),
  getExecutionNodes: (...args: unknown[]) => getExecutionNodes(...args),
  getExecutionLogs: (...args: unknown[]) => getExecutionLogs(...args),
}))

import { useExecutionStore } from '@/stores/executionStore'
import { useWorkflowStore } from '@/stores/workflowStore'

function dbLog(id: number) {
  return {
    id,
    execution_id: 201,
    node_id: 'Node',
    node_name: 'Node',
    level: 'info',
    message: `line-${id}`,
    output: '',
    timestamp: new Date(1_700_000_000_000 + id).toISOString(),
  }
}

function executionRow(status: string) {
  return {
    id: 201,
    workflow_id: 7,
    status,
    trigger: 'manual',
    started_at: new Date(1_700_000_000_000).toISOString(),
    created_at: new Date(1_700_000_000_000).toISOString(),
    duration_ms: 1234,
  }
}

function resetStore() {
  useExecutionStore.getState().clearLogs()
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    liveLogGapExecutionId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    selectedExecutionYaml: null,
    executionNodes: [],
    loadingNodes: false,
    loadingLogs: false,
    loadingOlder: false,
    executions: [],
    logFilter: { levels: ['INFO', 'WARN', 'ERROR', 'DEBUG'], searchQuery: '', nodeFilter: null, autoScroll: true },
  })
  useWorkflowStore.getState().setNodeStatuses({})
}

describe('executionStore 断线重连对账', () => {
  beforeEach(() => {
    getExecution.mockReset()
    getExecutionLogs.mockReset()
    getExecutionNodes.mockReset()
    resetStore()
  })

  it('用 after_id 游标只补缺口（不重复已加载的日志）', async () => {
    useExecutionStore.setState({ selectedExecutionId: '201' })
    // 断线前窗口里已有 1..3（尾页）
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(3), dbLog(2), dbLog(1)], total: 3, limit: 300, offset: 0, has_more: false },
    })
    await useExecutionStore.getState().loadLatestLogs('201')

    getExecution.mockResolvedValueOnce({ code: 200, data: executionRow('running') })
    getExecutionNodes.mockResolvedValueOnce({ code: 200, data: [] })
    // 断线期间新增了 4..6
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(4), dbLog(5), dbLog(6)], total: 6, limit: 500, offset: 0, has_more: false },
    })

    await useExecutionStore.getState().resyncSelectedExecution('201')

    expect(getExecutionLogs).toHaveBeenLastCalledWith(
      '201',
      expect.objectContaining({ order: 'asc', after_id: 3, limit: 500 }),
    )
    const state = useExecutionStore.getState()
    expect(state.executionLog.map((l) => l.message)).toEqual([
      'line-1',
      'line-2',
      'line-3',
      'line-4',
      'line-5',
      'line-6',
    ])
    expect(state.newestLogId).toBe(6)
    expect(state.logsTotal).toBe(6)
  })

  it('断线期间执行已结束：状态收敛为终态并收尾本端运行标记', async () => {
    useExecutionStore.setState({
      selectedExecutionId: '201',
      isExecuting: true,
      runningExecutionId: '201',
      runningWorkflowId: '7',
      executions: [
        {
          id: '201',
          workflowId: '7',
          status: 'running',
          trigger: 'manual',
          createdAt: new Date(1_700_000_000_000),
        },
      ],
    })
    getExecution.mockResolvedValueOnce({ code: 200, data: executionRow('failed') })
    getExecutionNodes.mockResolvedValueOnce({
      code: 200,
      data: [
        { id: 1, execution_id: 201, node_id: 'A', status: 'success' },
        { id: 2, execution_id: 201, node_id: 'B', status: 'failed', error: 'boom' },
      ],
    })
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [], total: 0, limit: 500, offset: 0, has_more: false },
    })

    await useExecutionStore.getState().resyncSelectedExecution('201')

    const state = useExecutionStore.getState()
    expect(state.selectedExecution?.status).toBe('failed')
    expect(state.isExecuting).toBe(false)
    expect(state.runningExecutionId).toBeNull()
    expect(state.executions[0].status).toBe('failed')
    // 节点状态播种：画布不会再停在 running 的灯上
    expect(useWorkflowStore.getState().nodeStatuses).toEqual({ A: 'success', B: 'failed' })
  })

  it('从未加载过日志（无游标）时退回重载尾页', async () => {
    useExecutionStore.setState({ selectedExecutionId: '201' })
    getExecution.mockResolvedValueOnce({ code: 200, data: executionRow('running') })
    getExecutionNodes.mockResolvedValueOnce({ code: 200, data: [] })
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(9), dbLog(8)], total: 2, limit: 300, offset: 0, has_more: false },
    })

    await useExecutionStore.getState().resyncSelectedExecution('201')

    expect(getExecutionLogs).toHaveBeenCalledWith(
      '201',
      expect.objectContaining({ order: 'desc', offset: 0 }),
    )
    expect(useExecutionStore.getState().executionLog.map((l) => l.message)).toEqual([
      'line-8',
      'line-9',
    ])
    expect(useExecutionStore.getState().newestLogId).toBe(9)
  })

  it('实时 SSE 已到达的日志不会被缺口补齐重复追加（指纹去重）', async () => {
    useExecutionStore.setState({ selectedExecutionId: '201' })
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(3), dbLog(2)], total: 2, limit: 300, offset: 0, has_more: false },
    })
    await useExecutionStore.getState().loadLatestLogs('201')

    // 断线前最后一条经 SSE 到达（画布侧合成 id，与 DB 行 id 不同）
    const timestamp = new Date(1_700_000_000_000 + 3)
    useExecutionStore.getState().appendRealtimeLog({
      id: '1700000000003-xyz',
      executionId: 201,
      nodeId: 'Node',
      nodeName: 'Node',
      level: 'INFO',
      message: 'line-3',
      timestamp,
    })
    await new Promise((r) => setTimeout(r, 250))

    getExecution.mockResolvedValueOnce({ code: 200, data: executionRow('running') })
    getExecutionNodes.mockResolvedValueOnce({ code: 200, data: [] })
    // 补缺口时服务端把同一条（id=3）也返回了
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(3), dbLog(4)], total: 4, limit: 500, offset: 0, has_more: false },
    })

    await useExecutionStore.getState().resyncSelectedExecution('201')

    const messages = useExecutionStore.getState().executionLog.map((l) => l.message)
    // line-3 只出现一次（SSE 那条保留，DB 那条按指纹判重丢弃）
    expect(messages.filter((m) => m === 'line-3')).toHaveLength(1)
    expect(messages).toContain('line-4')
  })

  it('无选中执行时是空操作（不触发任何请求）', async () => {
    await useExecutionStore.getState().resyncSelectedExecution()
    expect(getExecution).not.toHaveBeenCalled()
    expect(getExecutionLogs).not.toHaveBeenCalled()
  })
})
