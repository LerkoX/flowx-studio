// @ts-nocheck — 执行状态可见性（用户 2026-12-07：「失败和运行中的节点只有边缘一点点的颜色，看不到」）
//
// 改造后节点在三个尺度上都带状态信号：
// ① 正常缩放：卡片状态色 tint（background-image 渐变）+ 内描边 2px（视觉 4px）；
// ② 右上角状态角标（运行中旋转圈 / 失败脉冲叉），idle/success 不渲染（避免淹没）；
// ③ 运行中顶部进度条（仅在节点上报了 0~1 的 progress 时显示，不造假 0%）。
// 低缩放 LOD 的占位块上色由 WorkflowCanvas 的 nodeStatusClass + index.css 负责，
// 见 WorkflowCanvas.statusClass.test.tsx。
//
// 本用例直接渲染 GlowNode（不经画布），断言上述三档在本组件内的落地。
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

async function renderNode({ data = nodeData() } = {}) {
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

/** 卡片主体 = 带 inset 高光的那层（角标/选中环都是独立元素） */
function cardStyle(container) {
  const cardEl = [...container.querySelectorAll('div')].find((el) =>
    (el.getAttribute('style') || '').includes('inset 0 1px 0'),
  )
  return cardEl?.getAttribute('style') || ''
}

describe('执行状态可见性：卡片 tint + 内描边', () => {
  it('失败节点：卡片带状态色渐变底 + 2px 内描边（视觉 4px 粗边）', async () => {
    const container = await renderNode({ data: nodeData({ status: 'failed' }) })
    const style = cardStyle(container)
    expect(style, '失败节点必须有状态色 tint（远看可见）').toContain('background-image: linear-gradient')
    expect(style, '失败节点必须有内描边加粗').toContain('inset 0 0 0 2px')
  })

  it('运行中节点：同样带 tint + 内描边', async () => {
    const container = await renderNode({ data: nodeData({ status: 'running' }) })
    const style = cardStyle(container)
    expect(style).toContain('background-image: linear-gradient')
    expect(style).toContain('inset 0 0 0 2px')
  })

  it('成功/空闲节点不铺状态 tint（避免整图铺色干扰）', async () => {
    for (const status of ['idle', 'success']) {
      const container = await renderNode({ data: nodeData({ status }) })
      const style = cardStyle(container)
      expect(style, `${status} 不应有状态 tint`).not.toContain('background-image')
      expect(style, `${status} 不应有状态内描边`).not.toContain('inset 0 0 0 2px')
    }
  })
})

describe('执行状态可见性：右上角角标', () => {
  it('失败节点渲染角标（含叉图标）', async () => {
    const container = await renderNode({ data: nodeData({ status: 'failed' }) })
    const badge = container.querySelector('[data-testid="glow-node-status-badge"]')
    expect(badge, '失败节点必须有角标').toBeTruthy()
    expect(badge?.querySelector('svg'), '角标带图标').toBeTruthy()
  })

  it('运行中节点渲染角标（含旋转图标）', async () => {
    const container = await renderNode({ data: nodeData({ status: 'running' }) })
    const badge = container.querySelector('[data-testid="glow-node-status-badge"]')
    expect(badge).toBeTruthy()
    expect(badge?.querySelector('.animate-spin'), '运行中角标是旋转指示').toBeTruthy()
  })

  it('成功/空闲节点不渲染角标（全图铺绿点会淹没真正要看的节点）', async () => {
    for (const status of ['idle', 'success', 'skipped']) {
      const container = await renderNode({ data: nodeData({ status }) })
      expect(
        container.querySelector('[data-testid="glow-node-status-badge"]'),
        `${status} 不应有角标`,
      ).toBeNull()
    }
  })
})

describe('执行状态可见性：运行进度条', () => {
  it('运行中且有 progress：显示进度条且宽度按比例', async () => {
    const container = await renderNode({
      data: nodeData({
        status: 'running',
        preview: { url: 'http://x/preview/1', progress: 0.42 },
      }),
    })
    const bar = container.querySelector('[data-testid="glow-node-progress"]')
    expect(bar, '运行中必须显示进度条').toBeTruthy()
    const fill = bar?.firstElementChild as HTMLElement
    expect(fill?.style.width).toBe('42%')
  })

  it('运行中但无 progress：不显示进度条（不造假 0%）', async () => {
    const container = await renderNode({ data: nodeData({ status: 'running' }) })
    expect(container.querySelector('[data-testid="glow-node-progress"]')).toBeNull()
  })

  it('已结束节点：即便残留最后一帧 progress 也不显示进度条', async () => {
    const container = await renderNode({
      data: nodeData({
        status: 'success',
        preview: { url: 'http://x/preview/1', progress: 1 },
      }),
    })
    expect(container.querySelector('[data-testid="glow-node-progress"]')).toBeNull()
  })

  it('progress 越界时夹到 0~100%', async () => {
    const container = await renderNode({
      data: nodeData({
        status: 'running',
        preview: { url: 'http://x/preview/1', progress: 1.7 },
      }),
    })
    const fill = container
      .querySelector('[data-testid="glow-node-progress"]')
      ?.firstElementChild as HTMLElement
    expect(fill?.style.width).toBe('100%')
  })
})
