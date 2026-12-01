// @ts-nocheck — 快照历史面板（契约 docs/plans/yaml-snapshot-contract.md §8）
//
// 覆盖：面板渲染（时间线/当前版本高亮/来源徽标）、空态、加载失败重试、
// diff 展示（unidiff 着色容器 + truncated 降级）、恢复流程（二次确认 → mock API →
// toast → 刷新列表 → onRestored 联动）、running 执行按钮禁用与 409 专用提示。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

import '@/i18n'
import SnapshotHistoryPanel from '@/features/workflow-canvas/SnapshotHistoryPanel'
import { fetchSnapshots, fetchSnapshotDiff, restoreSnapshot } from '@/services/snapshotService'
import { ApiError } from '@/services/api'
import { useToastStore } from '@/stores/toastStore'
import { useSettingsStore, defaultSystemSettings } from '@/stores/settingsStore'

vi.mock('@/services/snapshotService', () => ({
  fetchSnapshots: vi.fn(),
  fetchSnapshotDiff: vi.fn(),
  restoreSnapshot: vi.fn(),
}))

const mockedFetchSnapshots = vi.mocked(fetchSnapshots)
const mockedFetchSnapshotDiff = vi.mocked(fetchSnapshotDiff)
const mockedRestoreSnapshot = vi.mocked(restoreSnapshot)

beforeAll(() => {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})

const ITEMS = [
  {
    revision: 3,
    source: 'edit',
    sha256: 'a'.repeat(64),
    size: 8000,
    createdAt: '2026-12-01T09:30:00Z',
    diffStat: { added: 12, removed: 3 },
  },
  {
    revision: 2,
    source: 'restore',
    sha256: 'b'.repeat(64),
    note: 'restored from rev 1',
    size: 7980,
    createdAt: '2026-12-01T09:12:40Z',
    diffStat: { added: 1, removed: 1 },
  },
  {
    revision: 1,
    source: 'create',
    sha256: 'c'.repeat(64),
    size: 7951,
    createdAt: '2026-12-01T09:00:11Z',
  },
]

const PAGE = { items: ITEMS, total: 3, page: 1, pageSize: 50 }

const DIFF_RESULT = {
  fromRevision: 2,
  toRevision: null,
  fromSha256: 'b'.repeat(64),
  toSha256: 'd'.repeat(64),
  diffStat: { added: 4, removed: 2 },
  diff: '--- rev 2\n+++ current\n@@ -1,3 +1,5 @@\n Name: demo\n+name: b\n-old: x\n',
  truncated: false,
}

const apiOk = (data) => ({ code: 200, data })

async function renderPanel(props = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(SnapshotHistoryPanel, props))
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })
  return {
    container,
    text: () => container.textContent || '',
    button: (testid) => container.querySelector(`[data-testid="${testid}"]`),
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

/** 确认对话框里的确认按钮（ConfirmDialog 渲染在 .fixed 容器内，与面板内同名文本按钮区分） */
function findDialogConfirmButton(container, text) {
  return [...container.querySelectorAll('button')].find(
    (b) => (b.textContent || '').trim() === text && b.closest('div.fixed'),
  )
}

describe('SnapshotHistoryPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useToastStore.setState({ toasts: [] })
    useSettingsStore.setState({ systemSettings: { ...defaultSystemSettings } })
    mockedFetchSnapshots.mockResolvedValue(apiOk(PAGE))
  })

  it('渲染时间线列表：版本号/来源徽标/行数摘要，最新版高亮为当前版本', async () => {
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })

    expect(mockedFetchSnapshots).toHaveBeenCalledWith('workflow', '12', {
      page: 1,
      pageSize: 50,
      withStat: true,
    })
    expect(view.button('snapshot-item-3'), '三条快照都要渲染').toBeTruthy()
    expect(view.button('snapshot-item-2')).toBeTruthy()
    expect(view.button('snapshot-item-1')).toBeTruthy()

    // 当前版本徽标挂在最新版（rev 3）行内
    const currentBadge = view.button('snapshot-current-badge')
    expect(currentBadge).toBeTruthy()
    expect(currentBadge.closest('[data-testid="snapshot-item-3"]')).toBeTruthy()

    // 来源徽标走 i18n（zh：create→创建 / restore→恢复 / edit→编辑）
    expect(view.text()).toContain('创建')
    expect(view.text()).toContain('恢复')
    expect(view.text()).toContain('编辑')

    // 行数摘要 +12/-3 与备注
    expect(view.button('snapshot-item-3').textContent).toContain('+12')
    expect(view.button('snapshot-item-3').textContent).toContain('-3')
    expect(view.text()).toContain('restored from rev 1')

    await view.unmount()
  })

  it('空态：列表为空时显示提示，不发 diff 请求', async () => {
    mockedFetchSnapshots.mockResolvedValue(apiOk({ items: [], total: 0, page: 1, pageSize: 50 }))
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })

    expect(view.button('snapshot-empty')).toBeTruthy()
    expect(view.text()).toContain('暂无快照记录')
    expect(mockedFetchSnapshotDiff).not.toHaveBeenCalled()
    await view.unmount()
  })

  it('targetId 为 null（工作流未加载）时不发请求，直接空态', async () => {
    const view = await renderPanel({ kind: 'workflow', targetId: null })
    expect(mockedFetchSnapshots).not.toHaveBeenCalled()
    expect(view.button('snapshot-empty')).toBeTruthy()
    await view.unmount()
  })

  it('加载失败显示错误条与重试按钮，点重试重新拉取', async () => {
    mockedFetchSnapshots
      .mockRejectedValueOnce(new ApiError('boom', 500))
      .mockResolvedValueOnce(apiOk(PAGE))
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })

    const errBox = view.button('snapshot-load-error')
    expect(errBox, '加载失败要有面板内错误条').toBeTruthy()
    expect(view.text()).toContain('快照加载失败')
    expect(view.text()).toContain('boom')
    expect(mockedFetchSnapshots).toHaveBeenCalledTimes(1)

    await act(async () => {
      view.button('snapshot-load-error').querySelector('button').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(mockedFetchSnapshots).toHaveBeenCalledTimes(2)
    expect(view.button('snapshot-item-3')).toBeTruthy()
    await view.unmount()
  })

  it('点条目加载 unidiff 并展示 diffStat；空 diff 显示「无差异」', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })

    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(mockedFetchSnapshotDiff).toHaveBeenCalledWith('workflow', '12', 2)
    const diffBox = view.button('snapshot-diff')
    expect(diffBox).toBeTruthy()
    // unidiff 内容渲染（+/- 行进入 DOM）
    expect(diffBox.textContent).toContain('+name: b')
    expect(diffBox.textContent).toContain('-old: x')
    // 头部 stat 与版本对（to 侧是当前活内容 → 显示「当前」）
    expect(view.button('snapshot-diff-stat').textContent).toContain('+4 行')
    expect(view.button('snapshot-diff-stat').textContent).toContain('-2 行')
    expect(diffBox.textContent).toContain('#2')
    expect(diffBox.textContent).toContain('当前')

    // 再点一次内容一致的版本：diff 为空字符串 + truncated=false → 无差异
    mockedFetchSnapshotDiff.mockResolvedValue(
      apiOk({ ...DIFF_RESULT, diff: '', diffStat: { added: 0, removed: 0 } }),
    )
    await act(async () => {
      view.button('snapshot-item-3').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(view.button('snapshot-diff-empty')).toBeTruthy()
    expect(view.text()).toContain('无差异')
    await view.unmount()
  })

  it('truncated diff：显示截断提示，仅展示统计', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk({ ...DIFF_RESULT, diff: '', truncated: true }))
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })
    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(view.button('snapshot-diff-truncated')).toBeTruthy()
    expect(view.text()).toContain('内容过大，仅显示统计')
    expect(view.button('snapshot-diff-stat')).toBeTruthy()
    await view.unmount()
  })

  it('恢复流程：二次确认 → restore API → 成功 toast → 刷新列表 → onRestored 联动', async () => {
    const onRestored = vi.fn()
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    mockedRestoreSnapshot.mockResolvedValue(
      apiOk({ id: 12, restored: true, deduped: false, revision: 4 }),
    )
    const view = await renderPanel({ kind: 'workflow', targetId: '12', onRestored })

    // 选中 rev 2 → diff 出现 → 恢复按钮出现
    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const restoreBtn = view.button('snapshot-restore-btn')
    expect(restoreBtn).toBeTruthy()

    await act(async () => {
      restoreBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    // 二次确认弹窗（danger）：标题含目标版本号
    expect(view.text()).toContain('恢复到版本 #2？')
    expect(view.text()).toContain('将把流水线恢复为该版本内容')

    await act(async () => {
      const confirmBtn = findDialogConfirmButton(view.container, '恢复到此版本')
      expect(confirmBtn, '确认对话框必须有确认按钮').toBeTruthy()
      confirmBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(mockedRestoreSnapshot).toHaveBeenCalledTimes(1)
    expect(mockedRestoreSnapshot).toHaveBeenCalledWith('workflow', '12', 2)

    // 成功 toast
    const toasts = useToastStore.getState().toasts
    expect(toasts.some((t) => t.type === 'success' && t.message.includes('已恢复并生成新版本'))).toBe(
      true,
    )
    // 恢复后刷新列表 + 通知页面刷新画布/工作流数据
    expect(mockedFetchSnapshots).toHaveBeenCalledTimes(2)
    expect(onRestored).toHaveBeenCalledTimes(1)
    await view.unmount()
  })

  it('deduped 恢复：内容一致时用 info 提示（不产生新版本）', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    mockedRestoreSnapshot.mockResolvedValue(
      apiOk({ id: 12, restored: true, deduped: true, revision: 0 }),
    )
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })
    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      view.button('snapshot-restore-btn').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      findDialogConfirmButton(view.container, '恢复到此版本').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const toasts = useToastStore.getState().toasts
    expect(toasts.some((t) => t.type === 'info' && t.message.includes('未产生新版本'))).toBe(true)
    await view.unmount()
  })

  it('「撤回上一步」= 恢复到 current-1；只有一版时禁用', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    mockedRestoreSnapshot.mockResolvedValue(
      apiOk({ id: 12, restored: true, deduped: false, revision: 4 }),
    )
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })

    const undoBtn = view.button('snapshot-undo-btn')
    expect(undoBtn, '有两版以上时撤回按钮可用').toBeTruthy()
    expect(undoBtn.disabled).toBe(false)
    expect(undoBtn.title).toContain('#2')

    await act(async () => {
      undoBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      findDialogConfirmButton(view.container, '恢复到此版本').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    // 撤回目标 = items[1]（rev 2），不是最新版
    expect(mockedRestoreSnapshot).toHaveBeenCalledWith('workflow', '12', 2)

    // 只剩一版时禁用（恢复后列表刷新为 4 项的场景直接再造：单版列表）
    mockedFetchSnapshots.mockResolvedValue(
      apiOk({ items: [ITEMS[0]], total: 1, page: 1, pageSize: 50 }),
    )
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    await view.unmount()

    const single = await renderPanel({ kind: 'workflow', targetId: '12' })
    expect(single.button('snapshot-undo-btn').disabled).toBe(true)
    await single.unmount()
  })

  it('running 执行：恢复/撤回按钮禁用并提示，不会发出 restore 请求', async () => {
    mockedFetchSnapshots.mockResolvedValue(
      apiOk({
        items: [
          { revision: 2, source: 'run', sha256: 'x'.repeat(64), size: 5000, createdAt: '2026-12-01T10:00:00Z' },
          { revision: 1, source: 'run', sha256: 'y'.repeat(64), size: 5000, createdAt: '2026-12-01T09:00:00Z' },
        ],
        total: 2,
        page: 1,
        pageSize: 50,
      }),
    )
    const view = await renderPanel({
      kind: 'execution',
      targetId: '98',
      executionStatus: 'running',
    })

    expect(view.button('snapshot-undo-btn').disabled).toBe(true)
    expect(view.button('snapshot-undo-btn').title).toContain('执行结束后才能恢复快照')

    // 选中后恢复按钮同样禁用
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const restoreBtn = view.button('snapshot-restore-btn')
    expect(restoreBtn.disabled).toBe(true)

    await act(async () => {
      restoreBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(mockedRestoreSnapshot).not.toHaveBeenCalled()
    // 禁用态不弹确认框
    expect(findDialogConfirmButton(view.container, '恢复到此版本')).toBeFalsy()
    await view.unmount()
  })

  it('后端 409（running 拒绝）时用专用文案 toast，按钮恢复可用', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    mockedRestoreSnapshot.mockRejectedValue(new ApiError('paused executions use resume', 409))
    const view = await renderPanel({ kind: 'execution', targetId: '98', executionStatus: null })

    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      view.button('snapshot-restore-btn').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      findDialogConfirmButton(view.container, '恢复到此版本').click()
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(mockedRestoreSnapshot).toHaveBeenCalledWith('execution', '98', 2)
    const toasts = useToastStore.getState().toasts
    expect(
      toasts.some((t) => t.type === 'error' && t.message.includes('执行正在运行，无法恢复')),
    ).toBe(true)
    // 失败后按钮解除 loading，可再次尝试
    expect(view.button('snapshot-restore-btn').disabled).toBe(false)
    await view.unmount()
  })

  it('非 409 失败：通用恢复失败文案 + 服务端 message', async () => {
    mockedFetchSnapshotDiff.mockResolvedValue(apiOk(DIFF_RESULT))
    // workflow restore 走 validator：旧 YAML 不满足校验 → 400，走通用失败文案分支
    mockedRestoreSnapshot.mockRejectedValue(new ApiError('validator rejected old yaml', 400))
    const view = await renderPanel({ kind: 'workflow', targetId: '12' })
    await act(async () => {
      view.button('snapshot-item-2').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      view.button('snapshot-restore-btn').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      findDialogConfirmButton(view.container, '恢复到此版本').click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const toasts = useToastStore.getState().toasts
    expect(toasts.some((t) => t.type === 'error' && t.message.includes('恢复失败'))).toBe(true)
    expect(toasts.some((t) => t.message.includes('validator rejected old yaml'))).toBe(true)
    await view.unmount()
  })
})
