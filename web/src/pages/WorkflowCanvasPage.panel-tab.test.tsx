// @ts-nocheck — 回归：右侧面板 tab 内容必须跟着 tab 走（E2E 04）。
//
// 三条路径都要覆盖：
//   ① 直接按 URL 进入回放态（/canvas/351?execution=2163）
//   ② 回放态刷新（同一 URL 重新挂载，store 状态从零开始）
//   ③ 编辑态 ↔ 回放态切换
//
// 断言用的是「同一个 act 提交后立刻检查 DOM」——不等动画帧。
// 旧实现（AnimatePresence mode="wait" + 两步 key 变更）在这个时刻内容区还是
// 上一次提交的旧快照（流水线参数），因此会在本用例里失败。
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

const WF_ID = '351'
const EXEC_ID = '2163'
let searchParams = new URLSearchParams(`execution=${EXEC_ID}`)

vi.mock('@/services/workflowService', async (importOriginal) => {
  const orig = await importOriginal()
  return {
    ...orig,
    getExecutions: vi.fn(async () => ({
      data: { items: [], total: 0, page: 1, pageSize: 50 },
    })),
    // 刷新后内存里的 currentWorkflow 丢失：由路由 id 重新拉取
    getWorkflow: vi.fn(async () => ({
      data: {
        id: Number(WF_ID),
        name: 'e2e-canvas-fail',
        yamlConfig: 'Name: x\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    config:\n      nodeRef: echo\n',
      },
    })),
    getExecution: vi.fn(async () => ({
      code: 200,
      data: { id: Number(EXEC_ID), workflow_id: Number(WF_ID), status: 'failed', trigger: 'manual' },
    })),
    getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
    getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
    getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  }
})

vi.mock('react-router-dom', async (importOriginal) => {
  const orig = await importOriginal()
  return {
    ...orig,
    useParams: () => ({ id: WF_ID }),
    useSearchParams: () => [searchParams, vi.fn()],
    Navigate: () => null,
  }
})

// 画布本身与本次回归无关（避免拉起 elkjs / xyflow）
vi.mock('@/features/workflow-canvas/WorkflowCanvas', () => ({
  default: (props) => React.createElement('div', { 'data-testid': 'canvas' }, props.action),
  flushNodeParamsPersist: vi.fn(async () => {}),
}))
vi.mock('@/features/workflow-canvas/ExecutionContextBar', () => ({ default: () => null }))
vi.mock('@/features/workflow-canvas/ExecutionNodesPanel', () => ({
  default: () => React.createElement('div', { 'data-testid': 'nodes-panel' }, 'NODES'),
}))
vi.mock('@/components/LogViewer', () => ({
  default: () => React.createElement('div', { 'data-testid': 'log-viewer' }, 'LOGS'),
}))
// 配置面板按 view 打标记：内容区到底是哪个 view 一目了然
vi.mock('@/features/workflow-canvas/WorkflowConfigPanel', () => ({
  default: ({ view }) =>
    React.createElement('div', { 'data-testid': 'config-panel', 'data-view': view }, `CONFIG:${view}`),
}))

import '@/i18n'
import WorkflowCanvasPage from '@/pages/WorkflowCanvasPage'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useExecutionStore } from '@/stores/executionStore'

const WF = {
  id: WF_ID,
  name: 'e2e-canvas-fail',
  status: 'draft',
  yamlConfig:
    'Name: x\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    config:\n      nodeRef: echo\n',
}

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

/**
 * 等到回放态真正生效（URL 里的执行 id 恢复成 selectedExecutionId）的那一刻，
 * 就地断言面板内容——**不留任何过渡窗口**。
 * 旧实现正是在这个窗口里把内容冻在「流水线参数」上（旧 React 元素快照）。
 */
async function settleUntilPlayback(container) {
  for (let i = 0; i < 20; i++) {
    await settle(5)
    if (useExecutionStore.getState().selectedExecutionId) {
      expect(panel(container), '回放态一生效，内容区就必须是日志').toMatchObject({
        logs: true,
        configView: null,
      })
      return
    }
  }
  throw new Error('回放态未在预期时间内生效')
}

function panel(container) {
  const config = container.querySelector('[data-testid="config-panel"]')
  return {
    logs: !!container.querySelector('[data-testid="log-viewer"]'),
    nodes: !!container.querySelector('[data-testid="nodes-panel"]'),
    configView: config ? config.getAttribute('data-view') : null,
  }
}

function tabButton(container, label) {
  return [...container.querySelectorAll('button')].find(
    (b) => (b.textContent || '').trim() === label,
  )
}

describe('WorkflowCanvasPage 右侧面板 tab 内容', () => {
  let container
  let root

  beforeEach(() => {
    searchParams = new URLSearchParams(`execution=${EXEC_ID}`)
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
    return container
  }

  it('① 直接按 URL 进入回放态：内容区是日志，不是「流水线参数」', async () => {
    await mount()
    await settleUntilPlayback(container)

    expect(useExecutionStore.getState().selectedExecutionId, 'URL 执行 id 应恢复回放态').toBe(EXEC_ID)
    expect(panel(container)).toMatchObject({ logs: true, configView: null })

    // tab 高亮与内容必须一致（事故现象就是两者不一致）
    expect(tabButton(container, '日志').className).toContain('text-white')
  })

  it('① 之后点「元数据」「节点」tab：内容立刻跟着换', async () => {
    await mount()
    await settleUntilPlayback(container)

    await act(async () => {
      tabButton(container, '元数据').click()
    })
    expect(panel(container)).toMatchObject({ logs: false, configView: 'metadata' })

    await act(async () => {
      tabButton(container, '节点').click()
    })
    expect(panel(container)).toMatchObject({ logs: false, nodes: true })

    await act(async () => {
      tabButton(container, '日志').click()
    })
    expect(panel(container)).toMatchObject({ logs: true, configView: null })
  })

  it('② 回放态刷新（重新挂载、store 从零开始）同样落到日志内容', async () => {
    await mount()
    await settle(60)
    await act(async () => root.unmount())
    root = null
    container.remove()
    container = null

    // 刷新：内存状态清空，只有 URL 记得这是回放态
    useWorkflowStore.getState().setCurrentWorkflow({ ...WF })
    useExecutionStore.setState({
      selectedExecutionId: null,
      selectedExecution: null,
      selectedExecutionYaml: null,
      executionNodes: [],
    })

    await mount()
    await settleUntilPlayback(container)
    expect(panel(container)).toMatchObject({ logs: true, configView: null })
  })

  it('③ 编辑态 ↔ 回放态切换：内容随模式切换（参数 ↔ 日志）', async () => {
    searchParams = new URLSearchParams()
    await mount()
    await settle(30)
    expect(panel(container), '编辑态默认显示流水线参数').toMatchObject({ configView: 'params', logs: false })

    // 进入回放态（等价于点「选择历史执行」）
    const { selectExecutionAndSync } = await import('@/features/workflow-canvas/executionSelection')
    await act(async () => {
      await selectExecutionAndSync(EXEC_ID)
    })
    expect(panel(container), '进入回放态应立刻显示日志').toMatchObject({ logs: true, configView: null })

    // 退出回放态 → 回到编辑态的默认 tab
    await act(async () => {
      await selectExecutionAndSync(null)
    })
    expect(panel(container), '退出回放态应立刻回到参数面板').toMatchObject({
      configView: 'params',
      logs: false,
    })
  })
})
