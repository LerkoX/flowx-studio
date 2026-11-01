import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import { autoLayout } from './AutoLayout'

const node = (id: string): Node => ({
  id,
  position: { x: 0, y: 0 },
  data: {},
})

const edge = (source: string, target: string): Edge => ({
  id: `${source}->${target}`,
  source,
  target,
})

// 起止虚拟节点（__start__/__end__）不进 ELK，其连线由 GradientEdge 回退贝塞尔曲线，
// 断言 routePoints 时需排除起止边
const isTerminalEdge = (e: Edge) =>
  e.source === '__start__' || e.source === '__end__' || e.target === '__start__' || e.target === '__end__'

describe('autoLayout primary parent anchoring', () => {
  it('长下游和共享结束节点不会把节点拖离主父节点', async () => {
    const result = await autoLayout(
      [
        node('__start__'),
        node('Ensure'),
        node('Preclean'),
        node('LoadRef'),
        node('EmptyLatent'),
        node('LoadCkpt'),
        node('FaceAnalyze'),
        node('EncPos'),
        node('Apply'),
        node('SaveKps'),
        node('EncFix'),
        node('Sample0'),
        node('Decode0'),
        node('SaveOrig'),
        node('FaceMask'),
        node('Crop'),
        node('Upscale'),
        node('VaeEncode'),
        node('SampleFix'),
        node('UnloadSDXL'),
        node('LoadFixVae'),
        node('DecodeFix'),
        node('Downscale'),
        node('MaskCrop'),
        node('Composite'),
        node('Save'),
        node('Unload'),
        node('__end__'),
      ],
      [
        edge('__start__', 'Ensure'),
        edge('Ensure', 'Preclean'),
        edge('Ensure', 'LoadRef'),
        edge('Ensure', 'EmptyLatent'),
        edge('Preclean', 'LoadCkpt'),
        edge('LoadRef', 'FaceAnalyze'),
        edge('LoadCkpt', 'EncPos'),
        edge('LoadCkpt', 'Apply'),
        edge('LoadCkpt', 'EncFix'),
        edge('FaceAnalyze', 'Apply'),
        edge('FaceAnalyze', 'SaveKps'),
        edge('SaveKps', '__end__'),
        edge('EmptyLatent', 'Sample0'),
        edge('EncPos', 'Sample0'),
        edge('Apply', 'Sample0'),
        edge('Sample0', 'Decode0'),
        edge('Decode0', 'SaveOrig'),
        edge('SaveOrig', '__end__'),
        edge('Decode0', 'FaceMask'),
        edge('Decode0', 'Crop'),
        edge('FaceMask', 'Crop'),
        edge('Crop', 'Upscale'),
        edge('Upscale', 'VaeEncode'),
        edge('LoadCkpt', 'VaeEncode'),
        edge('VaeEncode', 'SampleFix'),
        edge('EncFix', 'SampleFix'),
        edge('SampleFix', 'UnloadSDXL'),
        edge('UnloadSDXL', 'LoadFixVae'),
        edge('LoadFixVae', 'DecodeFix'),
        edge('DecodeFix', 'Downscale'),
        edge('FaceMask', 'Downscale'),
        edge('FaceMask', 'MaskCrop'),
        edge('Decode0', 'Composite'),
        edge('Downscale', 'Composite'),
        edge('MaskCrop', 'Composite'),
        edge('Composite', 'Save'),
        edge('Save', 'Unload'),
        edge('Unload', '__end__'),
      ],
      { direction: 'TB' },
    )

    const x = (id: string) => result.nodes.find((item) => item.id === id)!.position.x

    expect(
      result.edges.filter((item) => !isTerminalEdge(item)).every((item) => Array.isArray(item.data?.routePoints)),
    ).toBe(true)
    expect(Math.abs(x('SaveKps') - x('FaceAnalyze'))).toBeLessThan(140)
    expect(Math.abs(x('EncFix') - x('LoadCkpt'))).toBeLessThan(180)
    expect(Math.abs(x('EmptyLatent') - x('Ensure'))).toBeLessThan(180)
  })
})

describe('autoLayout 无分组的起止节点', () => {
  it('起止节点不重叠：必须采用 ELK 算出的坐标', async () => {
    // 回归场景：无 subgraph 时 terminalPositions 为空 Map，起止节点曾一律
    // 回退 {x:0,y:0} 导致画布上「开始」与「结束」叠在原点（ELK 的坐标被丢弃）
    const nodes = ['__start__', 'A', 'B', 'C', '__end__'].map((id) => node(id))
    const edges = [
      edge('__start__', 'A'),
      edge('A', 'B'),
      edge('B', 'C'),
      edge('C', '__end__'),
    ]
    for (const direction of ['TB', 'LR'] as const) {
      const result = await autoLayout(nodes, edges, { direction })
      const pos = (id: string) => result.nodes.find((item) => item.id === id)!.position
      const start = pos('__start__')
      const end = pos('__end__')
      expect(start).not.toEqual(end)
      // 起点在业务节点之前、终点在之后
      for (const id of ['A', 'B', 'C']) {
        if (direction === 'LR') {
          expect(start.x).toBeLessThan(pos(id).x)
          expect(end.x).toBeGreaterThan(pos(id).x)
        } else {
          expect(start.y).toBeLessThan(pos(id).y)
          expect(end.y).toBeGreaterThan(pos(id).y)
        }
      }
    }
  })
})

describe('autoLayout subgraph groups', () => {
  it('分组节点经 compound 布局后各组包围盒互不重叠', async () => {
    // 两组各自成链，跨组边交错连接：扁平布局下两组成员会在同层交错、
    // 包围盒重叠；compound 布局必须把各组聚成独立区域
    const nodes = [
      node('__start__'),
      node('A1'),
      node('A2'),
      node('A3'),
      node('B1'),
      node('B2'),
      node('B3'),
      node('__end__'),
    ]
    const edges = [
      edge('__start__', 'A1'),
      edge('__start__', 'B1'),
      edge('A1', 'A2'),
      edge('A2', 'A3'),
      edge('B1', 'B2'),
      edge('B2', 'B3'),
      // 跨组往返边：最能诱发扁平布局交错
      edge('A1', 'B2'),
      edge('B1', 'A2'),
      edge('A3', '__end__'),
      edge('B3', '__end__'),
    ]

    for (const direction of ['TB', 'LR'] as const) {
      const result = await autoLayout(nodes, edges, {
        direction,
        groups: [
          { id: 'gA', title: '组A', nodeIds: ['A1', 'A2', 'A3'] },
          { id: 'gB', title: '组B', nodeIds: ['B1', 'B2', 'B3'] },
        ],
      })

      expect(
        result.edges.filter((item) => !isTerminalEdge(item)).every((item) => Array.isArray(item.data?.routePoints)),
      ).toBe(true)

      const box = (ids: string[]) => {
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const id of ids) {
          const n = result.nodes.find((item) => item.id === id)!
          minX = Math.min(minX, n.position.x)
          minY = Math.min(minY, n.position.y)
          maxX = Math.max(maxX, n.position.x + 220)
          maxY = Math.max(maxY, n.position.y + 100)
        }
        return { minX, minY, maxX, maxY }
      }
      const a = box(['A1', 'A2', 'A3'])
      const b = box(['B1', 'B2', 'B3'])
      const overlap = a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
      expect(overlap).toBe(false)
    }
  })

  it('重复/嵌套成员只归入首个组，节点不丢失', async () => {
    const result = await autoLayout(
      [node('A1'), node('A2'), node('B1')],
      [edge('A1', 'A2'), edge('A2', 'B1')],
      {
        groups: [
          { id: 'gA', title: 'A', nodeIds: ['A1', 'A2'] },
          { id: 'gB', title: 'B', nodeIds: ['A2', 'B1'] }, // A2 已归入 gA，应被剔除
        ],
      },
    )
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['A1', 'A2', 'B1'])
  })

  it('分组布局下起止节点钉在图的两端（跨层级边不打乱全局分层）', async () => {
    // 回归场景：__start__/__end__ 不属于任何分组，其连向组内节点的跨层级边
    // 曾触发 ELK INCLUDE_CHILDREN 分层缺陷，导致 [*] 被夹到中间列
    const nodes = [
      node('__start__'),
      node('Ensure'),
      node('Monitor'),
      node('Release'),
      node('LoadImage'),
      node('OpenPose'),
      node('LoadCkpt'),
      node('LoadCN'),
      node('ApplyCN'),
      node('KSampler'),
      node('SaveImage'),
      node('__end__'),
    ]
    const edges = [
      edge('__start__', 'Ensure'),
      edge('Ensure', 'LoadImage'),
      edge('Ensure', 'LoadCkpt'),
      edge('Ensure', 'LoadCN'),
      edge('Ensure', 'Monitor'),
      edge('LoadImage', 'OpenPose'),
      edge('OpenPose', 'ApplyCN'),
      edge('LoadCN', 'ApplyCN'),
      edge('ApplyCN', 'KSampler'),
      edge('LoadCkpt', 'KSampler'),
      edge('KSampler', 'SaveImage'),
      edge('SaveImage', 'Release'),
      edge('Release', '__end__'),
    ]
    const groups = [
      { id: 'gSys', title: '系统', nodeIds: ['Ensure', 'Monitor', 'Release'] },
      { id: 'gInput', title: '输入', nodeIds: ['LoadImage', 'OpenPose'] },
      { id: 'gModel', title: '模型', nodeIds: ['LoadCkpt', 'LoadCN'] },
      { id: 'gGen', title: '生成', nodeIds: ['ApplyCN', 'KSampler'] },
    ]

    for (const direction of ['TB', 'LR'] as const) {
      const result = await autoLayout(nodes, edges, { direction, groups })
      const pos = (id: string) => result.nodes.find((item) => item.id === id)!.position
      const start = pos('__start__')
      const end = pos('__end__')
      const rest = result.nodes.filter((item) => item.id !== '__start__' && item.id !== '__end__')

      for (const item of rest) {
        if (direction === 'LR') {
          expect(start.x).toBeLessThan(item.position.x)
          expect(end.x).toBeGreaterThan(item.position.x)
        } else {
          expect(start.y).toBeLessThan(item.position.y)
          expect(end.y).toBeGreaterThan(item.position.y)
        }
      }

      // 业务节点的全局分层不受起止节点排除影响：入口 Ensure 仍是第一层
      if (direction === 'LR') {
        expect(pos('Ensure').x).toBeLessThan(pos('LoadImage').x)
        expect(pos('LoadImage').x).toBeLessThan(pos('OpenPose').x)
      } else {
        expect(pos('Ensure').y).toBeLessThan(pos('LoadImage').y)
        expect(pos('LoadImage').y).toBeLessThan(pos('OpenPose').y)
      }
    }
  })
})
