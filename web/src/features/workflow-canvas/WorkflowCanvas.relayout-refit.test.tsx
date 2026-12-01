// @ts-nocheck — 回归（perf P-C1）：实测尺寸重排落地后必须按需重新取景。
//
// 事故（E2E round C / exec 2160 回放）：59 节点 / 10 分组的大图，t≈2.5s 初始
// fitView 完成（zoom 0.2052，全部可见）；t≈5s 实测尺寸重排落地，内容包围盒
// 高度 4102 → 13000，zoom 没有跟随 —— 44/59 个节点被挤出视口，用户看到
// 「图突然变得巨大、大部分节点不见了」。
//
// 这里锁定的语义：
// ① 未手动操作时，重排落地（内容尺寸大幅变化）后自动取景一次；
// ② 连续重排（收缩动画期间多轮重排落地）在合并窗口内只取景一次；
// ③ 用户手动平移/缩放后的宽限期内绝不取景（不抢视角）。
// 决策口径的单元测试在 canvasViewport.test.ts；这里验证画布真的接线了。
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

// 取景 spy：fitCanvasToContent 成功路径走 setViewport，失败（jsdom 无视口尺寸）
// 退回 fitView —— 两个都 spy，任一被调即「取景发生」
const rf = vi.hoisted(() => ({
  capturedProps: null,
  fitViewCalls: 0,
  setViewportCalls: 0,
}))

// 可手动 resolve 的布局调用记录
const layout = vi.hoisted(() => ({ calls: [], resolve: null }))
vi.mock('@/features/workflow-canvas/AutoLayout', () => ({
  autoLayout: (nodes, edges) =>
    new Promise((resolve) => {
      layout.calls.push({ nodes, edges, resolve })
    }),
}))

vi.mock('@xyflow/react', async (importOriginal) => {
  const mod = await importOriginal()
  return {
    ...mod,
    ReactFlow: (props) => {
      rf.capturedProps = props
      return React.createElement(mod.ReactFlow, props)
    },
    useReactFlow: () => {
      const real = mod.useReactFlow()
      return {
        ...real,
        fitView: (...args) => {
          rf.fitViewCalls += 1
          return real.fitView(...args)
        },
        setViewport: (...args) => {
          rf.setViewportCalls += 1
          return real.setViewport(...args)
        },
      }
    },
  }
})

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

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
  getWorkflowExecutors: vi.fn(async () => ({
    code: 200,
    data: { source: 'workflow', executors: {}, nodes: {} },
  })),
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
        { id: 'Encode', label: 'Encode' },
        { id: 'SaveImage', label: 'SaveImage' },
        { id: '__end__', label: 'end' },
      ],
      edges: [
        { source: '__start__', target: 'Encode' },
        { source: 'Encode', target: 'SaveImage' },
        { source: 'SaveImage', target: '__end__' },
      ],
    })),
  }
})

// —— 可控测量：ResizeObserver + 节点实测尺寸（展开态 320×400）——
const resizeObservers = []
class MockResizeObserver {
  constructor(cb) {
    this.cb = cb
    this.targets = new Set()
    resizeObservers.push(this)
  }
  observe(el) {
    this.targets.add(el)
  }
  unobserve(el) {
    this.targets.delete(el)
  }
  disconnect() {
    this.targets.clear()
  }
}

beforeAll(() => {
  global.DOMMatrixReadOnly = class {
    constructor(transform) {
      const m = /scale\(([-\d.]+)/.exec(transform || '')
      this.m22 = m ? Number(m[1]) : 1
    }
  }
  global.ResizeObserver = MockResizeObserver
  global.EventSource = MockEventSource
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      if (!this.classList?.contains('react-flow__node')) return 0
      return 320
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      if (!this.classList?.contains('react-flow__node')) return 0
      return 400
    },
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

async function flushResize() {
  await act(async () => {
    resizeObservers.forEach((ro) => {
      const targets = [...ro.targets]
      if (targets.length) ro.cb(targets.map((t) => ({ target: t })), ro)
    })
  })
  await settle(150)
}

// 落地一次布局：位置可由调用方指定偏移量，制造「重排后内容跑远」的场景
function resolveCall(call, yOffset) {
  let y = 0
  call.resolve({
    nodes: call.nodes.map((n) => {
      const positioned = { ...n, position: { x: 0, y: y + yOffset } }
      y += (n.measured?.height ?? 100) + 16
      return positioned
    }),
    edges: call.edges,
  })
}

function resolveAllPending(yOffset = 0) {
  for (const call of layout.calls) {
    if (!call.settled) {
      call.settled = true
      resolveCall(call, yOffset)
    }
  }
}

async function drainLayout(yOffset = 0) {
  for (let i = 0; i < 6; i++) {
    if (!layout.calls.some((c) => !c.settled)) break
    await act(async () => {
      resolveAllPending(yOffset)
    })
    await settle(200)
  }
}

function refitCalls() {
  return rf.fitViewCalls + rf.setViewportCalls
}

import '@/i18n'
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { useWorkflowStore } from '@/stores/workflowStore'

async function renderCanvas() {
  useWorkflowStore.getState().setCurrentWorkflow({
    id: '58',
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
  await settle(300)
  return root
}

describe('重排落地后的自动取景（perf P-C1）', () => {
  afterEach(() => {
    rf.fitViewCalls = 0
    rf.setViewportCalls = 0
    rf.capturedProps = null
  })

  it('① 未手动操作：实测重排落地（内容跑远）后自动取景一次', async () => {
    const root = await renderCanvas()
    // 初始布局（估算尺寸，位置紧凑）全部落地
    await drainLayout(0)
    expect(document.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0)

    // 实测尺寸上报 → 重排在飞
    await flushResize()
    await settle(200)

    // 重排落地：位置整体跑远（等效 bbox 高度暴涨，P-C1 的 4102 → 13000）
    await act(async () => {
      resolveAllPending(8000)
    })
    // 等合并窗口（400ms）+ 余量
    await settle(700)

    expect(refitCalls(), '重排落地后必须自动取景一次').toBeGreaterThanOrEqual(1)

    await act(async () => root.unmount())
  }, 30000)

  it('② 连续两次重排落地在合并窗口内只取景一次', async () => {
    const root = await renderCanvas()
    await drainLayout(0)
    await flushResize()
    await settle(200)

    // 第一次重排落地 → 取景定时器启动（400ms 合并窗口）
    await act(async () => {
      resolveAllPending(8000)
    })
    // 窗口内第二次重排：等一小段（仍在 400ms 合并窗口内）
    await settle(100)
    // 触发新一轮实测重排：伪造第二次 resize（尺寸从 400 → 460）
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        if (!this.classList?.contains('react-flow__node')) return 0
        return 460
      },
    })
    await flushResize()
    await settle(200)
    // 第二次重排落地（仍在第一次的合并窗口附近）
    await act(async () => {
      resolveAllPending(16000)
    })
    // 等合并窗口结束
    await settle(700)

    expect(refitCalls(), '连续重排必须合并成一次取景').toBe(1)

    // 恢复尺寸，避免污染其它用例
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        if (!this.classList?.contains('react-flow__node')) return 0
        return 400
      },
    })
    await act(async () => root.unmount())
  }, 30000)

  it('③ 用户手动平移后的宽限期内不取景（不抢视角）', async () => {
    const root = await renderCanvas()
    await drainLayout(0)
    await flushResize()
    await settle(200)

    // 等过挂载抑制窗口（初始 fitView 的 onMoveStart 不得记成用户操作，
    // 窗口 1500ms）：之后的手动平移才计入宽限期基准
    await settle(1700)
    // 用户正在平移/缩放（onMoveStart 触发）
    expect(typeof rf.capturedProps?.onMoveStart).toBe('function')
    await act(async () => {
      rf.capturedProps.onMoveStart()
    })

    // 重排落地：内容跑远，但用户在宽限期内 → 不得抢视角
    await act(async () => {
      resolveAllPending(8000)
    })
    await settle(700)

    expect(refitCalls(), '宽限期内不得自动取景').toBe(0)

    await act(async () => root.unmount())
  }, 30000)
})
