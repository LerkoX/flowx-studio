// @ts-nocheck — 回归：面板 tab 内容必须「跟着 tab 走」，不得被退出动画冻结。
//
// 真机事故（E2E 04）：直接打开 `/canvas/351?execution=2163`（或回放态 F5），
// 「日志」tab 高亮但内容区永远是「流水线参数」；点其他 tab 只换高亮不换内容。
// 根因是 `AnimatePresence mode="wait"` 在退出动画未完成期间渲染的是上一次提交的
// **旧 React 元素快照**，而 key 在极短时间内连变两次（editing-params →
// playback-params → playback-logs）会让中间那个 key 永久卡在「退出中」。
//
// 本用例锁死替代实现的硬约束：key 一变，DOM 里立刻只有新内容——
// 不等任何动画、不依赖任何「退出完成」回调。
import { describe, it, expect } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import AnimatedTabContent from '@/features/workflow-canvas/AnimatedTabContent'

function view(contentKey, text) {
  return React.createElement(
    AnimatedTabContent,
    { contentKey, className: 'h-full' },
    React.createElement('div', { 'data-testid': 'content' }, text),
  )
}

async function mount(element) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  return {
    container,
    text: () => container.textContent || '',
    update: async (next) => {
      await act(async () => {
        root.render(next)
      })
    },
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

describe('AnimatedTabContent：切换内容不依赖退出动画', () => {
  it('key 变化后同一个 act 里内容就已替换（旧内容不残留）', async () => {
    const v = await mount(view('editing-params', 'PARAMS'))
    expect(v.text()).toBe('PARAMS')

    // 只等 React 提交，不等任何动画帧
    await v.update(view('playback-logs', 'LOGS'))

    expect(v.text()).toBe('LOGS')
    expect(v.container.querySelectorAll('[data-testid="content"]').length, '旧内容必须已卸载').toBe(1)
    await v.unmount()
  })

  it('连续快速换 key（编辑态 → 回放态过渡 key → 日志 key）最终内容正确', async () => {
    const v = await mount(view('editing-params', 'PARAMS'))
    await v.update(view('playback-params', 'PARAMS'))
    await v.update(view('playback-logs', 'LOGS'))

    expect(v.text()).toBe('LOGS')
    await v.unmount()
  })

  it('同一 key 重复渲染内容就地更新（不重挂载）', async () => {
    const v = await mount(view('playback-logs', 'LOG-A'))
    await v.update(view('playback-logs', 'LOG-B'))
    expect(v.text()).toBe('LOG-B')
    await v.unmount()
  })
})
