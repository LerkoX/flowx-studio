// 日志游标分页（before_id）回归测试。
//
// 背景：原先「加载更早日志」用 offset = 已加载条数，而运行中的执行会实时追加日志，
// offset 不是稳定游标——翻页窗口会漂移（重复行/漏行）。改为按自增 id 的游标后，
// 游标不随实时追加变化，页间不重叠；服务端 has_more 决定是否还有更早的日志。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getExecutionLogs = vi.fn()

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: (...args: unknown[]) => getExecutionLogs(...args),
}))

import { useExecutionStore } from '@/stores/executionStore'
import type { ExecutionLog } from '@/types/execution'

function dbLog(id: number, message = `line-${id}`) {
  return {
    id,
    execution_id: 201,
    node_id: 'Node',
    node_name: 'Node',
    level: 'info',
    message,
    output: '',
    timestamp: new Date(1_700_000_000_000 + id).toISOString(),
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
    logFilter: { levels: ['INFO', 'WARN', 'ERROR', 'DEBUG'], searchQuery: '', nodeFilter: null, autoScroll: true },
  })
}

describe('executionStore 日志游标分页', () => {
  beforeEach(() => {
    getExecutionLogs.mockReset()
    resetStore()
    useExecutionStore.setState({ selectedExecutionId: '201' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('尾页加载后记录 oldest/newest 游标与 has_more', async () => {
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: {
        // desc 序返回最后 3 条
        items: [dbLog(13), dbLog(12), dbLog(11)],
        total: 13,
        limit: 3,
        offset: 0,
        has_more: true,
      },
    })

    await useExecutionStore.getState().loadLatestLogs('201')

    const state = useExecutionStore.getState()
    // 展示序（时间正序）
    expect(state.executionLog.map((l) => l.message)).toEqual(['line-11', 'line-12', 'line-13'])
    expect(state.oldestLogId).toBe(11)
    expect(state.newestLogId).toBe(13)
    expect(state.hasMoreOlder).toBe(true)
    expect(getExecutionLogs).toHaveBeenCalledWith(
      '201',
      expect.objectContaining({ order: 'desc', limit: 300, offset: 0 }),
    )
  })

  it('加载更早一页用 before_id 游标（不是 offset），且实时追加不改变游标', async () => {
    vi.useFakeTimers()
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(7), dbLog(6)], total: 7, limit: 300, offset: 0, has_more: true },
    })
    await useExecutionStore.getState().loadLatestLogs('201')

    // 运行中的执行又实时追加了 2 条（画布侧生成的合成 id）
    const append = useExecutionStore.getState().appendRealtimeLog
    append({
      id: '1700000000000-abc',
      executionId: 201,
      nodeId: 'Node',
      nodeName: 'Node',
      level: 'INFO',
      message: 'live-1',
      timestamp: new Date(1_700_000_010_000),
    } satisfies ExecutionLog)
    vi.advanceTimersByTime(300)

    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(2), dbLog(1)], total: 7, limit: 300, offset: 0, has_more: false },
    })
    await useExecutionStore.getState().loadOlderLogs()

    // 关键断言：请求带的是 before_id = 窗口内最旧落库日志 id（6），而不是 offset=条数
    expect(getExecutionLogs).toHaveBeenLastCalledWith(
      '201',
      expect.objectContaining({ order: 'desc', before_id: 6 }),
    )
    const lastCallArgs = getExecutionLogs.mock.calls.at(-1)![1] as Record<string, unknown>
    expect(lastCallArgs.offset).toBeUndefined()

    const state = useExecutionStore.getState()
    expect(state.executionLog.map((l) => l.message)).toEqual([
      'line-1',
      'line-2',
      'line-6',
      'line-7',
      'live-1',
    ])
    expect(state.oldestLogId).toBe(1)
    // has_more=false 之后不再请求（服务端已明确没有更早的）
    expect(state.hasMoreOlder).toBe(false)
    getExecutionLogs.mockClear()
    await useExecutionStore.getState().loadOlderLogs()
    expect(getExecutionLogs).not.toHaveBeenCalled()
  })

  it('翻页结果与窗口重叠时按 id 去重（不出现重复行）', async () => {
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(4), dbLog(3)], total: 4, limit: 300, offset: 0, has_more: true },
    })
    await useExecutionStore.getState().loadLatestLogs('201')

    // 服务端多返回了已存在的一条（重叠场景）
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(4), dbLog(3), dbLog(2), dbLog(1)], total: 4, limit: 300, offset: 0, has_more: false },
    })
    await useExecutionStore.getState().loadOlderLogs()

    const messages = useExecutionStore.getState().executionLog.map((l) => l.message)
    expect(messages).toEqual(['line-1', 'line-2', 'line-3', 'line-4'])
  })

  it('切执行时游标与日志一起清零（不会带着上一执行的游标翻页）', async () => {
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(9)], total: 1, limit: 300, offset: 0, has_more: true },
    })
    await useExecutionStore.getState().loadLatestLogs('201')
    expect(useExecutionStore.getState().oldestLogId).toBe(9)

    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [], total: 0, limit: 300, offset: 0, has_more: false },
    })
    await useExecutionStore.getState().selectExecution('202')

    const state = useExecutionStore.getState()
    expect(state.oldestLogId).toBeNull()
    expect(state.newestLogId).toBeNull()
    expect(state.hasMoreOlder).toBe(false)
  })

  it('旧服务端（无 has_more 字段）回退为条数比较', async () => {
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: { items: [dbLog(11), dbLog(10)], total: 5, limit: 2, offset: 0 },
    })
    await useExecutionStore.getState().loadLatestLogs('201')
    expect(useExecutionStore.getState().hasMoreOlder).toBe(true)
  })
})
