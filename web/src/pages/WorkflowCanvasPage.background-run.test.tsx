// @ts-nocheck — 回归：他端（CLI / 另一台设备）发起的执行必须可见、可停、并锁住运行按钮。
//
// 事故现场（E2E）：`runningExecutionId` 只在本浏览器 startRun 成功时写入，于是
// CLI 起的执行在画布里完全不可见——没有「执行中 #id」胶囊、没有暂停/终止，
// 运行按钮还能再点出一串并发执行。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })
}

const WF_ID = '113'
// 可编程的「服务端」执行列表（按 status 过滤）
let serverItems = []

const serviceSpies = vi.hoisted(() => ({
  cancelExecution: vi.fn(async () => ({ code: 200 })),
  pauseExecution: vi.fn(async () => ({ code: 200 })),
}))

vi.mock('@/services/workflowService', async (importOriginal) => {
  const orig = await importOriginal()
  return {
    ...orig,
    getExecutions: vi.fn(async (params) => {
      const items = serverItems.filter((e) => !params?.status || e.status === params.status)
      return { code: 200, data: { items, total: items.length, page: 1, pageSize: 50 } }
    }),
    getWorkflow: vi.fn(async () => ({ data: null })),
    getExecution: vi.fn(async () => ({ code: 200, data: null })),
    getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
    getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
    getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
    cancelExecution: serviceSpies.cancelExecution,
    pauseExecution: serviceSpies.pauseExecution,
  }
})

vi.mock('react-router-dom', async (importOriginal) => {
  const orig = await importOriginal()
  return {
    ...orig,
    useParams: () => ({ id: WF_ID }),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
    Navigate: () => null,
  }
})

vi.mock('@/features/workflow-canvas/WorkflowCanvas', () => ({
  default: (props) => React.createElement('div', { 'data-testid': 'canvas' }, props.action),
  flushNodeParamsPersist: vi.fn(async () => {}),
}))
vi.mock('@/features/workflow-canvas/WorkflowConfigPanel', () => ({ default: () => null }))
vi.mock('@/features/workflow-canvas/ExecutionNodesPanel', () => ({ default: () => null }))
vi.mock('@/components/LogViewer', () => ({ default: () => null }))

import '@/i18n'
import WorkflowCanvasPage from '@/pages/WorkflowCanvasPage'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useExecutionStore } from '@/stores/executionStore'

const WF = {
  id: WF_ID,
  name: 'demo-wf',
  status: 'draft',
  yamlConfig:
    'Name: demo\nGraph: |\n  stateDiagram-v2\n    [*] --> A\n    A --> [*]\nNodes:\n  A:\n    config:\n      nodeRef: echo\n',
}

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

function buttonByTitle(container, title) {
  return [...container.querySelectorAll('button')].find((b) => b.getAttribute('title') === title)
}

function runButton(container) {
  return [...container.querySelectorAll('button')].find((b) =>
    b.querySelector('svg.lucide-play, svg.lucide-loader-circle, svg.lucide-loader2'),
  )
}

describe('WorkflowCanvasPage 后台运行（他端发起）', () => {
  let container
  let root

  beforeEach(() => {
    serverItems = []
    serviceSpies.cancelExecution.mockClear()
    serviceSpies.pauseExecution.mockClear()
    useWorkflowStore.getState().setCurrentWorkflow({ ...WF })
    useExecutionStore.setState({
      isExecuting: false,
      runningExecutionId: null,
      runningWorkflowId: null,
      observedRun: null,
      selectedExecutionId: null,
      selectedExecution: null,
      selectedExecutionYaml: null,
      executionNodes: [],
      executions: [],
      executionsWorkflowId: null,
    })
  })

  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
      root = null
    }
    container?.remove()
    container = null
  })

  async function mount() {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvasPage))
    })
    await settle(40)
  }

  it('CLI 发起的 running 执行：胶囊可见 + 暂停/终止可用 + 运行按钮禁用', async () => {
    serverItems = [
      { id: 2160, workflow_id: 113, status: 'running', trigger: 'cli', created_at: '2026-12-01T10:00:00Z' },
    ]
    await mount()

    expect(useExecutionStore.getState().observedRun, '打开画布就应反查到后台运行').toMatchObject({
      executionId: '2160',
      status: 'running',
    })
    expect(container.textContent, '上下文条应有「执行中 #2160」胶囊').toContain('执行中 #2160')
    expect(buttonByTitle(container, '暂停执行（当前层节点完成后生效）'), '暂停入口').toBeTruthy()
    expect(buttonByTitle(container, '终止执行'), '终止入口').toBeTruthy()

    const btn = runButton(container)
    expect(btn.disabled, '已有存活执行时不得再点出并发执行').toBe(true)
    expect(btn.querySelector('svg.animate-spin'), '显示执行中').toBeTruthy()
  })

  it('执行结束（SSE 收尾落终态）→ 胶囊与运行控制消失、运行按钮恢复可点', async () => {
    serverItems = [
      { id: 2160, workflow_id: 113, status: 'running', trigger: 'cli', created_at: '2026-12-01T10:00:00Z' },
    ]
    await mount()
    expect(useExecutionStore.getState().observedRun).not.toBeNull()

    // 模拟 SSE execution_completed / execution_cancelled 的收尾写入
    await act(async () => {
      useExecutionStore.getState().updateExecutionStatus('2160', 'success')
    })
    await settle(20)

    expect(useExecutionStore.getState().observedRun, '不得留幽灵胶囊').toBeNull()
    expect(container.textContent).not.toContain('执行中 #2160')
    expect(buttonByTitle(container, '终止执行')).toBeFalsy()
    const btn = runButton(container)
    expect(btn.disabled, '没有存活执行，允许发起新的运行').toBe(false)
  })

  it('点「终止」→ 调终止接口并立即清掉后台运行标记', async () => {
    serverItems = [
      { id: 2160, workflow_id: 113, status: 'running', trigger: 'cli', created_at: '2026-12-01T10:00:00Z' },
    ]
    await mount()

    await act(async () => {
      buttonByTitle(container, '终止执行').click()
    })
    await settle(20)

    // 确认对话框：点确定
    const confirmBtn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '终止执行',
    )
    expect(confirmBtn, '终止需要二次确认').toBeTruthy()
    await act(async () => {
      confirmBtn.click()
    })
    await settle(30)

    expect(serviceSpies.cancelExecution).toHaveBeenCalledWith('2160')
    expect(useExecutionStore.getState().observedRun, '终止后不得留幽灵胶囊').toBeNull()
    expect(buttonByTitle(container, '终止执行')).toBeFalsy()
  })

  it('别的流水线在跑：不显示胶囊、不锁本流水线的运行按钮', async () => {
    serverItems = [
      { id: 2199, workflow_id: 999, status: 'running', trigger: 'cli', created_at: '2026-12-01T10:00:00Z' },
    ]
    await mount()

    expect(useExecutionStore.getState().observedRun).toBeNull()
    expect(container.textContent).not.toContain('执行中 #2199')
    expect(buttonByTitle(container, '终止执行')).toBeFalsy()
    expect(runButton(container).disabled).toBe(false)
  })
})
