// @ts-nocheck — 执行失败横幅（ux B-2）
//
// 现状：执行失败后 `ExecutionStatus.errorNodeId` 与节点记录里的 error 都已拿到，
// 却从未渲染；用户只能自己在 40+ 节点里找红灯。本用例断言：
// ① 失败执行 → 横幅写明「执行在 <节点名> 失败」并附错误摘要；
// ② 点击「定位」→ 画布定位通道收到该节点 id，且日志过滤切到该节点（复用既有机制）；
// ③ 成功/运行中的执行不出现横幅；
// ④ errorNodeId 缺失时回退到第一个 failed 节点记录（老数据同样可定位）。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const selectionSpies = vi.hoisted(() => ({ select: vi.fn(async () => {}) }))
vi.mock('@/features/workflow-canvas/executionSelection', () => ({
  selectExecutionAndSync: selectionSpies.select,
  syncCanvasStatusesFromExecutionNodes: vi.fn(async () => {}),
}))

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))

beforeAll(() => {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})

import '@/i18n'
import ExecutionContextBar from '@/features/workflow-canvas/ExecutionContextBar'
import { onCanvasFocus } from '@/features/workflow-canvas/canvasFocus'
import { useExecutionStore } from '@/stores/executionStore'

const FAILED_NODES = [
  {
    id: '1',
    executionId: '9',
    nodeId: 'Load',
    nodeName: '加载模型',
    status: 'success',
  },
  {
    id: '2',
    executionId: '9',
    nodeId: 'Gen',
    nodeName: '生成图片',
    status: 'failed',
    error: 'CUDA out of memory: tried to allocate 22.76 GiB',
  },
]

function resetStore() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    executions: [],
    executionsTotal: 0,
    observedRun: null,
    executionNodes: [],
    logFilter: { nodeFilter: null, searchQuery: '' },
  })
}

async function renderBar() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      React.createElement(ExecutionContextBar, {
        workflowId: '61',
        open: false,
        onOpenChange: () => {},
      }),
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })
  return {
    container,
    text: () => container.textContent || '',
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

function setExecution({ status, errorNodeId, errorMessage, nodes = FAILED_NODES }) {
  useExecutionStore.setState({
    selectedExecutionId: '9',
    selectedExecution: {
      id: '9',
      workflowId: '61',
      status,
      errorNodeId,
      errorMessage,
      createdAt: new Date(),
    },
    executionNodes: nodes,
  })
}

describe('ExecutionContextBar 失败横幅', () => {
  beforeEach(() => {
    resetStore()
    selectionSpies.select.mockClear()
  })

  it('失败执行展示「执行在 <节点名> 失败 · 错误摘要 · 定位」', async () => {
    setExecution({ status: 'failed', errorNodeId: 'Gen' })
    const view = await renderBar()

    const banner = view.container.querySelector('[data-testid="execution-failure-banner"]')
    expect(banner, '失败执行必须出横幅').toBeTruthy()
    expect(banner.textContent).toContain('执行在 生成图片 失败')
    expect(banner.textContent).toContain('CUDA out of memory')
    expect(banner.textContent).toContain('定位')

    await view.unmount()
  })

  it('点击「定位」→ 画布定位到该节点 + 日志过滤切到该节点', async () => {
    const seen = []
    const off = onCanvasFocus((id) => seen.push(id))
    setExecution({ status: 'failed', errorNodeId: 'Gen' })
    const view = await renderBar()

    const locate = [...view.container.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('定位'),
    )
    expect(locate, '横幅必须提供定位入口').toBeTruthy()
    await act(async () => {
      locate.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(seen, '定位目标必须是失败节点 id').toEqual(['Gen'])
    // 复用既有按节点过滤日志的能力（不另造一套）
    expect(useExecutionStore.getState().logFilter.nodeFilter).toBe('Gen')

    off()
    await view.unmount()
  })

  it('成功/运行中的执行不出失败横幅', async () => {
    setExecution({ status: 'success', errorNodeId: undefined })
    let view = await renderBar()
    expect(view.container.querySelector('[data-testid="execution-failure-banner"]')).toBeNull()
    await view.unmount()

    resetStore()
    setExecution({ status: 'running', errorNodeId: undefined })
    view = await renderBar()
    expect(view.container.querySelector('[data-testid="execution-failure-banner"]')).toBeNull()
    await view.unmount()
  })

  it('errorNodeId 缺失时回退到第一个 failed 节点记录', async () => {
    setExecution({ status: 'failed', errorNodeId: undefined })
    const view = await renderBar()

    const banner = view.container.querySelector('[data-testid="execution-failure-banner"]')
    expect(banner, '老数据/实时收尾缺 errorNodeId 也要能解释失败').toBeTruthy()
    expect(banner.textContent).toContain('执行在 生成图片 失败')

    await view.unmount()
  })
})
