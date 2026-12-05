// flowHighlight 纯函数单测：点节点突出全上下游链路（同级不突出）
import { describe, it, expect } from 'vitest'
import type { Edge } from '@xyflow/react'
import { computeFlowHighlight } from './flowHighlight'

const edge = (source: string, target: string): Edge => ({
  id: `${source}->${target}`,
  source,
  target,
})

describe('computeFlowHighlight', () => {
  it('无选中返回 null（画布恢复常态渲染）', () => {
    const edges = [edge('A', 'B')]
    expect(computeFlowHighlight(edges, [])).toBeNull()
  })

  it('链式 A→B→C→D：选中 B 时全链路高亮（祖先 A + 后代 C、D）', () => {
    const edges = [edge('A', 'B'), edge('B', 'C'), edge('C', 'D')]
    const hl = computeFlowHighlight(edges, ['B'])!
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'C', 'D']))
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'B->C', 'C->D']))
  })

  it('菱形 A→{B,C}→D：选中 B 时排除同级 C 及其连线', () => {
    const edges = [edge('A', 'B'), edge('A', 'C'), edge('B', 'D'), edge('C', 'D')]
    const hl = computeFlowHighlight(edges, ['B'])!
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'D']))
    expect(hl.nodeIds.has('C')).toBe(false)
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'B->D']))
  })

  it('上级的同级同样排除：S→{P,Q}，P→S2；选中 S2 时只有 S、P 高亮', () => {
    // S2 的祖先是 P 和 S；Q 是 P 的同级（上级的同级），不得高亮
    const edges = [edge('S', 'P'), edge('S', 'Q'), edge('P', 'S2')]
    const hl = computeFlowHighlight(edges, ['S2'])!
    expect(hl.nodeIds).toEqual(new Set(['S', 'P', 'S2']))
    expect(hl.nodeIds.has('Q')).toBe(false)
    expect(hl.edgeIds).toEqual(new Set(['S->P', 'P->S2']))
  })

  it('绕行边不点亮：祖先 A 直连后代 D（绕过选中 B）时该边不高亮', () => {
    const edges = [edge('A', 'B'), edge('B', 'D'), edge('A', 'D')]
    const hl = computeFlowHighlight(edges, ['B'])!
    // A、D 都在高亮节点集合内，但 A->D 是绕行边（不在 B 的路径上）
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'D']))
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'B->D']))
    expect(hl.edgeIds.has('A->D')).toBe(false)
  })

  it('多选求并集：同时选中 B、C（菱形两支）时全图高亮', () => {
    const edges = [edge('A', 'B'), edge('A', 'C'), edge('B', 'D'), edge('C', 'D')]
    const hl = computeFlowHighlight(edges, ['B', 'C'])!
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'C', 'D']))
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'A->C', 'B->D', 'C->D']))
  })

  it('loop 回边不死循环：B→C→B 回环下仍能收敛', () => {
    const edges = [edge('A', 'B'), edge('B', 'C'), edge('C', 'B')]
    const hl = computeFlowHighlight(edges, ['A'])!
    // A 的后代含 B、C（回边 C->B 在正向遍历时被 visited 截断）
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'C']))
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'B->C', 'C->B']))
  })

  it('选中叶子节点：只有祖先链高亮，无后代', () => {
    const edges = [edge('A', 'B'), edge('B', 'C'), edge('B', 'X')]
    const hl = computeFlowHighlight(edges, ['C'])!
    expect(hl.nodeIds).toEqual(new Set(['A', 'B', 'C']))
    expect(hl.nodeIds.has('X')).toBe(false)
    expect(hl.edgeIds).toEqual(new Set(['A->B', 'B->C']))
  })

  it('空图选中单节点：只有自身高亮', () => {
    const hl = computeFlowHighlight([], ['A'])!
    expect(hl.nodeIds).toEqual(new Set(['A']))
    expect(hl.edgeIds.size).toBe(0)
  })
})
