// @ts-nocheck — 性能/健壮性回归（perf P-4 / P-3）：ELK 布局的超时与失败兜底。
//
// 事故背景：`await elk.layout()` 没有超时，worker 挂起时 autoLayout 永不 resolve，
// 画布永久停在上一轮布局；而 ELK 抛错又会冒泡到「图解析」的 catch，被误报成
// 「图语法错误」并把整张画布清空。约定：
// ① 超时 / 抛错都降级为估算布局（画布仍可用），并带回可识别原因；
// ② 降级路径不得吞掉节点/边，也不得留下旧的连线路由点。
import { describe, expect, it, vi } from 'vitest'
import type { Edge, Node } from '@xyflow/react'

const elkMode = vi.hoisted(() => ({ mode: 'hang' as 'hang' | 'throw' }))

vi.mock('elkjs/lib/elk.bundled.js', () => ({
  default: class {
    layout() {
      if (elkMode.mode === 'throw') return Promise.reject(new Error('elk worker crashed'))
      // 模拟 worker 挂起：永不 resolve
      return new Promise(() => {})
    }
  },
}))

import { autoLayout, estimateLayout } from './AutoLayout'

const node = (id: string): Node => ({ id, position: { x: 0, y: 0 }, data: {} })
const edge = (source: string, target: string): Edge => ({
  id: `${source}->${target}`,
  source,
  target,
})

const CHAIN = [node('A'), node('B'), node('C')]
const CHAIN_EDGES = [edge('A', 'B'), edge('B', 'C')]

describe('autoLayout 的超时/失败兜底（P-4）', () => {
  it('ELK 超时：降级为估算布局并标记 degraded=timeout', async () => {
    elkMode.mode = 'hang'
    const result = await autoLayout(CHAIN, CHAIN_EDGES, { direction: 'TB', timeoutMs: 50 })

    expect(result.degraded, '超时必须被识别为 timeout（而不是抛给调用方）').toBe('timeout')
    expect(result.nodes, '降级仍要返回全部节点').toHaveLength(3)
    expect(result.edges, '降级仍要返回全部边').toHaveLength(2)
    const byId = Object.fromEntries(result.nodes.map((n) => [n.id, n.position]))
    // TB：A → B → C 逐层向下
    expect(byId.B.y).toBeGreaterThan(byId.A.y)
    expect(byId.C.y).toBeGreaterThan(byId.B.y)
    // 同层/上层不重叠：至少有一个节点离开了原点
    expect(result.nodes.some((n) => n.position.x !== 0 || n.position.y !== 0)).toBe(true)
  }, 10000)

  it('ELK 抛错：降级为估算布局并标记 degraded=layout-error', async () => {
    elkMode.mode = 'throw'
    const result = await autoLayout(CHAIN, CHAIN_EDGES, { direction: 'TB', timeoutMs: 1000 })

    expect(result.degraded, '布局失败与超时必须是两种可区分原因（文案不同）').toBe('layout-error')
    expect(result.nodes).toHaveLength(3)
  }, 10000)
})

describe('estimateLayout（降级布局）', () => {
  it('按最长路径分层，方向决定主轴，且清掉旧的连线路由点', () => {
    const withRoute = [
      { ...edge('A', 'B'), data: { routePoints: [{ x: 1, y: 2 }] } },
      edge('B', 'C'),
    ]
    const tb = estimateLayout(CHAIN, withRoute, { direction: 'TB' })
    const tbPos = Object.fromEntries(tb.nodes.map((n) => [n.id, n.position]))
    expect(tbPos.A.y).toBeLessThan(tbPos.B.y)
    expect(tbPos.B.y).toBeLessThan(tbPos.C.y)
    expect(tb.edges[0].data.routePoints, '估算布局不路由连线，必须清掉旧 routePoints').toBeUndefined()

    const lr = estimateLayout(CHAIN, CHAIN_EDGES, { direction: 'LR' })
    const lrPos = Object.fromEntries(lr.nodes.map((n) => [n.id, n.position]))
    expect(lrPos.A.x).toBeLessThan(lrPos.B.x)
    expect(lrPos.B.x).toBeLessThan(lrPos.C.x)
  })

  it('环上节点不会全叠在原点（Kahn 无法展开时补到最后一层）', () => {
    const cyclic = [node('A'), node('B'), node('C')]
    const result = estimateLayout(cyclic, [edge('A', 'B'), edge('B', 'A'), edge('B', 'C')], {
      direction: 'TB',
    })
    const positions = result.nodes.map((n) => `${n.position.x},${n.position.y}`)
    expect(new Set(positions).size, '同类节点不应完全重叠').toBeGreaterThan(1)
  })
})
