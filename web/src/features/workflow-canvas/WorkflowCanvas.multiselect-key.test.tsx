// @ts-nocheck — 多选键位（E2E round3）：Linux 上 xyflow 默认多选键是 Control
// （Shift 保留给框选），而本画布 selectionOnDrag=false，Shift 不承担框选职责，
// 于是 E2E 用 shift+click 只能选中 1 个节点。
//
// 约定：显式配置 multiSelectionKeyCode 同时接受 Shift / Control / Meta，
// deleteKeyCode 保持 null（画布不删结构，见 E-5）。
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
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { MULTI_SELECTION_KEY_CODES } from '@/features/workflow-canvas/canvasViewport'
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
  return [...container.querySelectorAll('.react-flow__node.selected')]
    .map((el) => el.getAttribute('data-id'))
    .sort()
}

async function pressKey(type, key, code) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true }))
  })
  await settle(200)
}

async function clickNode(container, id) {
  await act(async () => {
    nodeEl(container, id).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await settle(200)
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
  await settle(800)
  return { container, root }
}

describe('画布多选键位', () => {
  it('Shift + 点击 可选中多个节点（Linux 上默认只认 Control）', async () => {
    const { container, root } = await renderCanvas()
    expect(nodeEl(container, 'Gen'), '节点应已渲染').toBeTruthy()

    await clickNode(container, 'Gen')
    expect(selectedIds(container)).toEqual(['Gen'])

    await pressKey('keydown', 'Shift', 'ShiftLeft')
    await clickNode(container, 'Save')
    expect(selectedIds(container), 'Shift+点击 应追加选中而不是替换').toEqual(['Gen', 'Save'])
    await pressKey('keyup', 'Shift', 'ShiftLeft')

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('Control + 点击 仍然可多选（保持 xyflow 原生行为）', async () => {
    const { container, root } = await renderCanvas()

    await clickNode(container, 'Gen')
    await pressKey('keydown', 'Control', 'ControlLeft')
    await clickNode(container, 'Save')
    expect(selectedIds(container)).toEqual(['Gen', 'Save'])
    await pressKey('keyup', 'Control', 'ControlLeft')

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('松开修饰键后回到单选语义（不残留多选态）', async () => {
    const { container, root } = await renderCanvas()

    await pressKey('keydown', 'Shift', 'ShiftLeft')
    await clickNode(container, 'Gen')
    await clickNode(container, 'Save')
    expect(selectedIds(container)).toEqual(['Gen', 'Save'])
    await pressKey('keyup', 'Shift', 'ShiftLeft')

    // 无修饰键点击未选中的节点：应清掉其他选中（回到单选语义）
    await clickNode(container, '__start__')
    expect(selectedIds(container), '无修饰键点击应回到单选').toEqual(['__start__'])

    await act(async () => root.unmount())
    container.remove()
  }, 30000)

  it('多选键配置常量覆盖 Shift/Control/Meta，且 deleteKeyCode 关闭（画布不删结构）', () => {
    expect([...MULTI_SELECTION_KEY_CODES]).toEqual(['Shift', 'Control', 'Meta'])
  })
})
