// SSE 通道的可靠性契约（data §3.4）：
//  ① 白名单必须覆盖后端发布的所有事件（漏注册的事件 EventSource 永远不投递，
//     历史上 execution_cancelled 就是这样失联的）；
//  ② 未注册/未知事件不得静默丢弃——至少 debug/warn 记录；
//  ③ 断线重连后必须按执行 id 补齐执行状态与日志（不只是重拉工作流定义）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const getExecution = vi.fn()
const getExecutionLogs = vi.fn()
const getExecutionNodes = vi.fn()

vi.mock('@/services/workflowService', () => ({
  getExecutions: vi.fn(async () => ({ code: 200, data: { items: [], total: 0 } })),
  getExecution: (...a: unknown[]) => getExecution(...a),
  getExecutionYaml: vi.fn(async () => ({ code: 200, data: { hasSnapshot: false } })),
  getExecutionNodes: (...a: unknown[]) => getExecutionNodes(...a),
  getExecutionLogs: (...a: unknown[]) => getExecutionLogs(...a),
}))

import { KNOWN_EVENTS, isKnownEvent, resyncAfterReconnect, useEventStream } from '@/services/eventService'
import { useExecutionStore } from '@/stores/executionStore'

describe('SSE 事件白名单', () => {
  it('包含取消/暂停/恢复与心跳（后端会发布的全部类型）', () => {
    for (const type of [
      'execution.started',
      'execution.completed',
      'execution.updated',
      'execution.log',
      'execution_start',
      'execution_complete',
      'execution_paused',
      'execution_resumed',
      'execution_cancelled',
      'node_start',
      'node_complete',
      'node_preview',
      'workflow.created',
      'workflow.updated',
      'workflow.deleted',
      'node.created',
      'node.updated',
      'node.deleted',
      'executor.created',
      'executor.updated',
      'executor.deleted',
      'ping',
    ]) {
      expect(KNOWN_EVENTS).toContain(type)
    }
    expect(isKnownEvent('execution_cancelled')).toBe(true)
    expect(isKnownEvent('some.unknown_event')).toBe(false)
  })
})

// ── 重连对账（store 侧行为）────────────────────────────────────────────────
describe('resyncAfterReconnect', () => {
  beforeEach(() => {
    getExecution.mockReset()
    getExecutionLogs.mockReset()
    getExecutionNodes.mockReset()
    useExecutionStore.getState().clearLogs()
    useExecutionStore.setState({
      selectedExecutionId: null,
      selectedExecution: null,
      isExecuting: false,
      runningExecutionId: null,
      executionNodes: [],
      loadingLogs: false,
      loadingNodes: false,
      loadingOlder: false,
    })
  })

  it('无选中执行时不请求任何接口', async () => {
    await resyncAfterReconnect()
    expect(getExecution).not.toHaveBeenCalled()
    expect(getExecutionLogs).not.toHaveBeenCalled()
  })

  it('有选中执行时按 id 拉执行详情与日志（缺口补齐）', async () => {
    useExecutionStore.setState({ selectedExecutionId: '201' })
    getExecution.mockResolvedValueOnce({
      code: 200,
      data: {
        id: 201,
        workflow_id: 7,
        status: 'running',
        trigger: 'manual',
        created_at: new Date().toISOString(),
      },
    })
    getExecutionNodes.mockResolvedValueOnce({ code: 200, data: [] })
    getExecutionLogs.mockResolvedValueOnce({
      code: 200,
      data: {
        items: [
          {
            id: 1,
            execution_id: 201,
            node_id: 'N',
            node_name: 'N',
            level: 'info',
            message: 'backfilled',
            output: '',
            timestamp: new Date().toISOString(),
          },
        ],
        total: 1,
        limit: 300,
        offset: 0,
        has_more: false,
      },
    })

    await resyncAfterReconnect()

    expect(getExecution).toHaveBeenCalledWith('201')
    expect(getExecutionLogs).toHaveBeenCalledWith('201', expect.objectContaining({ order: 'desc' }))
    const state = useExecutionStore.getState()
    expect(state.selectedExecution?.status).toBe('running')
    expect(state.executionLog.map((l) => l.message)).toEqual(['backfilled'])
  })

  it('对账失败不抛出（不能拖垮重连流程）', async () => {
    useExecutionStore.setState({ selectedExecutionId: '201' })
    getExecution.mockRejectedValueOnce(new Error('boom'))
    await expect(resyncAfterReconnect()).resolves.toBeUndefined()
  })
})

// ── 重连钩子接线（useEventStream.onopen）─────────────────────────────────
class MockEventSource {
  url: string
  listeners: Record<string, Array<(e: MessageEvent) => void>> = {}
  onmessage: ((e: MessageEvent) => void) | null = null
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  static instances: MockEventSource[] = []
  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners[type] ||= []
    this.listeners[type].push(fn)
  }
  close() {}
  emit(type: string, data: unknown) {
    const evt = { type, data: JSON.stringify(data) } as MessageEvent
    ;(this.listeners[type] || []).forEach((fn) => fn(evt))
  }
}

function Harness({ onReconnect }: { onReconnect: () => void }) {
  useEventStream('/api/v1/events', () => {}, onReconnect)
  return null
}

describe('useEventStream 重连', () => {
  const original = globalThis.EventSource
  let root: ReturnType<typeof createRoot> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    MockEventSource.instances = []
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource
    getExecution.mockReset()
    getExecutionLogs.mockReset()
    getExecutionNodes.mockReset()
    useExecutionStore.getState().clearLogs()
    useExecutionStore.setState({
      selectedExecutionId: null,
      selectedExecution: null,
      isExecuting: false,
      runningExecutionId: null,
      executionNodes: [],
      loadingLogs: false,
      loadingNodes: false,
      loadingOlder: false,
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    root = null
    container = null
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = original
  })

  it('首次连接不触发重连回调；断开后重连同时补执行状态与调用方回调', async () => {
    const onReconnect = vi.fn()
    useExecutionStore.setState({ selectedExecutionId: '201' })
    getExecution.mockResolvedValue({ code: 200, data: null })
    getExecutionNodes.mockResolvedValue({ code: 200, data: [] })
    getExecutionLogs.mockResolvedValue({ code: 200, data: { items: [], total: 0, has_more: false } })

    act(() => root!.render(<Harness onReconnect={onReconnect} />))
    const es = MockEventSource.instances[0]
    expect(es).toBeTruthy()

    // 首次 open：不该当成重连
    act(() => es.onopen?.())
    expect(onReconnect).not.toHaveBeenCalled()
    expect(getExecution).not.toHaveBeenCalled()

    // error → open：浏览器自动重连成功
    act(() => es.onerror?.())
    await act(async () => {
      es.onopen?.()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(onReconnect).toHaveBeenCalledTimes(1)
    // 内置对账：按选中执行 id 拉详情 + 日志
    expect(getExecution).toHaveBeenCalledWith('201')
    expect(getExecutionLogs).toHaveBeenCalledWith('201', expect.anything())
  })

  it('心跳 ping 帧不分发给业务处理器', () => {
    const onEvent = vi.fn()
    function H() {
      useEventStream('/api/v1/events', onEvent)
      return null
    }
    act(() => root!.render(<H />))
    const es = MockEventSource.instances[0]
    act(() => es.emit('ping', {}))
    expect(onEvent).not.toHaveBeenCalled()
    act(() => es.emit('execution_cancelled', { execution_id: 7 }))
    expect(onEvent).toHaveBeenCalledWith('execution_cancelled', { execution_id: 7 })
  })
})
