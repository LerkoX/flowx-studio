import { useEffect } from 'react'
import type { RefObject } from 'react'

/**
 * d3-zoom 幽灵手势看门狗（移动端，Android Chrome 高发）。
 *
 * 事故：双指捏合放大后，某根手指的 touchend/touchcancel 若没能送达渲染容器
 * （浏览器手势竞争、DOM 变化等），d3-zoom 的手势对象（挂在渲染容器的
 * `__zooming` 属性上）会残留 touch0 锚点——手势一直没有被清理。下一次单指
 * 拖动时，d3 发现手势还活着：旧锚点当 touch0、新手指当 touch1，按双指捏合
 * 处理——单指拖动变成「以幽灵锚点为支点的放大缩小」。
 *
 * 看门狗策略：window 捕获阶段监听触摸事件，当所有手指都离开屏幕后稍等片刻
 * （让 d3 自己的冒泡 touchend 处理先跑完——它与事件派发同任务同步完成），
 * 再检查 `__zooming` 是否仍然存活：存活即幽灵手势，调它的 end() 强制收尾。
 * 正常路径下 d3 早已清理，本看门狗静默空转；判定期间有新手指落下则取消
 * 本次判定（绝不误杀正在进行的平移/捏合）。
 */

// 判定延迟：只需晚于 d3 冒泡处理的同步窗口，远小于人重新落指的间隔（~150ms+）
const GHOST_SETTLE_MS = 50

/** d3-zoom 手势对象的最小接口（内部实现，仅做存在性检查 + end() 收尾） */
interface D3GestureLike {
  end: () => void
}

/** d3-zoom 挂手势对象的渲染容器（`.react-flow__renderer`） */
interface ZoomRendererElement extends Element {
  __zooming?: D3GestureLike
}

/**
 * 订阅并清理 d3-zoom 的幽灵手势。
 *
 * @param enabled 仅移动端开启（桌面无触摸手势）
 * @param containerRef 画布根容器（内含 `.react-flow__renderer`）
 */
export function useTouchGestureWatchdog(
  enabled: boolean,
  containerRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!enabled) return
    const container = containerRef.current
    if (!container) return

    let settleTimer: ReturnType<typeof setTimeout> | null = null

    const cancelSettle = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const forceEndGhostGesture = () => {
      settleTimer = null
      const renderer = container.querySelector<ZoomRendererElement>('.react-flow__renderer')
      const gesture = renderer?.__zooming
      // 所有真实手指都已离开屏幕，手势对象却仍在 → 上一次手势的 touchend
      // 丢失（幽灵锚点残留）。强制收尾，否则下一次单指拖动会被当成
      // 「幽灵锚点 + 新手指」的双指捏合缩放
      if (gesture && typeof gesture.end === 'function') {
        gesture.end()
      }
    }

    const onTouchStart = () => {
      // 新手势开始：取消挂起的幽灵判定（此时 __zooming 存活是合法的新手势）
      cancelSettle()
    }

    const onTouchEnd = (event: TouchEvent) => {
      // 屏幕上仍有手指：捏合→单指平移的锚点转换由 d3 自己处理，不介入
      if (event.touches.length > 0) return
      cancelSettle()
      settleTimer = setTimeout(forceEndGhostGesture, GHOST_SETTLE_MS)
    }

    // 捕获阶段：画布内任何元素（含 widget）结束触摸都要纳入计数
    window.addEventListener('touchstart', onTouchStart, true)
    window.addEventListener('touchend', onTouchEnd, true)
    window.addEventListener('touchcancel', onTouchEnd, true)
    return () => {
      cancelSettle()
      window.removeEventListener('touchstart', onTouchStart, true)
      window.removeEventListener('touchend', onTouchEnd, true)
      window.removeEventListener('touchcancel', onTouchEnd, true)
    }
  }, [enabled, containerRef])
}
