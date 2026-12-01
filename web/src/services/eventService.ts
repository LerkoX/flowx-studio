import { useEffect, useRef } from 'react'
import { useExecutionStore } from '@/stores/executionStore'

export type EventHandler = (type: string, data: unknown) => void

// 后端 SSE 发送的是命名事件（event: <type>），EventSource 的 onmessage
// 只能收到无名字段的消息，命名事件必须逐个 addEventListener 注册。
//
// ⚠️ 这个列表必须覆盖后端会发布的所有类型：漏注册的事件**永远不会到达**
//（后端照常发布、前端也有处理分支，但 EventSource 根本不会投递——历史上
// execution_cancelled 就是这样失联的）。后端与前端的一致性由
// internal/handler/sse_event_whitelist_test.go 的契约测试守住，新增事件时
// 两边都要加。
export const KNOWN_EVENTS = [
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
  // 服务端 30s 心跳（保活 + 判定连接健康），业务侧无需处理
  'ping',
]

const KNOWN_EVENT_SET = new Set(KNOWN_EVENTS)

/** 该事件类型是否在前端白名单内（不在白名单的命名事件 EventSource 不会投递） */
export function isKnownEvent(type: string): boolean {
  return KNOWN_EVENT_SET.has(type)
}

// 调试开关：FLOWX_SSE_DEBUG=1 或 localStorage.flowxSseDebug='1' 时打印每帧。
// 生产默认安静，但**未知事件一律按 debug 记录**——不允许静默丢弃（排查
// 「某个事件为什么没生效」时，日志里至少要能看到它到达过）。
const debugEnabled = (() => {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('flowxSseDebug') === '1') return true
  } catch {
    /* 隐私模式下 localStorage 可能抛错 */
  }
  try {
    return import.meta.env?.VITE_SSE_DEBUG === '1'
  } catch {
    return false
  }
})()

function logEvent(type: string, known: boolean) {
  if (!debugEnabled && known) return
  const logger = known ? console.debug : console.warn
  logger(`[sse] ${known ? '' : 'unregistered '}event: ${type}`)
}

// 后端 event.Event 未定义 json tag，序列化结果为 {"Type":..., "Data":...}，
// 这里同时兼容小写键与裸数据（per-execution stream 端点直接序列化 Data）
function parseEventPayload(event: MessageEvent): { type: string; data: unknown } {
  try {
    const payload = JSON.parse(event.data)
    const type = payload?.Type ?? payload?.type ?? event.type
    const data = payload?.Data ?? payload?.data ?? payload
    return { type, data }
  } catch {
    return { type: event.type, data: event.data }
  }
}

/**
 * 断线重连后的执行状态对账。
 *
 * 断线期间的事件（node_complete / execution.log / execution_completed）不会补发，
 * 只重拉工作流定义会留下「执行早已结束、页面还显示运行中」「日志缺一段」的旧状态。
 * 这里按当前选中的执行 id 拉一次执行详情 + 缺口日志（after_id 游标），
 * 由 store 侧负责去重与状态收敛（见 executionStore.resyncSelectedExecution）。
 *
 * 无选中执行时是空操作；失败只记日志，不抛错（不能拖垮 SSE 重连流程）。
 */
export async function resyncAfterReconnect(): Promise<void> {
  try {
    const store = useExecutionStore.getState()
    const id = store.selectedExecutionId
    if (!id) return
    await store.resyncSelectedExecution(id)
  } catch (error) {
    console.error('Failed to resync execution state after SSE reconnect:', error)
  }
}

// onReconnect：SSE 断线后由浏览器自动重连成功时回调（首次连接不触发）。
// 断线期间错过的事件不会补发，调用方应借此主动重拉关注的数据（如当前工作流
// 定义），否则页面会一直持有旧状态（曾导致陈旧页整量 PUT 覆盖他端新修改）。
// 执行状态与日志的对账（resyncAfterReconnect）在此处内置执行，调用方不必重复实现。
export function useEventStream(url: string, onEvent: EventHandler, onReconnect?: () => void) {
  const handlerRef = useRef(onEvent)
  handlerRef.current = onEvent
  const reconnectRef = useRef(onReconnect)
  reconnectRef.current = onReconnect

  useEffect(() => {
    const es = new EventSource(url)
    let hadError = false

    const handle = (event: MessageEvent) => {
      const { type, data } = parseEventPayload(event)
      logEvent(type, isKnownEvent(type))
      if (type === 'ping') return
      handlerRef.current(type, data)
    }

    es.onmessage = handle
    KNOWN_EVENTS.forEach((t) => es.addEventListener(t, handle as EventListener))

    es.onopen = () => {
      if (hadError) {
        hadError = false
        // 先补执行状态与日志缺口（内置），再交给调用方做它自己的刷新
        void resyncAfterReconnect()
        reconnectRef.current?.()
      }
    }
    es.onerror = () => {
      // 自动重连由浏览器 EventSource 处理；标记断线以便重连后补一次重同步
      hadError = true
    }

    return () => es.close()
  }, [url])
}

export class EventBusClient {
  private es: EventSource | null = null
  private handlers = new Set<EventHandler>()

  constructor(private url: string) {}

  connect() {
    if (this.es) return
    this.es = new EventSource(this.url)
    const handle = (event: MessageEvent) => {
      const { type, data } = parseEventPayload(event)
      logEvent(type, isKnownEvent(type))
      if (type === 'ping') return
      this.handlers.forEach((h) => h(type, data))
    }
    this.es.onmessage = handle
    KNOWN_EVENTS.forEach((t) => this.es!.addEventListener(t, handle as EventListener))
  }

  disconnect() {
    this.es?.close()
    this.es = null
  }

  subscribe(handler: EventHandler) {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }
}

export const eventBus = new EventBusClient('/api/v1/events')
