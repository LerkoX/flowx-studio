// 日志面板窗口化 + 省略提示的渲染回归测试（P0）
// 断言：默认只渲染最后 RENDER_WINDOW（1500）行；被 store 环形窗口裁掉的条数
// 必须在界面上显式可见（不允许静默丢日志）。
// @ts-nocheck — 与仓库内其它组件测试一致，测试里用 createRoot 直渲、不引 testing-library
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import '@/i18n'
import LogViewer from '@/components/LogViewer'
import { useExecutionStore, MAX_LIVE_LOGS } from '@/stores/executionStore'
import type { ExecutionLog } from '@/types/execution'

const RENDER_WINDOW = 1500

function makeLog(i: number): ExecutionLog {
  return {
    id: `l${i}`,
    executionId: 1,
    nodeName: 'node',
    level: 'INFO',
    message: `line-${i}`,
    timestamp: new Date(1_700_000_000_000 + i),
  }
}

let container: HTMLDivElement | null = null
let root: ReturnType<typeof createRoot> | null = null

function renderWith(state: Partial<ReturnType<typeof useExecutionStore.getState>>) {
  useExecutionStore.setState(state)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root!.render(<LogViewer />)
  })
  return container
}

describe('LogViewer 窗口化与省略提示', () => {
  beforeEach(() => {
    useExecutionStore.setState({
      executionLog: [],
      logsTotal: 0,
      droppedFromFront: 0,
      executionNodes: [],
    })
  })

  afterEach(() => {
    act(() => {
      root?.unmount()
    })
    container?.remove()
    root = null
    container = null
  })

  it('日志多于窗口时只渲染最近的行（早期行不进 DOM）', () => {
    const logs = Array.from({ length: MAX_LIVE_LOGS }, (_, i) => makeLog(i))
    const el = renderWith({ executionLog: logs, logsTotal: MAX_LIVE_LOGS })

    const text = el.textContent || ''
    expect(text).toContain(`line-${MAX_LIVE_LOGS - 1}`)
    // 窗口外的更早日志不渲染（仍留在 store 里，上翻可释放）
    expect(text).not.toContain('line-0')
    expect(text).toContain(`上方还有 ${MAX_LIVE_LOGS - RENDER_WINDOW} 条已加载日志`)
  })

  it('store 裁剪掉的条数在状态栏与顶部提示里显式展示', () => {
    const logs = Array.from({ length: RENDER_WINDOW }, (_, i) => makeLog(i))
    const el = renderWith({
      executionLog: logs,
      logsTotal: RENDER_WINDOW + 321,
      droppedFromFront: 321,
    })

    const text = el.textContent || ''
    expect(text).toContain('更早的 321 条日志已省略')
  })

  it('未裁剪时不显示省略提示', () => {
    const el = renderWith({
      executionLog: Array.from({ length: 10 }, (_, i) => makeLog(i)),
      logsTotal: 10,
    })
    expect(el.textContent || '').not.toContain('已省略')
  })
})
