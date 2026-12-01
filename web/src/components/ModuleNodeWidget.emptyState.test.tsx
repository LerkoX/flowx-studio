// widget 宿主空态（E2E round4）：失败节点的 widget 区不得再显示「等待执行…」。
//
// 宿主口径：节点没有输出且已进入终态（failed / cancelled / skipped / successEmpty）时，
// 由 NodeEmptyState 用状态映射表渲染真实文案替代插件本体（插件自己写死的
// 「等待执行…」与卡片顶部错误摘要矛盾）；「显示参数」可把插件放回来编辑参数，
// 此时宿主文案置于插件上方。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import i18n from '@/i18n'
import ModuleNodeWidget from '@/components/ModuleNodeWidget'
import type { NodeWidgetProps } from '@/types/nodeWidget'

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
})

const BASE_PROPS: NodeWidgetProps = {
  nodeId: 'Boom',
  nodeRef: 'echo-node',
  status: 'idle',
  inputs: [],
  outputs: {},
  params: {},
  execution: null,
  theme: 'dark',
  locale: 'zh-CN',
}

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

/** 假 widget：模拟插件自带的「等待执行…」占位文案 + 参数控件 */
function makeLoader(renderContent = true) {
  const mounts: string[] = []
  const loader = async () => (el: HTMLElement) => {
    mounts.push(el.className)
    if (renderContent) {
      const child = document.createElement('div')
      child.className = 'fake-widget'
      child.textContent = '等待执行…'
      el.appendChild(child)
    }
    return { unmount: () => el.replaceChildren() }
  }
  return { loader, mounts }
}

async function renderWidget(widgetProps: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  containers.push(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => {
    root.render(
      React.createElement(ModuleNodeWidget, {
        url: '/api/v1/nodes/389/ui/node-widget.js',
        width: 260,
        height: 200,
        widgetProps: { ...BASE_PROPS, ...widgetProps },
        ...extra,
      }),
    )
  })
  await flush()
  return container
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

function buttonByText(container: HTMLElement, text: string) {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
}

describe('ModuleNodeWidget 空态：失败节点不再显示「等待执行…」', () => {
  it('失败 + 无输出：渲染失败空态替代插件（插件不挂载，页面无「等待执行…」）', async () => {
    const { loader, mounts } = makeLoader()
    const container = await renderWidget(
      { status: 'failed' },
      { loader, errorMessage: 'step run failed: command exited with code 1' },
    )

    const empty = container.querySelector('[data-empty-variant="failed"]')
    expect(empty, '失败节点必须渲染失败空态').toBeTruthy()
    expect(empty!.textContent).toContain(i18n.t('canvas.emptyState.failed'))
    expect(container.textContent).not.toContain('等待执行')
    expect(mounts, '终态空态下不应挂载插件').toHaveLength(0)
  })

  it('点「显示参数」把插件放回来，宿主文案仍在（真相优先）', async () => {
    const { loader, mounts } = makeLoader()
    const container = await renderWidget({ status: 'failed' }, { loader })

    const toggle = buttonByText(container, i18n.t('canvas.emptyState.showParams'))
    expect(toggle, '终态空态要给「显示参数」入口').toBeTruthy()
    await act(async () => {
      toggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(mounts.length, '展开参数后插件应挂载').toBe(1)
    expect(container.querySelector('.fake-widget'), '插件本体可见').toBeTruthy()
    expect(
      container.querySelector('[data-empty-variant="failed"]'),
      '插件展开时宿主失败文案仍在上方',
    ).toBeTruthy()
  })

  it('成功且有输出：不出空态，插件正常挂载', async () => {
    const { loader, mounts } = makeLoader()
    const container = await renderWidget(
      { status: 'success', outputs: { text: 'ok' } },
      { loader },
    )
    expect(container.querySelector('[data-testid="node-widget-empty-state"]')).toBeNull()
    expect(mounts).toHaveLength(1)
  })

  it.each([
    ['skipped', 'skipped'],
    ['cancelled', 'cancelled'],
  ])('负向终态 %s 无输出 → 空态变体 %s（同一套映射，不各自写死文案）', async (status, variant) => {
    const { loader, mounts } = makeLoader()
    const container = await renderWidget({ status }, { loader })
    const empty = container.querySelector(`[data-empty-variant="${variant}"]`)
    expect(empty, `${status} 应渲染空态`).toBeTruthy()
    expect(container.textContent).not.toContain('等待执行')
    expect(mounts).toHaveLength(0)
  })

  it('活跃态（idle/running）与「成功但零输出」不替代插件：插件可能仍在展示参数/媒体', async () => {
    for (const status of ['idle', 'running', 'success']) {
      const { loader, mounts } = makeLoader()
      const container = await renderWidget({ status }, { loader })
      expect(container.querySelector('[data-testid="node-widget-empty-state"]'), status).toBeNull()
      expect(mounts, status).toHaveLength(1)
    }
  })

  it('排队中（画布在跑、本节点未轮到）的失败兜底：pending 空态文案', async () => {
    const { loader } = makeLoader()
    const container = await renderWidget({ status: 'idle' }, { loader, pending: true })
    // 活跃态不替代插件，但空态映射本身要给出 pending（供无 UI 节点/兜底使用）
    const { resolveNodeEmptyState } = await import('@/components/NodeEmptyState')
    expect(resolveNodeEmptyState({ status: 'idle', pending: true, hasOutput: false })!.variant).toBe(
      'pending',
    )
    expect(container.querySelector('[data-testid="node-widget-empty-state"]')).toBeNull()
  })

  it('插件挂载后一个 DOM 节点都没渲染 → 宿主兜底空态（媒体/组件故障占位）', async () => {
    const { loader } = makeLoader(false)
    const container = await renderWidget({ status: 'idle' }, { loader })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700))
    })
    const empty = container.querySelector('[data-empty-variant="mediaError"]')
    expect(empty, '插件渲染为空时宿主应兜底').toBeTruthy()
    expect(empty!.textContent).toContain(i18n.t('canvas.emptyState.mediaLoadFailed'))
  })
})
