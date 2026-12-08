// 连线「就绪态」（ready）：源节点已完成、目标节点还没轮到 —— 执行前沿。
// 用户 2026-12-07 要求「连线按状态区分颜色」：这类边此前与「完全未涉及」的边
// 同为 idle 灰，看不出流程推进到了哪。
import { describe, it, expect } from 'vitest'
import { isEdgeReady } from '@/features/workflow-canvas/WorkflowCanvas'

describe('isEdgeReady（执行前沿判定）', () => {
  it('源 success + 目标 idle/pending/缺省 → 就绪', () => {
    expect(isEdgeReady('A', 'B', { A: 'success', B: 'idle' })).toBe(true)
    expect(isEdgeReady('A', 'B', { A: 'success', B: 'pending' })).toBe(true)
    // 目标未出现在状态表（尚未被播种）同样算未轮到
    expect(isEdgeReady('A', 'B', { A: 'success' })).toBe(true)
    expect(isEdgeReady('A', 'B', { A: 'success', B: '' })).toBe(true)
  })

  it('源未完成 → 不就绪（未涉及，保持 idle 灰）', () => {
    for (const st of ['idle', 'pending', 'running', 'failed', 'skipped', '']) {
      expect(isEdgeReady('A', 'B', { A: st, B: 'idle' }), st).toBe(false)
    }
  })

  it('目标已跑到其它态 → 不就绪（由 traversed/failed/animated/skipped 表达）', () => {
    for (const st of ['success', 'running', 'failed', 'skipped', 'cancelled', 'paused']) {
      expect(isEdgeReady('A', 'B', { A: 'success', B: st }), st).toBe(false)
    }
  })
})
