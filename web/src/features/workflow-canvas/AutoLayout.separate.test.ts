// 回归（方案 B）：布局出口的「最小间距校正」。
//
// 事故背景（exec 2110 / workflow 323）：紧凑化折行与降级网格统一用
// DEGRADED_NODE_SEP(20) 排布，节点卡片自带 6px 光晕 + 3px 双层边框后视觉上贴死。
// 实测「加载视频」(486×779 @3586,1902) 与「保存视频」(326×479 @3952,2701)
// 斜对角只隔 20px，x 方向还互相重叠 120px——用户报「加载视频和保存视频有重叠」。
//
// 锁定语义：
// ① 任意两卡之间至少一轴留出 MIN_NODE_GAP；
// ② 已满足间距的布局必须原样返回（不移动、不抖动）；
// ③ 真重叠（含完全重合）必须分离到 ≥ MIN_NODE_GAP；
// ④ 分离不改变节点顺序语义（同一行/列的相对顺序保持），重心不整体漂移；
// ⑤ autoLayout 出口对 ELK 成功路径同样生效，并丢弃失效的正交路由。
import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import { MIN_NODE_GAP, autoLayout, separateNodesByGap } from './AutoLayout'

interface Rect {
  id: string
  x: number
  y: number
  w: number
  h: number
}

function makeNode(id: string, x: number, y: number, w: number, h: number): Node {
  return {
    id,
    position: { x, y },
    measured: { width: w, height: h },
    data: {},
  } as unknown as Node
}

const sizeOf = (n: Node) => ({ width: n.measured!.width!, height: n.measured!.height! })

function rectsOf(nodes: Node[]): Rect[] {
  return nodes.map((n) => ({
    id: n.id,
    x: n.position.x,
    y: n.position.y,
    w: n.measured!.width!,
    h: n.measured!.height!,
  }))
}

/** 两卡在任一轴向的间隙（负值=该轴重叠），取较大者即「分离度」 */
function separation(a: Rect, b: Rect): number {
  const xGap = Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)
  const yGap = Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)
  return Math.max(xGap, yGap)
}

function assertAllSeparated(nodes: Node[], minGap: number) {
  const rects = rectsOf(nodes)
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const gap = separation(rects[i], rects[j])
      expect(
        gap,
        `${rects[i].id} ∩ ${rects[j].id} 分离度 ${gap} < ${minGap}`,
      ).toBeGreaterThanOrEqual(minGap - 1) // 取整误差容差 1px
    }
  }
}

describe('separateNodesByGap', () => {
  it('斜对角贴死的两张卡（复现 exec 2110）被推到至少 MIN_NODE_GAP', () => {
    // 实测坐标：加载视频 486×779，保存视频 326×479，y 间隙 20、x 重叠 120
    const nodes = [
      makeNode('SwLoadVideo', 3586, 1902, 486, 779),
      makeNode('SwSave', 3952, 2701, 326, 479),
    ]
    expect(separation(rectsOf(nodes)[0], rectsOf(nodes)[1])).toBe(20)

    const { nodes: out, moved } = separateNodesByGap(nodes, sizeOf)
    expect(moved).toBe(true)
    assertAllSeparated(out, MIN_NODE_GAP)
    // 沿「推开量更小」的 y 轴拉开：x 不变，仅 y 位移
    expect(out[0].position.x).toBe(3586)
    expect(out[1].position.x).toBe(3952)
  })

  it('水平相邻只隔 20px 的一行卡被推到 MIN_NODE_GAP，且顺序不变', () => {
    const nodes = [
      makeNode('A', 0, 0, 300, 200),
      makeNode('B', 320, 0, 300, 200),
      makeNode('C', 640, 0, 300, 200),
    ]
    const { nodes: out } = separateNodesByGap(nodes, sizeOf)
    assertAllSeparated(out, MIN_NODE_GAP)
    expect(out.map((n) => n.id)).toEqual(['A', 'B', 'C'])
    expect(out[0].position.x).toBeLessThan(out[1].position.x)
    expect(out[1].position.x).toBeLessThan(out[2].position.x)
    expect(out.every((n) => n.position.y === 0)).toBe(true)
  })

  it('完全重合的两张卡被分离到 MIN_NODE_GAP 以上', () => {
    const nodes = [makeNode('X', 100, 100, 220, 100), makeNode('Y', 100, 100, 220, 100)]
    const { nodes: out, moved } = separateNodesByGap(nodes, sizeOf)
    expect(moved).toBe(true)
    assertAllSeparated(out, MIN_NODE_GAP)
  })

  it('已满足间距的布局原样返回（位置不变、moved=false）', () => {
    const nodes = [makeNode('A', 0, 0, 220, 100), makeNode('B', 260, 0, 220, 100)]
    const { nodes: out, moved } = separateNodesByGap(nodes, sizeOf)
    expect(moved).toBe(false)
    expect(out).toBe(nodes)
  })

  it('大卡片链表收敛且不整体漂移（重心守恒）', () => {
    const nodes: Node[] = []
    for (let i = 0; i < 8; i++) {
      // 每张卡高 700、竖向间隔 20（折行 compact 的实际形态）
      nodes.push(makeNode(`n${i}`, 0, i * 720, 480, 700))
    }
    const beforeCenterY =
      nodes.reduce((sum, n) => sum + n.position.y + n.measured!.height! / 2, 0) / nodes.length
    const { nodes: out } = separateNodesByGap(nodes, sizeOf)
    assertAllSeparated(out, MIN_NODE_GAP)
    const afterCenterY =
      out.reduce((sum, n) => sum + n.position.y + n.measured!.height! / 2, 0) / out.length
    expect(Math.abs(afterCenterY - beforeCenterY)).toBeLessThan(1)
  })
})

describe('autoLayout 出口应用最小间距校正', () => {
  it('ELK 成功路径的紧凑化结果满足 MIN_NODE_GAP 且清掉正交路由', async () => {
    // 长链 + 大卡片，强制触发紧凑化（ELK 原始结果是一条超长带）
    const nodes: Node[] = []
    const edges: Edge[] = []
    for (let i = 0; i < 30; i++) {
      nodes.push(makeNode(`n${i}`, 0, 0, 420, 620))
      if (i > 0) edges.push({ id: `e${i}`, source: `n${i - 1}`, target: `n${i}` } as Edge)
    }
    const result = await autoLayout(nodes, edges, { direction: 'LR' })
    expect(result.nodes).toHaveLength(30)
    assertAllSeparated(result.nodes, MIN_NODE_GAP)
    const routed = result.edges.filter((e) => (e.data as Record<string, unknown> | undefined)?.routePoints)
    expect(routed).toHaveLength(0)
  })
})
