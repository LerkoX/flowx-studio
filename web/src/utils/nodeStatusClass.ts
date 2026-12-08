/**
 * 节点容器的状态 class（写在 React Flow 的 `Node.className` 上，最终落到
 * `.react-flow__node` 容器）。
 *
 * 为什么需要它：低缩放 LOD 时画布给 .react-flow__node 加 `content-visibility:
 * hidden`，整棵子树（含 GlowNode 内部的 data-status）都不参与绘制，只剩容器
 * 自身的 background/border 可见。状态信号只能靠容器 class 表达（详见
 * index.css 的 `[data-zoom-low='1']` 区段）。用户 2026-12-07 反馈「缩小后运行/
 * 失败节点只剩边缘一点点颜色，看不到」即为此。
 *
 * 只输出已知状态（其余一律 idle）：画布态之外的回放状态（paused/cancelled/
 * pending）在 LOD 下不应被误染成运行/失败色。
 */
export type NodeStatusClass = 'st-idle' | 'st-running' | 'st-success' | 'st-failed' | 'st-skipped'

export function nodeStatusClass(status: string): NodeStatusClass {
  switch (status) {
    case 'running':
      return 'st-running'
    case 'success':
      return 'st-success'
    case 'failed':
      return 'st-failed'
    case 'skipped':
      return 'st-skipped'
    default:
      return 'st-idle'
  }
}
