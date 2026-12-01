// @ts-nocheck — 失败节点的错误文本注入画布（ux B-2）
//
// `ExecutionNode.error` 拿在手里却从未渲染：失败节点卡片仍显示「等待执行…」，
// 用户只能自己在 40+ 节点里找红灯。本用例断言执行节点记录里的 error 文本
// 会被注入对应节点的 data.errorMessage 并渲染在卡片上（回放态的正式路径），
// 且错误随记录清空而消失（换执行/退出回放不得残留）。
import { describe, it, expect, vi, beforeAll } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

class MockEventSource {
  constructor(url) {
    this.url = url
    this.listeners = {}
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  close() {}
}

const TEMPLATE_YAML = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> Load
    Load --> Gen
    Gen --> [*]
Nodes:
  Load:
    config:
      nodeRef: load-model
  Gen:
    config:
      nodeRef: gen-image
`

const NODES_RESPONSE = [
  { id: 1, execution_id: 401, node_id: 'Load', node_name: '加载模型', status: 'success' },
  {
    id: 2,
    execution_id: 401,
    node_id: 'Gen',
    node_name: '生成图片',
    status: 'failed',
    error: 'CUDA out of memory: tried to allocate 22.76 GiB (GPU 0; 23.54 GiB total)',
  },
]

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
  getWorkflowExecutors: vi.fn(async () => ({ code: 200, data: null })),
  getWorkflow: vi.fn(async () => ({ code: 200, data: null })),
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({
    code: 200,
    data: {
      id: 401,
      workflow_id: 62,
      status: 'failed',
      error_node_id: 'Gen',
      started_at: '2026-12-01T02:00:00Z',
    },
  })),
  getExecutionYaml: vi.fn(async () => ({
    code: 200,
    data: { hasSnapshot: true, yaml: TEMPLATE_YAML },
  })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: NODES_RESPONSE })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))
vi.mock('@/services/nodeService', () => ({
  getNodes: vi.fn(async () => ({ code: 200, data: { items: [] } })),
  resolveNodes: vi.fn(async (refs) => ({
    code: 200,
    data: { items: Object.fromEntries(refs.map((r) => [r, null])) },
  })),
}))
vi.mock('@/utils/mermaidParser', async (importOriginal) => {
  const mod = await importOriginal()
  return {
    ...mod,
    parseWorkflowGraph: vi.fn(async (yamlConfig) => {
      const ids = [...yamlConfig.matchAll(/^  (\w+):$/gm)].map((m) => m[1])
      const nodes = [
        { id: '__start__', label: 'start' },
        ...ids.map((id) => ({ id, label: id })),
        { id: '__end__', label: 'end' },
      ]
      const edges = []
      for (let i = 0; i < nodes.length - 1; i++) {
        edges.push({ source: nodes[i].id, target: nodes[i + 1].id })
      }
      return { nodes, edges }
    }),
  }
})

import '@/i18n'
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { selectExecutionAndSync } from '@/features/workflow-canvas/executionSelection'
import { useWorkflowStore } from '@/stores/workflowStore'
import { useExecutionStore } from '@/stores/executionStore'

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  global.EventSource = MockEventSource
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})

async function settle(ms) {
  const rounds = Math.max(1, Math.ceil(ms / 200))
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
  }
}

function nodeEl(container, id) {
  return container.querySelector(`.react-flow__node[data-id="${id}"]`)
}

describe('画布失败节点错误文本', () => {
  it('回放失败执行时节点卡片展示错误摘要，成功节点不展示', async () => {
    useExecutionStore.setState({
      isExecuting: false,
      runningExecutionId: null,
      runningWorkflowId: null,
      selectedExecutionId: null,
      selectedExecution: null,
      executionNodes: [],
    })
    useWorkflowStore.getState().setCurrentWorkflow({
      id: '62',
      name: 'demo',
      yamlConfig: TEMPLATE_YAML,
      status: 'draft',
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvas))
    })
    await settle(600)

    await act(async () => {
      await selectExecutionAndSync('401')
    })
    await settle(1000)

    const gen = nodeEl(container, 'Gen')
    const box = gen?.querySelector('[data-testid="glow-node-error"]')
    expect(box, '失败节点必须渲染错误摘要').toBeTruthy()
    expect(box.textContent || '').toContain('CUDA out of memory')
    expect(box.getAttribute('title')).toContain('23.54 GiB total')

    const load = nodeEl(container, 'Load')
    expect(load?.querySelector('[data-testid="glow-node-error"]')).toBeNull()

    // 退出回放（换执行/清零）：错误文本不得残留
    await act(async () => {
      await selectExecutionAndSync(null)
    })
    await settle(600)
    expect(
      container.querySelector('[data-testid="glow-node-error"]'),
      '退出回放后错误文本应清除',
    ).toBeNull()

    await act(async () => root.unmount())
    container.remove()
  }, 40000)
})
