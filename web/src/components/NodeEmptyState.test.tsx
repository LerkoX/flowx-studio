// 节点空态：状态 → 文案映射表 + i18n 双语 + 渲染断言。
//
// 背景（E2E round4）：失败节点卡片顶部显示「step run failed…」，卡片里 widget 区
// 却还写着「等待执行…」——语义矛盾。修复口径：所有「没有内容可展示」的文案由
// NodeEmptyState 的状态映射表统一给出（i18n，中英双语），不得各点各自写死。
import { describe, it, expect, beforeAll } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import i18n from '@/i18n'
import NodeEmptyState, {
  NODE_EMPTY_STATE_MAP,
  emptyStateVariantForStatus,
  resolveNodeEmptyState,
  type NodeEmptyStateVariant,
} from '@/components/NodeEmptyState'

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
})

async function render(props: Record<string, unknown> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(NodeEmptyState, props))
  })
  return { container, root }
}

const VARIANTS = Object.keys(NODE_EMPTY_STATE_MAP) as NodeEmptyStateVariant[]

describe('状态 → 空态映射表', () => {
  it('每个空态种类都有独立 i18n key，且在 zh-CN / en-US 下都能解析（不回落成 key 本身）', async () => {
    const keys = VARIANTS.map((v) => NODE_EMPTY_STATE_MAP[v].textKey)
    expect(new Set(keys).size, '每个种类必须有自己的文案 key').toBe(keys.length)

    for (const lang of ['zh-CN', 'en-US']) {
      await i18n.changeLanguage(lang)
      for (const key of keys) {
        const text = i18n.t(key)
        expect(text, `${lang} 缺 key: ${key}`).not.toBe(key)
        expect(text.length, `${lang} 文案为空: ${key}`).toBeGreaterThan(0)
      }
      // 每个变体渲染出的文案即为该语言的翻译
      for (const variant of VARIANTS) {
        const { container, root } = await render({
          status:
            variant === 'successEmpty'
              ? 'success'
              : variant === 'mediaError'
                ? 'idle'
                : variant,
          mediaError: variant === 'mediaError',
          hasOutput: false,
        })
        const el = container.querySelector(`[data-empty-variant="${variant}"]`)
        expect(el, `${lang} 未渲染空态: ${variant}`).toBeTruthy()
        expect(el!.textContent).toContain(i18n.t(NODE_EMPTY_STATE_MAP[variant].textKey))
        await act(async () => root.unmount())
      }
    }
    await i18n.changeLanguage('zh-CN')
  })

  it('中英双语文案不同（没有漏翻的中文占位）', async () => {
    await i18n.changeLanguage('zh-CN')
    const zh = VARIANTS.map((v) => i18n.t(NODE_EMPTY_STATE_MAP[v].textKey))
    await i18n.changeLanguage('en-US')
    const en = VARIANTS.map((v) => i18n.t(NODE_EMPTY_STATE_MAP[v].textKey))
    await i18n.changeLanguage('zh-CN')
    zh.forEach((text, i) => {
      expect(text, `english 未翻译: ${NODE_EMPTY_STATE_MAP[VARIANTS[i]].textKey}`).not.toBe(en[i])
    })
  })
})

describe('节点状态 → 空态种类', () => {
  it('画布态与回放态取值都收敛到具体种类（未知取值回退 idle）', () => {
    const table: Record<string, NodeEmptyStateVariant> = {
      idle: 'idle',
      pending: 'pending',
      queued: 'pending',
      running: 'running',
      paused: 'paused',
      failed: 'failed',
      error: 'failed',
      cancelled: 'cancelled',
      canceled: 'cancelled',
      skipped: 'skipped',
      success: 'successEmpty',
      completed: 'successEmpty',
      'wat-is-this': 'idle',
    }
    for (const [status, variant] of Object.entries(table)) {
      expect(emptyStateVariantForStatus(status), status).toBe(variant)
    }
    expect(emptyStateVariantForStatus(undefined)).toBe('idle')
    expect(emptyStateVariantForStatus(null)).toBe('idle')
  })

  it('有输出时不出空态；媒体/组件故障优先于节点状态；排队中覆盖 idle', () => {
    expect(resolveNodeEmptyState({ status: 'failed', hasOutput: true })).toBeNull()
    expect(resolveNodeEmptyState({ status: 'success', hasOutput: true })).toBeNull()
    expect(resolveNodeEmptyState({ status: 'success', hasOutput: false })!.variant).toBe(
      'successEmpty',
    )
    expect(resolveNodeEmptyState({ status: 'idle', pending: true })!.variant).toBe('pending')
    expect(resolveNodeEmptyState({ status: 'failed', mediaError: true })!.variant).toBe('mediaError')
  })

  it('终态变体标记为 live=false，活跃态标记为 live=true', () => {
    for (const variant of VARIANTS) {
      const live = NODE_EMPTY_STATE_MAP[variant].live
      const expectLive = ['idle', 'pending', 'running', 'paused'].includes(variant)
      expect(live, variant).toBe(expectLive)
    }
  })
})

describe('NodeEmptyState 渲染', () => {
  it('失败节点显示「执行失败，未产出内容」，绝不出现「等待执行…」', async () => {
    const error = 'step run failed: command exited with code 1'
    const { container, root } = await render({
      status: 'failed',
      hasOutput: false,
      errorMessage: error,
    })
    const el = container.querySelector('[data-empty-variant="failed"]')!
    expect(el).toBeTruthy()
    expect(el.textContent).toContain(i18n.t('canvas.emptyState.failed'))
    expect(el.textContent).not.toContain('等待执行')
    // 失败态提供「查看错误」，展开后显示与顶部摘要条同源的原因全文
    const viewError = [...el.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === i18n.t('canvas.emptyState.viewError'),
    )
    expect(viewError, '失败空态应有「查看错误」').toBeTruthy()
    await act(async () => {
      viewError!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container.querySelector('[data-testid="node-empty-state-error"]')!.textContent).toBe(
      error,
    )
    await act(async () => root.unmount())
  })

  it('被跳过 / 已取消 / 成功无产出各自渲染对应文案（同一套映射）', async () => {
    const cases: Array<[string, string, string]> = [
      ['skipped', 'skipped', 'canvas.emptyState.skipped'],
      ['cancelled', 'cancelled', 'canvas.emptyState.cancelled'],
      ['success', 'successEmpty', 'canvas.emptyState.successEmpty'],
      ['paused', 'paused', 'canvas.emptyState.paused'],
      ['running', 'running', 'canvas.emptyState.running'],
      ['pending', 'pending', 'canvas.emptyState.pending'],
    ]
    for (const [status, variant, key] of cases) {
      const { container, root } = await render({ status, hasOutput: false })
      const el = container.querySelector(`[data-empty-variant="${variant}"]`)
      expect(el, status).toBeTruthy()
      expect(el!.textContent).toContain(i18n.t(key))
      await act(async () => root.unmount())
    }
  })

  it('有输出时不渲染任何空态（返回 null）', async () => {
    const { container, root } = await render({ status: 'success', hasOutput: true })
    expect(container.querySelector('[data-testid="node-empty-state"]')).toBeNull()
    await act(async () => root.unmount())
  })

  it('媒体/组件加载失败有自己的占位文案', async () => {
    const { container, root } = await render({ status: 'success', mediaError: true })
    const el = container.querySelector('[data-empty-variant="mediaError"]')!
    expect(el.textContent).toContain(i18n.t('canvas.emptyState.mediaLoadFailed'))
    await act(async () => root.unmount())
  })
})
