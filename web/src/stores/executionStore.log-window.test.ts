// 日志环形窗口（P0）与「切执行清日志」（P1）的回归测试。
// 语义约定：executionLog 只保留最近 MAX_LIVE_LOGS 条，被裁掉的条数必须记进
// droppedFromFront（UI 据此显示「已省略 N 条」，不允许静默丢日志）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))

import {
  useExecutionStore,
  MAX_LIVE_LOGS,
  MAX_BUFFERED_LOGS,
  MAX_RETAINED_LOGS,
} from '@/stores/executionStore'
import type { ExecutionLog } from '@/types/execution'

function makeLog(i: number): ExecutionLog {
  return {
    id: `l${i}`,
    executionId: 1,
    nodeName: 'node',
    level: 'INFO',
    message: `m${i}`,
    timestamp: new Date(1_700_000_000_000 + i),
  }
}

function pushLogs(count: number, from = 0) {
  const append = useExecutionStore.getState().appendRealtimeLog
  for (let i = from; i < from + count; i++) append(makeLog(i))
}

function resetStore() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    liveLogGapExecutionId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    selectedExecutionYaml: null,
    executionNodes: [],
    executionLog: [],
    logsTotal: 0,
    droppedFromFront: 0,
    loadingNodes: false,
    loadingLogs: false,
    loadingOlder: false,
  })
}

describe('executionStore 实时日志环形窗口', () => {
  beforeEach(() => {
    // 冲掉上一用例可能遗留的实时缓冲与定时器（flushRealtimeLogs 会清 timer）
    useExecutionStore.getState().clearLogs()
    resetStore()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('超过上限后裁剪到最近 MAX_LIVE_LOGS 条，并把丢弃数量记进 droppedFromFront', () => {
    vi.useFakeTimers()
    const accepted = MAX_LIVE_LOGS + 500
    pushLogs(accepted)
    vi.advanceTimersByTime(300)

    const state = useExecutionStore.getState()
    expect(state.executionLog).toHaveLength(MAX_LIVE_LOGS)
    expect(state.droppedFromFront).toBe(500)
    // logsTotal 仍表示「已收到的日志总数」（决定是否还有更早的分页可加载）
    expect(state.logsTotal).toBe(accepted)
    // 保留的是最新的一批（窗口 = 尾部），首条应为第 500 条
    expect(state.executionLog[0].message).toBe('m500')
    expect(state.executionLog[state.executionLog.length - 1].message).toBe(`m${accepted - 1}`)
  })

  it('持续追加时窗口不再增长（O(n²) 追加退化为定长窗口）', () => {
    vi.useFakeTimers()
    pushLogs(MAX_LIVE_LOGS)
    vi.advanceTimersByTime(300)
    expect(useExecutionStore.getState().executionLog).toHaveLength(MAX_LIVE_LOGS)

    // 再分 5 批各追加 400 条
    for (let batch = 0; batch < 5; batch++) {
      pushLogs(400, MAX_LIVE_LOGS + batch * 400)
      vi.advanceTimersByTime(300)
      expect(useExecutionStore.getState().executionLog).toHaveLength(MAX_LIVE_LOGS)
    }
    const state = useExecutionStore.getState()
    expect(state.droppedFromFront).toBe(5 * 400)
    expect(state.logsTotal).toBe(MAX_LIVE_LOGS + 5 * 400)
  })

  it('实时缓冲区自身有上限，溢出部分丢弃并计入 droppedFromFront', () => {
    vi.useFakeTimers()
    const pushed = MAX_BUFFERED_LOGS + 120
    pushLogs(pushed)
    vi.advanceTimersByTime(300)

    const state = useExecutionStore.getState()
    expect(state.logsTotal).toBe(MAX_BUFFERED_LOGS)
    expect(state.executionLog).toHaveLength(MAX_LIVE_LOGS)
    // 缓冲区溢出 120 + 窗口裁剪 (MAX_BUFFERED_LOGS - MAX_LIVE_LOGS)
    expect(state.droppedFromFront).toBe(120 + MAX_BUFFERED_LOGS - MAX_LIVE_LOGS)
  })

  it('手工加载过更早分页后，实时裁剪不会立刻吃掉这些历史（受 MAX_RETAINED_LOGS 封顶）', () => {
    vi.useFakeTimers()
    // 模拟「用户已翻页加载了额外的历史」：窗口长度超过 MAX_LIVE_LOGS
    const loaded = MAX_LIVE_LOGS + 300
    useExecutionStore.setState({
      executionLog: Array.from({ length: loaded }, (_, i) => makeLog(i)),
      logsTotal: loaded,
    })

    pushLogs(200, loaded)
    vi.advanceTimersByTime(300)

    const state = useExecutionStore.getState()
    // 保留深度维持 MIN(MAX_RETAINED_LOGS, 追加前长度)：仍看得见刚加载的历史
    expect(state.executionLog.length).toBe(loaded)
    expect(state.droppedFromFront).toBe(200)
    expect(state.executionLog[state.executionLog.length - 1].message).toBe(`m${loaded + 199}`)
    expect(state.executionLog.length).toBeLessThanOrEqual(MAX_RETAINED_LOGS)
  })

  it('重新载入尾页（loadLatestLogs）会重置省略计数', async () => {
    useExecutionStore.setState({
      selectedExecutionId: '201',
      executionLog: [makeLog(1)],
      logsTotal: 100,
      droppedFromFront: 42,
    })
    await useExecutionStore.getState().loadLatestLogs('201')
    expect(useExecutionStore.getState().droppedFromFront).toBe(0)
  })
})

describe('executionStore 切执行清日志（不串台）', () => {
  beforeEach(() => {
    useExecutionStore.getState().clearLogs()
    resetStore()
  })

  it('切到运行中的执行时清空上一执行的日志与省略计数', async () => {
    useExecutionStore.setState({
      isExecuting: true,
      runningExecutionId: '202',
      liveLogGapExecutionId: null,
      selectedExecutionId: '201',
      executionLog: [makeLog(1), makeLog(2)],
      logsTotal: 900,
      droppedFromFront: 12,
    })

    const p = useExecutionStore.getState().selectExecution('202')
    // 清空是同步落地：live 分支不会从 DB 重载覆盖，异步 flush 也不会把旧日志写回
    expect(useExecutionStore.getState().executionLog).toEqual([])
    expect(useExecutionStore.getState().logsTotal).toBe(0)
    expect(useExecutionStore.getState().droppedFromFront).toBe(0)

    await p
    expect(useExecutionStore.getState().executionLog).toEqual([])
    expect(useExecutionStore.getState().droppedFromFront).toBe(0)
  })

  it('切到历史执行时同样先清空，再由尾页重载填充', async () => {
    useExecutionStore.setState({
      selectedExecutionId: '201',
      executionLog: [makeLog(1)],
      logsTotal: 10,
      droppedFromFront: 3,
    })

    const p = useExecutionStore.getState().selectExecution('202')
    expect(useExecutionStore.getState().executionLog).toEqual([])
    expect(useExecutionStore.getState().droppedFromFront).toBe(0)
    await p
    // mock 的 getExecutionLogs 返回空尾页，说明重载路径确实接管了视图
    expect(useExecutionStore.getState().executionLog).toEqual([])
  })

  it('重复选中同一个执行不会清空已累积的实时日志', async () => {
    useExecutionStore.setState({
      isExecuting: true,
      runningExecutionId: '202',
      liveLogGapExecutionId: null,
      selectedExecutionId: '202',
      executionLog: [makeLog(1)],
      logsTotal: 1,
    })

    await useExecutionStore.getState().selectExecution('202')
    expect(useExecutionStore.getState().executionLog.map((l) => l.message)).toEqual(['m1'])
  })

  it('取消选中（null）清空日志与计数', async () => {
    useExecutionStore.setState({
      selectedExecutionId: '201',
      executionLog: [makeLog(1)],
      logsTotal: 5,
      droppedFromFront: 7,
    })
    await useExecutionStore.getState().selectExecution(null)
    expect(useExecutionStore.getState().executionLog).toEqual([])
    expect(useExecutionStore.getState().logsTotal).toBe(0)
    expect(useExecutionStore.getState().droppedFromFront).toBe(0)
  })
})
