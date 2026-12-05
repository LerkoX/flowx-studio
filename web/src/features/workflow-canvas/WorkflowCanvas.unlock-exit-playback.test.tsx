// @ts-nocheck — 行为测试：回放态（选中执行）下点击画布「解锁编辑」按钮，
// 不退出回放态——回放态+编辑=直接改当前执行实例的快照（钉住机制，
// 参数经 continue {run:false} 写回快照）；仅无选中执行时才编辑流水线模板
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

class MockEventSource {
  constructor(url) {
    this.url = url
    this.listeners = {}
    this.onmessage = null
    this.onerror = null
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  close() {}
}

const TEMPLATE_YAML = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> Encode
    Encode --> SaveImage
    SaveImage --> [*]
Nodes:
  Encode:
    config:
      nodeRef: clip-text-encode
  SaveImage:
    config:
      nodeRef: save-image
`

const EXECUTIONS = {
  '201': {
    id: 201,
    workflow_id: 58,
    status: 'success',
    trigger: 'manual',
    started_at: '2026-09-20T01:00:00Z',
    metadata: JSON.stringify({
      metadata: {
        'Encode.conditioning': 'abc123',
        'SaveImage.file_path': '/tmp/exec-201.png',
      },
    }),
  },
}

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
  getWorkflowExecutors: vi.fn(async () => ({ code: 200, data: { source: 'workflow', executors: {}, nodes: {} } })),
  getWorkflow: vi.fn(async () => ({ code: 200, data: null })),
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async (id) => ({ code: 200, data: EXECUTIONS[String(id)] })),
  getExecutionYaml: vi.fn(async () => ({
    code: 200,
    data: { hasSnapshot: true, yaml: TEMPLATE_YAML },
  })),
  getExecutionNodes: vi.fn(async () => ({
    code: 200,
    data: [
      { id: 1, execution_id: 201, node_id: 'Encode', status: 'success', completed_at: '2026-09-20T01:00:10Z' },
      { id: 2, execution_id: 201, node_id: 'SaveImage', status: 'success', completed_at: '2026-09-20T01:00:20Z' },
    ],
  })),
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

// 画布顶栏「预览/编辑」切换按钮：预览态 title 为「预览模式/Preview mode」
function findModeToggle(container) {
  return [...container.querySelectorAll('button')].find((b) =>
    /预览模式|Preview mode|编辑模式|Edit mode/.test(b.getAttribute('title') || ''),
  )
}

describe('解锁编辑保留回放态（钉住：直接改执行实例）', () => {
  beforeEach(async () => {
    await selectExecutionAndSync(null)
    useWorkflowStore.getState().setCurrentWorkflow({
      id: '58',
      name: 'demo',
      yamlConfig: TEMPLATE_YAML,
      status: 'draft',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  })

  it('回放态点击解锁编辑：保留执行选中，进入快照编辑（不跳回流水线模板）', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvas))
    })
    await settle(600)
    expect(container.textContent).toContain('SaveImage')

    // 进入回放态：选中执行 201，画布按快照着色
    await act(async () => {
      await selectExecutionAndSync('201')
    })
    await settle(800)
    expect(useExecutionStore.getState().selectedExecutionId, '前置：应处于回放态').toBe('201')
    expect(
      useWorkflowStore.getState().nodeStatuses.SaveImage,
      '前置：回放态节点应有着色状态',
    ).toBe('success')

    // 点击「解锁编辑」（预览 → 编辑）
    const toggle = findModeToggle(container)
    expect(toggle, '应找到预览/编辑切换按钮').toBeTruthy()
    expect(toggle.getAttribute('title')).toMatch(/预览模式|Preview mode/)
    await act(async () => {
      toggle.click()
    })
    await settle(800)

    // 断言：执行选中保留（仍回放态）、节点状态着色保留（画布仍按快照渲染）
    expect(
      useExecutionStore.getState().selectedExecutionId,
      '解锁编辑后应仍停留在回放态（选中执行不变）',
    ).toBe('201')
    expect(
      useWorkflowStore.getState().nodeStatuses.SaveImage,
      '解锁编辑后节点状态着色应保留（快照渲染不跳模板）',
    ).toBe('success')

    // 按钮应进入「编辑模式」title 状态（再点一次回到预览）
    expect(findModeToggle(container)?.getAttribute('title')).toMatch(/编辑模式|Edit mode/)

    await act(async () => root.unmount())
    container.remove()
  }, 20000)

  it('编辑态（无选中执行）点击解锁：行为不变，不引入额外副作用', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvas))
    })
    await settle(600)
    expect(useExecutionStore.getState().selectedExecutionId).toBeNull()

    const toggle = findModeToggle(container)
    await act(async () => {
      toggle.click()
    })
    await settle(400)

    expect(useExecutionStore.getState().selectedExecutionId, '仍为编辑态，无选中执行').toBeNull()
    expect(findModeToggle(container)?.getAttribute('title')).toMatch(/编辑模式|Edit mode/)

    await act(async () => root.unmount())
    container.remove()
  }, 20000)
})
