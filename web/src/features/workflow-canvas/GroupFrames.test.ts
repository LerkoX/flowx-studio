// @ts-nocheck — 分组框包围盒：必须包住组内节点的**实测**矩形。
//
// 回归背景（截图 diag-groups-8080.png）：exec 2160 回放态 59 节点 10 分组下，
// 分组框明显包不住节点（批次②-C 右侧、批次⑦ 下方溢出）。实测结论：
// ① 旧实现只认 `node.measured`，无 measured 时用 220×100 兜底，而节点渲染尺寸
//    由 ui 配置决定（远大于 220×100），首帧/重排窗口里框会明显小于节点；
// ② 旧实现读**受控节点数组**，实测尺寸要等 ResizeObserver → onNodesChange 回灌，
//    实测窗口约 200ms（本机 59 节点实测：框高 740 vs 节点高 2266，溢出 2006px）。
import { describe, expect, it } from 'vitest'
import type { Node } from '@xyflow/react'
import {
  computeGroupFrames,
  frameLayout,
  nodeRectOf,
  syncNodeRects,
  FRAME_COMPENSATION_PAD_CAP,
  FRAME_COMPENSATION_TITLE_CAP,
  FRAME_MIN_PAD_PX,
  FRAME_PAD,
  FRAME_TITLE_H,
  type GroupNodeRect,
} from './GroupFrames'

interface NodeOpts {
  measured?: { width: number; height: number }
  ui?: { width?: number; height?: number }
  origin?: [number, number]
  hidden?: boolean
  width?: number
  height?: number
  internals?: { positionAbsolute: { x: number; y: number } }
}

const node = (id: string, x: number, y: number, opts: NodeOpts = {}): Node => {
  const { measured, ui, origin, hidden, width, height, internals } = opts
  const base: Node = {
    id,
    position: { x, y },
    data: ui ? { ui } : {},
    ...(measured ? { measured } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(origin ? { origin } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
  }
  return internals ? ({ ...base, internals } as Node) : base
}

/** 走完整链路：节点 → 矩形表 → 分组包围盒 */
const framesOf = (nodes: Node[], groups: Parameters<typeof computeGroupFrames>[1]) =>
  computeGroupFrames(syncNodeRects(null, nodes), groups)

/** 断言包围盒 ⊇ 矩形（含四个角） */
const expectContains = (
  frame: { x: number; y: number; w: number; h: number },
  rect: GroupNodeRect,
) => {
  expect(frame.x).toBeLessThanOrEqual(rect.x)
  expect(frame.y).toBeLessThanOrEqual(rect.y)
  expect(frame.x + frame.w).toBeGreaterThanOrEqual(rect.x + rect.w)
  expect(frame.y + frame.h).toBeGreaterThanOrEqual(rect.y + rect.h)
  // 四个角都在框内（等价于上面的四条边，但显式列出来，防止将来只修一半边）
  const corners: Array<[number, number]> = [
    [rect.x, rect.y],
    [rect.x + rect.w, rect.y],
    [rect.x, rect.y + rect.h],
    [rect.x + rect.w, rect.y + rect.h],
  ]
  for (const [cx, cy] of corners) {
    expect(cx).toBeGreaterThanOrEqual(frame.x)
    expect(cx).toBeLessThanOrEqual(frame.x + frame.w)
    expect(cy).toBeGreaterThanOrEqual(frame.y)
    expect(cy).toBeLessThanOrEqual(frame.y + frame.h)
  }
}

describe('nodeRectOf', () => {
  it('优先用实测尺寸；无实测时按 ui 配置估算（与 AutoLayout 同口径）', () => {
    expect(nodeRectOf(node('A', 10, 20, { measured: { width: 706, height: 2266 } }))).toMatchObject({
      x: 10,
      y: 20,
      w: 706,
      h: 2266,
    })
    // ui.width=260/ui.height=120 → 260+28=288 / 100+120+24=244
    expect(nodeRectOf(node('B', 0, 0, { ui: {} }))).toMatchObject({ w: 288, h: 244 })
    expect(nodeRectOf(node('C', 0, 0, { ui: { width: 400, height: 800 } }))).toMatchObject({
      w: 428,
      h: 924,
    })
    // 无 ui 配置：退到 AutoLayout 的默认节点尺寸
    expect(nodeRectOf(node('D', 0, 0))).toMatchObject({ w: 220, h: 100 })
  })

  it('声明尺寸（width/height）也能当兜底', () => {
    expect(nodeRectOf(node('A', 0, 0, { width: 300, height: 500 }))).toMatchObject({
      w: 300,
      h: 500,
    })
  })

  it('origin 非左上角时按 origin 折算左上角', () => {
    const r = nodeRectOf(
      node('A', 100, 100, { measured: { width: 200, height: 400 }, origin: [0.5, 0.5] }),
    )
    // position 是中心点 → 左上角 = position - size/2
    expect(r).toMatchObject({ x: 0, y: -100, w: 200, h: 400 })
  })

  it('内部节点优先用 internals.positionAbsolute（父节点偏移已结算）', () => {
    const r = nodeRectOf(
      node('A', 0, 0, {
        measured: { width: 100, height: 100 },
        internals: { positionAbsolute: { x: 555, y: 777 } },
      }),
    )
    expect(r).toMatchObject({ x: 555, y: 777 })
  })
})

describe('computeGroupFrames', () => {
  it('按成员节点的位置与实测尺寸算包围盒（含内边距与标题带）', () => {
    const nodes = [
      node('A', 100, 200, { measured: { width: 300, height: 150 } }),
      node('B', 500, 200, { measured: { width: 100, height: 100 } }),
      node('C', 900, 900, { measured: { width: 100, height: 100 } }),
    ]
    const frames = framesOf(nodes, [{ id: 'g1', title: '组一', nodeIds: ['A', 'B'] }])

    expect(frames).toHaveLength(1)
    const f = frames[0]
    expect(f.title).toBe('组一')
    expect(f.x).toBe(100 - FRAME_PAD)
    expect(f.y).toBe(200 - FRAME_PAD - FRAME_TITLE_H)
    expect(f.w).toBe(500 + 100 - 100 + FRAME_PAD * 2)
    expect(f.h).toBe(200 + 150 - 200 + FRAME_PAD * 2 + FRAME_TITLE_H)
  })

  it('实测尺寸远大于估算尺寸时，框仍包住每个节点（含四角）', () => {
    // 回放态真实量级：节点 706×2266（实测），ui 估算只有 288×244
    const nodes = [
      node('ImplC', 6485, -2836, { measured: { width: 706, height: 2647 } }),
      node('VerifyC', 7211, -2836, { measured: { width: 706, height: 1713 } }),
      node('CmtAll', 7937, -2836, { measured: { width: 706, height: 900 } }),
      // 还没测到尺寸但已按 ui 渲染的节点（首帧/重排窗口）
      node('Fresh', 7937, 100, { ui: { width: 400, height: 900 } }),
    ]
    const groups = [{ id: 'g1', title: '批次②-C', nodeIds: nodes.map((n) => n.id) }]
    const frames = framesOf(nodes, groups)
    const rects = syncNodeRects(null, nodes)

    expect(frames).toHaveLength(1)
    for (const r of rects) expectContains(frames[0], r)
    // 宽度口径必须来自实测（706）而不是 220 兜底
    expect(frames[0].w).toBe(7937 + 706 - 6485 + FRAME_PAD * 2)
    expect(frames[0].h).toBe(100 + 1024 - -2836 + FRAME_PAD * 2 + FRAME_TITLE_H)
  })

  it('拖动成员节点后框跟随（位置变化 → 新包围盒）', () => {
    const groups = [{ id: 'g1', title: 'g', nodeIds: ['A', 'B'] }]
    const before = framesOf(
      [
        node('A', 0, 0, { measured: { width: 200, height: 100 } }),
        node('B', 400, 0, { measured: { width: 200, height: 100 } }),
      ],
      groups,
    )[0]
    // A 往右下拖出原包围盒
    const after = framesOf(
      [
        node('A', 1000, 800, { measured: { width: 200, height: 100 } }),
        node('B', 400, 0, { measured: { width: 200, height: 100 } }),
      ],
      groups,
    )[0]

    // 拖动前左/上边界由 A(0,0) 决定，拖动后由 B(400,0) 决定 → 框整体跟过去
    expect(before.x).toBe(0 - FRAME_PAD)
    expect(after.x).toBe(400 - FRAME_PAD)
    expect(after.y).toBe(0 - FRAME_PAD - FRAME_TITLE_H)
    expect(after.w).toBe(1000 + 200 - 400 + FRAME_PAD * 2)
    expect(after.h).toBe(800 + 100 - 0 + FRAME_PAD * 2 + FRAME_TITLE_H)
    for (const r of syncNodeRects(null, [node('A', 1000, 800, { measured: { width: 200, height: 100 } })])) {
      expectContains(after, r)
    }
  })

  it('隐藏节点不撑大包围盒', () => {
    const frames = framesOf(
      [
        node('A', 0, 0, { measured: { width: 200, height: 100 } }),
        node('B', 5000, 5000, { measured: { width: 200, height: 100 }, hidden: true }),
      ],
      [{ id: 'g1', title: 'g', nodeIds: ['A', 'B'] }],
    )
    expect(frames[0].w).toBe(200 + FRAME_PAD * 2)
  })

  it('同一节点出现在多个分组时只归首个分组（与 AutoLayout 口径一致）', () => {
    const nodes = [
      node('A', 0, 0, { measured: { width: 100, height: 100 } }),
      node('B', 400, 0, { measured: { width: 100, height: 100 } }),
    ]
    const frames = computeGroupFrames(syncNodeRects(null, nodes), [
      { id: 'g1', title: 'first', nodeIds: ['A'] },
      { id: 'g2', title: 'second', nodeIds: ['A', 'B'] },
    ])
    // g1 只含 A；g2 只剩 B（A 已被 g1 认领）
    expect(frames).toHaveLength(2)
    const g2 = frames.find((f) => f.id === 'g2')
    expect(g2.w).toBe(100 + FRAME_PAD * 2)
  })

  it('成员全不存在时不出框；空分组列表直接返回空数组', () => {
    const frames = computeGroupFrames(syncNodeRects(null, [node('A', 0, 0)]), [
      { id: 'g1', title: '有成员', nodeIds: ['A'] },
      { id: 'g2', title: '幽灵组', nodeIds: ['missing'] },
    ])
    expect(frames).toHaveLength(1)
    expect(frames[0].id).toBe('g1')
    expect(frames[0].w).toBe(220 + FRAME_PAD * 2)
    expect(computeGroupFrames(syncNodeRects(null, [node('A', 0, 0)]), [])).toEqual([])
  })
})

describe('syncNodeRects（不重复计算的闸门）', () => {
  const nodes = [
    node('A', 0, 0, { measured: { width: 200, height: 100 } }),
    node('B', 400, 0, { measured: { width: 200, height: 100 } }),
  ]

  it('内容未变时返回同一引用（pan/zoom 每帧不触发 bbox 重算）', () => {
    const first = syncNodeRects(null, nodes)
    const second = syncNodeRects(first, nodes)
    expect(second).toBe(first)
    // 同一份位置/尺寸但节点对象换新（React 重建）也不重算
    const rebuilt = [
      node('A', 0, 0, { measured: { width: 200, height: 100 } }),
      node('B', 400, 0, { measured: { width: 200, height: 100 } }),
    ]
    expect(syncNodeRects(first, rebuilt)).toBe(first)
  })

  it('节点位置或实测尺寸变化时换成新引用', () => {
    const first = syncNodeRects(null, nodes)
    const moved = syncNodeRects(first, [
      node('A', 0, 0, { measured: { width: 200, height: 100 } }),
      node('B', 460, 0, { measured: { width: 200, height: 100 } }),
    ])
    expect(moved).not.toBe(first)
    expect(moved[1].x).toBe(460)

    const resized = syncNodeRects(first, [
      node('A', 0, 0, { measured: { width: 200, height: 2266 } }),
      node('B', 400, 0, { measured: { width: 200, height: 100 } }),
    ])
    expect(resized).not.toBe(first)
    expect(resized[0].h).toBe(2266)

    const toggled = syncNodeRects(first, [
      node('A', 0, 0, { measured: { width: 200, height: 100 }, hidden: true }),
      node('B', 400, 0, { measured: { width: 200, height: 100 } }),
    ])
    expect(toggled).not.toBe(first)
  })
})

describe('frameLayout（缩放到极小时的视觉留白）', () => {
  const frame = { id: 'g', title: 't', color: '0,0,0', x: 100, y: 200, w: 400, h: 300 }

  it('正常缩放：绘制矩形与缓存矩形一致（不留额外补偿）', () => {
    const l = frameLayout(frame, 1)
    expect(l).toMatchObject({ left: 100, top: 200, width: 400, height: 300 })
    const lHalf = frameLayout(frame, 0.5)
    expect(lHalf).toMatchObject({ left: 100, top: 200, width: 400, height: 300 })
  })

  it('缩到 zoom=0.1 时按屏幕像素下限抬高留白（未触封顶），且仍 ⊇ 缓存矩形', () => {
    // 旧用例用 zoom=0.0694；补偿封顶（FRAME_COMPENSATION_PAD_CAP=66）后
    // 6/0.0694≈86 已超上限，改用未触顶的 zoom=0.1（6/0.1=60 ≤ 66），
    // 屏幕 6px 下限断言全部保持原语义
    const zoom = 0.1
    const l = frameLayout(frame, zoom)
    // 缓存包围盒已含 FRAME_PAD：节点边缘到框边缘的屏幕留白必须 ≥ FRAME_MIN_PAD_PX
    const nodeLeft = frame.x + FRAME_PAD
    const nodeTop = frame.y + FRAME_PAD + FRAME_TITLE_H
    const nodeRight = frame.x + frame.w - FRAME_PAD
    const nodeBottom = frame.y + frame.h - FRAME_PAD
    expect((nodeLeft - l.left) * zoom).toBeGreaterThanOrEqual(FRAME_MIN_PAD_PX - 1e-6)
    expect((l.left + l.width - nodeRight) * zoom).toBeGreaterThanOrEqual(FRAME_MIN_PAD_PX - 1e-6)
    expect((l.top + l.height - nodeBottom) * zoom).toBeGreaterThanOrEqual(
      FRAME_MIN_PAD_PX - 1e-6,
    )
    // 标题带同样按屏幕像素下限抬高
    expect((nodeTop - l.top) * zoom).toBeGreaterThanOrEqual(FRAME_MIN_PAD_PX - 1e-6)
    // 补偿只增不减：绘制矩形恒包含缓存包围盒（因此也包含全部成员节点）
    expect(l.left).toBeLessThanOrEqual(frame.x)
    expect(l.top).toBeLessThanOrEqual(frame.y)
    expect(l.left + l.width).toBeGreaterThanOrEqual(frame.x + frame.w)
    expect(l.top + l.height).toBeGreaterThanOrEqual(frame.y + frame.h)
    // 标题仍落在框内
    expect(l.titleX).toBeGreaterThan(l.left)
    expect(l.titleY).toBeGreaterThan(l.top)
    expect(l.titleY).toBeLessThan(frame.y + FRAME_TITLE_H)
  })

  it('深 zoom（0.05）补偿封顶生效：绘制矩形有界、恒 ⊇ 缓存矩形、标题仍在框内', () => {
    // 封顶前 pad = 6/0.05 = 120、band = 20/0.05 = 400，会无限放大；封顶后
    // pad = 66 / band = 100 → 框需求上限 100+66+32 = 198 < 组间间隙（208/220）
    const zoom = 0.05
    const l = frameLayout(frame, zoom)
    // 外扩恰好停在封顶值（不再随 1/zoom 增长）
    expect(l.left).toBeCloseTo(frame.x - (FRAME_COMPENSATION_PAD_CAP - FRAME_PAD), 6)
    expect(l.top).toBeCloseTo(frame.y - (FRAME_COMPENSATION_TITLE_CAP - FRAME_TITLE_H), 6)
    expect(l.width).toBeCloseTo(frame.w + (FRAME_COMPENSATION_PAD_CAP - FRAME_PAD) * 2, 6)
    expect(l.height).toBeCloseTo(
      frame.h + (FRAME_COMPENSATION_TITLE_CAP - FRAME_TITLE_H) + (FRAME_COMPENSATION_PAD_CAP - FRAME_PAD),
      6,
    )
    // 补偿只增不减：绘制矩形恒包含缓存包围盒（因此也包含全部成员节点）
    expect(l.left).toBeLessThanOrEqual(frame.x)
    expect(l.top).toBeLessThanOrEqual(frame.y)
    expect(l.left + l.width).toBeGreaterThanOrEqual(frame.x + frame.w)
    expect(l.top + l.height).toBeGreaterThanOrEqual(frame.y + frame.h)
    // 标题仍落在框内
    expect(l.titleX).toBeGreaterThan(l.left)
    expect(l.titleY).toBeGreaterThan(l.top)
    expect(l.titleY).toBeLessThan(frame.y + FRAME_TITLE_H)
  })

  it('zoom 非法（0/负数）时按 1 处理，不产生 NaN', () => {
    for (const z of [0, -1, Number.NaN]) {
      const l = frameLayout(frame, z)
      expect(Number.isFinite(l.left)).toBe(true)
      expect(Number.isFinite(l.width)).toBe(true)
    }
  })
})

// 端到端：mermaidParser 的成员归属 → GroupFrames 包围盒。
// 回归背景（exec 2179 / workflow 362）：组内只有裸节点行、没有边的分组
// 「批次② 合并（各回各仓）」只画出 51×61 px 的小框，MergeB 掉出分组。
describe('分组框 × parser 成员归属（组内裸节点）', () => {
  const yamlOf = (graph: string) =>
    `Name: demo\nGraph: |\n${graph
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n')}\n`

  it('组内只有裸节点行（无边）时，框包住全部成员', async () => {
    const { parseWorkflowGraph } = await import('@/utils/mermaidParser')
    const { groups } = await parseWorkflowGraph(
      yamlOf(`
flowchart LR
  [*] --> WTA
  subgraph G3["批次② 合并（各回各仓）"]
    MergeA
    MergeB
  end
  WTA --> MergeA
  WTA --> MergeB
  MergeA --> Save
  MergeB --> Save
  Save --> [*]
`),
    )
    const g3 = groups!.find((g) => g.id === 'G3')!
    expect([...g3.nodeIds].sort()).toEqual(['MergeA', 'MergeB'])

    // 竖向堆叠（组内无边的真实排布：由外部边决定）
    const nodes = [
      node('MergeA', 0, 0, { measured: { width: 320, height: 420 } }),
      node('MergeB', 0, 560, { measured: { width: 320, height: 420 } }),
      node('WTA', 900, 0, { measured: { width: 320, height: 420 } }),
    ]
    const rects = syncNodeRects(null, nodes)
    const frame = computeGroupFrames(rects, groups!).find((f) => f.id === 'G3')!

    // 每个成员都被框住（含四角）
    for (const r of rects.filter((r) => g3.nodeIds.includes(r.id))) expectContains(frame, r)
    // 非成员不参与包围盒
    expect(frame.x).toBe(0 - FRAME_PAD)
    expect(frame.w).toBe(320 + FRAME_PAD * 2)
    expect(frame.h).toBe(560 + 420 + FRAME_PAD * 2 + FRAME_TITLE_H)
  })

  it('同一节点出现在两个组时只进第一个组的框', () => {
    const nodes = [
      node('A', 0, 0, { measured: { width: 200, height: 100 } }),
      node('Shared', 400, 0, { measured: { width: 200, height: 100 } }),
      node('B', 400, 400, { measured: { width: 200, height: 100 } }),
    ]
    const rects = syncNodeRects(null, nodes)
    const frames = computeGroupFrames(rects, [
      { id: 'G1', title: '第一组', nodeIds: ['A', 'Shared'] },
      { id: 'G2', title: '第二组', nodeIds: ['Shared', 'B'] },
    ])
    expect(frames).toHaveLength(2)
    // 第一组框住 Shared（x 到 600），第二组只剩 B（x 从 400 起，不含 Shared 的 600 右边界）
    expect(frames[0].x + frames[0].w).toBe(400 + 200 + FRAME_PAD)
    expect(frames[1].x).toBe(400 - FRAME_PAD)
    expect(frames[1].y).toBe(400 - FRAME_PAD - FRAME_TITLE_H)
  })
})
