// GradientEdge 关联高亮压暗：flowDimmed 时边退到背景（低透明度、无光晕、无动画）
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
  it('flowDimmed：主路径压暗到 0.15、无光晕 drop-shadow、带断言标记', async () => {
    const { container, root } = await renderEdge({ flowDimmed: true })
    const path = mainPath(container)
    expect(path).toBeTruthy()
    expect(path.style.opacity).toBe('0.15')
    expect(path.style.filter).toBe('none')
    expect(path.getAttribute('data-flow-dimmed')).toBe('true')
    // 运行中光晕层在压暗时不渲染
    expect(container.querySelector('path.edge-neon-halo')).toBeNull()
    await act(async () => root.unmount())
    container.remove()
  })

  it('flowDimmed + animated（运行中但不在选中链路上）：光晕层不渲染', async () => {
    const { container, root } = await renderEdge({ flowDimmed: true, animated: true })
    expect(container.querySelector('path.edge-neon-halo')).toBeNull()
    const path = mainPath(container)
    expect(path.style.opacity).toBe('0.15')
    await act(async () => root.unmount())
    container.remove()
  })

  it('未压暗的常态边：默认透明度、无断言标记', async () => {
    const { container, root } = await renderEdge({})
    const path = mainPath(container)
    expect(path.style.opacity).toBe('0.55')
    expect(path.getAttribute('data-flow-dimmed')).toBeNull()
    await act(async () => root.unmount())
    container.remove()
  })

  it('未压暗的运行中边：渐变高亮 + 光晕层渲染', async () => {
    const { container, root } = await renderEdge({ animated: true })
    expect(container.querySelector('path.edge-neon-halo')).toBeTruthy()
    const path = mainPath(container)
    expect(path.style.opacity).toBe('1')
    await act(async () => root.unmount())
    container.remove()
  })

  it('flowHighlighted（选中链路上的常态边）：流动方向动画 + 加粗到 14', async () => {
    const { container, root } = await renderEdge({ flowHighlighted: true })
    const path = mainPath(container)
    // 虚线沿 source→target 方向滚动，指示数据流向
    expect(path.style.strokeDasharray).toBe('10 6')
    expect(path.style.animation).toContain('edgeFlow')
    // 高亮常态边：idle 档加粗 3.5×（4→14），透明度提亮
    expect(mainPath(container).getAttribute('stroke-width')).toBe('14')
    expect(path.style.opacity).toBe('0.95')
    await act(async () => root.unmount())
    container.remove()
  })

  it('加粗 3.5× 档位：idle=14 / traversed=16 / failed=18 / animated=19', async () => {
    const cases = [
      [{}, '14'],
      [{ traversed: true }, '16'],
      [{ status: 'failed' }, '18'],
      [{ animated: true }, '19'],
    ]
    for (const [data, width] of cases) {
      const { container, root } = await renderEdge(data)
      expect(mainPath(container).getAttribute('stroke-width')).toBe(width)
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
