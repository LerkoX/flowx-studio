// @ts-nocheck — 回归：概览模式切换引起的实测尺寸抖动不得触发全图 ELK 重排。
// 事故：放大跨过概览退出阈值（桌面 0.82）时 GlowNode 显示形态突变（概览行
// 增删、标题行数变化），节点实测高度抖动 20~45px → measuredSizeKey 换代 →
// 全图 ELK 重排把用户正在看的节点搬到新坐标，视野「跳到其他地方」。
// 修复：概览切换后 OVERVIEW_TOGGLE_RELAYOUT_SUPPRESS_MS 窗口内的尺寸换代
// 直接记账吸收，不跑重排；窗口外的正常尺寸变化（展开/收起、媒体加载）照常重排。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

// 可手动 resolve 的布局调用记录
const layout = vi.hoisted(() => ({ calls: [] }))
vi.mock('@/features/workflow-canvas/AutoLayout', () => ({
  autoLayout: (nodes, edges) =>
    new Promise((resolve) => {
      layout.calls.push({ nodes, edges, resolve })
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
  // 不返回 ui 配置：节点走原生外壳，估算尺寸恒为 220x100，与实测尺寸明显不同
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

// —— 可控测量：节点实测高度可变（模拟概览切换导致的显示形态抖动）——
const mockSize = vi.hoisted(() => ({ height: 400 }))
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
      return mockSize.height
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

// 触发所有 ResizeObserver 回调：模拟浏览器把节点真实尺寸上报给 React Flow
async function flushResize() {
  await act(async () => {
    resizeObservers.forEach((ro) => {
      const targets = [...ro.targets]
      if (targets.length) ro.cb(targets.map((t) => ({ target: t })), ro)
    })
  }
  )
  await settle(150)
}

// 用 mock 收到的节点尺寸排一列，位置可反推布局用的是哪一代尺寸
function resolveLayoutCall(index) {
  const call = layout.calls[index]
  let y = 0
  const nodes = call.nodes.map((n) => {
    const positioned = { ...n, position: { x: 0, y } }
    y += (n.measured?.height ?? 100) + 16
    return positioned
  })
  call.resolve({ nodes, edges: call.edges })
}

function resolveAllPending() {
  for (let i = 0; i < layout.calls.length; i++) {
    if (!layout.calls[i].settled) {
      layout.calls[i].settled = true
      resolveLayoutCall(i)
    }
  }
}

async function drainLayout() {
  for (let i = 0; i < 6; i++) {
    if (!layout.calls.some((c) => !c.settled)) break
    await act(async () => {
      resolveAllPending()
    })
    await settle(200)
  }
}

function rankGap() {
  const top = (id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!el) return null
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(el.style.transform || '')
    return m ? Number(m[2]) : null
  }
  const a = top('Encode')
  const b = top('SaveImage')
  if (a === null || b === null) return null
  return b - a
}

import '@/i18n'
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { useWorkflowStore } from '@/stores/workflowStore'
import { __noteOverviewToggleForTest } from '@/features/workflow-canvas/useCanvasOverview'

describe('概览切换引起的尺寸抖动不触发重排', () => {
  beforeEach(() => {
    layout.calls.length = 0
    mockSize.height = 400
    __noteOverviewToggleForTest(0)
  })

  it('切换窗口内尺寸换代被记账吸收；窗口外尺寸变化照常重排', async () => {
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
    await drainLayout()

    // ResizeObserver 上报实测尺寸 320x400 → 实测重排落地（基线：400+16=416）
    await flushResize()
    await settle(200)
    await drainLayout()
    expect(rankGap(), '基线：实测重排已按 400 高度落地').toBe(416)
    const baselineCalls = layout.calls.length

    // —— 正例：概览切换瞬间尺寸抖动（400→360），不得触发重排 ——
    __noteOverviewToggleForTest() // 记录「刚刚发生了概览切换」
    mockSize.height = 360
    await flushResize()
    await settle(400)
    expect(
      layout.calls.length,
      '概览切换窗口内的尺寸换代不得发起 ELK 重排'
    ).toBe(baselineCalls)
    expect(rankGap(), '节点位置必须原地不动').toBe(416)

    // —— 反例：抑制窗口外的正常尺寸变化（360→420）照常触发重排 ——
    __noteOverviewToggleForTest(0) // 概览切换已是很久以前
    mockSize.height = 420
    await flushResize()
    await settle(400)
    expect(
      layout.calls.length,
      '抑制不得误伤正常尺寸变化：窗口外必须照常重排'
    ).toBeGreaterThan(baselineCalls)
    await drainLayout()
    expect(rankGap(), '窗口外重排按新实测高度落地（420+16=436）').toBe(436)

    await act(async () => root.unmount())
  }, 30000)
})
