// @ts-nocheck — 回归（perf P-5 竞态）：布局代次令牌保证「后发者优先、过期结果不写回」。
//
// 事故背景（E2E round4 / exec 2160）：画布有两条独立的布局通路——
// ① 图重建（解析 effect，节点还没有实测尺寸，按估算尺寸布局）
// ② 实测尺寸重排（ResizeObserver 上报后防抖 120ms 再布局）
// 两条通路各 await 一次异步布局，谁先返回谁先写位置。实测序列是：
// 解析布局先超时降级出紧凑布局（落地）→ 随后实测重排的 ELK 长带结果又把它盖掉，
// 最终画布是 20626×6309 的长带；反过来，旧请求晚到也会把新结果盖成旧位置。
//
// 约定（这里锁定的语义）：
// ① 每次**发起**布局领一张单调递增的票，落地时票号不得小于已落地的最大票号；
// ② 过期结果（票号更小）被丢弃，画布位置保持不变，并打一条 warn 便于排查。
import { describe, it, expect, vi, beforeAll } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

// 可控布局：每次调用挂起一个 Promise，由用例决定落地顺序与坐标
const layout = vi.hoisted(() => ({ calls: [] }))
vi.mock('@/features/workflow-canvas/AutoLayout', () => ({
  autoLayout: (nodes, edges) =>
    new Promise((resolve) => {
      layout.calls.push({ nodes, edges, resolve, settled: false })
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

// 结构签名变化：触发一次新的图重建（解析 effect）与一次新的布局请求
const TEMPLATE_YAML_V2 = TEMPLATE_YAML.replace('stateDiagram-v2', 'stateDiagram-v2\n    Encode --> SaveImage')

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

// —— 可控测量 ——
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

const dims = { height: 400 }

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
      return dims.height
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
  await settle(200)
}

// 落地一次布局：所有节点排成一行，y 用「调用序号 × 1000」编码，
// 这样画布上的 y 坐标能反推「最终采用的是哪一次布局」
function resolveCall(index) {
  const call = layout.calls[index]
  if (!call || call.settled) return
  call.settled = true
  const y = (index + 1) * 1000
  call.resolve({
    nodes: call.nodes.map((n) => ({ ...n, position: { x: 0, y } })),
    edges: call.edges,
    timeoutMs: 5000,
  })
}

function pendingCallIndexes() {
  const out = []
  layout.calls.forEach((call, i) => {
    if (!call.settled) out.push(i)
  })
  return out
}

async function drainLayout() {
  for (let round = 0; round < 8; round++) {
    const pending = pendingCallIndexes()
    if (pending.length === 0) break
    await act(async () => {
      pending.forEach(resolveCall)
    })
    await settle(200)
  }
}

function nodeTop(id) {
  const el = document.querySelector(`.react-flow__node[data-id="${id}"]`)
  if (!el) return null
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(el.style.transform || '')
  return m ? Number(m[2]) : null
}

import '@/i18n'
import WorkflowCanvas from '@/features/workflow-canvas/WorkflowCanvas'
import { useWorkflowStore } from '@/stores/workflowStore'

describe('画布布局的竞态守卫（布局代次令牌）', () => {
  it('先发起、后返回的旧布局被丢弃（不覆盖已落地的新布局）', async () => {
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
    await flushResize()
    await drainLayout()
    expect(document.querySelectorAll('.react-flow__node').length, '节点应已挂载').toBeGreaterThan(0)

    const base = layout.calls.length

    // ① 改动 YAML 结构 → 图重建 → 发起「旧布局」（用估算尺寸，票号更小）
    await act(async () => {
      useWorkflowStore.getState().setCurrentWorkflow({
        id: '58',
        name: 'demo',
        yamlConfig: TEMPLATE_YAML_V2,
        status: 'draft',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    })
    await settle(300)
    const parseCallIndex = pendingCallIndexes().find((i) => i >= base)
    expect(parseCallIndex, '图重建应发起一次布局').toBeTruthy()

    // ② 节点尺寸变化 → 实测尺寸重排（防抖 120ms）→ 发起「新布局」（票号更大）
    dims.height = 420
    await flushResize()
    const relayoutCallIndex = pendingCallIndexes().find((i) => i > parseCallIndex)
    expect(relayoutCallIndex, '尺寸变化应触发一次实测重排布局').toBeTruthy()

    // ③ 新布局先落地：画布采用它的坐标
    await act(async () => {
      resolveCall(relayoutCallIndex)
    })
    await settle(300)
    const afterNew = nodeTop('Encode')
    expect(afterNew, '新布局落地后节点应已定位').not.toBeNull()
    expect(afterNew).toBe((relayoutCallIndex + 1) * 1000)

    // ④ 旧布局（票号更小）晚到：必须被丢弃，画布位置不得回退
    await act(async () => {
      resolveCall(parseCallIndex)
    })
    await settle(300)
    expect(nodeTop('Encode'), '过期布局结果被写回，覆盖了新布局的位置').toBe(afterNew)

    await act(async () => root.unmount())
  }, 40000)

  it('后发布局即使最后落地也能生效（求新者优先，不是求先者优先）', async () => {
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
    await flushResize()
    await drainLayout()

    const base = layout.calls.length

    // 旧布局（解析）先落地
    await act(async () => {
      useWorkflowStore.getState().setCurrentWorkflow({
        id: '58',
        name: 'demo',
        yamlConfig: TEMPLATE_YAML_V2,
        status: 'draft',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    })
    await settle(300)
    const parseCallIndex = pendingCallIndexes().find((i) => i >= base)
    expect(parseCallIndex, '图重建应发起一次布局').toBeTruthy()
    await act(async () => {
      resolveCall(parseCallIndex)
    })
    await settle(300)
    expect(nodeTop('Encode')).toBe((parseCallIndex + 1) * 1000)

    // 新布局（实测重排）后发起、后落地 → 仍然必须生效
    // （尺寸变化可能触发多次重排，全部按发起顺序落地，最终以最后一票为准）
    dims.height = 460
    await flushResize()
    const newer = pendingCallIndexes().filter((i) => i > parseCallIndex)
    expect(newer.length, '尺寸变化应触发一次实测重排布局').toBeGreaterThan(0)
    for (const index of newer) {
      await act(async () => {
        resolveCall(index)
      })
      await settle(150)
    }
    const lastIndex = layout.calls.length - 1
    const lastPending = pendingCallIndexes()
    if (lastPending.length > 0) {
      for (const index of lastPending) {
        await act(async () => {
          resolveCall(index)
        })
        await settle(150)
      }
    }
    const appliedIndex = lastPending.length > 0 ? lastPending[lastPending.length - 1] : lastIndex
    expect(nodeTop('Encode'), '后发布局被误判为过期而丢弃').toBe((appliedIndex + 1) * 1000)

    await act(async () => root.unmount())
  }, 40000)

  it('被 superseded 的解析布局限量重发并最终落地（新图结构不丢失）', async () => {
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
    await flushResize()
    await drainLayout()

    const base = layout.calls.length

    // ① 图重建 → 解析布局（旧票）在飞
    await act(async () => {
      useWorkflowStore.getState().setCurrentWorkflow({
        id: '58',
        name: 'demo',
        yamlConfig: TEMPLATE_YAML_V2,
        status: 'draft',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    })
    await settle(300)
    const parseCallIndex = pendingCallIndexes().find((i) => i >= base)
    expect(parseCallIndex, '图重建应发起一次布局').toBeTruthy()

    // ② 实测重排（新票）先落地
    dims.height = 480
    await flushResize()
    const relayoutCallIndex = pendingCallIndexes().find((i) => i > parseCallIndex)
    expect(relayoutCallIndex, '尺寸变化应触发一次实测重排布局').toBeTruthy()
    await act(async () => {
      resolveCall(relayoutCallIndex)
    })
    await settle(300)
    const afterRelayout = nodeTop('Encode')
    expect(afterRelayout).toBe((relayoutCallIndex + 1) * 1000)

    // ③ 旧解析布局晚到：按「后发者优先」被丢弃，但必须限量重发（不能把新图结构丢掉）
    await act(async () => {
      resolveCall(parseCallIndex)
    })
    await settle(300)
    const reissued = pendingCallIndexes().filter((i) => i > relayoutCallIndex)
    expect(reissued.length, '被 superseded 的解析布局应重发一次').toBe(1)
    expect(nodeTop('Encode'), '重发未落地前画布保持重排结果').toBe(afterRelayout)

    // ④ 重发的解析布局（当前最大票）落地 → 新图最终画出来
    await act(async () => {
      resolveCall(reissued[0])
    })
    await settle(300)
    expect(nodeTop('Encode'), '重发的解析布局必须最终生效').toBe((reissued[0] + 1) * 1000)

    await act(async () => root.unmount())
  }, 40000)
})
