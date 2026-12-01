// @ts-nocheck — 组件级回归：分组框读取 xyflow 内部 nodeLookup 的实测矩形。
//
// 关键行为（纯函数测试覆盖不到的）：
// ① 框的几何来自 store 里的 node.measured（= ResizeObserver 实测值），
//    节点量到新尺寸后框立刻跟着变（不需要等受控 nodes 数组回灌）；
// ② 框是 flow 坐标系：只改 viewport 不改包围盒；
// ③ 缩到 zoom≈0.07 时按屏幕像素下限补足留白（frameLayout）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const flow = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  return {
    state: { nodeLookup: new Map() },
    viewport: { x: 0, y: 0, zoom: 1 },
    listeners,
    emit() {
      for (const l of [...listeners]) l()
    },
    setNodes(nodes) {
      this.state = { nodeLookup: new Map(nodes.map((n) => [n.id, n])) }
      this.emit()
    },
    setViewport(viewport) {
      this.viewport = viewport
      this.emit()
    },
  }
})

vi.mock('@xyflow/react', async () => {
  const ReactMod = await import('react')
  const subscribe = (cb: () => void) => {
    flow.listeners.add(cb)
    return () => flow.listeners.delete(cb)
  }
  return {
    // 与真实 useStore 同样语义：selector 结果用 Object.is 比较
    useStore: (selector: (state: unknown) => unknown) =>
      ReactMod.useSyncExternalStore(subscribe, () => selector(flow.state)),
    useViewport: () =>
      ReactMod.useSyncExternalStore(subscribe, () => flow.viewport),
  }
})

import GroupFrames, {
  FRAME_COMPENSATION_PAD_CAP,
  FRAME_MIN_PAD_PX,
} from './GroupFrames'

/** 内部节点形状（nodeLookup 里的对象）：measured + internals.positionAbsolute */
const internalNode = (id: string, x: number, y: number, w: number, h: number) => ({
  id,
  position: { x, y },
  data: {},
  measured: { width: w, height: h },
  internals: { positionAbsolute: { x, y } },
})

const GROUPS = [{ id: 'g1', title: '批次②-C', nodeIds: ['ImplC', 'VerifyC'] }]

interface Box {
  left: number
  top: number
  width: number
  height: number
}

function frameBoxes(container: HTMLElement, zoom: number, vx: number, vy: number): Box[] {
  return [...container.querySelectorAll('div')]
    .filter((d) => d.style.borderRadius === '14px')
    .map((d) => {
      const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(d.style.transform)!
      return {
        left: (Number(m[1]) - vx) / zoom,
        top: (Number(m[2]) - vy) / zoom,
        width: Number.parseFloat(d.style.width) / zoom,
        height: Number.parseFloat(d.style.height) / zoom,
      }
    })
}

const contains = (box: Box, r: { x: number; y: number; w: number; h: number }) =>
  box.left <= r.x &&
  box.top <= r.y &&
  box.left + box.width >= r.x + r.w &&
  box.top + box.height >= r.y + r.h

describe('GroupFrames（组件）', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    flow.setViewport({ x: 0, y: 0, zoom: 1 })
    flow.setNodes([
      internalNode('ImplC', 6485, -2836, 706, 2647),
      internalNode('VerifyC', 7211, -2836, 706, 1713),
    ])
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('按 store 实测尺寸画框，且框包住全部成员节点', () => {
    act(() => root.render(<GroupFrames groups={GROUPS} />))
    const boxes = frameBoxes(container, 1, 0, 0)
    expect(boxes).toHaveLength(1)
    expect(contains(boxes[0], { x: 6485, y: -2836, w: 706, h: 2647 })).toBe(true)
    expect(contains(boxes[0], { x: 7211, y: -2836, w: 706, h: 1713 })).toBe(true)
    expect(container.textContent).toContain('批次②-C')
  })

  it('节点实测尺寸变化（ResizeObserver 上报）后框立即跟随', () => {
    act(() => root.render(<GroupFrames groups={GROUPS} />))
    const before = frameBoxes(container, 1, 0, 0)[0]

    act(() =>
      flow.setNodes([
        internalNode('ImplC', 6485, -2836, 706, 5000), // 长高
        internalNode('VerifyC', 7211, -2836, 706, 1713),
      ]),
    )
    const after = frameBoxes(container, 1, 0, 0)[0]
    expect(after.height).toBeGreaterThan(before.height)
    expect(contains(after, { x: 6485, y: -2836, w: 706, h: 5000 })).toBe(true)
  })

  it('平移/缩放只改 transform：包围盒（flow 坐标）不变，缩小后仍有屏幕留白', () => {
    act(() => root.render(<GroupFrames groups={GROUPS} />))
    const atOne = frameBoxes(container, 1, 0, 0)[0]

    // 只改视口（zoom=0.1：屏幕像素下限补偿生效且未触封顶的档位；
    // 旧用例的 0.0694 在补偿封顶（PAD_CAP=66）后 6/zoom 超上限，6px 断言不再成立）
    act(() => flow.setViewport({ x: 62.9, y: 283.7, zoom: 0.1 }))
    const atTiny = frameBoxes(container, 0.1, 62.9, 283.7)[0]

    // 包围盒本身不变（绘制矩形只多出「屏幕像素下限」那一圈补偿）：
    // 把补偿量还原后应与 zoom=1 时完全一致（公式与 frameLayout 同口径）
    const padFlow = Math.max(32, Math.min(FRAME_MIN_PAD_PX / 0.1, FRAME_COMPENSATION_PAD_CAP))
    const bboxLeft = atTiny.left + (padFlow - 32)
    expect(bboxLeft).toBeCloseTo(atOne.left, 6)
    expect(atTiny.width - (padFlow - 32) * 2).toBeCloseTo(atOne.width, 6)
    // 但绘制时按屏幕像素下限补足了留白（否则 32 flow px 只有 3.2px）
    const node = { x: 6485, y: -2836, w: 706, h: 2647 }
    expect((node.x - atTiny.left) * 0.1).toBeGreaterThanOrEqual(FRAME_MIN_PAD_PX - 1e-6)
    expect(
      (atTiny.left + atTiny.width - (node.x + node.w)) * 0.1,
    ).toBeGreaterThanOrEqual(FRAME_MIN_PAD_PX - 1e-6)
    expect(contains(atTiny, node)).toBe(true)
  })

  it('分组为空或无成员时不渲染任何框', () => {
    act(() => root.render(<GroupFrames groups={[]} />))
    expect(container.querySelectorAll('div').length).toBe(0)
    act(() => root.render(<GroupFrames groups={[{ id: 'g2', title: 'x', nodeIds: ['nope'] }]} />))
    expect(container.querySelectorAll('span').length).toBe(0)
  })
})
