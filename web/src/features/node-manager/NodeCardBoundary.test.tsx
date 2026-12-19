// @ts-nocheck — 单个节点声明/渲染异常不能拖垮整个节点管理页
import { describe, it, expect, beforeAll, vi } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import '@/i18n'
import NodeCardBoundary from '@/features/node-manager/NodeCardBoundary'

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

function BrokenNodeCard() {
  throw new Error('broken node declaration')
}

async function render(element) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  return { container, root }
}

describe('节点卡片渲染错误隔离', () => {
  it('一个节点卡片渲染抛错时只显示该节点占位，其他节点仍正常显示', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { container, root } = await render(
        React.createElement(
          'div',
          null,
          React.createElement(
            NodeCardBoundary,
            { name: 'broken-node', resetKey: '1' },
            React.createElement(BrokenNodeCard)
          ),
          React.createElement(
            NodeCardBoundary,
            { name: 'healthy-node', resetKey: '1' },
            React.createElement('div', null, '健康节点内容')
          )
        )
      )
      const text = container.textContent
      expect(text).toContain('broken-node')
      expect(text).toContain('节点显示异常')
      expect(text).toContain('broken node declaration')
      expect(text).toContain('健康节点内容')
      await act(async () => root.unmount())
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('resetKey 变化后重新尝试渲染，不永久停留在错误占位', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let shouldThrow = true
      function FlakyNodeCard() {
        if (shouldThrow) throw new Error('temporary invalid declaration')
        return React.createElement('div', null, '重新渲染成功')
      }
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      await act(async () => {
        root.render(
          React.createElement(
            NodeCardBoundary,
            { name: 'flaky-node', resetKey: 'v1' },
            React.createElement(FlakyNodeCard)
          )
        )
      })
      expect(container.textContent).toContain('节点显示异常')

      shouldThrow = false
      await act(async () => {
        root.render(
          React.createElement(
            NodeCardBoundary,
            { name: 'flaky-node', resetKey: 'v2' },
            React.createElement(FlakyNodeCard)
          )
        )
      })
      expect(container.textContent).toContain('重新渲染成功')
      expect(container.textContent).not.toContain('节点显示异常')
      await act(async () => root.unmount())
    } finally {
      errorSpy.mockRestore()
    }
  })
})
