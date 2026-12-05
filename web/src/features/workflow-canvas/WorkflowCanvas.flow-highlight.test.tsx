// @ts-nocheck — 选中节点关联高亮：上下游链路突出，同级压暗
//
// 语义（flowHighlight.ts）：选中节点 ∪ 全部祖先 ∪ 全部后代 + 路径边高亮；
// 同级节点（含上级的同级）与绕行边压暗退到背景。
//
// 本用例断言（菱形 A→{B,C}→D + D→E 链）：
// ① 点击 B 后，同级 C 与其进出边（绕行边）被注入 flowDimmed 压暗标记；
// ② 点击空白取消选中后压暗标记清除（恢复常态）；
// ③ 多选（Shift）B+C 求并集——两支都是高亮链，全图无压暗。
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
    [*] --> A
    A --> B
    A --> C
    B --> D
    C --> D
    D --> E
    E --> [*]
Nodes:
  A:
    config:
      nodeRef: node-a
  B:
    config:
      nodeRef: node-b
  C:
    config:
      nodeRef: node-c
  D:
    config:
      nodeRef: node-d
  E:
    config:
      nodeRef: node-e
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
    parseWorkflowGraph: vi.fn(async () => ({
      nodes: [
        { id: '__start__', label: 'start' },
        { id: 'A', label: 'A' },
        { id: 'B', label: 'B' },
        { id: 'C', label: 'C' },
        { id: 'D', label: 'D' },
        { id: 'E', label: 'E' },
        { id: '__end__', label: 'end' },
      ],
      edges: [
        { source: '__start__', target: 'A' },
        { source: 'A', target: 'B' },
        { source: 'A', target: 'C' },
        { source: 'B', target: 'D' },
        { source: 'C', target: 'D' },
        { source: 'D', target: 'E' },
        { source: 'E', target: '__end__' },
      ],
    })),
  }
})

import '@/i18n'
import WorkflowCanvas from './WorkflowCanvas'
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

function nodeEl(container, id) {
  return container.querySelector(`.react-flow__node[data-id="${id}"]`)
}

function dimmedNodeIds(container) {
  return [...container.querySelectorAll('.react-flow__node [data-flow-dimmed="true"]')].map(
    (n) => n.closest('.react-flow__node').getAttribute('data-id'),
  )
}

// 边 id 按解析顺序 e0..e6 分配（mock edges 顺序）：
// e0=start->A e1=A->B e2=A->C e3=B->D e4=C->D e5=D->E e6=E->end
// 注：jsdom 下边不渲染（见测试注释），此 helper 仅备用
function dimmedEdgeIds(container) {
  return [
    ...container.querySelectorAll('path.react-flow__edge-path[data-flow-dimmed="true"]'),
  ].map((p) => p.id)
}

async function clickNode(container, id, eventInit) {
  await act(async () => {
    nodeEl(container, id).dispatchEvent(new MouseEvent('click', { bubbles: true, ...eventInit }))
  })
  await settle(200)
}

// xyflow 的多选状态走「按下键跟踪」（window 上的 keydown/keyup），
// 不是 click 事件自带的 shiftKey——必须真的派发按键事件
async function pressKey(type, key, code) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true }))
  })
  await settle(200)
}

describe('WorkflowCanvas 关联高亮', () => {
  it('选中 B：同级 C 与绕行边压暗，祖先/后代链保持', async () => {
    const { container, root } = await renderCanvas()

    await clickNode(container, 'B')

    // B 的祖先：__start__、A；后代：D、E、__end__；同级 C 被压暗
    expect(dimmedNodeIds(container), '只有同级 C 被压暗').toEqual(['C'])
    // 边在 jsdom 下不渲染（ResizeObserver 是空实现，节点永远无实测尺寸），
    // 边的压暗断言由 GradientEdge.dimmed.test.tsx 直接组件测试覆盖；
    // 绕行边排除的集合语义由 flowHighlight.test.ts 的纯函数用例覆盖。

    // 点击空白取消选中 → 压暗标记清除
    const pane = container.querySelector('.react-flow__pane')
    await act(async () => {
      pane.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle(200)
    expect(dimmedNodeIds(container), '取消选中后无压暗节点').toEqual([])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('多选 B+C 求并集：两支都高亮，全图无压暗', async () => {
    const { container, root } = await renderCanvas()

    await pressKey('keydown', 'Shift', 'ShiftLeft')
    await clickNode(container, 'B')
    await clickNode(container, 'C')
    await pressKey('keyup', 'Shift', 'ShiftLeft')

    // B、C 的链路并集覆盖全图，无任何压暗
    expect(dimmedNodeIds(container)).toEqual([])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)
})
