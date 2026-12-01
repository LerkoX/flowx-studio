// @ts-nocheck — 回归：运行控制常驻（ux A-2）
//
// 事故现场：跑到第 3 分钟想回去改参数 → 点执行上下文条的 ×（返回编辑态）→
// 暂停/终止按钮随之消失、顶栏「当前执行」也消失，任务仍在烧卡却没有任何入口停下。
// 修法：暂停/终止与「执行中 #id」绑定 runningExecutionId（本端运行中的执行），
// 而不是「选中的执行」。后续补强：CLI / 另一台设备发起的执行由执行列表反查成
// observedRun，同样要有「执行中 #id」入口（否则他端任务既看不见也停不下来）。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const selectionSpies = vi.hoisted(() => ({ select: vi.fn(async () => {}) }))
vi.mock('@/features/workflow-canvas/executionSelection', () => ({
  selectExecutionAndSync: selectionSpies.select,
  syncCanvasStatusesFromExecutionNodes: vi.fn(async () => {}),
}))

// 本用例只验证运行控制的目标解析与上下文条渲染，不渲染画布：
// 把 AutoLayout 整个 mock 掉，避免拉起 elkjs 的 worker 资源（也不需要布局）
vi.mock('@/features/workflow-canvas/AutoLayout', () => ({
  autoLayout: async (nodes, edges) => ({ nodes, edges }),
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
import { resolveRunControl } from '@/pages/WorkflowCanvasPage'
import { useExecutionStore } from '@/stores/executionStore'

function resetExecutionStore() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    executions: [],
    executionsTotal: 0,
    observedRun: null,
  })
}

async function render(element) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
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

describe('ExecutionContextBar 后台运行中入口', () => {
  beforeEach(() => {
    resetExecutionStore()
    selectionSpies.select.mockClear()
  })

  it('未选中执行但本端有运行中的执行 → 仍渲染「执行中 #id」入口', async () => {
    useExecutionStore.setState({
      isExecuting: true,
      runningExecutionId: '77',
      runningWorkflowId: '113',
    })
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )

    expect(view.text(), '退出回放态后必须仍能看到后台运行标识').toContain('#77')
    expect(view.text()).toContain('执行中')

    // 点击即回到该执行（回放态），从而拿到暂停/终止按钮
    const chip = [...view.container.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('#77'),
    )
    expect(chip, '后台运行中胶囊应可点击').toBeTruthy()
    await act(async () => {
      chip.click()
    })
    expect(selectionSpies.select).toHaveBeenCalledWith('77')

    await view.unmount()
  })

  it('未选中执行且无运行中执行 → 不渲染后台运行入口', async () => {
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )
    expect(view.text()).not.toContain('执行中 #')
    await view.unmount()
  })

  it('后台运行（他端发起，observedRun）→ 同样渲染「执行中 #id」入口', async () => {
    useExecutionStore.setState({
      observedRun: { executionId: '2160', workflowId: '113', status: 'running' },
    })
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )

    expect(view.text(), 'CLI 起的执行也必须可见').toContain('执行中 #2160')
    const chip = [...view.container.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('#2160'),
    )
    expect(chip, '后台运行胶囊应可点击（进入后可暂停/终止）').toBeTruthy()
    await act(async () => {
      chip.click()
    })
    expect(selectionSpies.select).toHaveBeenCalledWith('2160')
    await view.unmount()
  })

  it('后台运行已暂停 → 胶囊文案是「已暂停」', async () => {
    useExecutionStore.setState({
      observedRun: { executionId: '2161', workflowId: '113', status: 'paused' },
    })
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )
    expect(view.text()).toContain('已暂停 #2161')
    await view.unmount()
  })

  it('别的流水线的后台运行 → 本流水线不显示', async () => {
    useExecutionStore.setState({
      observedRun: { executionId: '2199', workflowId: '999', status: 'running' },
    })
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )
    expect(view.text()).not.toContain('#2199')
    await view.unmount()
  })

  it('别的流水线在跑 → 本流水线的上下文条不出现该入口（避免把画布拽到别的流水线）', async () => {
    useExecutionStore.setState({
      isExecuting: true,
      runningExecutionId: '88',
      runningWorkflowId: '999',
    })
    const view = await render(
      React.createElement(ExecutionContextBar, {
        workflowId: '113',
        open: false,
        onOpenChange: () => {},
      }),
    )
    expect(view.text()).not.toContain('#88')
    await view.unmount()
  })
})

describe('resolveRunControl：运行控制目标跟随 runningExecutionId', () => {
  it('未选中执行时，目标仍是本端运行中的执行（退出回放态后可暂停/终止）', () => {
    expect(
      resolveRunControl({ runningExecutionId: '77', selectedExecutionId: null, selectedStatus: undefined }),
    ).toEqual({ id: '77', status: 'running' })
  })

  it('选中就是该运行中执行时用真实状态（paused → 显示「恢复」）', () => {
    expect(
      resolveRunControl({ runningExecutionId: '77', selectedExecutionId: '77', selectedStatus: 'paused' }),
    ).toEqual({ id: '77', status: 'paused' })
  })

  it('选中别的执行时以运行态为准（不该因为选中了历史执行就丢掉终止入口）', () => {
    expect(
      resolveRunControl({ runningExecutionId: '77', selectedExecutionId: '12', selectedStatus: 'success' }),
    ).toEqual({ id: '77', status: 'running' })
  })

  it('后台运行目标带状态（他端 paused → 显示「恢复」而不是「暂停」）', () => {
    expect(
      resolveRunControl({
        runningExecutionId: '2160',
        runningStatus: 'paused',
        selectedExecutionId: null,
        selectedStatus: undefined,
      }),
    ).toEqual({ id: '2160', status: 'paused' })
  })

  it('没有运行中执行时回退到选中执行（刷新后 paused 执行仍可恢复）', () => {
    expect(
      resolveRunControl({ runningExecutionId: null, selectedExecutionId: '12', selectedStatus: 'paused' }),
    ).toEqual({ id: '12', status: 'paused' })
    expect(
      resolveRunControl({ runningExecutionId: null, selectedExecutionId: null, selectedStatus: undefined }),
    ).toEqual({ id: null, status: undefined })
  })
})
