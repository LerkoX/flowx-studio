// 画布节点定位通道（ux B-2）
//
// 右侧「节点」面板与失败横幅要能把画布视野移到某个节点上，但它们都不在
// ReactFlowProvider 内（无法直接调 useReactFlow().setCenter）。这里用一个
// 极薄的 window 自定义事件做解耦：请求方只认识 nodeId（不透明值），
// 画布是唯一订阅者，负责选中 + 居中。
//
// 之所以不复用 store：定位是**一次性命令**而非状态，放进 store 需要额外维护
// 「已消费」标记，反而容易出错；事件通道天然「发了就完」，也便于单测断言。

const CANVAS_FOCUS_EVENT = 'flowx:canvas-focus-node'

export interface CanvasFocusDetail {
  /** 目标节点在图中的实例 ID（YAML Nodes 的键） */
  nodeId: string
}

/** 请求把画布视野移到指定节点并高亮（无对应节点时画布自行忽略） */
export function requestCanvasFocus(nodeId: string): void {
  if (typeof window === 'undefined' || !nodeId) return
  window.dispatchEvent(
    new CustomEvent<CanvasFocusDetail>(CANVAS_FOCUS_EVENT, { detail: { nodeId } }),
  )
}

/** 订阅定位请求（返回取消订阅函数，供画布 effect 清理） */
export function onCanvasFocus(handler: (nodeId: string) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<CanvasFocusDetail>).detail
    const nodeId = detail?.nodeId
    if (typeof nodeId === 'string' && nodeId) handler(nodeId)
  }
  window.addEventListener(CANVAS_FOCUS_EVENT, listener)
  return () => window.removeEventListener(CANVAS_FOCUS_EVENT, listener)
}
