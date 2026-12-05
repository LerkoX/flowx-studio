// @ts-nocheck — d3-zoom 幽灵手势看门狗的单测。
// 场景：双指捏合后某根手指的 touchend 丢失 → d3 手势对象（__zooming）残留 →
// 下一次单指拖动被当成双指缩放。看门狗在所有手指离屏后强制收尾幽灵手势。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { useTouchGestureWatchdog } from './useTouchGestureWatchdog'

function Harness({ enabled = true }) {
  const ref = useRef(null)
  useTouchGestureWatchdog(enabled, ref)
  return (
    <div ref={ref}>
      <div className="react-flow__renderer" />
    </div>
  )
}

// jsdom 没有 TouchEvent 构造器：普通 Event + touches 属性已足够（hook 只读 length）
function fireTouch(type, count) {
  const event = new Event(type, { bubbles: true })
  Object.defineProperty(event, 'touches', { value: new Array(count).fill({}) })
  window.dispatchEvent(event)
}

describe('useTouchGestureWatchdog：d3-zoom 幽灵手势清理', () => {
  let container
  let root
  let renderer

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    container.remove()
    vi.useRealTimers()
  })

  async function mount(enabled = true) {
    root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(Harness, { enabled }))
    })
    renderer = container.querySelector('.react-flow__renderer')
  }

  it('所有手指离屏后手势仍存活 → 强制 end() 收尾', async () => {
    await mount()
    const end = vi.fn()
    renderer.__zooming = { end }

    await act(async () => {
      fireTouch('touchend', 0)
    })
    // 判定窗口内不得动手（d3 自己的冒泡处理可能有合法收尾）
    expect(end).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(60)
    })
    expect(end, '幽灵手势必须被强制收尾').toHaveBeenCalledTimes(1)
  })

  it('正常路径：d3 已自行清理（无 __zooming）→ 静默空转', async () => {
    await mount()
    await act(async () => {
      fireTouch('touchend', 0)
      vi.advanceTimersByTime(100)
    })
    // 不报错、不抛异常即通过
    expect(renderer.__zooming).toBeUndefined()
  })

  it('判定窗口内新手指落下 → 取消判定，不误杀新手势', async () => {
    await mount()
    const end = vi.fn()
    renderer.__zooming = { end }

    await act(async () => {
      fireTouch('touchend', 0)
      // 30ms 内用户重新落指（快速连摸）：此时 __zooming 是合法的新手势
      vi.advanceTimersByTime(30)
      fireTouch('touchstart', 1)
      vi.advanceTimersByTime(100)
    })
    expect(end, '判定被新 touchstart 取消，不得误杀').not.toHaveBeenCalled()
  })

  it('屏幕上仍有手指（捏合→单指平移）→ 不介入', async () => {
    await mount()
    const end = vi.fn()
    renderer.__zooming = { end }

    await act(async () => {
      fireTouch('touchend', 1) // 还剩一根手指
      vi.advanceTimersByTime(100)
    })
    expect(end).not.toHaveBeenCalled()
  })

  it('touchcancel 与 touchend 同等处理', async () => {
    await mount()
    const end = vi.fn()
    renderer.__zooming = { end }

    await act(async () => {
      fireTouch('touchcancel', 0)
      vi.advanceTimersByTime(60)
    })
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('disabled（桌面）时不注册任何监听', async () => {
    await mount(false)
    const end = vi.fn()
    renderer.__zooming = { end }

    await act(async () => {
      fireTouch('touchend', 0)
      vi.advanceTimersByTime(100)
    })
    expect(end).not.toHaveBeenCalled()
  })
})
