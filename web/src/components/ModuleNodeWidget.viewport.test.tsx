// @ts-nocheck — 性能回归（perf P-13）：widget 视口门控。
//
// 大图里 50~200 个媒体/3D widget 全部常驻会持续抢主线程与 GPU（示例 widget 在
// mount 后就启动 rAF + setInterval 轮询）。门控语义：
// ① 不在视口附近 → 不挂载 widget，只渲染**等尺寸占位**（尺寸变化会触发画布重排）；
// ② 进入视口（含 300px 预加载余量）→ 挂载；
// ③ 滚出视口 → 卸载（widget 的 unmount 清理 rAF/定时器）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import '@/i18n'
import ModuleNodeWidget from '@/components/ModuleNodeWidget'

// 可手动触发的 IntersectionObserver：记录所有实例，由测试决定「进入/离开视口」
let observers = []
class MockIntersectionObserver {
  constructor(cb, options) {
    this.cb = cb
    this.options = options
    this.targets = new Set()
    observers.push(this)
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
  /** 手动派发一次交集变化 */
  trigger(isIntersecting) {
    this.cb([{ isIntersecting, target: [...this.targets][0] }], this)
  }
}

const WIDGET_PROPS = {
  nodeId: 'N1',
  nodeRef: 'earth-3d-viewer',
  status: 'idle',
  inputs: [],
  outputs: {},
  params: {},
  theme: 'dark',
  locale: 'zh-CN',
}

beforeEach(() => {
  observers = []
  global.IntersectionObserver = MockIntersectionObserver
})

afterEach(() => {
  delete global.IntersectionObserver
})

function makeLoader() {
  // 假 widget：mount 时记录，unmount 时记录（相当于清掉 rAF/定时器）
  const events = []
  const loader = async () => (el, props) => {
    events.push({ type: 'mount', nodeId: props.nodeId })
    const child = document.createElement('div')
    child.className = 'fake-widget'
    el.appendChild(child)
    return {
      update: () => events.push({ type: 'update' }),
      unmount: () => events.push({ type: 'unmount' }),
    }
  }
  return { loader, events }
}

async function renderWidget(props) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      React.createElement(ModuleNodeWidget, {
        url: '/api/v1/nodes/1/ui/node-widget.js',
        width: 260,
        height: 180,
        widgetProps: WIDGET_PROPS,
        ...props,
      }),
    )
  })
  // 等 IntersectionObserver 的 observe 落地
  await act(async () => {
    await Promise.resolve()
  })
  return { container, root }
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('ModuleNodeWidget 视口门控', () => {
  it('初始（尚未进入视口）不挂载 widget，只渲染等尺寸占位', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader })
    await flush()

    expect(container.querySelector('.fake-widget'), '视口外不得挂载 widget').toBeNull()
    expect(events.filter((e) => e.type === 'mount'), '不得调用 mount').toHaveLength(0)
    const placeholder = container.querySelector('[data-widget-gated]')
    expect(placeholder, '应渲染占位块').toBeTruthy()
    // 占位尺寸 = 组件声明尺寸（否则节点 measured 变化会触发整图重排抖动）
    expect(placeholder.style.width).toBe('260px')
    expect(placeholder.style.height).toBe('180px')

    await act(async () => root.unmount())
  })

  it('进入视口挂载，滚出视口卸载并回到占位（rAF/定时器随 unmount 清理）', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader })
    await flush()
    expect(observers.length, '应创建 IntersectionObserver').toBeGreaterThan(0)

    await act(async () => {
      observers[observers.length - 1].trigger(true)
    })
    await flush()

    expect(events.filter((e) => e.type === 'mount'), '进入视口应挂载').toHaveLength(1)
    expect(container.querySelector('.fake-widget')).toBeTruthy()
    expect(container.querySelector('[data-widget-gated]')).toBeNull()

    await act(async () => {
      observers[observers.length - 1].trigger(false)
    })
    await flush()

    expect(events.filter((e) => e.type === 'unmount'), '滚出视口必须卸载（清理定时器）').toHaveLength(1)
    expect(container.querySelector('.fake-widget')).toBeNull()
    expect(container.querySelector('[data-widget-gated]'), '卸载后回到等尺寸占位').toBeTruthy()

    await act(async () => root.unmount())
  })

  it('自适应高度组件（height<=0）不门控：始终挂载（占位高度无法预知，避免重排抖动）', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader, height: 0 })
    await flush()

    expect(events.filter((e) => e.type === 'mount'), '自适应高度组件应直接挂载').toHaveLength(1)
    expect(container.querySelector('[data-widget-gated]'), '不应出现占位块').toBeNull()
    expect(observers.length, '自适应高度组件不需要在视口上建观察器').toBe(0)

    await act(async () => root.unmount())
  })

  it('无 IntersectionObserver 的环境退化为始终挂载（不破坏老宿主/测试）', async () => {
    delete global.IntersectionObserver
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader })
    await flush()

    expect(events.filter((e) => e.type === 'mount'), '无门控能力时应直接挂载').toHaveLength(1)
    expect(container.querySelector('.fake-widget')).toBeTruthy()

    await act(async () => root.unmount())
  })
})
