// @ts-nocheck — 渲染层溢出防护回归测试。
//
// 背景（真机 canvas/323 实测定位）：节点卡片的内嵌 widget（ModuleNodeWidget）在内容
// 比声明高度高时曾溢出卡片边界、盖住画布上相邻节点/分组框（load-video 声明 620px、
// 实际内容 1076px，向下溢出 456px）。溢出链三层（本次修前两层）：
//   1) 宿主容器（div.relative，内联 width/height）没有 overflow 裁剪 → 加 overflow:hidden；
//   2) 节点包 widget 运行时 mount() 用 cssText 整体覆盖容器内联样式（height:100% 等）
//      ——这是节点包侧卫生问题，宿主侧用定高基让 height:100% 百分比链生效；
//   3) height:100% 的父级原是自适应高度 → 百分比解析失效 → 内容外溢 → 包裹层补
//      height:100% + minHeight:0 定高基。
// 约束：autoHeight（height<=0）语义必须保持不变（不定高、不裁剪、由内容撑开、不门控）。
// jsdom 无真实布局，scrollHeight/像素断言不可行 —— 只断言内联样式契约存在。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import '@/i18n'
import ModuleNodeWidget from '@/components/ModuleNodeWidget'

// 可手动触发的 IntersectionObserver（定高组件受视口门控，需手动放行挂载）
let observers = []
class MockIntersectionObserver {
  constructor(cb) {
    this.cb = cb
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
  trigger(isIntersecting) {
    this.cb([{ isIntersecting, target: [...this.targets][0] }], this)
  }
}

const WIDGET_PROPS = {
  nodeId: 'N1',
  nodeRef: 'load-video',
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
  const events = []
  const loader = async () => (el) => {
    events.push('mount')
    // 模拟「内容比声明高度高」的 widget（如竖版视频预览按宽高比撑开 + 输出列表）
    const child = document.createElement('div')
    child.className = 'fake-widget-tall'
    child.style.height = '2000px'
    el.appendChild(child)
    return { update: () => {}, unmount: () => {} }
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

function hostOf(container) {
  return container.querySelector('div.relative')
}

function wrapperOf(container) {
  return container.querySelector('.flex.flex-col.gap-1')
}

describe('ModuleNodeWidget 溢出防护（渲染层裁剪契约）', () => {
  it('定高（ui.height>0）：宿主含 overflow:hidden + 声明高度，包裹层含 height:100% + minHeight:0', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader, height: 620 })
    await flush()

    // 放行视口门控：定高组件初始渲染等尺寸占位（无 widget 本体/包裹层），
    // 进入视口后才渲染 widget 本体 + 包裹层
    await act(async () => {
      observers[observers.length - 1].trigger(true)
    })
    await flush()
    expect(events, 'widget 应已挂载').toContain('mount')
    expect(container.querySelector('.fake-widget-tall')).toBeTruthy()

    const host = hostOf(container)
    expect(host, '宿主 div.relative 应存在').toBeTruthy()
    // 安全网①：宿主裁剪——widget mount 会整体覆盖容器内联样式，不能依赖容器自身约束
    expect(host.style.overflow, '宿主必须 overflow:hidden 防外溢盖邻居').toBe('hidden')
    expect(host.style.height, '宿主占位高度 = 声明高度').toBe('620px')
    expect(host.style.width).toBe('260px')

    const wrapper = wrapperOf(container)
    expect(wrapper, 'flex.flex-col 包裹层应存在').toBeTruthy()
    // 修复③：定高基——让 widget mount 写入的 height:100% 百分比链生效（内容卡内滚动）
    expect(wrapper.style.height, '包裹层必须 height:100%').toBe('100%')
    // jsdom 会把数值 0 规范化为 '0px'
    expect(wrapper.style.minHeight === '0' || wrapper.style.minHeight === '0px',
      '包裹层必须 minHeight:0（允许收缩到宿主定高内）').toBe(true)
    // 挂载后宿主/包裹层的样式契约不变（这是渲染层属性，与 widget 是否挂载无关，
    // 但明确断言一次以防将来按挂载状态分支回归）
    expect(hostOf(container).style.overflow).toBe('hidden')
    expect(wrapperOf(container).style.height).toBe('100%')
    // jsdom 无真实布局（scrollHeight 恒 0），无法做像素级裁剪断言——样式契约即本测试上限

    await act(async () => root.unmount())
  })

  it('autoHeight（ui.height<=0）：宿主不定高不裁剪、包裹层无内联定高——语义不回归', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader, height: 0 })
    await flush()

    const host = hostOf(container)
    expect(host).toBeTruthy()
    expect(host.style.overflow, '自适应高度不得裁剪（内容要撑开节点外壳）').not.toBe('hidden')
    expect(host.style.height, '自适应高度不得写死 height').toBe('')
    expect(host.style.width).toBe('260px')

    const wrapper = wrapperOf(container)
    expect(wrapper).toBeTruthy()
    expect(wrapper.style.height, '自适应高度包裹层不定高（保持内容撑开链路）').toBe('')
    expect(wrapper.style.minHeight, '自适应高度包裹层无 minHeight 约束').toBe('')

    // autoHeight 不门控：widget 直接挂载（原 viewport 测试已覆盖，这里一并守住）
    expect(events, '自适应高度组件应直接挂载').toContain('mount')
    expect(container.querySelector('.fake-widget-tall')).toBeTruthy()

    await act(async () => root.unmount())
  })

  it('负高度（height=-1）与 0 同为 autoHeight 口径', async () => {
    const { loader, events } = makeLoader()
    const { container, root } = await renderWidget({ loader, height: -1 })
    await flush()

    const host = hostOf(container)
    expect(host.style.overflow).not.toBe('hidden')
    expect(host.style.height).toBe('')
    expect(events).toContain('mount')

    await act(async () => root.unmount())
  })
})
