// @ts-nocheck — 节点选中态视觉 + 失败原因摘要（E2E round2 / ux B-2）
//
// 事故 ①：点击节点后 `document.querySelectorAll('.react-flow__node.selected').length === 0`，
// 且节点毫无视觉反馈——用户点了一大堆节点，看不出到底选中了谁。
// 事故 ②：执行失败后节点卡片仍显示「等待执行…」，错误文本（ExecutionNode.error）
// 拿在手里却从未渲染。
//
// 本用例直接渲染 GlowNode（不经画布），断言：
// ① selected=true 时出现主题色选中环 + 角标 + data-selected 标记；
// ② 选中环的样式必须走主题变量（--brand-*），不得硬编码色值；
// ③ 失败节点渲染错误摘要（截断 + title 全文）与⚠图标；非失败节点不渲染。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { ReactFlowProvider } from '@xyflow/react'

import '@/i18n'
import GlowNode from '@/components/GlowNode'

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})

let containers = []
let roots = []

afterEach(async () => {
  for (const root of roots) {
    await act(async () => root.unmount())
  }
  for (const c of containers) c.remove()
  roots = []
  containers = []
})

beforeEach(() => {
  containers = []
  roots = []
})

function nodeData(extra = {}) {
  return {
    id: 'Gen',
    name: '生成图片',
    status: 'idle',
    direction: 'LR',
    inputs: [],
    outputs: {},
    ...extra,
  }
}

/** GlowNode 依赖 xyflow store（概览缩放/Handle 上下文），需包一层 Provider */
async function renderNode({ selected = false, data = nodeData() } = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  containers.push(container)
  roots.push(root)
  await act(async () => {
    root.render(
      React.createElement(
        ReactFlowProvider,
        null,
        React.createElement(GlowNode, {
          id: data.id,
          type: 'glowNode',
          data,
          selected,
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

describe('GlowNode 选中态视觉', () => {
  it('选中时渲染主题色选中环 + 角标（走 --brand-* 变量，不硬编码颜色）', async () => {
    const container = await renderNode({ selected: true })

    const marked = container.querySelector('[data-selected="true"]')
    expect(marked, '选中节点必须带 data-selected 标记').toBeTruthy()

    const ring = container.querySelector('[data-testid="glow-node-selected-ring"]')
    expect(ring, '选中节点必须有可见描边/外发光').toBeTruthy()
    const ringStyle = ring.getAttribute('style') || ''
    // 主题兼容：颜色只能来自主题变量，硬编码色值在浅色/深色其中一套下必然失效
    expect(ringStyle).toContain('var(--brand-primary)')
    expect(ringStyle).toContain('var(--brand-secondary)')

    expect(container.querySelector('[data-testid="glow-node-selected-badge"]')).toBeTruthy()
  })

  it('未选中时不渲染选中环', async () => {
    const container = await renderNode({ selected: false })
    expect(container.querySelector('[data-selected="true"]')).toBeNull()
    expect(container.querySelector('[data-testid="glow-node-selected-ring"]')).toBeNull()
  })

  it('选中不覆盖运行/失败状态光晕（阴影分层合成）', async () => {
    const container = await renderNode({
      selected: true,
      data: nodeData({ status: 'failed' }),
    })
    // 卡片 = 带 inset 高光的那层（选中环/角标/光晕层都是独立 div）
    const cardEl = [...container.querySelectorAll('div')].find((el) =>
      (el.getAttribute('style') || '').includes('inset 0 1px 0'),
    )
    const style = cardEl?.getAttribute('style') || ''
    expect(style, '卡片应当渲染为带阴影的节点主体').toContain('box-shadow')
    // 状态色取当前主题的 --status-* 同源色板（深色 #fb7185 / 浅色 #e11d48），
    // 断言「状态光晕与内描边都在」而不钉死某个色值：断言的是「选中不吃掉
    // 状态信号」这条行为，色值随主题/色板演化不应让测试失效
    expect(style, '选中的失败节点仍要保留失败光晕').toContain('16px -1px')
    expect(style, '选中的失败节点保内描边（视觉 4px）').toContain('inset 0 0 0 2px')
    expect(style, '选中环同时存在').toContain('var(--brand-primary)')
  })
})

describe('GlowNode 失败原因摘要（ux B-2）', () => {
  it('失败节点展示错误摘要（截断显示 + title 全文）与⚠图标', async () => {
    const message = 'CUDA out of memory: tried to allocate 22.76 GiB (GPU 0; 23.54 GiB total)'
    const container = await renderNode({
      data: nodeData({ status: 'failed', errorMessage: message }),
    })

    const box = container.querySelector('[data-testid="glow-node-error"]')
    expect(box, '失败节点必须展示错误摘要').toBeTruthy()
    expect(box.getAttribute('title')).toBe(message)
    expect(box.textContent || '').toContain('CUDA out of memory')
    // 截断靠 line-clamp，不截断字符串本身（悬浮 title 给全文）
    expect(box.querySelector('.line-clamp-2')).toBeTruthy()
    // 区分性图标（状态芯片 + 错误框各一个 AlertTriangle）
    expect(box.querySelector('svg'), '错误摘要应带图标').toBeTruthy()
    expect(container.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2)
  })

  it('成功/空闲节点即使带历史错误文本也不渲染错误框', async () => {
    const success = await renderNode({
      data: nodeData({ status: 'success', errorMessage: '上一次失败的旧文本' }),
    })
    expect(success.querySelector('[data-testid="glow-node-error"]')).toBeNull()

    const idle = await renderNode({ data: nodeData({ status: 'idle' }) })
    expect(idle.querySelector('[data-testid="glow-node-error"]')).toBeNull()
  })

  it('失败但无错误文本时不渲染空错误框（只有状态芯片的⚠）', async () => {
    const container = await renderNode({ data: nodeData({ status: 'failed' }) })
    expect(container.querySelector('[data-testid="glow-node-error"]')).toBeNull()
    expect(container.textContent).toContain('failed')
  })
})
