// 回归（workflow 361/362 同构）：ELK compound 布局与 GroupFrames 分组框的口径契约。
//
// 事故背景（canvas/361、/362 实测）：「subgraph 框重叠 / 节点超过分组框」：
// ① 上下相邻分组的成员间隙只有 98px（组 padding top=50/bottom=20 + nodeNode=28），
//    而框需要 104px（32+40+32）→ zoom=1 就重叠 6px；
// ② fitView zoom≈0.22 时 GroupFrames 的屏幕像素补偿（20/zoom 标题带）无限放大 →
//    框重叠 56px，邻组框边线穿过节点卡片；
// ③ INCLUDE_CHILDREN 下 layoutOptions 不穿透 compound：组内层间距掉到 ELK 默认
//    20px（配置的 64 未生效），卡片贴死。
//
// 修复契约（AutoLayout.ts 与 GroupFrames.tsx 的数值是一对，不得单方面改动）：
// - AutoLayout：GROUP_PAD_SIDE=32 / GROUP_PAD_TOP=72（= 框的 PAD/TITLE 口径，
//   ELK compound 包围盒 = 前端画的框）、分组图组间 nodeNode=104 /
//   betweenLayers=144（成员级间隙纵向 104+72+32=208 / 横向 144+32+32=208+）、
//   compound 逐层重声明整套间距（组内 betweenLayers 恢复 64）；
// - GroupFrames：屏幕像素补偿封顶 band≤100 / pad≤66 → 框需求上限
//   100+66+32=198 < 组间成员间隙 208/220 → 任何 zoom 分组框互不重叠。
//
// 这里用 361 同构 fixture（4 分组 + 跨组边，实测尺寸注入）锁定：
// 组内层间距 ≥64；zoom 1.0→0.05 全档分组框（按 GroupFrames 真实现绘制）
// 互不重叠、节点都在自己分组的框内。
import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'
import { autoLayout } from './AutoLayout'
import {
  FRAME_COMPENSATION_PAD_CAP,
  FRAME_COMPENSATION_TITLE_CAP,
  FRAME_MIN_PAD_PX,
  FRAME_PAD,
  FRAME_TITLE_H,
  computeGroupFrames,
  frameLayout,
  syncNodeRects,
  type FrameLayout,
  type GroupFrame,
} from './GroupFrames'

/** workflow 361 的实测节点尺寸（nodeSize 优先读 measured） */
const SIZES: Record<string, { width: number; height: number }> = {
  A: { width: 326, height: 391 },
  B: { width: 326, height: 391 },
  ImplA: { width: 706, height: 460 },
  ImplB: { width: 706, height: 460 }, // G2 与 G1 同构
  VerifyA: { width: 706, height: 436 },
  VerifyB: { width: 706, height: 436 },
  CkptA: { width: 326, height: 367 },
  CkptB: { width: 326, height: 367 },
  MergeA: { width: 326, height: 421 },
  MergeB: { width: 326, height: 421 },
  E2E: { width: 706, height: 436 },
}

/** 361 同构 fixture：G1/G2 实现链 → G3 合并 → G4 端到端，跨组边收敛 */
function buildFixture(): { nodes: Node[]; edges: Edge[]; groups: ParsedGroup[] } {
  const nodes = Object.keys(SIZES).map((id) => ({
    id,
    position: { x: 0, y: 0 },
    data: {},
    measured: { ...SIZES[id] },
  })) as unknown as Node[]

  const edges: Edge[] = []
  let seq = 0
  const chain = (ids: string[]) => {
    for (let i = 1; i < ids.length; i++) {
      edges.push({ id: `e${seq++}`, source: ids[i - 1], target: ids[i] } as Edge)
    }
  }
  chain(['A', 'ImplA', 'VerifyA', 'CkptA'])
  chain(['B', 'ImplB', 'VerifyB', 'CkptB'])
  chain(['MergeA', 'MergeB'])
  edges.push({ id: `e${seq++}`, source: 'CkptA', target: 'MergeA' } as Edge)
  edges.push({ id: `e${seq++}`, source: 'CkptB', target: 'MergeB' } as Edge)
  edges.push({ id: `e${seq++}`, source: 'MergeB', target: 'E2E' } as Edge)

  const groups = [
    { id: 'G1', title: '实现A', nodeIds: ['A', 'ImplA', 'VerifyA', 'CkptA'] },
    { id: 'G2', title: '实现B', nodeIds: ['B', 'ImplB', 'VerifyB', 'CkptB'] },
    { id: 'G3', title: '合并', nodeIds: ['MergeA', 'MergeB'] },
    { id: 'G4', title: '端到端', nodeIds: ['E2E'] },
  ] as unknown as ParsedGroup[]
  return { nodes, edges, groups }
}

async function layout361() {
  const { nodes, edges, groups } = buildFixture()
  const result = await autoLayout(nodes, edges, { direction: 'LR', groups })
  // 锁定 ELK 成功路径（降级布局走的是 COMPACT_LAYOUT_BLOCK_GAP 书架排布，
  // 测不了 ELK compound 的口径）
  expect(result.degraded).toBeUndefined()
  return { result, groups }
}

describe('AutoLayout × GroupFrames 口径契约（workflow 361 同构）', () => {
  const ZOOMS = [1, 0.35, 0.22, 0.15, 0.1, 0.08, 0.05]

  it('INCLUDE_CHILDREN 穿透修复：组内相邻层间距 ≥ 64（不再掉到 ELK 默认 20px）', async () => {
    const { result } = await layout361()
    const byId = new Map(result.nodes.map((n) => [n.id, n]))
    // LR：层 = 列，组内相邻层间隙 = 后一列 x − 前一列右边界
    const chainPairs = [
      ['A', 'ImplA'],
      ['ImplA', 'VerifyA'],
      ['VerifyA', 'CkptA'],
      ['B', 'ImplB'],
      ['ImplB', 'VerifyB'],
      ['VerifyB', 'CkptB'],
      ['MergeA', 'MergeB'],
    ] as const
    for (const [from, to] of chainPairs) {
      const f = byId.get(from)!
      const t = byId.get(to)!
      const gap = t.position.x - (f.position.x + SIZES[from].width)
      expect(gap, `${from}→${to} 的 x 方向间隙 ${gap}`).toBeGreaterThanOrEqual(64 - 1) // 取整容差 1px
    }
  })

  it('zoom 1.0→0.05 全档：分组框互不重叠（交叠 >0.5 屏幕px 即失败）、节点都在自己分组的框内', async () => {
    const { result, groups } = await layout361()
    const rects = syncNodeRects(null, result.nodes)
    const frames = computeGroupFrames(rects, groups)
    expect(frames).toHaveLength(4)

    for (const zoom of ZOOMS) {
      const layouts = new Map<GroupFrame, FrameLayout>(frames.map((f) => [f, frameLayout(f, zoom)]))

      // ① 任意两框不重叠：交叠（取交叠区较小边，换算屏幕像素）≤ 0.5px
      for (let i = 0; i < frames.length; i++) {
        for (let j = i + 1; j < frames.length; j++) {
          const a = layouts.get(frames[i])!
          const b = layouts.get(frames[j])!
          const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left)
          const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top)
          const overlap = w > 0 && h > 0 ? Math.min(w, h) * zoom : 0
          expect(
            overlap,
            `zoom=${zoom} 框「${frames[i].title}」×「${frames[j].title}」交叠 ${overlap.toFixed(2)} 屏幕px`,
          ).toBeLessThanOrEqual(0.5)
        }
      }

      // ② 每个成员节点矩形都在自己分组的框内（绘制矩形 ⊇ 缓存矩形 ⊇ 成员矩形）
      for (const g of groups) {
        const frame = frames.find((f) => f.id === g.id)!
        const drawn = layouts.get(frame)!
        for (const r of rects.filter((rect) => g.nodeIds.includes(rect.id))) {
          expect(drawn.left, `zoom=${zoom} ${r.id} 左边出框`).toBeLessThanOrEqual(r.x)
          expect(drawn.top, `zoom=${zoom} ${r.id} 上边出框`).toBeLessThanOrEqual(r.y)
          expect(
            drawn.left + drawn.width,
            `zoom=${zoom} ${r.id} 右边出框`,
          ).toBeGreaterThanOrEqual(r.x + r.w)
          expect(
            drawn.top + drawn.height,
            `zoom=${zoom} ${r.id} 下边出框`,
          ).toBeGreaterThanOrEqual(r.y + r.h)
        }
      }
    }
  })

  it('契约数值核对：框需求上限 198（100+66+32）< 组间成员间隙（纵向 208 / 横向 208+）', () => {
    // 封顶后的 band/pad 极值
    const capBand = Math.max(FRAME_TITLE_H, FRAME_COMPENSATION_TITLE_CAP)
    const capPad = Math.max(FRAME_PAD, FRAME_COMPENSATION_PAD_CAP)
    expect(capBand).toBe(100)
    expect(capPad).toBe(66)
    // 框需求上限 = band + pad + FRAME_PAD
    expect(capBand + capPad + FRAME_PAD).toBe(198)

    // frameLayout 的补偿公式在深 zoom 下确实封顶（不再随 1/zoom 无限放大）
    const probe = { id: 'p', title: 'p', color: '0,0,0', x: 100, y: 200, w: 400, h: 300 }
    for (const zoom of [0.05, 0.01, 0.001]) {
      const l = frameLayout(probe, zoom)
      // 上外扩恰为 band 封顶值 − TITLE_H = 60；左外扩恰为 pad 封顶值 − PAD = 34
      expect(l.top).toBeCloseTo(probe.y - (FRAME_COMPENSATION_TITLE_CAP - FRAME_TITLE_H), 6)
      expect(l.left).toBeCloseTo(probe.x - (FRAME_COMPENSATION_PAD_CAP - FRAME_PAD), 6)
    }
    // 中间档未触顶：zoom=0.1 时 pad = 6/0.1 = 60 ≤ 66，按屏幕像素下限走
    const mid = frameLayout(probe, 0.1)
    expect(mid.left).toBeCloseTo(probe.x - (FRAME_MIN_PAD_PX / 0.1 - FRAME_PAD), 6)
  })
})
