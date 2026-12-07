import type { Edge } from '@xyflow/react'

/**
 * 选中节点关联高亮集合（画布「点节点突出上下游链路」）。
 *
 * 语义：选中节点 S 后，沿边做两次 BFS——
 *   反向（target→source）收集全部祖先，正向（source→target）收集全部后代，
 *   并记录 BFS 实际经过的边。
 * 因此只有「数据流真正经过选中节点的路径」上的节点与连线进入高亮集合；
 * 同级节点（包括上级节点的同级）不在路径上，自然被排除——不是简单的
 * 「两端都在集合内就高亮」，绕行边（如祖先直连后代、绕过选中节点）不会
 * 被误点亮。
 *
 * 多选时对各选中节点求并集；无选中返回 null（调用方直接复用原始
 * nodes/edges 数组，避免渲染对象换代带来的 memo 失效）。
 */
export interface FlowHighlight {
  /** 高亮节点：选中节点 ∪ 全部祖先 ∪ 全部后代 */
  nodeIds: Set<string>
  /** 高亮连线：正/反向 BFS 实际经过的边（路径边，非绕行边） */
  edgeIds: Set<string>
  /**
   * 与选中节点**直接相连**的边（一跳内的入边 + 出边）。
   *
   * 流动（虚线滚动）动画只在这批边上播放：整条上下游链路可能有上百条边，
   * 全都做 dashoffset 动画时每帧要重绘上百条 path（实测选中态 170 条流动边
   * 让 fps 从 18.1 掉到 15.2）。链路其余边保持高亮（不被压暗）但为静态实线，
   * 既保留「聚焦上下游」的语义，又不让动画抢占渲染预算。
   */
  directEdgeIds: Set<string>
}

interface Link {
  id: string
  edgeId: string
}

export function computeFlowHighlight(
  edges: readonly Edge[],
  selectedIds: readonly string[],
): FlowHighlight | null {
  if (selectedIds.length === 0) return null

  // 邻接表：入边表按 target 索引（反向遍历用），出边表按 source 索引（正向遍历用）
  const upstream = new Map<string, Link[]>()
  const downstream = new Map<string, Link[]>()
  for (const e of edges) {
    const up = upstream.get(e.target) ?? []
    up.push({ id: e.source, edgeId: e.id })
    upstream.set(e.target, up)
    const dn = downstream.get(e.source) ?? []
    dn.push({ id: e.target, edgeId: e.id })
    downstream.set(e.source, dn)
  }

  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  // 直接相连的一跳边：选中节点作为 source 或 target 的边
  const directEdgeIds = new Set<string>()
  const selectedSet = new Set(selectedIds)
  for (const e of edges) {
    if (selectedSet.has(e.source) || selectedSet.has(e.target)) directEdgeIds.add(e.id)
  }

  const walk = (starts: readonly string[], adj: Map<string, Link[]>) => {
    // visited 防环：loop 回边（子图循环）下 BFS 不会死循环
    const visited = new Set<string>(starts)
    const queue = [...starts]
    while (queue.length > 0) {
      const cur = queue.shift() as string
      for (const link of adj.get(cur) ?? []) {
        edgeIds.add(link.edgeId)
        if (!visited.has(link.id)) {
          visited.add(link.id)
          queue.push(link.id)
        }
      }
    }
    for (const id of visited) nodeIds.add(id)
  }

  walk(selectedIds, upstream)
  walk(selectedIds, downstream)

  return { nodeIds, edgeIds, directEdgeIds }
}
