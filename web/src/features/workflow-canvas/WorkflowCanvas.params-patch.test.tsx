// @ts-nocheck — 回归：参数写回不得重跑图解析/布局（perf P-1 / P-2 / ux E-3）
//
// 场景：画布上拖一个节点参数滑杆 → workflowStore.updateNodeParams 重写整份 YAML →
// 旧实现以 YAML 字符串为解析 effect 的依赖，于是重跑 mermaid 解析 + ELK 布局，
// 手工拖好的布局被覆盖；随后 SSE 回声再触发一轮，总共排两次图。
// 现在解析 effect 依赖「图结构签名」，参数写回只做 data.params 增量补丁。
//
// 这里 mock 掉 parseWorkflowGraph / autoLayout / resolveNodes 计数，并用 mock 的
// GlowNode 把 data.params 直接渲染进 DOM，便于断言参数真的下发到了节点上。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const spies = vi.hoisted(() => ({
  parse: 0,
  layout: 0,
  resolve: 0,
  executors: 0,
}))

vi.mock('@/features/workflow-canvas/AutoLayout', () => ({
  autoLayout: async (nodes, edges) => {
    spies.layout++
    // 给一个确定的位置即可（本用例只关心是否被调用）
    return {
      nodes: nodes.map((n, i) => ({ ...n, position: { x: 0, y: i * 160 } })),
      edges,
    }
  },
}))

vi.mock('@/utils/mermaidParser', async (importOriginal) => {
  const mod = await importOriginal()
  return {
    ...mod,
    // 按 YAML Nodes 的键 stub 出图结构（jsdom 里没有 mermaid 渲染环境）
    parseWorkflowGraph: async (yamlConfig) => {
      spies.parse++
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
    },
  }
})

// 节点外壳 mock：把参数渲染进 DOM，验证「参数写回只补 data、不重建节点」
vi.mock('@/components/GlowNode', () => ({
  default: ({ data }) =>
    React.createElement(
      'div',
      { 'data-node': data.id },
      `${data.id}:${data.params?.steps ?? '-'}`,
    ),
}))

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
  getWorkflowExecutors: vi.fn(async () => {
    spies.executors++
    return { code: 200, data: { source: 'workflow', executors: {}, nodes: {} } }
  }),
  getWorkflow: vi.fn(async () => ({ code: 200, data: null })),
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: null })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false, yaml: '' } })),
  getExecutionNodes: vi.fn(async () => ({ code: 200, data: [] })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
}))

vi.mock('@/services/nodeService', () => ({
  getNodes: vi.fn(async () => ({ code: 200, data: { items: [] } })),
  resolveNodes: vi.fn(async (refs) => {
    spies.resolve++
    return { code: 200, data: { items: Object.fromEntries(refs.map((r) => [r, null])) } }
  }),
}))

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
  const rounds = Math.max(1, Math.ceil(ms / 100))
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100))
    })
  }
}

const YAML_ONE_NODE = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    config:
      nodeRef: echo
      params:
        steps: 10
`

const YAML_TWO_NODES = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A:
    config:
      nodeRef: echo
      params:
        steps: 10
  B:
    config:
      nodeRef: save-image
`

function workflow(yamlConfig) {
  return {
    id: '113',
    name: 'demo',
    yamlConfig,
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

import '@/i18n'
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { useWorkflowStore } from '@/stores/workflowStore'

describe('画布结构签名：参数写回不重解析/不重排', () => {
  beforeEach(() => {
    spies.parse = 0
    spies.layout = 0
    spies.resolve = 0
    spies.executors = 0
  })

  it('改节点参数只补 data.params；增删节点仍走完整重解析 + 布局', async () => {
    useWorkflowStore.getState().setCurrentWorkflow(workflow(YAML_ONE_NODE))

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvas))
    })
    await settle(400)
    expect(container.textContent).toContain('A:10')

    const parseAfterMount = spies.parse
    const layoutAfterMount = spies.layout
    const resolveAfterMount = spies.resolve
    const executorsAfterMount = spies.executors
    expect(parseAfterMount, '首次加载应解析一次图').toBeGreaterThan(0)
    expect(layoutAfterMount, '首次加载应布局一次').toBeGreaterThan(0)
    expect(executorsAfterMount, '首次加载应查一次执行器归属').toBeGreaterThan(0)

    // ① 参数写回（节点 widget / Param 面板同一条链路）：重写整份 YAML，结构不变
    await act(async () => {
      useWorkflowStore.getState().updateNodeParams('A', { steps: '30' })
    })
    await settle(300)

    expect(
      container.textContent,
      '参数应通过 data 补丁下发到节点（不重建节点也能看到新值）',
    ).toContain('A:30')
    expect(spies.parse, '参数写回不得重跑 mermaid 解析').toBe(parseAfterMount)
    expect(spies.layout, '参数写回不得重跑 ELK 布局（手工布局不能被冲掉）').toBe(layoutAfterMount)
    expect(spies.resolve, '参数写回不得重取节点定义（nodeRef 集合未变）').toBe(resolveAfterMount)
    expect(spies.executors, '参数写回不得重查执行器归属').toBe(executorsAfterMount)

    // ② 结构变化（新增节点 B）：必须重解析 + 重排
    await act(async () => {
      useWorkflowStore.getState().setCurrentWorkflow(workflow(YAML_TWO_NODES))
    })
    await settle(600)

    expect(container.textContent, '新增节点 B 应出现在画布上').toContain('B')
    expect(spies.parse, '结构变化必须重跑解析').toBeGreaterThan(parseAfterMount)
    expect(spies.layout, '结构变化必须重跑布局').toBeGreaterThan(layoutAfterMount)
    expect(spies.resolve, 'nodeRef 集合变化时应重取节点定义').toBeGreaterThan(resolveAfterMount)

    await act(async () => root.unmount())
  }, 30000)

  it('只改 Param 区取值（图与节点参数不变）也不触发重解析', async () => {
    const withParams = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Param:
  seed: 1
Nodes:
  A:
    config:
      nodeRef: echo
`
    useWorkflowStore.getState().setCurrentWorkflow(workflow(withParams))

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(WorkflowCanvas))
    })
    await settle(400)
    const parseAfterMount = spies.parse
    const layoutAfterMount = spies.layout

    await act(async () => {
      useWorkflowStore.getState().updateParam('seed', 42)
    })
    await settle(300)

    expect(spies.parse, 'Param 取值变化不是图结构变化').toBe(parseAfterMount)
    expect(spies.layout, 'Param 取值变化不得重排画布').toBe(layoutAfterMount)

    await act(async () => root.unmount())
  }, 30000)
})
