// 节点卡片空态（E2E round4 后续）：无自定义 UI、也没有输入输出的节点，
// 卡片主体不再是一片空白，而是走统一的状态→文案映射（NodeEmptyState）。
//
// 断言要点：
// ① 失败节点主体不复述错误（顶部已有错误摘要条），也不出现「等待执行…」；
// ② 跳过 / 取消 / 成功无产出各自渲染对应文案；
// ③ 空闲（编辑态、未执行）与有输出的节点不出空态。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { ReactFlowProvider } from '@xyflow/react'

import i18n from '@/i18n'
import GlowNode from '@/components/GlowNode'

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as unknown as typeof window.matchMedia
})

let containers: HTMLDivElement[] = []
let roots: Array<ReturnType<typeof createRoot>> = []

beforeEach(() => {
  containers = []
  roots = []
})

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount())
  for (const c of containers) c.remove()
})

async function renderNode(data: Record<string, unknown>) {
  const nodeData = {
    id: 'gen',
    name: '生成',
    status: 'idle',
    direction: 'LR',
    inputs: [],
    outputs: {},
    ...data,
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  containers.push(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => {
    root.render(
      React.createElement(
        ReactFlowProvider,
        null,
        React.createElement(GlowNode, {
          id: nodeData.id,
          type: 'glowNode',
          data: nodeData,
          selected: false,
          dragging: false,
          draggable: false,
          selectable: true,
          deletable: true,
          isConnectable: false,
          zIndex: 1,
          positionAbsoluteX: 0,
          positionAbsoluteY: 0,
        }),
      ),
    )
  })
  return container
}

describe('GlowNode 无 UI 节点空态', () => {
  it('失败节点：不出现「等待执行…」，错误摘要条（顶部）行为保持不变', async () => {
    const message = 'step run failed: command exited with code 1'
    const container = await renderNode({ status: 'failed', errorMessage: message })

    expect(container.textContent).not.toContain('等待执行')
    const errBox = container.querySelector('[data-testid="glow-node-error"]')
    expect(errBox, '顶部错误摘要条仍在').toBeTruthy()
    expect(errBox!.textContent).toContain('step run failed')
    // 失败原因已在顶部展示，主体不重复同一句话
    expect(container.querySelector('[data-testid="glow-node-empty-state"]')).toBeNull()
  })

  it.each([
    ['skipped', 'skipped', 'canvas.emptyState.skipped'],
    ['cancelled', 'cancelled', 'canvas.emptyState.cancelled'],
    ['success', 'successEmpty', 'canvas.emptyState.successEmpty'],
    ['paused', 'paused', 'canvas.emptyState.paused'],
  ])('状态 %s → 空态变体 %s 渲染对应文案', async (status, variant, key) => {
    const container = await renderNode({ status })
    const empty = container.querySelector(`[data-testid="glow-node-empty-state"]`)
    expect(empty, `${status} 应渲染空态`).toBeTruthy()
    expect(empty!.getAttribute('data-empty-variant')).toBe(variant)
    expect(empty!.textContent).toContain(i18n.t(key))
    expect(container.textContent).not.toContain('等待执行')
  })

  it('空闲（编辑态未执行）与有输出的节点不出空态', async () => {
    const idle = await renderNode({ status: 'idle' })
    expect(idle.querySelector('[data-testid="glow-node-empty-state"]')).toBeNull()

    const success = await renderNode({ status: 'success', outputs: { text: 'ok' } })
    expect(success.querySelector('[data-testid="glow-node-empty-state"]')).toBeNull()
  })
})
