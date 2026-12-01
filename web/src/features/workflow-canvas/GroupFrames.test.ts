// @ts-nocheck — 性能回归（perf P-7）：分组包围盒的计算口径与复杂度。
//
// 旧实现把 bbox 计算写在 render 里，且对每个分组做一次 nodes.filter + includes
// （O(G·N·M)）——平移/缩放每帧都重算。现在抽成纯函数 + useMemo：
// ① 一次建的「节点 → 首个所属分组」索引，单遍 O(N + ΣM)；
// ② 与 AutoLayout 同口径：一个节点只归属首个包含它的分组。
import { describe, expect, it } from 'vitest'
import type { Node } from '@xyflow/react'
import { computeGroupFrames } from './GroupFrames'

const node = (id: string, x: number, y: number, w?: number, h?: number): Node => ({
  id,
  position: { x, y },
  data: {},
  measured: w && h ? { width: w, height: h } : undefined,
})

const PAD = 32
const TITLE_H = 40

describe('computeGroupFrames', () => {
  it('按成员节点的位置与实测尺寸算包围盒（含内边距与标题带）', () => {
    const nodes = [node('A', 100, 200, 300, 150), node('B', 500, 200, 100, 100), node('C', 900, 900)]
    const frames = computeGroupFrames(nodes, [{ id: 'g1', title: '组一', nodeIds: ['A', 'B'] }])

    expect(frames).toHaveLength(1)
    const f = frames[0]
    expect(f.title).toBe('组一')
    expect(f.x).toBe(100 - PAD)
    expect(f.y).toBe(200 - PAD - TITLE_H)
    expect(f.w).toBe(500 + 100 - 100 + PAD * 2)
    expect(f.h).toBe(200 + 150 - 200 + PAD * 2 + TITLE_H)
  })

  it('没有实测尺寸时用兜底尺寸；成员全不存在时不出框', () => {
    const frames = computeGroupFrames([node('A', 0, 0)], [
      { id: 'g1', title: '有成员', nodeIds: ['A'] },
      { id: 'g2', title: '幽灵组', nodeIds: ['missing'] },
    ])
    expect(frames).toHaveLength(1)
    expect(frames[0].id).toBe('g1')
    expect(frames[0].w).toBe(220 + PAD * 2)
  })

  it('同一节点出现在多个分组时只归首个分组（与 AutoLayout 口径一致）', () => {
    const nodes = [node('A', 0, 0, 100, 100), node('B', 400, 0, 100, 100)]
    const frames = computeGroupFrames(nodes, [
      { id: 'g1', title: 'first', nodeIds: ['A'] },
      { id: 'g2', title: 'second', nodeIds: ['A', 'B'] },
    ])
    // g1 只含 A；g2 只剩 B（A 已被 g1 认领）
    expect(frames).toHaveLength(2)
    const g2 = frames.find((f) => f.id === 'g2')
    expect(g2.w).toBe(100 + PAD * 2)
  })

  it('空分组列表直接返回空数组', () => {
    expect(computeGroupFrames([node('A', 0, 0)], [])).toEqual([])
  })
})
