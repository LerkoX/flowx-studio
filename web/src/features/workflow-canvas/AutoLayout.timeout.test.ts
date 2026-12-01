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

import {
  AUTO_LAYOUT_TIMEOUT_LARGE_MS,
  AUTO_LAYOUT_TIMEOUT_MAX_MS,
  AUTO_LAYOUT_TIMEOUT_MS,
  DEGRADED_LAYOUT_MAX_SPAN,
  autoLayout,
  autoLayoutTimeoutMs,
  estimateLayout,
} from './AutoLayout'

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

// —— E2E round3：46 节点 / 9 分组的图被 5s 硬超时误杀成估算布局 ——

describe('布局超时阈值按图规模自适应', () => {
  it('小幅图维持 5s 基础阈值（不因规模放宽而让首屏长期等待）', () => {
    expect(autoLayoutTimeoutMs(0)).toBe(AUTO_LAYOUT_TIMEOUT_MS)
    expect(autoLayoutTimeoutMs(40, 40)).toBe(AUTO_LAYOUT_TIMEOUT_MS)
  })

  it('46 节点的大图放宽到 20s 以上（compound 布局不再被 5s 误杀）', () => {
    const t = autoLayoutTimeoutMs(46, 60)
    expect(t).toBeGreaterThanOrEqual(AUTO_LAYOUT_TIMEOUT_LARGE_MS)
    expect(t).toBeGreaterThan(AUTO_LAYOUT_TIMEOUT_MS)
  })

  it('规模继续变大按节点/边递增，但有 30s 上限', () => {
    expect(autoLayoutTimeoutMs(80, 120)).toBeGreaterThan(autoLayoutTimeoutMs(46, 60))
    expect(autoLayoutTimeoutMs(5000, 5000)).toBe(AUTO_LAYOUT_TIMEOUT_MAX_MS)
  })

  it('autoLayout 默认采用自适应阈值（大图不再是 5000ms）', async () => {
    // 用「立即失败」的 ELK 观测实际采用的阈值，避免真等 20s
    elkMode.mode = 'throw'
    const nodes = Array.from({ length: 46 }, (_, i) => node(`LN${i}`))
    const result = await autoLayout(nodes, [])
    expect(result.timeoutMs).toBe(autoLayoutTimeoutMs(46, 0))
    expect(result.timeoutMs).toBeGreaterThanOrEqual(AUTO_LAYOUT_TIMEOUT_LARGE_MS)
  }, 10000)

  it('显式 timeoutMs 仍然优先（测试/调用方可钉死阈值）', async () => {
    elkMode.mode = 'hang'
    const result = await autoLayout(CHAIN, CHAIN_EDGES, { timeoutMs: 40 })
    expect(result.timeoutMs).toBe(40)
    expect(result.degraded).toBe('timeout')
  }, 10000)
})

describe('降级告警不刷屏（同一图只警告一次）', () => {
  it('同一张图重复降级只 console.warn 一次，换图再警告', async () => {
    elkMode.mode = 'hang'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const g1e = [node('DUP_A'), node('DUP_B')]
      const g1edges = [edge('DUP_A', 'DUP_B')]
      await autoLayout(g1e, g1edges, { timeoutMs: 30 })
      await autoLayout(g1e, g1edges, { timeoutMs: 30 })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('falling back to estimated layout')

      // 换一张图（节点集合不同）：应当再警告一次
      await autoLayout([node('DUP_A'), node('DUP_C')], g1edges, { timeoutMs: 30 })
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  }, 10000)
})

describe('降级布局必须紧凑（不能拉成超长带）', () => {
  const boxOf = (nodes: Node[]) => {
    const w = 220
    const h = 100
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of nodes) {
      minX = Math.min(minX, n.position.x)
      minY = Math.min(minY, n.position.y)
      maxX = Math.max(maxX, n.position.x + w)
      maxY = Math.max(maxY, n.position.y + h)
    }
    return { width: maxX - minX, height: maxY - minY }
  }

  it('同层 30 个节点会折行：跨度不超过 DEGRADED_LAYOUT_MAX_SPAN', () => {
    // 无边的 30 节点 → 全部落在同一层；不折行时宽度 ≈ 30*(220+20) = 7180px
    const flat = Array.from({ length: 30 }, (_, i) => node(`F${i}`))
    const result = estimateLayout(flat, [], { direction: 'TB' })
    const { width } = boxOf(result.nodes)
    expect(width).toBeLessThanOrEqual(DEGRADED_LAYOUT_MAX_SPAN)
    // 折行后纵向展开（紧凑矩形而不是细长针）
    expect(boxOf(result.nodes).height).toBeGreaterThan(100)
    const unique = new Set(result.nodes.map((n) => `${n.position.x},${n.position.y}`))
    expect(unique.size, '折行后不应有节点重叠').toBe(flat.length)
  })

  it('46 节点 / 9 分组的图：降级布局宽度回到 2000px 以内（事故值是 16970px）', () => {
    const nodes: Node[] = []
    const edges: Edge[] = []
    const groups = []
    for (let g = 0; g < 9; g++) {
      const ids: string[] = []
      for (let i = 0; i < 5; i++) {
        const id = `G${g}_${i}`
        ids.push(id)
        nodes.push(node(id))
      }
      for (let i = 0; i < 4; i++) edges.push(edge(ids[i], ids[i + 1]))
      edges.push(edge(ids[0], ids[2]))
      groups.push({ id: `g${g}`, title: `组${g}`, nodeIds: ids })
    }
    nodes.push(node('Solo')) // 46 个节点，其中一个不属于任何分组

    for (const direction of ['TB', 'LR'] as const) {
      const result = estimateLayout(nodes, edges, { direction, groups })
      const { width, height } = boxOf(result.nodes)
      // 交叉轴（TB 的宽 / LR 的高）必须收在折行跨度内；主轴允许更长（块按带流动）
      const crossSpan = direction === 'TB' ? width : height
      expect(crossSpan, `${direction} 降级布局交叉轴跨度必须收紧`).toBeLessThanOrEqual(
        DEGRADED_LAYOUT_MAX_SPAN,
      )
      expect(Math.max(width, height)).toBeLessThan(3000)
      expect(result.nodes).toHaveLength(46)
      const unique = new Set(result.nodes.map((n) => `${n.position.x},${n.position.y}`))
      expect(unique.size, '降级布局不允许节点重叠').toBe(nodes.length)
    }
  })

  it('分组块之间不重叠（各组占独立区域，便于画布上辨认）', () => {
    const nodes: Node[] = []
    const edges: Edge[] = []
    const groups = [] as { id: string; title: string; nodeIds: string[] }[]
    for (let g = 0; g < 3; g++) {
      const ids = [0, 1, 2].map((i) => `H${g}_${i}`)
      ids.forEach((id) => nodes.push(node(id)))
      edges.push(edge(ids[0], ids[1]), edge(ids[1], ids[2]))
      groups.push({ id: `h${g}`, title: `H${g}`, nodeIds: ids })
    }
    for (const direction of ['TB', 'LR'] as const) {
      const result = estimateLayout(nodes, edges, { direction, groups })
      const bbox = (ids: string[]) => {
        const picked = result.nodes.filter((n) => ids.includes(n.id))
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const n of picked) {
          minX = Math.min(minX, n.position.x)
          minY = Math.min(minY, n.position.y)
          maxX = Math.max(maxX, n.position.x + 220)
          maxY = Math.max(maxY, n.position.y + 100)
        }
        return { minX, minY, maxX, maxY }
      }
      const boxes = groups.map((g) => bbox(g.nodeIds))
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]
          const b = boxes[j]
          const overlap = a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
          expect(overlap, `${direction} 下第 ${i}/${j} 组的包围盒不得重叠`).toBe(false)
        }
      }
    }
  })
})
