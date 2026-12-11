// @ts-nocheck — 回归测试：工作流列表页自动刷新。
//
// 覆盖三处修复（2026-12，「列表页不会自动刷新」）：
// 1. SSE workflow.created / workflow.deleted 就地增删条目（此前页面只认
//    execution.* / workflow.updated，CLI/他端增删永远不反映）；
// 2. 命中缓存挂载时后台 revalidate() 对账——离开列表期间（画布/CLI）的
//    增删改在返回时被拉齐（此前命中 listCache 直接跳过首拉，事件又只在
//    挂载期间接收，离开期间的变更永久丢失）；
// 3. 有过滤条件时 created 不就地插入（是否命中只能由服务端判定，等对账）。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'

// jsdom 无 matchMedia（Select/useMediaQuery 依赖），补最小桩
if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })
}

// ---------- 可控 EventSource ----------
class MockEventSource {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = {}
    this.closed = false
    MockEventSource.instances.push(this)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  close() {
    this.closed = true
  }
}
function emitSse(type, payload) {
  const evt = { data: JSON.stringify({ Type: type, Data: payload }), type }
  for (const es of MockEventSource.instances) {
    if (es.closed) continue
    for (const fn of es.listeners[type] || []) fn(evt)
  }
}

// ---------- 可控服务桩 ----------
const mocks = vi.hoisted(() => ({
  getWorkflows: vi.fn(),
  getNodes: vi.fn(),
}))
vi.mock('@/services/workflowService', async (importOriginal) => {
  const orig = await importOriginal()
  return {
    ...orig,
    getWorkflows: (...a) => mocks.getWorkflows(...a),
    deleteWorkflow: vi.fn(),
    pinWorkflow: vi.fn(),
  }
})
vi.mock('@/services/nodeService', async (importOriginal) => {
  const orig = await importOriginal()
  return { ...orig, getNodes: (...a) => mocks.getNodes(...a) }
  // 缩略图解析 yamlConfig 画 SVG，与本主题无关，置空
})
vi.mock('@/components/WorkflowThumbnail', () => ({ default: () => null }))

import '@/i18n'
import WorkflowListPage from '@/pages/WorkflowListPage'

const wf = (id, name) => ({
  id,
  name,
  description: '',
  yamlConfig: 'Name: x\nGraph: |\n  stateDiagram-v2\n    [*] --> [*]\n',
  status: 'draft',
})

function pageResult(items, total) {
  return { data: { items, total } }
}

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

async function renderPage() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <MemoryRouter>
        <WorkflowListPage />
      </MemoryRouter>
    )
  })
  return { container, root }
}

function names(container) {
  return [...container.querySelectorAll('h3')].map((h) => h.textContent)
}

beforeAll(() => {
  global.EventSource = MockEventSource
  global.IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  mocks.getWorkflows.mockReset()
  mocks.getNodes.mockReset()
  mocks.getNodes.mockResolvedValue({ data: { items: [], total: 0 } })
})

describe('WorkflowListPage 自动刷新', () => {
  it('workflow.created / workflow.deleted 就地增删条目', async () => {
    mocks.getWorkflows.mockResolvedValue(pageResult([wf(1, 'Alpha'), wf(2, 'Beta')], 2))
    const { container, root } = await renderPage()
    await settle()
    expect(names(container)).toEqual(['Alpha', 'Beta'])

    // CLI/他端新建 → 事件到达 → 头部插入（无需手动刷新）
    await act(async () => emitSse('workflow.created', wf(3, 'Gamma')))
    expect(names(container)).toEqual(['Gamma', 'Alpha', 'Beta'])

    // 重复事件幂等（不重复插入）
    await act(async () => emitSse('workflow.created', wf(3, 'Gamma')))
    expect(names(container)).toEqual(['Gamma', 'Alpha', 'Beta'])

    // 他端删除 → 就地移除
    await act(async () => emitSse('workflow.deleted', { id: 2 }))
    expect(names(container)).toEqual(['Gamma', 'Alpha'])

    await act(async () => root.unmount())
    container.remove()
  })

  it('命中缓存返回列表时后台对账：离开期间的新增/改名/删除被拉齐', async () => {
    // 第一次挂载：列表 [Solo]，卸载后 listCache 留存（模拟「进画布」）
    mocks.getWorkflows.mockResolvedValue(pageResult([wf(10, 'Solo')], 1))
    const first = await renderPage()
    await settle()
    expect(names(first.container)).toEqual(['Solo'])
    await act(async () => first.root.unmount())
    first.container.remove()

    // 离开期间：他端新建 New17、把 Solo 改名、又删掉一个不相关的
    mocks.getWorkflows.mockResolvedValue(
      pageResult([wf(17, 'New17'), wf(10, 'Solo-renamed')], 2)
    )

    // 返回列表：缓存先出首帧（Solo 旧名），随后 revalidate 拉齐
    const second = await renderPage()
    await settle()
    expect(names(second.container)).toEqual(['New17', 'Solo-renamed'])

    await act(async () => second.root.unmount())
    second.container.remove()
  })

  it('有过滤条件时 created 不就地插入（等重对账由服务端判定是否命中）', async () => {
    mocks.getWorkflows.mockResolvedValue(pageResult([wf(20, 'F1')], 1))
    const { container, root } = await renderPage()
    await settle()

    // 输入关键字触发过滤（防抖 300ms 后 filters 生效）
    const input = container.querySelector('input')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      ).set
      setter.call(input, 'xxx')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle(400)
    expect(mocks.getWorkflows).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'xxx' })
    )

    const callsBefore = mocks.getWorkflows.mock.calls.length
    await act(async () => emitSse('workflow.created', wf(21, 'ShouldNotInsert')))
    // 未就地插入、也未为此发请求（等挂载对账/过滤变更）
    expect(names(container)).not.toContain('ShouldNotInsert')
    expect(mocks.getWorkflows.mock.calls.length).toBe(callsBefore)

    await act(async () => root.unmount())
    container.remove()
  })
})
