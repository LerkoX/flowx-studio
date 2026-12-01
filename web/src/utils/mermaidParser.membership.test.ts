// 回归：subgraph 成员不得只依赖 mermaid 的内部记账。
//
// 真实故障（exec 2179 画布，workflow 362）：分组「批次② 合并（各回各仓）」的 Graph 写法是
// 组内只有裸节点行、没有边 ——
//   subgraph G3["批次② 合并（各回各仓）"]
//     MergeA
//     MergeB
//   end
// 分组框却只包住 1 个节点，MergeB 掉出分组（「不属于任何分组」）。
//
// mermaid 的 `db.getSubGraphs()[].nodes` 是解析器内部记账，只保证「边端点」入册；
// 裸节点行是否入册属于实现细节（不同版本行为不一）。这里用一个「只记边端点」的假
// 解析器复现漏记场景，断言 parseFlowchart 的文本扫描兜底能把成员补全。
import { describe, it, expect, vi } from 'vitest'

// 假 mermaid：顶点/边照常返回，但 subgraph.nodes 只含边端点（模拟漏记裸节点行）
vi.mock('mermaid', () => {
  const record = () => {
    let text = ''
    return {
      set(t: string) {
        text = t
      },
      diagram() {
        const vertices = new Map<string, { id: string; text?: string }>()
        const edges: Array<{ start: string; end: string; text?: string }> = []
        for (const line of text.split('\n')) {
          const t = line.trim()
          if (!t || t.startsWith('flowchart') || t.startsWith('subgraph') || t === 'end') continue
          const parts = t.split('-->').map((p) => p.trim())
          const ids = parts
            .map((p) => /^([A-Za-z_][\w]*)/.exec(p.replace(/^\|[^|]*\|/, '').trim())?.[1])
            .filter((v): v is string => !!v)
          for (const id of ids) if (!vertices.has(id)) vertices.set(id, { id, text: id })
          if (ids.length === 2) edges.push({ start: ids[0], end: ids[1] })
        }
        return {
          type: 'flowchart-v2',
          db: {
            getVertices: () => vertices,
            getEdges: () => edges,
            // 关键：只把「边端点」当作成员——组内裸节点行 MergeB 被漏掉
            getSubGraphs: () => [
              { id: 'G3', title: '批次② 合并（各回各仓）', nodes: ['MergeA'] },
            ],
          },
        }
      },
    }
  }
  const state = record()
  return {
    default: {
      initialize() {},
      mermaidAPI: {
        async getDiagramFromText(text: string) {
          state.set(text)
          return state.diagram()
        },
      },
    },
  }
})

const { parseWorkflowGraph } = await import('./mermaidParser')

const yaml = `Name: demo
Graph: |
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
`

describe('parseFlowchart subgraph 成员兜底（解析器漏记裸节点行）', () => {
  it('mermaid 只记了 MergeA 时，文本扫描把 MergeB 补回同一分组', async () => {
    const { groups, nodes, edges } = await parseWorkflowGraph(yaml)
    const g3 = groups?.find((g) => g.id === 'G3')
    expect(g3).toBeDefined()
    expect(g3!.title).toBe('批次② 合并（各回各仓）')
    expect([...g3!.nodeIds].sort()).toEqual(['MergeA', 'MergeB'])
    // 边仍然全部拍平在顶层（分组只做视觉归属，不改变拓扑）
    expect(edges).toContainEqual({ source: 'WTA', target: 'MergeA', label: undefined })
    expect(edges).toContainEqual({ source: 'MergeA', target: 'Save', label: undefined })
    expect(nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(['__start__', 'MergeA', 'MergeB', 'Save', '__end__']),
    )
  })
})
