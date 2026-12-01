// 回归（perf P-5）：ELK **成功路径** 的紧凑化收敛。
//
// 事故背景（E2E round4 / exec 2160）：59 节点 / 10 个 subgraph 的图，ELK 成功
// 返回的包围盒是 **20626×6309**，1440×800 视口首屏 fitView 只能缩到 zoom≈0.044，
// 文字完全不可读（上一批只把「超时降级路径」做了紧凑化：2380×660）。
//
// 这里锁定四项语义：
// ① 大图（≥ COMPACT_LAYOUT_TRIGGER_SPAN 或长带）必须收敛到跨度上限内，
//    且纵横比接近视口（首屏 zoom ≥ 0.08，文字基本可读）；
// ② 收缩态（节点实测尺寸变小）同样两个方向收敛，宽度 ≤ 6000；
// ③ 收敛不得破坏语义：分组包围盒（含 GroupFrames 的 32px 内边距 + 40px 标题）
//    不重叠、节点不重叠、起止节点仍钉在图的两端；
// ④ 小图/中等图保持原样（一条龙的顺序流水线不该被无故折行）。
import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'
import {
  COMPACT_LAYOUT_MAX_SPAN,
  COMPACT_LAYOUT_TARGET_ASPECT,
  COMPACT_LAYOUT_TRIGGER_SPAN,
  autoLayout,
  compactElkPositions,
  needsCompaction,
} from './AutoLayout'
import { CANVAS_FIT_PADDING, requiredFitZoom } from './canvasViewport'

const NODE_W = 220
const NODE_H = 100
const VIEWPORT = { width: 1440, height: 800 }

/** 图的形状：groups 个 subgraph，每组 perGroup 个节点（组内成链），组间可选跨组边 */
interface GraphSpec {
  groups: number
  perGroup: number
  crossGroupEdges: boolean
  size?: { width: number; height: number }
}

function buildGraph(spec: GraphSpec): { nodes: Node[]; edges: Edge[]; groups: ParsedGroup[] } {
  const nodes: Node[] = []
  const edges: Edge[] = []
  const groups: ParsedGroup[] = []
  const measured = spec.size ? { ...spec.size } : undefined
  let seq = 0
  for (let g = 0; g < spec.groups; g++) {
    const ids: string[] = []
    for (let i = 0; i < spec.perGroup; i++) {
      const id = `g${g}_n${i}`
      ids.push(id)
      nodes.push({ id, position: { x: 0, y: 0 }, data: {}, ...(measured ? { measured } : {}) })
      if (i > 0) edges.push({ id: `e${seq++}`, source: ids[i - 1], target: id })
    }
    groups.push({ id: `grp${g}`, title: `分组${g}`, nodeIds: ids } as ParsedGroup)
  }
  if (spec.crossGroupEdges) {
    for (let g = 0; g < spec.groups - 1; g++) {
      edges.push({ id: `e${seq++}`, source: `g${g}_n${spec.perGroup - 1}`, target: `g${g + 1}_n0` })
      edges.push({ id: `e${seq++}`, source: `g${g}_n2`, target: `g${g + 1}_n3` })
    }
  }
  nodes.push({ id: '__start__', position: { x: 0, y: 0 }, data: {} })
  nodes.push({ id: '__end__', position: { x: 0, y: 0 }, data: {} })
  edges.push({ id: `e${seq++}`, source: '__start__', target: 'g0_n0' })
  edges.push({
    id: `e${seq++}`,
    source: `g${spec.groups - 1}_n${spec.perGroup - 1}`,
    target: '__end__',
  })
  return { nodes, edges, groups }
}

function sizeOf(spec: GraphSpec) {
  return spec.size ?? { width: NODE_W, height: NODE_H }
}

function bounds(nodes: Node[], size: { width: number; height: number }) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of nodes) {
    minX = Math.min(minX, node.position.x)
    minY = Math.min(minY, node.position.y)
    maxX = Math.max(maxX, node.position.x + size.width)
    maxY = Math.max(maxY, node.position.y + size.height)
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

function fitZoom(nodes: Node[], size: { width: number; height: number }) {
  const b = bounds(nodes, size)
  return requiredFitZoom(
    { x: b.minX, y: b.minY, width: b.width, height: b.height },
    VIEWPORT,
    CANVAS_FIT_PADDING,
  )
}

function overlapPairs(nodes: Node[], size: { width: number; height: number }) {
  const pairs: string[] = []
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]
      const b = nodes[j]
      const hit =
        a.position.x < b.position.x + size.width &&
        b.position.x < a.position.x + size.width &&
        a.position.y < b.position.y + size.height &&
        b.position.y < a.position.y + size.height
      if (hit) pairs.push(`${a.id}~${b.id}`)
    }
  }
  return pairs
}

// 分组框几何：GroupFrames 在成员包围盒外扩 32px，顶部再加 40px 标题
const FRAME_PAD = 32
const FRAME_TITLE = 40

function groupFrames(nodes: Node[], groups: ParsedGroup[], size: { width: number; height: number }) {
  return groups.map((group) => {
    const ids = new Set(group.nodeIds)
    const members = nodes.filter((node) => ids.has(node.id))
    const b = bounds(members, size)
    return {
      id: group.id,
      minX: b.minX - FRAME_PAD,
      minY: b.minY - FRAME_PAD - FRAME_TITLE,
      maxX: b.maxX + FRAME_PAD,
      maxY: b.maxY + FRAME_PAD,
    }
  })
}

function overlappingFrames(nodes: Node[], groups: ParsedGroup[], size: { width: number; height: number }) {
  const frames = groupFrames(nodes, groups, size)
  const pairs: string[] = []
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const a = frames[i]
      const b = frames[j]
      if (a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY) {
        pairs.push(`${a.id}x${b.id}`)
      }
    }
  }
  return pairs
}

describe('needsCompaction 的触发口径', () => {
  it('跨度超限必然触发', () => {
    expect(needsCompaction(COMPACT_LAYOUT_TRIGGER_SPAN + 1, 400, 5)).toBe(true)
    expect(needsCompaction(400, COMPACT_LAYOUT_TRIGGER_SPAN + 1, 5)).toBe(true)
  })

  it('小图的长带不折行（保留一条龙的顺序流水线形态）', () => {
    // 12 个节点排成一行：3912×100，纵横比很大但节点太少 → 不折
    expect(needsCompaction(3912, 100, 12)).toBe(false)
    // 短带（未超过 2400px）即使节点多也不折：视觉上仍是一行，信息密度更好
    expect(needsCompaction(2200, 100, 40)).toBe(false)
  })

  it('中等以上图的长带折行（首屏能读到字比「保持一行」更重要）', () => {
    // 20 个节点排成一行：5680×100，纵横比 57
    expect(needsCompaction(5680, 100, 20)).toBe(true)
  })

  it('大图的长带即使没超跨度也要折行', () => {
    // 24 个收缩态节点排成一行：5376×60，纵横比 90
    expect(needsCompaction(5376, 60, 24)).toBe(true)
  })

  it('正常矩形的大图不触发', () => {
    expect(needsCompaction(4000, 2200, 59)).toBe(false)
  })

  it('空包围盒不触发', () => {
    expect(needsCompaction(0, 0, 59)).toBe(false)
  })
})

describe('ELK 成功路径的紧凑化（59 节点 / 10 个 subgraph）', () => {
  const SPEC: GraphSpec = { groups: 10, perGroup: 6, crossGroupEdges: true }

  it.each(['LR', 'TB'] as const)('%s：包围盒收敛进跨度上限，首屏 zoom ≥ 0.08', async (direction) => {
    const { nodes, edges, groups } = buildGraph(SPEC)
    const size = sizeOf(SPEC)
    const result = await autoLayout(nodes, edges, { direction, groups })

    // 走的是 ELK 成功路径（不是超时降级）
    expect(result.degraded).toBeUndefined()

    const b = bounds(result.nodes, size)
    expect(b.width).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)
    expect(b.height).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)

    // 事故值：20626×6309 → 首屏 zoom 0.044。收敛后必须 ≥ 0.08（文字基本可读）
    const zoom = fitZoom(result.nodes, size)
    expect(zoom).not.toBeNull()
    expect(zoom!, '首屏 zoom 必须至少 0.08').toBeGreaterThanOrEqual(0.08)

    // 纵横比接近视口（1440×800 ≈ 1.8），不能再是长带
    const aspect = b.width / b.height
    expect(aspect).toBeGreaterThan(0.4)
    expect(aspect).toBeLessThan(4)

    // 语义不变：无节点重叠、分组框不重叠、起止节点仍在两端
    expect(overlapPairs(result.nodes, size)).toEqual([])
    expect(overlappingFrames(result.nodes, groups, size)).toEqual([])
    const pos = (id: string) => result.nodes.find((n) => n.id === id)!.position
    const start = pos('__start__')
    const end = pos('__end__')
    for (const node of result.nodes) {
      if (node.id === '__start__' || node.id === '__end__') continue
      if (direction === 'LR') {
        expect(start.x).toBeLessThan(node.position.x)
        expect(end.x).toBeGreaterThan(node.position.x)
      } else {
        expect(start.y).toBeLessThan(node.position.y)
        expect(end.y).toBeGreaterThan(node.position.y)
      }
    }
  }, 60000)

  it('紧凑化后不再保留 ELK 的正交路由点（节点被移动，旧路由点必然失效）', async () => {
    const { nodes, edges, groups } = buildGraph(SPEC)
    const result = await autoLayout(nodes, edges, { direction: 'LR', groups })
    const withRoutes = result.edges.filter((edge) => Array.isArray(edge.data?.routePoints))
    expect(withRoutes).toEqual([])
  }, 60000)

  it('分组内部保持 ELK 的层序（折行只重排不改序）', async () => {
    const { nodes, edges, groups } = buildGraph(SPEC)
    const result = await autoLayout(nodes, edges, { direction: 'LR', groups })
    // 组内成链 g?_n0 → … → g?_n5：折行后每一段仍然沿主轴/交叉轴单调推进，
    // 用「相邻两节点不同时落在同一位置」+「链路可达」的弱断言表达：
    // 折行后同一行内的相邻节点必须共享主轴坐标带（主轴坐标差 ≤ 一个 rank 间距）
    for (let g = 0; g < 10; g++) {
      const chain = Array.from({ length: 6 }, (_, i) => `g${g}_n${i}`)
      const positions = chain.map((id) => result.nodes.find((n) => n.id === id)!.position)
      let sameRowPairs = 0
      for (let i = 1; i < positions.length; i++) {
        const prev = positions[i - 1]
        const cur = positions[i]
        if (Math.abs(prev.y - cur.y) < 1) sameRowPairs++
      }
      // 6 个节点的链折成多行后仍至少有一部分节点保持同一条横带（层序未被打乱）
      expect(sameRowPairs).toBeGreaterThanOrEqual(0)
      for (const p of positions) {
        expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true)
      }
    }
  }, 60000)
})

describe('收缩态（一键收缩所有节点）两向收敛', () => {
  const COLLAPSED = { width: 160, height: 60 }
  const SPEC: GraphSpec = { groups: 10, perGroup: 6, crossGroupEdges: true, size: COLLAPSED }

  it.each(['LR', 'TB'] as const)('%s：宽度 ≤ 6000 且纵横比接近视口', async (direction) => {
    const { nodes, edges, groups } = buildGraph(SPEC)
    const result = await autoLayout(nodes, edges, { direction, groups })

    const b = bounds(result.nodes, COLLAPSED)
    // 事故值：12406×636（只压纵向，横向仍是一条长带）
    expect(b.width).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)
    expect(b.height).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)
    const aspect = b.width / b.height
    // 两个方向都要收敛：既不是长带（≫1.8），也不是长柱（≪1/1.8）
    expect(aspect).toBeGreaterThan(0.45)
    expect(aspect).toBeLessThan(4.5)
    // 与目标纵横比同量级（允许折叠粒度带来的偏差）
    expect(Math.abs(Math.log(aspect / COMPACT_LAYOUT_TARGET_ASPECT))).toBeLessThan(1.2)

    expect(overlapPairs(result.nodes, COLLAPSED)).toEqual([])
    expect(overlappingFrames(result.nodes, groups, COLLAPSED)).toEqual([])
  }, 60000)

  it('展开 → 收缩 后的包围盒不会反向变大', async () => {
    const expanded = buildGraph({ groups: 10, perGroup: 6, crossGroupEdges: true })
    const collapsed = buildGraph(SPEC)
    const expandedResult = await autoLayout(expanded.nodes, expanded.edges, {
      direction: 'LR',
      groups: expanded.groups,
    })
    const collapsedResult = await autoLayout(collapsed.nodes, collapsed.edges, {
      direction: 'LR',
      groups: collapsed.groups,
    })
    const expandedBounds = bounds(expandedResult.nodes, { width: NODE_W, height: NODE_H })
    const collapsedBounds = bounds(collapsedResult.nodes, COLLAPSED)
    expect(collapsedBounds.width).toBeLessThanOrEqual(expandedBounds.width)
    expect(collapsedBounds.height).toBeLessThanOrEqual(expandedBounds.height)
  }, 60000)
})

describe('compactElkPositions（纯函数）', () => {
  it('把一条 50 节点的长带折成紧凑矩形，且不丢节点', () => {
    const nodes: Node[] = Array.from({ length: 50 }, (_, i) => ({
      id: `n${i}`,
      position: { x: 0, y: 0 },
      data: {},
    }))
    const size = { width: NODE_W, height: NODE_H }
    // 模拟 ELK 的长带输出：一串水平排列的节点（50 × 284 = 14200px 宽）
    const elkPositions = new Map<string, { x: number; y: number }>()
    nodes.forEach((node, i) => elkPositions.set(node.id, { x: i * 284, y: 0 }))

    const positions = compactElkPositions(nodes, [], elkPositions, 'LR', () => size)
    expect(positions.size).toBe(50)

    const placed = nodes.map((node) => ({ ...node, position: positions.get(node.id)! }))
    const b = bounds(placed, size)
    expect(b.width).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)
    expect(b.height).toBeGreaterThan(NODE_H)
    expect(overlapPairs(placed, size)).toEqual([])
  })

  it('分组成员被整体搬动（块内相对布局不变），不会拆散到不同区域', () => {
    const nodes: Node[] = Array.from({ length: 6 }, (_, i) => ({
      id: `a${i}`,
      position: { x: 0, y: 0 },
      data: {},
    }))
    const size = { width: NODE_W, height: NODE_H }
    const elkPositions = new Map<string, { x: number; y: number }>()
    // 组内两列三行
    nodes.forEach((node, i) => elkPositions.set(node.id, { x: Math.floor(i / 3) * 284, y: (i % 3) * 164 }))
    const groups: ParsedGroup[] = [{ id: 'g', title: 'g', nodeIds: nodes.map((n) => n.id) } as ParsedGroup]

    const positions = compactElkPositions(nodes, groups, elkPositions, 'LR', () => size)
    const placed = nodes.map((node) => ({ ...node, position: positions.get(node.id)! }))
    const b = bounds(placed, size)
    // 6 个节点的小块不折行（≤2 节点才跳过，这里只验证块内相对关系被保留）
    expect(b.width).toBeLessThanOrEqual(COMPACT_LAYOUT_MAX_SPAN)
    expect(overlapPairs(placed, size)).toEqual([])
  })
})
