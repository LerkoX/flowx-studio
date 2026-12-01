// @ts-nocheck — 选中态在画布上可见 + 定位到节点（E2E round2 / ux B-2）
//
// E2E 现场：点击/聚焦某个节点后 `document.querySelectorAll('.react-flow__node.selected').length === 0`，
// 且节点没有任何视觉反馈。根因是画布用 `elementsSelectable={mode === 'edit'}` 把选中
// 绑在编辑模式上（默认是预览模式），于是 xyflow 不派发 select 变更 → 自定义节点收到的
// `selected` 永远是 false。
//
// 本用例断言：
// ① 预览态（默认模式）点击节点即产生 `.react-flow__node.selected` 与节点内 data-selected；
// ② 选中是单选（点另一个节点，前一个取消）；
// ③ 「定位」事件通道能把指定节点设为选中（右侧面板/失败横幅走这条路径）；
// ④ 目标节点不存在时安全忽略（不抛错）。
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
    [*] --> Gen
    Gen --> Save
    Save --> [*]
Nodes:
  Gen:
    config:
      nodeRef: gen-image
  Save:
    config:
      nodeRef: save-image
`

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
  getWorkflowExecutors: vi.fn(async () => ({ code: 200, data: null })),
  getWorkflow: vi.fn(async () => ({ code: 200, data: null })),
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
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
import WorkflowCanvas, { carryNodeSelection } from '@/features/workflow-canvas/WorkflowCanvas'
import { requestCanvasFocus } from '@/features/workflow-canvas/canvasFocus'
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

function selectedIds(container) {
  return [...container.querySelectorAll('.react-flow__node.selected')].map((el) =>
    el.getAttribute('data-id'),
  )
}

async function renderCanvas() {
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    executionNodes: [],
  })
  useWorkflowStore.getState().setCurrentWorkflow({
    id: '61',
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
  await settle(800)
  return { container, root }
}

describe('画布节点选中态与定位', () => {
  it('预览态点击节点即可选中（.react-flow__node.selected + 节点视觉标记）', async () => {
    const { container, root } = await renderCanvas()

    const gen = nodeEl(container, 'Gen')
    expect(gen, '节点应已渲染').toBeTruthy()
    expect(selectedIds(container), '初始不应有选中节点').toEqual([])

    await act(async () => {
      gen.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)

    expect(selectedIds(container), '点击后该节点应为选中态').toEqual(['Gen'])
    // 自定义节点必须感知 selected：视觉反馈（选中环）随之出现
    expect(gen.querySelector('[data-selected="true"]')).toBeTruthy()
    expect(gen.querySelector('[data-testid="glow-node-selected-ring"]')).toBeTruthy()

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('选中是单选：点另一个节点会取消前一个', async () => {
    const { container, root } = await renderCanvas()

    await act(async () => {
      nodeEl(container, 'Gen').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)
    expect(selectedIds(container)).toEqual(['Gen'])

    await act(async () => {
      nodeEl(container, 'Save').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)
    expect(selectedIds(container), '只应保留最后点击的节点').toEqual(['Save'])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('定位通道：把目标节点设为唯一选中（面板/失败横幅走这条路）', async () => {
    const { container, root } = await renderCanvas()

    await act(async () => {
      nodeEl(container, 'Gen').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)
    expect(selectedIds(container)).toEqual(['Gen'])

    await act(async () => {
      requestCanvasFocus('Save')
    })
    await settle(200)
    expect(selectedIds(container), '定位应把目标节点变成唯一选中').toEqual(['Save'])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('定位到不存在的节点时安全忽略（不抛错、不改变选中）', async () => {
    const { container, root } = await renderCanvas()

    await act(async () => {
      nodeEl(container, 'Gen').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)

    await act(async () => {
      requestCanvasFocus('NotExist')
    })
    await settle(200)
    expect(selectedIds(container)).toEqual(['Gen'])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)
})

// 布局落地（ELK 重排/图重新解析）用全新节点对象，selected 不在其中：
// 不继承的话「选中节点 → 展开详情触发重排 → 选中丢失」，画布又变回无反馈
describe('布局落地保留选中态', () => {
  it('重排结果按 id 继承选中，未被选中的节点保持原引用', () => {
    const prev = [
      { id: 'A', selected: true, data: {} },
      { id: 'B', selected: false, data: {} },
    ]
    const next = [
      { id: 'A', position: { x: 10, y: 10 }, data: {} },
      { id: 'B', position: { x: 20, y: 20 }, data: {} },
    ]
    const merged = carryNodeSelection(next, prev)
    expect(merged[0].selected).toBe(true)
    // 引用不变 → xyflow 不会重渲染未选中节点（perf 语义保持）
    expect(merged[1]).toBe(next[1])
  })

  it('上一份没有选中节点时原样返回（不制造新对象）', () => {
    const next = [{ id: 'A', position: { x: 0, y: 0 }, data: {} }]
    expect(carryNodeSelection(next, [{ id: 'A', selected: false, data: {} }])).toBe(next)
    expect(carryNodeSelection(next, [])).toBe(next)
  })
})
