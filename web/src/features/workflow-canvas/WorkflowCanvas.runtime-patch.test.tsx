// @ts-nocheck — 性能回归（perf P-10 / P-14）：
//
// ① 画布不再订阅整个 nodeRuntimeData 映射：一个节点的预览帧只能命中该节点，
//    其余节点的 data 对象引用必须保持不变（GlowNode 的 memo 才能跳过）。
// ② 定向补丁纯函数的引用语义（未涉及节点保持原引用，无变化返回原数组）。
// ③ 预览帧节流：窗口内多帧合并，只写一次 store，且最后一帧必达。
import { describe, it, expect, vi, beforeAll } from 'vitest'
import React, { memo } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import type { Node } from '@xyflow/react'

// 每次 GlowNode 渲染记一条（id + data 引用）：据此断言「谁重渲染了 / 引用有没有变」
const tracker = vi.hoisted(() => ({ renders: [] }))

vi.mock('@/components/GlowNode', async () => {
  const ReactMod = await import('react')
  const { useWorkflowStore } = await import('@/stores/workflowStore')
  // 与真实 GlowNode 同构：按自己的 id 订阅 store 里的运行期数据切片
  const MockGlowNode = ReactMod.memo((props) => {
    const runtime = useWorkflowStore((s) => s.nodeRuntimeData[props.data.id])
    tracker.renders.push({ id: props.data.id, data: props.data, preview: runtime?.preview })
    return ReactMod.createElement('div', {
      'data-node': String(props.data.id),
      'data-preview': runtime?.preview?.url ?? '',
    })
  })
  return { default: MockGlowNode }
})

const esInstances = []
class MockEventSource {
  constructor(url) {
    this.url = url
    this.listeners = {}
    this.onmessage = null
    this.onerror = null
    esInstances.push(this)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  emit(type, dataObj) {
    const event = { type, data: JSON.stringify(dataObj) }
    this.onmessage?.(event)
    ;(this.listeners[type] || []).forEach((fn) => fn(event))
  }
  close() {}
}

const TEMPLATE_YAML = `Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A:
    config:
      nodeRef: echo
  B:
    config:
      nodeRef: echo
`

const WF_ID = '58'
const EXEC = {
  id: 401,
  workflow_id: 58,
  status: 'success',
  trigger: 'manual',
  started_at: '2026-11-20T03:01:19Z',
}

vi.mock('@/services/workflowService', () => ({
  updateWorkflow: vi.fn(async () => ({ code: 200 })),
  getWorkflowExecutors: vi.fn(async () => ({ code: 200, data: { source: 'workflow', executors: {}, nodes: {} } })),
  getWorkflow: vi.fn(async () => ({ code: 200, data: null })),
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: vi.fn(async () => ({ code: 200, data: EXEC })),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: true, yaml: TEMPLATE_YAML } })),
  getExecutionNodes: vi.fn(async () => ({
    code: 200,
    data: [
      { id: 1, execution_id: 401, node_id: 'A', status: 'success', completed_at: '2026-11-20T03:30:00Z' },
      { id: 2, execution_id: 401, node_id: 'B', status: 'success', completed_at: '2026-11-20T03:31:00Z' },
    ],
  })),
  getExecutionLogs: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecutionMedia: vi.fn(async () => ({ code: 200, data: { media: [] } })),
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
        { id: '__end__', label: 'end' },
      ],
      edges: [
        { source: '__start__', target: 'A' },
        { source: 'A', target: 'B' },
        { source: 'B', target: '__end__' },
      ],
    })),
  }
})

import '@/i18n'
import WorkflowCanvas, {
  syncRuntimeDataForAll,
  syncRuntimeDataForNode,
} from '@/features/workflow-canvas/WorkflowCanvas'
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

function resetState() {
  useWorkflowStore.getState().setCurrentWorkflow({
    id: WF_ID,
    name: 'demo',
    yamlConfig: TEMPLATE_YAML,
    status: 'draft',
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  useWorkflowStore.getState().resetNodeRuntimeData()
  useExecutionStore.setState({
    isExecuting: false,
    runningExecutionId: null,
    runningWorkflowId: null,
    selectedExecutionId: null,
    selectedExecution: null,
    selectedExecutionYaml: null,
  })
}

async function mountCanvas() {
  tracker.renders.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(WorkflowCanvas))
  })
  await settle(600)
  return { container, root }
}

/** 某节点最近一次渲染记录的 data 引用 */
function lastData(id) {
  for (let i = tracker.renders.length - 1; i >= 0; i--) {
    if (tracker.renders[i].id === id) return tracker.renders[i].data
  }
  return undefined
}

function renderCount(id) {
  return tracker.renders.filter((r) => r.id === id).length
}

// ── 定向补丁纯函数 ──────────────────────────────────────────────────────────
describe('syncRuntimeDataFor* 的引用语义', () => {
  const nodeA: Node = { id: 'A', position: { x: 0, y: 0 }, data: { id: 'A' } }
  const nodeB: Node = { id: 'B', position: { x: 0, y: 0 }, data: { id: 'B' } }
  const nodeC: Node = { id: 'C', position: { x: 0, y: 0 }, data: { id: 'C', status: 'running' } }

  it('只替换目标节点，其余节点保持对象引用', () => {
    const nodes = [nodeA, nodeB, nodeC]
    const next = syncRuntimeDataForNode(nodes, 'B', {
      nodeId: 'B',
      inputs: ['in'],
      outputs: { img: '/x.png' },
      status: 'success',
    })

    expect(next).not.toBe(nodes)
    expect(next[0], '未涉及的 A 必须保持引用').toBe(nodeA)
    expect(next[2], '未涉及的 C 必须保持引用').toBe(nodeC)
    expect(next[1], '目标节点必须换新对象').not.toBe(nodeB)
    expect(next[1].data.outputs).toEqual({ img: '/x.png' })
    // 原有字段不丢
    expect(next[1].data.id).toBe('B')
  })

  it('无变化 / 节点不存在时返回原数组（跳过 setNodes 的重渲染）', () => {
    const nodes = [nodeA, nodeB]
    const runtime = { nodeId: 'A', inputs: [], outputs: {}, status: 'success' }
    const first = syncRuntimeDataForNode(nodes, 'A', runtime)
    expect(first).not.toBe(nodes)
    // 同一份运行时数据（字段引用未变）再落一次：必须返回原数组，不触发 setNodes 重渲染
    expect(syncRuntimeDataForNode(first, 'A', runtime)).toBe(first)
    expect(syncRuntimeDataForNode(nodes, 'missing', undefined)).toBe(nodes)
  })

  it('全表兜底同步同样只替换变化的节点，清空时把字段抹掉', () => {
    const nodes = [nodeA, nodeB]
    const withData = syncRuntimeDataForAll(nodes, {
      A: { nodeId: 'A', inputs: [], outputs: { a: '1' }, status: 'success' },
    })
    expect(withData[1], 'B 无运行时数据 → 引用不变').toBe(nodeB)
    expect(withData[0].data.outputs).toEqual({ a: '1' })

    const cleared = syncRuntimeDataForAll(withData, {})
    expect(cleared[0].data.outputs).toBeUndefined()
    expect(cleared[0].data.inputs).toBeUndefined()
  })
})

// ── 集成：单节点预览帧只命中该节点 ─────────────────────────────────────────
describe('nodeRuntimeData 精确订阅（perf P-10）', () => {
  it('一个节点的预览帧不会重渲染其它节点，也不改变它们的 data 引用', async () => {
    resetState()
    const { root } = await mountCanvas()
    const es = esInstances[esInstances.length - 1]

    await act(async () => {
      await selectExecutionAndSync('401')
    })
    await settle(400)

    const dataBBefore = lastData('B')
    expect(dataBBefore, 'B 应已挂载').toBeTruthy()
    const rendersBBefore = renderCount('B')

    // A 的第一帧（此时运行时数据条目数 0→1，画布会做一次全表兜底同步）
    await act(async () => {
      es.emit('node_preview', { execution_id: 401, node_id: 'A', path: '/cache/401/A/f1.png', progress: 0.2 })
    })
    await settle(500)
    expect(
      useWorkflowStore.getState().nodeRuntimeData.A?.preview?.url,
      '预览帧应写入 store',
    ).toContain('f1.png')

    // 记录基线后再来一帧（条目数不变 → 纯订阅路径，不 touch nodes state）
    const dataBBaseline = lastData('B')
    const dataABaseline = lastData('A')
    const rendersBBaseline = renderCount('B')
    const rendersABaseline = renderCount('A')

    await act(async () => {
      es.emit('node_preview', { execution_id: 401, node_id: 'A', path: '/cache/401/A/f2.png', progress: 0.6 })
    })
    await settle(500)

    expect(
      useWorkflowStore.getState().nodeRuntimeData.A?.preview?.url,
      '第二帧应覆盖预览地址',
    ).toContain('f2.png')
    expect(renderCount('A'), '目标节点应重渲染').toBeGreaterThan(rendersABaseline)
    expect(renderCount('B'), '未涉及的节点不得重渲染').toBe(rendersBBaseline)
    expect(lastData('B'), '未涉及的节点 data 引用必须保持不变').toBe(dataBBaseline)
    // 预览帧走 store 订阅，不写回 node.data：目标节点的 data 引用也不应变化
    //（否则画布要重建 nodes 数组，连带 MiniMap/GroupFrames 整片 reconcile）
    expect(lastData('A'), '预览帧不得触发 data 注入（只走 store 订阅）').toBe(dataABaseline)

    await act(async () => root.unmount())
  }, 30000)

  it('同一节点的高频帧在节流窗口内合并，只写一次且最后一帧必达（perf P-14）', async () => {
    resetState()
    const { root } = await mountCanvas()
    const es = esInstances[esInstances.length - 1]

    await act(async () => {
      await selectExecutionAndSync('401')
    })
    await settle(400)

    const seen = []
    const unsub = useWorkflowStore.subscribe((s) => {
      const url = s.nodeRuntimeData.A?.preview?.url
      if (url && seen[seen.length - 1] !== url) seen.push(url)
    })

    await act(async () => {
      // 一个窗口内连发 3 帧（模拟 GPU 生成期 10fps 的推送）
      es.emit('node_preview', { execution_id: 401, node_id: 'A', path: '/cache/401/A/g1.png', progress: 0.1 })
      es.emit('node_preview', { execution_id: 401, node_id: 'A', path: '/cache/401/A/g2.png', progress: 0.2 })
      es.emit('node_preview', { execution_id: 401, node_id: 'A', path: '/cache/401/A/g3.png', progress: 0.3 })
    })
    await settle(600)
    unsub()

    expect(seen.length, '窗口内 3 帧应合并为 1 次写入').toBe(1)
    expect(seen[0], '合并后的那一帧必须是窗口内最后一帧').toContain('g3.png')

    await act(async () => root.unmount())
  }, 30000)
})
