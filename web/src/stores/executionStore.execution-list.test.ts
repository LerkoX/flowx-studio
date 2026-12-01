// 执行历史列表的两个已知缺陷回归（audit data §2.4a / §2.4b）：
//  a) 新执行必须立即进列表（否则下拉历史里看不到本次运行，必须刷新页面）
//  b) 面板折叠/展开重新拉取时不得丢已加载分页
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))

import * as workflowService from '@/services/workflowService'
import { useExecutionStore } from '@/stores/executionStore'

function makeExec(id: string, workflowId = '7') {
  return {
    id,
    workflowId,
    status: 'success' as const,
    trigger: 'manual',
    createdAt: new Date(),
  }
}

function resetStore() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    liveLogGapExecutionId: null,
    executions: [],
    executionsTotal: 0,
    executionsPage: 0,
    executionsWorkflowId: null,
    loadingHistory: false,
    loadingMoreExecutions: false,
    selectedExecutionId: null,
    selectedExecution: null,
    executionLog: [],
    logsTotal: 0,
    droppedFromFront: 0,
  })
}

describe('executionStore 执行历史列表', () => {
  beforeEach(() => {
    resetStore()
    vi.mocked(workflowService.getExecutions).mockReset()
    vi.mocked(workflowService.getExecutions).mockResolvedValue({
      code: 200,
      data: { items: [], total: 0, page: 1, pageSize: 50 },
    })
  })

  it('startExecution 把新执行置顶插入历史列表（pending 占位，幂等）', () => {
    useExecutionStore.setState({ executionsWorkflowId: '7', executionsPage: 1 })
    useExecutionStore.getState().startExecution('900', '7')

    const first = useExecutionStore.getState().executions[0]
    expect(first.id).toBe('900')
    expect(first.status).toBe('pending')
    expect(first.workflowId).toBe('7')

    // 重复调用不产生第二条占位
    useExecutionStore.getState().startExecution('900', '7')
    expect(useExecutionStore.getState().executions.filter((e) => e.id === '900')).toHaveLength(1)
  })

  it('列表属于别的流水线时不插入占位（避免串台）', () => {
    useExecutionStore.setState({ executionsWorkflowId: '8', executions: [makeExec('1', '8')] })
    useExecutionStore.getState().startExecution('901', '7')
    expect(useExecutionStore.getState().executions.map((e) => e.id)).toEqual(['1'])
  })

  it('重新拉取第 1 页时保留已加载的后续分页（折叠/展开不丢分页）', async () => {
    const loaded = Array.from({ length: 150 }, (_, i) => makeExec(String(150 - i)))
    useExecutionStore.setState({
      executionsWorkflowId: '7',
      executionsPage: 3,
      executions: loaded,
      executionsTotal: 200,
    })
    vi.mocked(workflowService.getExecutions).mockResolvedValue({
      code: 200,
      data: { items: [{ id: 'latest', status: 'running' } as never], total: 200, page: 1, pageSize: 50 },
    })

    await useExecutionStore.getState().loadExecutions('7')
    const state = useExecutionStore.getState()
    expect(state.executions[0].id).toBe('latest')
    // 已加载的第 2/3 页仍在，且页码不被重置
    expect(state.executions).toHaveLength(151)
    expect(state.executions.some((e) => e.id === '1')).toBe(true)
    expect(state.executionsPage).toBe(3)
  })

  it('切到另一条流水线时重置为第 1 页（不做跨流水线合并）', async () => {
    useExecutionStore.setState({
      executionsWorkflowId: '7',
      executionsPage: 3,
      executions: [makeExec('1')],
    })
    vi.mocked(workflowService.getExecutions).mockResolvedValue({
      code: 200,
      data: { items: [{ id: 'other-1', status: 'success' } as never], total: 1, page: 1, pageSize: 50 },
    })

    await useExecutionStore.getState().loadExecutions('9')
    const state = useExecutionStore.getState()
    expect(state.executions.map((e) => e.id)).toEqual(['other-1'])
    expect(state.executionsPage).toBe(1)
    expect(state.executionsWorkflowId).toBe('9')
  })
})
