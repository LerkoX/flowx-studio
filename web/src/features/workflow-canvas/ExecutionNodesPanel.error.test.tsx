// @ts-nocheck — 右侧「节点」tab 的失败可解释性（ux B-2）
//
// 审查报告 B-2：执行失败后用户只能在 40+ 节点里自己找红灯；
// `ExecutionNode.error` 早已拿到却从未渲染。本用例断言：
// ① 失败行内展示错误文本（截断 + title 全文）；
// ② 提供「定位」按钮，点击把**该节点 id** 交给画布定位通道；
// ③ 主按钮仍按既有语义过滤该节点日志（不重复造过滤机制）；
// ④ 成功/运行中的行不渲染错误文本。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import '@/i18n'
import ExecutionNodesPanel from '@/features/workflow-canvas/ExecutionNodesPanel'
import { onCanvasFocus } from '@/features/workflow-canvas/canvasFocus'
import { useExecutionStore } from '@/stores/executionStore'

beforeAll(() => {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})

const NODES = [
  {
    id: '1',
    executionId: '9',
    nodeId: 'Load',
    nodeName: '加载模型',
    status: 'success',
    durationMs: 1200,
  },
  {
    id: '2',
    executionId: '9',
    nodeId: 'Gen',
    nodeName: '生成图片',
    status: 'failed',
    durationMs: 53000,
    error:
      'CUDA out of memory: tried to allocate 22.76 GiB (GPU 0; 23.54 GiB total capacity; 20.93 GiB already allocated)',
  },
]

function resetStore() {
  useExecutionStore.setState({
    executionNodes: NODES,
    loadingNodes: false,
    selectedExecutionId: '9',
    logFilter: { nodeFilter: null, searchQuery: '' },
  })
}

async function renderPanel(props = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(ExecutionNodesPanel, props))
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })
  return {
    container,
    text: () => container.textContent || '',
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

describe('ExecutionNodesPanel 失败行可解释', () => {
  beforeEach(() => resetStore())

  it('失败行展示错误文本，成功行不展示', async () => {
    const view = await renderPanel()

    const failedError = view.container.querySelector(
      '[data-testid="execution-node-error-Gen"]',
    )
    expect(failedError, '失败行必须渲染错误文本').toBeTruthy()
    expect(failedError.textContent || '').toContain('CUDA out of memory')
    // 截断显示，完整文本进 title（悬浮看全）
    expect(failedError.getAttribute('title')).toContain('23.54 GiB total capacity')
    expect(failedError.querySelector('.truncate')).toBeTruthy()

    expect(view.container.querySelector('[data-testid="execution-node-error-Load"]')).toBeNull()

    await view.unmount()
  })

  it('「定位」按钮把目标节点 id 交给画布定位通道', async () => {
    const seen = []
    const off = onCanvasFocus((id) => seen.push(id))
    const view = await renderPanel()

    const locate = view.container.querySelector('[data-testid="execution-node-locate-Gen"]')
    expect(locate, '每行都应有定位按钮（失败行更常用）').toBeTruthy()
    await act(async () => {
      locate.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(seen, '定位必须指向该行节点').toEqual(['Gen'])
    // 定位不改日志过滤（过滤是主按钮语义）
    expect(useExecutionStore.getState().logFilter.nodeFilter).toBeNull()

    off()
    await view.unmount()
  })

  it('主按钮仍按既有语义过滤该节点日志并回调切 tab', async () => {
    const onNodeFiltered = vi.fn()
    const view = await renderPanel({ onNodeFiltered })

    const row = [...view.container.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('生成图片'),
    )
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(useExecutionStore.getState().logFilter.nodeFilter).toBe('Gen')
    expect(onNodeFiltered).toHaveBeenCalled()

    await view.unmount()
  })

  it('错误文本点击同样可定位（误点也能用）', async () => {
    const seen = []
    const off = onCanvasFocus((id) => seen.push(id))
    const view = await renderPanel()

    const failedError = view.container.querySelector('[data-testid="execution-node-error-Gen"]')
    await act(async () => {
      failedError.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(seen).toEqual(['Gen'])

    off()
    await view.unmount()
  })
})
