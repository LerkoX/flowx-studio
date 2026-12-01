// @ts-nocheck — 回归：后台运行（他端发起）的可观测状态。
//
// 事故现场（E2E）：`runningExecutionId` 只在本浏览器 startRun 成功时写入，
// 于是 CLI / 另一台设备发起的执行在画布里完全不可见——「执行中 #id」胶囊、
// 暂停/终止按钮都不出现，运行按钮还能再点出一串并发执行。
// 修法：打开画布 / 切换流水线时按执行列表（status=running/paused）反查，
// 结果放进 observedRun；执行结束/取消必须清理，不能留幽灵胶囊。
import { describe, it, expect, vi, beforeEach } from 'vitest'

// 可编程的「服务端」执行列表：按 status 过滤返回
let serverItems = []
vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async (params) => {
    const items = serverItems.filter((e) => !params?.status || e.status === params.status)
    return { code: 200, data: { items, total: items.length, page: 1, pageSize: 50 } }
  }),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))

import { useExecutionStore, selectActiveRun } from '@/stores/executionStore'

function exec(id, status, workflowId = 113, createdAt = '2026-12-01T10:00:00Z') {
  return { id, workflow_id: workflowId, status, trigger: 'cli', created_at: createdAt }
}

function reset() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    observedRun: null,
    selectedExecutionId: null,
    selectedExecution: null,
    executions: [],
  })
}

describe('executionStore.syncObservedRun：把「他端运行中」变成可观测状态', () => {
  beforeEach(() => {
    serverItems = []
    reset()
  })

  it('本流水线有 running 执行 → 写入 observedRun（胶囊/暂停/终止的依据）', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    const state = useExecutionStore.getState()
    expect(state.observedRun).toEqual({
      executionId: '2160',
      workflowId: '113',
      status: 'running',
    })
    expect(selectActiveRun(state, '113')).toEqual({ id: '2160', status: 'running', local: false })
  })

  it('只有 paused 执行时也用 paused 标记（按钮应显示「恢复」）', async () => {
    serverItems = [exec(2161, 'paused')]
    await useExecutionStore.getState().syncObservedRun(113)
    expect(useExecutionStore.getState().observedRun).toMatchObject({
      executionId: '2161',
      status: 'paused',
    })
    expect(selectActiveRun(useExecutionStore.getState(), 113)).toMatchObject({ status: 'paused' })
  })

  it('running 与 paused 同时存在时优先 running（正在烧卡的那个）', async () => {
    serverItems = [
      exec(2170, 'paused'),
      exec(2171, 'running'),
    ]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun.executionId).toBe('2171')
  })

  it('同状态多条时取最新创建的那条', async () => {
    serverItems = [
      exec(2170, 'running', 113, '2026-12-01T09:00:00Z'),
      exec(2172, 'running', 113, '2026-12-01T11:00:00Z'),
    ]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun.executionId).toBe('2172')
  })

  it('没有存活执行 → observedRun 为 null（不留幽灵胶囊）', async () => {
    serverItems = [exec(2166, 'cancelled')]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun).toBeNull()
    expect(selectActiveRun(useExecutionStore.getState(), '113')).toBeNull()
  })

  it('别的流水线的存活执行不算本流水线的后台运行', async () => {
    serverItems = [exec(2180, 'running', 999)]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun).toBeNull()
  })

  it('本端已在跑同一个执行时不重复标记为「后台」', async () => {
    serverItems = [exec(2190, 'running')]
    useExecutionStore.setState({ isExecuting: true, runningExecutionId: '2190', runningWorkflowId: '113' })
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun).toBeNull()
    // 仍然可观测，但归属是本端
    expect(selectActiveRun(useExecutionStore.getState(), '113')).toEqual({
      id: '2190',
      status: 'running',
      local: true,
    })
  })

  it('不传流水线 id（无画布上下文）→ 直接清空', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun).not.toBeNull()
    await useExecutionStore.getState().syncObservedRun(null)
    expect(useExecutionStore.getState().observedRun).toBeNull()
  })
})

describe('observedRun 的生命周期：本地发起 / 结束 / 取消都要正确刷新', () => {
  beforeEach(() => {
    serverItems = []
    reset()
  })

  it('本端 startExecution 接管运行态 → 后台标记让位（不出现两份胶囊）', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')
    expect(useExecutionStore.getState().observedRun).not.toBeNull()

    useExecutionStore.getState().startExecution('2200', '113')
    const state = useExecutionStore.getState()
    expect(state.observedRun).toBeNull()
    expect(selectActiveRun(state, '113')).toEqual({ id: '2200', status: 'running', local: true })
  })

  it('执行结束（status 落终态）→ 清空后台标记', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    useExecutionStore.getState().updateExecutionStatus('2160', 'success')
    expect(useExecutionStore.getState().observedRun).toBeNull()
  })

  it('执行被取消 → 清空后台标记', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    useExecutionStore.getState().updateExecutionStatus('2160', 'cancelled')
    expect(useExecutionStore.getState().observedRun).toBeNull()
  })

  it('暂停/恢复事件同步到后台标记（状态不陈旧）', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    useExecutionStore.getState().updateExecutionStatus('2160', 'paused')
    expect(useExecutionStore.getState().observedRun.status).toBe('paused')
    useExecutionStore.getState().updateExecutionStatus('2160', 'running')
    expect(useExecutionStore.getState().observedRun.status).toBe('running')
  })

  it('别的执行的终态事件不影响本后台标记', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    useExecutionStore.getState().updateExecutionStatus('9999', 'success')
    expect(useExecutionStore.getState().observedRun.executionId).toBe('2160')
  })

  it('clearObservedRun 只清匹配的执行（本地终止后立即消胶囊）', async () => {
    serverItems = [exec(2160, 'running')]
    await useExecutionStore.getState().syncObservedRun('113')

    useExecutionStore.getState().clearObservedRun('8888')
    expect(useExecutionStore.getState().observedRun.executionId).toBe('2160')

    useExecutionStore.getState().clearObservedRun('2160')
    expect(useExecutionStore.getState().observedRun).toBeNull()
  })
})

describe('selectActiveRun：跨流水线不能串', () => {
  it('本端运行属于别的流水线时不锁当前流水线', () => {
    expect(
      selectActiveRun(
        {
          runningExecutionId: '700',
          runningWorkflowId: '999',
          observedRun: null,
        },
        '113',
      ),
    ).toBeNull()
  })

  it('后台运行属于别的流水线时不锁当前流水线', () => {
    expect(
      selectActiveRun(
        {
          runningExecutionId: null,
          runningWorkflowId: null,
          observedRun: { executionId: '800', workflowId: '999', status: 'running' },
        },
        '113',
      ),
    ).toBeNull()
  })

  it('本端运行优先于后台运行（同一次执行不会被算两份）', () => {
    expect(
      selectActiveRun(
        {
          runningExecutionId: '700',
          runningWorkflowId: '113',
          observedRun: { executionId: '800', workflowId: '113', status: 'running' },
        },
        '113',
      ),
    ).toEqual({ id: '700', status: 'running', local: true })
  })

  it('归属未知（null）的运行态仍算当前流水线（向后兼容旧路径）', () => {
    expect(
      selectActiveRun({ runningExecutionId: '700', runningWorkflowId: null, observedRun: null }, '113'),
    ).toEqual({ id: '700', status: 'running', local: true })
  })
})
