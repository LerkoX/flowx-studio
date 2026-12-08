// GradientEdge 关联高亮压暗：flowDimmed 时边退到背景（低透明度、无动画）
// @ts-nocheck — EdgeProps 完整类型需要 target/source 等运行时字段，测试只给渲染必需的
import { describe, it, expect } from 'vitest'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { Position } from '@xyflow/react'
import GradientEdge from './GradientEdge'

const baseProps = {
  id: 'e-test',
  sourceX: 0,
  sourceY: 0,
  targetX: 100,
  targetY: 100,
  sourcePosition: Position.Right,
  targetPosition: Position.Left,
}

const renderEdge = async (data) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      React.createElement(
        'svg',
        null,
        React.createElement(GradientEdge, { ...baseProps, data }),
      ),
    )
  })
  return { container, root }
}

const mainPath = (container) =>
  container.querySelector('path.react-flow__edge-path')

describe('GradientEdge flowDimmed', () => {
  it('flowDimmed：主路径压暗到 0.15、带断言标记', async () => {
    const { container, root } = await renderEdge({ flowDimmed: true })
    const path = mainPath(container)
    expect(path).toBeTruthy()
    expect(path.getAttribute('stroke-opacity')).toBe('0.12')
    expect(path.getAttribute('data-flow-dimmed')).toBe('true')
    await act(async () => root.unmount())
    container.remove()
  })

  it('flowDimmed + animated（运行中但不在选中链路上）：仍压暗', async () => {
    const { container, root } = await renderEdge({ flowDimmed: true, animated: true })
    const path = mainPath(container)
    expect(path.getAttribute('stroke-opacity')).toBe('0.12')
    await act(async () => root.unmount())
    container.remove()
  })

  it('未压暗的常态边：默认透明度、无断言标记', async () => {
    const { container, root } = await renderEdge({})
    const path = mainPath(container)
    // 未涉及（idle）压到 0.72：视觉重心让给运行/就绪/已走过的边
    expect(path.getAttribute('stroke-opacity')).toBe('0.72')
    expect(path.getAttribute('data-flow-dimmed')).toBeNull()
    await act(async () => root.unmount())
    container.remove()
  })

  it('未压暗的运行中边：渐变高亮 + 流动动画', async () => {
    const { container, root } = await renderEdge({ animated: true })
    const path = mainPath(container)
    expect(path.style.strokeDasharray).toBe('30 20')
    expect(path.style.animation).toContain('edgeFlow')
    expect(path.getAttribute('stroke-opacity')).toBe('1')
    await act(async () => root.unmount())
    container.remove()
  })

  it('flowHighlighted（选中链路上的常态边）：只高亮、不流动', async () => {
    const { container, root } = await renderEdge({ flowHighlighted: true })
    const path = mainPath(container)
    // 整条上下游链路可能上百条边，全做 dashoffset 动画会每帧重绘上百条 path
    // （实测 170 条流动边让 fps 从 18.1 掉到 15.2）→ 链路仅高亮，不流动
    expect(path.style.strokeDasharray).toBe('none')
    expect(path.style.animation).toBe('none')
    // 高亮：不被压暗，不透明度提亮到 0.95
    expect(path.getAttribute('stroke-opacity')).toBe('0.95')
    expect(path.style.strokeWidth).toBe('7px')
    await act(async () => root.unmount())
    container.remove()
  })

  it('flowFlowing（与选中节点直接相连的一跳边）：流动动画', async () => {
    const { container, root } = await renderEdge({ flowHighlighted: true, flowFlowing: true })
    const path = mainPath(container)
    // 虚线沿 source→target 方向滚动（周期 30+20，随 8~12px 线宽放大）
    expect(path.style.strokeDasharray).toBe('30 20')
    expect(path.style.animation).toContain('edgeFlow')
    expect(path.getAttribute('stroke-opacity')).toBe('0.95')
    await act(async () => root.unmount())
    container.remove()
  })

  it('线宽档位（走 inline style，CSS 不会覆盖）：idle=7 / ready=9 / traversed=10 / failed=11 / animated=12', async () => {
    const cases = [
      [{}, '7px'],
      [{ ready: true }, '9px'],
      [{ traversed: true }, '10px'],
      [{ status: 'failed' }, '11px'],
      [{ animated: true }, '12px'],
    ]
    for (const [data, width] of cases) {
      const { container, root } = await renderEdge(data)
      expect(mainPath(container).style.strokeWidth).toBe(width)
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

describe('GradientEdge 执行前沿（ready：源成功、目标未轮到）', () => {
  it('ready：琥珀色静态虚线（不流动，避免上百条边每帧重绘）', async () => {
    const { container, root } = await renderEdge({ ready: true })
    const path = mainPath(container)
    expect(path.getAttribute('stroke')).toBe('var(--edge-ready)')
    // 静态虚线：形状区分「下一个要跑」，但不参与 edgeFlow 动画
    expect(path.style.strokeDasharray).toBe('12 8')
    expect(path.style.animation).toBe('none')
    expect(path.getAttribute('stroke-opacity')).toBe('0.85')
    await act(async () => root.unmount())
    container.remove()
  })

  it('ready 被更高优先级状态覆盖（traversed / failed / animated）', async () => {
    const cases = [
      [{ ready: true, traversed: true }, 'var(--edge-traversed)'],
      [{ ready: true, status: 'failed' }, 'var(--edge-failed)'],
      [{ ready: true, animated: true }, 'url(#gradient-e-test)'],
    ]
    for (const [data, stroke] of cases) {
      const { container, root } = await renderEdge(data)
      expect(mainPath(container).getAttribute('stroke'), JSON.stringify(data)).toBe(stroke)
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('非 ready 的常态边仍是灰色实线（与就绪态形状/颜色都可区分）', async () => {
    const { container, root } = await renderEdge({})
    const path = mainPath(container)
    expect(path.getAttribute('stroke')).toBe('var(--edge-idle)')
    expect(path.style.strokeDasharray).toBe('none')
    await act(async () => root.unmount())
    container.remove()
  })
})
